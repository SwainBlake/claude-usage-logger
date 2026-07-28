// Runs on claude.ai in the ISOLATED world.
//
// This is the fallback path. The cadence comes from the service worker
// (chrome.alarms), which runs even when no tab is open or the tab is frozen. This
// script only fetches on load, on request, and when the tab becomes visible.

const MIN_GAP_MS = 30 * 1000; // guard against a poll storm on tab switching

let orgId = null;
let lastPoll = 0;
let alive = true;

async function getOrgId() {
  if (orgId) return orgId;
  const res = await fetch("/api/organizations", { credentials: "same-origin" });
  if (!res.ok) throw new Error(`organizations: HTTP ${res.status}`);
  const orgs = await res.json();
  if (!Array.isArray(orgs) || orgs.length === 0) throw new Error("no organization");
  const org = orgs.find((o) => o.capabilities?.includes("chat")) ?? orgs[0];
  orgId = org.uuid;
  return orgId;
}

async function poll(force = false) {
  if (!alive) return;
  const now = Date.now();
  if (!force && now - lastPoll < MIN_GAP_MS) return;
  lastPoll = now;

  let data;
  try {
    const org = await getOrgId();
    const res = await fetch(`/api/organizations/${org}/usage`, {
      credentials: "same-origin",
    });
    if (!res.ok) {
      // Signed out or organization changed -> re-resolve the uuid.
      if (res.status === 401 || res.status === 403 || res.status === 404) orgId = null;
      return;
    }
    data = await res.json();
  } catch {
    return; // offline, signed out, network error -> silent skip
  }

  try {
    // Pass orgId along: it saves the service worker a trip to /api/organizations
    // when it is allowed to poll on its own.
    chrome.runtime.sendMessage({ type: "usage-sample", ts: Date.now(), data, orgId });
  } catch {
    alive = false; // "Extension context invalidated" after reloading the extension
  }
}

function start() {
  poll(true);

  // Catch up when returning to the tab (throttled by MIN_GAP_MS).
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") poll();
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "poll-now") {
      poll(true).then(() => sendResponse({ ok: true }));
      return true;
    }
  });
}

start();
