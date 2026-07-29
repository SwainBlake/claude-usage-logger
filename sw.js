import { addSample, getLastSample, getSamples, getMeta, setMeta } from "./db.js";
import { normalize, selectPending, snapWindow } from "./usage.js";
import { drawIcon, SESSION_ORANGE } from "./icon.js";
import { initLang, getLang, t as tr } from "./i18n.js";

const MIN_SAMPLE_GAP_MS = 30 * 1000;
const POLL_ALARM = "poll";
const POLL_MINUTES = 5;

// Thresholds that trigger one notification per limit window.
const THRESHOLDS = {
  session: [80, 95],
  weekly: [70, 90],
};

async function updateBadge(sample) {
  const s = sample?.session?.percent ?? 0;
  const w = sample?.weekly?.percent ?? 0;

  // The badge shows the 5-hour limit — that is the one you hit first in practice.
  await chrome.action.setBadgeText({ text: sample ? `${Math.round(s)}%` : "" });
  await chrome.action.setBadgeBackgroundColor({ color: SESSION_ORANGE });
  await chrome.action.setBadgeTextColor?.({ color: "#1a1a19" });

  try {
    await chrome.action.setIcon({
      imageData: { 16: drawIcon(16, s, w), 32: drawIcon(32, s, w) },
    });
  } catch {
    // No OffscreenCanvas -> keep the static icon from the manifest.
  }

  await chrome.action.setTitle({
    title: sample
      ? tr("tip.both", { s: Math.round(s), w: Math.round(w) })
      : tr("tip.none"),
  });
}

/**
 * Window key: changes as soon as a new limit window starts. Snapped to the minute,
 * otherwise the jitter in resets_at would produce a fresh key per sample and the
 * same threshold notification would fire over and over.
 */
function blockKey(prefix, entry) {
  return `${prefix}:${snapWindow(entry?.resetsAt) ?? "none"}`;
}

async function maybeNotify(kind, entry, label) {
  if (!entry) return;
  const key = blockKey(kind, entry);
  const state = (await getMeta(`notified:${key}`)) ?? [];
  const due = THRESHOLDS[kind].filter(
    (t) => entry.percent >= t && !state.includes(t)
  );
  if (due.length === 0) return;

  const highest = Math.max(...due);
  const resets = entry.resetsAt
    ? new Date(entry.resetsAt).toLocaleString(getLang(), {
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : tr("nf.unknown");

  chrome.notifications.create(`${key}:${highest}`, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/128.png"),
    title: tr("nf.title", { label, p: Math.round(entry.percent) }),
    message: tr("nf.body", { t: highest, r: resets }),
  });

  await setMeta(`notified:${key}`, [...state, ...due]);
}

/* ------------------------------------------------------------ Data fetching */

/**
 * Fetch usage straight from the service worker.
 *
 * Whether this works depends on Chrome attaching the claude.ai session cookies to
 * an extension request that holds a host permission. If it does not, the response
 * is 401/403 and the caller falls back to a content script. The outcome is kept in
 * `meta.pollMode` so the popup can show which path is in use.
 */
async function fetchUsageDirect() {
  const stored = await chrome.storage.local.get("orgId");
  let org = stored.orgId;

  if (!org) {
    const res = await fetch("https://claude.ai/api/organizations", {
      credentials: "include",
    });
    if (!res.ok) return { ok: false, status: res.status };
    const orgs = await res.json();
    org = (orgs.find((o) => o.capabilities?.includes("chat")) ?? orgs[0])?.uuid;
    if (!org) return { ok: false, status: 0 };
    await chrome.storage.local.set({ orgId: org });
  }

  const res = await fetch(`https://claude.ai/api/organizations/${org}/usage`, {
    credentials: "include",
  });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      await chrome.storage.local.remove("orgId"); // possibly a stale organization
    }
    return { ok: false, status: res.status };
  }
  return { ok: true, data: await res.json() };
}

/** Obtain a sample: try directly first, otherwise go through a claude.ai tab. */
async function collectSample() {
  let direct;
  try {
    direct = await fetchUsageDirect();
  } catch (e) {
    direct = { ok: false, error: String(e) };
  }

  if (direct.ok) {
    await setMeta("pollMode", "serviceworker");
    await handleSample({ ts: Date.now(), data: direct.data });
    return "serviceworker";
  }

  const viaTab = await pollActiveTabs();
  await setMeta("pollMode", viaTab ? "tab" : "none");
  return viaTab ? "tab" : "none";
}

async function handleSample(msg) {
  const sample = normalize(msg.data, msg.ts ?? Date.now());
  if (!sample) return;

  // Supplied by the content script: saves the worker a trip to /api/organizations
  // when it is allowed to poll on its own.
  if (msg.orgId) await chrome.storage.local.set({ orgId: msg.orgId });

  // Multiple open claude.ai tabs poll independently -> drop duplicates.
  const last = await getLastSample();
  if (last && sample.ts - last.ts < MIN_SAMPLE_GAP_MS) return;

  await addSample(sample);
  await updateBadge(sample);

  // Tell an open popup to redraw. Fails harmlessly when no popup is listening.
  chrome.runtime.sendMessage({ type: "sample-added", ts: sample.ts }).catch(() => {});
  await maybeNotify("session", sample.session, tr("nf.session"));
  await maybeNotify("weekly", sample.weekly, tr("nf.weekly"));
  await pushPending();
}

/* -------------------------------------------------------- Remote forwarding */

const PUSH_BATCH = 500;
const PUSH_MAX_ROUNDS = 20; // cap for catching up after a long offline stretch

async function remoteConfig() {
  const cfg = await chrome.storage.local.get([
    "remoteEnabled",
    "remoteEndpoint",
    "remoteToken",
    "remoteSource",
  ]);
  if (!cfg.remoteEnabled || !cfg.remoteEndpoint || !cfg.remoteToken) return null;
  return cfg;
}

/**
 * Send every sample that has not been forwarded yet.
 * `lastPushedTs` only advances after a successful response — if the request fails,
 * the same batch is retried next time. The receiver deduplicates by `ts`, so
 * sending a sample twice does no harm.
 */
async function pushPending() {
  const cfg = await remoteConfig();
  if (!cfg) return { skipped: true };

  let sent = 0;
  for (let round = 0; round < PUSH_MAX_ROUNDS; round++) {
    const lastPushed = (await getMeta("lastPushedTs")) ?? 0;
    const batch = selectPending(await getSamples(lastPushed + 1), lastPushed, PUSH_BATCH);
    if (batch.length === 0) break;

    try {
      const res = await fetch(cfg.remoteEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Auth-Token": cfg.remoteToken },
        // The receiver keeps one series per source — without it two browsers
        // would interleave into a single, meaningless timeline.
        body: JSON.stringify(
          cfg.remoteSource ? batch.map((s) => ({ ...s, source: cfg.remoteSource })) : batch
        ),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const info = await res.json().catch(() => ({}));
      await setMeta("lastPushedTs", batch[batch.length - 1].ts);
      sent += batch.length;
      await setMeta("pushStatus", { ok: true, at: Date.now(), sent, info });
    } catch (e) {
      await setMeta("pushStatus", { ok: false, at: Date.now(), sent, error: String(e) });
      return { ok: false, sent, error: String(e) };
    }
    if (batch.length < PUSH_BATCH) break;
  }
  return { ok: true, sent };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "usage-sample") {
    handleSample(msg).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === "poll-now") {
    collectSample().then((mode) => sendResponse({ ok: mode !== "none", mode }));
    return true;
  }
  if (msg?.type === "push-now") {
    pushPending().then(sendResponse);
    return true;
  }
  if (msg?.type === "push-status") {
    Promise.all([getMeta("pushStatus"), getMeta("lastPushedTs")]).then(
      ([status, lastPushedTs]) => sendResponse({ status, lastPushedTs })
    );
    return true;
  }
  if (msg?.type === "push-reset") {
    // Forces a full re-send of the entire history.
    setMeta("lastPushedTs", 0).then(() => sendResponse({ ok: true }));
    return true;
  }
});

/** Fallback path: ask a content script in an open claude.ai tab to do the fetch. */
async function pollActiveTabs() {
  const tabs = await chrome.tabs.query({ url: "https://claude.ai/*" });
  for (const tab of tabs) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "poll-now" });
      return true;
    } catch {
      // No content script in this tab (yet) -> try the next one.
    }
  }
  return false;
}

// Restore the badge from the last sample after the service worker restarts.
async function restoreBadge() {
  await updateBadge(await getLastSample());
}

/** The alarm is the clock — it fires regardless of open tabs. */
async function ensureAlarm() {
  const existing = await chrome.alarms.get(POLL_ALARM);
  // Do not recreate blindly: that would reset the schedule on every worker start.
  if (!existing) chrome.alarms.create(POLL_ALARM, { periodInMinutes: POLL_MINUTES });
}

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  restoreBadge();
  collectSample();
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(POLL_ALARM, { periodInMinutes: POLL_MINUTES });
  restoreBadge();
  collectSample();
});

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== POLL_ALARM) return;
  collectSample()
    .then(restoreBadge)
    .then(pushPending); // catch up on samples left over while the server was down
});

initLang().then(() => {
  ensureAlarm();
  restoreBadge();
});
