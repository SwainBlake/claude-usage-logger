import { getSamples, clearSamples, getMeta } from "./db.js";
import { toBlocks, rateOf, forecast, hourHistogram, HOUR, DAY } from "./usage.js";

const COLORS = {
  ok: "#3d8f5b",
  warn: "#f5a524",
  bad: "#e5484d",
  accent: "#d97757",
  line: "#35342f",
  dim: "#9b9a94",
};

const colorFor = (p) => (p >= 90 ? COLORS.bad : p >= 70 ? COLORS.warn : COLORS.ok);

/* ---------------------------------------------------------------- Helpers */

function fmtDuration(ms) {
  if (ms <= 0) return "now";
  const totalMin = Math.round(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// Dates follow the browser locale on purpose — the numbers matter, not the format.
const fmtTime = (t) =>
  new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const fmtDate = (t) =>
  new Date(t).toLocaleDateString(undefined, { day: "2-digit", month: "2-digit" });

/* ----------------------------------------------------------------- Charts */

function prepCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 430;
  const h = canvas.clientHeight || 120;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function drawSeries(canvas, points, { xMin, xMax, color }) {
  const { ctx, w, h } = prepCanvas(canvas);
  const pad = { l: 26, r: 8, t: 8, b: 15 };
  const iw = w - pad.l - pad.r;
  const ih = h - pad.t - pad.b;

  const x0 = xMin ?? points[0]?.t ?? 0;
  const x1 = Math.max(xMax ?? 0, points[points.length - 1]?.t ?? 0, x0 + 1);
  const X = (t) => pad.l + ((t - x0) / (x1 - x0)) * iw;
  const Y = (v) => pad.t + ih - (Math.min(v, 100) / 100) * ih;

  ctx.font = "9px system-ui, sans-serif";
  ctx.textBaseline = "middle";
  for (const g of [0, 25, 50, 75, 100]) {
    ctx.strokeStyle = COLORS.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.l, Math.round(Y(g)) + 0.5);
    ctx.lineTo(w - pad.r, Math.round(Y(g)) + 0.5);
    ctx.stroke();
    if (g % 50 === 0) {
      ctx.fillStyle = COLORS.dim;
      ctx.textAlign = "right";
      ctx.fillText(String(g), pad.l - 5, Y(g));
    }
  }

  if (points.length === 0) {
    ctx.fillStyle = COLORS.dim;
    ctx.textAlign = "center";
    ctx.fillText("no data", w / 2, h / 2);
    return;
  }

  ctx.beginPath();
  points.forEach((p, i) => (i ? ctx.lineTo(X(p.t), Y(p.v)) : ctx.moveTo(X(p.t), Y(p.v))));
  const stroke = new Path2D();
  points.forEach((p, i) =>
    i ? stroke.lineTo(X(p.t), Y(p.v)) : stroke.moveTo(X(p.t), Y(p.v))
  );
  ctx.lineTo(X(points[points.length - 1].t), Y(0));
  ctx.lineTo(X(points[0].t), Y(0));
  ctx.closePath();
  ctx.fillStyle = color + "22";
  ctx.fill();

  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.lineJoin = "round";
  ctx.stroke(stroke);

  const last = points[points.length - 1];
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(X(last.t), Y(last.v), 2.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = COLORS.dim;
  ctx.textBaseline = "bottom";
  ctx.textAlign = "left";
  ctx.fillText(fmtTime(x0), pad.l, h - 3);
  ctx.textAlign = "right";
  ctx.fillText(`resets ${fmtTime(x1)}`, w - pad.r, h - 3);
}

function drawBars(canvas, values) {
  const { ctx, w, h } = prepCanvas(canvas);
  const pad = { l: 26, r: 8, t: 8, b: 15 };
  const iw = w - pad.l - pad.r;
  const ih = h - pad.t - pad.b;
  const max = Math.max(...values, 1);
  const bw = iw / values.length;

  ctx.font = "9px system-ui, sans-serif";
  ctx.fillStyle = COLORS.dim;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  ctx.fillText(max.toFixed(0), pad.l - 5, pad.t);
  ctx.fillText("0", pad.l - 5, pad.t + ih);

  values.forEach((v, i) => {
    const bh = (v / max) * ih;
    ctx.fillStyle = v > 0 ? COLORS.accent : COLORS.line;
    ctx.fillRect(pad.l + i * bw + 0.8, pad.t + ih - bh, Math.max(bw - 1.6, 1), Math.max(bh, 1));
  });

  ctx.fillStyle = COLORS.dim;
  ctx.textBaseline = "bottom";
  for (const hh of [0, 6, 12, 18]) {
    ctx.textAlign = "center";
    ctx.fillText(`${hh}`, pad.l + (hh + 0.5) * bw, h - 3);
  }
  ctx.textAlign = "right";
  ctx.fillText("23h", w - pad.r, h - 3);
}

/* ------------------------------------------------------------------ Cards */

function renderCard(el, entry, block, { perDay }) {
  const pct = entry?.percent ?? 0;
  el.querySelector("[data-pct]").textContent = `${Math.round(pct)}%`;
  const bar = el.querySelector("[data-bar]");
  bar.style.width = `${Math.min(pct, 100)}%`;
  bar.style.background = colorFor(pct);

  const resetEl = el.querySelector("[data-reset]");
  resetEl.textContent = entry?.resetsAt
    ? `resets in ${fmtDuration(entry.resetsAt - Date.now())}`
    : "no active window";

  const rate = rateOf(block, 20 * 60e3);
  const rateEl = el.querySelector("[data-rate]");
  const unit = perDay ? DAY : HOUR;
  rateEl.textContent =
    rate === null ? "—" : `${(rate * unit).toFixed(1)}%/${perDay ? "day" : "h"}`;

  const fc = el.querySelector("[data-forecast]");
  fc.className = "forecast";
  const f = forecast(pct, entry?.resetsAt, rate, Date.now());
  if (!f) {
    fc.textContent = "";
  } else if (f.kind === "flat") {
    fc.textContent = "Forecast: steady until reset";
  } else if (f.kind === "limit") {
    fc.textContent = `Limit reached in ~${fmtDuration(f.hitsInMs)}`;
    fc.classList.add(f.hitsInMs < f.remain / 2 ? "bad" : "warn");
  } else {
    fc.textContent = `Forecast at reset: ~${Math.round(f.projected)}%`;
    if (f.projected >= 85) fc.classList.add("warn");
  }
}

/** The headline showing the 5-hour limit. */
function renderHeadline(entry, block) {
  const pct = entry?.percent ?? 0;
  document.getElementById("hl-value").textContent = `${Math.round(pct)}%`;
  document.getElementById("hl-bar").style.width = `${Math.min(pct, 100)}%`;
  document.getElementById("hl-reset").textContent = entry?.resetsAt
    ? `resets in ${fmtDuration(entry.resetsAt - Date.now())}`
    : "no active window";

  const note = document.getElementById("hl-note");
  note.className = "hl-note";
  const rate = rateOf(block);
  const f = forecast(pct, entry?.resetsAt, rate, Date.now());
  if (!f) {
    note.textContent = rate === null ? "Rate: not enough data yet" : "";
  } else if (f.kind === "flat") {
    note.textContent = `${(rate * HOUR).toFixed(1)}%/h — steady until reset`;
  } else if (f.kind === "limit") {
    note.textContent = `${(rate * HOUR).toFixed(1)}%/h — limit reached in ~${fmtDuration(f.hitsInMs)}`;
    note.classList.add(f.hitsInMs < f.remain / 2 ? "bad" : "warn");
  } else {
    note.textContent = `${(rate * HOUR).toFixed(1)}%/h — forecast ~${Math.round(f.projected)}% at reset`;
    if (f.projected >= 85) note.classList.add("warn");
  }
}

/** Shows whether the worker fetches by itself or goes through a claude.ai tab. */
async function renderMode() {
  const el = document.getElementById("mode");
  const mode = await getMeta("pollMode");
  const map = {
    serviceworker: ["direct", "direct", "The service worker calls the API itself — no open tab needed."],
    tab: ["via tab", "tab", "Chrome withholds the cookies from the worker. Fetching runs through an open claude.ai tab."],
    none: ["no fetch", "none", "Neither a direct fetch nor a reachable claude.ai tab."],
  };
  const [label, cls, title] = map[mode] ?? ["mode unknown", "", "No fetch attempted since the last start."];
  el.textContent = label;
  el.className = cls;
  el.title = title;
}

/* ------------------------------------------------------------- Statistics */

function renderStats(el, samples, sessionBlocks, weeklyBlocks) {
  const done = sessionBlocks.slice(0, -1);
  const peaks = done.map((b) => Math.max(...b.points.map((p) => p.v)));
  const avgPeak = peaks.length ? peaks.reduce((a, b) => a + b, 0) / peaks.length : null;

  const week = weeklyBlocks[weeklyBlocks.length - 1];
  const weekSpanDays = week ? (Date.now() - week.points[0].t) / DAY : 0;
  const weekPerDay =
    week && weekSpanDays > 0.5
      ? (week.points[week.points.length - 1].v - week.points[0].v) / weekSpanDays
      : null;

  const rows = [
    ["Recording since", samples.length ? `${fmtDate(samples[0].ts)} ${fmtTime(samples[0].ts)}` : "—"],
    ["Data points", String(samples.length)],
    ["Sessions recorded", String(sessionBlocks.length)],
    ["Avg session peak", avgPeak === null ? "—" : `${avgPeak.toFixed(1)}%`],
    ["Highest session peak", peaks.length ? `${Math.max(...peaks).toFixed(0)}%` : "—"],
    ["Sessions ≥ 90%", String(peaks.filter((p) => p >= 90).length)],
    ["Avg usage this week", weekPerDay === null ? "—" : `${weekPerDay.toFixed(1)}%/day`],
  ];

  el.innerHTML = rows
    .map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`)
    .join("");
}

function renderHistory(el, sessionBlocks) {
  const done = sessionBlocks.slice(0, -1).slice(-8).reverse();
  if (done.length === 0) {
    el.innerHTML = `<tr><td>No completed session recorded yet.</td></tr>`;
    return;
  }
  el.innerHTML = done
    .map((b) => {
      const peak = Math.max(...b.points.map((p) => p.v));
      const from = b.points[0].t;
      const to = b.points[b.points.length - 1].t;
      return `<tr>
        <td>${fmtDate(from)} ${fmtTime(from)}–${fmtTime(to)}</td>
        <td style="color:${colorFor(peak)}">${peak.toFixed(0)}%</td>
      </tr>`;
    })
    .join("");
}

/* --------------------------------------------------------------- Rendering */

async function render() {
  const samples = (await getSamples()).sort((a, b) => a.ts - b.ts);
  const empty = document.getElementById("empty");
  const content = document.getElementById("content");

  if (samples.length === 0) {
    empty.classList.remove("hidden");
    content.classList.add("hidden");
    await renderMode();
    return;
  }
  empty.classList.add("hidden");
  content.classList.remove("hidden");

  const sessionBlocks = toBlocks(samples, "session");
  const weeklyBlocks = toBlocks(samples, "weekly");
  const curSession = sessionBlocks[sessionBlocks.length - 1];
  const curWeekly = weeklyBlocks[weeklyBlocks.length - 1];
  const last = samples[samples.length - 1];

  renderHeadline(last.session, curSession);
  renderMode();
  renderCard(document.getElementById("card-weekly"), last.weekly, curWeekly, {
    perDay: true,
  });

  drawSeries(document.getElementById("chart-session"), curSession?.points ?? [], {
    xMin: curSession?.points[0]?.t,
    xMax: last.session?.resetsAt,
    color: colorFor(last.session?.percent ?? 0),
  });
  drawSeries(document.getElementById("chart-weekly"), curWeekly?.points ?? [], {
    xMin: curWeekly?.points[0]?.t,
    xMax: last.weekly?.resetsAt,
    color: colorFor(last.weekly?.percent ?? 0),
  });
  drawBars(document.getElementById("chart-hours"), hourHistogram(samples));

  renderStats(document.getElementById("stats"), samples, sessionBlocks, weeklyBlocks);
  renderHistory(document.getElementById("history"), sessionBlocks);

  document.getElementById("info").textContent = `last ${fmtTime(last.ts)}`;
}

/* ----------------------------------------------------------------- Actions */

function toCsv(samples) {
  const head = [
    "timestamp_iso",
    "timestamp_ms",
    "session_percent",
    "session_resets_at",
    "session_severity",
    "weekly_percent",
    "weekly_resets_at",
    "weekly_severity",
  ];
  const iso = (t) => (t ? new Date(t).toISOString() : "");
  const rows = samples.map((s) =>
    [
      iso(s.ts),
      s.ts,
      s.session?.percent ?? "",
      iso(s.session?.resetsAt),
      s.session?.severity ?? "",
      s.weekly?.percent ?? "",
      iso(s.weekly?.resetsAt),
      s.weekly?.severity ?? "",
    ].join(",")
  );
  return [head.join(","), ...rows].join("\n");
}

document.getElementById("export").addEventListener("click", async () => {
  const samples = (await getSamples()).sort((a, b) => a.ts - b.ts);
  const blob = new Blob([toCsv(samples)], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `claude-usage-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

document.getElementById("refresh").addEventListener("click", async () => {
  const btn = document.getElementById("refresh");
  btn.disabled = true;
  const res = await chrome.runtime.sendMessage({ type: "poll-now" }).catch(() => null);
  if (!res?.ok) {
    document.getElementById("info").textContent =
      "Fetch failed — neither directly nor through a claude.ai tab";
  }
  await render();
  btn.disabled = false;
});

document.getElementById("wipe").addEventListener("click", async () => {
  if (!confirm("Delete all recorded usage data?")) return;
  await clearSamples();
  await render();
});

render();
