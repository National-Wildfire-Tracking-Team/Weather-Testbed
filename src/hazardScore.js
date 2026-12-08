// Hazard Intensity Score (HIS)
//
// A single 0–100 number for how intense hazards are across the US right now,
// plus a level word for what kind of moment it is. It covers three groups,
// each broken into the hazards the team tracks:
//
//   Wildfires        emerging fires, large fires, WUI incidents,
//                    prescribed fire escapes, fire weather
//   Severe weather   tornadoes, severe thunderstorms, flash flooding,
//                    hurricanes, winter storms, derechos, other weather
//   Disaster events  major flooding, earthquakes, hazmat incidents,
//                    search & rescue, public safety incidents
//
// Everything is computed in the browser from free, key-less feeds:
//
//   * NWS active alerts            api.weather.gov            (weather, civil)
//   * Local storm reports, 3 h     Iowa Environmental Mesonet (reports, derechos)
//   * Active wildland incidents    NIFC WFIGS (ArcGIS)        (wildfires)
//   * Earthquakes, past day M2.5+  USGS                       (earthquakes)
//   * Team-logged incidents        ./incidents.json           (SAR, anything
//                                                              the feeds miss)
//
// How to read it:
//   * The NUMBER is how much is going on. Every alert, fire, quake, report
//     and logged incident earns points; the total is squashed onto 0–100 with
//     a saturating curve.
//   * The LEVEL is set from *what* is happening, not from the number. A single
//     tornado warning or Fire Warning can be a low number and still read
//     "Dangerous".
//   * It is not a ratio: 40 is not "twice as bad" as 20.
//
// Scoring functions are pure (no DOM, no fetch) so they can be run in Node
// against saved data for testing and tuning.

export const NWS_ALERTS_URL =
  "https://api.weather.gov/alerts/active?status=actual";
export const LSR_URL =
  "https://mesonet.agron.iastate.edu/geojson/lsr.geojson?hours=3";
export const WFIGS_URL =
  "https://services3.arcgis.com/T4QMspbfLg3qTGWY/arcgis/rest/services/" +
  "WFIGS_Incident_Locations_Current/FeatureServer/0/query?" +
  new URLSearchParams({
    where:
      "FireOutDateTime IS NULL AND (PercentContained IS NULL OR PercentContained < 100)",
    outFields: [
      "IncidentName",
      "IncidentTypeCategory",
      "IncidentSize",
      "DiscoveryAcres",
      "PercentContained",
      "FireDiscoveryDateTime",
      "FireBehaviorGeneral",
      "IncidentComplexityLevel",
      "IsCpxChild",
      "POOState",
      "POOLandownerCategory",
      "FireCause",
      "FireCauseGeneral",
      "FireCauseSpecific",
      "IncidentShortDescription",
    ].join(","),
    f: "json",
    returnGeometry: "false",
    resultRecordCount: "2000",
  });
export const QUAKES_URL =
  "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson";
// Same-origin file the team can edit (see README). Relative so it works under
// the GitHub Pages subpath too.
export const INCIDENTS_URL = "incidents.json";

// Raw points → 0–100. score = 100 · (1 − e^(−raw / K)).
// With K = 400: raw 15 ≈ 4, raw 100 ≈ 22, raw 400 ≈ 63, raw 1000 ≈ 92.
export const SATURATION_K = 400;

// ---------------------------------------------------------------------------
// Levels and hazard taxonomy
// ---------------------------------------------------------------------------

export const LEVELS = [
  { id: "QUIET", name: "Quiet", color: "#22c55e", line: "Nothing significant going on." },
  { id: "ELEVATED", name: "Elevated", color: "#eab308", line: "Watches, fire danger or new incidents are building." },
  { id: "ACTIVE", name: "Active", color: "#f97316", line: "Significant warnings or incidents are underway." },
  { id: "DANGEROUS", name: "Dangerous", color: "#ef4444", line: "Life-threatening hazards are in play." },
  { id: "EXTREME", name: "Extreme", color: "#b91c1c", line: "A major outbreak or several life-threatening events at once." },
  { id: "HISTORIC", name: "Historic", color: "#a855f7", line: "Historic-scale disaster in progress." },
];

const levelIndex = (id) => LEVELS.findIndex((l) => l.id === id);

// `source` notes how a hazard is detected, shown in the UI so nobody reads a
// zero as "confirmed none" for a hazard we can only infer.
export const GROUPS = [
  {
    id: "wildfire",
    name: "Wildfires",
    hazards: [
      { id: "fire_emerging", name: "Emerging wildfires", source: "NIFC" },
      { id: "fire_large", name: "Large wildfires", source: "NIFC" },
      { id: "fire_wui", name: "WUI incidents", source: "NWS + inferred" },
      { id: "fire_rx_escape", name: "Prescribed fire escapes", source: "inferred" },
      { id: "fire_weather", name: "Fire weather", source: "NWS" },
    ],
  },
  {
    id: "severe",
    name: "Severe weather",
    hazards: [
      { id: "tornado", name: "Tornadoes", source: "NWS + reports" },
      { id: "tstorm", name: "Severe thunderstorms", source: "NWS + reports" },
      { id: "flash_flood", name: "Flash flooding", source: "NWS + reports" },
      { id: "hurricane", name: "Hurricanes", source: "NWS" },
      { id: "winter", name: "Winter storms", source: "NWS" },
      { id: "derecho", name: "Derechos", source: "inferred" },
      { id: "other_wx", name: "Other weather", source: "NWS" },
    ],
  },
  {
    id: "disaster",
    name: "Disaster events",
    hazards: [
      { id: "major_flood", name: "Major flooding", source: "NWS" },
      { id: "earthquake", name: "Earthquakes & tsunamis", source: "USGS + NWS" },
      { id: "hazmat", name: "Hazmat incidents", source: "NWS + logged" },
      { id: "sar", name: "Search & rescue", source: "logged only" },
      { id: "public_safety", name: "Public safety incidents", source: "NWS + logged" },
    ],
  },
];

export const HAZARDS = GROUPS.flatMap((g) =>
  g.hazards.map((h) => ({ ...h, group: g.id }))
);
const HAZARD_IDS = new Set(HAZARDS.map((h) => h.id));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const first = (v) => (Array.isArray(v) ? v[0] : v);
const upper = (v) => (v == null ? "" : String(first(v)).toUpperCase());
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const ms = (v) => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};
const fmtAcres = (a) => `${Math.round(a).toLocaleString("en-US")} ac`;

// "Flood Watch" → "Flood Watches", "Wind Advisory" → "Wind Advisories".
function pluralWord(phrase) {
  return phrase.replace(/(\w+)$/, (w) => {
    if (/(ch|sh|s|x)$/i.test(w)) return `${w}es`;
    if (/[^aeiou]y$/i.test(w)) return `${w.slice(0, -1)}ies`;
    return `${w}s`;
  });
}
const plural = (n, word) => `${n} ${n === 1 ? word : pluralWord(word)}`;

function whereStates(states) {
  const s = [...new Set(states)].filter(Boolean);
  if (!s.length) return "";
  return s.length <= 3 ? ` in ${s.join(", ")}` : ` across ${s.length} states`;
}

// ---------------------------------------------------------------------------
// NWS alerts
// ---------------------------------------------------------------------------

// base: points before coverage/time. hazard: taxonomy id. shortFuse: fades
// as it ages. level: minimum level the alert alone triggers.
const EVENT_TABLE = {
  // Tornadoes
  "Tornado Warning": { base: 10, hazard: "tornado", shortFuse: true, level: "DANGEROUS" },
  "Tornado Watch": { base: 6, hazard: "tornado", level: "ELEVATED" },

  // Severe thunderstorms
  "Extreme Wind Warning": { base: 25, hazard: "tstorm", shortFuse: true, level: "DANGEROUS" },
  "Severe Thunderstorm Warning": { base: 3, hazard: "tstorm", shortFuse: true, level: "ACTIVE" },
  "Severe Thunderstorm Watch": { base: 3, hazard: "tstorm", level: "ELEVATED" },
  "Special Weather Statement": { base: 0.3, hazard: "tstorm" },

  // Flash flooding
  "Flash Flood Warning": { base: 4, hazard: "flash_flood", shortFuse: true, level: "ACTIVE" },
  "Flash Flood Watch": { base: 1.5, hazard: "flash_flood", level: "ELEVATED" },

  // River/coastal flooding: ordinary floods are "other weather"; ones whose
  // text says MAJOR flooding are promoted to the major_flood hazard below.
  "Flood Warning": { base: 1, hazard: "other_wx" },
  "Flood Watch": { base: 0.8, hazard: "other_wx" },
  "Flood Advisory": { base: 0.2, hazard: "other_wx" },
  "Coastal Flood Warning": { base: 1.5, hazard: "other_wx" },
  "Coastal Flood Watch": { base: 0.6, hazard: "other_wx" },
  "Coastal Flood Advisory": { base: 0.2, hazard: "other_wx" },
  "Lakeshore Flood Warning": { base: 1, hazard: "other_wx" },

  // Hurricanes / tropical
  "Hurricane Warning": { base: 20, hazard: "hurricane", level: "DANGEROUS" },
  "Hurricane Watch": { base: 8, hazard: "hurricane", level: "ELEVATED" },
  "Storm Surge Warning": { base: 15, hazard: "hurricane", level: "DANGEROUS" },
  "Storm Surge Watch": { base: 5, hazard: "hurricane", level: "ELEVATED" },
  "Tropical Storm Warning": { base: 6, hazard: "hurricane", level: "ACTIVE" },
  "Tropical Storm Watch": { base: 3, hazard: "hurricane", level: "ELEVATED" },
  "Typhoon Warning": { base: 20, hazard: "hurricane", level: "DANGEROUS" },
  "Typhoon Watch": { base: 8, hazard: "hurricane", level: "ELEVATED" },
  "Extreme Wind Watch": { base: 8, hazard: "hurricane", level: "ELEVATED" },

  // Winter storms
  "Blizzard Warning": { base: 6, hazard: "winter", level: "ACTIVE" },
  "Ice Storm Warning": { base: 6, hazard: "winter", level: "ACTIVE" },
  "Winter Storm Warning": { base: 3, hazard: "winter", level: "ELEVATED" },
  "Lake Effect Snow Warning": { base: 3, hazard: "winter", level: "ELEVATED" },
  "Snow Squall Warning": { base: 3, hazard: "winter", shortFuse: true, level: "ELEVATED" },
  "Winter Storm Watch": { base: 1, hazard: "winter", level: "ELEVATED" },
  "Blizzard Watch": { base: 2, hazard: "winter", level: "ELEVATED" },
  "Winter Weather Advisory": { base: 0.4, hazard: "winter" },
  "Extreme Cold Warning": { base: 3, hazard: "winter", level: "ELEVATED" },
  "Extreme Cold Watch": { base: 1, hazard: "winter" },
  "Wind Chill Warning": { base: 2, hazard: "winter" },
  "Cold Weather Advisory": { base: 0.3, hazard: "winter" },
  "Wind Chill Advisory": { base: 0.3, hazard: "winter" },
  "Avalanche Warning": { base: 3, hazard: "winter" },

  // Wildfire — NWS Fire Warnings are issued when a fire threatens a populated
  // area, so they are the most direct WUI signal we have.
  "Fire Warning": { base: 10, hazard: "fire_wui", level: "DANGEROUS" },
  "Red Flag Warning": { base: 3, hazard: "fire_weather", level: "ELEVATED" },
  "Fire Weather Watch": { base: 1.2, hazard: "fire_weather", level: "ELEVATED" },
  "Extreme Fire Danger": { base: 3, hazard: "fire_weather", level: "ELEVATED" },

  // Earthquakes & tsunamis
  "Tsunami Warning": { base: 25, hazard: "earthquake", level: "DANGEROUS" },
  "Tsunami Watch": { base: 5, hazard: "earthquake", level: "ELEVATED" },
  "Tsunami Advisory": { base: 1, hazard: "earthquake" },
  "Earthquake Warning": { base: 15, hazard: "earthquake", level: "DANGEROUS" },

  // Hazmat
  "Hazardous Materials Warning": { base: 12, hazard: "hazmat", level: "DANGEROUS" },
  "Radiological Hazard Warning": { base: 15, hazard: "hazmat", level: "DANGEROUS" },
  "Nuclear Power Plant Warning": { base: 20, hazard: "hazmat", level: "DANGEROUS" },

  // Public safety (civil emergency products)
  "Civil Danger Warning": { base: 12, hazard: "public_safety", level: "DANGEROUS" },
  "Civil Emergency Message": { base: 8, hazard: "public_safety", level: "ACTIVE" },
  "Evacuation Immediate": { base: 12, hazard: "public_safety", level: "DANGEROUS" },
  "Shelter In Place Warning": { base: 10, hazard: "public_safety", level: "DANGEROUS" },
  "Law Enforcement Warning": { base: 6, hazard: "public_safety", level: "ACTIVE" },
  "Local Area Emergency": { base: 6, hazard: "public_safety", level: "ACTIVE" },
  "911 Telephone Outage Emergency": { base: 4, hazard: "public_safety", level: "ACTIVE" },
  "Child Abduction Emergency": { base: 1, hazard: "public_safety" },
  "Blue Alert": { base: 1, hazard: "public_safety" },

  // Other weather
  "High Wind Warning": { base: 1.5, hazard: "other_wx" },
  "High Wind Watch": { base: 0.6, hazard: "other_wx" },
  "Wind Advisory": { base: 0.3, hazard: "other_wx" },
  "Dust Storm Warning": { base: 4, hazard: "other_wx", shortFuse: true, level: "ACTIVE" },
  "Extreme Heat Warning": { base: 3, hazard: "other_wx", level: "ELEVATED" },
  "Excessive Heat Warning": { base: 3, hazard: "other_wx", level: "ELEVATED" },
  "Extreme Heat Watch": { base: 1, hazard: "other_wx" },
  "Excessive Heat Watch": { base: 1, hazard: "other_wx" },
  "Heat Advisory": { base: 0.5, hazard: "other_wx" },
  "High Surf Warning": { base: 0.8, hazard: "other_wx" },
  "Dense Fog Advisory": { base: 0.1, hazard: "other_wx" },
  "Air Quality Alert": { base: 0.2, hazard: "other_wx" },
  "Rip Current Statement": { base: 0.1, hazard: "other_wx" },
};

// Anything not in the table falls back to a small weight by NWS severity.
const SEVERITY_FALLBACK = { Extreme: 3, Severe: 1, Moderate: 0.3, Minor: 0.1 };

// UGC codes start with a two-letter state/territory for land zones and
// counties. Marine zones use other prefixes (AM, AN, GM, PZ, LM, …).
const LAND_PREFIXES = new Set(
  (
    "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN " +
    "MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA " +
    "WV WI WY PR VI GU AS MP"
  ).split(" ")
);
const MARINE_EVENT = /\b(small craft|gale|storm warning$|hazardous seas|freezing spray|marine|brisk wind|special marine|low water)\b/i;

const alertText = (p) => `${p.headline || ""} ${p.description || ""}`;
const isPds = (p) => /PARTICULARLY DANGEROUS SITUATION/i.test(alertText(p));
// NWS states the flood category as "Major flooding is occurring/forecast".
// Don't match the impacts table ("At 5.3 feet, Major flooding occurs…"),
// which appears even on minor-flood warnings.
const MAJOR_FLOOD = /\bmajor\s+flooding\s+is\s+(occurring|forecast|expected)/i;
const HAZMAT_TEXT = /\b(hazardous material|chemical|toxic|gas leak|ammonia|chlorine|radiolog|derail)/i;

/** Score one NWS alert → item, or null if it doesn't count. */
export function scoreAlert(feature, now = Date.now()) {
  const p = (feature && feature.properties) || {};
  const event = p.event || "";
  if (!event || p.messageType === "Cancel") return null;
  if (MARINE_EVENT.test(event)) return null;

  const ugc = (p.geocode && p.geocode.UGC) || [];
  const zones = ugc.filter((c) => LAND_PREFIXES.has(String(c).slice(0, 2)));
  if (zones.length === 0) return null;

  const end = ms(p.ends) ?? ms(p.expires);
  if (end !== null && end <= now) return null;

  const def = EVENT_TABLE[event];
  let base = def ? def.base : SEVERITY_FALLBACK[p.severity] ?? 0.05;
  let level = def && def.level ? def.level : null;
  let hazard = def ? def.hazard : "other_wx";
  const tags = [];
  const params = p.parameters || {};
  const text = alertText(p);

  const torThreat = upper(params.tornadoDamageThreat);
  const torDetect = upper(params.tornadoDetection);
  const tstmThreat = upper(params.thunderstormDamageThreat);
  const ffThreat = upper(params.flashFloodDamageThreat);

  if (event === "Tornado Warning") {
    if (torDetect === "OBSERVED") {
      base *= 1.5;
      tags.push("confirmed");
    }
    if (torThreat === "CATASTROPHIC") {
      base *= 4;
      tags.push("emergency");
      level = "EXTREME";
    } else if (torThreat === "CONSIDERABLE") {
      base *= 2;
      tags.push("PDS");
    }
  } else if (event === "Severe Thunderstorm Warning") {
    if (tstmThreat === "DESTRUCTIVE") {
      base *= 3;
      tags.push("destructive");
      level = "DANGEROUS";
    } else if (tstmThreat === "CONSIDERABLE") {
      base *= 1.7;
    }
    if (torDetect === "POSSIBLE") base *= 1.2;
  } else if (event === "Flash Flood Warning") {
    if (ffThreat === "CATASTROPHIC") {
      // A flash flood emergency is a disaster-level flood, not just weather.
      base *= 6;
      tags.push("emergency");
      hazard = "major_flood";
      level = "DANGEROUS";
    } else if (ffThreat === "CONSIDERABLE") {
      base *= 2;
    }
  } else if (/^(Flood|Coastal Flood|Lakeshore Flood) Warning$/.test(event) && MAJOR_FLOOD.test(text)) {
    base *= 5;
    tags.push("major");
    hazard = "major_flood";
    level = "ACTIVE";
  } else if ((event === "Tornado Watch" || event === "Severe Thunderstorm Watch" || event === "Red Flag Warning") && isPds(p)) {
    base *= 2;
    tags.push("PDS");
    if (event === "Red Flag Warning") level = "DANGEROUS";
  } else if (event === "Evacuation Immediate" || event === "Shelter In Place Warning") {
    if (/\b(wild)?fire\b/i.test(text)) hazard = "fire_wui";
    else if (HAZMAT_TEXT.test(text)) hazard = "hazmat";
  }

  // Derecho wording in any severe product marks it for the derecho hazard.
  if ((hazard === "tstorm" || event.includes("Thunderstorm")) && /\bderecho\b/i.test(text)) {
    hazard = "derecho";
    base *= 1.5;
    level = levelIndex(level) > levelIndex("DANGEROUS") ? level : "DANGEROUS";
    tags.push("derecho");
  }

  const coverage = Math.min(4, 1 + 0.5 * Math.log2(zones.length));

  let time = 1;
  const start = ms(p.onset) ?? ms(p.effective) ?? ms(p.sent);
  if (def && def.shortFuse && start !== null && end !== null && end > start) {
    time = 0.55 + 0.45 * clamp01((end - now) / (end - start));
  } else if (start !== null && start > now) {
    const hoursOut = (start - now) / 3.6e6;
    time = 0.35 + 0.65 * Math.exp(-hoursOut / 12);
  }

  return {
    source: "nws",
    hazard,
    key: `nws:${hazard}:${event}`,
    label: event,
    tags,
    level,
    states: [...new Set(zones.map((z) => z.slice(0, 2)))],
    points: base * coverage * time,
  };
}

// ---------------------------------------------------------------------------
// Wildland fire incidents (NIFC WFIGS)
// ---------------------------------------------------------------------------

const BEHAVIOR_MULT = { Extreme: 3, Active: 1.8, Moderate: 1.2, Minimal: 0.8 };
const COMPLEXITY_MULT = (c) =>
  /Type 1/.test(c || "") ? 3 : /Type 2/.test(c || "") ? 2 : /Type 3/.test(c || "") ? 1.4 : 1;
const WUI_LANDOWNER = /^(Private|County|City|Municipal|State)$/i;
const RX_ESCAPE = /\b(RX|prescribed|escaped?)\b/i;
const LARGE_ACRES = 300; // NWCG "large fire" threshold for grass; 100 for timber.

/** Score one WFIGS incident (ArcGIS JSON feature or GeoJSON feature). */
export function scoreFire(feature, now = Date.now()) {
  const p = (feature && (feature.attributes || feature.properties)) || {};
  if (p.IsCpxChild === 1) return null; // the complex parent carries the size
  const contained = Number.isFinite(p.PercentContained) ? p.PercentContained : null;
  if (contained !== null && contained >= 100) return null;

  const type = p.IncidentTypeCategory;
  const cause = `${p.FireCause || ""} ${p.FireCauseGeneral || ""} ${p.FireCauseSpecific || ""}`;
  const nameAndNotes = `${p.IncidentName || ""} ${p.IncidentShortDescription || ""}`;
  const behavior = p.FireBehaviorGeneral || null;
  const acres = Number(p.IncidentSize) || Number(p.DiscoveryAcres) || 0;
  const discovered = ms(p.FireDiscoveryDateTime);
  const ageH = discovered === null ? Infinity : (now - discovered) / 3.6e6;

  // Prescribed burns are routine; only count one that shows signs of escape:
  // a wildfire record that names RX/prescribed/escape, or an RX burn that has
  // gone active/extreme or been given an incident-complexity type of 3 or up.
  let rxEscape = false;
  if (type === "RX") {
    rxEscape =
      (behavior === "Extreme" || behavior === "Active") &&
      /Type [123]/.test(p.IncidentComplexityLevel || "");
    if (!rxEscape) return null;
  } else if (type === "WF") {
    rxEscape = RX_ESCAPE.test(cause) || /\b(RX|escaped)\b/i.test(nameAndNotes);
  } else {
    return null;
  }

  // Stale records: tiny, old, with nothing reported — skip.
  if (ageH > 72 && acres < 10 && !behavior && contained === null) return null;

  const active = contained === null ? 1 : 1 - contained / 100;
  const bMult = BEHAVIOR_MULT[behavior] ?? 1;
  const cMult = COMPLEXITY_MULT(p.IncidentComplexityLevel);
  const state = String(p.POOState || "").replace(/^US-/, "");
  const name = (p.IncidentName || "Unnamed").trim();
  const tags = [];
  if (behavior === "Extreme" || behavior === "Active") tags.push(behavior.toLowerCase());

  let hazard;
  let points;
  let level = null;

  if (ageH <= 24) {
    hazard = "fire_emerging";
    points = (0.5 + 1.5 * Math.log10(1 + acres / 10)) * bMult * cMult;
    if (acres >= 1000) level = "ACTIVE";
    else if (acres >= 100 || behavior === "Active") level = "ELEVATED";
    if (acres >= 10000 || behavior === "Extreme") level = "DANGEROUS";
  } else if (acres >= LARGE_ACRES) {
    hazard = "fire_large";
    points = 2 * Math.log10(acres / 100) * Math.max(0.15, active) * bMult * cMult;
    if (active > 0.5 && (acres >= 10000 || cMult >= 3)) level = "ACTIVE";
    if (active > 0.5 && acres >= 100000) level = "DANGEROUS";
  } else if (behavior === "Active" || behavior === "Extreme") {
    // Older fire below the large-fire size but still spreading.
    hazard = "fire_emerging";
    points = 0.5 * bMult * active;
  } else {
    // Small, older fires that aren't spreading: background, not counted.
    return null;
  }

  // WUI heuristic: an uncontained fire starting on private/local land that is
  // spreading or already sizeable is likely threatening structures.
  const wui =
    WUI_LANDOWNER.test(p.POOLandownerCategory || "") &&
    active >= 0.5 &&
    (behavior === "Active" || behavior === "Extreme" || acres >= 100);
  if (wui) {
    hazard = "fire_wui";
    points *= 1.5;
    level = levelIndex(level) > levelIndex("ACTIVE") ? level : "ACTIVE";
    tags.push("WUI");
  }
  if (rxEscape) {
    hazard = "fire_rx_escape";
    points = Math.max(points, 3) * 2;
    level = levelIndex(level) > levelIndex("ACTIVE") ? level : "ACTIVE";
  }

  return {
    source: "fire",
    hazard,
    key: `fire:${hazard}`,
    label: name,
    detail: `${fmtAcres(acres)}${contained !== null ? `, ${contained}% contained` : ""}`,
    tags,
    level,
    states: state ? [state] : [],
    points,
  };
}

// ---------------------------------------------------------------------------
// Earthquakes (USGS)
// ---------------------------------------------------------------------------

const US_PLACE = new RegExp(
  "(,|\\b)\\s*(" +
    [
      "Alabama", "Alaska", "Arizona", "Arkansas", "California", "CA", "Colorado",
      "Connecticut", "Delaware", "Florida", "Georgia", "Hawaii", "Idaho",
      "Illinois", "Indiana", "Iowa", "Kansas", "Kentucky", "Louisiana", "Maine",
      "Maryland", "Massachusetts", "Michigan", "Minnesota", "Mississippi",
      "Missouri", "Montana", "Nebraska", "Nevada", "NV", "New Hampshire",
      "New Jersey", "New Mexico", "New York", "North Carolina", "North Dakota",
      "Ohio", "Oklahoma", "Oregon", "Pennsylvania", "Rhode Island",
      "South Carolina", "South Dakota", "Tennessee", "Texas", "Utah", "Vermont",
      "Virginia", "Washington", "West Virginia", "Wisconsin", "Wyoming",
      "Puerto Rico", "U.S. Virgin Islands", "Guam", "Northern Mariana Islands",
      "American Samoa",
    ].join("|") +
    ")$"
);
const PAGER = {
  green: { pts: 0, level: null },
  yellow: { pts: 20, level: "ACTIVE" },
  orange: { pts: 60, level: "DANGEROUS" },
  red: { pts: 150, level: "EXTREME" },
};

export function scoreQuake(feature, now = Date.now()) {
  const p = (feature && feature.properties) || {};
  const mag = Number(p.mag);
  if (p.type && p.type !== "earthquake") return null;
  if (!US_PLACE.test(String(p.place || "").trim())) return null;
  if (!(mag >= 3.5)) return null;

  const ageH = (now - (ms(p.time) ?? now)) / 3.6e6;
  if (ageH > 24) return null;
  const time = 0.4 + 0.6 * Math.exp(-ageH / 8);

  // ×4 per magnitude unit: M3.5 → 0.5, M4.5 → 2, M5.5 → 8, M6.5 → 32, M7.5 → 128
  let points = 0.5 * 4 ** (mag - 3.5);
  let level = mag >= 6 ? "DANGEROUS" : mag >= 5 ? "ACTIVE" : mag >= 4.5 ? "ELEVATED" : null;
  const tags = [];
  const pager = PAGER[p.alert];
  if (pager && pager.pts) {
    points += pager.pts;
    tags.push(`PAGER ${p.alert}`);
    if (levelIndex(pager.level) > levelIndex(level)) level = pager.level;
  }
  if (p.tsunami === 1) tags.push("tsunami flag");

  const m = String(p.place || "").match(US_PLACE);
  return {
    source: "quake",
    hazard: "earthquake",
    key: `quake:${p.code || p.place}`,
    label: `M${mag.toFixed(1)} earthquake`,
    detail: p.place,
    tags,
    level,
    states: m ? [m[2]] : [],
    points: points * time,
  };
}

// ---------------------------------------------------------------------------
// Local storm reports (IEM)
// ---------------------------------------------------------------------------

export function scoreReport(feature) {
  const p = (feature && feature.properties) || {};
  const type = String(p.typetext || "").toUpperCase();
  const mag = Number(p.magnitude);
  const state = p.state || null;
  const r = (hazard, kind, points) => ({ hazard, kind, points, state });
  if (type === "TORNADO") return r("tornado", "tornado", 8);
  if (type === "FUNNEL CLOUD") return r("tornado", "funnel", 1);
  if (type === "HAIL") return r("tstorm", "hail", mag >= 2 ? 2 : 0.6);
  if (type.startsWith("TSTM WND")) return r("tstorm", mag >= 75 ? "wind75" : "wind", mag >= 75 ? 2 : 0.6);
  if (type === "FLASH FLOOD") return r("flash_flood", "flood", 1.5);
  if (type === "WILDFIRE") return r("fire_emerging", "fire", 1);
  return r("other_wx", "other", 0.15);
}

// ---------------------------------------------------------------------------
// Team-logged incidents (incidents.json)
// ---------------------------------------------------------------------------
//
// { "incidents": [ { "hazard": "sar", "title": "…", "state": "CO",
//                    "severity": 1-5, "expires": "ISO time" } ] }

const LOGGED_POINTS = [0, 2, 5, 12, 25, 50];
const LOGGED_LEVEL = [null, null, "ELEVATED", "ACTIVE", "DANGEROUS", "EXTREME"];

export function scoreLogged(inc, now = Date.now()) {
  if (!inc || typeof inc !== "object") return null;
  const hazard = HAZARD_IDS.has(inc.hazard) ? inc.hazard : null;
  if (!hazard) return null;
  const sev = Math.max(1, Math.min(5, Math.round(Number(inc.severity) || 1)));
  const expires = ms(inc.expires);
  if (expires !== null && expires <= now) return null;
  return {
    source: "logged",
    hazard,
    key: `logged:${inc.title || hazard}:${inc.state || ""}`,
    label: String(inc.title || "Logged incident").slice(0, 80),
    detail: "team-logged",
    tags: [],
    level: LOGGED_LEVEL[sev],
    states: inc.state ? [String(inc.state).slice(0, 2).toUpperCase()] : [],
    points: LOGGED_POINTS[sev],
  };
}

// ---------------------------------------------------------------------------
// Combine
// ---------------------------------------------------------------------------

/**
 * @param {object} data
 * @param {object[]} data.alerts     NWS alert features
 * @param {object[]|null} data.reports    IEM LSR features (null = unavailable)
 * @param {object[]|null} data.fires      WFIGS features (null = unavailable)
 * @param {object[]|null} data.quakes     USGS features (null = unavailable)
 * @param {object[]|null} data.logged     incidents.json entries (null = unavailable)
 * @param {number} now
 */
export function computeHazardScore(data, now = Date.now()) {
  const { alerts = [], reports = null, fires = null, quakes = null, logged = null } = data || {};

  const items = [
    ...(alerts || []).map((f) => scoreAlert(f, now)),
    ...(fires || []).map((f) => scoreFire(f, now)),
    ...(quakes || []).map((f) => scoreQuake(f, now)),
    ...(logged || []).map((i) => scoreLogged(i, now)),
  ].filter(Boolean);

  const reportScores = (reports || []).map(scoreReport);

  // ---- Derecho signal from a burst of wind reports -----------------------
  const windReports = reportScores.filter((r) => r.kind === "wind" || r.kind === "wind75");
  const wind75 = reportScores.filter((r) => r.kind === "wind75").length;
  let derechoSignal = false;
  if (windReports.length >= 30 && wind75 >= 5) {
    derechoSignal = true;
    // Move the wind reports' points into the derecho hazard and add a bonus.
    windReports.forEach((r) => (r.hazard = "derecho"));
    items.push({
      source: "reports",
      hazard: "derecho",
      key: "derecho:signal",
      label: "Possible derecho",
      detail: `${windReports.length} damaging-wind reports in 3 h, ${wind75} at 75+ mph`,
      tags: [],
      level: "DANGEROUS",
      states: [...new Set(windReports.map((r) => r.state))],
      points: 40,
    });
  }

  // ---- Per-hazard totals --------------------------------------------------
  const hazards = Object.fromEntries(
    HAZARDS.map((h) => [h.id, { points: 0, count: 0, reports: 0 }])
  );
  for (const it of items) {
    hazards[it.hazard].points += it.points;
    if (it.key !== "derecho:signal") hazards[it.hazard].count += 1;
  }
  if (derechoSignal) hazards.derecho.count += 1;
  for (const r of reportScores) {
    hazards[r.hazard].points += r.points;
    hazards[r.hazard].reports += 1;
  }

  const groups = Object.fromEntries(
    GROUPS.map((g) => [g.id, g.hazards.reduce((s, h) => s + hazards[h.id].points, 0)])
  );
  const raw = Object.values(groups).reduce((s, v) => s + v, 0);
  const score = 100 * (1 - Math.exp(-raw / SATURATION_K));

  // ---- Level --------------------------------------------------------------
  let level = 0;
  const bump = (id) => {
    level = Math.max(level, levelIndex(id));
  };
  for (const it of items) if (it.level) bump(it.level);

  const count = (pred) => items.filter(pred).length;
  const torWarn = count((a) => a.label === "Tornado Warning");
  const torPds = count((a) => a.label === "Tornado Warning" && (a.tags.includes("PDS") || a.tags.includes("emergency")));
  const torEmerg = count((a) => a.label === "Tornado Warning" && a.tags.includes("emergency"));
  const ffEmerg = count((a) => a.label === "Flash Flood Warning" && a.tags.includes("emergency"));
  const extremeWind = count((a) => a.label === "Extreme Wind Warning");
  const tornadoReports = reportScores.filter((r) => r.kind === "tornado").length;
  const significant = count((a) => a.points >= 3);
  const dangerousNow = count((a) => levelIndex(a.level) >= levelIndex("DANGEROUS"));
  const dangerousGroups = new Set(
    items
      .filter((a) => levelIndex(a.level) >= levelIndex("DANGEROUS"))
      .map((a) => HAZARDS.find((h) => h.id === a.hazard).group)
  ).size;

  if (significant >= 15) bump("ACTIVE");
  if (torWarn >= 10 || torPds >= 3 || tornadoReports >= 10) bump("EXTREME");
  // Several life-threatening events across different hazard groups at once
  // (e.g. a WUI fire, a hurricane and a hazmat evacuation) is also Extreme.
  if (dangerousNow >= 3 && dangerousGroups >= 2) bump("EXTREME");
  if ((torEmerg >= 1 || ffEmerg >= 2 || extremeWind >= 1) && score >= 60) bump("HISTORIC");
  if (items.some((a) => a.tags.includes("PAGER red"))) bump("HISTORIC");
  if (score >= 97 && level >= levelIndex("EXTREME")) bump("HISTORIC");

  // ---- Reasons ------------------------------------------------------------
  // NWS alerts group by event type; fires group by hazard (naming the
  // biggest); quakes and logged incidents stand alone.
  const byKey = new Map();
  for (const it of items) {
    const g = byKey.get(it.key) || { items: [], points: 0 };
    g.items.push(it);
    g.points += it.points;
    byKey.set(it.key, g);
  }
  const describe = (g) => {
    const top = g.items.reduce((a, b) => (b.points > a.points ? b : a));
    const states = g.items.flatMap((i) => i.states);
    const tagCounts = {};
    g.items.forEach((i) => i.tags.forEach((t) => (tagCounts[t] = (tagCounts[t] || 0) + 1)));
    const tagText = Object.entries(tagCounts).map(([t, n]) => `${n} ${t}`).join(", ");
    if (top.source === "nws") {
      return `${plural(g.items.length, top.label)}${whereStates(states)}${tagText ? ` (${tagText})` : ""}`;
    }
    if (top.source === "fire") {
      const hz = HAZARDS.find((h) => h.id === top.hazard).name.toLowerCase();
      const n = g.items.length;
      const lead = `${top.label} (${top.states[0] || "?"}, ${top.detail})`;
      return n === 1
        ? `${HAZARDS.find((h) => h.id === top.hazard).name.replace(/s$/, "")}: ${lead}`
        : `${n} ${hz}${whereStates(states)} — most significant: ${lead}`;
    }
    return `${top.label}${top.detail ? ` — ${top.detail}` : ""}${tagText ? ` (${tagText})` : ""}`;
  };
  const reasons = [...byKey.values()]
    .sort((a, b) => b.points - a.points)
    .slice(0, 4)
    .map(describe);
  if (tornadoReports > 0 && reasons.length < 4) {
    reasons.push(`${plural(tornadoReports, "tornado report")} in the last 3 hours`);
  }

  return {
    score,
    raw,
    level: LEVELS[level],
    reasons,
    hazards,
    groups,
    counts: {
      alerts: items.filter((i) => i.source === "nws").length,
      fires: items.filter((i) => i.source === "fire").length,
      quakes: items.filter((i) => i.source === "quake").length,
      logged: items.filter((i) => i.source === "logged").length,
      reports: reportScores.length,
    },
    sources: {
      alerts: true,
      reports: reports !== null,
      fires: fires !== null,
      quakes: quakes !== null,
      logged: logged !== null,
    },
    updatedMs: now,
  };
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

async function fetchJson(url, accept) {
  const res = await fetch(url, {
    headers: accept ? { Accept: accept } : {},
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`${url.startsWith("http") ? new URL(url).host : url} responded ${res.status}`);
  return res.json();
}

const settled = (r, pick) => (r.status === "fulfilled" ? pick(r.value) : null);

/**
 * Fetch every feed and compute the score. NWS alerts are required; the other
 * feeds are optional and the card shows which ones were unavailable.
 */
export async function fetchHazardScore(now = Date.now()) {
  const [alerts, reports, fires, quakes, logged] = await Promise.allSettled([
    fetchJson(NWS_ALERTS_URL, "application/geo+json"),
    fetchJson(LSR_URL),
    fetchJson(WFIGS_URL),
    fetchJson(QUAKES_URL),
    fetchJson(INCIDENTS_URL),
  ]);
  if (alerts.status !== "fulfilled") throw alerts.reason;
  return computeHazardScore(
    {
      alerts: alerts.value.features || [],
      reports: settled(reports, (v) => v.features || []),
      fires: settled(fires, (v) => (v.error ? null : v.features || [])),
      quakes: settled(quakes, (v) => v.features || []),
      logged: settled(logged, (v) => (Array.isArray(v.incidents) ? v.incidents : [])),
    },
    now
  );
}
