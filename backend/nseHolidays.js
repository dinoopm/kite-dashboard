// ─── NSE trading calendar ────────────────────────────────────────────────────
//
// Answers the one calendar question the rest of the app genuinely cannot: is
// the market shut today, and when does it next shut?
//
// Everything BACKWARD-looking already has a better answer than a holiday list.
// dataHealth.js uses NIFTY's own printed closes as its reference calendar
// exactly so a holiday can never be mistaken for a missing feed — if the index
// printed a close the market was open, and no list is needed to know it. That
// comparison is evidence, and it beats a published list every time. But it only
// works on days that have already happened. "Is NSE shut tomorrow?" has no
// close to read yet, so it has to come from the exchange's own calendar.
//
// So this module is deliberately narrow: forward-looking status only. It does
// not second-guess dataHealth, and nothing that scores a signal reads it.
//
// The list is treated as perishable, which is the whole point of `coveredYears`.
// NSE publishes one calendar year at a time, so outside the years actually
// present in the table this returns `open: null` — unknown — instead of
// guessing. A stale list that silently answers "open" on every holiday of an
// uncovered year is worse than having no list at all, because it is confidently
// wrong at precisely the moment someone consults it.

const MONTHS = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

/**
 * NSE writes dates as "26-Jan-2026". Returns YYYY-MM-DD, or null if the shape
 * is anything else — a silently mis-parsed date would land a holiday on the
 * wrong day, which is worse than dropping the row and saying so.
 */
function toIsoDate(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (!m) return null;
  const month = MONTHS[m[2].toLowerCase()];
  if (!month) return null;
  return `${m[3]}-${month}-${m[1].padStart(2, '0')}`;
}

/**
 * Pull one segment out of NSE's holiday-master payload.
 *
 * The payload is keyed by segment — CM (cash equities), FO, CD, COM and others
 * — and they genuinely differ: the currency and commodity desks keep their own
 * closures. This dashboard is cash-equity, so CM is the only correct answer and
 * a missing CM throws rather than falling back to whichever segment happens to
 * be first. Silently scoring the equity calendar off the commodity one would be
 * undetectable from the UI.
 */
function parseHolidayMaster(payload, segment = 'CM') {
  const rows = payload?.[segment];
  if (!Array.isArray(rows)) {
    const available = payload && typeof payload === 'object' ? Object.keys(payload).join(', ') : 'none';
    throw new Error(`holiday-master has no "${segment}" segment (available: ${available || 'none'})`);
  }

  const out = [];
  const skipped = [];
  for (const r of rows) {
    const date = toIsoDate(r?.tradingDate);
    if (!date) { skipped.push(r?.tradingDate ?? '(missing)'); continue; }
    out.push({
      date,
      description: String(r?.description ?? '').trim() || 'Trading holiday',
      weekDay: String(r?.weekDay ?? '').trim() || null,
    });
  }
  // Deduplicate on date — NSE has repeated a row across segments before.
  const byDate = new Map(out.map(h => [h.date, h]));
  return {
    holidays: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
    skipped,
  };
}

/** Today in IST as YYYY-MM-DD. The exchange's day, not the server's. */
function istDateString(now = new Date()) {
  const ist = new Date(now.getTime() + (5 * 60 + 30) * 60 * 1000);
  return ist.toISOString().slice(0, 10);
}

const addDays = (iso, n) => {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const isWeekend = (iso) => {
  const day = new Date(iso + 'T00:00:00Z').getUTCDay();
  return day === 0 || day === 6;
};

/**
 * Status of a single date against the published list.
 *
 * `open` is deliberately three-valued:
 *   true   — a weekday inside a covered year with no holiday on it
 *   false  — a weekend, or a listed holiday
 *   null   — the year isn't in the list, so this is not knowable from it
 *
 * The null case is the one that keeps this honest. Without it a list that
 * stopped at December would report every holiday of the following year as a
 * normal trading day, and nothing in the UI would look wrong.
 *
 * One known limitation, stated rather than hidden: weekend means closed here,
 * but NSE does occasionally trade on one — the Diwali Muhurat session, and the
 * disaster-recovery drills it runs some Saturdays. Neither appears in
 * holiday-master (they are the opposite of a holiday), so a weekend reads as
 * closed even on the rare day it isn't.
 */
function marketStatus(date, holidays, { horizonDays = 30 } = {}) {
  const list = Array.isArray(holidays) ? holidays : [];
  const byDate = new Map(list.map(h => [h.date, h]));
  const coveredYears = [...new Set(list.map(h => h.date.slice(0, 4)))].sort();
  const covered = (iso) => coveredYears.includes(iso.slice(0, 4));

  const holiday = byDate.get(date) || null;
  let open;
  let reason;
  if (!covered(date)) {
    open = null;
    reason = 'uncovered';
  } else if (holiday) {
    open = false;
    reason = 'holiday';
  } else if (isWeekend(date)) {
    open = false;
    reason = 'weekend';
  } else {
    open = true;
    reason = 'open';
  }

  // Next listed holiday strictly after `date`. Null once we are past the last
  // one in a covered year — which means "no more this year", not "none ever",
  // so the caller gets coveredYears to say which.
  const nextHoliday = list.find(h => h.date > date) || null;

  // Walk forward to the next day that trades. Stops at the coverage edge rather
  // than walking into a year whose holidays are unknown and reporting a date
  // that might well be a holiday.
  let nextSession = null;
  for (let i = 1; i <= horizonDays; i++) {
    const d = addDays(date, i);
    if (!covered(d)) break;
    if (!isWeekend(d) && !byDate.has(d)) { nextSession = d; break; }
  }

  return { date, open, reason, holiday, nextHoliday, nextSession, coveredYears };
}

// ─── Reading the stored calendar ─────────────────────────────────────────────
//
// The client is built on first use rather than at import, so everything above
// stays testable without a database or credentials — the pure functions are
// the part worth testing and they should not need a Supabase URL to run.

let _supabase = null;
function db() {
  if (!_supabase) {
    const { createClient } = require('@supabase/supabase-js');
    _supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  }
  return _supabase;
}

const SEGMENT = 'CM';

/**
 * Today's status plus the calendar it was read off.
 *
 * `fetchedAt` travels with the answer on purpose. A trading calendar is only
 * as good as its last refresh, and "closed — Republic Day" off a list last
 * pulled eleven months ago deserves to be read differently from the same
 * sentence off this morning's. The UI shows it for that reason.
 */
async function getMarketCalendar({ today = istDateString(), segment = SEGMENT } = {}) {
  const { data, error } = await db()
    .from('nse_holidays')
    .select('holiday_date, description, week_day, fetched_at')
    .eq('segment', segment)
    .order('holiday_date', { ascending: true });
  if (error) throw new Error(`nse_holidays: ${error.message}`);

  const holidays = (data || []).map(r => ({
    date: String(r.holiday_date).slice(0, 10),
    description: r.description,
    weekDay: r.week_day,
  }));

  const fetchedAt = (data || []).reduce(
    (latest, r) => (r.fetched_at && (!latest || r.fetched_at > latest) ? r.fetched_at : latest),
    null,
  );

  return { ...marketStatus(today, holidays), segment, fetchedAt, count: holidays.length };
}

module.exports = {
  toIsoDate,
  parseHolidayMaster,
  istDateString,
  marketStatus,
  isWeekend,
  addDays,
  getMarketCalendar,
};
