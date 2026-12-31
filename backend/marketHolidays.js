// ─── NSE trading holidays, for the app-wide holiday banner ───────────────────
//
// Nothing else in the app knows exchange holidays, on purpose: dataHealth and
// sessionClock are written so that a missing or wrong list cannot corrupt a
// recording ("Exchange holidays are included — nothing here knows them"). This
// list feeds one thing only, a banner that tells the reader the market is shut
// today, or will be at the next session. Do not wire it into any recorder or
// scorer: those must keep working from what the data says.
//
// Source: NSE's own published list (holiday-master, the CM segment = equities),
// the same API family and the same direct-call-with-Referer approach as the
// Events page's event-calendar fetch in server.js. Fetched by the gateway's
// daily jobs, at most once every REFRESH_HOURS, into a local file the route
// reads, so a page view never calls NSE. NSE adds holidays mid-year now and
// then (an election day), which is why it is refreshed daily rather than once a
// year.
//
// The list is NOT backed up: it is re-fetchable, and a stale copy is still
// right for every date NSE has not amended.

const fs = require('fs');
const path = require('path');
const { istNow, parseNseDate } = require('./scraper/sessionClock');

const FILE = process.env.MARKET_HOLIDAYS_FILE || path.join(__dirname, 'data', 'market-holidays', 'nse.json');
const URL = 'https://www.nseindia.com/api/holiday-master?type=trading';
const REFERER = 'https://www.nseindia.com/resources/exchange-communication-holidays';
const HOUR = 60 * 60 * 1000;
const REFRESH_HOURS = 20;
// How old the stored list may get while refreshes fail before the job goes red.
// Holidays are announced months ahead and amended rarely, so a week-old list is
// still right for the banner. Failing on every unlucky refresh instead would be
// an alarm NSE's flaky front door keeps on, and an alarm that is always on is
// one nobody reads (systemStatus.js).
const STALE_FAIL_DAYS = 7;

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const isWeekday = (iso) => { const w = new Date(`${iso}T00:00:00Z`).getUTCDay(); return w !== 0 && w !== 6; };

/**
 * NSE's holiday-master payload → [{ date: 'YYYY-MM-DD', name }], oldest first.
 *
 * Reads the CM segment's rows ({ tradingDate: '26-Jan-2027', description:
 * 'Republic Day', ... }). Throws when there are none, or none it can read: a
 * parser that reads nothing must fail loudly, or the banner simply stops
 * appearing and nobody notices (the ETF holdings parser broke that way on
 * 9 Dec 2026).
 */
function parseNseHolidays(payload) {
  const rows = payload && Array.isArray(payload.CM) ? payload.CM : null;
  if (!rows) throw new Error(`NSE's holiday list has no CM (equity) section; keys were: ${Object.keys(payload || {}).join(', ') || 'none'}`);
  const byDate = new Map();
  for (const r of rows) {
    const date = parseNseDate(String(r?.tradingDate ?? r?.date ?? ''));
    const name = String(r?.description ?? r?.holiday ?? '').trim();
    if (date && name) byDate.set(date, { date, name });
  }
  if (!byDate.size) throw new Error(`NSE's holiday list had ${rows.length} CM row(s) but none with a readable date and name; its format may have changed`);
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function readStored(file = FILE) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && Array.isArray(j.holidays) && j.fetchedAt ? j : null;
  } catch { return null; }
}

function writeStored(value, file = FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

/** Is a refresh due? Yes with no stored list, or one older than REFRESH_HOURS. */
function holidaySyncDue(stored, now = new Date()) {
  if (!stored) return true;
  return now.getTime() - Date.parse(stored.fetchedAt) >= REFRESH_HOURS * HOUR;
}

async function fetchNseHolidayPayload(axios = require('axios')) {
  const r = await axios.get(URL, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'Accept': 'application/json',
      'Referer': REFERER,
    },
    timeout: 15000,
  });
  return r.data;
}

const daysAgo = (iso, now) => Math.round((now.getTime() - Date.parse(iso)) / (24 * HOUR) * 10) / 10;

/**
 * The daily job. Resolves to { synced, through } after a refresh, or
 * { skipped } when none is due, or when a refresh failed but the stored list
 * is recent enough to keep showing (see STALE_FAIL_DAYS). Throws when there is
 * no usable list, so /status goes red only when the banner can no longer be
 * trusted.
 */
async function runHolidaySync({ now = new Date(), fetchPayload = fetchNseHolidayPayload, file = FILE, force = false } = {}) {
  const stored = readStored(file);
  if (!force && !holidaySyncDue(stored, now)) return { skipped: `fetched ${daysAgo(stored.fetchedAt, now)} day(s) ago` };
  try {
    const holidays = parseNseHolidays(await fetchPayload());
    writeStored({ source: URL, fetchedAt: now.toISOString(), holidays }, file);
    return { synced: holidays.length, through: holidays[holidays.length - 1].date };
  } catch (err) {
    const age = stored ? daysAgo(stored.fetchedAt, now) : null;
    if (stored && age < STALE_FAIL_DAYS) {
      return { skipped: `refresh failed (${err.message}); still showing the list fetched ${age} day(s) ago` };
    }
    throw new Error(stored
      ? `${err.message} — the stored list is ${age} days old, past the ${STALE_FAIL_DAYS}-day limit`
      : `${err.message} — no holiday list stored yet, so the banner cannot show`);
  }
}

/**
 * What the banner says, from a holiday list and the clock. Pure.
 *
 *   { kind: 'today', date, name, nextSession }     today (IST) is a weekday
 *                                                  holiday
 *   { kind: 'upcoming', date, name, nextSession, daysAway }
 *                                                  the next weekday after today
 *                                                  is one: tomorrow, or Monday
 *                                                  when read at the weekend or
 *                                                  on Friday. daysAway counts
 *                                                  IST calendar days, so the
 *                                                  banner can say "tomorrow"
 *                                                  whatever the browser's zone
 *   null                                           neither
 *
 * `nextSession` is the first weekday after the holiday that is not also one,
 * so back-to-back holidays name the day trading actually resumes. Weekends get
 * no banner: everyone knows the market is shut on Saturday, and a banner that
 * appears two days a week is one nobody reads.
 */
function holidayNotice(holidays, now = new Date()) {
  const names = new Map((Array.isArray(holidays) ? holidays : []).map(h => [h.date, h.name]));
  if (!names.size) return null;
  const resumes = (after) => {
    let d = addDays(after, 1);
    for (let i = 0; i < 30 && (!isWeekday(d) || names.has(d)); i++) d = addDays(d, 1);
    return d;
  };
  const today = istNow(now).date;
  if (isWeekday(today) && names.has(today)) return { kind: 'today', date: today, name: names.get(today), nextSession: resumes(today) };
  let next = addDays(today, 1), daysAway = 1;
  while (!isWeekday(next)) { next = addDays(next, 1); daysAway++; }
  if (names.has(next)) return { kind: 'upcoming', date: next, name: names.get(next), nextSession: resumes(next), daysAway };
  return null;
}

/** The route's payload: the notice, the next few holidays, and the list's age. */
function holidayStatus({ now = new Date(), file = FILE, upcoming = 5 } = {}) {
  const stored = readStored(file);
  if (!stored) return { exchange: 'NSE', notice: null, upcoming: [], fetchedAt: null, error: 'No holiday list fetched yet. The gateway fetches it on its next daily-jobs pass.' };
  const today = istNow(now).date;
  return {
    exchange: 'NSE',
    notice: holidayNotice(stored.holidays, now),
    upcoming: stored.holidays.filter(h => h.date >= today).slice(0, upcoming),
    fetchedAt: stored.fetchedAt,
  };
}

module.exports = {
  parseNseHolidays, holidaySyncDue, runHolidaySync, holidayNotice, holidayStatus, readStored,
  FILE, REFRESH_HOURS, STALE_FAIL_DAYS,
};
