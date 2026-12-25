// ─── Which NSE session a scrape belongs to, and whether that session is over ──
//
// The Market Data Sync workflow is scheduled for 19:00 IST, but GitHub starts it
// when it likes: every run in November 2026 began 6–14 h late, and the 30 Nov
// slot started at 09:32 IST on 1 Dec — seventeen minutes into the NEXT session.
// That run did three different wrong things, one per kind of source:
//
//   · live-analysis pages (gainers/losers, volume gainers) serve only the
//     current session. At 09:32 they held 17 minutes of 1 Dec, stamped 1 Dec by
//     NSE, and were stored as if they were 1 Dec's movers. Nov 30's closing
//     table was no longer served anywhere.
//   · the 52-week archive file is dated by the session it is published FOR
//     (before that session opens, computed through the previous close), and the
//     scraper picked the file by the run's clock. Run on 1 Dec it took 1 Dec's
//     file and never asked for 30 Nov's.
//   · the picks snapshot dated itself from the newest 52-week file, so with the
//     30 Nov file missing it filed 30 Nov's ranking under 27 Nov — over the top
//     of the snapshot already recorded for that day.
//
// The fix in each case is to date data by what the data says (NSE's own
// timestamp, the archive file's date, the newest bhavcopy session), and to use
// the clock only to ask one question: has the session this data describes
// finished, and has the next one not begun?
//
// Pure functions only, so all of it is testable with a fixed `now`.

// IST has no daylight saving, so a fixed offset is exact.
const IST_OFFSET_MIN = 5 * 60 + 30;

// 09:00 is the start of the pre-open call auction, the first moment a number on
// NSE's pages belongs to the new session. 16:00 is the end of the post-close
// session. Continuous trading stops at 15:30, but the closing price is not yet
// set: since 7 Dec 2026 stocks in the closing auction take theirs from the
// auction, 15:30–15:40, and the rest from the last half hour's VWAP, published
// after it. So a table read at 15:35 is not the session's final one. The
// scheduled run is 19:00, comfortably clear.
const SESSION_LIVE_FROM_MIN = 9 * 60;
const SESSION_FINAL_FROM_MIN = 16 * 60;

const MONTHS = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };

/** The IST calendar date, minutes past IST midnight, and weekday (0 = Sunday). */
function istNow(now = new Date()) {
  const t = new Date(now.getTime() + IST_OFFSET_MIN * 60000);
  return { date: t.toISOString().slice(0, 10), minutes: t.getUTCHours() * 60 + t.getUTCMinutes(), weekday: t.getUTCDay() };
}

const fmtMinutes = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/**
 * NSE's page timestamp ("01-Dec-2026 09:32:00", "01-DEC-2026") → "2026-12-01".
 *
 * Null for anything else rather than a best guess: a date this code cannot read
 * must stop the write, not be replaced by the run's clock. volume_gainers.js
 * used to fall back to `new Date()` here — a UTC date, so a run between 05:30
 * and 09:00 IST would have stamped the previous session's table with the
 * current day.
 */
function parseNseDate(s) {
  if (typeof s !== 'string') return null;
  const m = s.trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})(?:\s|$)/);
  if (!m) return null;
  const month = MONTHS[m[2].toUpperCase()];
  return month ? `${m[3]}-${month}-${m[1].padStart(2, '0')}` : null;
}

/**
 * Why a live-analysis payload dated `pageDate` must not be stored, or null if
 * it can be.
 *
 * The page date decides WHICH session the rows belong to; the clock only
 * decides whether that session is finished. A payload stamped with today's IST
 * date while the clock is between 09:00 and 16:00 is the session in progress.
 * A payload stamped with an earlier date is a finished session at any hour —
 * that is what a 04:00 run sees, and also what a 10:00 run sees on an exchange
 * holiday, when the page still holds the last session's close. A clock-only
 * rule would throw that away; a date-only rule would have kept 1 Dec's
 * seventeen-minute table.
 */
function livePageProblem(pageDate, now = new Date()) {
  if (!pageDate) return 'the payload carried no readable timestamp, and dating it from the run clock is how rows get filed under the wrong session';
  const ist = istNow(now);
  if (pageDate > ist.date) return `the payload is dated ${pageDate}, after today in IST (${ist.date})`;
  if (pageDate === ist.date && ist.minutes >= SESSION_LIVE_FROM_MIN && ist.minutes < SESSION_FINAL_FROM_MIN) {
    return `it is ${fmtMinutes(ist.minutes)} IST and the payload is today's session (${pageDate}) still in progress — not a closing table. ` +
      'The previous session\'s table is no longer served, so if this run was meant to capture it, that day is lost';
  }
  return null;
}

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const isWeekday = (iso) => { const w = new Date(`${iso}T00:00:00Z`).getUTCDay(); return w !== 0 && w !== 6; };

/**
 * Mon–Fri dates strictly after `after`, up to and including `until`, oldest
 * first, at most `max` of them. Exchange holidays are included — nothing here
 * knows them — so callers must treat "no file for that date" as normal.
 */
function weekdaysBetween(after, until, max = Infinity) {
  const out = [];
  for (let d = addDays(after, 1); d <= until && out.length < max; d = addDays(d, 1)) {
    if (isWeekday(d)) out.push(d);
  }
  return out;
}

/**
 * Has the session after `date` begun? True from 09:00 IST on the first weekday
 * after `date`.
 *
 * For anything that must be recorded "before the outcome existed". It cannot
 * see exchange holidays, so on the morning of a holiday it says yes a day early
 * — it errs towards refusing a late write, never towards accepting one.
 */
function nextSessionStarted(date, now = new Date()) {
  let next = addDays(date, 1);
  while (!isWeekday(next)) next = addDays(next, 1);
  const ist = istNow(now);
  return ist.date > next || (ist.date === next && ist.minutes >= SESSION_LIVE_FROM_MIN);
}

module.exports = {
  istNow, parseNseDate, livePageProblem, weekdaysBetween, nextSessionStarted,
  SESSION_LIVE_FROM_MIN, SESSION_FINAL_FROM_MIN,
};
