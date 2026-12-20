// node --test test/usage.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
// Imports must stay on one line — test/runner.html strips them line by line.
import { normalize, toBlocks, rateOf, windowRate, forecast, hourHistogram, selectPending, sameWindow, snapWindow, HOUR, DAY } from "../usage.js";
import { MESSAGES, LANGS, DEFAULT_LANG, RTL, t, setLangSync } from "../i18n.js";
// drawIcon/levelColor come from ../icon.js. Those tests need a canvas and only run
// in the browser runner (test/runner.html), not under node --test.


// Real response from GET /api/organizations/<org>/usage (28 Jul 2026, Max 5x),
// structure unchanged, codename buckets trimmed.
const REAL = {
  five_hour: { utilization: 10.0, resets_at: "2026-07-29T00:40:00.593192+00:00", limit_dollars: null, used_dollars: null, remaining_dollars: null },
  seven_day: { utilization: 52.0, resets_at: "2026-07-30T17:00:00.593212+00:00", limit_dollars: null, used_dollars: null, remaining_dollars: null },
  seven_day_oauth_apps: null,
  seven_day_opus: null,
  tangelo: null,
  iguana_necktie: null,
  extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, user_disabled: true, credits_ever_enabled: true, daily: null, weekly: null },
  limits: [
    { kind: "session", group: "session", percent: 10, severity: "normal", resets_at: "2026-07-29T00:40:00.593192+00:00", scope: null, is_active: false },
    { kind: "weekly_all", group: "weekly", percent: 52, severity: "normal", resets_at: "2026-07-30T17:00:00.593212+00:00", scope: null, is_active: true },
    { kind: "weekly_scoped", group: "weekly", percent: 0, severity: "normal", resets_at: null, scope: { model: { id: null, display_name: "Fable" }, surface: null }, is_active: false },
  ],
};

test("normalize reads session and weekly from limits[]", () => {
  const s = normalize(REAL, 1000);
  assert.equal(s.ts, 1000);
  assert.equal(s.session.percent, 10);
  assert.equal(s.session.resetsAt, snapWindow(Date.parse("2026-07-29T00:40:00.593192+00:00")));
  assert.equal(s.session.isActive, false);
  assert.equal(s.weekly.percent, 52);
  assert.equal(s.weekly.isActive, true);
  assert.equal(s.weekly.severity, "normal");
  assert.deepEqual(s.scoped, [{ model: "Fable", percent: 0, resetsAt: null }]);
});

test("normalize falls back to five_hour/seven_day when limits[] is missing", () => {
  const { limits, ...withoutLimits } = REAL;
  const s = normalize(withoutLimits, 0);
  assert.equal(s.session.percent, 10);
  assert.equal(s.weekly.percent, 52);
  assert.deepEqual(s.scoped, []);
});

test("normalize returns null for an unusable response", () => {
  assert.equal(normalize({}, 0), null);
  assert.equal(normalize(null, 0), null);
  assert.equal(normalize({ limits: [] }, 0), null);
});

test("resets_at is snapped to the minute", () => {
  // Real responses from three consecutive calls within the same window.
  const at = (iso) => normalize({ limits: [{ kind: "session", percent: 1, resets_at: iso }] }, 0)
    .session.resetsAt;
  const a = at("2026-07-29T00:40:00.440327+00:00");
  const b = at("2026-07-29T00:40:00.593192+00:00");
  const c = at("2026-07-29T00:40:01.005567+00:00");
  assert.equal(a, b);
  assert.equal(b, c);
  assert.equal(a % 60000, 0);
});

test("sameWindow tolerates jitter but separates real windows", () => {
  const base = Date.parse("2026-07-29T00:40:00Z");
  assert.equal(sameWindow(base, base + 900), true, "sub-second jitter");
  assert.equal(sameWindow(base, base + 60000), true, "one minute of drift");
  assert.equal(sameWindow(base, base + 5 * 3600e3), false, "next 5h window");
  assert.equal(sameWindow(null, base), false);
  assert.equal(sameWindow(null, null), true);
});

test("toBlocks is not fooled by the jitter", () => {
  // Exactly the bug from the first version: eight samples, one window, but
  // resets_at wobbles -> previously eight blocks with one point each.
  const base = Date.parse("2026-07-29T00:40:00Z");
  const samples = Array.from({ length: 8 }, (_, i) => ({
    ts: 1785270000000 + i * 300000,
    session: { percent: i * 3, resetsAt: base + i * 137 },
  }));
  const blocks = toBlocks(samples, "session");
  assert.equal(blocks.length, 1, "one window, one block");
  assert.equal(blocks[0].points.length, 8);
  assert.ok(rateOf(blocks[0]) > 0, "the rate becomes computable again");
});

test("hourHistogram counts despite the jitter", () => {
  const base = Date.parse("2026-07-29T00:40:00Z");
  const at = (h, pct, jitter) => ({
    ts: new Date(2026, 6, 28, h, 0, 0).getTime(),
    weekly: { percent: pct, resetsAt: base + jitter },
  });
  const hours = hourHistogram([at(9, 10, 0), at(10, 14, 311), at(11, 20, 742)]);
  assert.equal(hours[10], 4);
  assert.equal(hours[11], 6);
});

test("toBlocks cuts when resets_at changes", () => {
  // Two consecutive 5h windows — far enough apart that the jitter tolerance
  // does not merge them.
  const w1 = Date.parse("2026-07-29T00:40:00Z");
  const w2 = w1 + 5 * HOUR;
  const mk = (ts, pct, reset) => ({ ts, session: { percent: pct, resetsAt: reset } });
  const blocks = toBlocks(
    [mk(0, 10, w1), mk(100, 40, w1), mk(200, 5, w2), mk(300, 20, w2)],
    "session"
  );
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0].points, [{ t: 0, v: 10 }, { t: 100, v: 40 }]);
  assert.equal(blocks[1].resetsAt, w2);
});

test("rateOf requires a minimum span", () => {
  const block = { points: [{ t: 0, v: 10 }, { t: HOUR, v: 30 }] };
  assert.equal(rateOf(block) * HOUR, 20); // 20 %/h
  assert.equal(rateOf({ points: [{ t: 0, v: 1 }, { t: 60e3, v: 9 }] }), null);
  assert.equal(rateOf({ points: [{ t: 0, v: 1 }] }), null);
  assert.equal(rateOf(null), null);
});

test("forecast: limit reached before reset", () => {
  const now = 0;
  const f = forecast(50, 5 * HOUR, 20 / HOUR, now); // 20 %/h
  assert.equal(f.kind, "limit");
  assert.equal(Math.round(f.hitsInMs / HOUR), 3); // (100-50)/20 = 2.5h
});

test("forecast: stays below the limit", () => {
  const f = forecast(50, 5 * HOUR, 5 / HOUR, 0);
  assert.equal(f.kind, "projected");
  assert.equal(f.projected, 75);
});

test("forecast: flat or without a basis", () => {
  assert.equal(forecast(50, 5 * HOUR, 0, 0).kind, "flat");
  assert.equal(forecast(50, null, 5 / HOUR, 0), null);
  assert.equal(forecast(50, 5 * HOUR, null, 0), null);
});

test("hourHistogram only sums increases inside one window", () => {
  const at = (h, pct, reset) => ({
    ts: new Date(2026, 6, 28, h, 0, 0).getTime(),
    weekly: { percent: pct, resetsAt: reset },
  });
  const hours = hourHistogram([at(9, 10, 1), at(10, 14, 1), at(11, 20, 1), at(12, 0, 2)]);
  assert.equal(hours[10], 4);
  assert.equal(hours[11], 6);
  assert.equal(hours[12], 0); // window change -> no bogus increase
  assert.equal(hours.reduce((a, b) => a + b, 0), 10);
});

test("DAY/HOUR constants", () => {
  assert.equal(DAY, 24 * HOUR);
});

test("selectPending returns only new samples, oldest first", () => {
  const s = [{ ts: 300 }, { ts: 100 }, { ts: 200 }, { ts: 400 }];
  assert.deepEqual(selectPending(s, 200), [{ ts: 300 }, { ts: 400 }]);
  assert.deepEqual(selectPending(s, 0).map((x) => x.ts), [100, 200, 300, 400]);
  assert.deepEqual(selectPending(s, 400), []);
});

test("selectPending caps the batch", () => {
  const s = Array.from({ length: 50 }, (_, i) => ({ ts: i + 1 }));
  const batch = selectPending(s, 0, 10);
  assert.equal(batch.length, 10);
  assert.equal(batch[0].ts, 1); // oldest first -> progress guaranteed
  assert.equal(batch[9].ts, 10);
});

// --- browser runner only from here on: these need OffscreenCanvas -----------

if (typeof OffscreenCanvas !== "undefined") {
  const px = (img, x, y) => {
    const i = (y * img.width + x) * 4;
    return [img.data[i], img.data[i + 1], img.data[i + 2]];
  };

  test("levelColor escalates with utilization", () => {
    assert.equal(levelColor(0), "#3d8f5b");
    assert.equal(levelColor(69), "#3d8f5b");
    assert.equal(levelColor(70), "#f5a524");
    assert.equal(levelColor(89), "#f5a524");
    assert.equal(levelColor(90), "#e5484d");
  });

  test("drawIcon fills the session bar proportionally in orange", () => {
    const img = drawIcon(32, 50, 0);
    // The bar runs from x=2 to x=30, so at 50% it ends at x=16.
    assert.deepEqual(px(img, 3, 6), [217, 119, 87], "filled on the left");
    assert.deepEqual(px(img, 25, 6), [74, 72, 68], "only the track on the right");
  });

  test("drawIcon colors the weekly bar by utilization", () => {
    assert.deepEqual(px(drawIcon(32, 0, 100), 25, 16), [229, 72, 77], "red from 90%");
    assert.deepEqual(px(drawIcon(32, 0, 100), 25, 6), [74, 72, 68], "session stays empty");
    assert.deepEqual(px(drawIcon(32, 0, 50), 5, 16), [61, 143, 91], "green below 70%");
  });

  test("drawIcon leaves the lower half free for the badge", () => {
    const img = drawIcon(32, 100, 100);
    assert.deepEqual(px(img, 16, 26), [0, 0, 0], "transparent at the bottom");
  });

  test("drawIcon tolerates broken values", () => {
    for (const v of [null, undefined, NaN, -5, 300, "abc"]) {
      const img = drawIcon(16, v, v);
      assert.equal(img.width, 16);
    }
  });
}


/* ------------------------------------------------------------------- i18n */

const PLACEHOLDER = /\{(\w+)\}/g;
const placeholders = (s) => new Set([...s.matchAll(PLACEHOLDER)].map((m) => m[1]));

test("every advertised language has a translation table", () => {
  for (const [code] of LANGS) {
    assert.ok(MESSAGES[code], `missing table for ${code}`);
  }
  assert.equal(Object.keys(MESSAGES).length, LANGS.length);
});

test("no language is missing a key and none has stray keys", () => {
  const base = Object.keys(MESSAGES[DEFAULT_LANG]).sort();
  for (const [code] of LANGS) {
    const keys = Object.keys(MESSAGES[code]).sort();
    const missing = base.filter((k) => !keys.includes(k));
    const extra = keys.filter((k) => !base.includes(k));
    assert.equal(missing.length, 0, `${code} missing: ${missing.join(", ")}`);
    assert.equal(extra.length, 0, `${code} unexpected: ${extra.join(", ")}`);
  }
});

test("placeholders survive translation", () => {
  // A dropped {t} silently produces a sentence with a hole in it — exactly the
  // kind of thing nobody notices in a language they do not read.
  const base = MESSAGES[DEFAULT_LANG];
  for (const [code] of LANGS) {
    for (const key of Object.keys(base)) {
      const want = placeholders(base[key]);
      const got = placeholders(MESSAGES[code][key]);
      assert.deepEqual([...got].sort(), [...want].sort(), `${code} / ${key}`);
    }
  }
});

test("no translation was left empty", () => {
  for (const [code] of LANGS) {
    for (const [key, value] of Object.entries(MESSAGES[code])) {
      assert.ok(typeof value === "string" && value.trim().length > 0, `${code} / ${key}`);
    }
  }
});

test("t substitutes and falls back to English", () => {
  setLangSync("de");
  assert.equal(t("t.m", { m: 7 }), "7 Min");
  assert.equal(t("does.not.exist"), "does.not.exist");
  setLangSync("en");
  assert.equal(t("t.m", { m: 7 }), "7m");
  assert.equal(t("t.m"), "{m}m", "missing vars leave the placeholder visible");
});

test("the default language is English", () => {
  assert.equal(DEFAULT_LANG, "en");
  assert.ok(RTL.has("ar") && !RTL.has("en"));
});

test("windowRate: forecast from the first sample of a window", () => {
  const reset = 5 * HOUR;
  assert.equal(windowRate(10, reset, 5 * HOUR, 30 * 60e3) * HOUR, 20); // 10 % in 30 min
  assert.equal(windowRate(10, reset, 5 * HOUR, 10e3), null); // too early
  assert.equal(windowRate(10, null, 5 * HOUR, 0), null);
  assert.equal(windowRate(10, reset, 5 * HOUR, 9 * HOUR), null); // window already over
});
