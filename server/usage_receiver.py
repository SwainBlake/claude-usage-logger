#!/usr/bin/env python3
"""Receiver for the usage samples sent by the Claude Usage Logger extension.

Two modes:

    usage_receiver.py serve     HTTP service (default, this is what systemd runs)
    usage_receiver.py report    human-readable summary on stdout

Standard library only, no dependencies.

Endpoints
---------
POST /ingest    Body: JSON array of samples. Header: X-Auth-Token.
                Response: {"accepted": n, "duplicates": m, "last_ts": ts}
GET  /latest?source=<name>    Most recent sample of that source.
GET  /samples?source=<name>&since=<epoch_ms>&limit=<n>   Samples from a point in time.
GET  /sources   List of known sources.
GET  /health    {"ok": true, "samples": n, "sources": {...}} — no token required.

    usage_receiver.py report [source]   summary for one or all sources

Storage: one JSONL file per source, one line per sample, ascending by ts.
Samples carry an optional "source" naming the browser they came from. Two
machines writing into one series would interleave windows with different
reset times and make every statistic meaningless, so each source gets its own
file. Samples without a source land in the "default" series.
"""

import json
import os
import re
import sys
import threading
from zoneinfo import ZoneInfo
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

DATA_DIR = os.environ.get("CLAUDE_USAGE_DIR", "/var/lib/claude-usage")
TOKEN_FILE = os.path.join(DATA_DIR, "token")
PORT = int(os.environ.get("CLAUDE_USAGE_PORT", "8787"))
BIND = os.environ.get("CLAUDE_USAGE_BIND", "0.0.0.0")
MAX_BODY = 8 * 1024 * 1024

HOUR_MS = 3600_000
DAY_MS = 24 * HOUR_MS

_lock = threading.Lock()
_seen = {}       # source -> set of known timestamps
_last_ts = {}    # source -> newest timestamp

DEFAULT_SOURCE = "default"


def safe_source(name):
    """Sources become file names, so keep them boring and bounded."""
    if not isinstance(name, str) or not name.strip():
        return DEFAULT_SOURCE
    return re.sub(r"[^A-Za-z0-9._-]", "_", name.strip())[:64] or DEFAULT_SOURCE


def data_file(source):
    # The default series keeps the original name so existing files stay readable.
    if source == DEFAULT_SOURCE:
        return os.path.join(DATA_DIR, "usage.jsonl")
    return os.path.join(DATA_DIR, f"usage-{source}.jsonl")


def known_sources():
    out = []
    if os.path.exists(os.path.join(DATA_DIR, "usage.jsonl")):
        out.append(DEFAULT_SOURCE)
    for name in sorted(os.listdir(DATA_DIR)) if os.path.isdir(DATA_DIR) else []:
        if name.startswith("usage-") and name.endswith(".jsonl"):
            out.append(name[len("usage-"):-len(".jsonl")])
    return out


# --------------------------------------------------------------- Persistence

def load_seen():
    """Read known timestamps at startup so /ingest stays idempotent."""
    for source in known_sources():
        seen, last = set(), 0
        with open(data_file(source), "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    ts = json.loads(line).get("ts")
                except json.JSONDecodeError:
                    continue  # skip a broken line, keep the rest usable
                if isinstance(ts, int):
                    seen.add(ts)
                    last = max(last, ts)
        _seen[source] = seen
        _last_ts[source] = last


def total_samples():
    return sum(len(s) for s in _seen.values())


def read_samples(source=DEFAULT_SOURCE, since=0, limit=None):
    out = []
    path = data_file(source)
    if not os.path.exists(path):
        return out
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                s = json.loads(line)
            except json.JSONDecodeError:
                continue
            if s.get("ts", 0) >= since:
                out.append(s)
    out.sort(key=lambda s: s["ts"])
    return out[-limit:] if limit else out


def valid_sample(s):
    if not isinstance(s, dict) or not isinstance(s.get("ts"), int):
        return False
    if s["ts"] < 1_600_000_000_000 or s["ts"] > 4_000_000_000_000:
        return False  # clearly not a millisecond epoch
    for key in ("session", "weekly"):
        e = s.get(key)
        if e is None:
            continue
        if not isinstance(e, dict) or not isinstance(e.get("percent"), (int, float)):
            return False
    return s.get("session") is not None or s.get("weekly") is not None


def append_samples(samples):
    """Append new samples, split by source. Returns (accepted, duplicates, rejected)."""
    accepted = duplicates = rejected = 0
    by_source = {}
    for s in samples:
        if not valid_sample(s):
            rejected += 1
            continue
        by_source.setdefault(safe_source(s.get("source")), []).append(s)

    with _lock:
        os.makedirs(DATA_DIR, exist_ok=True)
        for source, items in by_source.items():
            seen = _seen.setdefault(source, set())
            with open(data_file(source), "a", encoding="utf-8") as fh:
                for s in items:
                    if s["ts"] in seen:
                        duplicates += 1
                        continue
                    fh.write(json.dumps(s, separators=(",", ":"), sort_keys=True) + "\n")
                    seen.add(s["ts"])
                    _last_ts[source] = max(_last_ts.get(source, 0), s["ts"])
                    accepted += 1
                fh.flush()
                os.fsync(fh.fileno())
    return accepted, duplicates, rejected


def load_token():
    try:
        with open(TOKEN_FILE, "r", encoding="utf-8") as fh:
            return fh.read().strip()
    except FileNotFoundError:
        sys.exit(f"Token file missing: {TOKEN_FILE}")


# -------------------------------------------------------------------- Server

class Handler(BaseHTTPRequestHandler):
    server_version = "ClaudeUsageReceiver/1.0"
    token = ""

    def _send(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self):
        supplied = self.headers.get("X-Auth-Token", "")
        # Constant time is secondary here (LAN, no rate-limit target), but it is
        # cheap enough to take along.
        ok = len(supplied) == len(self.token) and all(
            a == b for a, b in zip(supplied, self.token)
        )
        if not ok:
            self._send(401, {"error": "unauthorized"})
        return ok

    def do_POST(self):
        if urlparse(self.path).path != "/ingest":
            return self._send(404, {"error": "not found"})
        if not self._authorized():
            return

        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            return self._send(413, {"error": "bad body size"})
        try:
            payload = json.loads(self.rfile.read(length))
        except json.JSONDecodeError:
            return self._send(400, {"error": "invalid json"})
        if not isinstance(payload, list):
            return self._send(400, {"error": "expected a json array"})

        accepted, duplicates, rejected = append_samples(payload)
        self.log_message(
            "ingest: %d new, %d duplicate, %d rejected (total %d, sources %s)",
            accepted, duplicates, rejected, total_samples(), ",".join(sorted(_seen)) or "-",
        )
        self._send(200, {
            "accepted": accepted,
            "duplicates": duplicates,
            "rejected": rejected,
            "last_ts": max(_last_ts.values(), default=0),
            "total": total_samples(),
            "sources": {s: len(v) for s, v in sorted(_seen.items())},
        })

    def do_GET(self):
        url = urlparse(self.path)
        q = parse_qs(url.query)
        source = safe_source(q.get("source", [DEFAULT_SOURCE])[0])

        if url.path == "/health":
            return self._send(200, {
                "ok": True,
                "samples": total_samples(),
                "last_ts": max(_last_ts.values(), default=0),
                "sources": {s: len(v) for s, v in sorted(_seen.items())},
            })
        if not self._authorized():
            return
        if url.path == "/sources":
            return self._send(200, sorted(set(known_sources()) | set(_seen)))
        if url.path == "/latest":
            samples = read_samples(source, limit=1)
            return self._send(200, samples[0] if samples else {})
        if url.path == "/samples":
            since = int(q.get("since", ["0"])[0])
            limit = int(q.get("limit", ["0"])[0]) or None
            return self._send(200, read_samples(source, since, limit))
        self._send(404, {"error": "not found"})

    def log_message(self, fmt, *args):
        sys.stdout.write(f"{self.address_string()} - {fmt % args}\n")
        sys.stdout.flush()


def serve():
    load_seen()
    Handler.token = load_token()
    httpd = ThreadingHTTPServer((BIND, PORT), Handler)
    print(f"listening on {BIND}:{PORT}, {total_samples()} samples "
          f"across {len(_seen) or 0} source(s) in {DATA_DIR}", flush=True)
    httpd.serve_forever()


# -------------------------------------------------------------------- Report

def fmt_delta(ms):
    if ms <= 0:
        return "now"
    minutes = round(ms / 60000)
    h, m = divmod(minutes, 60)
    if h >= 24:
        return f"{h // 24}d {h % 24}h"
    return f"{h}h {m}m" if h else f"{m}m"


def block_of(samples, key):
    """Last contiguous block (same resetsAt) for session/weekly."""
    block = []
    reset = None
    for s in samples:
        e = s.get(key)
        if not e:
            continue
        if e.get("resetsAt") != reset:
            block, reset = [], e.get("resetsAt")
        block.append((s["ts"], e.get("percent", 0)))
    return block, reset


def summarize(key, samples, unit_ms, unit_label, window_ms):
    block, reset = block_of(samples, key)
    if not block:
        return "  no data"
    ts, pct = block[-1]
    lines = [f"  current     : {pct:.0f}%"]
    if reset:
        now = int(datetime.now(timezone.utc).timestamp() * 1000)
        at = datetime.fromtimestamp(reset / 1000, timezone.utc)
        local = at.astimezone(ZoneInfo("Europe/Berlin"))  # the host runs on UTC: show both, never a bare clock time
        lines.append(f"  resets      : {fmt_delta(reset - now)} "
                     f"({at.strftime('%d %b %H:%M')} UTC / {local.strftime('%H:%M')} dt)")
    span = block[-1][0] - block[0][0]
    now = int(datetime.now(timezone.utc).timestamp() * 1000)
    rate, basis = None, ""
    if span >= 20 * 60_000:
        rate = (block[-1][1] - block[0][1]) / span
    elif reset:
        # Too little history: use percent / time elapsed since the window opened.
        elapsed = now - (reset - window_ms)
        if 60_000 <= elapsed <= window_ms:
            rate, basis = pct / elapsed, " (since window start, early estimate)"
    if rate is None:
        lines.append("  rate        : not enough data")
    else:
        lines.append(f"  rate        : {rate * unit_ms:.1f}%/{unit_label}{basis}")
        if reset and rate > 0:
            projected = pct + rate * (reset - block[-1][0])
            if projected >= 100:
                lines.append(f"  forecast    : limit reached in ~{fmt_delta((100 - pct) / rate)}")
            else:
                lines.append(f"  forecast    : ~{projected:.0f}% at reset")
    age = int(datetime.now(timezone.utc).timestamp() * 1000) - ts
    if age > 30 * 60_000:
        lines.append(f"  ! last sample is {fmt_delta(age)} old")
    return "\n".join(lines)


def report(only=None):
    sources = [safe_source(only)] if only else known_sources()
    if not sources:
        print("No samples recorded.")
        return
    for i, source in enumerate(sources):
        samples = read_samples(source)
        if i:
            print()
        if not samples:
            print(f"[{source}] No samples recorded.")
            continue
        first = datetime.fromtimestamp(samples[0]["ts"] / 1000)
        print(f"[{source}] Claude usage — {len(samples)} samples "
              f"since {first.strftime('%d %b %Y %H:%M')}\n")
        print("Session (5h)")
        if samples[-1].get("weekly") and not samples[-1].get("session"):
            # The plan has no 5-hour limit (e.g. Ultra): only the weekly limit applies.
            print("  plan        : Ultra (no 5-hour limit): only the weekly limit applies")
        else:
            print(summarize("session", samples, HOUR_MS, "h", 5 * HOUR_MS))
        print("\nWeek (all models)")
        print(summarize("weekly", samples, DAY_MS, "day", 7 * DAY_MS))
        # Per-model weekly limits (e.g. Fable) count separately and are not raised by promotions.
        for model in [x.get("model") for x in samples[-1].get("scoped") or []]:
            series = [{"ts": s["ts"], "limit": next((x for x in s.get("scoped") or [] if x.get("model") == model), None)}
                      for s in samples]
            print(f"\nWeek ({model})")
            print(summarize("limit", series, DAY_MS, "day", 7 * DAY_MS))


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "serve"
    if mode == "serve":
        serve()
    elif mode == "report":
        report(sys.argv[2] if len(sys.argv) > 2 else None)
    else:
        sys.exit(__doc__)
