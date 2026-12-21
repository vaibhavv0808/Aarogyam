"""JSON validation, transactional SQLite seeding, and read-only catalogue access."""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from app.cards import APPROVED_CARDS
from app.mp_districts import MP_DISTRICTS, infer_district_from_text

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
SYNTHETIC_DIR = BASE_DIR / "fixtures" / "synthetic"
REQUIRED_JSON_FILES = ("HOSPITALS.json", "MEDICAL_COSTS.json", "HEALTH_SCHEMES.json")
CURRENT_DATA_MODE = "verified_local"


def _is_dir_writable(path: Path) -> bool:
    try:
        path.mkdir(parents=True, exist_ok=True)
        probe = path / ".write_probe"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
        return True
    except OSError:
        return False


def resolve_db_path(explicit_path: Path | None = None) -> Path:
    """Resolve writable SQLite path (env var -> data/ -> OS temp dir for read-only hosts)."""
    if explicit_path is not None:
        return explicit_path
    env_path = os.environ.get("SQLITE_DB_PATH")
    if env_path:
        target = Path(env_path)
        if _is_dir_writable(target.parent):
            return target
    local_default = DATA_DIR / "catalog.sqlite3"
    if _is_dir_writable(local_default.parent):
        return local_default
    fallback = Path(tempfile.gettempdir()) / "aarogyam" / "catalog.sqlite3"
    fallback.parent.mkdir(parents=True, exist_ok=True)
    return fallback


DB_PATH = resolve_db_path()

ALLOWED_USE_SCOPES = {
    "city_scenario",
    "provider_scenario",
    "listing_only",
    "audit_only",
    "reference_only",
}

ALLOWED_SCHEMES = {"http", "https"}

KNOWN_LOCALITIES = [
    "Saket Nagar",
    "Raisen Bypass Road",
    "Tulsi Nagar",
    "Shivaji Nagar",
    "Shahpura",
    "Indrapuri",
    "Lalghati",
    "Bairagarh",
    "Arera Colony",
    "Kohefiza",
    "Kolar Road",
    "Nizamuddin T-Point",
    "Bawadiya Kalan",
    "MP Nagar",
]


def _extract_locality(address: str | None) -> str | None:
    if not address:
        return None
    lower = address.lower()
    for loc in KNOWN_LOCALITIES:
        if loc.lower() in lower:
            return loc
    return None


def _is_safe_url(url: str | None) -> bool:
    if url is None:
        return True
    parsed = urlparse(url)
    return parsed.scheme in ALLOWED_SCHEMES and bool(parsed.netloc)


def _validate_records(
    hospitals: list[dict[str, Any]],
    costs: list[dict[str, Any]],
    schemes: list[dict[str, Any]],
) -> None:
    # Validate hospitals
    seen_h: set[str] = set()
    for h in hospitals:
        hid = h.get("hospital_id")
        if not hid or hid in seen_h:
            raise ValueError(f"Invalid or duplicate hospital_id: {hid}")
        seen_h.add(hid)
        lat, lon = h.get("latitude"), h.get("longitude")
        if (lat is None) != (lon is None):
            raise ValueError(f"Partial coordinates on {hid}")
        if lat is not None and not (-90 <= lat <= 90 and -180 <= lon <= 180):
            raise ValueError(f"Coordinates out of range on {hid}")
        for field in ("official_website", "source_url", "coordinate_source_url", "map_search"):
            if not _is_safe_url(h.get(field)):
                raise ValueError(f"Unsafe URL in {hid}.{field}")
        for doc in h.get("doctors") or []:
            if not _is_safe_url(doc.get("source_url")):
                raise ValueError(f"Unsafe URL in {hid}.doctors")

    # Validate costs
    seen_p: set[str] = set()
    for c in costs:
        pid = c.get("procedure_id")
        if not pid or pid in seen_p:
            raise ValueError(f"Invalid or duplicate procedure_id: {pid}")
        seen_p.add(pid)
        hid = c.get("hospital_id")
        if hid is not None and hid not in seen_h:
            raise ValueError(f"Cost record {pid} references unknown hospital_id: {hid}")
        scope = c.get("use_scope")
        if scope not in ALLOWED_USE_SCOPES:
            raise ValueError(f"Invalid use_scope on {pid}: {scope}")
        mn, typ, mx = c.get("minimum_cost"), c.get("typical_cost"), c.get("maximum_cost")
        for val in (mn, typ, mx):
            if val is not None and (not isinstance(val, (int, float)) or val < 0):
                raise ValueError(f"Negative or invalid cost on {pid}")
        if mn is not None and mx is not None and mn > mx:
            raise ValueError(f"Invalid cost range on {pid}: {mn} > {mx}")
        if not _is_safe_url(c.get("source_url")):
            raise ValueError(f"Unsafe source_url on {pid}")

    # Validate schemes
    seen_s: set[str] = set()
    for s in schemes:
        sid = s.get("scheme_id")
        if not sid or sid in seen_s:
            raise ValueError(f"Invalid or duplicate scheme_id: {sid}")
        seen_s.add(sid)
        if not _is_safe_url(s.get("verification_url")):
            raise ValueError(f"Unsafe verification_url on {sid}")
        for u in s.get("source_urls") or []:
            if not _is_safe_url(u):
                raise ValueError(f"Unsafe source_url on {sid}")


def resolve_seed_dir(data_dir: Path = DATA_DIR) -> tuple[Path, str]:
    """Select verified local datasets when all files exist, else clearly labelled synthetic fixtures."""
    if all((data_dir / name).is_file() for name in REQUIRED_JSON_FILES):
        return data_dir, "verified_local"
    if all((SYNTHETIC_DIR / name).is_file() for name in REQUIRED_JSON_FILES):
        return SYNTHETIC_DIR, "synthetic_demo"
    raise FileNotFoundError(
        f"Missing dataset files in {data_dir} and synthetic fallback {SYNTHETIC_DIR}."
    )


def seed_database(data_dir: Path | None = None, db_path: Path | None = None) -> dict[str, Any]:
    """Validate JSON datasets and seed a fresh SQLite database transactionally (falls back to temp dir if read-only)."""
    global CURRENT_DATA_MODE, DB_PATH
    actual_data_dir = data_dir if data_dir is not None else DATA_DIR
    actual_db_path = db_path if db_path is not None else resolve_db_path()
    seed_dir, data_mode = resolve_seed_dir(actual_data_dir)
    CURRENT_DATA_MODE = data_mode

    if not _is_dir_writable(actual_db_path.parent):
        actual_db_path = Path(tempfile.gettempdir()) / "aarogyam" / "catalog.sqlite3"
        actual_db_path.parent.mkdir(parents=True, exist_ok=True)
    if db_path is None:
        DB_PATH = actual_db_path

    hospitals = json.loads((seed_dir / "HOSPITALS.json").read_text(encoding="utf-8"))
    costs = json.loads((seed_dir / "MEDICAL_COSTS.json").read_text(encoding="utf-8"))
    schemes = json.loads((seed_dir / "HEALTH_SCHEMES.json").read_text(encoding="utf-8"))

    if data_mode == "synthetic_demo":
        for district in MP_DISTRICTS:
            name = district["name"]
            for code, extra in (("A", 0), ("B", 80)):
                hid = f"SYN-MP-{name.replace(' ', '-')}-{code}"
                label = f"Demo {name} {code} [SYNTHETIC]"
                hospitals.append(dict(
                    hospital_id=hid, hospital_name=label, category="private_hospital",
                    district=name, city=name, division=district["division"], state="Madhya Pradesh",
                    locality=None, address=f"{name} [SYNTHETIC]", latitude=None, longitude=None,
                    coordinate_status="unavailable", specialties=["General Medicine", "Ophthalmology", "Cardiology", "Neurology", "Dermatology", "Orthopaedics", "Paediatrics", "Gynaecology", "ENT", "Dentistry", "Oncology", "Psychiatry", "Urology", "Nephrology", "Pulmonology", "General Surgery"],
                    facilities=["OPD", "IPD", "Laboratory", "X-ray", "CT", "MRI", "ICU", "NICU", "Ambulance", "Emergency", "Dialysis"],
                    doctors=[dict(name=f"Demo Dr {code}{idx} [SYNTHETIC]", specialty=spec,
                                  service_key=svc, demo_slot="morning" if code=="A" else "evening",
                                  source_url=None)
                             for idx, (spec, svc) in enumerate([
                                 ("General Medicine", "OPD"), ("Ophthalmology", "OPD_EYE"),
                                 ("Cardiology", "OPD_CARD"), ("Paediatrics", "OPD_CHILD"),
                                 ("Dermatology", "OPD_SKIN"), ("Gynaecology", "OPD_GYN"),
                                 ("Orthopaedics", "OPD_ORTHO"), ("ENT", "OPD_ENT"),
                                 ("Neurology", "OPD_NEURO"), ("Dentistry", "OPD_DENT"),
                                 ("Oncology", "OPD_CANCER"), ("Psychiatry", "OPD_PSY"),
                                 ("Urology", "OPD_URO"), ("Nephrology", "OPD_KIDNEY"),
                                 ("Pulmonology", "OPD_LUNG"), ("General Surgery", "OPD_SURG")
                             ], 1)], official_website=None,
                    source_url=None, map_search=None, verification_status="synthetic_demo"))
                for key, title, category, unit, base in (
                    ("OPD", "General OPD consultation · सामान्य परामर्श", "consultation", "visit", 250),
                    ("OPD_CARD", "Cardiology heart specialist · हृदय रोग विशेषज्ञ", "consultation", "visit", 500),
                    ("OPD_NEURO", "Neurology brain specialist · तंत्रिका रोग विशेषज्ञ", "consultation", "visit", 650),
                    ("OPD_SKIN", "Dermatology skin hair · त्वचा और बाल", "consultation", "visit", 400),
                    ("OPD_ORTHO", "Orthopaedics bone joint · हड्डी और जोड़", "consultation", "visit", 450),
                    ("OPD_CHILD", "Paediatrics child specialist · बाल रोग", "consultation", "visit", 350),
                    ("OPD_GYN", "Gynaecology pregnancy · स्त्री रोग व गर्भावस्था", "consultation", "visit", 450),
                    ("OPD_ENT", "ENT ear nose throat · कान नाक गला", "consultation", "visit", 350),
                    ("OPD_DENT", "Dental dentist · दंत चिकित्सक", "consultation", "visit", 300),
                    ("OPD_EYE", "Ophthalmology eye doctor · नेत्र विशेषज्ञ", "consultation", "visit", 350),
                    ("OPD_PSY", "Psychiatry mental health · मनोचिकित्सा", "consultation", "visit", 550),
                    ("OPD_KIDNEY", "Nephrology kidney · गुर्दा विशेषज्ञ", "consultation", "visit", 600),
                    ("OPD_URO", "Urology · मूत्र रोग", "consultation", "visit", 550),
                    ("OPD_GASTRO", "Gastroenterology stomach liver · पेट और लिवर", "consultation", "visit", 550),
                    ("OPD_LUNG", "Pulmonology lungs asthma · फेफड़े और दमा", "consultation", "visit", 500),
                    ("OPD_CANCER", "Oncology cancer · कैंसर विशेषज्ञ", "consultation", "visit", 650),
                    ("OPD_DIAB", "Endocrinology diabetes thyroid · मधुमेह और थायरॉइड", "consultation", "visit", 450),
                    ("OPD_SURG", "General surgery consultation · सर्जन परामर्श", "consultation", "visit", 500),
                    ("DIET", "Diet nutrition counselling · पोषण परामर्श", "consultation", "visit", 350),
                    ("TELE", "Online video consultation · वीडियो परामर्श", "consultation", "visit", 200),
                    ("FOLLOWUP", "Follow up consultation · दोबारा परामर्श", "consultation", "visit", 150),
                    ("CBC", "Complete blood count CBC · खून की जाँच", "diagnostic", "test", 180),
                    ("EYE_TEST", "Eye test vision check · आँखों की जाँच", "diagnostic", "test", 200),
                    ("ECG", "Electrocardiogram ECG · ईसीजी", "diagnostic", "test", 300),
                    ("GLUCOSE", "Blood sugar glucose fasting · खाली पेट शुगर", "diagnostic", "test", 90),
                    ("PPBS", "Post meal blood sugar · भोजन बाद शुगर", "diagnostic", "test", 100),
                    ("HBA1C", "HbA1c diabetes · तीन महीने की शुगर", "diagnostic", "test", 450),
                    ("LFT", "Liver function test · लिवर की जाँच", "diagnostic", "test", 650),
                    ("KFT", "Kidney function test RFT · किडनी की जाँच", "diagnostic", "test", 600),
                    ("CREAT", "Serum creatinine · क्रिएटिनिन", "diagnostic", "test", 180),
                    ("LIPID", "Lipid profile cholesterol · कोलेस्ट्रॉल", "diagnostic", "test", 500),
                    ("THYROID", "Thyroid profile T3 T4 TSH · थायरॉइड", "diagnostic", "test", 450),
                    ("HB", "Haemoglobin Hb · हीमोग्लोबिन", "diagnostic", "test", 100),
                    ("IRON", "Iron profile · आयरन", "diagnostic", "test", 500),
                    ("B12", "Vitamin B12 · विटामिन बी12", "diagnostic", "test", 700),
                    ("VITD", "Vitamin D · विटामिन डी", "diagnostic", "test", 850),
                    ("CA", "Calcium · कैल्शियम", "diagnostic", "test", 200),
                    ("URIC", "Uric acid · यूरिक एसिड", "diagnostic", "test", 180),
                    ("ESR", "ESR · ईएसआर", "diagnostic", "test", 120),
                    ("CRP", "C reactive protein · सीआरपी", "diagnostic", "test", 350),
                    ("GROUP", "Blood group Rh · रक्त समूह", "diagnostic", "test", 150),
                    ("URINE", "Urine routine · पेशाब की जाँच", "diagnostic", "test", 120),
                    ("CULTURE", "Urine culture · यूरिन कल्चर", "diagnostic", "test", 600),
                    ("STOOL", "Stool test · मल की जाँच", "diagnostic", "test", 150),
                    ("DENGUE", "Dengue NS1 · डेंगू", "diagnostic", "test", 550),
                    ("MALARIA", "Malaria test · मलेरिया", "diagnostic", "test", 250),
                    ("TYPHOID", "Typhoid test · टाइफाइड", "diagnostic", "test", 280),
                    ("TB", "TB sputum test · टीबी बलगम जाँच", "diagnostic", "test", 450),
                    ("COVID", "COVID RT PCR · कोविड", "diagnostic", "test", 550),
                    ("HIV", "HIV screening · एचआईवी जाँच", "diagnostic", "test", 400),
                    ("HEPB", "Hepatitis B screening · हेपेटाइटिस बी", "diagnostic", "test", 350),
                    ("PREG", "Pregnancy test · गर्भावस्था जाँच", "diagnostic", "test", 180),
                    ("PAP", "Pap smear · पैप स्मीयर", "diagnostic", "test", 650),
                    ("BIOPSY", "Biopsy · बायोप्सी", "diagnostic", "test", 2400),
                    ("ALLERGY", "Allergy test · एलर्जी", "diagnostic", "test", 1500),
                    ("BP", "Blood pressure BP check · रक्तचाप", "diagnostic", "test", 50),
                    ("ECHO", "2D echo heart · हृदय की इको जाँच", "diagnostic", "test", 1400),
                    ("TMT", "Treadmill stress test · टीएमटी", "diagnostic", "test", 1300),
                    ("EEG", "EEG brain · ईईजी", "diagnostic", "test", 1200),
                    ("PFT", "Lung function spirometry · फेफड़ों की जाँच", "diagnostic", "test", 650),
                    ("HEARING", "Hearing test audiometry · सुनने की जाँच", "diagnostic", "test", 500),
                    ("XR_CHEST_PA", "Chest X-ray PA · छाती का एक्स रे", "diagnostic", "test", 350),
                    ("XR_BONE", "Bone X-ray fracture · हड्डी का एक्स रे", "diagnostic", "test", 400),
                    ("USG", "Ultrasound sonography abdomen · पेट का अल्ट्रासाउंड", "diagnostic", "test", 800),
                    ("USG_PREG", "Pregnancy ultrasound · गर्भावस्था अल्ट्रासाउंड", "diagnostic", "test", 1100),
                    ("CT", "CT scan head · सिर का सीटी स्कैन", "diagnostic", "test", 2500),
                    ("CT_CHEST", "Chest CT scan · छाती का सीटी स्कैन", "diagnostic", "test", 3200),
                    ("MRI", "Brain MRI scan · दिमाग की एमआरआई", "diagnostic", "test", 4500),
                    ("MRI_SPINE", "Spine MRI scan · रीढ़ की एमआरआई", "diagnostic", "test", 5000),
                    ("MAMMO", "Mammography · मैमोग्राफी", "diagnostic", "test", 1600),
                    ("ENDO", "Endoscopy · एंडोस्कोपी", "diagnostic", "test", 2200),
                    ("COLON", "Colonoscopy · कोलोनोस्कोपी", "diagnostic", "test", 3500),
                    ("DIALYSIS", "Kidney dialysis · डायलिसिस", "procedure", "session", 1900),
                    ("PHYSIO", "Physiotherapy rehab · फिजियोथेरेपी", "procedure", "session", 450),
                    ("THERAPY", "Psychological counselling · मनोवैज्ञानिक परामर्श", "procedure", "session", 700),
                    ("SPEECH", "Speech therapy · वाणी चिकित्सा", "procedure", "session", 500),
                    ("CHEMO", "Chemotherapy session fee · कीमोथेरेपी सत्र शुल्क", "procedure", "session", 4500),
                    ("RADIO", "Radiation therapy session · विकिरण चिकित्सा", "procedure", "session", 2800),
                    ("DRESS", "Wound dressing · घाव की पट्टी", "procedure", "session", 250),
                    ("SUTURE", "Stitches suturing · टांके", "procedure", "session", 900),
                    ("CAST", "Fracture plaster cast · प्लास्टर", "procedure", "session", 1400),
                    ("VACCINE", "Vaccination administration fee · टीकाकरण सेवा शुल्क", "procedure", "session", 250),
                    ("RCT", "Dental root canal · दाँत की रूट कैनाल", "procedure", "session", 3200),
                    ("TOOTH", "Tooth extraction · दाँत निकालना", "procedure", "session", 800),
                    ("FILL", "Dental filling · दाँत भरना", "procedure", "session", 900),
                    ("SCALE", "Dental cleaning scaling · दाँतों की सफाई", "procedure", "session", 1000),
                    ("CATARACT", "Cataract eye surgery · मोतियाबिंद ऑपरेशन", "treatment_package", "package", 17000),
                    ("APP", "Appendectomy appendix surgery · अपेंडिक्स ऑपरेशन", "treatment_package", "package", 30000),
                    ("HERNIA", "Hernia surgery · हर्निया ऑपरेशन", "treatment_package", "package", 34000),
                    ("CHOLE", "Gallbladder surgery · पित्ताशय ऑपरेशन", "treatment_package", "package", 38000),
                    ("DEL_V", "Normal delivery · सामान्य प्रसव", "treatment_package", "package", 16000),
                    ("DEL_C", "C-section caesarean delivery · सिजेरियन प्रसव", "treatment_package", "package", 35000),
                    ("KNEE", "Knee replacement · घुटना प्रत्यारोपण", "treatment_package", "package", 125000),
                    ("STONE", "Kidney stone surgery · पथरी ऑपरेशन", "treatment_package", "package", 42000),
                    ("ANGIO", "Heart angioplasty · एंजियोप्लास्टी", "treatment_package", "package", 95000),
                    ("CABG", "Heart bypass surgery · बाईपास सर्जरी", "treatment_package", "package", 180000),
                    ("PILES", "Piles surgery · बवासीर ऑपरेशन", "treatment_package", "package", 24000),
                    ("TONSIL", "Tonsil surgery · टॉन्सिल ऑपरेशन", "treatment_package", "package", 22000),
                    ("GENERAL", "General ward room bed · सामान्य वार्ड", "room", "day", 850),
                    ("SHARED", "Shared room · साझा कमरा", "room", "day", 1600),
                    ("PRIVATE", "Private room · निजी कमरा", "room", "day", 2800),
                    ("ICU", "ICU intensive care room · आईसीयू", "room", "day", 6500),
                    ("NICU", "Neonatal NICU room · नवजात गहन देखभाल", "room", "day", 5500),
                    ("ER", "Emergency casualty visit · आपातकालीन सेवा", "additional", "visit", 800),
                    ("AMB", "Ambulance local trip · एम्बुलेंस", "additional", "visit", 950),
                    ("HOME", "Home nursing visit · घर पर नर्सिंग", "additional", "visit", 600),
                    ("SAMPLE", "Home sample collection · घर से नमूना संग्रह", "additional", "visit", 150),
                    ("MED", "Medicines pharmacy allowance · दवा का बजट", "additional", "visit", 500),
                    ("SUPPLY", "Medical consumables · चिकित्सा सामग्री", "additional", "visit", 350),
                    ("REG", "Registration fee · पंजीकरण शुल्क", "additional", "visit", 60),
                ):
                    is_room = category == "room"
                    if is_room and code == "B":
                        continue
                    costs.append(dict(
                        procedure_id=f"{hid}-{key}", service_key=key,
                        procedure_name=f"{title} [SYNTHETIC]", category=category,
                        location=f"{name}, Madhya Pradesh", district=name,
                        provider_category="city" if is_room else "private_hospital", provider_name=None if is_room else label,
                        minimum_cost=None, typical_cost=base+extra, maximum_cost=None,
                        currency="INR", pricing_type="synthetic_demo", unit=unit,
                        source_url="https://github.com/vaibhavv0808/Aarogyam/blob/main/app/db.py",
                        verification_status="synthetic_demo", source_date=None, checked_on=None,
                        source_code=None, room_category=key.lower() if is_room else None, scope_note="Synthetic demo only.",
                        hospital_id=None if is_room else hid, use_scope="city_scenario" if is_room else "provider_scenario", reuse_status="synthetic_demo"))
    _validate_records(hospitals, costs, schemes)

    tmp_path = actual_db_path.with_suffix(".sqlite3.tmp")
    if tmp_path.exists():
        tmp_path.unlink()

    conn = sqlite3.connect(str(tmp_path))
    try:
        conn.execute("PRAGMA foreign_keys = ON;")
        conn.executescript(
            """
            CREATE TABLE facility (
                hospital_id TEXT PRIMARY KEY,
                hospital_name TEXT NOT NULL,
                category TEXT NOT NULL,
                district TEXT NOT NULL,
                city TEXT,
                division TEXT,
                address TEXT NOT NULL,
                locality TEXT,
                latitude REAL,
                longitude REAL,
                coordinate_status TEXT,
                verification_status TEXT,
                map_search TEXT,
                payload TEXT NOT NULL
            );

            CREATE TABLE doctor (
                doctor_id TEXT PRIMARY KEY,
                hospital_id TEXT NOT NULL,
                display_name TEXT NOT NULL,
                specialty TEXT NOT NULL,
                source_url TEXT,
                FOREIGN KEY (hospital_id) REFERENCES facility(hospital_id)
            );

            CREATE TABLE price (
                procedure_id TEXT PRIMARY KEY,
                service_key TEXT NOT NULL,
                procedure_name TEXT NOT NULL,
                category TEXT NOT NULL,
                hospital_id TEXT,
                pricing_type TEXT NOT NULL,
                use_scope TEXT NOT NULL,
                unit TEXT NOT NULL,
                location TEXT NOT NULL,
                district TEXT,
                room_category TEXT,
                minimum_cost REAL,
                typical_cost REAL,
                maximum_cost REAL,
                source_url TEXT NOT NULL,
                source_date TEXT,
                verification_status TEXT,
                reuse_status TEXT,
                payload TEXT NOT NULL,
                FOREIGN KEY (hospital_id) REFERENCES facility(hospital_id)
            );

            CREATE TABLE scheme (
                scheme_id TEXT PRIMARY KEY,
                family TEXT NOT NULL,
                discover_all TEXT NOT NULL,
                payload TEXT NOT NULL
            );

            CREATE TABLE card (
                card_id TEXT PRIMARY KEY,
                locale TEXT NOT NULL,
                intent TEXT NOT NULL,
                approved_text TEXT NOT NULL,
                source_url TEXT NOT NULL,
                target_id TEXT
            );

            CREATE TABLE metadata (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE INDEX idx_price_service_key ON price(service_key);
            CREATE INDEX idx_price_hospital_id ON price(hospital_id);
            CREATE INDEX idx_price_category ON price(category);
            CREATE INDEX idx_price_use_scope ON price(use_scope);
            CREATE INDEX idx_price_district ON price(district);
            CREATE INDEX idx_doctor_hospital_id ON doctor(hospital_id);
            CREATE INDEX idx_facility_category ON facility(category);
            CREATE INDEX idx_facility_district ON facility(district);
            CREATE INDEX idx_facility_city ON facility(city);
            """
        )

        doctor_count = 0
        for h in hospitals:
            district = h.get("district") or infer_district_from_text(h.get("address")) or "Bhopal"
            city = h.get("city") or district
            division = h.get("division") or district
            locality = h.get("locality") or _extract_locality(h.get("address"))
            conn.execute(
                """
                INSERT INTO facility (
                    hospital_id, hospital_name, category, district, city, division,
                    address, locality, latitude, longitude, coordinate_status,
                    verification_status, map_search, payload
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    h["hospital_id"],
                    h["hospital_name"],
                    h["category"],
                    district,
                    city,
                    division,
                    h["address"],
                    locality,
                    h.get("latitude"),
                    h.get("longitude"),
                    h.get("coordinate_status"),
                    h.get("verification_status"),
                    h.get("map_search"),
                    json.dumps({**h, "district": district, "city": city, "division": division, "locality": locality}, ensure_ascii=False),
                ),
            )
            for idx, doc in enumerate(h.get("doctors") or [], start=1):
                doc_id = f"{h['hospital_id']}-D{idx:02d}"
                conn.execute(
                    """
                    INSERT INTO doctor (doctor_id, hospital_id, display_name, specialty, source_url)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (doc_id, h["hospital_id"], doc["name"], doc["specialty"], doc.get("source_url")),
                )
                doctor_count += 1

        for c in costs:
            c_district = c.get("district") or infer_district_from_text(c.get("location"))
            conn.execute(
                """
                INSERT INTO price (
                    procedure_id, service_key, procedure_name, category, hospital_id,
                    pricing_type, use_scope, unit, location, district, room_category,
                    minimum_cost, typical_cost, maximum_cost, source_url, source_date,
                    verification_status, reuse_status, payload
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    c["procedure_id"],
                    c["service_key"],
                    c["procedure_name"],
                    c["category"],
                    c.get("hospital_id"),
                    c["pricing_type"],
                    c["use_scope"],
                    c["unit"],
                    c["location"],
                    c_district,
                    c.get("room_category"),
                    c.get("minimum_cost"),
                    c.get("typical_cost"),
                    c.get("maximum_cost"),
                    c["source_url"],
                    c.get("source_date"),
                    c.get("verification_status"),
                    c.get("reuse_status"),
                    json.dumps({**c, "district": c_district}, ensure_ascii=False),
                ),
            )

        for s in schemes:
            conn.execute(
                """
                INSERT INTO scheme (scheme_id, family, discover_all, payload)
                VALUES (?, ?, ?, ?)
                """,
                (
                    s["scheme_id"],
                    s["family"],
                    json.dumps(s.get("discover_all") or [], ensure_ascii=False),
                    json.dumps(s, ensure_ascii=False),
                ),
            )

        for card in APPROVED_CARDS:
            conn.execute(
                """
                INSERT INTO card (card_id, locale, intent, approved_text, source_url, target_id)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    card["card_id"],
                    card["locale"],
                    card["intent"],
                    card["approved_text"],
                    card["source_url"],
                    card.get("target_id"),
                ),
            )

        conn.execute(
            "INSERT INTO metadata (key, value) VALUES ('data_mode', ?)",
            (data_mode,),
        )
        conn.commit()
    finally:
        conn.close()

    tmp_path.replace(actual_db_path)

    return {
        "facilities": len(hospitals),
        "doctors": doctor_count,
        "prices": len(costs),
        "schemes": len(schemes),
        "cards": len(APPROVED_CARDS),
        "data_mode": data_mode,
        "db_path": str(actual_db_path),
    }


def open_readonly(db_path: Path | None = None) -> sqlite3.Connection:
    """Open the seeded SQLite database strictly in read-only URI mode."""
    target = db_path if db_path is not None else DB_PATH
    uri = f"file:{target.resolve().as_posix()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


class CatalogRepository:
    """Read-only repository backed by the seeded SQLite catalogue (lazy-initializes if cold)."""

    def __init__(self, db_path: Path | None = None) -> None:
        self.db_path = db_path if db_path is not None else resolve_db_path()

    def _conn(self) -> sqlite3.Connection:
        if not self.db_path.is_file():
            info = seed_database(db_path=self.db_path)
            self.db_path = Path(info["db_path"])
        return open_readonly(self.db_path)

    def get_counts(self) -> dict[str, int]:
        conn = self._conn()
        try:
            return {
                "facilities": conn.execute("SELECT COUNT(*) FROM facility").fetchone()[0],
                "doctors": conn.execute("SELECT COUNT(*) FROM doctor").fetchone()[0],
                "prices": conn.execute("SELECT COUNT(*) FROM price").fetchone()[0],
                "schemes": conn.execute("SELECT COUNT(*) FROM scheme").fetchone()[0],
                "cards": conn.execute("SELECT COUNT(*) FROM card").fetchone()[0],
                "geocoded_facilities": conn.execute(
                    "SELECT COUNT(*) FROM facility WHERE latitude IS NOT NULL AND longitude IS NOT NULL"
                ).fetchone()[0],
                "districts_covered": conn.execute(
                    "SELECT COUNT(DISTINCT district) FROM facility"
                ).fetchone()[0],
            }
        finally:
            conn.close()

    def get_facilities(self) -> list[dict[str, Any]]:
        conn = self._conn()
        try:
            rows = conn.execute(
                "SELECT hospital_id, district, city, division, locality, payload FROM facility ORDER BY district, hospital_id"
            ).fetchall()
            result: list[dict[str, Any]] = []
            for r in rows:
                item = json.loads(r["payload"])
                item["district"] = r["district"]
                item["city"] = r["city"]
                item["division"] = r["division"]
                item["locality"] = r["locality"]
                if item["hospital_id"] == "H03":
                    item["attribution"] = "© OpenStreetMap contributors (ODbL) via Mapcarta"
                result.append(item)
            return result
        finally:
            conn.close()

    def get_district_summaries(self) -> list[dict[str, Any]]:
        conn = self._conn()
        try:
            fac_rows = conn.execute(
                """
                SELECT district,
                       COUNT(*) AS facility_count,
                       SUM(CASE WHEN latitude IS NOT NULL AND longitude IS NOT NULL THEN 1 ELSE 0 END) AS geocoded_count
                FROM facility
                GROUP BY district
                """
            ).fetchall()
            price_rows = conn.execute(
                """
                SELECT district,
                       COUNT(*) AS price_count,
                       SUM(CASE WHEN use_scope IN ('provider_scenario', 'city_scenario') THEN 1 ELSE 0 END) AS estimable_count
                FROM price
                WHERE district IS NOT NULL AND use_scope != 'audit_only'
                GROUP BY district
                """
            ).fetchall()
            fmap = {r["district"]: dict(r) for r in fac_rows}
            pmap = {r["district"]: dict(r) for r in price_rows}
            out: list[dict[str, Any]] = []
            for d in MP_DISTRICTS:
                name = d["name"]
                fi = fmap.get(name, {})
                pi = pmap.get(name, {})
                out.append({
                    "district_id": d["district_id"],
                    "name": name,
                    "name_hi": d["name_hi"],
                    "division": d["division"],
                    "division_hi": d["division_hi"],
                    "location_label": d["location_label"],
                    "nic_url": d["nic_url"],
                    "facility_count": int(fi.get("facility_count") or 0),
                    "geocoded_count": int(fi.get("geocoded_count") or 0),
                    "price_count": int(pi.get("price_count") or 0),
                    "estimable_count": int(pi.get("estimable_count") or 0),
                })
            return out
        finally:
            conn.close()

    def get_doctors(self) -> list[dict[str, Any]]:
        conn = self._conn()
        try:
            rows = conn.execute(
                """
                SELECT d.doctor_id, d.hospital_id, d.display_name, d.specialty, d.source_url,
                       f.hospital_name, f.locality
                FROM doctor d
                JOIN facility f ON f.hospital_id = d.hospital_id
                ORDER BY d.doctor_id
                """
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    def get_prices(self) -> list[dict[str, Any]]:
        conn = self._conn()
        try:
            rows = conn.execute("SELECT payload FROM price ORDER BY rowid").fetchall()
            return [json.loads(r["payload"]) for r in rows]
        finally:
            conn.close()

    def get_price_map(self) -> dict[str, dict[str, Any]]:
        return {p["procedure_id"]: p for p in self.get_prices()}

    def get_schemes(self) -> list[dict[str, Any]]:
        conn = self._conn()
        try:
            rows = conn.execute("SELECT payload FROM scheme ORDER BY rowid").fetchall()
            return [json.loads(r["payload"]) for r in rows]
        finally:
            conn.close()

    def get_cards(self) -> list[dict[str, Any]]:
        conn = self._conn()
        try:
            rows = conn.execute("SELECT * FROM card ORDER BY card_id").fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    def get_data_mode(self) -> str:
        conn = self._conn()
        try:
            row = conn.execute("SELECT value FROM metadata WHERE key = 'data_mode'").fetchone()
            return str(row["value"]) if row else CURRENT_DATA_MODE
        except sqlite3.OperationalError:
            return CURRENT_DATA_MODE
        finally:
            conn.close()

    def get_source_metadata(self) -> dict[str, Any]:
        mode = self.get_data_mode()
        return {
            "data_mode": mode,
            "is_synthetic": mode == "synthetic_demo",
            "city_scope": (
                "SYNTHETIC DEMO FIXTURES — not real prices or hospitals"
                if mode == "synthetic_demo"
                else "All 55 Districts of Madhya Pradesh (verified tariffs primarily in Bhopal; select listings in Indore, Gwalior, Jabalpur & Ujjain)"
            ),
            "checked_on": "2026-12-20",
            "timezone": "Asia/Kolkata",
            "data_disclaimer": (
                "Indicative published references only. No live appointment slots, "
                "final hospital bills, synthetic prices, or confirmed reimbursement rates."
            ),
            "osm_attribution": "H03 coordinates via Mapcarta, © OpenStreetMap contributors (ODbL).",
            "redistribution_note": (
                "Records marked reuse_status='permission_not_confirmed' are excluded from commercial exports."
            ),
            "market_context": [
                {
                    "id": "M1",
                    "stat": "42.7%",
                    "label": "Household out-of-pocket share of India's total health expenditure (FY 2023–24, MoHFW NHA).",
                    "url": "https://www.pib.gov.in/PressReleaseIframePage.aspx?Lang=1&PRID=2336478&Reg=3",
                },
                {
                    "id": "M2",
                    "stat": "₹6,631 vs ₹50,508",
                    "label": "All-India mean OOP spend per hospitalization excl. childbirth (public vs private, MoSPI NSS 80th round, 2025). Context only, not a price quote.",
                    "url": "https://www.pib.gov.in/PressReleasePage.aspx?PRID=2253752&lang=1&reg=3",
                },
                {
                    "id": "M5",
                    "stat": "MP: Public ₹4,647 · Charitable ₹34,861 · Private ₹50,601 · All ₹31,161",
                    "label": "Madhya Pradesh mean OOP spend per hospitalization excl. childbirth (MoSPI 2025 survey, published 2026). State context only.",
                    "url": "https://mospi.gov.in/uploads/publications_reports/publications_reports1776676412084_2b4f2b5c-2f1c-446b-8fa3-ec8f125b2b66_Final_Report_no_596_Health_%282%29.pdf#page=73",
                },
                {
                    "id": "M3",
                    "stat": "53%",
                    "label": "Of 12,000 online respondents lacked full final-bill itemization (LocalCircles, Apr 2024; self-selected sample).",
                    "url": "https://www.localcircles.com/a/press/page/world-health-day-survey",
                },
            ],
        }
