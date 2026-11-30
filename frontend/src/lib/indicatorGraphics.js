// ─── Geometry for the technical-indicator graphics ───────────────────────────
//
// Presentation only. These place values that /api/indicators already computed
// onto a strip or a small bar chart, so a reader sees WHERE a number sits
// instead of decoding three figures against each other. They return positions,
// never words: the Bullish / Bearish labels on those cards are unvalidated
// (none of them is in signals/registry.js), and a graphic must not quietly
// become a second, louder way of saying them.
//
// Every layout is in percent so the components can position plain HTML with
// `left:` / `top:` — text stays crisp and nothing distorts the way a stretched
// SVG viewBox would at card widths we don't control.

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * Bollinger band and price on one horizontal strip, as left-offset percents.
 *
 * The domain always contains the band AND the price. Price outside the band is
 * exactly the case worth seeing, so it is never clamped onto the band edge. A
 * margin either side keeps the end marks off the card border.
 *
 * @returns {{lower:number, middle:number, upper:number, price:number}|null}
 */
export function bandStripLayout({ lower, middle, upper, price } = {}, { pad = 0.12 } = {}) {
  if (![lower, middle, upper, price].every(finite) || !(upper > lower)) return null;
  const lo = Math.min(lower, price);
  const hi = Math.max(upper, price);
  const margin = (hi - lo) * pad;
  const min = lo - margin;
  const max = hi + margin;
  const at = (v) => ((v - min) / (max - min)) * 100;
  return { lower: at(lower), middle: at(middle), upper: at(upper), price: at(price) };
}

/**
 * Bars for a small histogram around a zero line, in percent of the plot height.
 *
 * The zero line sits where zero falls in [min(0, lowest), max(0, highest)], so
 * an all-positive window draws up from the bottom edge rather than spending
 * half the height on an empty negative side — and bars on both sides share one
 * scale, so a red bar half the length of a green one is half the size.
 * Missing values (indicator warm-up) stay as gaps, not zero-height bars that
 * would read as "exactly zero".
 *
 * @param {Array<number|null>} values oldest first
 * @returns {{zero:number, bars:Array<{value:number, top:number, height:number, sign:-1|0|1}|null>}|null}
 */
export function histogramLayout(values) {
  if (!Array.isArray(values)) return null;
  const nums = values.filter(finite);
  if (nums.length === 0) return null;
  const top = Math.max(0, ...nums);
  const bottom = Math.min(0, ...nums);
  const span = top - bottom;
  if (span === 0) return null;
  const zero = (top / span) * 100;
  const bars = values.map((v) => {
    if (!finite(v)) return null;
    const height = (Math.abs(v) / span) * 100;
    return { value: v, top: v >= 0 ? zero - height : zero, height, sign: v > 0 ? 1 : v < 0 ? -1 : 0 };
  });
  return { zero, bars };
}

/**
 * Latest-only MACD fallback, used when the response carries no MACD series
 * (an older backend still running): the MACD line and the signal line as two
 * marks on one strip centred on zero. The domain is symmetric so zero is
 * always the middle, and the gap between the two marks is the histogram.
 *
 * @returns {{zero:number, macd:number, signal:number}|null}
 */
export function zeroStripLayout({ macd, signal } = {}, { pad = 0.15 } = {}) {
  if (![macd, signal].every(finite)) return null;
  const extent = Math.max(Math.abs(macd), Math.abs(signal));
  if (extent === 0) return { zero: 50, macd: 50, signal: 50 };
  const half = extent * (1 + pad);
  const at = (v) => 50 + (v / half) * 50;
  return { zero: 50, macd: at(macd), signal: at(signal) };
}
