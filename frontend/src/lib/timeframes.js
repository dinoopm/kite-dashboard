// ─── Chart timeframes from an instrument's first trading day ────────────────
//
// The instrument page used to offer the same 1D … 5Y row for every stock. For
// one listed two years ago, "3Y", "4Y" and "5Y" all drew the same since-listing
// chart and the Period Returns card printed one since-listing number under
// three different labels — the mislabel lib/sectorAnalytics.js already guards
// against for sector returns.
//
// So a window is offered only when the stock has traded for all of it, and a
// MAX button covers everything since the first candle. Long histories get a
// ladder rather than one button per year: every year up to 5, then every 5.
// Kite's day candles start at the listing day, or around 2000-01-03 for
// anything older, so a stock can reach about 26 years.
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

/**
 * Timeframe buttons for an instrument whose first candle is `firstDate`.
 * Unknown first date (still loading, or the lookup failed) → the old fixed row,
 * so nothing disappears while we don't know.
 *
 * @param {string|null} firstDate YYYY-MM-DD
 * @param {Date} [today]
 * @returns {string[]}
 */
export function timeframesSince(firstDate, today = new Date()) {
  if (typeof firstDate !== 'string' || !ISO.test(firstDate)) return DEFAULT_TIMEFRAMES;
  const covers = (months) => firstDate <= monthsBefore(today, months);

  const out = ['1D', '1W'];
  if (covers(1)) out.push('1M');
  if (covers(3)) out.push('3M');
  if (covers(6)) out.push('6M');
  // YTD equals MAX for a stock that listed this year, so it would be a duplicate.
  if (firstDate < `${today.getFullYear()}-01-01`) out.push('YTD');
  for (let n = 1; n <= 5; n++) if (covers(12 * n)) out.push(`${n}Y`);
  for (let n = 10; covers(12 * n); n += 5) out.push(`${n}Y`);
  out.push('MAX');
  return out;
}

/** Whole years (one decimal) since the first candle, for the MAX tooltip. */
export function yearsSince(firstDate, today = new Date()) {
  if (typeof firstDate !== 'string' || !ISO.test(firstDate)) return null;
  const [y, m, d] = firstDate.split('-').map(Number);
  const ms = today - new Date(y, m - 1, d);
  return ms < 0 ? 0 : Math.round((ms / (365.25 * 86400000)) * 10) / 10;
}
