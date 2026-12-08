// UI for the Hazard Intensity Score: an always-visible pill in the header
// and a detail card (score, level, 1-hour change, trend sparkline, top
// drivers, per-hazard breakdown, and a "how it's scored" explainer).
//
// The score is recomputed from live data every 2 minutes. Readings are kept
// in localStorage for 24 hours so the trend survives page reloads. If the
// latest reading is older than 5 minutes the score shows as unavailable —
// never as zero.

import {
  GROUPS,
  LEVELS,
  SATURATION_K,
  fetchHazardScore,
} from "./hazardScore.js";

const REFRESH_MS = 2 * 60 * 1000;
const STALE_MS = 5 * 60 * 1000;
const HISTORY_KEY = "nwtt:his-history";
const HISTORY_MS = 24 * 60 * 60 * 1000;

let latest = null;
let lastError = null;
let history = loadHistory();

function loadHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    const cutoff = Date.now() - HISTORY_MS;
    return Array.isArray(raw)
      ? raw.filter((h) => Number.isFinite(h.t) && Number.isFinite(h.s) && h.t >= cutoff)
      : [];
  } catch {
    return [];
  }
}

function pushHistory(t, s) {
  const cutoff = t - HISTORY_MS;
  history = history.filter((h) => h.t >= cutoff);
  history.push({ t, s: Math.round(s * 10) / 10 });
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  } catch {
    /* storage full or disabled: the trend just won't persist */
  }
}

// Score ~60 minutes ago (closest sample within ±10 min), or null.
function scoreAgo(minutes) {
  if (!latest) return null;
  const target = latest.updatedMs - minutes * 60000;
  let best = null;
  for (const h of history) {
    if (!best || Math.abs(h.t - target) < Math.abs(best.t - target)) best = h;
  }
  return best && Math.abs(best.t - target) <= 10 * 60000 ? best.s : null;
}

const n = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

const isFresh = () => latest && Date.now() - latest.updatedMs <= STALE_MS;

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sparkline(points, color) {
  if (points.length < 2) {
    return `<p class="his-muted">Trend builds as readings come in.</p>`;
  }
  const w = 260;
  const h = 48;
  const t0 = points[0].t;
  const t1 = points[points.length - 1].t;
  const span = Math.max(1, t1 - t0);
  // Fixed 0–100 axis, but zoom to 0–50 on quieter days so motion is visible.
  const top = Math.max(...points.map((p) => p.s)) > 50 ? 100 : 50;
  const xy = points.map((p) => [
    ((p.t - t0) / span) * w,
    h - (Math.min(p.s, top) / top) * (h - 2) - 1,
  ]);
  const line = xy.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
  const area = `${line}L${w},${h}L0,${h}Z`;
  const hours = Math.round(span / 3.6e6);
  return `
    <svg class="his-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img"
      aria-label="Score trend over the last ${hours || "<1"} hours">
      <path d="${area}" fill="${color}" opacity="0.18"></path>
      <path d="${line}" fill="none" stroke="${color}" stroke-width="2"
        vector-effect="non-scaling-stroke"></path>
    </svg>
    <div class="his-spark-axis"><span>${hours ? `${hours} h ago` : "earlier"}</span><span>0–${top} scale</span><span>now</span></div>`;
}

function renderPill(pill) {
  const dot = pill.querySelector(".his-pill-dot");
  const value = pill.querySelector(".his-pill-value");
  const word = pill.querySelector(".his-pill-word");

  if (!isFresh()) {
    dot.style.background = "#64748b";
    dot.classList.remove("is-pulsing");
    value.textContent = "—";
    word.textContent = latest || lastError ? "Unavailable" : "Loading";
    pill.setAttribute("aria-label", "Hazard Intensity Score unavailable");
    return;
  }
  const { score, level } = latest;
  dot.style.background = level.color;
  dot.classList.toggle(
    "is-pulsing",
    LEVELS.indexOf(level) >= LEVELS.findIndex((l) => l.id === "DANGEROUS")
  );
  value.textContent = score.toFixed(1);
  word.textContent = level.name;
  pill.setAttribute(
    "aria-label",
    `Hazard Intensity Score ${score.toFixed(1)}: ${level.name}. Show details.`
  );
}

function renderCard(card) {
  const body = card.querySelector(".his-card-body");

  if (!isFresh()) {
    body.innerHTML = `
      <div class="his-unavailable">
        <strong>Score unavailable</strong>
        <p>${
          lastError
            ? `The latest data could not be loaded (${escapeHtml(lastError)}). Retrying automatically.`
            : "Loading live data…"
        }</p>
        <p class="his-muted">Unavailable never means zero. Keep using official NWS warnings while it's out.</p>
      </div>`;
    return;
  }

  const { score, level, reasons, hazards, groups, raw, counts, sources, updatedMs } = latest;
  const ago = scoreAgo(60);
  const change = ago === null ? null : score - ago;
  const changeHtml =
    change === null
      ? `<span class="his-muted">1 h change: building…</span>`
      : `<span class="his-change ${change > 0.05 ? "is-up" : change < -0.05 ? "is-down" : ""}">
          ${change > 0.05 ? "▲" : change < -0.05 ? "▼" : "■"} ${Math.abs(change).toFixed(1)} in the last hour
        </span>`;

  // Every tracked hazard is listed, even at zero, so the card doubles as a
  // checklist. Bars are scaled to the biggest hazard; % is share of the score.
  const maxPts = Math.max(
    1,
    ...Object.values(hazards).map((h) => h.points)
  );
  const pct = (pts) => (raw > 0 ? Math.round((pts / raw) * 100) : 0);
  const breakdownHtml = GROUPS.map((g) => {
    const rowsHtml = g.hazards
      .map((h) => {
        const v = hazards[h.id];
        const active = v.points > 0.05;
        const n = v.count + v.reports;
        return `
          <li class="${active ? "" : "is-zero"}">
            <span class="his-bd-name">${escapeHtml(h.name)}
              <span class="his-bd-src">${escapeHtml(h.source)}</span></span>
            <span class="his-bd-count">${n || "–"}</span>
            <span class="his-bd-bar"><span style="width:${((v.points / maxPts) * 100).toFixed(1)}%;background:${level.color}"></span></span>
            <span class="his-bd-pct">${active ? `${pct(v.points)}%` : ""}</span>
          </li>`;
      })
      .join("");
    return `
      <li class="his-bd-group">
        <div class="his-bd-group-head">
          <span>${escapeHtml(g.name)}</span><span>${pct(groups[g.id])}%</span>
        </div>
        <ul>${rowsHtml}</ul>
      </li>`;
  }).join("");

  const feedNames = {
    reports: "storm reports",
    fires: "NIFC wildfire incidents",
    quakes: "USGS earthquakes",
    logged: "team-logged incidents",
  };
  const missing = Object.entries(feedNames)
    .filter(([k]) => !sources[k])
    .map(([, name]) => name);

  const scaleHtml = LEVELS.map(
    (l) => `
      <li class="${l === level ? "is-current" : ""}">
        <span class="swatch" style="background:${l.color}"></span>
        <span><strong>${l.name}</strong> — ${escapeHtml(l.line)}</span>
      </li>`
  ).join("");

  const updated = new Date(updatedMs).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });

  body.innerHTML = `
    <div class="his-hero" style="--his-color:${level.color}">
      <div class="his-number">${score.toFixed(1)}</div>
      <div class="his-hero-text">
        <div class="his-word">${level.name}</div>
        <div class="his-line">${escapeHtml(level.line)}</div>
      </div>
    </div>
    <div class="his-meter" aria-hidden="true">
      <span style="width:${score.toFixed(1)}%;background:${level.color}"></span>
    </div>
    <div class="his-meta">${changeHtml}<span class="his-muted">Updated ${updated}</span></div>

    <h3>What's driving it</h3>
    ${
      reasons.length
        ? `<ul class="his-reasons">${reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>`
        : `<p class="his-muted">Nothing significant is active.</p>`
    }

    <h3>Trend (24 h)</h3>
    ${sparkline(history, level.color)}

    <h3>By hazard <span class="his-h3-note">count · share of score</span></h3>
    <ul class="his-breakdown">${breakdownHtml}</ul>
    <p class="his-muted his-small">
      ${n(counts.alerts, "NWS alert")} · ${n(counts.fires, "wildfire incident")} ·
      ${n(counts.quakes, "earthquake")} · ${n(counts.reports, "storm report")} (3 h) ·
      ${counts.logged} team-logged
    </p>
    ${
      missing.length
        ? `<p class="his-warn">Unavailable right now: ${escapeHtml(missing.join(", "))}. The score is computed without them.</p>`
        : ""
    }

    <details class="his-explainer">
      <summary>How the score works</summary>
      <p><strong>The number</strong> (0–100) is how much is going on across the
      US right now: wildfires, severe weather and disaster events.
      <strong>The level</strong> is what kind of moment it is, set from what is
      happening — not from the number. A single tornado warning or Fire Warning
      can read low and still say Dangerous. Read them together, never as a
      ratio: 40 isn't twice as bad as 20.</p>
      <ul class="his-scale">${scaleHtml}</ul>
      <p><strong>What goes in</strong></p>
      <ul class="his-factors">
        <li><strong>Wildfires</strong> (NIFC WFIGS) — fires discovered in the last
          24 h are <em>emerging</em>; older fires of 300+ acres are <em>large</em>.
          Weighted by acres, containment, fire behavior and incident complexity.
          Prescribed burns count only if they show signs of escape.
          <em>WUI</em> = NWS Fire Warnings and wildfire evacuations, plus
          uncontained, spreading fires that started on private or local land
          (inferred).</li>
        <li><strong>NWS warnings, watches &amp; advisories</strong> — scored by type,
          damage-threat tags (PDS, emergency, destructive), zones covered and time
          left. Short-fuse warnings fade as they age. Civil alerts (hazmat,
          shelter in place, evacuation, civil danger) feed the disaster group.</li>
        <li><strong>Storm reports</strong> from the last 3 hours. A burst of
          damaging-wind reports (30+ with 5+ at 75 mph or more) or
          "derecho" in warning text flags a <em>possible derecho</em>.</li>
        <li><strong>Major flooding</strong> — flood warnings where NWS says major
          flooding is occurring or forecast, and flash flood emergencies.</li>
        <li><strong>Earthquakes</strong> (USGS, past 24 h, US &amp; territories,
          M3.5+) — weighted by magnitude, age and PAGER impact alert.</li>
        <li><strong>Team-logged incidents</strong> from <code>incidents.json</code> —
          for search &amp; rescue and anything else without a public feed.</li>
      </ul>
      <p class="his-muted">"Inferred" and "logged only" sources mean a zero is
      not proof of none. Marine-only alerts are left out. Points are summed and
      mapped with 100·(1 − e<sup>−points/${SATURATION_K}</sup>), so the score
      approaches 100 only on historic days.</p>
      <p class="his-muted"><strong>Not a local forecast or safety tool.</strong> A
      low national score doesn't mean your area is safe. Always follow official
      warnings, incident information and local officials.</p>
    </details>`;
}

/**
 * Wire up the header pill and detail card and start the refresh loop.
 */
export function initHazardScore() {
  const pill = document.getElementById("his-pill");
  const card = document.getElementById("his-card");
  if (!pill || !card) return;

  const closeBtn = card.querySelector(".his-close");
  const setOpen = (open) => {
    card.hidden = !open;
    pill.setAttribute("aria-expanded", String(open));
    if (open) renderCard(card);
  };
  pill.addEventListener("click", () => setOpen(card.hidden));
  closeBtn.addEventListener("click", () => setOpen(false));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !card.hidden) setOpen(false);
  });

  const render = () => {
    renderPill(pill);
    if (!card.hidden) renderCard(card);
  };

  const refresh = async () => {
    try {
      latest = await fetchHazardScore();
      lastError = null;
      pushHistory(latest.updatedMs, latest.score);
    } catch (err) {
      console.error("Hazard Intensity Score update failed:", err);
      lastError = err.message || "network error";
    }
    render();
  };

  render();
  refresh();
  setInterval(refresh, REFRESH_MS);
  // Re-render every 30 s so a stale reading flips to "unavailable" on time.
  setInterval(render, 30000);
  // Catch up immediately when the tab becomes visible again.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !isFresh()) refresh();
  });
}
