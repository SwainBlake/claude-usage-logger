#!/usr/bin/env python3
"""Integration test for usage_receiver.py — starts the real service on a free port
with temporary storage and talks to it over HTTP.

    python3 server/test_receiver.py
"""

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "usage_receiver.py")

passed = failed = 0


def check(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"PASS — {name}")
    else:
        failed += 1
        print(f"FAIL — {name} {detail}")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def request(url, method="GET", body=None, token=None):
    req = urllib.request.Request(url, method=method)
    if token is not None:
        req.add_header("X-Auth-Token", token)
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, data, timeout=5) as res:
            return res.status, json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def sample(ts, session_pct, weekly_pct, source=None):
    s = {
        "ts": ts,
        "session": {"percent": session_pct, "resetsAt": 1785300000000,
                    "severity": "normal", "isActive": False},
        "weekly": {"percent": weekly_pct, "resetsAt": 1785400000000,
                   "severity": "normal", "isActive": True},
        "scoped": [{"model": "Fable", "percent": 0, "resetsAt": None}],
    }
    if source:
        s["source"] = source
    return s


def main():
    tmp = tempfile.mkdtemp(prefix="usage-recv-test-")
    token = "test-token-1234567890"
    with open(os.path.join(tmp, "token"), "w") as fh:
        fh.write(token + "\n")

    port = free_port()
    env = {**os.environ, "CLAUDE_USAGE_DIR": tmp,
           "CLAUDE_USAGE_PORT": str(port), "CLAUDE_USAGE_BIND": "127.0.0.1"}
    proc = subprocess.Popen([sys.executable, SCRIPT, "serve"], env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    base = f"http://127.0.0.1:{port}"
    try:
        for _ in range(50):  # wait for the listener
            try:
                request(base + "/health")
                break
            except Exception:
                time.sleep(0.1)
        else:
            raise RuntimeError("service did not come up")

        base_ts = 1785200000000

        code, body = request(base + "/health")
        check("health is reachable without a token", code == 200 and body["samples"] == 0, body)

        code, _ = request(base + "/ingest", "POST", [sample(base_ts, 10, 52)], token="wrong")
        check("a wrong token is rejected", code == 401, code)

        code, _ = request(base + "/latest", token=None)
        check("GET without a token is rejected", code == 401, code)

        batch = [sample(base_ts + i * 300_000, i, 50 + i) for i in range(5)]
        code, body = request(base + "/ingest", "POST", batch, token=token)
        check("a batch is accepted", code == 200 and body["accepted"] == 5, body)

        code, body = request(base + "/ingest", "POST", batch, token=token)
        check("resending deduplicates", body["accepted"] == 0 and body["duplicates"] == 5, body)

        overlap = batch[3:] + [sample(base_ts + 5 * 300_000, 9, 55)]
        code, body = request(base + "/ingest", "POST", overlap, token=token)
        check("an overlapping batch only takes the new part", body["accepted"] == 1 and body["duplicates"] == 2, body)

        bad = [{"ts": "not-a-number"}, {"ts": 5}, {"foo": 1},
               {"ts": base_ts + 999, "session": {"percent": "lots"}}]
        code, body = request(base + "/ingest", "POST", bad, token=token)
        check("broken samples are rejected", body["accepted"] == 0 and body["rejected"] == 4, body)

        code, body = request(base + "/ingest", "POST", {"not": "an array"}, token=token)
        check("a non-array body is refused", code == 400, (code, body))

        code, body = request(base + "/latest", token=token)
        check("latest returns the most recent sample", body["ts"] == base_ts + 5 * 300_000, body)

        code, body = request(base + f"/samples?since={base_ts + 3 * 300_000}", token=token)
        check("samples?since filters", len(body) == 3, len(body))

        code, body = request(base + "/samples?limit=2", token=token)
        check("samples?limit caps the result", len(body) == 2, len(body))

        # --- separation by source ------------------------------------------
        mine = [sample(base_ts + i * 300_000, 5, 40, source="laptop-a") for i in range(3)]
        theirs = [sample(base_ts + i * 300_000, 90, 95, source="laptop-b") for i in range(3)]
        code, body = request(base + "/ingest", "POST", mine + theirs, token=token)
        check("samples from two sources are all accepted", body["accepted"] == 6, body)
        check("counts are reported per source",
              body["sources"].get("laptop-a") == 3 and body["sources"].get("laptop-b") == 3,
              body.get("sources"))
        check("colliding timestamps across sources are not dropped",
              body["duplicates"] == 0, body)

        for src, pct in (("laptop-a", 5), ("laptop-b", 90)):
            code, body = request(base + f"/latest?source={src}", token=token)
            check(f"latest is per source ({src})", body["session"]["percent"] == pct, body)

        code, body = request(base + "/sources", token=token)
        check("sources are listed", set(body) >= {"default", "laptop-a", "laptop-b"}, body)

        check("each source has its own file",
              os.path.exists(os.path.join(tmp, "usage-laptop-a.jsonl"))
              and os.path.exists(os.path.join(tmp, "usage-laptop-b.jsonl")),
              sorted(os.listdir(tmp)))

        code, body = request(base + "/ingest", "POST",
                             [sample(base_ts, 1, 1, source="../../etc/passwd")], token=token)
        check("a hostile source name cannot escape the data directory",
              body["accepted"] == 1
              and not os.path.exists("/tmp/passwd.jsonl")
              and all(f.startswith("usage") or f == "token" for f in os.listdir(tmp)),
              sorted(os.listdir(tmp)))

        out = subprocess.run([sys.executable, SCRIPT, "report", "laptop-b"], env=env,
                             capture_output=True, text=True).stdout
        check("report can single out one source",
              "[laptop-b]" in out and "[laptop-a]" not in out, out[:200])

        lines = open(os.path.join(tmp, "usage.jsonl")).read().strip().split("\n")
        check("JSONL holds exactly the accepted samples", len(lines) == 6, len(lines))
        check("every JSONL line is valid JSON",
              all(json.loads(l).get("ts") for l in lines))

        # Restart: known timestamps have to be reconstructed from the file
        proc.terminate()
        proc.wait(timeout=5)
        proc = subprocess.Popen([sys.executable, SCRIPT, "serve"], env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        for _ in range(50):
            try:
                request(base + "/health")
                break
            except Exception:
                time.sleep(0.1)
        code, body = request(base + "/ingest", "POST", batch, token=token)
        check("dedupe survives a restart", body["accepted"] == 0 and body["duplicates"] == 5, body)

        out = subprocess.run([sys.executable, SCRIPT, "report"], env=env,
                             capture_output=True, text=True).stdout
        check("report names session and week",
              "Session (5h)" in out and "Week (all models)" in out, out[:200])
        check("report covers every source",
              "[laptop-a]" in out and "[laptop-b]" in out and "[default]" in out, out[:400])
        check("report shows current values", "current" in out, out[:200])

        weekly_only = sample(base_ts + 9 * 300_000, 0, 7, source="ultra")
        weekly_only["session"] = None
        code, body = request(base + "/ingest", "POST", [weekly_only], token=token)
        check("a sample without a 5-hour limit is accepted", body["accepted"] == 1, body)
        out = subprocess.run([sys.executable, SCRIPT, "report", "ultra"], env=env,
                             capture_output=True, text=True).stdout
        check("without a 5-hour limit only the week counts",
              "plan        : Ultra" in out and "Week (Fable)" in out and "current     : 7%" in out, out[:300])
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        for f in os.listdir(tmp):
            os.remove(os.path.join(tmp, f))
        os.rmdir(tmp)

    print(f"\n{passed}/{passed + failed} passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
