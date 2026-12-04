// ─── When did each sector stock cross its 50- and 200-day average? ─────────
//
// The sector page's breadth cards list "Above (11)" and "Below (1)" under
// SMA-50 and SMA-200 as flat name lists. That says how many, not which of
// them just moved: a bank that closed above its 50-day average yesterday sat
// beside one that has been above it since spring. This file finds, for each
// stock, the date of its first close on the side it is on now, so the cards
// can print it and list the newest moves first. The US sector-ETF strip does
// the same for its 50DMA lists (lib/ma50Cross.js); that file is tied to New
// York dates and the ETF rows' own column test, so this one follows the
// sector page's instead.
//
// Everything here describes closes already printed. The order is by how
// recently a stock crossed, a fact about the past, not a ranking by what it
// might do next; if a "recent cross" is ever presented as predictive it needs
// a registry entry and a scorecard first (CLAUDE.md, "validate before you add").
//
// Definitions, chosen to agree with the cards' own column test
// (SectorDetailPage's rowPatchFrom: lastClose >= computeSMA(closes, period)):
//   SMA at bar i  = mean of the `period` closes ending at bar i, summed left
//                   to right from 0 as computeSMA does, so on the latest bar it
//                   is the same float the column was decided by
//   above at bar i = close_i >= SMA_i (a close exactly on the line is above)
//   cross          = the first close on the current side; "N sessions" counts
//                    the sessions after it, so a cross on the latest close is 0
//
// Only finished sessions count. While the market is open the series ends in
// today's bar, whose close is just the latest print, and the column is decided
// by it. A cross dated on that bar could undo itself by the close, so the bar
// is left out until the session is over (closeMinutes after midnight in the
// exchange's zone: 16:00 IST for NSE, half an hour after the bell so the
// closing price is in; 16:15 New York as ma50Cross uses). A stock whose live
// bar is across the line from its last finished close is "crossing now", with
// no date.
//
// Sessions are bars, never calendar days, and they are counted on the
// calendar every loaded stock in the sector shares (sessionCalendar), not on
// one stock's own bars: a stock suspended for a week has no bars for it, and
// counting its own would make its cross look a week more recent than it was.

export const FRESH_SESSIONS = 5   // a trading week: the cross is printed in bold
const CALENDAR_TAIL = 260         // ~1 year of each stock's dates feeds the shared calendar

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

// One Intl formatter per zone, and each distinct bar timestamp converted once:
// a sector page reads ~1000 bars for each of up to 50 stocks, again as rows stream in.
const formatters = new Map();
const dayCache = new Map();
function formatterFor(timeZone) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    formatters.set(timeZone, f);
  }
  return f;
}
function parts(ms, timeZone) {
  const p = Object.fromEntries(formatterFor(timeZone).formatToParts(ms).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: +p.hour * 60 + +p.minute };
}

/**
 * The exchange-local trading day of a bar's timestamp. Kite stamps a daily bar
 * "2026-12-03T00:00:00+05:30", Alpaca "2026-12-03T05:00:00Z" (New York
 * midnight); both are read in the exchange's zone. A bare YYYY-MM-DD is
 * already a day and is returned as is, never shifted through UTC.
 */
export function exchangeDay(value, timeZone) {
  if (typeof value !== 'string' || !value) return null;
  if (ISO_DAY.test(value)) return value;
  const key = `${timeZone}|${value}`;
  let d = dayCache.get(key);
  if (d === undefined) {
    const ms = Date.parse(value);
    d = Number.isFinite(ms) ? parts(ms, timeZone).day : null;
    if (dayCache.size > 200_000) dayCache.clear();
    dayCache.set(key, d);
  }
  return d;
}

/** (date) => is that exchange day's session over? Reads the clock once. */
export function sessionDoneTest({ timeZone, closeMinutes }, now = new Date()) {
  const { day: today, minutes } = parts(now.getTime(), timeZone);
  const closed = minutes >= closeMinutes;
  return (date) => date < today || (date === today && closed);
}

/**
 * Cross history for each period, from one stock's daily bars ({ date, close }).
 *
 * @returns {{ sessions: string[], [period]: object|null }} where each period's
 *   entry is null with fewer than `period` finished closes, else
 *     state        'above' | 'below' at the latest finished close
 *     crossDate    first finished close on that side; null when the side has
 *                  held since the first bar with an average (then `atLeast`
 *                  is the run length in sessions, and `measuredSince` its start)
 *     sessionsAgo  sessions after crossDate, on this stock's own bars
 *     asOf         the latest finished close's day
 *     openBar      the day of a bar left out because it is still trading
 *   and `sessions` is the stock's last ~year of finished days, for the shared calendar.
 */
export function smaCrosses(bars, { periods = [50, 200], timeZone, closeMinutes, now = new Date() } = {}) {
  const byDay = new Map();
  for (const b of bars || []) {
    if (!b || !(Number.isFinite(b.close) && b.close > 0)) continue;
    const day = exchangeDay(b.date, timeZone);
    if (day) byDay.set(day, b.close); // one close per day, last write wins
  }
  const all = [...byDay].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const done = sessionDoneTest({ timeZone, closeMinutes }, now);
  const pts = all.filter(([d]) => done(d));
  const openBar = pts.length < all.length ? all[all.length - 1][0] : null;
  const dates = pts.map(p => p[0]);
  const closes = pts.map(p => p[1]);
  const n = closes.length;

  const out = { sessions: dates.slice(-CALENDAR_TAIL) };
  for (const period of periods) {
    if (n < period) { out[period] = null; continue; }
    const sma = new Array(n).fill(null);
    for (let i = period - 1; i < n; i++) {
      let sum = 0;
      for (let j = i - period + 1; j <= i; j++) sum += closes[j];
      sma[i] = sum / period;
    }
    const above = (i) => closes[i] >= sma[i];
    const last = n - 1;
    const first = period - 1;
    const isAbove = above(last);
    let runStart = last;
    while (runStart > first && above(runStart - 1) === isAbove) runStart--;
    // Held since the first bar with an average: the cross is older than the
    // data on file, so there is no date to give, only how long at least.
    const censored = runStart === first;
    out[period] = {
      state: isAbove ? 'above' : 'below',
      crossDate: censored ? null : dates[runStart],
      sessionsAgo: censored ? null : last - runStart,
      atLeast: censored ? last - first : null,
      measuredSince: dates[first],
      asOf: dates[last],
      openBar,
    };
  }
  return out;
}

/** Every finished day any loaded stock has a bar for, sorted. */
export function sessionCalendar(sessionLists) {
  const set = new Set();
  for (const list of sessionLists || []) for (const d of list || []) set.add(d);
  return [...set].sort();
}

/**
 * What one name in a card shows. Its column is decided by the latest bar
 * (`liveAbove`, which includes today's bar while it trades); its date by
 * finished closes. When the two disagree the price is across the line but no
 * close has put it there yet: `pending`, with no date or count.
 */
export function crossView(trend, liveAbove, calendar = []) {
  if (!trend) return null;
  const closeSide = trend.state;
  const side = typeof liveAbove === 'boolean' ? (liveAbove ? 'above' : 'below') : closeSide;
  const pending = side !== closeSide;
  // Counted up to this stock's own last finished close, so the count matches
  // the day it is stated "as of". A cross older than the calendar's reach
  // keeps the count on the stock's own bars.
  let sessionsAgo = trend.sessionsAgo;
  if (trend.crossDate && calendar.length && trend.crossDate >= calendar[0]) {
    sessionsAgo = 0;
    for (const d of calendar) if (d > trend.crossDate && d <= trend.asOf) sessionsAgo++;
  }
  return {
    side, closeSide, pending,
    crossDate: trend.crossDate,
    sessionsAgo,
    atLeast: trend.atLeast,
    measuredSince: trend.measuredSince,
    asOf: trend.asOf,
    openBar: trend.openBar,
    fresh: !pending && sessionsAgo != null && sessionsAgo < FRESH_SESSIONS,
  };
}

// Groups: crossing now, dated crosses (newest first), held for all history
// on file (shortest run first), no history. Names without cross data keep the
// order they came in.
const group = (v) => (!v ? 3 : v.pending ? 0 : v.sessionsAgo != null ? 1 : 2);

/**
 * One card column, newest cross first. Ties go by name: breaking them by
 * distance from the average would be ranking by "strength", which these cards
 * do not claim to measure.
 */
export function orderByCross(items) {
  return [...(items || [])].sort((a, b) => {
    const ga = group(a.cross), gb = group(b.cross);
    if (ga !== gb) return ga - gb;
    if (ga === 3) return 0;
    if (ga === 1 && a.cross.sessionsAgo !== b.cross.sessionsAgo) return a.cross.sessionsAgo - b.cross.sessionsAgo;
    if (ga === 2 && a.cross.atLeast !== b.cross.atLeast) return a.cross.atLeast - b.cross.atLeast;
    return String(a.name).localeCompare(String(b.name));
  });
}
