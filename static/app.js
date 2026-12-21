/* Aarogyam — Live Application Controller (English & Hindi, all 55 MP districts)
   Connects strictly to FastAPI (/api/catalog, /api/schemes, /api/estimate, /api/compare, /api/guide).
   Supports Hinglish queries, RapidFuzz + LSA context-aware chat, district/city/locality filters,
   and verified-coordinate Haversine distance sorting. Zero patient data leaves the tab. */

import {
  LANGUAGES,
  expandSearchTerm,
  getSavedLocale,
  loadLocale,
  t,
  tBadge,
  tCat,
  tFacility,
  tGuide,
  tReason,
  tScheme,
  tService,
  tSpecialty,
  tUnit,
} from "./i18n.js";

const HOME_COST_IDS_BY_DISTRICT = {
  Bhopal: ["BPL-CBC", "BPL-ECG", "BPL-HBA1C", "BPL-LFT"],
  Indore: ["IND-LAL-CBC", "IND-RED-CBC", "IND-BOMBAY-PKG-STD", "IND-BOMBAY-PKG-COMP"],
  Gwalior: ["GWL-SOHAM-OPD", "GWL-SOHAM-ER", "GWL-LAL-CBC"],
  Jabalpur: ["JBP-LAL-CBC"],
  Ujjain: ["UJJ-LAL-CBC"],
};
const HOME_SCHEME_IDS = ["PMJAY", "PMJAY_70", "JSSK"];
const MP_SCHEME_IDS = new Set(["MP_NIRAMAYAM", "MP_RBSK"]);

const PRIORITY_WEIGHTS = {
  balanced: { features: 4, locality: 3, budget: 2, distance: 1 },
  services: { features: 8, locality: 2, budget: 2, distance: 1 },
  area: { features: 2, locality: 8, budget: 2, distance: 1 },
  budget: { features: 2, locality: 2, budget: 8, distance: 1 },
  distance: { features: 2, locality: 2, budget: 2, distance: 8 },
};

const COMPARE_SERVICE_KEYS = [
  "XR_CHEST_PA",
  "XR_CHEST_AP_LAT",
  "OPD",
  "OPD_INTERNAL",
  "OPD_FAMILY",
  "OPD_NEURO",
  "CBC",
  "ECG",
  "USG",
];

const PLAN_KIND_KEYS = {
  Visit: "plan_cat_visit",
  Appointment: "plan_cat_appt",
  Test: "plan_cat_test",
  Procedure: "plan_cat_proc",
  "Follow-up": "plan_cat_follow",
  Expense: "plan_cat_exp",
};

const state = {
  locale: "en",
  district: "Bhopal",
  activeTab: "home",
  catalog: null,
  schemesData: null,
  lastSchemeMatch: null,
  lastOptimizeRes: null,
  billSamples: [],
  billOcrAvailable: false,
  lastBillRes: null,
  selectedCompareIds: [],
  estimatorLines: [],
  lastEstimate: null,
  lastCompare: null,
  lastGuideRes: null,
  lastGuideQuery: "",
  chatContext: { intent: null, district: "Bhopal", service: null, specialty: null, hospitals: [], budget_cap_inr: null },
  distancesKm: {},
  userCoords: null,
  gpsState: "",
  consentGranted: false,
  targetBudgetINR: 0,
  planItems: [],
  editingPlanId: "",
  isBooted: false,
};

// --- Utilities ---

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeUrl(url) {
  if (!url) return "#";
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : "#";
  } catch {
    return "#";
  }
}

function fmtINR(num) {
  if (num === null || num === undefined || Number.isNaN(Number(num))) return t("unknown");
  return "₹" + Math.round(Number(num)).toLocaleString("en-IN");
}

function fmtRange(p) {
  if (p.typical_cost !== null && p.typical_cost !== undefined) return fmtINR(p.typical_cost);
  if (p.minimum_cost !== null && p.maximum_cost !== null) {
    return p.minimum_cost === p.maximum_cost
      ? fmtINR(p.minimum_cost)
      : `${fmtINR(p.minimum_cost)} – ${fmtINR(p.maximum_cost)}`;
  }
  return t("unknown");
}

function fmtUnitCostDisplay(str, unit) {
  const cleanUnit = unit ? tUnit(unit, unit) : "";
  return cleanUnit ? `${str} / ${cleanUnit}` : str;
}

function districtInfo(name) {
  const list = state.catalog?.districts || [];
  return list.find((d) => d.name === name) || { name: name || "Bhopal", name_hi: name || "भोपाल", location_label: `${name || "Bhopal"}, Madhya Pradesh`, nic_url: "https://mp.gov.in/", estimable_count: 0, price_count: 0, facility_count: 0 };
}

function districtLabel(name) {
  const info = districtInfo(name);
  return state.locale === "hi" ? info.name_hi : info.name;
}

function stripInternalIds(text) {
  return String(text || "")
    .replace(/\s*\(H\d{2}\)/g, "")
    .replace(/\s*\((?:RK|BPL|IND|GWL|PMJAY|CGHS|DEL|MP|H\d{2})-[A-Za-z0-9_-]+\)/g, "")
    .replace(/\b(?:CARD|ERSS)-[A-Za-z0-9_-]+\b/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function procLabel(p) {
  if (!p) return "";
  if (state.locale === "en") return stripInternalIds(p.procedure_name);
  if (p.procedure_name?.includes(" · ") && p.procedure_name.includes("[SYNTHETIC]")) return p.procedure_name.split(" · ")[1].replace("[SYNTHETIC]", "(डेमो)");
  const localized = tService(p.service_key, stripInternalIds(p.procedure_name));
  const docMatch = String(p.procedure_name || "").match(/(Dr\.\s+[^(),-]+)/);
  if (docMatch) return `${localized} — ${docMatch[1].trim()}`;
  return localized;
}

function schemeLabel(s) {
  return s ? tScheme(s.scheme_id, "title", s.scheme_name) : "";
}

function planKindLabel(kind) {
  const key = PLAN_KIND_KEYS[kind];
  return key ? t(key) : kind;
}

function cleanExcludeMessage(ex) {
  const fallback = stripInternalIds(state.locale === "hi" ? ex.reason_hi : ex.reason_en);
  return tReason(ex.reason_code, fallback);
}

function localizeCoordReview(text) {
  if (!text) return "";
  if (state.locale === "en") return text;
  if (/pin/i.test(text)) return t("coord_conflict_pin");
  return t("coord_conflict_map");
}

function localizeContribution(explanation) {
  if (!explanation || state.locale === "en") return explanation;
  if (/^Matched \d+\/\d+/i.test(explanation)) return t("cmp_row_specs");
  if (/^Matches '/i.test(explanation)) return t("opt_prio_area");
  if (/^Located in /i.test(explanation)) return t("lbl_locality");
  if (/straight-line/i.test(explanation)) return t("cmp_row_dist");
  if (/budget/i.test(explanation)) return t("opt_prio_budget");
  return t("cmp_alpha_note");
}

function kolkataTodayISO() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  return `${parts.find((p) => p.type === "year").value}-${parts.find((p) => p.type === "month").value}-${parts.find((p) => p.type === "day").value}`;
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
}

function allPrices() {
  if (!state.catalog) return [];
  const pr = state.catalog.prices;
  return [
    ...(pr.provider_scenario || []),
    ...(pr.city_scenario || []),
    ...(pr.listing_only || []),
    ...(pr.reference_only || []),
    ...(pr.out_of_city_reference || []),
  ];
}

function priceById(pid) {
  return allPrices().find((p) => p.procedure_id === pid) || null;
}

function districtMatches(p, districtName) {
  if (!districtName) return true;
  if (p.district) return p.district.toLowerCase() === districtName.toLowerCase();
  return String(p.location || "").toLowerCase().includes(districtName.toLowerCase());
}

async function apiFetch(url, options = {}) {
  const resp = await fetch(url, options);
  if (!resp.ok) {
    let msg = t("error_generic");
    try {
      const body = await resp.json();
      if (body.detail && typeof body.detail === "string" && state.locale === "en") msg = body.detail;
    } catch {
      // ignore non-JSON body
    }
    throw new Error(msg);
  }
  return resp.json();
}

// --- Static DOM Translation & Locale Controls ---

function applyFontSize(cls) {
  const root = document.documentElement;
  root.classList.remove("fs-sm", "fs-md", "fs-lg");
  root.classList.add(cls);
  document.getElementById("fs-dec").classList.toggle("active", cls === "fs-sm");
  document.getElementById("fs-reset").classList.toggle("active", cls === "fs-md");
  document.getElementById("fs-inc").classList.toggle("active", cls === "fs-lg");
}


// District directories are independent of the synthetic estimator and ranking.
function districtEntries(query, groups = state.catalog?.public_directory || []) {
  const terms = query.toLowerCase().trim().split(/\s+/);
  return groups.flatMap(([en,hi,url,items])=>items
    .filter(item=>terms.every(term=>[en,hi,...item].join(" ").toLowerCase().includes(term)))
    .map(item=>({en,hi,url,item})));
}
function officialLinks(rows, hindi) {
  return rows.map(({en,hi,url,item})=>
    `<li class="mt-1"><a href="${esc(safeUrl(url))}" target="_blank" rel="noopener noreferrer">${esc(hindi?item[1]:item[0])} · ${esc(hindi?hi:en)} ↗</a></li>`).join("");
}
function publicDirectory(hi) {
  const host = document.querySelector("#view-hospitals .section-head");
  if (!host) return;
  let box = document.getElementById("district-public");
  if (!box) {
    box = document.createElement("section");
    box.id = "district-public";
    box.className = "panel mb-2";
    host.before(box);
  }
  const query = box.dataset.district === state.district ? box.querySelector("input")?.value || "" : "";
  box.dataset.district = state.district;
  box.innerHTML = `<h2>${hi?"जिला प्रशासन की अस्पताल सूची":"District hospital listings"}</h2>
    <p class="note-sm">${hi?"चुने हुए ज़िले की सूची। खोजने पर सभी ज़िलों में परिणाम मिलेंगे। जाने से पहले सेवाएँ और शुल्क जाँचें।":"Showing the selected district. Search across all districts. Confirm services and fees before visiting."}</p>
    <label class="field-label" for="public-query">${hi?"अस्पताल, शहर या ज़िला खोजें":"Search by hospital, town or district"}</label>
    <input class="field" id="public-query" type="search" autocomplete="off">
    <details class="mt-1"><summary></summary><ul></ul></details>`;
  box.insertAdjacentHTML("afterbegin",`<div class="wrap-row mb-2">
    <a class="btn-danger btn-sm" href="tel:112">${hi?"आपातकाल · 112":"Emergency · 112"}</a>
    <a class="btn-outline btn-sm" target="_blank" rel="noopener noreferrer" href="https://www.google.com/maps/search/?api=1&query=emergency+hospital+near+me">${hi?"Maps पर नज़दीकी इमरजेंसी खोजें":"Find emergency hospitals nearby on Maps"} ↗</a></div>
    <p class="note-sm">${hi?"मैप पर उपलब्धता की पुष्टि नहीं होती।":"Map results do not confirm availability."}</p>`);
  const input = box.querySelector("input");
  input.value = query;
  function refresh() {
    const rows = districtEntries(input.value).filter(row=>input.value.trim() || row.en === state.district);
    box.querySelector("summary").textContent = rows.length + (hi?" अस्पताल · सरकारी स्रोत देखें":" hospitals · view official sources");
    box.querySelector("details").open = true;
    box.querySelector("ul").innerHTML = officialLinks(rows,hi);
  }
  input.addEventListener("input",refresh);
  refresh();
}

function applyStaticTranslations() {
  document.title = t("page_title");
  document.querySelectorAll("[data-t]").forEach((el) => {
    el.textContent = t(el.dataset.t);
  });
  document.querySelectorAll("[data-t-ph]").forEach((el) => {
    el.placeholder = t(el.dataset.tPh);
  });
  document.querySelectorAll("[data-t-aria]").forEach((el) => {
    el.setAttribute("aria-label", t(el.dataset.tAria));
  });
  document.getElementById("home-costs-heading").textContent = t("panel_costs", { district: districtLabel(state.district) });
  updateGpsStatusText();
  renderContextBar();
}

function populateDistrictSelects(preserveSelections = true) {
  const districts = state.catalog?.districts || [];
  // Masthead selector (all 55 MP districts, default Bhopal)
  const mast = document.getElementById("city-select");
  mast.innerHTML = districts
    .map((d) => `<option value="${esc(d.name)}">${esc(state.locale === "hi" ? d.name_hi : d.name)}</option>`)
    .join("");
  mast.value = districts.some((d) => d.name === state.district) ? state.district : "Bhopal";

  // Hospitals filter dropdown (All 55 MP districts + individual)
  const hDist = document.getElementById("hosp-district");
  const prevHDist = preserveSelections ? hDist.value : "";
  hDist.innerHTML =
    `<option value="">${esc(t("opt_all_districts"))}</option>` +
    districts
      .map((d) => `<option value="${esc(d.name)}">${esc(state.locale === "hi" ? d.name_hi : d.name)} (${d.facility_count})</option>`)
      .join("");
  if (prevHDist && [...hDist.options].some((o) => o.value === prevHDist)) hDist.value = prevHDist;
}

function populateSelectors(preserveSelections = true) {
  if (!state.catalog) return;
  const c = state.catalog;
  populateDistrictSelects(preserveSelections);

  const fill = (id, firstKey, list, mapFn) => {
    const sel = document.getElementById(id);
    const prev = preserveSelections ? sel.value : "";
    sel.innerHTML =
      `<option value="">${esc(t(firstKey))}</option>` +
      list.map((v) => `<option value="${esc(v)}">${esc(mapFn ? mapFn(v) : v)}</option>`).join("");
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  };

  fill("hosp-city", "opt_all_cities", c.cities || []);
  fill("hosp-locality", "opt_all_areas", c.localities || []);
  fill("hosp-specialty", "opt_all_specs", c.specialties, (sp) => tSpecialty(sp));
  fill("hosp-category", "opt_all_types", c.categories, (k) => tCat(k, k));
  const facTags = [...new Set(c.facilities.flatMap((f) => f.facilities || []))].sort();
  fill("hosp-service", "opt_all_services", facTags, (fa) => tFacility(fa));
  fill("cmp-locality", "opt_no_pref", c.localities || []);

  for (const id of ["cmp-h1", "cmp-h2", "cmp-h3"]) {
    const sel = document.getElementById(id);
    const prev = preserveSelections ? sel.value : "";
    const empty = id === "cmp-h3" ? `<option value="">${esc(t("opt_none"))}</option>` : "";
    sel.innerHTML =
      empty +
      c.facilities
        .map(
          (f) =>
            `<option value="${esc(f.hospital_id)}">${esc(f.hospital_name)} (${esc(districtLabel(f.district))})</option>`
        )
        .join("");
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  }
  if (!state.isBooted) {
    const h1 = document.getElementById("cmp-h1");
    const h2 = document.getElementById("cmp-h2");
    const has = (sel, val) => [...sel.options].some((o) => o.value === val);
    h1.value = has(h1, "H12") ? "H12" : (c.facilities[0]?.hospital_id || "");
    h2.value = has(h2, "H06") ? "H06" : (c.facilities[1]?.hospital_id || "");
  }

  const demoServices = c.source_metadata?.is_synthetic ? new Map(c.services.map(s=>[s.service_key,s])) : null;
  const serviceLabel = k=>{
    const name=demoServices?.get(k)?.label;
    if(!name?.includes(" · "))return tService(k,k);
    return name.split(" · ")[state.locale==="hi"?1:0].replace(" [SYNTHETIC]","");
  };
  const svcSel = document.getElementById("cmp-service");
  const prevSvc = preserveSelections ? svcSel.value : "";
  svcSel.innerHTML =
    `<optgroup label="${esc(t("cmp_opt_grp_svc"))}">${(demoServices ? [...demoServices.values()].filter(s=>s.scopes.includes("provider_scenario")).map(s=>s.service_key) : COMPARE_SERVICE_KEYS).map(
      (k) => `<option value="${esc(k)}">${esc(serviceLabel(k))}</option>`
    ).join("")}</optgroup>` +
    `<optgroup label="${esc(t("cmp_opt_grp_spec"))}">${c.specialties
      .map((sp) => `<option value="${esc(sp)}">${esc(tSpecialty(sp))}</option>`)
      .join("")}</optgroup>`;
  svcSel.value = prevSvc && [...svcSel.options].some((o) => o.value === prevSvc) ? prevSvc : "XR_CHEST_PA";

  // Smart Budget Planner & Bill Analyzer selectors
  const districts = c.districts || [];
  for (const id of ["opt-district", "bill-district"]) {
    const sel = document.getElementById(id);
    if (!sel) continue;
    const prevD = preserveSelections ? sel.value : state.district;
    sel.innerHTML = districts
      .map((d) => `<option value="${esc(d.name)}">${esc(state.locale === "hi" ? d.name_hi : d.name)}</option>`)
      .join("");
    sel.value = districts.some((d) => d.name === prevD) ? prevD : "Bhopal";
  }

  const optSvc = document.getElementById("opt-service");
  if (optSvc) {
    const prevOptSvc = preserveSelections ? optSvc.value : "CBC";
    const serviceKeys = [...new Set([...COMPARE_SERVICE_KEYS, ...(c.services || []).map((s) => s.service_key)])].sort();
    optSvc.innerHTML =
      `<optgroup label="${esc(t("cmp_opt_grp_svc"))}">${serviceKeys
        .map((k) => `<option value="${esc(k)}">${esc(serviceLabel(k))}</option>`)
        .join("")}</optgroup>` +
      `<optgroup label="${esc(t("cmp_opt_grp_spec"))}">${c.specialties
        .map((sp) => `<option value="${esc(sp)}">${esc(tSpecialty(sp))}</option>`)
        .join("")}</optgroup>`;
    optSvc.value = [...optSvc.options].some((o) => o.value === prevOptSvc) ? prevOptSvc : (serviceKeys[0] || "");
  }
}

function updateGpsStatusText() {
  const map = { checking: "gps_checking", unavail: "gps_unavail", ok: "gps_ok", denied: "gps_denied" };
  const txt = map[state.gpsState] ? t(map[state.gpsState]) : "";
  for (const id of ["hosp-gps-status", "opt-gps-status"]) {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  }
}

function renderContextBar() {
  const bar = document.getElementById("asst-ctx-bar");
  const lbl = document.getElementById("asst-ctx-label");
  if (!bar || !lbl) return;
  const hasCtx = Boolean(state.chatContext.intent || state.chatContext.hospitals.length);
  bar.classList.toggle("hidden", !hasCtx);
  if (hasCtx) {
    const parts = [t("asst_ctx_note", { district: districtLabel(state.chatContext.district || state.district) })];
    if (state.chatContext.hospitals.length) parts.push(`${state.chatContext.hospitals.length} ${t("nav_hospitals")}`);
    if (state.chatContext.budget_cap_inr) parts.push(`≤ ${fmtINR(state.chatContext.budget_cap_inr)}`);
    lbl.textContent = parts.join(" · ");
  }
}

function updateDemoDisclosure(hi) {
  let badge = document.getElementById("demo-mode");
  if (!state.catalog?.source_metadata?.is_synthetic) {
    if (badge) badge.hidden = true;
    return;
  }
  if (!badge) {
    const brand = document.getElementById("brand-home-btn");
    const group = document.createElement("div");
    group.className = "brand-group";
    brand.before(group);
    group.append(brand);
    badge = document.createElement("button");
    badge.type = "button";
    badge.id = "demo-mode";
    badge.className = "demo-trigger";
    badge.setAttribute("aria-haspopup","dialog");
    badge.setAttribute("aria-controls","demo-info");
    group.append(badge);
    const modal = document.createElement("dialog");
    modal.id = "demo-info";
    modal.className = "demo-info";
    modal.setAttribute("aria-labelledby","demo-title");
    document.body.append(modal);
    badge.addEventListener("click",()=>modal.showModal());
    modal.addEventListener("click",e=>{
      const b = modal.getBoundingClientRect();
      if (e.target === modal && (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom)) modal.close();
    });
  }
  badge.hidden = false;
  const label = hi ? "डेमो मोड" : "Demo Mode";
  badge.innerHTML = `<span>${label}</span><span aria-hidden="true">!</span>`;
  const copy = hi ? [
    "यह हैकाथॉन के लिए बनाया गया डेमो है। खर्च, तुलना, डॉक्टर, नमूना बिल काल्पनिक हैं। योजनाओं का सार सरकारी स्रोतों से है। इनमें वास्तविक शुल्क, उपलब्धता या पात्रता की पुष्टि नहीं होती।",
    "ज़िला सूची में अस्पतालों और स्वास्थ्य केंद्रों के नाम सरकारी स्रोतों से हैं। डेमो की कीमतें इन अस्पतालों की नहीं हैं। सेवाओं और शुल्क की पुष्टि सीधे अस्पताल से करें।",
    "सहायक केवल सामान्य जानकारी देता है। निजी मेडिकल रिपोर्ट या पहचान संबंधी जानकारी साझा न करें।"
  ] : [
    "This is a hackathon demo. Prices, comparisons, doctors and sample bills use synthetic data. Scheme summaries use government sources. They do not confirm actual fees, availability or eligibility.",
    "The district directory uses facility names from government sources. Demo prices do not belong to those facilities. Confirm services and charges directly with the hospital.",
    "The assistant provides general guidance only. Do not share personal medical reports or identification details."
  ];
  document.getElementById("demo-info").innerHTML = `<h2 id="demo-title">${label}</h2>
    ${copy.map(line=>`<p>${line}</p>`).join("")}
    <form method="dialog"><button class="btn-primary" autofocus>${hi?"बंद करें":"Close"}</button></form>`;
}

async function applyLocale(code) {
  const { code: safeCode } = await loadLocale(code);
  state.locale = safeCode;
  document.documentElement.lang = safeCode;
  document.documentElement.dir = "ltr";
  document.getElementById("lang-select").value = safeCode;

  applyStaticTranslations();
  const hindi = safeCode === "hi";
  updateDemoDisclosure(hindi);
  voice=setupVoice();
  let shortcut=document.getElementById("home-assistant");
  if(!shortcut){
    shortcut=document.createElement("button");
    shortcut.type="button";
    shortcut.id="home-assistant";
    shortcut.className="btn-outline btn-sm";
    shortcut.setAttribute("aria-controls","view-assistant");
    Object.assign(shortcut.style,{borderRadius:"24px",marginTop:"10px",padding:"5px 14px 5px 6px",minHeight:"44px",gap:"9px",borderColor:"var(--teal)"});
    const mic=document.getElementById("asst-mic").querySelector("svg").cloneNode(true);
    Object.assign(mic.style,{background:"var(--teal)",color:"white",borderRadius:"50%",width:"30px",height:"30px",padding:"6px",boxSizing:"border-box"});
    const arrow=document.createElement("span");
    arrow.setAttribute("aria-hidden","true");arrow.textContent="→";
    shortcut.append(mic,document.createElement("span"),arrow);
    document.getElementById("hero-search-form").after(shortcut);
    shortcut.onclick=()=>{
      const draft=document.getElementById("hero-search-input").value.trim();
      switchTab("assistant");
      if(draft)document.getElementById("asst-input").value=draft;
      document.getElementById(draft?"asst-input":"asst-mic").focus();
    };
  }
  shortcut.children[1].textContent=hindi?"सहायक से पूछें":"Ask the assistant";
  const chips=document.querySelector("[data-asst-chip]")?.parentElement;
  if(chips){
    chips.querySelectorAll(".care-example").forEach(x=>x.remove());
    for(const q of (hindi?["सीहोर में CBC और ECG ₹500 में","भोपाल MRI का खर्च"]:["CBC + ECG in Sehore under ₹500","MRI cost in Bhopal"])){
      const b=document.createElement("button");b.type="button";b.className="chip care-example";b.textContent=q;b.onclick=()=>submitGuide(q);chips.prepend(b);
    }
  }
  sampleReport(hindi);
  profileUI();
  const footer=document.querySelector('[data-t="footer_text"]');
  if(footer)footer.textContent=hindi?"स्वतंत्र डेमो · सरकारी संबद्धता नहीं। सेवाएँ, शुल्क और पात्रता सीधे जाँचें।":"Independent demo · No government affiliation. Verify services, fees and eligibility directly.";

  if (!state.catalog || state.catalog.source_metadata?.is_synthetic) {
    document.getElementById("hero-intro").textContent = hindi
      ? "मध्य प्रदेश के 55 ज़िलों में अस्पताल और स्वास्थ्य केंद्र खोजें।"
      : "Find hospitals and health centres listed by 55 MP district administrations.";
    document.querySelector('[data-t="aspataal_title"]').textContent = hindi ? "डेमो अस्पताल और डॉक्टर" : "Demo hospitals and doctors";
  }
  if (state.catalog) populateSelectors(state.isBooted);
  applyDistrictScope();
  renderHome();
  renderSchemes();
  if (state.lastOptimizeRes) renderOptimizer(state.lastOptimizeRes);
  renderBillSampleChips();
  updateBillOcrBadge();
  if (state.lastBillRes) renderBillResults(state.lastBillRes);
  populateEstimatorSelect();
  renderEstimate();
  if (state.lastCompare) renderCompare(state.lastCompare);
  renderHospitals();
  if (state.lastGuideQuery && state.isBooted) submitGuide(state.lastGuideQuery, true);
  else if (state.lastGuideRes) renderGuideResult(state.lastGuideRes);
  renderPlan();

  if (state.isBooted) {
    document.getElementById("plan-form-heading").textContent = t(
      state.editingPlanId ? "plan_form_edit" : "plan_form_add"
    );
  }
}

function buildNoPriceNoticeHtml(dInfo) {
  if (state.catalog?.source_metadata?.is_synthetic) {
    return `<p class="note-sm">${state.locale === "hi" ? "स्थानीय शुल्क उपलब्ध नहीं हैं। ऊपर डेमो तुलना देखें।" : "Local fees unavailable. Try the demo comparison above."}</p>`;
  }
  return `
    <div class="notice notice-warn mb-2">
      <strong>${esc(t("est_district_warn", { district: districtLabel(dInfo.name) }))}</strong>
      <p class="mt-1 mb-0">${esc(t("cov_body"))}</p>
      <div class="wrap-row mt-2">
        <a class="btn-outline btn-sm" href="${safeUrl(dInfo.nic_url)}" target="_blank" rel="noopener noreferrer">${esc(t("dist_nic_link"))} ↗</a>
        <a class="btn-outline btn-sm" href="https://beneficiary.nha.gov.in/" target="_blank" rel="noopener noreferrer">${esc(t("cov_nha"))} ↗</a>
        <button type="button" class="btn-primary btn-sm" data-switch-bhopal>${esc(t("cov_switch"))}</button>
      </div>
    </div>
  `;
}

function applyDistrictScope() {
  publicDirectory(state.locale === "hi");
  if(state.catalog?.source_metadata?.is_synthetic){
    const local=state.catalog.facilities.filter(f=>f.district===state.district && f.hospital_id.startsWith("SYN-MP-"));
    if(local.length>=2 && document.getElementById("cmp-h1").dataset.region!==state.district){
      document.getElementById("cmp-h1").dataset.region=state.district;
      document.getElementById("cmp-h1").value=local[0].hospital_id;
      document.getElementById("cmp-h2").value=local[1].hospital_id;
      document.getElementById("cmp-h3").value="";
      document.getElementById("cmp-service").value="CBC";
      document.getElementById("cmp-output").replaceChildren();
      state.selectedCompareIds=[];
    }
  }
  const dInfo = districtInfo(state.district);
  const hasPrices = (dInfo.price_count || 0) > 0;
  const hasEstimable = (dInfo.estimable_count || 0) > 0;

  document.getElementById("home-costs-heading").textContent = t("panel_costs", { district: districtLabel(dInfo.name) });

  const banner = document.getElementById("coverage-banner");
  banner.classList.toggle("hidden", hasPrices || !!state.catalog?.source_metadata?.is_synthetic);
  if (!hasPrices) {
    document.getElementById("coverage-title").textContent = t("cov_title", { city: districtLabel(dInfo.name) });
    document.getElementById("cov-nic-link").href = safeUrl(dInfo.nic_url);
  }

  // Gate ONLY the Bhopal/district price estimator when no estimable prices exist; hospitals directory stays open for all 55 districts!
  const estSlot = document.getElementById("est-unsupported-slot");
  const estMain = document.getElementById("est-main-area");
  if (!hasEstimable) {
    estSlot.innerHTML = buildNoPriceNoticeHtml(dInfo);
    estMain.classList.add("hidden");
    estSlot.querySelectorAll("[data-switch-bhopal]").forEach((b) =>
      b.addEventListener("click", () => {
        state.district = "Bhopal";
        document.getElementById("city-select").value = "Bhopal";
        state.estimatorLines = [];
        state.lastEstimate = null;
        applyDistrictScope();
        renderHome();
        populateEstimatorSelect();
        renderEstimate();
      })
    );
  } else {
    estSlot.innerHTML = "";
    estMain.classList.remove("hidden");
  }
}

function switchTab(tab) {
  if(tab!=="assistant")voice?.stop();
  state.activeTab = tab;
  document.querySelectorAll("nav.nav-list button").forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll("main .view").forEach((sec) => {
    sec.classList.toggle("active", sec.id === `view-${tab}`);
  });
  if (tab === "compare" && !state.lastCompare) runCompare();
  if (tab === "optimizer" && !state.lastOptimizeRes && state.isBooted) runOptimizer();
  if (tab === "bills") { renderBillSampleChips(); updateBillOcrBadge(); }
  if (tab === "plan") renderPlan();
  if (tab === "home") renderHome();
  window.scrollTo({ top: 0 });
}

function updatePlanBadge() {
  const today = kolkataTodayISO();
  const openCount = state.planItems.filter((x) => !x.done).length;
  const dueCount = state.planItems.filter((x) => !x.done && x.dueISO <= today).length;
  const pill = document.getElementById("header-plan-count");
  pill.textContent = String(openCount);
  pill.classList.toggle("hidden", openCount === 0);

  const summaryEl = document.getElementById("home-plan-summary");
  if (!state.consentGranted) summaryEl.textContent = t("plan_entry_sub");
  else if (!state.planItems.length) summaryEl.textContent = t("plan_active_empty");
  else summaryEl.textContent = t("plan_active_count", { open: openCount, due: dueCount });
}

// --- 1. Home / Dashboard ---

function renderHome() {
  if (!state.catalog || !state.schemesData) return;
  updatePlanBadge();

  const subKeys = { PMJAY: "scheme_sub_pmjay", PMJAY_70: "scheme_sub_pmjay70", JSSK: "scheme_sub_jssk" };
  const homeIcons = [
    '<path d="M12 22C2 18 4 10 4 5l8-3 8 3c0 5 2 13-8 17M8 12l3 3 5-6"/>',
    '<path d="M8 5H4v16h16V5h-4M8 3h8v4H8zM8 13l3 3 5-5"/>',
    '<path d="M3 21h18M5 21V4h14v17M10 21v-5h4v5M10 9h4m-2-2v4"/>',
  ];

  const featured = HOME_SCHEME_IDS.map((id) => state.schemesData.schemes.find((s) => s.scheme_id === id)).filter(Boolean);
  document.getElementById("home-schemes-list").innerHTML = featured
    .map(
      (s, i) => `
      <button type="button" class="entry-row" data-open-scheme="${esc(s.scheme_id)}">
        <span class="flex">
          <span class="entry-icon" aria-hidden="true"><svg class="ico" viewBox="0 0 24 24">${homeIcons[i]}</svg></span>
          <span>
            <span class="entry-title">${esc(schemeLabel(s))}</span>
            <span class="entry-sub">${esc(t(subKeys[s.scheme_id]))}</span>
          </span>
        </span>
        <span aria-hidden="true">→</span>
      </button>
    `
    )
    .join("");

  document.querySelectorAll("[data-open-scheme]").forEach((b) =>
    b.addEventListener("click", () => {
      switchTab("schemes");
      document.getElementById(`scheme-card-${b.dataset.openScheme}`)?.scrollIntoView({ behavior: "auto" });
    })
  );

  const costsEl = document.getElementById("home-costs-list");
  const ids = state.catalog?.source_metadata?.is_synthetic
    ? state.catalog.prices.provider_scenario.filter(p=>p.district===state.district && p.hospital_id?.endsWith("-A") && ["OPD","CBC","EYE_TEST","ECG"].includes(p.service_key)).slice(0,4).map(p=>p.procedure_id)
    : HOME_COST_IDS_BY_DISTRICT[state.district];
  if (!ids) {
    const dInfo = districtInfo(state.district);
    costsEl.innerHTML = `<div class="note-sm mt-1">${esc(t("home_city_warn", { district: districtLabel(state.district) }))}<div class="mt-2"><a class="btn-outline btn-sm" href="${safeUrl(dInfo.nic_url)}" target="_blank" rel="noopener noreferrer">${esc(t("dist_nic_link"))} ↗</a></div></div>`;
    return;
  }

  const rows = ids.map((id) => priceById(id)).filter(Boolean);
  costsEl.innerHTML = rows
    .map(
      (p) => `
      <button type="button" class="entry-row" data-home-est="${esc(p.procedure_id)}">
        <span class="entry-title">${esc(procLabel(p))}</span>
        <strong class="tabular">${fmtRange(p)}</strong>
      </button>
    `
    )
    .join("");

  document.querySelectorAll("[data-home-est]").forEach((b) =>
    b.addEventListener("click", () => {
      const pid = b.dataset.homeEst;
      const p = priceById(pid);
      if (p && p.use_scope === "listing_only") {
        switchTab("estimator");
        return;
      }
      state.estimatorLines = [{ procedure_id: pid, qty: 1 }];
      runEstimate();
      switchTab("estimator");
    })
  );
}

// --- 2. Rule-Based Scheme Portal (Live /api/schemes/match) ---

function schemeStatusMeta(status) {
  if (status === "possible_match") return { cls: "", txt: t("sch_status_possible") };
  if (status === "unlikely_by_rule") return { cls: "tag-err", txt: t("sch_status_unlikely") };
  if (status === "outside_scope") return { cls: "tag-neutral", txt: t("sch_status_outside") };
  return { cls: "tag-warn", txt: t("sch_status_ask") };
}

function renderMatchedSchemeCard(s) {
  const regionTag = s.scope_type === "mp" ? t("tag_mp") : t("tag_national");
  const st = schemeStatusMeta(s.match_status);
  const exclusionsHtml =
    state.locale === "en" && Array.isArray(s.exclusions) && s.exclusions.length
      ? `<ul class="mt-1 mb-0">${s.exclusions.map((ex) => `<li>${esc(ex)}</li>`).join("")}</ul>`
      : `<p class="mt-1 mb-0">${esc(tScheme(s.scheme_id, "exclusions", (s.exclusions || []).join(" ")))}</p>`;

  const ruleBullets = [
    ...(s.matched_rules || []).map((r) => `<li class="rule-pass">${esc(state.locale === "hi" ? r.hi : r.en)}</li>`),
    ...(s.missing_info_rules || []).map((r) => `<li class="rule-miss">${esc(state.locale === "hi" ? r.hi : r.en)}</li>`),
    ...(s.unmet_rules || []).map((r) => `<li class="rule-fail">${esc(state.locale === "hi" ? r.hi : r.en)}</li>`),
  ];
  const steps = state.locale === "hi" ? (s.application_steps_hi || []) : (s.application_steps_en || []);
  const docsNote = state.locale === "hi" ? s.documents_note_hi : s.documents_note_en;

  return `
    <article class="panel" id="scheme-card-${esc(s.scheme_id)}">
      <div class="row mb-2">
        <span class="tag tag-info">${esc(regionTag)}</span>
        <span class="tag ${st.cls}">${esc(st.txt)}</span>
      </div>
      <h3>${esc(schemeLabel(s))}</h3>
      ${ruleBullets.length ? `<ul class="rule-list">${ruleBullets.join("")}</ul>` : ""}
      <p class="mt-2"><strong>${esc(t("lbl_eligibility"))}:</strong> ${esc(tScheme(s.scheme_id, "eligibility", s.eligibility))}</p>
      <p class="mt-1"><strong>${esc(t("lbl_benefits"))}:</strong> ${esc(tScheme(s.scheme_id, "coverage", s.coverage))}</p>
      <details class="disclosure mt-2">
        <summary>${esc(t("sum_sch_more"))}</summary>
        <div class="disclosure-body stack-sm">
          <div><strong>${esc(t("lbl_exclusions"))}:</strong>${exclusionsHtml}</div>
          ${steps.length ? `<div><strong>${esc(t("lbl_apply_steps"))}:</strong><ol class="mt-1 mb-0">${steps.map((step) => `<li>${esc(step)}</li>`).join("")}</ol></div>` : ""}
          ${docsNote ? `<p class="note-sm mb-0">${esc(docsNote)}</p>` : ""}
          <div class="note-sm">${esc(t("lbl_source_date"))}: ${esc(s.source_date || t("date_unavailable"))} · ${(s.source_urls || [])
            .map((u, i) => `<a href="${safeUrl(u)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ${i + 1} ↗</a>`)
            .join(" · ")}</div>
        </div>
      </details>
      <div class="card-sep row">
        <a class="btn-primary btn-sm" href="${safeUrl(s.verification_url)}" target="_blank" rel="noopener noreferrer">${esc(t("official_verify"))} ↗</a>
        <span class="note-sm">${esc(t("sch_not_deducted"))}</span>
      </div>
    </article>
  `;
}

function drawSchemeResults(data) {
  const sumBar = document.getElementById("schemes-summary-bar");
  const natBox = document.getElementById("schemes-national-section");
  const mpBox = document.getElementById("schemes-mp-section");
  const region = document.getElementById("sch-region").value;

  const sm = data.summary || {};
  sumBar.innerHTML = `
    <span class="tag">${esc(t("sch_sum_possible", { n: sm.possible_match || 0 }))}</span>
    <span class="tag tag-warn">${esc(t("sch_sum_verify", { n: sm.verify_officially || 0 }))}</span>
    <span class="tag tag-neutral">${esc(t("sch_not_deducted"))}</span>
  `;

  const national = (data.matches || []).filter((s) => s.scope_type === "national");
  const mp = (data.matches || []).filter((s) => s.scope_type === "mp");

  natBox.innerHTML =
    region === "mp" || !national.length
      ? ""
      : `<div class="row mb-2"><h3>${esc(t("nat_schemes_title"))}</h3><span class="tag tag-neutral">${esc(t("pmjay_note"))}</span></div><div class="grid-3">${national.map((s) => renderMatchedSchemeCard(s)).join("")}</div>`;

  mpBox.innerHTML =
    region === "national" || !mp.length
      ? ""
      : `<div class="row mb-2"><h3>${esc(t("mp_schemes_title"))}</h3><span class="tag tag-info">${esc(t("tag_mp"))}</span></div><div class="grid-2">${mp.map((s) => renderMatchedSchemeCard(s)).join("")}</div>`;
}

async function renderSchemes() {
  if (!state.schemesData) return;
  const ageStr = document.getElementById("sch-age")?.value || "";
  const payload = {
    state: document.getElementById("sch-state")?.value || "MP",
    age_years: ageStr === "" ? null : Math.max(0, Math.min(120, Number(ageStr))),
    household_category: document.getElementById("sch-household")?.value || "unknown",
    care_need: document.getElementById("sch-care")?.value || "",
    existing_cover: document.getElementById("sch-cover")?.value || "none",
    region_filter: document.getElementById("sch-region")?.value || "all",
  };
  try {
    const res = await apiFetch("/api/schemes/match", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    state.lastSchemeMatch = res;
    drawSchemeResults(res);
  } catch {
    if (state.lastSchemeMatch) drawSchemeResults(state.lastSchemeMatch);
  }
}

// --- 1B. Smart Budget Planner (Live /api/optimize) ---

async function runOptimizer() {
  const out = document.getElementById("opt-results");
  if (!out) return;
  const budget = Number(document.getElementById("opt-budget").value || 0);
  if (!budget || budget <= 0) {
    out.innerHTML = `<div class="notice notice-warn">${esc(t("opt_need_budget"))}</div>`;
    return;
  }
  const distRaw = document.getElementById("opt-distance").value;
  const ageRaw = document.getElementById("opt-age").value;
  out.innerHTML = `<div class="panel"><p class="mb-0">${esc(t("asst_searching"))}</p></div>`;
  try {
    const res = await apiFetch("/api/optimize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        budget_inr: budget,
        district: document.getElementById("opt-district").value || state.district,
        service_key: document.getElementById("opt-service").value || "CBC",
        max_distance_km: distRaw ? Number(distRaw) : null,
        facility_preference: document.getElementById("opt-pref").value || "any",
        room_category: document.getElementById("opt-room").value || "",
        stay_days: Math.max(1, Math.min(30, Number(document.getElementById("opt-days").value || 1))),
        coverage_info: document.getElementById("opt-cover").value || "none",
        age_years: ageRaw === "" ? null : Math.max(0, Math.min(120, Number(ageRaw))),
        household_category: document.getElementById("opt-household").value || "unknown",
        distances_km: state.distancesKm,
      }),
    });
    state.lastOptimizeRes = res;
    renderOptimizer(res);
  } catch (err) {
    out.innerHTML = `<div class="notice notice-err">${esc(err.message)}</div>`;
  }
}

function renderOptimizer(res) {
  const out = document.getElementById("opt-results");
  if (!out) return;
  const hi = state.locale === "hi";
  const pe = res.primary_estimate;
  const safetyNote = hi ? res.clinical_safety_note_hi : res.clinical_safety_note_en;

  const kpiHtml = pe
    ? `
      <div class="grid-3">
        <div class="panel"><small>${esc(t("opt_kpi_budget"))}</small><div class="total-amount tabular">${esc(res.inputs.budget_display)}</div></div>
        <div class="panel"><small>${esc(t("opt_kpi_est"))}</small><div class="total-amount tabular">${esc(pe.display)}</div><div class="note-sm">${esc(pe.label)}</div></div>
        <div class="panel">
          <small>${esc(t("opt_kpi_status"))}</small>
          <div class="mt-1"><span class="tag ${pe.budget_delta.status === "within_budget" ? "" : pe.budget_delta.status === "shortfall" ? "tag-err" : "tag-warn"}">${esc(t(`opt_status_${pe.budget_delta.status}`))}</span></div>
          <p class="note-sm mt-1 mb-0">${esc(hi ? pe.budget_delta.display_hi : pe.budget_delta.display_en)}</p>
        </div>
      </div>
    `
    : `<div class="notice notice-warn"><strong>${esc(t("opt_no_price_title"))}</strong> ${esc(t("opt_no_price_body", { district: districtLabel(res.inputs.district) }))}</div>`;

  const roomBlockedHtml = res.room_blocked_reason
    ? `<div class="notice notice-warn">${esc(hi ? res.room_blocked_reason.hi : res.room_blocked_reason.en)}</div>`
    : res.room_addon
    ? `<div class="notice"><strong>${esc(t("opt_room_included"))}:</strong> ${esc(res.room_addon.room_category)} × ${res.room_addon.days} — <strong class="tabular">${esc(res.room_addon.display_cost)}</strong> <a href="${safeUrl(res.room_addon.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a></div>`
    : "";

  const verifiedHtml = (res.verified_options || []).length
    ? `
      <div class="panel">
        <div class="row mb-2">
          <h3>${esc(t("opt_verified_title"))}</h3>
          <span class="tag">${esc(t("opt_affordable_count", { n: res.affordable_options.length, total: res.verified_options.length }))}</span>
        </div>
        <div class="grid-2">
          ${res.verified_options
            .map(
              (o) => `
            <article class="panel">
              <div class="row mb-1">
                <span class="tag ${o.within_budget ? "" : "tag-warn"}">${esc(o.within_budget ? t("opt_within_tag") : t("opt_over_tag"))}</span>
                <span class="note-sm tabular">${esc(t("opt_match_pct", { n: Math.round(o.score * 100) }))}</span>
              </div>
              <h4>${esc(o.name)}</h4>
              <div class="total-amount tabular">${esc(o.display_cost)}</div>
              <progress class="opt-score-bar mt-1" max="100" value="${Math.round(o.score * 100)}">${Math.round(o.score * 100)}%</progress>
              <p class="note-sm mt-1 mb-0">${esc(hi ? o.budget_delta.display_hi : o.budget_delta.display_en)}</p>
              <ul class="opt-reason-list">${(hi ? o.reasons_hi : o.reasons_en).map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
              <div class="card-sep row">
                <div class="wrap-row">
                  <a class="link-btn" href="${safeUrl(o.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a>
                  ${o.map_search ? `<a class="link-btn" href="${safeUrl(o.map_search)}" target="_blank" rel="noopener noreferrer">${esc(t("open_map"))} ↗</a>` : ""}
                </div>
                <button type="button" class="btn-outline btn-sm" data-opt-add="${esc(o.procedure_id)}" data-opt-label="${esc(`${o.name} — ${tService(res.inputs.service_key, res.inputs.service_key)}`)}" data-opt-cost="${esc(o.total_max ?? 0)}">${esc(t("btn_add_journey"))}</button>
              </div>
            </article>
          `
            )
            .join("")}
        </div>
      </div>
    `
    : "";

  const cityBenchHtml = res.city_benchmark
    ? `
      <div class="panel">
        <div class="row">
          <div>
            <h3>${esc(t("opt_city_bench_title"))}</h3>
            <p class="note-sm mb-0">${esc(hi ? res.city_benchmark.note_hi : res.city_benchmark.note_en)} · ${esc(hi ? res.city_benchmark.budget_delta.display_hi : res.city_benchmark.budget_delta.display_en)}</p>
          </div>
          <div class="text-end">
            <strong class="total-amount tabular">${esc(res.city_benchmark.display_cost)}</strong>
            <div><a class="link-btn" href="${safeUrl(res.city_benchmark.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a></div>
          </div>
        </div>
      </div>
    `
    : "";

  const alts = [...(res.listing_alternatives || []), ...(res.alternative_providers || [])];
  const altHtml = alts.length
    ? `
      <div class="panel">
        <h3 class="mb-2">${esc(t("opt_alts_title"))}</h3>
        <div class="grid-2">
          ${alts
            .slice(0, 6)
            .map(
              (a) => `
            <div class="panel">
              <div class="row mb-1"><span class="tag tag-info">${esc(a.option_type === "network_listing" ? t("opt_listing_tag") : t("cmp_ask_tag"))}</span><span class="note-sm">${a.distance_km !== null && a.distance_km !== undefined ? esc(t("approx_km", { km: a.distance_km })) : ""}</span></div>
              <strong>${esc(a.name)}</strong>
              <div class="note-sm mt-1">${esc(a.option_type === "network_listing" ? a.display_cost : t("cmp_fee_unk"))}</div>
              <p class="note-sm mt-1 mb-0">${esc(hi ? a.reason_hi : a.reason_en)}</p>
              <div class="mt-2"><a class="link-btn" href="${safeUrl(a.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a></div>
            </div>
          `
            )
            .join("")}
        </div>
      </div>
    `
    : "";

  const extrasHtml = `
    <div class="panels-grid">
      <div class="panel">
        <h3>${esc(t("opt_extras_title"))}</h3>
        <ul class="opt-reason-list">${(res.possible_extras || []).map((e) => `<li>${esc(hi ? e.hi : e.en)}</li>`).join("")}</ul>
      </div>
      <div class="panel">
        <h3>${esc(t("opt_schemes_title"))}</h3>
        <p class="note-sm">${esc(t("opt_no_deduct_hint"))}</p>
        <div class="stack-sm">
          ${(res.relevant_schemes || [])
            .slice(0, 3)
            .map((s) => `<div class="entry-row"><span><strong>${esc(schemeLabel(s))}</strong></span><a class="link-btn" href="${safeUrl(s.verification_url)}" target="_blank" rel="noopener noreferrer">${esc(t("official_verify"))} ↗</a></div>`)
            .join("")}
        </div>
      </div>
    </div>
  `;

  out.innerHTML = `
    ${kpiHtml}
    ${roomBlockedHtml}
    ${verifiedHtml}
    ${cityBenchHtml}
    ${altHtml}
    ${extrasHtml}
    <div class="notice"><strong>${esc(t("opt_safety_title"))}:</strong> ${esc(safetyNote)}</div>
  `;

  out.querySelectorAll("[data-opt-add]").forEach((b) =>
    b.addEventListener("click", () => {
      state.consentGranted = true;
      state.planItems.push({
        id: `opt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "Appointment",
        label: b.dataset.optLabel.slice(0, 80),
        note: t("opt_journey_note"),
        dueISO: kolkataTodayISO(),
        plannedINR: Number(b.dataset.optCost) || 0,
        actualINR: 0,
        done: false,
      });
      switchTab("plan");
    })
  );
}

// --- 5B. Zero-Retention Medical Bill Analyzer ---

function updateBillOcrBadge() {
  const el = document.getElementById("bill-ocr-badge");
  if (!el) return;
  el.textContent = state.billOcrAvailable ? t("bill_ocr_ready") : t("bill_ocr_text_only");
  el.className = `tag ${state.billOcrAvailable ? "" : "tag-warn"}`;
}

function renderBillSampleChips() {
  const box = document.getElementById("bill-sample-chips");
  if (!box) return;
  box.innerHTML = state.billSamples
    .map(
      (s) =>
        `<button type="button" class="chip" data-bill-sample="${esc(s.id)}">${esc(state.locale === "hi" ? s.title_hi : s.title_en)}</button>`
    )
    .join("");
  box.querySelectorAll("[data-bill-sample]").forEach((b) =>
    b.addEventListener("click", () => {
      const sample = state.billSamples.find((x) => x.id === b.dataset.billSample);
      if (sample) {
        document.getElementById("bill-text").value = sample.text;
        document.getElementById("bill-district").value = sample.district;
        document.getElementById("bill-file").value = "";
        runBillAnalysis(sample.id);
      }
    })
  );
}

async function runBillAnalysis(sampleId = null) {
  const out = document.getElementById("bill-results");
  if (!out) return;
  const fileInput = document.getElementById("bill-file");
  const textVal = document.getElementById("bill-text").value.trim();
  const district = document.getElementById("bill-district").value || state.district;
  out.innerHTML = `<div class="panel"><p class="mb-0">${esc(t("asst_searching"))}</p></div>`;

  try {
    let res;
    if (!sampleId && fileInput.files && fileInput.files.length > 0) {
      const fd = new FormData();
      fd.append("file", fileInput.files[0]);
      fd.append("district", district);
      if (textVal) fd.append("bill_text", textVal);
      res = await apiFetch("/api/bills/analyze", { method: "POST", body: fd });
    } else {
      res = await apiFetch("/api/bills/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          district,
          sample_id: sampleId || null,
          bill_text: sampleId ? "" : textVal,
        }),
      });
    }
    state.lastBillRes = res;
    renderBillResults(res);
  } catch (err) {
    out.innerHTML = `<div class="notice notice-err">${esc(err.message)}</div>`;
  }
}

function renderBillResults(res) {
  const out = document.getElementById("bill-results");
  if (!out) return;
  const hi = state.locale === "hi";
  const flagLabelMap = {
    possible_duplicate: t("bill_flag_dup"),
    arithmetic_mismatch: t("bill_flag_math"),
    unexplained_expense: t("bill_flag_misc"),
    benchmark_diff: t("bill_flag_bench"),
  };

  const kpis = `
    <div class="grid-3">
      <div class="panel"><small>${esc(t("bill_kpi_items"))}</small><div class="total-amount tabular">${res.item_count}</div></div>
      <div class="panel"><small>${esc(t("bill_kpi_sum"))}</small><div class="total-amount tabular">${esc(res.computed_sum_display)}</div>${res.stated_total_display ? `<div class="note-sm">${esc(t("bill_stated_total", { amt: res.stated_total_display }))}</div>` : ""}</div>
      <div class="panel"><small>${esc(t("bill_kpi_flags"))}</small><div class="total-amount tabular">${res.flag_count}</div></div>
    </div>
  `;

  const flagsHtml = (res.flags || []).length
    ? `
      <div class="panel">
        <h3 class="mb-2">${esc(t("bill_flags_title"))}</h3>
        <div class="stack-sm">
          ${res.flags
            .map(
              (fl) => `
            <div class="notice ${fl.severity === "warn" ? "notice-warn" : ""}">
              <div class="row mb-1"><span class="tag ${fl.severity === "warn" ? "tag-warn" : "tag-info"}">${esc(flagLabelMap[fl.type] || fl.type)}</span><strong>${esc(fl.item)}</strong></div>
              <p class="mb-0">${esc(hi ? fl.message_hi : fl.message_en)} ${fl.source_url ? `<a href="${safeUrl(fl.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a>` : ""}</p>
            </div>
          `
            )
            .join("")}
        </div>
      </div>
    `
    : `<div class="notice notice-ok">${esc(t("bill_clean_msg"))}</div>`;

  const tableHtml = (res.items || []).length
    ? `
      <div class="panel">
        <h3 class="mb-2">${esc(t("bill_lines_title"))}</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>${esc(t("th_service"))}</th><th>${esc(t("th_qty"))}</th><th>${esc(t("bill_th_unit"))}</th><th>${esc(t("th_line_total"))}</th><th>${esc(t("bill_th_bench"))}</th></tr></thead>
            <tbody>
              ${res.items
                .map(
                  (it) => `<tr><td><strong>${esc(it.description)}</strong></td><td class="tabular">${esc(it.qty)}</td><td class="tabular">${fmtINR(it.unit_price)}</td><td class="tabular"><strong>${fmtINR(it.line_total)}</strong></td><td>${it.benchmark_display ? `${esc(it.benchmark_display)} <a href="${safeUrl(it.benchmark_source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a>` : `<span class="note-sm">${esc(t("unknown"))}</span>`}</td></tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>
      </div>
    `
    : "";

  const piiNote = res.redacted_pii_count > 0
    ? `<div class="notice notice-warn">${esc(t("bill_pii_redacted", { n: res.redacted_pii_count }))}</div>`
    : "";

  out.innerHTML = `
    ${kpis}
    ${piiNote}
    ${flagsHtml}
    ${tableHtml}
    <div class="notice"><strong>${esc(t("bill_disc_title"))}:</strong> ${esc(hi ? res.disclaimer_hi : res.disclaimer_en)} · ${esc(hi ? res.retention_note_hi : res.retention_note_en)}</div>
  `;
}

// --- 3. Cost Estimator (strictly scoped to active district!) ---

function populateEstimatorSelect() {
  if (!state.catalog) return;
  const sel = document.getElementById("est-select");
  const prev = sel.value;
  const raw = document.getElementById("est-filter").value.trim().toLowerCase();
  const q = expandSearchTerm(raw);
  const clean = value=>value.replace(/[^\p{L}\p{M}\d]/gu,"").replaceAll("ँ","ं");
  const direct=clean(raw.replace(/\b(tests?|cost|price|charges?|fees?|ka|ki|kitna|kya|hai)\b|का खर्च|की कीमत|की जाँच|की जांच/g,"")) || clean(raw);
  const pr = state.catalog.prices;
  const activeD = state.district;

  const match = (p) => {
    if (!districtMatches(p, activeD)) return false;
    if (!q) return true;
    const hay = `${p.procedure_name} ${procLabel(p)} ${tService(p.service_key, "")} ${p.provider_name || ""} ${p.service_key} ${p.category}`.toLowerCase();
    return hay.includes(q) || (direct && clean(hay).includes(direct));
  };

  const makeGroup = (label, list) => {
    const items = list.filter(match);
    if (!items.length) return "";
    return `<optgroup label="${esc(label)}">${items
      .map(
        (p) =>
          `<option value="${esc(p.procedure_id)}">${esc(procLabel(p))}${
            p.provider_name ? ` — ${esc(p.provider_name)}` : ""
          } (${fmtUnitCostDisplay(fmtRange(p), p.unit)})</option>`
      )
      .join("")}</optgroup>`;
  };

  const html =
    makeGroup(t("opt_grp_provider"), pr.provider_scenario) +
    makeGroup(t("opt_grp_city"), pr.city_scenario) +
    makeGroup(t("opt_grp_listing"), pr.listing_only) +
    makeGroup(t("opt_grp_ref"), pr.reference_only);

  sel.innerHTML = html || `<option value="">${esc(t("no_matching_svc"))}</option>`;
  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;

  // Separate CBC network panel (scoped to selected district when available)
  const localCbc = pr.listing_only.filter((p) => districtMatches(p, activeD));
  document.getElementById("est-cbc-panel").innerHTML = (localCbc.length ? localCbc : pr.listing_only)
    .map(
      (p) => `
      <div class="panel">
        <strong>${esc(p.provider_name)}</strong>
        <div class="total-amount tabular">${fmtRange(p)}</div>
        <p class="note-sm">${esc(state.locale === "en" ? p.scope_note : t("cbc_note"))}</p>
        <div class="mt-2"><a href="${safeUrl(p.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a></div>
      </div>
    `
    )
    .join("");

  document.getElementById("est-ref-tbody").innerHTML = pr.reference_only
    .map(
      (p) => `
      <tr>
        <td class="mono">${esc(p.source_code || "—")}</td>
        <td>${esc(procLabel(p))}</td>
        <td>${esc(p.provider_category)}${p.room_category ? ` · ${esc(p.room_category)}` : ""}</td>
        <td class="tabular"><strong>${fmtRange(p)}</strong> / ${esc(tUnit(p.unit, p.unit))}</td>
        <td>${esc(p.source_date || t("date_unavailable"))}</td>
        <td><a href="${safeUrl(p.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("pdf"))} ↗</a></td>
      </tr>
    `
    )
    .join("");
}

async function runEstimate() {
  if (!state.estimatorLines.length) {
    state.lastEstimate = null;
    renderEstimate();
    return;
  }
  const dInfo = districtInfo(state.district);
  try {
    state.lastEstimate = await apiFetch("/api/estimate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        lines: state.estimatorLines,
        location: dInfo.location_label,
        scenario_type: "auto",
      }),
    });
    renderEstimate();
  } catch (err) {
    document.getElementById("est-results").innerHTML = `<div class="notice notice-err">${esc(err.message)}</div>`;
  }
}

function estCategoryLabel(cat) {
  const map = {
    consultation: "cat_consultation",
    diagnostic: "cat_diagnostic",
    procedure: "cat_procedure",
    room: "cat_room",
    treatment_package: "cat_treatment_package",
    emergency_base: "cat_emergency_base",
  };
  return map[cat] ? t(map[cat]) : cat;
}

function projectMpCoord(lat, lon) {
  // Linear projection for MP bounding box (lat 21.0..26.9, lon 74.0..82.8) into 600x360 SVG
  const x = 40 + ((lon - 74.0) / (82.8 - 74.0)) * 520;
  const y = 325 - ((lat - 21.0) / (26.9 - 21.0)) * 290;
  return [Math.max(20, Math.min(580, x)), Math.max(20, Math.min(340, y))];
}

function renderHospitalMap(filteredFacilities) {
  const svg = document.getElementById("hosp-map-svg");
  const summary = document.getElementById("hosp-map-summary");
  const info = document.getElementById("hosp-map-info");
  if (!svg || !summary) return;

  const pinned = filteredFacilities.filter((f) => f.verification_status !== "synthetic_demo" && f.latitude != null && f.longitude != null);
  summary.textContent = t("map_summary", { n: pinned.length });

  // Subtle coordinate grid + district anchor labels
  const gridLines = [];
  for (let gx = 100; gx < 600; gx += 100) gridLines.push(`<line x1="${gx}" y1="0" x2="${gx}" y2="360" stroke="#d5e4e0" stroke-width="1"/>`);
  for (let gy = 60; gy < 360; gy += 60) gridLines.push(`<line x1="0" y1="${gy}" x2="600" y2="${gy}" stroke="#d5e4e0" stroke-width="1"/>`);

  const seenDistrictLabels = new Set();
  const labels = [];
  const pins = pinned.map((f) => {
    const [x, y] = projectMpCoord(f.latitude, f.longitude);
    const hasDist = state.distancesKm[f.hospital_id] !== undefined;
    const fill = f.category === "government_hospital" ? "#103954" : "#006d61";
    if (!seenDistrictLabels.has(f.district)) {
      seenDistrictLabels.add(f.district);
      labels.push(`<text class="mp-map-label" x="${(x + 9).toFixed(1)}" y="${(y + 4).toFixed(1)}">${esc(districtLabel(f.district))}</text>`);
    }
    return `<g class="mp-map-pin" data-pin-id="${esc(f.hospital_id)}" role="button" tabindex="0" aria-label="${esc(f.hospital_name)} (${esc(districtLabel(f.district))})"><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${hasDist ? 8 : 6.5}" fill="${fill}" stroke="#ffffff" stroke-width="2"/><title>${esc(f.hospital_name)}</title></g>`;
  });

  let userPin = "";
  if (state.userCoords) {
    const [ux, uy] = projectMpCoord(state.userCoords.lat, state.userCoords.lon);
    userPin = `<g><circle cx="${ux.toFixed(1)}" cy="${uy.toFixed(1)}" r="10" fill="rgba(238,145,57,0.28)" stroke="#ac5808" stroke-width="2"/><circle cx="${ux.toFixed(1)}" cy="${uy.toFixed(1)}" r="4" fill="#ac5808"/><text class="mp-map-label" x="${(ux + 12).toFixed(1)}" y="${(uy - 6).toFixed(1)}">${esc(t("map_you"))}</text></g>`;
  }

  svg.innerHTML = `${gridLines.join("")}${pins.join("")}${labels.join("")}${userPin}`;

  const showPin = (hid) => {
    const f = pinned.find((x) => x.hospital_id === hid);
    if (!f || !info) return;
    const d = state.distancesKm[hid];
    info.innerHTML = `
      <strong>${esc(f.hospital_name)}</strong>
      <div class="note-sm mt-1">${esc(districtLabel(f.district))} · ${esc(tCat(f.category, f.category))}${d !== undefined ? ` · ${esc(t("approx_km", { km: d.toFixed(1) }))}` : ""}</div>
      <p class="note-sm mt-1 mb-0">${esc(f.address)}</p>
      <div class="wrap-row mt-2">
        <a class="btn-outline btn-sm" href="${safeUrl(f.map_search)}" target="_blank" rel="noopener noreferrer">${esc(t("open_map"))} ↗</a>
        <a class="link-btn" href="${safeUrl(f.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a>
      </div>
      <p class="note-sm mt-2 mb-0">${esc(t("map_note"))}</p>
    `;
    document.querySelectorAll(".hosp-card-highlight").forEach((el) => el.classList.remove("hosp-card-highlight"));
    const card = document.getElementById(`hosp-card-${hid}`);
    if (card) {
      card.classList.add("hosp-card-highlight");
      card.scrollIntoView({ behavior: "auto", block: "nearest" });
    }
  };

  svg.querySelectorAll("[data-pin-id]").forEach((g) => {
    g.addEventListener("click", () => showPin(g.dataset.pinId));
    g.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        showPin(g.dataset.pinId);
      }
    });
  });
}

function renderEstimate() {
  const valEl = document.getElementById("est-total-value");
  const lblEl = document.getElementById("est-basis-label");
  const noteEl = document.getElementById("est-total-note");
  const out = document.getElementById("est-results");
  const data = state.lastEstimate;

  if (!data || !state.estimatorLines.length) {
    valEl.textContent = "₹0";
    lblEl.textContent = t("est_basis_default");
    noteEl.textContent = t("est_note_empty");
    out.innerHTML = `<div class="panel"><p class="mb-0">${esc(t("est_empty_panel"))}</p></div>`;
    return;
  }

  valEl.textContent = data.subtotal ? data.subtotal.display : t("est_not_totaled");
  lblEl.textContent =
    data.scenario_type === "provider_scenario"
      ? t("est_basis_provider")
      : data.scenario_type === "city_scenario"
      ? t("est_basis_city")
      : t("est_basis_default");
  noteEl.textContent = data.is_partial ? t("est_note_partial") : t("est_note_ok");

  const warnHtml = (data.warnings || [])
    .map((w) => `<div class="notice notice-warn">${esc(state.locale === "hi" ? w.hi : w.en)}</div>`)
    .join("");

  const itemsHtml = data.items.length
    ? `
      <div class="panel">
        <h3 class="mb-2">${esc(t("est_included_title"))}</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>${esc(t("th_service"))}</th><th>${esc(t("th_category"))}</th><th>${esc(t("th_qty"))}</th><th>${esc(t("th_min"))}</th><th>${esc(t("th_max"))}</th><th>${esc(t("th_line_total"))}</th><th>${esc(t("th_conf_src"))}</th><th></th></tr></thead>
            <tbody>
              ${data.items
                .map(
                  (it) => `
                <tr>
                  <td><strong>${esc(procLabel(it))}</strong>${state.locale === "en" && it.scope_note ? `<div class="note-sm">${esc(it.scope_note)}</div>` : ""}</td>
                  <td><span class="tag tag-neutral">${esc(estCategoryLabel(it.category))}</span></td>
                  <td>
                    <div class="qty-box">
                      <button type="button" data-est-dec="${esc(it.procedure_id)}" aria-label="${esc(t("dec_qty"))}">−</button>
                      <span class="tabular">${esc(it.qty)}</span>
                      <button type="button" data-est-inc="${esc(it.procedure_id)}" aria-label="${esc(t("inc_qty"))}">+</button>
                    </div>
                  </td>
                  <td class="tabular">${it.line_min !== null ? esc(fmtINR(it.line_min)) : esc(t("unknown"))}</td>
                  <td class="tabular">${it.line_max !== null ? esc(fmtINR(it.line_max)) : esc(t("unknown"))}</td>
                  <td class="tabular"><strong>${esc(it.line_display)}</strong></td>
                  <td>
                    <span class="tag ${it.evidence.badge_key === "provider_tariff" ? "" : "tag-info"}">${esc(tBadge(it.evidence.badge_key, it.evidence.badge_label))}</span>
                    <div class="note-sm mt-1">${esc(it.evidence.source_date_display || t("date_unavailable"))} · <a href="${safeUrl(it.evidence.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a></div>
                  </td>
                  <td><button type="button" class="link-btn" data-est-rem="${esc(it.procedure_id)}">${esc(t("remove"))}</button></td>
                </tr>
              `
                )
                .join("")}
            </tbody>
          </table>
        </div>
      </div>
    `
    : "";

  const exclHtml = data.excluded_lines.length
    ? `
      <div class="panel">
        <h3 class="mb-2">${esc(t("est_excluded_title"))}</h3>
        <div class="stack-sm">
          ${data.excluded_lines
            .map(
              (ex) => `
            <div class="notice ${ex.reason_code === "reference_only" ? "" : "notice-warn"} row">
              <div>
                <strong>${esc(procLabel(ex))}</strong>
                <p class="mt-1 mb-0">${esc(cleanExcludeMessage(ex))}</p>
                <div class="note-sm mt-1">${esc(t("pub_figure"))}: ${esc(ex.unit_display)} · <a href="${safeUrl(ex.evidence.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a></div>
              </div>
              <button type="button" class="btn-outline btn-sm" data-est-rem="${esc(ex.procedure_id)}">${esc(t("remove"))}</button>
            </div>
          `
            )
            .join("")}
        </div>
      </div>
    `
    : "";

  const qHtml = (data.questions_to_ask || []).length
    ? `
      <details class="disclosure">
        <summary>${esc(t("sum_billing_q"))}</summary>
        <div class="disclosure-body">
          <ul class="mt-0 mb-0">${data.questions_to_ask.map((q) => `<li><strong>${esc(state.locale === "hi" ? q.hi : q.en)}</strong></li>`).join("")}</ul>
        </div>
      </details>
    `
    : "";

  out.innerHTML = `${warnHtml}${itemsHtml}${exclHtml}${qHtml}`;

  document.querySelectorAll("[data-est-inc]").forEach((b) =>
    b.addEventListener("click", () => {
      const l = state.estimatorLines.find((x) => x.procedure_id === b.dataset.estInc);
      if (l && l.qty < 365) { l.qty++; runEstimate(); }
    })
  );
  document.querySelectorAll("[data-est-dec]").forEach((b) =>
    b.addEventListener("click", () => {
      const l = state.estimatorLines.find((x) => x.procedure_id === b.dataset.estDec);
      if (l && l.qty > 1) { l.qty--; runEstimate(); }
    })
  );
  document.querySelectorAll("[data-est-rem]").forEach((b) =>
    b.addEventListener("click", () => {
      state.estimatorLines = state.estimatorLines.filter((x) => x.procedure_id !== b.dataset.estRem);
      runEstimate();
    })
  );
}

// --- 4. Compare ---

async function runCompare() {
  const ids = [
    document.getElementById("cmp-h1").value,
    document.getElementById("cmp-h2").value,
    document.getElementById("cmp-h3").value,
  ].filter(Boolean);
  const uniq = [...new Set(ids)];
  const out = document.getElementById("cmp-output");

  if (uniq.length < 2) {
    state.lastCompare = null;
    out.innerHTML = `<div class="notice notice-warn">${esc(t("cmp_need_two"))}</div>`;
    return;
  }

  const budgetRaw = document.getElementById("cmp-budget").value;
  const prio = document.getElementById("cmp-priority").value || "balanced";

  try {
    const res = await apiFetch("/api/compare", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hospital_ids: uniq,
        service_key: document.getElementById("cmp-service").value || null,
        preferred_locality: document.getElementById("cmp-locality").value || null,
        budget_cap_inr: budgetRaw ? Number(budgetRaw) : null,
        weights: PRIORITY_WEIGHTS[prio] || PRIORITY_WEIGHTS.balanced,
        distances_km: state.distancesKm,
      }),
    });
    state.lastCompare = res;
    renderCompare(res);
  } catch (err) {
    out.innerHTML = `<div class="notice notice-err">${esc(err.message)}</div>`;
  }
}

function renderCompare(res) {
  const allCols = [...res.confirmed_evidence, ...res.ask_first];
  const cityStrip = (res.city_context || []).length
    ? `<div class="notice"><strong>${esc(t("cmp_city_ref"))}:</strong> ${res.city_context
        .map((c) => `<strong class="tabular">${esc(fmtUnitCostDisplay(c.display_cost, c.unit))}</strong> — ${esc(t("cmp_city_note"))} <a href="${safeUrl(c.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a>`)
        .join("<br>")}</div>`
    : "";

  const headerCells = allCols
    .map((c) => `<th>${esc(c.hospital_name)}<div class="note-sm">${esc(c.evidence_group === "confirmed" ? t("cmp_fee_pub") : t("confirm_directly"))}</div></th>`)
    .join("");

  const rows = [
    [t("cmp_row_fee"), allCols.map((c) =>
      c.price_options.length
        ? c.price_options.map((p) => `<div class="tabular"><strong>${esc(fmtUnitCostDisplay(p.display_cost, p.unit))}</strong>${c.price_options.length > 1 ? `<div class="note-sm">${esc(procLabel(p))}</div>` : ""}</div>`).join("")
        : `<span class="tag tag-warn">${esc(t("cmp_fee_unk"))}</span>`
    )],
    [t("cmp_row_status"), allCols.map((c) => c.evidence_group === "confirmed" ? `<span class="tag">${esc(t("cmp_conf_tag"))}</span>` : `<span class="tag tag-warn">${esc(t("cmp_ask_tag"))}</span>`)],
    [t("cmp_row_specs"), allCols.map((c) => (c.specialties.length ? esc(c.specialties.map((sp) => tSpecialty(sp)).join(", ")) : esc(t("not_listed"))))],
    [t("cmp_row_facs"), allCols.map((c) => (c.facilities.length ? esc(c.facilities.map((fa) => tFacility(fa)).join(", ")) : esc(t("not_listed"))))],
    [t("cmp_row_dist"), allCols.map((c) => (c.distance_km !== null ? esc(t("approx_km", { km: c.distance_km })) : c.has_coordinates ? esc(t("cmp_enable_gps")) : esc(t("address_only"))))],
    [t("cmp_row_slots"), allCols.map(() => esc(t("cmp_slots_unk")))],
    [t("cmp_row_addr"), allCols.map((c) => `${esc(c.address)}<br><a href="${safeUrl(c.map_search)}" target="_blank" rel="noopener noreferrer">${esc(t("open_map"))} ↗</a>`)],
    [t("cmp_row_why"), allCols.map((c) => {
      const bits = [...(c.contributions || []).map((x) => localizeContribution(x.explanation)), ...(c.multiple_clinicians_note ? [t("cmp_multi_doc")] : [])];
      return bits.length ? [...new Set(bits)].map(esc).join("<br>") : esc(t("cmp_alpha_note"));
    })],
    [t("cmp_row_src"), allCols.map((c) => `<a href="${safeUrl(c.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a>`)],
  ];

  const skipped = [];
  for (const grp of ["confirmed_evidence", "ask_first"]) {
    for (const [key, info] of Object.entries(res.criteria_status[grp] || {})) {
      if (!info.active && /unknown|unavailable|not granted/i.test(info.reason)) {
        skipped.push(state.locale === "en" ? stripInternalIds(info.reason).replace(/^Disabled:\s*/i, "") : key === "budget" ? t("lbl_budget_cap") : key === "distance" ? t("cmp_row_dist") : t("lbl_pref_loc"));
      }
    }
  }
  const uniqSkipped = [...new Set(skipped)];

  // Plain-language recommendation (never declares an unpriced hospital cheaper!)
  const allPriced = allCols.length > 0 && allCols.every((c) => c.comparable_upper_inr !== null && c.comparable_upper_inr !== undefined);
  let recHtml = "";
  if (allPriced) {
    const cheapest = [...allCols].sort((a, b) => a.comparable_upper_inr - b.comparable_upper_inr)[0];
    recHtml = `<div class="notice notice-ok"><strong>${esc(t("cmp_rec_title"))}:</strong> ${esc(t("cmp_rec_priced", { name: cheapest.hospital_name, fee: fmtINR(cheapest.comparable_upper_inr) }))}</div>`;
  } else {
    recHtml = `<div class="notice notice-warn"><strong>${esc(t("cmp_rec_title"))}:</strong> ${esc(t("cmp_rec_unknown"))}</div>`;
  }

  document.getElementById("cmp-output").innerHTML = `
    ${recHtml}
    ${cityStrip}
    <div class="panel"><div class="table-wrap"><table class="compare-table"><thead><tr><th>${esc(t("cmp_th_item"))}</th>${headerCells}</tr></thead><tbody>${rows.map(([label, cells]) => `<tr><td>${esc(label)}</td>${cells.map((v) => `<td>${v}</td>`).join("")}</tr>`).join("")}</tbody></table></div></div>
    ${uniqSkipped.length ? `<div class="notice"><strong>${esc(t("cmp_skipped_title"))}</strong> ${esc(t("cmp_skipped_body"))} ${uniqSkipped.map(esc).join(" · ")}</div>` : ""}
    <p class="note-sm">${esc(t("cmp_footer_note"))}</p>
  `;
}

// --- 5. Hospitals Directory (All 55 MP Districts + District/City/Locality/Distance Sort) ---

function renderHospitals() {
  if (!state.catalog) return;
  const q = expandSearchTerm(document.getElementById("hosp-search").value);
  const dist = document.getElementById("hosp-district").value;
  const city = document.getElementById("hosp-city").value;
  const loc = document.getElementById("hosp-locality").value;
  const spec = document.getElementById("hosp-specialty").value;
  const cat = document.getElementById("hosp-category").value;
  const svcTag = document.getElementById("hosp-service")?.value || "";
  const budgetRaw = document.getElementById("hosp-budget")?.value || "";
  const budgetMax = budgetRaw ? Number(budgetRaw) : null;
  const sortBy = document.getElementById("hosp-sort").value || "name";
  const provPrices = state.catalog.prices.provider_scenario;

  const hi=state.locale==="hi";
  const slotText=slot=>slot==="morning"?(hi?"सुबह":"Morning"):(hi?"शाम":"Evening");
  let slots=document.getElementById("demo-slots");
  if(!slots){
    slots=document.createElement("select");slots.id="demo-slots";slots.className="field";
    const label=document.createElement("label");label.className="field-label";
    label.append(document.createElement("span"),slots);
    document.getElementById("hosp-specialty").parentElement.append(label);
    slots.onchange=renderHospitals;
  }
  slots.parentElement.hidden=!state.catalog.source_metadata?.is_synthetic;
  if(slots.lang!==state.locale){
    const prev=slots.value;
    slots.lang=state.locale;
    slots.previousElementSibling.textContent=hi?"काल्पनिक समय · बुकिंग नहीं":"Demo slots · no booking";
    slots.innerHTML=`<option value="">${hi?"सभी समय":"Any time"}</option><option value="morning">${slotText("morning")}</option><option value="evening">${slotText("evening")}</option>`;
    slots.value=prev;
  }
  const matchesDoc=doc=>(!slots.value||slots.value===doc.demo_slot)&&(!spec||spec===doc.specialty);
  const filtered = state.catalog.facilities.filter((f) => {
    if(slots.value && !(f.doctors||[]).some(matchesDoc))return false;
    if (dist && f.district !== dist) return false;
    if (city && f.city !== city) return false;
    if (loc && f.locality !== loc) return false;
    if (cat && f.category !== cat) return false;
    if (spec && !(f.specialties || []).includes(spec)) return false;
    if (svcTag && !(f.facilities || []).includes(svcTag)) return false;
    if (budgetMax !== null && !Number.isNaN(budgetMax) && budgetMax > 0) {
      const linked = provPrices.filter((p) => p.hospital_id === f.hospital_id);
      const fits = linked.some((p) => {
        const hi = p.typical_cost ?? p.maximum_cost ?? p.minimum_cost;
        return hi !== null && Number(hi) <= budgetMax;
      });
      if (!fits) return false;
    }
    if (q) {
      const hay = [
        f.hospital_name, f.district || "", f.city || "", f.address, f.locality || "",
        ...(f.specialties || []), ...(f.specialties || []).map((sp) => tSpecialty(sp)),
        ...(f.facilities || []), ...(f.facilities || []).map((fa) => tFacility(fa)),
        ...(f.doctors || []).map((d) => d.name),
      ].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (sortBy === "distance") {
    filtered.sort((a, b) => {
      const da = state.distancesKm[a.hospital_id];
      const db = state.distancesKm[b.hospital_id];
      if (da !== undefined && db !== undefined) return da - db;
      if (da !== undefined) return -1;
      if (db !== undefined) return 1;
      return a.hospital_name.localeCompare(b.hospital_name);
    });
  } else {
    filtered.sort((a, b) => (a.district || "").localeCompare(b.district || "") || a.hospital_name.localeCompare(b.hospital_name));
  }

  renderHospitalMap(filtered);
  document.getElementById("hosp-compare-jump").textContent = t("btn_cmp_selected", { n: state.selectedCompareIds.length });

  document.getElementById("hosp-list").innerHTML = filtered.length
    ? filtered
        .map((f) => {
          const linked = provPrices.filter((p) => p.hospital_id === f.hospital_id);
          const isSel = state.selectedCompareIds.includes(f.hospital_id);
          const d = state.distancesKm[f.hospital_id];
          return `
            <article class="panel" id="hosp-card-${esc(f.hospital_id)}">
              <div class="row mb-2">
                <div class="wrap-row">
                  <span class="tag tag-info">${esc(tCat(f.category, f.category))}</span>
                  <span class="tag tag-neutral">${esc(districtLabel(f.district))}</span>
                </div>
                ${
                  d !== undefined
                    ? `<span class="tag">${esc(t("approx_km", { km: d.toFixed(1) }))}</span>`
                    : f.latitude === null
                    ? `<span class="tag tag-warn">${esc(t("address_only"))}</span>`
                    : ""
                }
              </div>
              <h3>${esc(f.hospital_name)}</h3>
              <p class="note-sm mt-1">${esc(f.address)}</p>
              ${f.coordinate_review && f.latitude !== null ? `<div class="notice notice-warn mt-2">${esc(localizeCoordReview(f.coordinate_review))}</div>` : ""}
              ${
                (f.specialties || []).length
                  ? `<div class="tag-list">${f.specialties.slice(0, 5).map((s) => `<span class="tag tag-neutral">${esc(tSpecialty(s))}</span>`).join("")}${f.specialties.length > 5 ? `<span class="tag tag-neutral">${esc(t("more_count", { n: f.specialties.length - 5 }))}</span>` : ""}</div>`
                  : ""
              }
              ${
                (f.doctors || []).length
                  ? `<p class="note-sm mt-2"><strong>${esc(t("lbl_doctors"))}:</strong> ${f.doctors[0].demo_slot ? esc((hi?"डेमो · ":"Demo · ")+slotText(f.doctors[0].demo_slot)+" · "+f.doctors.filter(matchesDoc).length) : f.doctors.map(doc=>esc(doc.name)).join(", ")}</p>`
                  : ""
              }
              <div class="mt-2">
                ${
                  linked.length
                    ? linked.slice(0, 3).map((p) => `<div class="entry-row"><span class="note-sm">${esc(procLabel(p))}</span><strong class="tabular">${fmtRange(p)}</strong></div>`).join("")
                    : `<p class="note-sm">${esc(t("hosp_no_fee"))}</p>`
                }
              </div>
              <div class="card-sep row">
                <div class="wrap-row">
                  <a class="btn-outline btn-sm" href="${safeUrl(f.map_search)}" target="_blank" rel="noopener noreferrer">${esc(t("open_map"))} ↗</a>
                  <a class="link-btn" href="${safeUrl(f.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a>
                </div>
                <button type="button" class="${isSel ? "btn-primary" : "btn-outline"} btn-sm" data-toggle-cmp="${esc(f.hospital_id)}">${esc(isSel ? t("btn_selected") : t("btn_compare"))}</button>
              </div>
            </article>
          `;
        })
        .join("")
    : `<div class="panel"><p class="mb-0">${esc(t("hosp_no_match"))}</p></div>`;

  document.querySelectorAll("[data-toggle-cmp]").forEach((b) =>
    b.addEventListener("click", () => {
      const hid = b.dataset.toggleCmp;
      if (state.selectedCompareIds.includes(hid)) state.selectedCompareIds = state.selectedCompareIds.filter((x) => x !== hid);
      else {
        if (state.selectedCompareIds.length >= 3) state.selectedCompareIds.shift();
        state.selectedCompareIds.push(hid);
      }
      renderHospitals();
    })
  );

  document.getElementById("hosp-doctors-tbody").closest("table").querySelector("thead th:last-child").textContent=hi?"समय (डेमो)":"Time (demo)";
  const feeIndex=new Map(provPrices.map(p=>[p.hospital_id+"|"+p.service_key,p]));
  document.getElementById("hosp-doctors-tbody").innerHTML=filtered.flatMap(f=>
    (f.doctors||[]).filter(matchesDoc).map(doc=>{
      const fee=feeIndex.get(f.hospital_id+"|"+doc.service_key);
      const when=doc.demo_slot?(hi?"डेमो · ":"Demo · ")+slotText(doc.demo_slot):t("confirm_directly");
      return `<tr><td>${esc(doc.name)}</td><td>${esc(tSpecialty(doc.specialty))}</td><td>${esc(f.hospital_name)}</td><td>${fee?esc(fmtRange(fee)):esc(t("confirm_directly"))}</td><td>${esc(when)}</td></tr>`;
    })).join("");
}

function requestGps() {
  if (!navigator.geolocation) {
    state.gpsState = "unavail";
    updateGpsStatusText();
    return;
  }
  state.gpsState = "checking";
  updateGpsStatusText();
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude, longitude } = pos.coords;
      state.userCoords = { lat: latitude, lon: longitude };
      const dists = {};
      for (const f of state.catalog.facilities) {
        if (f.verification_status !== "synthetic_demo" && f.latitude != null && f.longitude != null) {
          dists[f.hospital_id] = haversineKm(latitude, longitude, f.latitude, f.longitude);
        }
      }
      state.distancesKm = dists;
      state.gpsState = "ok";
      document.getElementById("hosp-sort").value = "distance";
      updateGpsStatusText();
      renderHospitals();
    },
    () => {
      state.gpsState = "denied";
      updateGpsStatusText();
    },
    { timeout: 8000 }
  );
}

// --- 6. Assistant (Hybrid RapidFuzz + TF-IDF + LSA + Multi-turn Context) ---

function localizeGuideMessage(res) {
  if (res.action === "emergency") return t("asst_emerg_msg");
  if (res.action === "block_pii") return t("asst_pii_msg");
  if (res.action === "refuse_clinical") return t("asst_refuse_msg");
  if (res.action === "urgent_clinical_advice") return t("asst_vision_msg");
  if (res.action === "clarify_service") return t("asst_clarify_svc_msg");
  return stripInternalIds(res.approved_text);
}

function renderGuideResult(res) {
  const out = document.getElementById("asst-result");
  let cls = "notice-ok";
  let heading = t("asst_head_ok");
  if (res.action === "emergency") { cls = "notice-err"; heading = t("asst_head_emerg"); }
  else if (res.action === "block_pii") { cls = "notice-err"; heading = t("asst_head_pii"); }
  else if (res.action === "refuse_clinical" || res.action === "urgent_clinical_advice") { cls = "notice-warn"; heading = t("asst_head_refuse"); }
  else if (res.action === "clarify" || res.action === "clarify_service") { cls = "notice-warn"; heading = t("asst_head_clarify"); }

  const corrHtml = (res.corrections || []).length
    ? `<p class="note-sm mt-2"><strong>${esc(t("asst_corrections"))}</strong> ${esc(res.corrections.join(", "))}</p>`
    : "";

  const evHtml = (res.evidence_cards || [])
    .map((c) => {
      let badgeTxt = tBadge("reference_rate");
      let badgeCls = "tag-info";
      if (c.type === "provider_scenario") { badgeTxt = tBadge("provider_tariff"); badgeCls = ""; }
      else if (c.type === "city_scenario") { badgeTxt = tBadge("city_range"); }
      else if (c.type === "listing_only") { badgeTxt = tBadge("network_listing"); }
      else if (c.type === "ask_first") { badgeTxt = t("cmp_ask_tag"); badgeCls = "tag-warn"; }
      else if (c.type === "scheme") { badgeTxt = t("nav_schemes"); }
      else if (c.type === "facility") { badgeTxt = t("nav_hospitals"); }

      let cardTitle = stripInternalIds(c.title);
      if (c.type === "scheme") cardTitle = tScheme(c.id, "title", cardTitle);
      else if (c.type === "provider_scenario" || c.type === "city_scenario" || c.type === "listing_only") {
        const rec = priceById(c.id);
        if (rec) {
          cardTitle = procLabel(rec);
          if (rec.provider_name && !cardTitle.includes(rec.provider_name)) {
            cardTitle = `${cardTitle} — ${rec.provider_name}`;
          }
        }
      }

      const cardNote = c.type === "scheme" ? tScheme(c.id, "coverage", "") : state.locale === "en" ? c.note || "" : "";
      const priceDisp = c.price_display === "Fee unknown" ? t("cmp_fee_unk") : c.price_display === "Address only" ? t("address_only") : c.price_display === "PA price unknown" ? t("cmp_fee_unk") : c.price_display;

      return `
        <div class="panel">
          <span class="tag ${badgeCls}">${esc(badgeTxt)}</span>
          <h4 class="mt-2">${esc(cardTitle)}</h4>
          ${priceDisp ? `<div class="total-amount tabular">${esc(priceDisp)}</div>` : ""}
          ${cardNote ? `<p class="note-sm">${esc(cardNote)}</p>` : ""}
          ${c.source_url ? `<div class="mt-2"><a href="${safeUrl(c.source_url)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ↗</a></div>` : ""}
        </div>
      `;
    })
    .join("");

  const altHtml = (res.alternatives || [])
    .map((a) => `<button type="button" class="btn-outline btn-sm" data-asst-alt="${esc(a.query || stripInternalIds(a.label))}">${esc(stripInternalIds(a.label))}</button>`)
    .join("");

  const tabNameKey = { estimator: "nav_estimator", compare: "nav_compare", hospitals: "nav_hospitals", schemes: "nav_schemes", plan: "nav_plan" }[res.target_tab];
  const jumpBtn = res.action === "navigate" && res.target_tab && tabNameKey
    ? `<button type="button" class="btn-primary btn-sm" id="asst-jump-btn" data-tab="${esc(res.target_tab)}" data-dist="${esc(res.resolved_district || "")}" data-svc="${esc(res.resolved_service || "")}" data-spec="${esc(res.resolved_specialty || "")}">${esc(t("asst_open_tab", { tab: t(tabNameKey) }))}</button>`
    : "";

  out.innerHTML = `
    ${res.public_directory?.length ? `<section class="panel"><b>${state.locale==="hi"?"ज़िला सूची · सेवाएँ और शुल्क जाँचें":"Official directory · confirm services and fees"}</b><ul>${officialLinks(districtEntries("",res.public_directory),state.locale==="hi")}</ul></section>` : ""}
    <div class="panel">
      <div class="notice ${cls}">
        <strong>${esc(heading)}</strong>
        <p class="mt-1 mb-0">${esc(localizeGuideMessage(res))}</p>
        ${res.action === "emergency" ? `<div class="mt-2"><a class="btn-danger btn-sm" href="tel:112">${esc(t("emerg_call"))}</a></div>` : ""}
      </div>
      ${corrHtml}
      ${evHtml ? `<div class="grid-3 mt-3">${evHtml}</div>` : ""}
      ${altHtml ? `<div class="wrap-row mt-2">${altHtml}</div>` : ""}
      ${(res.source_urls || []).length || jumpBtn ? `<div class="card-sep row"><div class="note-sm">${(res.source_urls || []).map((u, i) => `<a href="${safeUrl(u)}" target="_blank" rel="noopener noreferrer">${esc(t("source"))} ${i + 1} ↗</a>`).join(" · ")}</div>${jumpBtn}</div>` : ""}
    </div>
  `;

  document.querySelectorAll("[data-asst-alt]").forEach((b) => b.addEventListener("click", () => submitGuide(b.dataset.asstAlt)));
  document.getElementById("asst-jump-btn")?.addEventListener("click", (e) => {
    const { tab, dist, svc, spec } = e.currentTarget.dataset;
    if (dist && (state.catalog?.districts || []).some((d) => d.name === dist)) {
      state.district = dist;
      document.getElementById("city-select").value = dist;
      if (tab === "hospitals") document.getElementById("hosp-district").value = dist;
      applyDistrictScope();
    }
    if (tab === "estimator" && svc) {
      document.getElementById("est-filter").value=svc;
      populateEstimatorSelect();
    } else if (tab === "compare" && state.chatContext.hospitals.length >= 2) {
      document.getElementById("cmp-h1").value = state.chatContext.hospitals[0];
      document.getElementById("cmp-h2").value = state.chatContext.hospitals[1];
      document.getElementById("cmp-h3").value = state.chatContext.hospitals[2] || "";
      if (svc) document.getElementById("cmp-service").value = svc;
      state.lastCompare = null;
    } else if (tab === "hospitals" && spec) {
      document.getElementById("hosp-specialty").value = spec;
      renderHospitals();
    }
    switchTab(tab);
  });
}


let guideSeq=0, recentCare=null;
const cleanCare=s=>String(s||"").toLowerCase().replace(/ँ/g,"ं").replace(/[^\p{L}\p{M}\d]+/gu," ").trim();
const hasCare=(s,k)=>!!k&&(" "+s+" ").includes(" "+k+" ");
const careNames={
 CBC:"blood count|blood test cbc|सीबीसी|खून की जांच",ECG:"ईसीजी|ekg",EYE_TEST:"eye test|eye checkup|vision test|aankh ki janch|आंख की जांच|नेत्र जांच",
 GLUCOSE:"fasting glucose|fasting sugar|खाली पेट शुगर",HBA1C:"hba1c|एचबीए1सी",KFT:"kidney function|rft",LFT:"liver function",
 MRI:"brain mri|mri brain|सिर की एमआरआई",MRI_SPINE:"spine mri|mri spine",CT:"head ct|ct head|ct scan head",CT_CHEST:"chest ct|ct chest",
 XR_CHEST_PA:"chest x ray pa|chest xray pa|pa chest xray",USG:"abdomen ultrasound|usg abdomen",USG_PREG:"pregnancy ultrasound",
 OPD:"consultation|opd|ओपीडी",OPD_CARD:"cardiologist|heart doctor|दिल के डॉक्टर",OPD_EYE:"eye doctor|eye specialist|नेत्र विशेषज्ञ",OPD_DENT:"dentist|dental consultation|दांत के डॉक्टर",
 DEL_C:"c section|cesarean|सिजेरियन",DEL_V:"normal delivery|सामान्य प्रसव",CATARACT:"cataract|मोतियाबिंद",GENERAL:"general ward|general room",PRIVATE:"private room|निजी कमरा",AMB:"ambulance|एम्बुलेंस",THYROID:"thyroid test|थायरॉइड",REG:"registration fee"
};
function matchCare(query,services){
  const q=cleanCare(query);
  const found=[];
  for(const s of services){
    const key=s.service_key;
    const names=(s.label||"").replace("[SYNTHETIC]","").split("·");
    const words=cleanCare(names[0]).split(" ");
    const aliases=[...names,...(careNames[key]||"").split("|")];
    if(!/^(APP|HOME|GENERAL|PRIVATE|SHARED|ER|CA|CT|MRI|SAMPLE|MED|SUPPLY|GROUP|OPD_.*|USG|DEL_.*)$/.test(key))aliases.push(key);
    if(words[0].length>=5&&!["CT_CHEST","USG_PREG","XR_BONE","MRI_SPINE","OPD_EYE","OPD_DENT","ER","MED","FOLLOWUP"].includes(key)&&!/^(blood|serum|kidney|heart|chest|general|brain|spine|pregnancy|medical|home|dental|normal|sample|private|shared|fasting|urine|glucose|post|covid|vitamin|liver|complete)$/.test(words[0]))aliases.push(words[0]);
    for(const alias of aliases.map(cleanCare)){
      if(alias.length<2||!hasCare(q,alias))continue;
      const start=(" "+q+" ").indexOf(" "+alias+" ");
      found.push({key,start,end:start+alias.length});
    }
  }
  const selected=[];
  for(const x of found.sort((a,b)=>(b.end-b.start)-(a.end-a.start))){
    if(!selected.some(y=>x.start<y.end&&y.start<x.end))selected.push(x);
  }
  const keys=[...new Set(selected.map(x=>x.key))];
  if(keys.some(k=>k.startsWith("OPD_")))return keys.filter(k=>k!=="OPD");
  return keys;
}
function careRequest(q,res,prior,catalog,selectedDistrict){
  if(!catalog?.source_metadata?.is_synthetic||!["navigate","clarify","clarify_service"].includes(res.action))return null;
  const text=cleanCare(q);
  if(/diagnos|prescri|medicine|dosage|symptom|pain|bleeding|emergency|इलाज बत|दर्द|लक्षण|दवा|खुराक|योजना|scheme|ayushman|should i|करवाना चाहिए|दिक्कत/.test(text))return null;
  const districts=catalog.districts.filter(d=>[d.name,d.name_hi,...(d.aliases||[])].some(a=>hasCare(text,cleanCare(a))));
  if(districts.length>1)return {ask:true};
  const district=districts[0]?.name||(!prior&&selectedDistrict!=="Bhopal"&&res.resolved_district==="Bhopal"?selectedDistrict:null)||res.resolved_district||res.context?.district||prior?.district||selectedDistrict;
  const cost=/cost|price|compare|budget|rate|cheapest|charges|fee|kitn|khrch|kharch|paisa|sast|ssta|total|under|below|दाम|खर्च|शुल्क|तुलना|कीमत|कितन|बजट|सस्त/.test(text);
  let keys=matchCare(q,catalog.services);
  if(!keys.length&&cost&&res.intent==="cost_estimate"&&res.corrections?.length&&catalog.services.some(s=>s.service_key===res.resolved_service))keys=[res.resolved_service];
  const choices=[];
  for(const [pat,pair] of [[/\bmri\b|एमआरआई/,["MRI","MRI_SPINE"]],[/\bct\b|सीटी स्कैन/,["CT","CT_CHEST"]],[/x ?ray|एक्स रे/,["XR_CHEST_PA","XR_BONE"]],[/ultrasound|sonography|अल्ट्रासाउंड/,["USG","USG_PREG"]]]){
    if(pat.test(text)&&!pair.some(k=>keys.includes(k)))choices.push(...pair);
  }
  if(choices.length)return {choices,district,keys};
  const cash=q.replace(/,/g,"").match(/(?:₹|under|below|within|budget|बजट|अंदर)\s*(?:is |of |है )?(?:rs\.?|₹)?\s*(\d{1,7})|(\d{1,7})\s*(?:rs\b|rupees|रुपये|रुपए|के अंदर|se kam|ke andar)/i);
  const limit=cash?Number(cash[1]||cash[2]):null;
  const follow=prior&&(/^(compare|cheapest|total|और|तुलना|सस्ता|वही|same|which is cheaper|dono|sabse sasta|budget|under|below)\b/i.test(text)||/^(तुलना|सस्ता|वही|और|बजट)/.test(text)||districts.some(d=>[cleanCare(d.name),cleanCare(d.name_hi)].includes(text))||/^\d+ (rs|रुपये)/.test(text));
  if(!keys.length&&follow&&text.split(" ").length<=6&&!/\b(?:test|scan|xray|surgery|hospital)\b|जांच|सर्जरी/.test(text))keys=prior.keys;
  if(keys.length && /\b(?:twice|three|two|\d+ days?|\d+ tests?)\b|\d+ दिन/.test(text))return {ask:true};
  if(!keys.length||!catalog.districts.some(d=>d.name===district))return null;
  if(keys.length===1&&!cost&&!cash&&!follow&&res.intent!=="cost_estimate"&&text.split(" ").length>2)return null;
  if(keys.length>5)return {ask:true};
  return {keys,district,limit:limit??(follow?prior.limit:null)};
}
async function priceCare(req,catalog){
  const {keys,district}=req;
  const rows=[...catalog.prices.provider_scenario,...catalog.prices.city_scenario].filter(p=>p.district===district&&p.verification_status==="synthetic_demo"&&keys.includes(p.service_key));
  const ids=[...new Set(rows.map(p=>p.hospital_id).filter(id=>id?.startsWith("SYN-MP-")))];
  if(!ids.length)ids.push(null);
  const results=await Promise.all(ids.slice(0,3).map(async id=>{
    const chosen=keys.map(k=>rows.find(p=>p.service_key===k&&p.hospital_id===id)||rows.find(p=>p.service_key===k&&p.use_scope==="city_scenario"));
    if(chosen.some(p=>!p))return null;
    const lines=chosen.map(p=>({procedure_id:p.procedure_id,qty:1}));
    const estimate=await apiFetch("/api/estimate",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({lines,scenario_type:"auto",location:catalog.districts.find(d=>d.name===district).location_label})});
    if(!estimate.subtotal||estimate.is_partial||estimate.has_blocks||estimate.items.length!==lines.length)return null;
    return {id,chosen,lines,total:estimate.subtotal.max};
  }));
  return results.filter(Boolean).sort((a,b)=>a.total-b.total);
}

function showCare(req,options,out){
  const hi=state.locale==="hi", say=(en,h)=>hi?h:en;
  const box=document.createElement("section");
  box.className="panel stack-md";box.setAttribute("aria-live","polite");out.replaceChildren(box);
  const line=(txt,tag="p",host=box)=>{
    const el=document.createElement(tag);el.textContent=txt;host.append(el);return el;
  };
  const btn=(txt,fn,host=box)=>{
    const b=line(txt,"button",host);b.className="btn-outline btn-sm";b.type="button";b.onclick=fn;return b;
  };
  if(req.ask){line(say("Choose one district and up to five services, one unit each.","एक ज़िला और अधिकतम पाँच सेवाएँ चुनें, एक-एक इकाई।"));return;}
  const name=k=>{
    const raw=state.catalog.services.find(s=>s.service_key===k)?.label||k;
    return (raw.split("·")[hi?1:0]||raw).replace("[SYNTHETIC]","").trim();
  };
  line(districtLabel(req.district)+" · "+say("Demo prices","डेमो शुल्क"),"h3");
  if(req.choices){
    line(say("Which service is on your request?","आपकी पर्ची पर कौन सी सेवा है?"));
    const group=line("","div");group.className="wrap-row";
    for(const k of req.choices)btn(name(k),()=>submitGuide(req.district+" "+req.keys.join(" + ")+" "+state.catalog.services.find(s=>s.service_key===k).label.split("·")[0]+" cost"),group);
    return;
  }
  if(!options.length){
    line(say("No complete estimate. Check individual services and avoid combining room fees with packages.","पूरा अनुमान नहीं बना। सेवाएँ अलग जाँचें और पैकेज में कमरा दोबारा न जोड़ें।"));
    btn(t("nav_estimator"),()=>switchTab("estimator"));return;
  }
  recentCare=req;
  state.chatContext={intent:"cost_estimate",service:req.keys[0],district:req.district,hospitals:options.map(x=>x.id).filter(Boolean),specialty:null,budget_cap_inr:req.limit||null};
  renderContextBar();
  line(say("One unit each. Only the listed services are included. These are fictional examples.","हर सेवा की एक इकाई। केवल नीचे दी गई सेवाएँ शामिल हैं। ये काल्पनिक उदाहरण हैं।"));
  if(req.limit!=null)line(say("Budget","बजट")+" · "+fmtINR(req.limit));
  function selectDistrict(){
    const el=document.getElementById("city-select");
    if(state.district!==req.district){
      el.value=req.district;el.dispatchEvent(new Event("change"));
    }
  }
  for(const x of options){
    const card=line("","article");card.className="panel";
    const provider=x.id?say("Demo provider ","डेमो अस्पताल ")+x.id.slice(-1):districtLabel(req.district);
    line(provider+" · "+fmtINR(x.total),"h4",card);
    for(const p of x.chosen)line(name(p.service_key)+" · "+fmtINR(p.typical_cost),"p",card).className="note-sm";
    if(req.limit!=null)line((x.total>req.limit?say("Over by ","बजट से अधिक "):say("Remaining ","शेष "))+fmtINR(Math.abs(req.limit-x.total)),"strong",card);
    const actions=line("","div",card);actions.className="wrap-row mt-2";
    btn(say("Open estimate","अनुमान खोलें"),()=>{
      if(state.estimatorLines.length&&!confirm(say("Replace the open estimate?","खुला अनुमान बदलें?")))return;
      selectDistrict();
      state.estimatorLines=x.lines.map(l=>({...l}));
      document.getElementById("est-filter").value="";
      populateEstimatorSelect();switchTab("estimator");runEstimate();
    },actions);
    const add=btn(say("Add to My Plan","मेरी योजना में जोड़ें"),()=>{
      if(!state.consentGranted&&!confirm(say("Start a temporary plan in this tab and add this demo expense?","इस टैब में अस्थायी योजना शुरू करके डेमो खर्च जोड़ें?")))return;
      state.consentGranted=true;
      const id="guide-"+x.lines.map(l=>l.procedure_id).sort().join("+");
      if(!state.planItems.some(i=>i.id===id))state.planItems.push({id,kind:"Expense",label:(districtLabel(req.district)+" · "+provider+" · "+req.keys.join(" + ")).slice(0,80),note:say("Demo estimate","डेमो अनुमान"),dueISO:kolkataTodayISO(),plannedINR:x.total,actualINR:0,done:false});
      add.disabled=true;switchTab("plan");renderHome();
    },actions);
  }
  if(options.length>1){
    const gap=options.at(-1).total-options[0].total;
    line(say("Price difference for the same services","समान सेवाओं के खर्च का अंतर")+" · "+fmtINR(gap));
    if(req.keys.length===1)btn(say("Compare facilities","अस्पतालों की तुलना करें"),()=>{
      if(state.district!==req.district&&state.estimatorLines.length&&!confirm(say("Changing district clears the open estimate. Continue?","ज़िला बदलने से खुला अनुमान हटेगा। जारी रखें?")))return;
      selectDistrict();
      ["cmp-h1","cmp-h2","cmp-h3"].forEach((id,i)=>document.getElementById(id).value=options[i]?.id||"");
      document.getElementById("cmp-service").value=req.keys[0];
      document.getElementById("cmp-budget").value=req.limit||"";
      document.getElementById("cmp-locality").value="";
      state.lastCompare=null;switchTab("compare");
    });
  }
}


// Voice is optional. Never start recording on navigation or retry without a tap.
let voice=null;
function setupVoice(){
  voice?.dispose();
  const form=document.getElementById("asst-form"),input=document.getElementById("asst-input");
  const hi=state.locale==="hi",lang=hi?"hi-IN":"en-IN",say=(en,h)=>hi?h:en;
  const Recognition=window.SpeechRecognition||window.webkitSpeechRecognition;
  const synth=window.speechSynthesis;
  const mic=document.createElement("button");
  mic.id="asst-mic";mic.type="button";
  mic.innerHTML='<svg class="ico" aria-hidden="true" viewBox="0 0 24 24"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6"/></svg>';
  Object.assign(mic.style,{width:"44px",height:"44px",borderRadius:"50%",padding:"0",flexShrink:"0"});
  form.querySelector(":scope > svg")?.classList.add("hidden");
  Object.assign(form.style,{display:"grid",gridTemplateColumns:"minmax(0,1fr) 44px auto",alignItems:"center",gap:"6px"});
  input.after(mic);
  const bar=document.createElement("div");
  bar.className="wrap-row note-sm mt-1";form.after(bar);
  const status=document.createElement("span");
  status.setAttribute("role","status");status.id="voice-status";
  mic.setAttribute("aria-describedby",status.id);
  const read=document.createElement("button");
  read.type="button";read.className="btn-outline btn-sm";read.hidden=true;
  bar.append(status,read);
  let rec=null,answer="",speech=null,spoken=false;
  const fallback=say("Voice unavailable here. Type or use your keyboard mic.","यहाँ आवाज़ उपलब्ध नहीं है। टाइप करें या कीबोर्ड का माइक इस्तेमाल करें।");
  function paint(){
    mic.className=rec?"btn-danger":"btn-outline";
    mic.title=rec?say("Cancel listening","सुनना बंद करें"):say("Ask by voice","बोलकर पूछें");
    mic.setAttribute("aria-label",mic.title);
    mic.setAttribute("aria-pressed",String(!!rec));
    read.textContent=speech?say("Stop audio","आवाज़ रोकें"):say("Hear answer","जवाब सुनें");
    read.classList.toggle("hidden",!answer||!synth||!window.SpeechSynthesisUtterance);
    read.hidden=false;
  }
  function stop(){
    const old=rec;rec=null;spoken=false;
    try{old?.abort();}catch{}
    if(speech){speech=null;synth.cancel();}
    status.textContent="";paint();
  }
  function speak(){
    if(!answer||!synth||!window.SpeechSynthesisUtterance)return;
    const msg=new SpeechSynthesisUtterance(answer);
    speech=msg;msg.lang=lang;
    const preferred=synth.getVoices().find(v=>v.lang.replace("_","-").toLowerCase()===lang.toLowerCase());
    if(preferred)msg.voice=preferred;
    msg.onend=()=>{if(speech===msg){speech=null;paint();}};
    msg.onerror=()=>{if(speech===msg){speech=null;paint();status.textContent=say("Audio unavailable. Read the answer below.","आवाज़ उपलब्ध नहीं है। जवाब नीचे पढ़ें।");}};
    paint();
    try{synth.speak(msg);}catch{msg.onerror();}
  }
  read.onclick=()=>{const active=!!speech;stop();if(!active)speak();};
  mic.onclick=()=>{
    if(rec){stop();return;}
    stop();
    if(!Recognition){status.textContent=fallback;return;}
    if(!voiceConsent){
      if(!confirm(say("Speak a demo question only. Your browser may process audio online. The transcript will be sent to Aarogyam automatically and the reply read aloud. Avoid private details. Continue?","सिर्फ़ डेमो सवाल बोलें। ब्राउज़र आवाज़ ऑनलाइन प्रोसेस कर सकता है। सवाल अपने आप आरोग्यम को भेजा जाएगा और जवाब सुनाया जाएगा। निजी जानकारी न बोलें। जारी रखें?")))return;
      voiceConsent=true;
    }
    try{
      const r=new Recognition();rec=r;r.lang=lang;r.continuous=false;r.interimResults=false;r.maxAlternatives=1;
      const noSound=say("Didn’t catch that. Tap to retry.","सुनाई नहीं दिया। फिर से माइक दबाएँ।");
      r.onerror=e=>{
        if(r!==rec)return;
        stop();
        status.textContent=["not-allowed","service-not-allowed"].includes(e.error)?say("Allow microphone access or type.","माइक की अनुमति दें या टाइप करें।"):e.error==="no-speech"?noSound:fallback;
      };
      r.onend=()=>{if(r===rec){rec=null;paint();status.textContent=noSound;}};
      r.onresult=e=>{
        if(r!==rec)return;
        const q=e.results[e.resultIndex||0]?.[0]?.transcript?.trim();
        stop();
        if(!q||q.length>input.maxLength){status.textContent=say("Try a shorter question.","छोटा सवाल बोलकर देखें।");return;}
        input.value=q;submitGuide(q,false,true);
      };
      guideSeq++;answer="";paint();
      status.textContent=say("Listening… Tap mic to cancel.","सुन रहा हूँ… रोकने के लिए माइक दबाएँ।");
      r.start();
    }catch{stop();status.textContent=fallback;}
  };
  paint();
  return {stop,begin(auto){stop();spoken=auto;answer="";paint();},
    reply(text){
      answer=String(text||"").replace(/\s+/g," ").trim().slice(0,750);
      paint();if(spoken&&!document.hidden&&state.activeTab==="assistant")speak();
      spoken=false;
    },
    dispose(){stop();mic.remove();bar.remove();}
  };
}
let voiceConsent=false;
document.addEventListener("visibilitychange",()=>{if(document.hidden)voice?.stop();});
window.addEventListener("pagehide",()=>voice?.stop());

async function submitGuide(raw, preservePrevCtx = false, autoSpeak=false) {
  voice?.begin(autoSpeak);
  const q = raw.trim();
  if (!q) return;
  const seq=++guideSeq;
  state.lastGuideQuery = q;
  document.getElementById("asst-input").value = q;
  const out = document.getElementById("asst-result");
  out.innerHTML = `<div class="panel"><p class="mb-0">${esc(t("asst_searching"))}</p></div>`;

  try {
    const res = await apiFetch("/api/guide", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: q,
        locale: state.locale,
        previous_intent: preservePrevCtx ? null : (state.chatContext.intent || "provider_search"),
        previous_district: state.chatContext.district || state.district,
        previous_service: preservePrevCtx ? null : state.chatContext.service,
        previous_specialty: preservePrevCtx ? null : state.chatContext.specialty,
        previous_hospitals: preservePrevCtx ? [] : state.chatContext.hospitals,
        previous_budget_inr: preservePrevCtx ? null : state.chatContext.budget_cap_inr,
        distances_km: state.distancesKm,
      }),
    });
    if(seq!==guideSeq)return;
    if(res.action==="block_pii"){state.lastGuideQuery="";document.getElementById("asst-input").value="";}
    const request=careRequest(q,res,recentCare,state.catalog,state.district);
    if(request){
      const results=request.keys&&!request.choices?await priceCare(request,state.catalog):[];
      if(seq!==guideSeq)return;
      state.lastGuideRes=null;
      showCare(request,results,out);
      voice?.reply([...out.querySelectorAll("h3,h4,p,strong"+(request.choices?",button":""))].map(el=>el.textContent).join(". "));
      return;
    }
    recentCare=null;
    if (res.context && !preservePrevCtx) state.chatContext = {...res.context,hospitals:(res.context.hospitals||[]).slice(0,5)};
    renderContextBar();
    state.lastGuideRes = res;
    renderGuideResult(res);
    voice?.reply(localizeGuideMessage(res));
  } catch (err) {
    if(seq!==guideSeq)return;
    out.innerHTML = `<div class="notice notice-err">${esc(err.message)}</div>`;
  }
}

// --- 7. My Plan / Personalized Healthcare Journey ---

function addDaysISO(baseISO, days) {
  const [y, m, d] = baseISO.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}


// Device-only opt-in profiles. Only the alias, salt, nonce and ciphertext persist.

// Optional details stay inside the local vault and are excluded from PDF/API requests.
let carePrefs=null;
function buildChecklist(p,hi,today){
  const rows=[
    [today,"Appointment",hi?"समय और लिखित शुल्क की पुष्टि करें":"Confirm appointment and written fees"],
    [p.date,"Visit",hi?"मुलाकात के लिए रिपोर्ट साथ रखें":"Bring reports to the visit"],
    [addDaysISO(p.date,1),"Expense",hi?"बिल और भुगतान का मिलान करें":"Reconcile the bill and payment"]
  ];
  if(p.access)rows.push([today,"Visit",hi?"आने-जाने और व्हीलचेयर की व्यवस्था पूछें":"Check transport and wheelchair access"]);
  if(p.age==="child")rows.push([today,"Visit",hi?"अभिभावक के साथ जाने की व्यवस्था करें":"Arrange for a guardian to attend"]);
  if(p.age==="70+")rows.push([today,"Visit",hi?"योजना पोर्टल पर 70+ विकल्प जाँचें":"Check 70+ options in Scheme Portal"]);
  if(p.follow)rows.push([p.follow,"Follow-up",hi?"तय फॉलो-अप की याद":"Scheduled follow-up"]);
  return rows.map(([dueISO,kind,label],i)=>({id:"check-"+p.date+"-"+kind+"-"+(kind==="Visit"?(i===1?"visit":p.access&&i===3?"access":"support"):dueISO),dueISO,kind,label,note:"",plannedINR:0,actualINR:0,done:false}));
}
function renderPrefs(){
  let box=document.getElementById("care-prefs");
  if(!state.consentGranted){box?.remove();return;}
  const hi=state.locale==="hi", t2=(en,h)=>hi?h:en;
  if(!box){
    box=document.createElement("details");
    box.className="panel no-print";box.id="care-prefs";
    document.getElementById("plan-workspace").prepend(box);
  }
  const today=kolkataTodayISO();
  box.innerHTML=`<summary>${t2("Care profile & visit checklist","स्वास्थ्य प्रोफ़ाइल और मुलाकात की सूची")}</summary>
    <p class="note-sm">${t2("Optional. Use demo details. Saving progress includes these preferences on this browser only.","वैकल्पिक। डेमो जानकारी दें। प्रगति सहेजने पर ये विवरण सिर्फ़ इसी ब्राउज़र में रहेंगे।")}</p>
    <label><input type="checkbox" id="prefs-ok"> ${t2("Use my preferences for planning","योजना के लिए मेरी पसंद का उपयोग करें")}</label>
    <fieldset class="wrap-row mt-2">
    <label>${t2("Age group","आयु वर्ग")}<select class="field" id="prefs-age"><option value="">—</option><option value="child">0–17</option><option value="adult">18–69</option><option value="70+">70+</option></select></label>
    <label>${t2("Visit date","मुलाकात")}<input id="prefs-date" class="field" type="date" required></label>
    <label>${t2("Follow-up if scheduled","तय फॉलो-अप")}<input id="prefs-follow" class="field" type="date"></label>
    <label><input type="checkbox" id="prefs-access"> ${t2("Mobility assistance","आवागमन में सहायता")}</label>
    <button type="button" class="btn-outline btn-sm">${t2("Add checklist","सूची जोड़ें")}</button></fieldset><p role="status"></p>`;
  const field=k=>box.querySelector("#prefs-"+k);
  const set=box.querySelector("fieldset");
  set.disabled=!carePrefs;field("ok").checked=!!carePrefs;
  function fill(){
    field("age").value=carePrefs?.age||"";
    field("date").value=carePrefs?.date||today;
    field("follow").value=carePrefs?.follow||"";
    field("access").checked=!!carePrefs?.access;
  }
  fill();
  box.onchange=()=>{
    set.disabled=!field("ok").checked;
    carePrefs=set.disabled?null:{age:field("age").value,date:field("date").value,follow:field("follow").value,access:field("access").checked};
    if(!carePrefs)fill();
    box.querySelector('[role=status]').textContent=t2("Save progress to update a local account. Existing tasks stay until removed.","स्थानीय खाते में बदलाव सहेजें। पुरानी प्रविष्टियाँ अलग से हटाएँ।");
  };
  box.querySelector("button").onclick=()=>{
    const p=carePrefs;
    if(!p||!p.date||p.date<today||p.date>"9999-12-30"||(p.follow&&p.follow<p.date)){
      box.querySelector('[role=status]').textContent=t2("Use today or later. Follow-up cannot precede the visit.","आज या बाद की तारीख चुनें। फॉलो-अप मुलाकात से पहले नहीं हो सकता।");return;
    }
    const tasks=buildChecklist(p,hi,today).filter(x=>!state.planItems.some(y=>y.id===x.id));
    state.planItems.push(...tasks);renderPlan();renderHome();
    box.querySelector('[role=status]').textContent=t2("Tasks added","प्रविष्टियाँ जोड़ी गईं")+" · "+tasks.length;
  };
}

function sampleReport(hi){
  const host=document.getElementById("view-bills");
  let box=document.getElementById("lab-demo");
  if(!box){
    box=document.createElement("details");box.id="lab-demo";box.className="panel mb-2";
    host.querySelector(".section-head").after(box);
  }
  const labels=hi?["हीमोग्लोबिन","श्वेत रक्त कोशिकाएँ","प्लेटलेट्स"]:["Haemoglobin","White blood cells","Platelets"];
  const samples=[
    [[11.4,12,16,"g/dL"],[7200,4000,11000,"/µL"],[220000,150000,450000,"/µL"]],
    [[13,12,16,"g/dL"],[12000,4000,11000,"/µL"],[130000,150000,450000,"/µL"]]
  ];
  box.innerHTML=`<summary>${hi?"नमूना रिपोर्ट का सार":"Sample lab report summary"}</summary>
  <p class="note-sm">${hi?"काल्पनिक रिपोर्ट की अपनी सीमाओं से तुलना। यह निदान नहीं है।":"Uses only the fictional report’s own reference intervals. No diagnosis."}</p>
  <label>${hi?"डेमो रिपोर्ट":"Demo report"} <select class="field"><option>CBC A</option><option>CBC B</option></select></label>
  <div aria-live="polite"></div>`;
  const sel=box.querySelector("select");
  sel.onchange=()=>{
    const flags=[];
    const lines=samples[sel.selectedIndex].map(([v,min,max,u],i)=>{
      const flag=v<min?(hi?"कम":"below"):v>max?(hi?"अधिक":"above"):"";
      if(flag)flags.push(labels[i]+" · "+flag);
      return `<li>${labels[i]} <b>${v} ${u}</b> (${min}–${max})</li>`;
    });
    box.querySelector("div").innerHTML=`<ul>${lines.join("")}</ul><strong>${hi?"सीमा से बाहर":"Outside sample range"} · ${flags.length}/3</strong><p>${flags.join(", ")}</p>`;
  };
  sel.onchange();
}

let profile = null;
const vaultId = alias => "aarogyam.plan.v1." + alias;
async function planKey(password,salt) {
  const raw = await crypto.subtle.importKey("raw",new TextEncoder().encode(password),"PBKDF2",false,["deriveKey"]);
  return crypto.subtle.deriveKey({name:"PBKDF2",salt,iterations:600000,hash:"SHA-256"},raw,
    {name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
}
async function saveProfile(account) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = new TextEncoder().encode(JSON.stringify({
    prefs:carePrefs,items:state.planItems,budget:state.targetBudgetINR,district:state.district
  }));
  const encrypted = await crypto.subtle.encrypt({name:"AES-GCM",iv},account.key,bytes);
  const id = vaultId(account.alias);
  if(localStorage.getItem(id)!==account.last) throw Error("changed");
  const record=JSON.stringify({salt:[...account.salt],iv:[...iv],data:[...new Uint8Array(encrypted)]});
  localStorage.setItem(id,record);
  account.last=record;
}
function profileUI() {
  const hi=state.locale==="hi";
  const tr=(en,h)=>hi?h:en;
  let area=document.getElementById("profile-area");
  if(!area){
    area=document.createElement("div");
    area.id="profile-area";
    area.className="panel mb-2 no-print";
    document.querySelector("#view-plan .section-head").after(area);
  }
  document.querySelector('[data-t="plan_sub"]').textContent=tr("Guest plans clear on refresh. Use a local login to save progress.","अतिथि का प्लान रीफ़्रेश पर मिट जाएगा। प्रगति सहेजने के लिए स्थानीय लॉगिन करें।");
  area.innerHTML='<div class="wrap-row"></div><p class="note-sm" role="status"></p>';
  const row=area.firstChild, status=area.lastChild;
  function button(label,fn) {
    const el=document.createElement("button");
    el.type="button";el.className="btn-outline btn-sm";el.textContent=label;el.onclick=fn;row.append(el);
  }
  const failed=tr("Save failed. Check browser storage or another open tab.","सेव नहीं हुआ। ब्राउज़र स्टोरेज या दूसरा खुला टैब जाँचें।");
  if(profile){
    row.append(profile.alias);
    button(tr("Save progress","प्रगति सहेजें"),async()=>{
      try{await saveProfile(profile);status.textContent=tr("Saved on this browser.","इस ब्राउज़र में सेव हुआ।");}
      catch{status.textContent=failed;}
    });
    button(tr("Log out","लॉग आउट"),()=>{
      if(confirm(tr("Log out? Unsaved changes will be lost.","लॉग आउट करें? बिना सेव किए बदलाव मिट जाएँगे।"))) location.reload();
    });
    status.textContent=tr("Save after changes. Reset clears the current view. Save again to replace the stored plan.","बदलाव के बाद सेव करें। रीसेट के बाद पुराना प्लान बदलने के लिए फिर सेव करें।");
    return;
  }
  status.textContent=tr("Only on this browser. Clearing site data or losing your password loses access. Use sample data only.","सिर्फ इसी ब्राउज़र में। साइट डेटा मिटने या पासवर्ड भूलने पर प्लान वापस नहीं मिलेगा। केवल डेमो डेटा डालें।");
  function open(create){
    const dialog=document.createElement("dialog");
    dialog.className="demo-info";
    const title=create?tr("Create local account","स्थानीय खाता बनाएँ"):tr("Local login","स्थानीय लॉगिन");
    dialog.innerHTML=`<form><h2>${title}</h2><p>${status.textContent}</p>
      <label>${tr("Alias (no real name)","उपनाम (असली नाम नहीं)")}<input class="field" autocomplete="username" required maxlength="32" autofocus></label>
      <label>${tr("Password (10+ characters)","पासवर्ड (कम से कम 10 अक्षर)")}<input class="field" type="password" autocomplete="${create?"new":"current"}-password" required minlength="10" maxlength="128"></label>
      <p role="alert"></p><div class="wrap-row"><button class="btn-primary">${create?tr("Create & save plan","खाता बनाकर प्लान सहेजें"):title}</button>
      <button type="button" class="btn-outline">${tr("Cancel","रद्द करें")}</button></div></form>`;
    document.body.append(dialog);
    dialog.onclose=()=>dialog.remove();
    dialog.querySelector('[type=button]').onclick=()=>dialog.close();
    dialog.querySelector("form").onsubmit=async e=>{
      e.preventDefault();
      const [user,pass]=dialog.querySelectorAll("input"), alias=user.value.trim().toLowerCase();
      const error=dialog.querySelector('[role=alert]'), submit=dialog.querySelector("button");
      if(!alias||submit.disabled)return;
      submit.disabled=true;
      try{
        const last=localStorage.getItem(vaultId(alias));
        if(create&&last){error.textContent=tr("Alias already used.","उपनाम पहले से उपयोग में है।");return;}
        const rec=JSON.parse(last);
        const salt=create?crypto.getRandomValues(new Uint8Array(16)):new Uint8Array(rec.salt);
        const key=await planKey(pass.value,salt);
        const account={alias,key,salt,last};
        if(!dialog.open)return;
        if(create)await saveProfile(account);
        else{
          const bytes=await crypto.subtle.decrypt({name:"AES-GCM",iv:new Uint8Array(rec.iv)},key,new Uint8Array(rec.data));
          const plan=JSON.parse(new TextDecoder().decode(bytes));
          if(!dialog.open||((state.planItems.length||state.targetBudgetINR)&&!confirm(tr("Replace this guest plan with your saved plan?","अतिथि प्लान की जगह सहेजा प्लान खोलें?"))))return;
          document.getElementById("plan-reset-btn").click();
          const district=document.getElementById("city-select");
          district.value=plan.district;
          if(district.value)district.dispatchEvent(new Event("change"));
          carePrefs=plan.prefs||null;state.planItems=plan.items;
          state.targetBudgetINR=plan.budget;
          document.getElementById("plan-target-budget").value=plan.budget||"";
        }
        profile=account;state.consentGranted=true;
        dialog.close();renderPlan();renderHome();updatePlanBadge();
      }catch{error.textContent=create?failed:tr("Check your alias and password on the same browser.","इसी ब्राउज़र में उपनाम और पासवर्ड जाँचें।");}
      finally{submit.disabled=false;}
    };
    dialog.showModal();
  }
  button(tr("Local login","स्थानीय लॉगिन"),()=>open(false));
  button(tr("Create account","खाता बनाएँ"),()=>open(true));
}

function renderPlan() {
  renderPrefs();
  profileUI();
  document.getElementById("plan-consent-panel").classList.toggle("hidden", state.consentGranted);
  document.getElementById("plan-workspace").classList.toggle("hidden", !state.consentGranted);
  document.getElementById("plan-pdf-btn")?.classList.toggle("hidden", !state.consentGranted);
  document.getElementById("plan-print-btn")?.classList.toggle("hidden", !state.consentGranted);
  document.getElementById("plan-ics-btn").classList.toggle("hidden", !state.consentGranted);
  document.getElementById("plan-reset-btn").classList.toggle("hidden", !state.consentGranted);
  updatePlanBadge();
  if (!state.consentGranted) return;

  const today = kolkataTodayISO();
  const nextWeek = addDaysISO(today, 7);
  if (!document.getElementById("plan-due").value) document.getElementById("plan-due").value = today;

  const planned = state.planItems.reduce((s, x) => s + (Number(x.plannedINR) || 0), 0);
  const paid = state.planItems.reduce((s, x) => s + (Number(x.actualINR) || 0), 0);
  const due = state.planItems.filter((x) => !x.done && x.dueISO <= today).length;
  const upcomingCount = state.planItems.filter((x) => !x.done && x.dueISO > today && x.dueISO <= nextWeek).length;
  const targetCap = Number(state.targetBudgetINR || 0);
  const compareBase = targetCap > 0 ? targetCap : planned;
  const activeSpend = Math.max(paid, targetCap > 0 ? planned : paid);
  const pct = compareBase > 0 ? Math.min(100, Math.round((activeSpend / compareBase) * 100)) : 0;
  const over = compareBase > 0 && activeSpend > compareBase;

  document.getElementById("plan-kpis").innerHTML = `
    <div class="panel"><small>${esc(t("kpi_planned"))}</small><div class="total-amount tabular">${fmtINR(planned)}</div></div>
    <div class="panel"><small>${esc(t("kpi_paid"))}</small><div class="total-amount tabular">${fmtINR(paid)}</div></div>
    <div class="panel"><small>${esc(t("kpi_due"))}</small><div class="total-amount tabular">${due}</div></div>
    <div class="panel"><small>${esc(t("kpi_upcoming_7d"))}</small><div class="total-amount tabular">${upcomingCount}</div></div>
  `;
  const tag = document.getElementById("plan-budget-tag");
  tag.className = `tag ${over ? "tag-err" : ""}`;
  tag.textContent = over
    ? t("budget_over", { amt: fmtINR(activeSpend - compareBase) })
    : t("budget_rem", { amt: fmtINR(Math.max(0, compareBase - activeSpend)) });
  document.getElementById("plan-budget-body").innerHTML = `
    <div class="row"><span class="note-sm">${esc(t("budget_paid_of", { paid: fmtINR(paid), planned: fmtINR(compareBase) }))}</span><strong class="tabular">${pct}%</strong></div>
    <progress class="budget-bar ${over ? "over" : ""}" max="100" value="${pct}">${pct}%</progress>
  `;

  // Upcoming reminders strip (next 7 days & overdue)
  const remindersPanel = document.getElementById("plan-reminders-panel");
  const dueOrSoon = state.planItems
    .filter((x) => !x.done && x.dueISO && x.dueISO <= nextWeek)
    .sort((a, b) => a.dueISO.localeCompare(b.dueISO));
  remindersPanel.classList.toggle("hidden", !dueOrSoon.length);
  document.getElementById("plan-reminders-list").innerHTML = dueOrSoon
    .map(
      (it) =>
        `<span class="tag ${it.dueISO < today ? "tag-err" : it.dueISO === today ? "tag-warn" : "tag-info"}">${esc(it.dueISO)} · ${esc(it.label)}</span>`
    )
    .join("");

  // Category spend summary
  const byCat = {};
  for (const it of state.planItems) {
    byCat[it.kind] = (byCat[it.kind] || 0) + (Number(it.plannedINR) || 0);
  }
  const catSummary = Object.entries(byCat)
    .map(([k, v]) => `${planKindLabel(k)}: ${fmtINR(v)}`)
    .join(" · ");
  document.getElementById("plan-cat-summary").textContent = catSummary;

  // Chronological timeline view
  const sorted = [...state.planItems].sort((a, b) => (a.dueISO || "").localeCompare(b.dueISO || ""));
  const timeline = document.getElementById("plan-timeline");
  if (!sorted.length) {
    timeline.innerHTML = `<p class="note-sm mb-0">${esc(t("plan_empty"))}</p>`;
  } else {
    timeline.innerHTML = sorted
      .map((it) => {
        let dotCls = "";
        let status = t("status_upcoming");
        let badgeCls = "tag-info";
        if (it.done) { dotCls = "done"; status = t("status_done"); badgeCls = ""; }
        else if (it.dueISO < today) { dotCls = "overdue"; status = t("status_overdue"); badgeCls = "tag-err"; }
        else if (it.dueISO === today) { dotCls = "today"; status = t("status_today"); badgeCls = "tag-warn"; }
        return `
          <div class="journey-item">
            <span class="journey-dot ${dotCls}" aria-hidden="true"></span>
            <div class="row">
              <div class="wrap-row">
                <span class="tag tag-neutral">${esc(planKindLabel(it.kind))}</span>
                <span class="tag ${badgeCls}">${esc(status)}</span>
                <strong class="note-sm tabular">${esc(it.dueISO)}</strong>
              </div>
              <span class="note-sm tabular">${esc(t("th_planned"))}: <strong>${fmtINR(it.plannedINR)}</strong> · ${esc(t("th_paid"))}: <strong>${fmtINR(it.actualINR)}</strong></span>
            </div>
            <div class="mt-1"><strong>${esc(it.label)}</strong></div>
            ${it.note ? `<p class="note-sm mt-1 mb-0">${esc(it.note)}</p>` : ""}
          </div>
        `;
      })
      .join("");
  }

  const tbody = document.getElementById("plan-tbody");
  if (!sorted.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="note-sm">${esc(t("plan_empty"))}</td></tr>`;
    return;
  }

  tbody.innerHTML = sorted
    .map((it) => {
      let cls = "tag-info"; let status = t("status_upcoming");
      if (it.done) { cls = ""; status = t("status_done"); }
      else if (it.dueISO < today) { cls = "tag-err"; status = t("status_overdue"); }
      else if (it.dueISO === today) { cls = "tag-warn"; status = t("status_today"); }
      return `<tr><td class="no-print"><input type="checkbox" class="check-input" data-plan-done="${esc(it.id)}" ${it.done ? "checked" : ""} aria-label="${esc(t("mark_complete"))}"></td><td><strong>${esc(it.label)}</strong>${it.note ? `<div class="note-sm">${esc(it.note)}</div>` : ""}</td><td>${esc(planKindLabel(it.kind))}</td><td class="tabular">${esc(it.dueISO)}</td><td><span class="tag ${cls}">${esc(status)}</span></td><td class="tabular">${fmtINR(it.plannedINR)}</td><td class="tabular">${fmtINR(it.actualINR)}</td><td class="no-print"><div class="wrap-row"><button type="button" class="link-btn" data-plan-edit="${esc(it.id)}">${esc(t("edit"))}</button><button type="button" class="link-btn" data-plan-del="${esc(it.id)}">${esc(t("remove"))}</button></div></td></tr>`;
    })
    .join("");

  document.querySelectorAll("[data-plan-done]").forEach((cb) =>
    cb.addEventListener("change", () => {
      const it = state.planItems.find((x) => x.id === cb.dataset.planDone);
      if (it) { it.done = cb.checked; renderPlan(); }
    })
  );
  document.querySelectorAll("[data-plan-edit]").forEach((b) =>
    b.addEventListener("click", () => {
      const it = state.planItems.find((x) => x.id === b.dataset.planEdit);
      if (!it) return;
      state.editingPlanId = it.id;
      document.getElementById("plan-edit-id").value = it.id;
      document.getElementById("plan-label").value = it.label;
      document.getElementById("plan-due").value = it.dueISO;
      document.getElementById("plan-planned").value = it.plannedINR;
      document.getElementById("plan-kind").value = it.kind;
      document.getElementById("plan-actual").value = it.actualINR;
      document.getElementById("plan-note").value = it.note || "";
      document.getElementById("plan-form-heading").textContent = t("plan_form_edit");
      document.getElementById("plan-cancel-btn").classList.remove("hidden");
    })
  );
  document.querySelectorAll("[data-plan-del]").forEach((b) =>
    b.addEventListener("click", () => {
      state.planItems = state.planItems.filter((x) => x.id !== b.dataset.planDel);
      renderPlan();
    })
  );
}

async function downloadPlanPdf() {
  try {
    const resp = await fetch("/api/plan/report.pdf", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: state.planItems,
        target_budget_inr: Number(state.targetBudgetINR || 0),
        district: state.district,
      }),
    });
    if (!resp.ok) throw new Error(t("error_generic"));
    const blob = await resp.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "aarogyam-care-plan.pdf";
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (err) {
    alert(err.message || t("error_generic"));
  }
}

function exportGenericIcs() {
  const open = state.planItems.filter((x) => !x.done && x.dueISO);
  if (!open.length) { alert(t("ics_empty_alert")); return; }
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const summary = t("ics_summary").replace(/[\r\n]/g, " ");
  const desc = t("ics_desc").replace(/[\r\n]/g, " ");
  const events = open.map((it, i) => ["BEGIN:VEVENT", `UID:aarogyam-${i}-${Date.now()}@local`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${it.dueISO.replace(/-/g, "")}`, `SUMMARY:${summary}`, `DESCRIPTION:${desc}`, "END:VEVENT"].join("\r\n"));
  const blob = new Blob([["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Aarogyam//Reminder//EN", ...events, "END:VCALENDAR"].join("\r\n")], { type: "text/calendar;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "aarogyam-reminder.ics";
  a.click();
  URL.revokeObjectURL(a.href);
}

// --- Boot & Event Binding ---

function bindEvents() {
  document.getElementById("lang-select").innerHTML = LANGUAGES.map((l) => `<option value="${esc(l.code)}">${esc(l.name)}</option>`).join("");
  document.getElementById("lang-select").addEventListener("change", (e) => applyLocale(e.target.value));

  document.getElementById("fs-dec").addEventListener("click", () => applyFontSize("fs-sm"));
  document.getElementById("fs-reset").addEventListener("click", () => applyFontSize("fs-md"));
  document.getElementById("fs-inc").addEventListener("click", () => applyFontSize("fs-lg"));
  document.getElementById("hc-toggle").addEventListener("click", (e) => {
    const on = document.body.classList.toggle("hc");
    e.currentTarget.setAttribute("aria-pressed", on ? "true" : "false");
    e.currentTarget.classList.toggle("active", on);
  });

  document.getElementById("city-select").addEventListener("change", (e) => {
    state.district = e.target.value;
    voice?.begin(false);guideSeq++;recentCare=null;state.lastGuideQuery="";state.lastGuideRes=null;
    state.chatContext={intent:null,district:state.district,service:null,specialty:null,hospitals:[],budget_cap_inr:null};
    document.getElementById("asst-result").replaceChildren();
    state.estimatorLines = [];
    state.lastEstimate = null;
    document.getElementById("hosp-district").value = state.district;
    applyDistrictScope();
    renderHome();
    populateEstimatorSelect();
    renderEstimate();
    renderHospitals();
    renderContextBar();
  });
  document.getElementById("switch-bhopal-btn").addEventListener("click", () => {
    state.district = "Bhopal";
    document.getElementById("city-select").value = "Bhopal";
    document.getElementById("hosp-district").value = "Bhopal";
    state.estimatorLines = [];
    state.lastEstimate = null;
    applyDistrictScope();
    renderHome();
    populateEstimatorSelect();
    renderEstimate();
    renderHospitals();
  });

  document.getElementById("brand-home-btn").addEventListener("click", () => switchTab("home"));
  document.getElementById("header-plan-btn").addEventListener("click", () => switchTab("plan"));
  document.querySelectorAll("nav.nav-list button").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  document.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.go)));

  document.getElementById("urgent-btn").addEventListener("click", (e) => {
    e.preventDefault();
    document.getElementById("emergency-banner").classList.remove("hidden");
    window.scrollTo({ top: 0 });
  });
  document.getElementById("close-emergency").addEventListener("click", () => document.getElementById("emergency-banner").classList.add("hidden"));

  document.getElementById("hero-search-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const q = document.getElementById("hero-search-input").value.trim();
    if (!q) return;
    switchTab("assistant");
    submitGuide(q);
  });

  for (const id of ["sch-region", "sch-state", "sch-care", "sch-age", "sch-household", "sch-cover"]) {
    document.getElementById(id)?.addEventListener(id === "sch-age" ? "input" : "change", renderSchemes);
  }
  document.getElementById("sch-reset").addEventListener("click", () => {
    document.getElementById("sch-region").value = "all";
    document.getElementById("sch-state").value = "MP";
    document.getElementById("sch-care").value = "";
    document.getElementById("sch-age").value = "";
    document.getElementById("sch-household").value = "unknown";
    document.getElementById("sch-cover").value = "none";
    renderSchemes();
  });

  document.getElementById("opt-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    runOptimizer();
  });
  document.getElementById("opt-gps-btn")?.addEventListener("click", requestGps);

  document.getElementById("bill-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    runBillAnalysis(null);
  });
  document.getElementById("bill-clear-btn")?.addEventListener("click", () => {
    document.getElementById("bill-text").value = "";
    document.getElementById("bill-file").value = "";
    document.getElementById("bill-results").innerHTML = "";
    state.lastBillRes = null;
  });

  document.getElementById("est-filter").addEventListener("input", populateEstimatorSelect);
  document.getElementById("est-add-btn").addEventListener("click", () => {
    const pid = document.getElementById("est-select").value;
    if (!pid) return;
    const qty = Math.max(1, Math.min(365, parseInt(document.getElementById("est-qty").value || "1", 10)));
    state.estimatorLines.push({ procedure_id: pid, qty });
    runEstimate();
  });
  document.getElementById("est-add-room-btn").addEventListener("click", () => {
    const rid = document.getElementById("est-room-type").value;
    if (!rid) return;
    const days = Math.max(1, Math.min(60, parseInt(document.getElementById("est-room-days").value || "1", 10)));
    state.estimatorLines.push({ procedure_id: rid, qty: days });
    runEstimate();
  });
  document.getElementById("est-clear-btn").addEventListener("click", () => {
    state.estimatorLines = [];
    runEstimate();
  });
  document.getElementById("est-save-plan-btn").addEventListener("click", () => {
    if (!state.lastEstimate || !state.lastEstimate.items.length) return;
    state.consentGranted = true;
    const today = kolkataTodayISO();
    for (const it of state.lastEstimate.items) {
      state.planItems.push({
        id: `est-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: it.category === "diagnostic" ? "Test" : it.category === "consultation" ? "Visit" : "Procedure",
        label: `${procLabel(it)} (${it.qty} ${tUnit(it.unit, it.unit)})`.slice(0, 80),
        dueISO: today, plannedINR: it.line_max ?? 0, actualINR: 0, done: false,
      });
    }
    switchTab("plan");
  });

  document.getElementById("cmp-run-btn").addEventListener("click", runCompare);

  for (const id of ["hosp-search", "hosp-district", "hosp-city", "hosp-locality", "hosp-specialty", "hosp-category", "hosp-service", "hosp-budget", "hosp-sort"]) {
    document.getElementById(id).addEventListener(id === "hosp-search" || id === "hosp-budget" ? "input" : "change", renderHospitals);
  }
  document.getElementById("hosp-gps-btn").addEventListener("click", requestGps);
  document.getElementById("hosp-reset-btn").addEventListener("click", () => {
    for (const id of ["hosp-search", "hosp-district", "hosp-city", "hosp-locality", "hosp-specialty", "hosp-category", "hosp-service", "hosp-budget"]) {
      document.getElementById(id).value = "";
    }
    document.getElementById("hosp-sort").value = "name";
    renderHospitals();
  });
  document.getElementById("hosp-compare-jump").addEventListener("click", () => {
    if (state.selectedCompareIds.length >= 2) {
      document.getElementById("cmp-h1").value = state.selectedCompareIds[0];
      document.getElementById("cmp-h2").value = state.selectedCompareIds[1];
      document.getElementById("cmp-h3").value = state.selectedCompareIds[2] || "";
      state.lastCompare = null;
    }
    switchTab("compare");
  });

  document.getElementById("asst-form").addEventListener("submit", (e) => {
    e.preventDefault();
    submitGuide(document.getElementById("asst-input").value);
  });
  document.querySelectorAll("[data-asst-chip]").forEach((b) =>
    b.addEventListener("click", () => submitGuide(state.locale === "hi" ? b.dataset.asstQHi : b.dataset.asstQEn))
  );
  document.getElementById("asst-clear-ctx-btn").addEventListener("click", () => {
    voice?.begin(false);guideSeq++;recentCare=null;
    state.chatContext = { intent: null, district: state.district, service: null, specialty: null, hospitals: [], budget_cap_inr: null };
    state.lastGuideRes = null;
    state.lastGuideQuery = "";
    document.getElementById("asst-result").innerHTML = "";
    document.getElementById("asst-input").value = "";
    renderContextBar();
  });

  document.getElementById("plan-consent-btn").addEventListener("click", () => { state.consentGranted = true; renderPlan(); });
  document.getElementById("plan-pdf-btn")?.addEventListener("click", downloadPlanPdf);
  document.getElementById("plan-print-btn")?.addEventListener("click", () => window.print());
  document.getElementById("plan-target-budget")?.addEventListener("input", (e) => {
    state.targetBudgetINR = Math.max(0, Number(e.target.value || 0));
    renderPlan();
  });
  document.getElementById("plan-ics-btn").addEventListener("click", exportGenericIcs);
  document.getElementById("plan-reset-btn").addEventListener("click", () => {
    carePrefs=null;state.consentGranted = false; state.planItems = []; state.editingPlanId = ""; state.targetBudgetINR = 0;
    document.getElementById("plan-edit-id").value = "";
    document.getElementById("plan-target-budget").value = "";
    document.getElementById("plan-form").reset();
    document.getElementById("plan-form-heading").textContent = t("plan_form_add");
    document.getElementById("plan-cancel-btn").classList.add("hidden");
    renderPlan(); renderHome();
  });
  document.getElementById("plan-cancel-btn").addEventListener("click", () => {
    state.editingPlanId = "";
    document.getElementById("plan-edit-id").value = "";
    document.getElementById("plan-form").reset();
    document.getElementById("plan-form-heading").textContent = t("plan_form_add");
    document.getElementById("plan-cancel-btn").classList.add("hidden");
  });
  document.getElementById("plan-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const editId = document.getElementById("plan-edit-id").value;
    const entry = {
      id: editId || `p-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: document.getElementById("plan-kind").value,
      label: document.getElementById("plan-label").value.trim(),
      note: document.getElementById("plan-note").value.trim(),
      dueISO: document.getElementById("plan-due").value,
      plannedINR: Number(document.getElementById("plan-planned").value || 0),
      actualINR: Number(document.getElementById("plan-actual").value || 0),
      done: false,
    };
    if (editId) {
      const i = state.planItems.findIndex((x) => x.id === editId);
      if (i >= 0) { entry.done = state.planItems[i].done; state.planItems[i] = entry; }
      state.editingPlanId = "";
      document.getElementById("plan-edit-id").value = "";
      document.getElementById("plan-form-heading").textContent = t("plan_form_add");
      document.getElementById("plan-cancel-btn").classList.add("hidden");
    } else {
      state.planItems.push(entry);
    }
    document.getElementById("plan-form").reset();
    renderPlan();
  });
}

// Retry only initial read requests while the Render service wakes up.
async function startupRead(path) {
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 21000);
    try {
      return await apiFetch(path, { signal: controller.signal });
    } catch (error) {
      if (attempt >= 5) throw error;
    } finally {
      clearTimeout(timeout);
    }
    await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
  }
}

async function init() {
  const initialCode = getSavedLocale();
  await loadLocale(initialCode);
  state.locale = initialCode;
  bindEvents();
  await applyLocale(initialCode);

  await loadInitialData();
}

async function loadInitialData() {
  const status = document.createElement("div");
  status.className = "wrap";
  status.setAttribute("role", "status");
  status.style.cssText = "font-size:0.9rem;padding-block:8px;text-align:center";
  const updateStatus = () => {
    status.textContent = document.documentElement.lang === "hi"
      ? "सेवाएँ शुरू हो रही हैं। पहली बार लगभग एक मिनट लग सकता है।"
      : "Connecting to services. The first visit may take about a minute.";
  };
  const observer = new MutationObserver(updateStatus);
  const timer = setTimeout(() => {
    updateStatus();
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
    document.getElementById("main-content").prepend(status);
  }, 1500);
  try {
    const [catalog, schemesData, billSamplesData] = await Promise.all([
      startupRead("/api/catalog"),
      startupRead("/api/schemes"),
      startupRead("/api/bills/samples"),
    ]);
    state.catalog = catalog;
    state.schemesData = schemesData;
    state.billSamples = billSamplesData.samples || [];
    state.billOcrAvailable = Boolean(billSamplesData.ocr_engine_available);
    populateSelectors(false);
    renderBillSampleChips();
    updateBillOcrBadge();
    state.isBooted = true;
    await applyLocale(state.locale);
  } catch {
    document.getElementById("home-costs-list").innerHTML = `<div class="notice notice-err">${esc(t("load_error"))}</div>`;
    const retry = document.createElement("button");
    retry.className = "btn-outline btn-sm";
    retry.textContent = state.locale === "hi" ? "फिर कोशिश करें" : "Try again";
    retry.onclick = () => { retry.parentElement.replaceChildren(); loadInitialData(); };
    document.getElementById("home-costs-list").append(retry);
  } finally {
    clearTimeout(timer);
    observer.disconnect();
    status.remove();
  }
}

init();
