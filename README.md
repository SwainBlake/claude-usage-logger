# Claude Usage Logger

Chrome extension (MV3) that records the claude.ai plan limits — **session (5h)** and
**week (all models)** — and turns them into statistics.

> **What the actual value here is.** The code is small and quick to rebuild. The time
> went into the findings about an undocumented API: which endpoint it is, how the
> response is really shaped, and which obvious assumptions are wrong. All of that is
> written out below — the extension is the proof that it holds. If you are building
> something in this direction, this saves you the dead ends.
>
> As of July 2026, undocumented internal API, **no maintenance promise**.

## The four dead ends

If this is all you came for:

1. **The endpoint is `/api/organizations/<org>/usage`.** Not `/usage_limits`,
   `/plan_usage`, `/settings/usage` or `/api/usage` — those all return 404.
2. **`limits[]` is authoritative**, not the obvious top-level `five_hour`/`seven_day`
   fields (legacy duplicates). About a dozen further top-level keys are codenames for
   inactive buckets and sit at `null`.
3. **There are no `anthropic-ratelimit-*` headers** on the response. Passively reading
   headers does not work; you have to poll.
4. **Chrome does attach the session cookies to service worker requests** as long as the
   extension holds a host permission for the domain — contrary to the common assumption
   that `SameSite=Lax` prevents it. Believe the assumption and you build the
   tab-dependent variant, which silently stops the moment Chrome freezes the tab.
   Verified on Chrome 148.

And one trap that is not about the API but cost a debugging round anyway:

5. **`resets_at` jitters below the second.** Three consecutive calls inside the same
   limit window report `00:40:00.440327`, `00:40:00.593192`, `00:40:01.005567` — the
   fractional part follows the request time. Compare it strictly and every sample looks
   like a new window: no curves, no burn rate, no forecast, and threshold notifications
   fire over and over. Snap it to the minute (see `snapWindow` in `usage.js`).

## Origin

Built in a single session with [Claude Code](https://claude.com/claude-code) (Opus 5) on
28/29 July 2026 — prompted together, not hand-typed. The endpoint and response schema
were determined live in the browser devtools, and the cookie question in point 4 was
settled by measuring instead of assuming. The tests (21 logic, 20 service worker,
16 receiver) came out of the same session and pass.

What that means for you: the code is tested, but it is also the result of one evening.
If something looks off, you are probably right.

## Installation

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. **Load unpacked** and pick this folder
4. Sign in to claude.ai — recording starts within 5 minutes

The badge on the extension icon shows the 5-hour value; the tooltip shows both.

## What it does

- A `chrome.alarms` tick in the service worker fetches
  `GET /api/organizations/<org>/usage` every 5 minutes. The alarm fires regardless of
  open tabs.
- The worker normalizes, writes to IndexedDB, updates badge and icon, and sends
  notifications at session ≥ 80/95% and week ≥ 70/90% (once per window).
- The popup shows the 5-hour limit up front, plus the weekly value, burn rate, forecast
  until reset, history curves, usage by time of day, session history and CSV export.

**Language:** popup and options are translated into 20 languages, selectable in the
options. The default is English regardless of browser locale — `chrome.i18n` was not
used because it follows the browser and cannot be overridden by the user. Arabic
renders right-to-left. Tests fail if any language is missing a key or drops a
`{placeholder}`.

**Live popup:** the popup redraws when a new sample is stored (the worker broadcasts
each one) and additionally on a 20-second tick, so the reset countdowns keep moving.
Without the tick the popup looks frozen between samples, because five minutes pass
between them. The options page refreshes its send status the same way.

**Settings** live behind the gear icon in the popup header — language and forwarding
both. The chip in the footer only toggles forwarding on and off.

**Toolbar display:** the icon shows two bars — the 5-hour limit on top in orange, the
weekly limit below it, colored green/amber/red by utilization. Both sit in the upper half
because Chrome covers the lower half with the badge.

## Two fetch paths, with automatic fallback

1. **direct** — the service worker calls the API itself. No open tab required.
2. **via tab** — if 1 fails with 401/403, the worker asks a content script in an open
   claude.ai tab to do the fetch same-origin.

On Chrome 148 path 1 works, so recording runs without an open claude.ai tab. Path 2
stays in place in case Chrome changes that later.

Which path is active is shown at the top of the popup next to the title (`direct` /
`via tab` / `no fetch`, with an explanation in the tooltip) and stored in
`meta.pollMode`. In tab mode the rule is: no open, non-frozen claude.ai tab, no logging.

## Forwarding to a server

Optionally the extension sends every sample to an endpoint of your own, so other systems
(for example a Claude Code session on that server) can use the numbers.

**Set up the server** (`server/`):

```bash
sudo ./install.sh
```

This installs `/opt/claude-usage/usage_receiver.py`, creates `/var/lib/claude-usage/`
with a random token and a systemd unit, starts the service on port 8787 and prints token
and endpoint. Without root: `./install.sh --user` (systemd --user, data in your home).

**Configure the extension:** `chrome://extensions` → Details → *Extension options*. Enter
the endpoint (`http://<server>:8787/ingest`) and token, tick the box, save. Chrome will
ask for the host permission — without it nothing can be sent. *Test connection* checks
`/health` without a token.

Sending happens after every new sample. The history recorded so far is backfilled on the
first success (in batches of 500). If sending fails, `lastPushedTs` stays put and the
same batch is retried later — the receiver deduplicates by `ts`, so sending twice is
harmless. Local data is kept either way; forwarding is a copy, not a move.

**One series per machine.** Set a device name in the options and it travels with every
sample. The receiver keeps one file per source (`usage-<name>.jsonl`, plus `usage.jsonl`
for samples without a name). Without this, two browsers pushing to the same endpoint
interleave into a single series with conflicting reset windows, and every statistic
derived from it is meaningless. Source names are sanitised before they touch the
filesystem.

Forwarding can be switched on and off straight from the popup footer, without opening
the options.

**Receiver API:**

| Route | Purpose |
| --- | --- |
| `POST /ingest` | JSON array of samples, header `X-Auth-Token` |
| `GET /latest` | most recent sample |
| `GET /samples?since=<epoch_ms>&limit=<n>` | time series |
| `GET /sources` | list of known sources |
| `GET /health` | status check without a token, includes per-source counts |

**For the consuming session:**

```bash
python3 /opt/claude-usage/usage_receiver.py report            # every source
python3 /opt/claude-usage/usage_receiver.py report laptop-a   # just one
```

prints current percentages, reset times, burn rate and forecast as text. Raw data lives
as JSONL in `/var/lib/claude-usage/usage.jsonl`, one line per sample. See
[docs/claude-code.md](docs/claude-code.md) for the details a consuming agent needs.

The service is meant for a trusted LAN: HTTP, token in a header, no encryption. Do not
expose it to the open internet.

## Data format

`GET /api/organizations/<org>/usage` returns, among other things:

```json
{
  "limits": [
    { "kind": "session",       "group": "session", "percent": 10, "severity": "normal",
      "resets_at": "2026-07-29T00:40:00+00:00", "scope": null, "is_active": false },
    { "kind": "weekly_all",    "group": "weekly",  "percent": 52, "severity": "normal",
      "resets_at": "2026-07-30T17:00:00+00:00", "scope": null, "is_active": true },
    { "kind": "weekly_scoped", "group": "weekly",  "percent": 0,  "severity": "normal",
      "resets_at": null,
      "scope": { "model": { "id": null, "display_name": "Fable" }, "surface": null },
      "is_active": false }
  ],
  "five_hour": { "utilization": 10.0, "resets_at": "…", "limit_dollars": null },
  "seven_day": { "utilization": 52.0, "resets_at": "…" },
  "extra_usage": { "is_enabled": false }
}
```

`limits[]` is what the settings UI renders. `five_hour`/`seven_day` are legacy duplicates
(used as a fallback here). Every other top-level key (`tangelo`, `iguana_necktie`,
`nimbus_quill`, `cinder_cove`, `amber_ladder`, `omelette_promotional`, `seven_day_opus`,
`seven_day_sonnet`, `seven_day_cowork`, `seven_day_oauth_apps`, `seven_day_omelette`) is
a codename for an inactive bucket and sits at `null`.

**Percentages, not tokens.** `limit_dollars`/`used_dollars` stay `null` while usage
credits are disabled.

## Storage

IndexedDB `claude-usage`, store `samples` (keyPath `ts`). 288 samples/day, roughly
20 MB/year — `unlimitedStorage` is set in the manifest. *Delete* in the popup wipes
everything.

## Tests

Three layers:

```bash
python3 server/test_receiver.py     # receiver, 16 tests against the real service
node --test test/                   # pure logic, if you have Node
python3 -m http.server 8765         # for the browser tests
```

Then in the browser:

| URL | Covers |
| --- | --- |
| `/test/runner.html` | `usage.js` + `icon.js` — runs the same `test/usage.test.mjs` |
| `/test/sw-smoke.html` | the real `sw.js` against a fake `chrome` — wiring, alarm, fetch with fallback, badge/icon, notifications |
| `/test/seed.html` | fills IndexedDB with synthetic samples (`?mode=tab` sets the displayed fetch mode) |
| `/popup.html` | popup rendering against the seeded data |

The icon and service worker tests need a canvas and a `chrome` object, so they only run
in the browser, not under `node --test`.

Two things that will bite you:

- **`python3 -m http.server` caches.** Chrome will happily serve a stale ES module and
  you will debug a bug you already fixed. Hard-reload, or serve with
  `Cache-Control: no-store`.
- Imports in `test/usage.test.mjs` must stay on **one line** — `runner.html` strips
  import statements line by line.

Afterwards clean up the test database. It lives on `localhost:8765` and is separate from
the real extension database:

```javascript
indexedDB.deleteDatabase("claude-usage")
```

## Forking / reuse

The repo contains no secrets — `install.sh` generates the token at install time and
stores it outside the repo. `*.jsonl` and `token` are gitignored in case you test
locally. The endpoint is configured at runtime in the extension options, not in code.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | MV3 manifest |
| `content.js` | fetch inside the tab (fallback path), same-origin |
| `sw.js` | cadence, fetching, storage, badge/icon, notifications, forwarding |
| `usage.js` | pure logic: normalize, blocks, rate, forecast, histogram, push selection |
| `icon.js` | draws the toolbar icon (two bars) |
| `i18n.js` | translations for 20 languages, `{placeholder}` substitution, RTL |
| `db.js` | IndexedDB wrapper |
| `popup.html/.css/.js` | statistics UI, canvas charts, CSV export |
| `options.html/.js` | forwarding settings (endpoint, token) |
| `server/usage_receiver.py` | receiver: HTTP service + `report` mode, stdlib only |
| `server/install.sh` | install as a systemd service (system or --user) |
| `server/test_receiver.py` | integration test against the real service |
| `docs/claude-code.md` | guide for Claude Code sessions consuming the data |
| `docs/session-prompt.md` | ready-made context block for sessions that plan around the limits |
| `test/` | unit tests, browser runner, seed page, service worker smoke test |

## License

MIT — see [LICENSE](LICENSE).
