import { getSamples, clearSamples, getMeta } from "./db.js";
import { toBlocks, rateOf, windowRate, forecast, hourHistogram, HOUR, DAY } from "./usage.js";
import { initLang, applyDom, t } from "./i18n.js";

const COLORS = {
  ok: "#3d8f5b",
  warn: "#f5a524",
  bad: "#e5484d",
  accent: "#d97757",
  line: "#35342f",
  dim: "#9b9a94",
};

const colorFor = (p) => (p >= 90 ? COLORS.bad : p >= 70 ? COLORS.warn : COLORS.ok);

// The popup is also opened directly from a plain web server during development,
// where there is no extension context. Everything that needs one is guarded so
// the rendering path stays testable.
const hasChrome = typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);

/* ---------------------------------------------------------------- Helpers */

function fmtDuration(ms) {
  if (ms <= 0) return t("t.now");
  const totalMin = Math.round(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h >= 24) return t("t.dh", { d: Math.floor(h / 24), h: h % 24 });
  return h > 0 ? t("t.hm", { h, m }) : t("t.m", { m });
}

// Dates follow the browser locale on purpose — the numbers matter, not the format.
const fmtTime = (x) =>
  new Date(x).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const fmtDate = (x) =>
  new Date(x).toLocaleDateString(undefined, { day: "2-digit", month: "2-digit" });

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

/** Floating tooltip: `hit(x)` maps the cursor's x (CSS px in the canvas) to text or null. */
const tip = document.createElement("div");
tip.id = "tip";
tip.className = "tip hidden";
document.body.append(tip);
function hover(canvas, hit) {
  canvas.onmousemove = (ev) => {
    const r = canvas.getBoundingClientRect();
    const text = hit(ev.clientX - r.left);
    tip.classList.toggle("hidden", !text);
    if (!text) return;
    tip.textContent = text;
    tip.style.left = `${Math.min(ev.clientX + 12, document.body.clientWidth - tip.offsetWidth - 4)}px`;
    tip.style.top = `${ev.clientY + window.scrollY - 30}px`;
  };
  canvas.onmouseleave = () => tip.classList.add("hidden");
}

function drawSeries(canvas, points, { xMin, xMax, color }) {
  const { ctx, w, h } = prepCanvas(canvas);
  const pad = { l: 26, r: 8, t: 8, b: 15 };
  const iw = w - pad.l - pad.r;
  const ih = h - pad.t - pad.b;

  const x0 = xMin ?? points[0]?.t ?? 0;
  const x1 = Math.max(xMax ?? 0, points[points.length - 1]?.t ?? 0, x0 + 1);
  const X = (x) => pad.l + ((x - x0) / (x1 - x0)) * iw;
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
    canvas.onmousemove = null;
    ctx.fillStyle = COLORS.dim;
    ctx.textAlign = "center";
    ctx.fillText(t("l.noData"), w / 2, h / 2);
    return;
  }
  hover(canvas, (x) => {
    const tx = x0 + ((x - pad.l) / iw) * (x1 - x0);
    if (tx < x0 || tx > points[points.length - 1].t + (x1 - x0) * 0.02) return null;
    const p = points.reduce((a, b) => (Math.abs(b.t - tx) < Math.abs(a.t - tx) ? b : a));
    return `${fmtTime(p.t)} · ${Math.round(p.v)}%`;
  });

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
  ctx.fillText(t("l.resetsAt", { t: fmtTime(x1) }), w - pad.r, h - 3);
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

  hover(canvas, (x) => {
    const i = Math.floor((x - pad.l) / bw);
    return i >= 0 && i < values.length ? `${i}:00 · ${values[i].toFixed(1)}%` : null;
  });
  values.forEach((v, i) => {
    const bh = (v / max) * ih;
    ctx.fillStyle = v > 0 ? COLORS.accent : COLORS.line;
    ctx.fillRect(pad.l + i * bw + 0.8, pad.t + ih - bh, Math.max(bw - 1.6, 1), Math.max(bh, 1));
  });

  ctx.fillStyle = COLORS.dim;
  ctx.textBaseline = "bottom";
  for (const hh of [0, 6, 12, 18]) {
    ctx.textAlign = "center";
    ctx.fillText(String(hh), pad.l + (hh + 0.5) * bw, h - 3);
  }
  ctx.textAlign = "right";
  ctx.fillText(t("l.hour", { h: 23 }), w - pad.r, h - 3);
}

/* ------------------------------------------------------------------ Cards */

function renderCard(el, entry, block, { perDay, windowMs }) {
  const pct = entry?.percent ?? 0;
  el.querySelector("[data-pct]").textContent = `${Math.round(pct)}%`;
  const bar = el.querySelector("[data-bar]");
  bar.style.width = `${Math.min(pct, 100)}%`;
  bar.style.background = colorFor(pct);

  el.querySelector("[data-reset]").textContent = entry?.resetsAt
    ? t("l.resetsIn", { t: fmtDuration(entry.resetsAt - Date.now()) })
    : t("l.noWindow");

  const rate = rateOf(block, 20 * 60e3) ?? windowRate(pct, entry?.resetsAt, windowMs, Date.now());
  const rateEl = el.querySelector("[data-rate]");
  const unit = perDay ? DAY : HOUR;
  rateEl.textContent =
    rate === null ? "—" : t(perDay ? "r.day" : "r.hour", { r: (rate * unit).toFixed(1) });

  const fc = el.querySelector("[data-forecast]");
  fc.className = "forecast";
  const f = forecast(pct, entry?.resetsAt, rate, Date.now());
  if (!f) {
    fc.textContent = "";
  } else if (f.kind === "flat") {
    fc.textContent = t("fc.steady");
  } else if (f.kind === "limit") {
    fc.textContent = t("fc.limit", { t: fmtDuration(f.hitsInMs) });
    fc.classList.add(f.hitsInMs < f.remain / 2 ? "bad" : "warn");
  } else {
    fc.textContent = t("fc.at", { p: Math.round(f.projected) });
    if (f.projected >= 85) fc.classList.add("warn");
  }
}

/** The headline showing the 5-hour limit. */
function renderHeadline(entry, block) {
  const pct = entry?.percent ?? 0;
  document.getElementById("hl-value").textContent = `${Math.round(pct)}%`;
  document.getElementById("hl-bar").style.width = `${Math.min(pct, 100)}%`;
  document.getElementById("hl-reset").textContent = entry?.resetsAt
    ? t("l.resetsIn", { t: fmtDuration(entry.resetsAt - Date.now()) })
    : t("l.noWindow");

  const note = document.getElementById("hl-note");
  note.className = "hl-note";
  const rate = rateOf(block) ?? windowRate(pct, entry?.resetsAt, 5 * HOUR, Date.now());
  const f = forecast(pct, entry?.resetsAt, rate, Date.now());
  const r = rate === null ? "0.0" : (rate * HOUR).toFixed(1);
  if (!f) {
    note.textContent = rate === null ? t("n.rateNone") : "";
  } else if (f.kind === "flat") {
    note.textContent = t("n.steady", { r });
  } else if (f.kind === "limit") {
    note.textContent = t("n.limit", { r, t: fmtDuration(f.hitsInMs) });
    note.classList.add(f.hitsInMs < f.remain / 2 ? "bad" : "warn");
  } else {
    note.textContent = t("n.at", { r, p: Math.round(f.projected) });
    if (f.projected >= 85) note.classList.add("warn");
  }
}

/** Shows whether the worker fetches by itself or goes through a claude.ai tab. */
async function renderMode() {
  const el = document.getElementById("mode");
  const mode = await getMeta("pollMode");
  const key = { serviceworker: "direct", tab: "tab", none: "none" }[mode] ?? "unknown";
  el.textContent = t(`mode.${key}`);
  el.className = key === "unknown" ? "" : key;
  el.title = t(`mode.${key}Tip`);
}

/** Forwarding switch — the server can be turned off without opening the options. */
async function renderServer() {
  const el = document.getElementById("server");
  const cfg = hasChrome
    ? await chrome.storage.local.get(["remoteEnabled", "remoteEndpoint", "remoteToken"])
    : {};
  const configured = Boolean(cfg.remoteEndpoint && cfg.remoteToken);
  if (!configured) {
    el.textContent = t("srv.unset");
    el.className = "ghost srv unset";
  } else {
    el.textContent = t(cfg.remoteEnabled ? "srv.on" : "srv.off");
    el.className = `ghost srv ${cfg.remoteEnabled ? "on" : "off"}`;
  }
  el.dataset.configured = String(configured);
  el.dataset.enabled = String(Boolean(cfg.remoteEnabled));
  el.title = t("o.title");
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
    [t("s.since"), samples.length ? `${fmtDate(samples[0].ts)} ${fmtTime(samples[0].ts)}` : "—"],
    [t("s.points"), String(samples.length)],
    [t("s.sessions"), String(sessionBlocks.length)],
    [t("s.avgPeak"), avgPeak === null ? "—" : `${avgPeak.toFixed(1)}%`],
    [t("s.maxPeak"), peaks.length ? `${Math.max(...peaks).toFixed(0)}%` : "—"],
    [t("s.over90"), String(peaks.filter((p) => p >= 90).length)],
    [t("s.perDay"), weekPerDay === null ? "—" : t("r.day", { r: weekPerDay.toFixed(1) })],
  ];

  el.innerHTML = rows.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join("");
}

function renderHistory(el, sessionBlocks) {
  const done = sessionBlocks.slice(0, -1).slice(-8).reverse();
  if (done.length === 0) {
    el.innerHTML = `<tr><td>${t("h.empty")}</td></tr>`;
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
  applyDom();
  await renderServer();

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

  // Plans without a 5h window (e.g. Ultra) report no session limit: hide its widgets.
  const hasSession = Boolean(last.session);
  document.getElementById("headline").classList.toggle("hidden", !hasSession);
  document.getElementById("chart-session-block").classList.toggle("hidden", !hasSession);
  if (hasSession) renderHeadline(last.session, curSession);
  renderMode();
  renderCard(document.getElementById("card-weekly"), last.weekly, curWeekly, { perDay: true, windowMs: 7 * DAY });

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

  document.getElementById("info").textContent = t("l.last", { t: fmtTime(last.ts) });
}

/* ----------------------------------------------------------------- Actions */

function toCsv(samples) {
  const head = [
    "timestamp_iso", "timestamp_ms",
    "session_percent", "session_resets_at", "session_severity",
    "weekly_percent", "weekly_resets_at", "weekly_severity",
  ];
  const iso = (x) => (x ? new Date(x).toISOString() : "");
  const rows = samples.map((s) =>
    [
      iso(s.ts), s.ts,
      s.session?.percent ?? "", iso(s.session?.resetsAt), s.session?.severity ?? "",
      s.weekly?.percent ?? "", iso(s.weekly?.resetsAt), s.weekly?.severity ?? "",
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
  if (!res?.ok) document.getElementById("info").textContent = t("e.fetch");
  await render();
  btn.disabled = false;
});

document.getElementById("wipe").addEventListener("click", async () => {
  if (!confirm(t("c.wipe"))) return;
  await clearSamples();
  await render();
});

document.getElementById("settings").addEventListener("click", () => {
  if (hasChrome) chrome.runtime.openOptionsPage();
});

document.getElementById("server").addEventListener("click", async () => {
  const el = document.getElementById("server");
  if (el.dataset.configured !== "true") {
    chrome.runtime.openOptionsPage();
    return;
  }
  const enabled = el.dataset.enabled !== "true";
  await chrome.storage.local.set({ remoteEnabled: enabled });
  await renderServer();
  if (enabled) chrome.runtime.sendMessage({ type: "push-now" }).catch(() => {});
});

/* ------------------------------------------------------------------- Live */

// While the popup is open a new sample would otherwise go unnoticed until the
// next manual open. The worker announces every stored sample; the popup redraws.
if (hasChrome) {
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "sample-added") render();
  });

  // Language or forwarding changed in the options tab -> reflect it immediately.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if ("lang" in changes) initLang().then(render);
    else if ("remoteEnabled" in changes || "remoteEndpoint" in changes || "remoteToken" in changes) {
      renderServer();
    }
  });
}

// Redrawing on the broadcast alone is not enough: between two samples lie five
// minutes, and the countdowns ("resets in 2h 59m") would sit still the whole
// time, which reads as a frozen popup. A short tick keeps them honest and also
// covers the case where the message never arrives.
const LIVE_TICK_MS = 20_000;
setInterval(render, LIVE_TICK_MS);

initLang().then(render);
