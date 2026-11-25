// Shared date display formatting. The app stores and exchanges dates as ISO
// YYYY-MM-DD (sortable, machine-friendly); for display we show the month as a
// 3-letter name — e.g. 2026-07-13 -> 2026-Jul-13 — keeping the same field order.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Local-calendar YYYY-MM-DD for a Date (no UTC shift, so the day never rolls).
function isoLocalDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Rewrite every YYYY-MM-DD occurrence inside a value to YYYY-Mon-DD. Accepts a
// Date, an ISO/date string, or null/undefined. Any trailing time or text is
// preserved (e.g. "2026-07-13 15:30" -> "2026-Jul-13 15:30"); input that holds
// no ISO date is returned unchanged.
export function fmtDate(input) {
  if (input == null) return input;
  const s = input instanceof Date ? isoLocalDate(input) : String(input);
  return s.replace(/(\d{4})-(\d{2})-(\d{2})/g, (m, y, mo, d) => {
    const i = parseInt(mo, 10) - 1;
    return i >= 0 && i < 12 ? `${y}-${MONTHS[i]}-${d}` : m;
  });
}

/**
 * A chart tooltip's heading for one bar. US bars carry timestamps such as
 * "2025-11-14T05:00:00Z" (Alpaca stamps a daily bar at New York midnight);
 * printed raw, or through toLocaleString, the month came out as a number —
 * "11/14/2025, 10:30:00 AM". This names it like the rest of the app,
 * "2025-Nov-14", with "21:35" added for intraday bars.
 *
 * `timeZone` decides the calendar day. A daily bar must be read in its
 * exchange's zone, or a New York midnight lands on the previous day for a
 * viewer west of New York. Intraday times are left in the viewer's zone, as
 * the chart's axis shows them. A value that is not an ISO date (the India
 * page already passes "Dec 19, 2025") comes back unchanged.
 */
export function fmtChartDate(value, { intraday = false, timeZone } = {}) {
  if (value == null || value === '') return '';
  const s = String(value);
  if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return fmtDate(s); // a bare day has no zone to shift
  const at = new Date(s);
  if (Number.isNaN(at.getTime())) return fmtDate(s);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at).map(x => [x.type, x.value]));
  const day = fmtDate(`${p.year}-${p.month}-${p.day}`);
  return intraday ? `${day} ${p.hour}:${p.minute}` : day;
}
