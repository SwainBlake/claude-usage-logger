// Pure logic, no browser APIs — shared by sw.js and popup.js and tested in
// test/usage.test.mjs against real API responses.

export const HOUR = 3600e3;
export const DAY = 24 * HOUR;

/**
 * The API returns `resets_at` with sub-second jitter — the fractional part tracks
 * the request time, so two calls a minute apart report the same window with
 * different timestamps:
 *
 *   2026-07-29T00:40:00.440327+00:00
 *   2026-07-29T00:40:01.005567+00:00
 *
 * Comparing those strictly makes every sample look like a new limit window, which
 * kills block detection, burn rate, forecast and notification debouncing. So the
 * value is snapped to the minute on ingest, and comparisons additionally allow a
 * tolerance so data recorded before this fix still groups correctly.
 */
export const WINDOW_TOLERANCE_MS = 2 * 60e3;

export function snapWindow(ts) {
  return ts == null ? null : Math.round(ts / 60e3) * 60e3;
}

export function sameWindow(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  return Math.abs(a - b) < WINDOW_TOLERANCE_MS;
}

/**
 * Turn a raw response from GET /api/organizations/<org>/usage into a compact sample.
 *
 * `limits[]` is authoritative — that is what the settings UI renders. The top-level
 * `five_hour`/`seven_day` fields are legacy duplicates and only serve as a fallback.
 * Every other top-level key (tangelo, iguana_necktie, …) is a codename for an
 * inactive bucket and is ignored.
 *
 * @returns {object|null} null if the response holds neither a session nor a weekly limit
 */
export function normalize(raw, ts) {
  const limits = Array.isArray(raw?.limits) ? raw.limits : [];
  const byKind = (kind) => limits.find((l) => l.kind === kind) ?? null;

  const toEntry = (limit, legacy) => {
    if (limit) {
      return {
        percent: Number(limit.percent ?? 0),
        resetsAt: limit.resets_at ? snapWindow(Date.parse(limit.resets_at)) : null,
        severity: limit.severity ?? "normal",
        isActive: Boolean(limit.is_active),
      };
    }
    if (legacy && legacy.utilization != null) {
      return {
        percent: Number(legacy.utilization),
        resetsAt: legacy.resets_at ? snapWindow(Date.parse(legacy.resets_at)) : null,
        severity: "normal",
        isActive: false,
      };
    }
    return null;
  };

  const session = toEntry(byKind("session"), raw?.five_hour);
  const weekly = toEntry(byKind("weekly_all"), raw?.seven_day);
  if (!session && !weekly) return null;

  const scoped = limits
    .filter((l) => l.kind === "weekly_scoped")
    .map((l) => ({
      model: l.scope?.model?.display_name ?? l.scope?.model?.id ?? "?",
      percent: Number(l.percent ?? 0),
      resetsAt: l.resets_at ? snapWindow(Date.parse(l.resets_at)) : null,
    }));

  return { ts, session, weekly, scoped };
}

/**
 * Cut samples into blocks — one block is one limit window, detected by a change
 * of `resets_at`.
 */
export function toBlocks(samples, key) {
  const blocks = [];
  let cur = null;
  for (const s of samples) {
    const e = s[key];
    if (!e) continue;
    // Tolerant comparison — see WINDOW_TOLERANCE_MS. Strict equality would start a
    // new block on every sample because of the jitter in resets_at.
    if (!cur || !sameWindow(cur.resetsAt, e.resetsAt)) {
      cur = { key: e.resetsAt ?? 0, resetsAt: e.resetsAt, points: [] };
      blocks.push(cur);
    }
    cur.points.push({ t: s.ts, v: e.percent });
  }
  return blocks;
}

/** Burn rate in %/ms across a block; null when the data is too thin. */
export function rateOf(block, minSpanMs = 20 * 60e3) {
  if (!block || block.points.length < 2) return null;
  const first = block.points[0];
  const last = block.points[block.points.length - 1];
  const span = last.t - first.t;
  if (span < minSpanMs) return null;
  return (last.v - first.v) / span;
}

/**
 * Burn rate in %/ms since the window opened (percent / elapsed time). Works from
 * the very first sample, so the forecast does not wait for 20 minutes of history.
 * Early values are noisy; they are replaced by the block slope once it exists.
 */
export function windowRate(percent, resetsAt, windowMs, now, minElapsedMs = 60e3) {
  if (!resetsAt) return null;
  const elapsed = now - (resetsAt - windowMs);
  if (elapsed < minElapsedMs || elapsed > windowMs + WINDOW_TOLERANCE_MS) return null;
  return percent / elapsed;
}

/**
 * Projection for a limit window.
 * @returns {{kind:'flat'|'projected'|'limit', projected?:number, hitsInMs?:number}|null}
 */
export function forecast(percent, resetsAt, rate, now) {
  if (rate === null || rate === undefined || !resetsAt) return null;
  const remain = resetsAt - now;
  if (rate <= 0) return { kind: "flat" };
  const projected = percent + rate * remain;
  if (projected >= 100) return { kind: "limit", hitsInMs: (100 - percent) / rate, remain };
  return { kind: "projected", projected, remain };
}

/**
 * Pick the samples that have not been forwarded to the remote receiver yet.
 * Oldest first and capped at `max`, so even a large backlog after a long offline
 * stretch gets through in digestible chunks.
 */
export function selectPending(samples, lastPushedTs = 0, max = 500) {
  return samples
    .filter((s) => s.ts > lastPushedTs)
    .sort((a, b) => a.ts - b.ts)
    .slice(0, max);
}

/** Weekly usage (delta in %) per hour of day, summed across all samples. */
export function hourHistogram(samples) {
  const hours = new Array(24).fill(0);
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1].weekly;
    const b = samples[i].weekly;
    if (!a || !b || !sameWindow(a.resetsAt, b.resetsAt)) continue; // skip window changes
    const d = b.percent - a.percent;
    if (d > 0) hours[new Date(samples[i].ts).getHours()] += d;
  }
  return hours;
}
