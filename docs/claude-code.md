# Using the Claude usage data (for Claude Code sessions)

This file is written for a Claude Code session that wants to know how heavily the Claude
plan limits are currently loaded — for example to decide whether an expensive step is
worth running now or better after the next reset.

## Where the data comes from

A Chrome extension on a workstation reads the claude.ai plan limits every 5 minutes and
sends them to a small HTTP service, which stores them as JSONL.

Important for interpretation: **the data only exists while that browser is running.** A
gap does not mean "no usage", it means "no measurement". Always check the age of the most
recent sample before drawing conclusions from it.

## Access

Default paths (from `server/install.sh`; with a `--user` install everything lives under
`~/.local/share/claude-usage/`):

| What | Where |
| --- | --- |
| Summary | `python3 /opt/claude-usage/usage_receiver.py report` |
| Raw data | `/var/lib/claude-usage/usage.jsonl` |
| Token | `/var/lib/claude-usage/token` |
| HTTP | `http://<host>:8787` |

### The quick way

```bash
python3 /opt/claude-usage/usage_receiver.py report
```

```
Claude usage — 312 samples since 28 Jul 2026 23:19

Session (5h)
  current     : 42%
  resets      : 2h 14m (29 Jul 04:00)
  rate        : 15.3%/h
  forecast    : ~76% at reset

Week (all models)
  current     : 91%
  resets      : 1d 17h (31 Jul 17:00)
  rate        : 12.1%/day
  forecast    : limit reached in ~14h
```

If it says `! last sample is … old`, the numbers are stale — do not plan on them. With
`rate: not enough data (< 20 min)` there is no basis for extrapolation, but the `current`
value is still valid.

### Raw data

One line per sample, ascending by time:

```json
{"scoped":[{"model":"Fable","percent":0,"resetsAt":null}],
 "session":{"isActive":false,"percent":42,"resetsAt":1785297600000,"severity":"normal"},
 "ts":1785276000000,
 "weekly":{"isActive":true,"percent":91,"resetsAt":1785474000000,"severity":"normal"}}
```

| Field | Meaning |
| --- | --- |
| `ts` | measurement time, epoch in **milliseconds** |
| `session` | the 5-hour window |
| `weekly` | the 7-day window across all models |
| `scoped` | model-scoped weekly limits (e.g. Fable), usually 0 |
| `percent` | utilization in percent of the limit — **not tokens** |
| `resetsAt` | end of the window, epoch ms. A change means a new window started |
| `severity` | `normal`, escalates as the limit approaches |
| `isActive` | whether this window is currently the binding one |

Latest value without bothering the service:

```bash
tail -1 /var/lib/claude-usage/usage.jsonl | python3 -m json.tool
```

### HTTP

```bash
TOKEN=$(cat /var/lib/claude-usage/token)
curl -s -H "X-Auth-Token: $TOKEN" http://localhost:8787/latest
curl -s -H "X-Auth-Token: $TOKEN" "http://localhost:8787/samples?since=1785276000000&limit=50"
curl -s http://localhost:8787/health          # no token
```

## Analysis: what you have to watch out for

**`resetsAt` is the window boundary.** Never compute across a change — at reset `percent`
drops to 0 and a naive difference goes negative. Group samples by window and evaluate
inside one.

**Compare `resetsAt` with a tolerance, not for equality.** The upstream API jitters the
value by up to a second between calls. The samples stored here are already snapped to the
minute, but if you read from a source that is not, allow a couple of minutes of slack —
otherwise every sample looks like its own window.

```python
import json, time

samples = [json.loads(l) for l in open("/var/lib/claude-usage/usage.jsonl")]
now = time.time() * 1000
TOL = 2 * 60_000                      # jitter tolerance

block, reset = [], None
for s in samples:
    e = s["weekly"]
    if reset is None or abs(e["resetsAt"] - reset) > TOL:   # new window -> start over
        block, reset = [], e["resetsAt"]
    block.append((s["ts"], e["percent"]))

age_min = (now - block[-1][0]) / 60000
span = block[-1][0] - block[0][0]
if age_min > 30:
    print(f"data is {age_min:.0f} min old — no conclusion possible")
elif span < 20 * 60000:
    print(f"currently {block[-1][1]}%, not enough history for a rate")
else:
    rate = (block[-1][1] - block[0][1]) / span      # %/ms
    projected = block[-1][1] + rate * (reset - block[-1][0])
    print(f"currently {block[-1][1]}%, forecast {projected:.0f}% at reset")
```

**Percentages, not tokens.** The endpoint reports utilization relative to the plan limit.
There are no absolute token counts on this path.

**The rate averages over the whole window.** After a longer pause it reads too
optimistic. For short-term decisions use the last few samples instead of the full block.

## When no data arrives

1. `curl -s http://localhost:8787/health` — is the service answering at all?
   `systemctl status claude-usage-receiver` covers the rest.
2. If `samples` is not growing, the extension is not sending. The cause is on the
   workstation, not here: browser closed, forwarding not enabled in the extension
   options, host permission not granted, or the claude.ai session signed out.
3. The status box in the extension options shows the last send attempt and its error.

The service does not buffer and does not ask for anything — it takes what arrives.
Missing periods always mean: nothing was measured then.

## Permissions

`/var/lib/claude-usage` is owned by the service user and is `750`. If your session runs
as a different user you need `sudo` or a group with read access to the directory. The
HTTP route via `/health` works regardless.
