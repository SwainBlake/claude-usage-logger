import { initLang, applyDom, setLang, getLang, t, LANGS } from "./i18n.js";

const $ = (id) => document.getElementById(id);
const statusEl = $("status");

function say(text, kind = "") {
  statusEl.textContent = text;
  statusEl.className = kind;
}

const fmtTime = (x) => new Date(x).toLocaleString();

/** Request the host permission for the endpoint (only from a user gesture). */
async function ensurePermission(endpoint) {
  let origin;
  try {
    origin = new URL(endpoint).origin + "/*";
  } catch {
    throw new Error(t("st.badUrl"));
  }
  if (await chrome.permissions.contains({ origins: [origin] })) return;
  const granted = await chrome.permissions.request({ origins: [origin] });
  if (!granted) throw new Error(t("st.noPerm", { o: origin }));
}

function fillLanguages() {
  const sel = $("lang");
  sel.innerHTML = LANGS.map(
    ([code, name]) => `<option value="${code}">${name}</option>`
  ).join("");
  sel.value = getLang();
}

async function load() {
  const cfg = await chrome.storage.local.get([
    "remoteEnabled",
    "remoteEndpoint",
    "remoteToken",
    "remoteSource",
  ]);
  $("enabled").checked = Boolean(cfg.remoteEnabled);
  $("endpoint").value = cfg.remoteEndpoint ?? "";
  $("token").value = cfg.remoteToken ?? "";
  $("source").value = cfg.remoteSource ?? "";
  await showStatus();
}

async function showStatus() {
  const res = await chrome.runtime.sendMessage({ type: "push-status" }).catch(() => null);
  if (!res?.status) {
    say(t("st.nothing"));
    return;
  }
  const s = res.status;
  const upTo = res.lastPushedTs ? `\n${t("st.upTo", { t: fmtTime(res.lastPushedTs) })}` : "";
  if (s.ok) {
    say(t("st.ok", { t: fmtTime(s.at), n: s.sent }) + upTo, "ok");
  } else {
    say(t("st.err", { t: fmtTime(s.at), e: s.error }) + upTo, "err");
  }
}

$("lang").addEventListener("change", async (e) => {
  await setLang(e.target.value);
  applyDom();
  await showStatus();
});

$("save").addEventListener("click", async () => {
  const endpoint = $("endpoint").value.trim();
  const token = $("token").value.trim();
  const source = $("source").value.trim();
  const enabled = $("enabled").checked;

  try {
    if (enabled) {
      if (!endpoint || !token) throw new Error(t("st.needBoth"));
      await ensurePermission(endpoint);
    }
    await chrome.storage.local.set({
      remoteEnabled: enabled,
      remoteEndpoint: endpoint,
      remoteToken: token,
      remoteSource: source,
    });
    say(t(enabled ? "st.savedOn" : "st.savedOff"), "ok");
  } catch (e) {
    say(e.message, "err");
  }
});

$("test").addEventListener("click", async () => {
  const endpoint = $("endpoint").value.trim();
  try {
    await ensurePermission(endpoint);
    // /health needs no token and proves host, port and service are right.
    const url = new URL(endpoint);
    url.pathname = "/health";
    url.search = "";
    const res = await fetch(url.toString());
    const body = await res.json();
    say(t("st.reach", { s: res.status, n: body.samples }), "ok");
  } catch (e) {
    say(t("st.noReach", { e: e.message }), "err");
  }
});

$("pushnow").addEventListener("click", async () => {
  say(t("st.sending"));
  const res = await chrome.runtime.sendMessage({ type: "push-now" }).catch(() => null);
  if (res?.skipped) say(t("st.notEnabled"), "err");
  else await showStatus();
});

$("resend").addEventListener("click", async () => {
  if (!confirm(t("c.resend"))) return;
  await chrome.runtime.sendMessage({ type: "push-reset" });
  await chrome.runtime.sendMessage({ type: "push-now" });
  await showStatus();
});

// The status line used to freeze at whatever it said when the page was opened,
// which makes a perfectly healthy 5-minute cadence look like it stopped.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "sample-added") showStatus();
});

// Same reason as in the popup: without a tick the line looks stuck between sends.
setInterval(showStatus, 20_000);

initLang().then(() => {
  fillLanguages();
  applyDom();
  return load();
});
