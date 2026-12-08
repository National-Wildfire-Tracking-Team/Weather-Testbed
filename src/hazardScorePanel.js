// UI for the Hazard Intensity Score: an always-visible pill in the header
// and a detail card (score, level, 1-hour change, trend sparkline, top
// drivers, per-hazard breakdown, and a "how it's scored" explainer).
//
// The score is recomputed from live data every 2 minutes. Readings are kept
// in localStorage for 24 hours so the trend survives page reloads. If the
// latest reading is older than 5 minutes the score shows as unavailable —
// never as zero.

import {
  CATEGORIES,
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

  const { score, level, reasons, breakdown, raw, counts, reportsAvailable, updatedMs } = latest;
  const ago = scoreAgo(60);
  const change = ago === null ? null : score - ago;
  const changeHtml =
    change === null
      ? `<span class="his-muted">1 h change: building…</span>`
      : `<span class="his-change ${change > 0.05 ? "is-up" : change < -0.05 ? "is-down" : ""}">
          ${change > 0.05 ? "▲" : change < -0.05 ? "▼" : "■"} ${Math.abs(change).toFixed(1)} in the last hour
        </span>`;

  const rows = CATEGORIES.map((c) => ({ ...c, pts: breakdown[c.id] || 0 }))
    .filter((c) => c.pts > 0.05)
    .sort((a, b) => b.pts - a.pts);
  const maxPts = Math.max(1, ...rows.map((r) => r.pts));
  const breakdownHtml = rows.length
    ? rows
        .map(
          (r) => `
        <li>
          <span class="his-bd-name">${escapeHtml(r.name)}</span>
          <span class="his-bd-bar"><span style="width:${((r.pts / maxPts) * 100).toFixed(1)}%;background:${level.color}"></span></span>
          <span class="his-bd-pct">${Math.round((r.pts / raw) * 100)}%</span>
        </li>`
        )
        .join("")
    : `<li class="his-muted">No hazards contributing.</li>`;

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

    <h3>By hazard</h3>
    <ul class="his-breakdown">${breakdownHtml}</ul>
    <p class="his-muted his-small">
      ${counts.alerts} land-based NWS alerts${
        reportsAvailable ? ` · ${counts.reports} storm reports (3 h)` : " · storm reports unavailable"
      }
    </p>

    <details class="his-explainer">
      <summary>How the score works</summary>
      <p><strong>The number</strong> (0–100) is how much hazardous weather is on
      the map across the US right now. <strong>The level</strong> is what kind of
      moment it is, set from the warnings on the map — not from the number. A
      single rural tornado warning can read low and still say Dangerous. Read
      them together, never as a ratio: 40 isn't twice as bad as 20.</p>
      <ul class="his-scale">${scaleHtml}</ul>
      <p><strong>What goes in</strong></p>
      <ul class="his-factors">
        <li><strong>NWS warnings, watches &amp; advisories</strong> — each scored by
          hazard type, damage-threat tags (PDS, emergency, destructive), how many
          zones it covers, and time left. Short-fuse storm warnings count for less
          as they age, so the number moves even when the map doesn't.</li>
        <li><strong>Local storm reports</strong> from the last 3 hours (tornado,
          large hail, damaging wind, flash flooding, wildfire).</li>
        <li><strong>Tropical systems</strong> through hurricane, tropical storm and
          storm-surge alerts for the US and its territories.</li>
        <li><strong>Fire weather</strong> — Red Flag and Fire Warnings carry extra
          weight for wildfire operations.</li>
      </ul>
      <p class="his-muted">Marine-only alerts are left out. Points are summed and
      mapped with 100·(1 − e<sup>−points/${SATURATION_K}</sup>), so the score
      approaches 100 only on historic days.</p>
      <p class="his-muted"><strong>Not a local forecast or safety tool.</strong> A
      low national score doesn't mean your county is safe. Always follow official
      NWS warnings and local officials.</p>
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
