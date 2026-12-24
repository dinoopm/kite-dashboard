// ─── Chart timeframes from an instrument's first trading day ────────────────
//
// Every instrument gets the same row, 1D … 5Y. Ranges past 5Y go up in fives
// and only as far as the history does, and MAX covers everything since the
// first candle. Kite's day candles start at the listing day, or around
// 2000-01-03 for anything older, so a stock can reach about 26 years.
//
// For three days the row offered only ranges a stock had traded all the way
// through, so a two-year-old listing would not draw one since-listing chart
// under 3Y, 4Y and 5Y. On BANK10ADD (listed 2026-03-12) that left 1D … 6M and
// MAX, which read as broken: YTD and 1Y-5Y were simply missing. So the buttons
// stay, and the ones that start before the first candle are marked instead
// (startsBeforeHistory): dashed, showing MAX's data, with a line saying which
// date it really starts on. The period cards print their dates too, so no
// since-listing return can pass for a five-year one.
//
// Dates are compared as YYYY-MM-DD strings in local time, so no timezone shift
// can move a listing day across a boundary.

export const DEFAULT_TIMEFRAMES = ['1D', '1W', '1M', '3M', '6M', 'YTD', '1Y', '2Y', '3Y', '4Y', '5Y'];

const ISO = /^\d{4}-\d{2}-\d{2}$/;

function isoLocal(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// The date `months` before `today`, as YYYY-MM-DD. Day overflow is clamped to
// the month's last day (31 Mar − 1 month = 28/29 Feb, not 3 Mar).
function monthsBefore(today, months) {
  const y = today.getFullYear();
  const m = today.getMonth() - months;
  const target = new Date(y, m, 1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(today.getDate(), lastDay));
  return isoLocal(target);
}

const isDay = (d) => typeof d === 'string' && ISO.test(d);

/**
 * Timeframe buttons for an instrument whose first candle is `firstDate`.
 * Unknown first date (still loading, or the lookup failed) → the fixed row, so
 * nothing but MAX and the 10Y+ rungs waits on the answer.
 *
 * @param {string|null} firstDate YYYY-MM-DD
 * @param {Date} [today]
 * @returns {string[]}
 */
export function timeframesSince(firstDate, today = new Date()) {
  if (!isDay(firstDate)) return DEFAULT_TIMEFRAMES;
  const out = [...DEFAULT_TIMEFRAMES];
  for (let n = 10; firstDate <= monthsBefore(today, 12 * n); n += 5) out.push(`${n}Y`);
  out.push('MAX');
  return out;
}

// The date a range starts on, or null for 1D and MAX, which have no fixed start.
function rangeStart(timeframe, today) {
  if (timeframe === '1W') return isoLocal(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 7));
  if (timeframe === 'YTD') return `${today.getFullYear()}-01-01`;
  const m = /^(\d+)([MY])$/.exec(timeframe);
  return m ? monthsBefore(today, Number(m[1]) * (m[2] === 'Y' ? 12 : 1)) : null;
}

/** Does this range begin before the instrument's first candle, so its chart is cut short? */
export function startsBeforeHistory(timeframe, firstDate, today = new Date()) {
  if (!isDay(firstDate)) return false;
  const start = rangeStart(timeframe, today);
  return start !== null && firstDate > start;
}

/** Whole years (one decimal) since the first candle, for the MAX tooltip. */
export function yearsSince(firstDate, today = new Date()) {
  if (!isDay(firstDate)) return null;
  const [y, m, d] = firstDate.split('-').map(Number);
  const ms = today - new Date(y, m - 1, d);
  return ms < 0 ? 0 : Math.round((ms / (365.25 * 86400000)) * 10) / 10;
}

// ─── Saying on the page how far back the history goes ──────────────────────
//
// MEESHO listed on 2025-12-10. Its MAX ended a year back, which read as "MAX
// is broken, I need more years" — the first date was only in a hover tooltip.
// So the page prints it, in words that cannot claim a year the stock has not
// completed: yearsSince rounds 359 days up to "1.0 years", right beside a 1Y
// button marked as cut short. historySpan counts in days until 1Y is whole,
// then in years floored from the same month arithmetic the marks use.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Kite's day candles for anything older begin on the first session of 2000
// (2000-01-03; NIFTY 50 too). A first date in these two weeks is Kite's floor,
// not the listing day.
const KITE_DAILY_FLOOR_END = '2000-01-15';

/** "2025-12-10" → "Dec 10, 2025", the style the chart axis, period cards and compare note print. */
export function formatDay(iso) {
  if (typeof iso !== 'string' || !ISO.test(iso.slice(0, 10))) return iso;
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

// Whole calendar months the stock has traded through, by the same test as
// startsBeforeHistory, so "1.0 years" appears exactly when 1Y is whole.
function monthsCovered(firstDate, today) {
  let n = 0;
  while (n < 1200 && firstDate <= monthsBefore(today, n + 1)) n++;
  return n;
}

/**
 * How long since the first candle: "359 days" under a year, else "5.7 years"
 * (floored, never rounded up). Null for an unknown date.
 */
export function historySpan(firstDate, today = new Date()) {
  if (!isDay(firstDate)) return null;
  const months = monthsCovered(firstDate, today);
  if (months >= 12) return `${(Math.floor((months / 12) * 10) / 10).toFixed(1)} years`;
  const [y, m, d] = firstDate.split('-').map(Number);
  const days = Math.max(0, Math.round(
    (Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) - Date.UTC(y, m - 1, d)) / 86400000));
  return `${days} day${days === 1 ? '' : 's'}`;
}

/**
 * One line under the timeframe row, or null when there is nothing to explain:
 * - the selected range starts before the first candle: that it is cut short;
 * - some other range does: what the dashed buttons mean;
 * - MAX selected: what MAX covers, and whether Kite's 2000 floor cut it short.
 *
 * @param {string|null} firstDate YYYY-MM-DD, Kite's first day candle
 * @param {string} timeframe the selected button
 */
export function historyCaption(firstDate, timeframe, today = new Date()) {
  if (!isDay(firstDate)) return null;
  const since = formatDay(firstDate);
  const span = historySpan(firstDate, today);
  if (firstDate < KITE_DAILY_FLOOR_END) {
    return timeframe === 'MAX'
      ? `MAX starts ${since}, where Kite's daily history begins (${span}). Older prices are not available from Kite.`
      : null;
  }
  if (startsBeforeHistory(timeframe, firstDate, today)) {
    return `${timeframe} is cut short: the first trading day on Kite is ${since}, ${span} ago. Everything here covers since then, the same as MAX.`;
  }
  if (DEFAULT_TIMEFRAMES.some(tf => startsBeforeHistory(tf, firstDate, today))) {
    return `First trading day on Kite: ${since}, ${span} ago. Dashed ranges start before that, so they show the same as MAX.`;
  }
  return timeframe === 'MAX' ? `MAX: everything since the first trading day on Kite, ${since} (${span}).` : null;
}
