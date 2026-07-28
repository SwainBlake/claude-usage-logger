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
GET  /latest    Most recent sample as JSON.
GET  /samples?since=<epoch_ms>&limit=<n>   Samples from a point in time.
GET  /health    {"ok": true, "samples": n} — no token required.

Storage: JSONL, one line per sample, ascending by ts.
"""

import json
import os
import sys
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

DATA_DIR = os.environ.get("CLAUDE_USAGE_DIR", "/var/lib/claude-usage")
DATA_FILE = os.path.join(DATA_DIR, "usage.jsonl")
TOKEN_FILE = os.path.join(DATA_DIR, "token")
PORT = int(os.environ.get("CLAUDE_USAGE_PORT", "8787"))
BIND = os.environ.get("CLAUDE_USAGE_BIND", "0.0.0.0")
MAX_BODY = 8 * 1024 * 1024

HOUR_MS = 3600_000
DAY_MS = 24 * HOUR_MS

_lock = threading.Lock()
_seen = set()
_last_ts = 0


# --------------------------------------------------------------- Persistence

def load_seen():
    """Read known timestamps at startup so /ingest stays idempotent."""
    global _last_ts
    if not os.path.exists(DATA_FILE):
        return
    with open(DATA_FILE, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                ts = json.loads(line).get("ts")
            except json.JSONDecodeError:
                continue  # skip a broken line, keep the rest usable
            if isinstance(ts, int):
                _seen.add(ts)
                _last_ts = max(_last_ts, ts)


def read_samples(since=0, limit=None):
    out = []
    if not os.path.exists(DATA_FILE):
        return out
    with open(DATA_FILE, "r", encoding="utf-8") as fh:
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
    """Append new samples. Returns (accepted, duplicates, rejected)."""
    global _last_ts
    accepted = duplicates = rejected = 0
    with _lock:
        os.makedirs(DATA_DIR, exist_ok=True)
        with open(DATA_FILE, "a", encoding="utf-8") as fh:
            for s in samples:
                if not valid_sample(s):
                    rejected += 1
                    continue
                if s["ts"] in _seen:
                    duplicates += 1
                    continue
                fh.write(json.dumps(s, separators=(",", ":"), sort_keys=True) + "\n")
                _seen.add(s["ts"])
                _last_ts = max(_last_ts, s["ts"])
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
            "ingest: %d new, %d duplicate, %d rejected (total %d)",
            accepted, duplicates, rejected, len(_seen),
        )
        self._send(200, {
            "accepted": accepted,
            "duplicates": duplicates,
            "rejected": rejected,
            "last_ts": _last_ts,
            "total": len(_seen),
        })

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/health":
            return self._send(200, {"ok": True, "samples": len(_seen), "last_ts": _last_ts})
        if not self._authorized():
            return
        if url.path == "/latest":
            samples = read_samples(limit=1)
            return self._send(200, samples[0] if samples else {})
        if url.path == "/samples":
            q = parse_qs(url.query)
            since = int(q.get("since", ["0"])[0])
            limit = int(q.get("limit", ["0"])[0]) or None
            return self._send(200, read_samples(since, limit))
        self._send(404, {"error": "not found"})

    def log_message(self, fmt, *args):
        sys.stdout.write(f"{self.address_string()} - {fmt % args}\n")
        sys.stdout.flush()


def serve():
    load_seen()
    Handler.token = load_token()
    httpd = ThreadingHTTPServer((BIND, PORT), Handler)
    print(f"listening on {BIND}:{PORT}, {len(_seen)} samples in {DATA_FILE}", flush=True)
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


def summarize(key, samples, unit_ms, unit_label):
    block, reset = block_of(samples, key)
    if not block:
        return "  no data"
    ts, pct = block[-1]
    lines = [f"  current     : {pct:.0f}%"]
    if reset:
        now = int(datetime.now(timezone.utc).timestamp() * 1000)
        lines.append(f"  resets      : {fmt_delta(reset - now)} "
                     f"({datetime.fromtimestamp(reset / 1000).strftime('%d %b %H:%M')})")
    span = block[-1][0] - block[0][0]
    if span >= 20 * 60_000:
        rate = (block[-1][1] - block[0][1]) / span
        lines.append(f"  rate        : {rate * unit_ms:.1f}%/{unit_label}")
        if reset and rate > 0:
            projected = pct + rate * (reset - block[-1][0])
            if projected >= 100:
                lines.append(f"  forecast    : limit reached in ~{fmt_delta((100 - pct) / rate)}")
            else:
                lines.append(f"  forecast    : ~{projected:.0f}% at reset")
    else:
        lines.append("  rate        : not enough data (< 20 min)")
    age = int(datetime.now(timezone.utc).timestamp() * 1000) - ts
    if age > 30 * 60_000:
        lines.append(f"  ! last sample is {fmt_delta(age)} old")
    return "\n".join(lines)


def report():
    samples = read_samples()
    if not samples:
        print("No samples recorded.")
        return
    first = datetime.fromtimestamp(samples[0]["ts"] / 1000)
    print(f"Claude usage — {len(samples)} samples since {first.strftime('%d %b %Y %H:%M')}\n")
    print("Session (5h)")
    print(summarize("session", samples, HOUR_MS, "h"))
    print("\nWeek (all models)")
    print(summarize("weekly", samples, DAY_MS, "day"))


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "serve"
    if mode == "serve":
        serve()
    elif mode == "report":
        report()
    else:
        sys.exit(__doc__)
