// Hazard Intensity Score (HIS)
//
// A single 0–100 number for how intense hazardous weather is across the US
// right now, plus a level word for what kind of moment it is. The idea is
// borrowed from national "weather intensity" scores used by live storm
// coverage, but the weights and levels here are our own and everything is
// computed in the browser from free, key-less public feeds:
//
//   * NWS active alerts — https://api.weather.gov/alerts/active (CORS: *)
//   * Local storm reports, last 3 h — Iowa Environmental Mesonet (CORS: *)
//
// How to read it:
//   * The NUMBER is how much hazardous weather is on the map. It is built from
//     every active alert (weighted by hazard type, damage-threat tags, time
//     left and how many zones it covers) plus recent storm reports, then
//     squashed onto 0–100 with a saturating curve so it never runs away.
//   * The LEVEL is set from *what* is on the map, not from the number. A single
//     rural tornado warning can be a low number and still read "Dangerous".
//   * It is not a ratio: 40 is not "twice as bad" as 20.
//
// The scoring functions are pure (no DOM, no fetch) so they can be unit
// tested or run in Node against saved data.

export const NWS_ALERTS_URL =
  "https://api.weather.gov/alerts/active?status=actual";
export const LSR_URL =
  "https://mesonet.agron.iastate.edu/geojson/lsr.geojson?hours=3";

// Raw points → 0–100. score = 100 · (1 − e^(−raw / K)).
// With K = 400: raw 15 ≈ 4, raw 100 ≈ 22, raw 400 ≈ 63, raw 1000 ≈ 92.
export const SATURATION_K = 400;

// ---------------------------------------------------------------------------
// Levels
// ---------------------------------------------------------------------------

export const LEVELS = [
  {
    id: "QUIET",
    name: "Quiet",
    color: "#22c55e",
    line: "Nothing significant on the map.",
  },
  {
    id: "ELEVATED",
    name: "Elevated",
    color: "#eab308",
    line: "Watches are up or hazards are building.",
  },
  {
    id: "ACTIVE",
    name: "Active",
    color: "#f97316",
    line: "Significant warnings are in effect.",
  },
  {
    id: "DANGEROUS",
    name: "Dangerous",
    color: "#ef4444",
    line: "Tornado-or-worse threats are in play.",
  },
  {
    id: "OUTBREAK",
    name: "Outbreak",
    color: "#b91c1c",
    line: "A widespread, multi-hazard outbreak is underway.",
  },
  {
    id: "HISTORIC",
    name: "Historic",
    color: "#a855f7",
    line: "Historic-scale, life-threatening weather.",
  },
];

const levelIndex = (id) => LEVELS.findIndex((l) => l.id === id);

// ---------------------------------------------------------------------------
// Alert weights
// ---------------------------------------------------------------------------

// Category is used for the per-hazard breakdown in the UI.
// shortFuse alerts (storm-based warnings) lose weight as they age.
// `level` is the minimum map level the alert type alone triggers.
const EVENT_TABLE = {
  // Severe convective
  "Tornado Warning": { base: 10, cat: "severe", shortFuse: true, level: "DANGEROUS" },
  "Extreme Wind Warning": { base: 25, cat: "severe", shortFuse: true, level: "DANGEROUS" },
  "Severe Thunderstorm Warning": { base: 3, cat: "severe", shortFuse: true, level: "ACTIVE" },
  "Tornado Watch": { base: 6, cat: "severe", level: "ELEVATED" },
  "Severe Thunderstorm Watch": { base: 3, cat: "severe", level: "ELEVATED" },
  "Special Weather Statement": { base: 0.3, cat: "severe" },

  // Flood
  "Flash Flood Warning": { base: 4, cat: "flood", shortFuse: true, level: "ACTIVE" },
  "Flash Flood Watch": { base: 1.5, cat: "flood", level: "ELEVATED" },
  "Flood Warning": { base: 1, cat: "flood" },
  "Flood Watch": { base: 0.8, cat: "flood" },
  "Flood Advisory": { base: 0.2, cat: "flood" },
  "Coastal Flood Warning": { base: 1.5, cat: "flood" },
  "Coastal Flood Watch": { base: 0.6, cat: "flood" },
  "Coastal Flood Advisory": { base: 0.2, cat: "flood" },
  "Lakeshore Flood Warning": { base: 1, cat: "flood" },

  // Tropical / coastal
  "Hurricane Warning": { base: 20, cat: "tropical", level: "DANGEROUS" },
  "Hurricane Watch": { base: 8, cat: "tropical", level: "ELEVATED" },
  "Storm Surge Warning": { base: 15, cat: "tropical", level: "DANGEROUS" },
  "Storm Surge Watch": { base: 5, cat: "tropical", level: "ELEVATED" },
  "Tropical Storm Warning": { base: 6, cat: "tropical", level: "ACTIVE" },
  "Tropical Storm Watch": { base: 3, cat: "tropical", level: "ELEVATED" },
  "Typhoon Warning": { base: 20, cat: "tropical", level: "DANGEROUS" },
  "Typhoon Watch": { base: 8, cat: "tropical", level: "ELEVATED" },
  "Tsunami Warning": { base: 25, cat: "tropical", level: "DANGEROUS" },
  "Tsunami Watch": { base: 5, cat: "tropical", level: "ELEVATED" },
  "Tsunami Advisory": { base: 1, cat: "tropical" },
  "High Surf Warning": { base: 0.8, cat: "tropical" },
  "Rip Current Statement": { base: 0.1, cat: "tropical" },

  // Fire weather — weighted up a little for a wildfire-tracking team.
  "Fire Warning": { base: 8, cat: "fire", level: "DANGEROUS" },
  "Red Flag Warning": { base: 3, cat: "fire", level: "ELEVATED" },
  "Fire Weather Watch": { base: 1.2, cat: "fire", level: "ELEVATED" },
  "Extreme Fire Danger": { base: 3, cat: "fire", level: "ELEVATED" },

  // Winter
  "Blizzard Warning": { base: 6, cat: "winter", level: "ACTIVE" },
  "Ice Storm Warning": { base: 6, cat: "winter", level: "ACTIVE" },
  "Winter Storm Warning": { base: 3, cat: "winter", level: "ELEVATED" },
  "Lake Effect Snow Warning": { base: 3, cat: "winter", level: "ELEVATED" },
  "Snow Squall Warning": { base: 3, cat: "winter", shortFuse: true, level: "ELEVATED" },
  "Winter Storm Watch": { base: 1, cat: "winter", level: "ELEVATED" },
  "Blizzard Watch": { base: 2, cat: "winter", level: "ELEVATED" },
  "Winter Weather Advisory": { base: 0.4, cat: "winter" },
  "Extreme Cold Warning": { base: 3, cat: "winter", level: "ELEVATED" },
  "Extreme Cold Watch": { base: 1, cat: "winter" },
  "Wind Chill Warning": { base: 2, cat: "winter" },
  "Cold Weather Advisory": { base: 0.3, cat: "winter" },
  "Wind Chill Advisory": { base: 0.3, cat: "winter" },
  "Avalanche Warning": { base: 3, cat: "winter" },

  // Wind / dust / heat / other
  "High Wind Warning": { base: 1.5, cat: "other" },
  "High Wind Watch": { base: 0.6, cat: "other" },
  "Wind Advisory": { base: 0.3, cat: "other" },
  "Dust Storm Warning": { base: 4, cat: "other", shortFuse: true, level: "ACTIVE" },
  "Extreme Heat Warning": { base: 3, cat: "other", level: "ELEVATED" },
  "Excessive Heat Warning": { base: 3, cat: "other", level: "ELEVATED" },
  "Extreme Heat Watch": { base: 1, cat: "other" },
  "Excessive Heat Watch": { base: 1, cat: "other" },
  "Heat Advisory": { base: 0.5, cat: "other" },
  "Dense Fog Advisory": { base: 0.1, cat: "other" },
  "Air Quality Alert": { base: 0.2, cat: "other" },
};

// Anything not in the table falls back to a small weight by NWS severity.
const SEVERITY_FALLBACK = { Extreme: 3, Severe: 1, Moderate: 0.3, Minor: 0.1 };

export const CATEGORIES = [
  { id: "severe", name: "Severe storms" },
  { id: "flood", name: "Flooding" },
  { id: "fire", name: "Fire weather" },
  { id: "tropical", name: "Tropical & coastal" },
  { id: "winter", name: "Winter" },
  { id: "other", name: "Wind, heat & other" },
  { id: "reports", name: "Storm reports (3 h)" },
];

// UGC codes start with a two-letter state/territory for land zones and
// counties. Marine zones use other prefixes (AM, AN, GM, PZ, LM, …) and are
// left out: offshore small-craft advisories should not move a national score.
const LAND_PREFIXES = new Set(
  (
    "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN " +
    "MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA " +
    "WV WI WY PR VI GU AS MP"
  ).split(" ")
);

// Events that are marine-only regardless of zone codes.
const MARINE_EVENT = /\b(small craft|gale|storm warning$|hazardous seas|freezing spray|marine|brisk wind|special marine|low water)\b/i;

const first = (v) => (Array.isArray(v) ? v[0] : v);
const upper = (v) => (v == null ? "" : String(first(v)).toUpperCase());
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const ms = (v) => {
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

function landZones(props) {
  const ugc = (props.geocode && props.geocode.UGC) || [];
  return ugc.filter((code) => LAND_PREFIXES.has(String(code).slice(0, 2)));
}

function isPds(props) {
  const text = `${props.description || ""} ${props.headline || ""}`;
  return /PARTICULARLY DANGEROUS SITUATION/i.test(text);
}

/**
 * Score one NWS alert. Returns null for alerts that do not count (marine,
 * cancelled, expired). Exported for testing.
 */
export function scoreAlert(feature, now = Date.now()) {
  const p = (feature && feature.properties) || {};
  const event = p.event || "";
  if (!event || p.messageType === "Cancel") return null;
  if (MARINE_EVENT.test(event)) return null;

  const zones = landZones(p);
  if (zones.length === 0) return null;

  const end = ms(p.ends) ?? ms(p.expires);
  if (end !== null && end <= now) return null;

  const def = EVENT_TABLE[event];
  let base = def ? def.base : SEVERITY_FALLBACK[p.severity] ?? 0.05;
  let level = def && def.level ? def.level : null;
  const cat = def ? def.cat : "other";
  const tags = [];
  const params = p.parameters || {};

  // Damage-threat tags and PDS wording escalate the alert.
  const torThreat = upper(params.tornadoDamageThreat);
  const torDetect = upper(params.tornadoDetection);
  const tstmThreat = upper(params.thunderstormDamageThreat);
  const ffThreat = upper(params.flashFloodDamageThreat);

  if (event === "Tornado Warning") {
    if (torDetect === "OBSERVED") {
      base *= 1.5;
      tags.push("observed");
    }
    if (torThreat === "CATASTROPHIC") {
      base *= 4;
      tags.push("emergency");
      level = "OUTBREAK";
    } else if (torThreat === "CONSIDERABLE") {
      base *= 2;
      tags.push("pds");
    }
  } else if (event === "Severe Thunderstorm Warning") {
    if (tstmThreat === "DESTRUCTIVE") {
      base *= 3;
      tags.push("destructive");
      level = "DANGEROUS";
    } else if (tstmThreat === "CONSIDERABLE") {
      base *= 1.7;
      tags.push("considerable");
    }
    if (torDetect === "POSSIBLE") base *= 1.2;
  } else if (event === "Flash Flood Warning") {
    if (ffThreat === "CATASTROPHIC") {
      base *= 6;
      tags.push("emergency");
      level = "DANGEROUS";
    } else if (ffThreat === "CONSIDERABLE") {
      base *= 2;
      tags.push("considerable");
    }
  } else if (
    (event === "Tornado Watch" || event === "Red Flag Warning") &&
    isPds(p)
  ) {
    base *= 2;
    tags.push("pds");
    if (event === "Red Flag Warning") level = "DANGEROUS";
  }

  // Coverage: more zones/counties → more weight, on a log scale.
  const coverage = Math.min(4, 1 + 0.5 * Math.log2(zones.length));

  // Time: short-fuse warnings fade as they age; long-fuse alerts that have
  // not started yet count for less the further out they begin.
  let time = 1;
  const start = ms(p.onset) ?? ms(p.effective) ?? ms(p.sent);
  if (def && def.shortFuse && start !== null && end !== null && end > start) {
    time = 0.55 + 0.45 * clamp01((end - now) / (end - start));
  } else if (start !== null && start > now) {
    const hoursOut = (start - now) / 3.6e6;
    time = 0.35 + 0.65 * Math.exp(-hoursOut / 12);
  }

  return {
    id: p.id || feature.id,
    event,
    cat,
    tags,
    level,
    zones: zones.length,
    states: [...new Set(zones.map((z) => z.slice(0, 2)))],
    points: base * coverage * time,
  };
}

// Local storm reports (IEM `typetext`) → points.
export function scoreReport(feature) {
  const p = (feature && feature.properties) || {};
  const type = String(p.typetext || "").toUpperCase();
  const mag = Number(p.magnitude);
  if (type === "TORNADO") return { kind: "tornado", points: 8 };
  if (type === "FUNNEL CLOUD") return { kind: "funnel", points: 1 };
  if (type === "HAIL") return { kind: "hail", points: mag >= 2 ? 2 : 0.6 };
  if (type.startsWith("TSTM WND")) {
    return { kind: "wind", points: mag >= 75 ? 2 : 0.6 };
  }
  if (type === "FLASH FLOOD") return { kind: "flood", points: 1.5 };
  if (type === "WILDFIRE") return { kind: "fire", points: 1 };
  return { kind: "other", points: 0.15 };
}

const plural = (n, word) => `${n} ${n === 1 ? word : pluralWord(word)}`;

// "Flood Watch" → "Flood Watches", "Wind Advisory" → "Wind Advisories".
function pluralWord(phrase) {
  return phrase.replace(/(\w+)$/, (w) => {
    if (/(ch|sh|s|x)$/i.test(w)) return `${w}es`;
    if (/[^aeiou]y$/i.test(w)) return `${w.slice(0, -1)}ies`;
    return `${w}s`;
  });
}

/**
 * Combine alerts and reports into a score, level, breakdown and reasons.
 *
 * @param {object[]} alerts  NWS alert GeoJSON features
 * @param {object[]|null} reports  IEM LSR GeoJSON features (null if unavailable)
 * @param {number} now  epoch ms
 */
export function computeHazardScore(alerts, reports, now = Date.now()) {
  const scored = (alerts || [])
    .map((f) => scoreAlert(f, now))
    .filter(Boolean);

  // Points by category.
  const breakdown = Object.fromEntries(CATEGORIES.map((c) => [c.id, 0]));
  for (const a of scored) breakdown[a.cat] += a.points;

  const reportScores = (reports || []).map(scoreReport);
  for (const r of reportScores) breakdown.reports += r.points;

  const raw = Object.values(breakdown).reduce((s, v) => s + v, 0);
  const score = 100 * (1 - Math.exp(-raw / SATURATION_K));

  // ---- Level: from what is on the map, not from the number. --------------
  let level = 0;
  const bump = (id) => {
    level = Math.max(level, levelIndex(id));
  };
  for (const a of scored) if (a.level) bump(a.level);

  const count = (pred) => scored.filter(pred).length;
  const torWarn = count((a) => a.event === "Tornado Warning");
  const torPds = count(
    (a) => a.event === "Tornado Warning" && (a.tags.includes("pds") || a.tags.includes("emergency"))
  );
  const torEmerg = count(
    (a) => a.event === "Tornado Warning" && a.tags.includes("emergency")
  );
  const ffEmerg = count(
    (a) => a.event === "Flash Flood Warning" && a.tags.includes("emergency")
  );
  const extremeWind = count((a) => a.event === "Extreme Wind Warning");
  const tornadoReports = reportScores.filter((r) => r.kind === "tornado").length;
  const significant = count((a) => a.points >= 3);

  if (significant >= 15) bump("ACTIVE");
  if (torWarn >= 10 || torPds >= 3 || tornadoReports >= 10) bump("OUTBREAK");
  if (
    (torEmerg >= 1 || ffEmerg >= 2 || extremeWind >= 1) && score >= 60
  ) {
    bump("HISTORIC");
  }
  // Without an emergency-type signal, only a near-saturated outbreak counts.
  if (score >= 97 && level >= levelIndex("OUTBREAK")) bump("HISTORIC");

  // ---- Reasons: top event groups by contribution. ------------------------
  const groups = new Map();
  for (const a of scored) {
    const g = groups.get(a.event) || {
      event: a.event,
      n: 0,
      points: 0,
      tags: {},
      states: new Set(),
    };
    g.n += 1;
    g.points += a.points;
    a.tags.forEach((t) => (g.tags[t] = (g.tags[t] || 0) + 1));
    a.states.forEach((s) => g.states.add(s));
    groups.set(a.event, g);
  }
  const reasons = [...groups.values()]
    .sort((x, y) => y.points - x.points)
    .slice(0, 3)
    .map((g) => {
      const extra = [];
      if (g.tags.emergency) extra.push(`${g.tags.emergency} emergency`);
      if (g.tags.pds) extra.push(`${g.tags.pds} PDS`);
      if (g.tags.observed) extra.push(`${g.tags.observed} confirmed`);
      if (g.tags.destructive) extra.push(`${g.tags.destructive} destructive`);
      const states = [...g.states];
      const where =
        states.length <= 3
          ? ` in ${states.join(", ")}`
          : ` across ${states.length} states`;
      return `${plural(g.n, g.event)}${where}${extra.length ? ` (${extra.join(", ")})` : ""}`;
    });

  if (tornadoReports > 0 && reasons.length < 3) {
    reasons.push(`${plural(tornadoReports, "tornado report")} in the last 3 hours`);
  }

  return {
    score,
    raw,
    level: LEVELS[level],
    reasons,
    breakdown,
    counts: {
      alerts: scored.length,
      reports: reportScores.length,
      tornadoWarnings: torWarn,
    },
    reportsAvailable: reports !== null,
    updatedMs: now,
  };
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

async function fetchJson(url, accept) {
  const res = await fetch(url, { headers: accept ? { Accept: accept } : {} });
  if (!res.ok) throw new Error(`${new URL(url).host} responded ${res.status}`);
  return res.json();
}

/**
 * Fetch live data and compute the score. NWS alerts are required; storm
 * reports are optional (the score is still computed without them).
 */
export async function fetchHazardScore(now = Date.now()) {
  const [alertsRes, reportsRes] = await Promise.allSettled([
    fetchJson(NWS_ALERTS_URL, "application/geo+json"),
    fetchJson(LSR_URL),
  ]);
  if (alertsRes.status !== "fulfilled") throw alertsRes.reason;
  const alerts = alertsRes.value.features || [];
  const reports =
    reportsRes.status === "fulfilled" ? reportsRes.value.features || [] : null;
  return computeHazardScore(alerts, reports, now);
}
