// Draws the toolbar icon. Runs in the service worker (OffscreenCanvas) and is kept
// separate from sw.js so it can be exercised in the browser test runner.

export const SESSION_ORANGE = "#d97757";
export const TRACK = "#4a4844";

export function levelColor(percent) {
  if (percent >= 90) return "#e5484d";
  if (percent >= 70) return "#f5a524";
  return "#3d8f5b";
}

/**
 * Two bars: the 5-hour limit on top in orange, the weekly limit below it colored by
 * utilization. Both sit in the upper half because Chrome covers the lower half with
 * the badge.
 *
 * @returns {ImageData} for chrome.action.setIcon
 */
export function drawIcon(size, sessionPct, weeklyPct, CanvasCtor = OffscreenCanvas) {
  const canvas = new CanvasCtor(size, size);
  const ctx = canvas.getContext("2d");
  const u = size / 32; // measurements are authored for 32 px and scaled

  const clamp = (p) => Math.min(Math.max(Number(p) || 0, 0), 100);
  const bar = (y, h, pct, color) => {
    ctx.fillStyle = TRACK;
    ctx.fillRect(2 * u, y * u, 28 * u, h * u);
    ctx.fillStyle = color;
    ctx.fillRect(2 * u, y * u, (28 * u * clamp(pct)) / 100, h * u);
  };

  bar(3, 7, sessionPct, SESSION_ORANGE);
  bar(13, 7, weeklyPct, levelColor(weeklyPct));
  return ctx.getImageData(0, 0, size, size);
}
