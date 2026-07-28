const $ = (id) => document.getElementById(id);
const statusEl = $("status");

function say(text, kind = "") {
  statusEl.textContent = text;
  statusEl.className = kind;
}

const fmtTime = (t) => new Date(t).toLocaleString();

/** Request the host permission for the endpoint (only from a user gesture). */
async function ensurePermission(endpoint) {
  let origin;
  try {
    origin = new URL(endpoint).origin + "/*";
  } catch {
    throw new Error("Endpoint is not a valid URL.");
  }
  if (await chrome.permissions.contains({ origins: [origin] })) return;
  const granted = await chrome.permissions.request({ origins: [origin] });
  if (!granted) throw new Error(`Access to ${origin} was not granted.`);
}

async function load() {
  const cfg = await chrome.storage.local.get([
    "remoteEnabled",
    "remoteEndpoint",
    "remoteToken",
  ]);
  $("enabled").checked = Boolean(cfg.remoteEnabled);
  $("endpoint").value = cfg.remoteEndpoint ?? "";
  $("token").value = cfg.remoteToken ?? "";
  await showStatus();
}

async function showStatus() {
  const res = await chrome.runtime.sendMessage({ type: "push-status" }).catch(() => null);
  if (!res?.status) {
    say("Nothing sent yet.");
    return;
  }
  const s = res.status;
  const upTo = res.lastPushedTs ? `\nforwarded up to: ${fmtTime(res.lastPushedTs)}` : "";
  if (s.ok) {
    const total = s.info?.total;
    say(
      `Last success: ${fmtTime(s.at)}\n${s.sent} sample(s) sent` +
        (total ? `, ${total} on the server` : "") +
        upTo,
      "ok"
    );
  } else {
    say(`Last error: ${fmtTime(s.at)}\n${s.error}${upTo}`, "err");
  }
}

$("save").addEventListener("click", async () => {
  const endpoint = $("endpoint").value.trim();
  const token = $("token").value.trim();
  const enabled = $("enabled").checked;

  try {
    if (enabled) {
      if (!endpoint || !token) throw new Error("Endpoint and token are both required.");
      await ensurePermission(endpoint);
    }
    await chrome.storage.local.set({
      remoteEnabled: enabled,
      remoteEndpoint: endpoint,
      remoteToken: token,
    });
    say(enabled ? "Saved, forwarding is on." : "Saved, forwarding is off.", "ok");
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
    say(
      `Reachable. HTTP ${res.status}\n${body.samples} samples on the server` +
        (body.last_ts ? `, last ${fmtTime(body.last_ts)}` : ""),
      "ok"
    );
  } catch (e) {
    say(`Not reachable: ${e.message}`, "err");
  }
});

$("pushnow").addEventListener("click", async () => {
  say("sending …");
  const res = await chrome.runtime.sendMessage({ type: "push-now" }).catch(() => null);
  if (res?.skipped) say("Forwarding is not enabled.", "err");
  else await showStatus();
});

$("resend").addEventListener("click", async () => {
  if (!confirm("Send the entire history to the server again?")) return;
  await chrome.runtime.sendMessage({ type: "push-reset" });
  await chrome.runtime.sendMessage({ type: "push-now" });
  await showStatus();
});

load();
