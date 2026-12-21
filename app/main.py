"""FastAPI single-origin server for Bhopal Care Navigator."""

from __future__ import annotations

import os
import secrets
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal

from fastapi.middleware.gzip import GZipMiddleware
from fastapi import Depends, FastAPI, HTTPException, Request, Response, status
from fastapi.responses import FileResponse, JSONResponse
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.bill_analyzer import (
    SYNTHETIC_BILL_SAMPLES,
    analyze_bill_text,
    extract_text_from_image_bytes,
    is_ocr_available,
    render_synthetic_bill_png,
)
from app.public_directory import DIRECTORY, FACILITY_COUNT, find_public_facilities
from app.pdf_report import generate_care_plan_pdf
from app.cards import PREFERENCE_FLIP_FIXTURES
from app.db import CatalogRepository, resolve_db_path, seed_database
from app.estimator import BHOPAL_LOCATION, compute_estimate
from app.optimizer import optimize_budget
from app.ranker import compare_hospitals
from app.retrieval import GuideRetriever
from app.schemes_engine import match_schemes

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"

repo = CatalogRepository(resolve_db_path())
retriever: GuideRetriever | None = None
boot_counts: dict[str, int] = {}
security = HTTPBasic(auto_error=False)


def ensure_ready() -> None:
    """Initialize SQLite catalogue and hybrid retriever lazily if cold (serverless/ephemeral safe)."""
    global retriever, boot_counts
    if not repo.db_path.is_file() or not boot_counts:
        boot_counts = seed_database(db_path=repo.db_path)
        if boot_counts.get("db_path"):
            repo.db_path = Path(boot_counts["db_path"])
    if retriever is None:
        retriever = GuideRetriever()


# Lightweight in-memory rate limit (no request bodies or queries logged)
RATE_LIMIT_MAX = 120
RATE_LIMIT_WINDOW_S = 60.0
_rate_buckets: dict[str, deque[float]] = defaultdict(deque)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    ensure_ready()
    yield


app = FastAPI(
    title="Aarogyam — Health Services Navigator",
    description="Informational bilingual healthcare cost optimization & navigation platform. No diagnoses, prescriptions, live slots, or binding quotes.",
    version="0.7.0",
    lifespan=lifespan,
    docs_url="/api/docs",
    redoc_url=None,
)


@app.exception_handler(Exception)
async def safe_unhandled_exception(_request: Request, _exc: Exception):
    return JSONResponse(
        status_code=500,
        content={"detail": "An unexpected error occurred. Please retry."},
        headers={"Cache-Control": "no-store"},
    )


app.add_middleware(GZipMiddleware, minimum_size=2048, compresslevel=4)


@app.middleware("http")
async def security_and_rate_limit(request: Request, call_next):
    path = request.url.path
    if path.startswith("/api/"):
        ip = request.client.host if request.client else "local"
        now = time.monotonic()
        bucket = _rate_buckets[ip]
        while bucket and now - bucket[0] > RATE_LIMIT_WINDOW_S:
            bucket.popleft()
        if len(bucket) >= RATE_LIMIT_MAX:
            return JSONResponse(
                status_code=429,
                content={"detail": "Too many requests. Please wait a moment and retry."},
                headers={"Cache-Control": "no-store"},
            )
        bucket.append(now)

    response: Response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; script-src 'self'; style-src 'self'; "
        "img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self';"
    )
    if path.startswith("/api/") or path == "/health":
        response.headers["Cache-Control"] = "no-store"
    return response


# --- Auth helper for read-only admin evidence audit ---

def require_admin(credentials: HTTPBasicCredentials | None = Depends(security)) -> str:
    env_user = os.environ.get("ADMIN_USERNAME")
    env_pass = os.environ.get("ADMIN_PASSWORD")
    if not env_user or not env_pass:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Admin audit route disabled: set ADMIN_USERNAME and ADMIN_PASSWORD environment variables.",
        )
    if credentials is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required.",
            headers={"WWW-Authenticate": 'Basic realm="Bhopal Care Navigator Audit"'},
        )
    ok_user = secrets.compare_digest(credentials.username.encode("utf-8"), env_user.encode("utf-8"))
    ok_pass = secrets.compare_digest(credentials.password.encode("utf-8"), env_pass.encode("utf-8"))
    if not (ok_user and ok_pass):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid credentials.",
            headers={"WWW-Authenticate": 'Basic realm="Bhopal Care Navigator Audit"'},
        )
    return env_user


# --- Pydantic request schemas ---

class EstimateLine(BaseModel):
    procedure_id: str = Field(..., min_length=1, max_length=64)
    qty: int = Field(default=1, ge=1, le=365)


class EstimateRequest(BaseModel):
    lines: list[EstimateLine] = Field(default_factory=list, max_length=25)
    location: str = Field(default=BHOPAL_LOCATION, max_length=80)
    scenario_type: Literal["auto", "city_scenario", "provider_scenario"] = "auto"
    hospital_id: str | None = Field(default=None, max_length=16)
    room_category: str | None = Field(default=None, max_length=40)
    strict: bool = False


class WeightsModel(BaseModel):
    features: float = Field(default=4.0, ge=0.0, le=10.0)
    locality: float = Field(default=3.0, ge=0.0, le=10.0)
    budget: float = Field(default=2.0, ge=0.0, le=10.0)
    distance: float = Field(default=1.0, ge=0.0, le=10.0)


class CompareRequest(BaseModel):
    hospital_ids: list[str] = Field(..., min_length=2, max_length=3)
    service_key: str | None = Field(default=None, max_length=64)
    requested_features: list[str] = Field(default_factory=list, max_length=15)
    preferred_locality: str | None = Field(default=None, max_length=80)
    budget_cap_inr: float | None = Field(default=None, gt=0, le=10_000_000)
    weights: WeightsModel | None = None
    distances_km: dict[str, float] = Field(default_factory=dict)


class GuideRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=300)
    locale: Literal["en", "hi"] = "en"
    previous_intent: str | None = Field(default=None, max_length=40)
    previous_district: str | None = Field(default=None, max_length=64)
    previous_service: str | None = Field(default=None, max_length=64)
    previous_specialty: str | None = Field(default=None, max_length=64)
    previous_hospitals: list[str] = Field(default_factory=list, max_length=5)
    previous_budget_inr: float | None = Field(default=None, gt=0, le=10_000_000)
    distances_km: dict[str, float] = Field(default_factory=dict)


class OptimizeRequest(BaseModel):
    budget_inr: float = Field(..., gt=0, le=10_000_000)
    district: str = Field(default="Bhopal", min_length=1, max_length=64)
    service_key: str = Field(..., min_length=1, max_length=64)
    max_distance_km: float | None = Field(default=None, gt=0, le=500)
    facility_preference: Literal["any", "government", "private", "clinic", "diagnostic"] = "any"
    room_category: Literal["", "general", "semi_private", "private", "icu"] = ""
    stay_days: int = Field(default=1, ge=1, le=30)
    coverage_info: Literal["none", "pmjay_card", "cghs", "private", "unsure"] = "none"
    age_years: int | None = Field(default=None, ge=0, le=120)
    household_category: Literal["unknown", "secc_bpl_aay", "nf_sambal_ews", "general_apl", "govt_employee"] = "unknown"
    care_need: Literal["", "delivery", "sick_infant", "child_screening", "senior_care", "hospitalization"] = ""
    distances_km: dict[str, float] = Field(default_factory=dict)


class SchemeMatchRequest(BaseModel):
    state: str = Field(default="MP", min_length=2, max_length=32)
    age_years: int | None = Field(default=None, ge=0, le=120)
    household_category: Literal["unknown", "secc_bpl_aay", "nf_sambal_ews", "general_apl", "govt_employee"] = "unknown"
    care_need: Literal["", "delivery", "sick_infant", "child_screening", "senior_care", "hospitalization"] = ""
    existing_cover: Literal["none", "pmjay_card", "cghs", "private", "unsure"] = "none"
    region_filter: Literal["all", "national", "mp"] = "all"


# --- Public API routes ---

@app.get("/health")
def health() -> dict[str, Any]:
    ensure_ready()
    counts = repo.get_counts()
    data_mode = repo.get_data_mode()
    return {
        "status": "ok",
        "ready": bool(retriever and retriever.is_ready and repo.db_path.is_file()),
        "retrieval_ready": bool(retriever and retriever.is_ready),
        "data_mode": data_mode,
        "is_synthetic": data_mode == "synthetic_demo",
        "dataset_counts": counts,
        "public_directory": {"districts": len(DIRECTORY), "facilities": FACILITY_COUNT},
        "persistence_note": "Ephemeral SQLite re-seeded from source JSON on container startup.",
        "timezone": "Asia/Kolkata",
    }


@app.get("/api/catalog")
def get_catalog() -> dict[str, Any]:
    facilities = repo.get_facilities()
    doctors = repo.get_doctors()
    prices = repo.get_prices()
    districts = repo.get_district_summaries()

    specialties = sorted({s for f in facilities for s in (f.get("specialties") or [])})
    localities = sorted({f["locality"] for f in facilities if f.get("locality")})
    localities_by_district: dict[str, list[str]] = {}
    for f in facilities:
        if f.get("locality") and f.get("district"):
            localities_by_district.setdefault(f["district"], [])
            if f["locality"] not in localities_by_district[f["district"]]:
                localities_by_district[f["district"]].append(f["locality"])
    for d in localities_by_district:
        localities_by_district[d].sort()
    cities = sorted({f["city"] for f in facilities if f.get("city")})
    categories = sorted({f["category"] for f in facilities})
    services_map: dict[str, dict[str, Any]] = {}
    for p in prices:
        if p.get("use_scope") == "audit_only" or p.get("location", "").endswith("Delhi"):
            continue
        if p.get("district") is None and p["location"] != BHOPAL_LOCATION:
            continue
        sk = p["service_key"]
        if sk not in services_map:
            services_map[sk] = {
                "service_key": sk,
                "label": p["procedure_name"].split(" with Dr.")[0].split(", Dr ")[0].split(", Metropolis")[0].split(", Redcliffe")[0],
                "category": p["category"],
                "scopes": [],
            }
        if p["use_scope"] not in services_map[sk]["scopes"]:
            services_map[sk]["scopes"].append(p["use_scope"])

    return {
        "districts": districts,
        "public_directory": DIRECTORY,
        "cities": cities,
        "facilities": facilities,
        "doctors": doctors,
        "prices": {
            "provider_scenario": [p for p in prices if p["use_scope"] == "provider_scenario"],
            "city_scenario": [p for p in prices if p["use_scope"] == "city_scenario"],
            "listing_only": [p for p in prices if p["use_scope"] == "listing_only"],
            "reference_only": [p for p in prices if p["use_scope"] == "reference_only" and p["location"] == BHOPAL_LOCATION],
            "out_of_city_reference": [p for p in prices if p["location"] != BHOPAL_LOCATION and p.get("district") is None],
            "audit_only_ids": [p["procedure_id"] for p in prices if p["use_scope"] == "audit_only"],
        },
        "services": sorted(services_map.values(), key=lambda x: x["service_key"]),
        "specialties": specialties,
        "localities": localities,
        "localities_by_district": localities_by_district,
        "categories": categories,
        "source_metadata": repo.get_source_metadata(),
    }


@app.get("/api/districts")
def get_districts() -> dict[str, Any]:
    districts = repo.get_district_summaries()
    return {
        "count": len(districts),
        "districts": districts,
    }


@app.post("/api/estimate")
def estimate_cost(req: EstimateRequest) -> dict[str, Any]:
    price_map = repo.get_price_map()
    try:
        return compute_estimate(
            [line.model_dump() for line in req.lines],
            price_map,
            location=req.location,
            scenario_type=req.scenario_type,
            hospital_id=req.hospital_id,
            room_category=req.room_category,
            strict=req.strict,
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc


@app.post("/api/compare")
def compare(req: CompareRequest) -> dict[str, Any]:
    facilities = repo.get_facilities()
    prices = repo.get_prices()
    try:
        return compare_hospitals(
            req.hospital_ids,
            facilities,
            prices,
            service_key=req.service_key,
            requested_features=req.requested_features,
            preferred_locality=req.preferred_locality,
            budget_cap_inr=req.budget_cap_inr,
            weights=req.weights.model_dump() if req.weights else None,
            distances_km=req.distances_km,
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc


@app.post("/api/guide")
def guide(req: GuideRequest) -> dict[str, Any]:
    ensure_ready()
    assert retriever is not None
    cleaned = req.query.strip()
    if not cleaned:
        raise HTTPException(status_code=422, detail="Query cannot be empty.")
    result = retriever.query(
        cleaned,
        locale=req.locale,
        previous_intent=req.previous_intent,
        previous_district=req.previous_district,
        previous_service=req.previous_service,
        previous_specialty=req.previous_specialty,
        previous_hospitals=req.previous_hospitals,
        previous_budget_inr=req.previous_budget_inr,
        distances_km=req.distances_km,
        facilities=repo.get_facilities(),
        prices=repo.get_prices(),
        schemes=repo.get_schemes(),
        cards=repo.get_cards(),
    )


    if result.get("action") in {"navigate", "clarify", "clarify_service"}:
        result["public_directory"] = find_public_facilities(cleaned, req.previous_district)
    return result


@app.get("/api/schemes")
def get_schemes() -> dict[str, Any]:
    schemes = repo.get_schemes()
    grouped: dict[str, list[dict[str, Any]]] = {}
    for s in schemes:
        grouped.setdefault(s["family"], []).append(s)
    return {
        "schemes": schemes,
        "families": grouped,
        "disclaimer": (
            "Discovery prompts are informational only — not a legal eligibility decision. "
            "Never enter Aadhaar or ABHA numbers here. Always verify at beneficiary.nha.gov.in or helpline 14555."
        ),
    }


@app.post("/api/schemes/match")
def match_schemes_route(req: SchemeMatchRequest) -> dict[str, Any]:
    return match_schemes(
        repo.get_schemes(),
        state=req.state,
        age_years=req.age_years,
        household_category=req.household_category,
        care_need=req.care_need,
        existing_cover=req.existing_cover,
        region_filter=req.region_filter,
    )


@app.post("/api/optimize")
def optimize_route(req: OptimizeRequest) -> dict[str, Any]:
    try:
        return optimize_budget(
            budget_inr=req.budget_inr,
            district=req.district,
            service_key=req.service_key,
            facilities=repo.get_facilities(),
            prices=repo.get_prices(),
            schemes=repo.get_schemes(),
            max_distance_km=req.max_distance_km,
            facility_preference=req.facility_preference,
            room_category=req.room_category,
            stay_days=req.stay_days,
            coverage_info=req.coverage_info,
            age_years=req.age_years,
            household_category=req.household_category,
            care_need=req.care_need,
            distances_km=req.distances_km,
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc


class PlanItemModel(BaseModel):
    label: str = Field(..., min_length=1, max_length=80)
    kind: str = Field(default="Visit", max_length=24)
    dueISO: str = Field(default="", max_length=16)
    plannedINR: float = Field(default=0.0, ge=0.0, le=100_000_000)
    actualINR: float = Field(default=0.0, ge=0.0, le=100_000_000)
    note: str = Field(default="", max_length=140)
    done: bool = False


class PlanPdfRequest(BaseModel):
    items: list[PlanItemModel] = Field(default_factory=list, max_length=100)
    target_budget_inr: float = Field(default=0.0, ge=0.0, le=100_000_000)
    district: str = Field(default="Bhopal", max_length=64)


@app.post("/api/plan/report.pdf")
def export_plan_pdf(req: PlanPdfRequest) -> Response:
    """Return a zero-retention downloadable PDF summary strictly generated in RAM."""
    pdf_bytes = generate_care_plan_pdf(
        [item.model_dump() for item in req.items],
        target_budget_inr=req.target_budget_inr,
        district=req.district,
    )
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": 'attachment; filename="aarogyam-care-plan.pdf"',
            "Cache-Control": "no-store",
        },
    )


@app.get("/api/bills/samples")
def get_bill_samples() -> dict[str, Any]:
    return {
        "ocr_engine_available": is_ocr_available(),
        "samples": [
            {
                "id": s["id"],
                "title_en": s["title_en"],
                "title_hi": s["title_hi"],
                "district": s["district"],
                "text": s["text"],
                "png_url": f"/api/bills/samples/{s['id']}.png",
            }
            for s in SYNTHETIC_BILL_SAMPLES
        ],
    }


@app.get("/api/bills/samples/{sample_id}.png")
def get_bill_sample_png(sample_id: str) -> Response:
    try:
        png_bytes = render_synthetic_bill_png(sample_id)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return Response(
        content=png_bytes,
        media_type="image/png",
        headers={"Cache-Control": "no-store"},
    )


MAX_BILL_UPLOAD_BYTES = 5 * 1024 * 1024  # 5 MB strict cap, zero disk retention


@app.post("/api/bills/analyze")
async def analyze_bill_route(request: Request) -> dict[str, Any]:
    content_type = (request.headers.get("content-type") or "").lower()
    raw_text = ""
    district = "Bhopal"
    sample_id: str | None = None
    engine_used = "text_parser"
    is_synthetic = False

    if "multipart/form-data" in content_type:
        form = await request.form()
        district = str(form.get("district") or "Bhopal")[:64]
        sample_id = str(form.get("sample_id") or "").strip() or None
        raw_text = str(form.get("bill_text") or "")[:20_000]
        uploaded = form.get("file")
        if uploaded is not None and hasattr(uploaded, "read"):
            filename = (getattr(uploaded, "filename", "") or "").lower()
            data = await uploaded.read(MAX_BILL_UPLOAD_BYTES + 1)
            if len(data) > MAX_BILL_UPLOAD_BYTES:
                raise HTTPException(status_code=413, detail="Uploaded file exceeds 5 MB limit.")
            if filename.endswith((".txt", ".csv")):
                raw_text = data.decode("utf-8", errors="ignore")[:20_000]
                engine_used = "text_file_parser"
            elif filename.endswith((".png", ".jpg", ".jpeg", ".webp")):
                if not is_ocr_available():
                    raise HTTPException(
                        status_code=422,
                        detail=(
                            "Local Tesseract OCR binary is not installed on this server. "
                            "Please paste bill lines, upload a .txt/.csv bill, or run a synthetic sample."
                        ),
                    )
                try:
                    raw_text = extract_text_from_image_bytes(data)[:20_000]
                    engine_used = "tesseract_ocr"
                except Exception as exc:
                    raise HTTPException(status_code=422, detail="Could not read uploaded image file.") from exc
            elif data:
                raise HTTPException(
                    status_code=422,
                    detail="Unsupported file format. Upload .png, .jpg, .webp, .txt, or .csv.",
                )
    else:
        try:
            body = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=422, detail="Invalid JSON request body.") from exc
        if not isinstance(body, dict):
            raise HTTPException(status_code=422, detail="Expected JSON object.")
        district = str(body.get("district") or "Bhopal")[:64]
        sample_id = str(body.get("sample_id") or "").strip() or None
        raw_text = str(body.get("bill_text") or "")[:20_000]

    if sample_id:
        sample = next((s for s in SYNTHETIC_BILL_SAMPLES if s["id"] == sample_id), None)
        if not sample:
            raise HTTPException(status_code=404, detail=f"Unknown sample_id: {sample_id}")
        raw_text = sample["text"]
        district = sample["district"]
        engine_used = "synthetic_sample"
        is_synthetic = True

    if not raw_text.strip():
        raise HTTPException(status_code=422, detail="Provide bill text, upload a supported file, or select a synthetic sample.")

    return analyze_bill_text(
        raw_text,
        repo.get_prices(),
        district=district,
        engine=engine_used,
        is_synthetic=is_synthetic,
    )


# --- Protected read-only admin evidence audit ---

@app.get("/api/admin/audit")
def admin_audit(_user: str = Depends(require_admin)) -> dict[str, Any]:
    facilities = repo.get_facilities()
    prices = repo.get_prices()
    schemes = repo.get_schemes()
    cards = repo.get_cards()

    missing_dates = [
        {"procedure_id": p["procedure_id"], "use_scope": p["use_scope"], "source_url": p["source_url"]}
        for p in prices
        if p.get("source_date") is None
    ]

    key_counts: dict[str, list[str]] = defaultdict(list)
    for p in prices:
        key_counts[p["service_key"]].append(p["procedure_id"])
    duplicate_service_keys = [
        {"service_key": sk, "count": len(pids), "procedure_ids": pids}
        for sk, pids in sorted(key_counts.items())
        if len(pids) > 1
    ]

    conflicting_snapshots = [
        {
            "procedure_id": p["procedure_id"],
            "service_key": p["service_key"],
            "provider_name": p.get("provider_name"),
            "typical_cost": p.get("typical_cost"),
            "verification_status": p.get("verification_status"),
            "use_scope": p.get("use_scope"),
            "scope_note": p.get("scope_note"),
            "source_url": p["source_url"],
        }
        for p in prices
        if p.get("verification_status") == "conflicting_snapshots" or p.get("use_scope") == "audit_only"
    ]

    missing_coordinates = [
        {
            "hospital_id": f["hospital_id"],
            "hospital_name": f["hospital_name"],
            "address": f["address"],
            "coordinate_status": f.get("coordinate_status"),
            "coordinate_review": f.get("coordinate_review"),
            "map_search": f.get("map_search"),
        }
        for f in facilities
        if f.get("latitude") is None or f.get("longitude") is None
    ]

    unlinked_by_scope: dict[str, int] = defaultdict(int)
    unlinked_rows: list[dict[str, Any]] = []
    for p in prices:
        if p.get("hospital_id") is None:
            unlinked_by_scope[p["use_scope"]] += 1
            unlinked_rows.append(
                {
                    "procedure_id": p["procedure_id"],
                    "service_key": p["service_key"],
                    "use_scope": p["use_scope"],
                    "location": p["location"],
                    "source_url": p["source_url"],
                }
            )

    out_of_city = [
        {
            "procedure_id": p["procedure_id"],
            "location": p["location"],
            "provider_name": p.get("provider_name"),
            "source_url": p["source_url"],
        }
        for p in prices
        if p["location"] != BHOPAL_LOCATION
    ]

    rights_summary = {
        "permission_not_confirmed": sum(1 for p in prices if p.get("reuse_status") == "permission_not_confirmed"),
        "commercial_export_eligible": sum(1 for p in prices if p.get("reuse_status") not in (None, "permission_not_confirmed")),
        "rule": "Records lacking confirmed redistribution rights are strictly excluded from commercial exports.",
    }

    assert retriever is not None
    retrieval_eval = retriever.run_evaluation(facilities, prices, schemes, cards)

    # Run the 4 preference-flip fixtures live when verified Bhopal IDs are loaded
    pref_results = []
    fac_ids = {f["hospital_id"] for f in facilities}
    if {"H01", "H04", "H06", "H09", "H12", "H14"}.issubset(fac_ids):
        fx1 = compare_hospitals(["H12", "H06"], facilities, prices, service_key="XR_CHEST_PA")
        pref_results.append({
            "name": PREFERENCE_FLIP_FIXTURES[0]["name"],
            "passed": [x["hospital_id"] for x in fx1["confirmed_evidence"]] == ["H12"] and [x["hospital_id"] for x in fx1["ask_first"]] == ["H06"],
            "observed": f"confirmed={[x['hospital_id'] for x in fx1['confirmed_evidence']]}, ask_first={[x['hospital_id'] for x in fx1['ask_first']]}",
        })
        fx2a = compare_hospitals(["H04", "H14"], facilities, prices, service_key="OPD_INTERNAL", preferred_locality="Shahpura")
        fx2b = compare_hospitals(["H04", "H14"], facilities, prices, service_key="OPD_INTERNAL", preferred_locality="Bawadiya Kalan")
        pref_results.append({
            "name": PREFERENCE_FLIP_FIXTURES[1]["name"],
            "passed": fx2a["ask_first"][0]["score"] == 1.0 and fx2b["confirmed_evidence"][0]["score"] == 1.0,
            "observed": f"Shahpura→H04 score {fx2a['ask_first'][0]['score']}, Bawadiya Kalan→H14 score {fx2b['confirmed_evidence'][0]['score']}",
        })
        fx3 = compare_hospitals(["H06", "H12"], facilities, prices, service_key="XR_CHEST_PA", budget_cap_inr=500)
        pref_results.append({
            "name": PREFERENCE_FLIP_FIXTURES[2]["name"],
            "passed": fx3["criteria_status"]["ask_first"]["budget"]["active"] is False and fx3["criteria_status"]["confirmed_evidence"]["budget"]["active"] is True,
            "observed": f"ask_first budget active={fx3['criteria_status']['ask_first']['budget']['active']}, confirmed budget active={fx3['criteria_status']['confirmed_evidence']['budget']['active']}",
        })
        fx4 = compare_hospitals(["H01", "H09"], facilities, prices, service_key="Ophthalmology", distances_km={"H01": 2.4})
        pref_results.append({
            "name": PREFERENCE_FLIP_FIXTURES[3]["name"],
            "passed": fx4["criteria_status"]["ask_first"]["distance"]["active"] is False,
            "observed": fx4["criteria_status"]["ask_first"]["distance"]["reason"],
        })
    else:
        pref_results.append({
            "name": "synthetic_demo_fixtures",
            "passed": True,
            "observed": "Skipped Bhopal-only H01..H14 fixture checks because synthetic_demo mode is active.",
        })

    return {
        "scope": "catalogue_evidence_audit_only",
        "privacy_notice": "No patient queries, profiles, plans, or personal logs are stored or displayed here.",
        "counts": repo.get_counts(),
        "price_scope_breakdown": {
            scope: sum(1 for p in prices if p["use_scope"] == scope)
            for scope in ("provider_scenario", "city_scenario", "listing_only", "audit_only", "reference_only")
        },
        "conflicting_snapshots": conflicting_snapshots,
        "missing_coordinates": missing_coordinates,
        "missing_source_dates_count": len(missing_dates),
        "missing_source_dates": missing_dates,
        "duplicate_service_keys": duplicate_service_keys,
        "unlinked_rates_by_scope": dict(unlinked_by_scope),
        "unlinked_rates_count": len(unlinked_rows),
        "out_of_city_records": out_of_city,
        "rights_summary": rights_summary,
        "districts_covered": len([d for d in repo.get_district_summaries() if d["facility_count"] > 0]),
        "retrieval_evaluation": retrieval_eval,
        "preference_flip_checks": pref_results,
        "source_links": {
            "hospitals": [{"id": f["hospital_id"], "name": f["hospital_name"], "url": f["source_url"], "coord_url": f.get("coordinate_source_url")} for f in facilities],
            "schemes": [{"id": s["scheme_id"], "date": s.get("source_date"), "urls": s.get("source_urls")} for s in schemes],
        },
    }


@app.get("/api/admin/export")
def admin_commercial_export(_user: str = Depends(require_admin)) -> dict[str, Any]:
    prices = repo.get_prices()
    eligible = [
        p for p in prices
        if p.get("reuse_status") not in (None, "permission_not_confirmed")
    ]
    return {
        "export_type": "commercial_redistribution_filtered",
        "excluded_count": len(prices) - len(eligible),
        "included_count": len(eligible),
        "records": eligible,
        "note": (
            "All records with reuse_status='permission_not_confirmed' were excluded. "
            "Obtain explicit licensing or provider consent before commercial redistribution."
        ),
    }


# --- Static assets & SPA root ---

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
def serve_index():
    return FileResponse(str(STATIC_DIR / "index.html"))
