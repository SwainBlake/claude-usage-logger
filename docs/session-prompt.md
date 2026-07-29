# Prompt block for sessions that depend on usage

Paste the block below into a project's `CLAUDE.md` (or at the start of a session) when
that session should take the Claude plan limits into account before doing expensive work.

Replace `<HOST>` and `<SOURCE>` with your values. **Do not paste the token into a file
you commit** — keep it in `~/.claude-usage-token` with `chmod 600` and let the commands
read it from there.

---

## Claude plan usage

Current utilisation of the Claude plan limits is recorded every 5 minutes and available
on `<HOST>`. Consult it before starting anything expensive: large fan-outs, long
multi-step runs, or work you would rather not have interrupted by a limit.

**Read it (on the machine that hosts the data):**

```bash
python3 /opt/claude-usage/usage_receiver.py report <SOURCE>
```

**Read it (from anywhere else):**

```bash
curl -s -H "X-Auth-Token: $(cat ~/.claude-usage-token)" \
  "http://<HOST>:8787/latest?source=<SOURCE>"
```

Time series: `/samples?source=<SOURCE>&since=<epoch_ms>&limit=<n>`.
Liveness without a token: `/health`.

**Fields.** `ts` is the measurement time as an epoch in **milliseconds**. `session` is
the 5-hour window, `weekly` the 7-day window across all models. Each has `percent`
(utilisation of the limit, **not** tokens), `resetsAt` (epoch ms, end of the window) and
`severity`.

### Rules for reading it

1. **Check the age of the newest sample first.** The data only exists while the browser
   on the recording machine runs. Older than 30 minutes means "not measured", not "no
   usage" — say so and do not plan on it.
2. **Never compute across a `resetsAt` change.** At the reset `percent` drops to zero, so
   a naive difference goes negative. Group samples by window; allow a tolerance of a
   couple of minutes when comparing `resetsAt`, because the upstream value jitters.
3. **Rates need history.** With less than ~20 minutes inside the current window there is
   no basis for a rate; report the current value and say the rate is unknown.
4. **A rate averaged over a whole window reads too optimistically after a pause.** For a
   decision in the next hour, use the last few samples rather than the full window.

### What to do with it

- **Weekly ≥ 90 %** — do not start broad parallel work. Keep to a single line of work,
  skip optional verification passes, and tell the user how much is left before you begin
  anything long.
- **Session ≥ 80 %** with the reset more than an hour away — say so before starting
  something long, and offer to defer it past the reset instead of being cut off midway.
- **The forecast reaches 100 % before the reset** — name the estimate ("about 40 minutes
  at the current rate") and let the user decide. Do not silently start something that
  will not fit.
- **Everything below those levels** — proceed normally and do not mention usage at all.
  Nobody wants a status report about their quota before every task.

Never treat these numbers as a reason to refuse work. They are input for planning and for
telling the user what to expect, not a gate.
