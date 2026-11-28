// ─── What a pick with no skill would have scored, on every session ───────────
//
// Every Indian stock signal is scored as excess over NIFTY 50. Over a long
// history that is the right headline. Over this one it is not enough on its
// own: bhavcopy starts 2026-04-02, and across those months the typical liquid
// stock swung from beating NIFTY 50 by about 3% over ten sessions (April) to
// lagging it by about 5% (October; SMALLCAP 250 fell 5.7% against NIFTY 50's
// +1.0% over 9–26 Oct). There is no persistent drift (the median per-session
// excess is −0.01%), but there are big regimes, and a signal's "vs NIFTY 50"
// mostly records WHICH regime it fired in. The price rules show −3% to −5% on
// their recent versions; the typical liquid stock on the same dates did −4.9%.
//
// So this module writes, for every session, the median excess over NIFTY 50
// of every liquid NSE EQ stock, at each horizon the scorecard reads. A signal
// with no skill at all, picking from that pool, scores exactly this — not zero
// — and signals/scorecard.js compares each firing with it on the firing's own
// date. Every term is still excess over NIFTY 50 over identical windows; the
// baseline only says where zero skill would have landed.
//
// Why the median stock and not NIFTY500 EQUAL WEIGHT, which is on disk: the
// index tracks the universe median with correlation 0.98, but it is a mean,
// and stock returns are skewed, so it sits about 0.5pp above the median
// stock. The headline is a median; its null has to be one too.
//
// Choices, each stated rather than hidden:
//
//   · Liquid uses the floor of signals/record.js (MIN_MEDIAN_TURNOVER_LACS,
//     ₹1 crore/day median turnover) and its rows (EQ, close/high/low present).
//     record.js takes the median over all the history it loads; here it is
//     taken over the history up to and including each session — the same
//     rule, read causally — so the value written for a date never depends on
//     turnover printed after it, and does not change as history grows.
//   · The calendar is marketSeries.mergeCalendars over the same two sources
//     the scorecard uses (bhavcopy's RELIANCE dates and Yahoo's NIFTY 50), so
//     "10 sessions" is the same ten sessions on both sides of the comparison.
//     A bhavcopy hole leaves a symbol without a close that day, exactly as it
//     does in the scorecard; a window ending on one is unresolved, not flat.
//   · Unresolved windows (too recent, or no NIFTY 50 close) are left out of a
//     date's entry rather than written as zero.
//
// Incremental, because the whole table is ~409k rows and takes ~200 s to read:
// the EQ rows are cached in backend/data/universe-baseline/ one date at a
// time, and a run reads only the dates the cache does not hold (new sessions,
// and bhavcopy holes that may since have been filled) plus the newest cached
// date again, in case it was read while that day's ingest was still landing.
// The series is then rebuilt from the cache in memory, which takes about a
// second. All of it can be re-derived from nse_bhavcopy, so none of it needs a
// backup; deleting the directory costs one slow run.
//
// dailyJobs runs this in the gateway (job key `universeBaseline`); the
// scorecard only ever reads the file, never the table.

const fs = require('fs');
const path = require('path');
const { forwardReturn } = require('../signalScoring');
const { mergeCalendars, alignToCalendar, fetchTradingDates, fetchBenchmark, fetchAllKeyset, BENCHMARK } = require('./marketSeries');
const { MIN_MEDIAN_TURNOVER_LACS } = require('./record');

// Bump when what a series value MEANS changes; the scorecard ignores a file
// written under another version rather than comparing against it.
const VERSION = 1;
const HORIZONS = [5, 10, 22];
const DIR = process.env.UNIVERSE_BASELINE_DIR || path.join(__dirname, '..', 'data', 'universe-baseline');
const CACHE_FILE = path.join(DIR, 'bhavcopy-eq.json');
const SERIES_FILE = path.join(DIR, 'series.json');
const LABEL = 'Typical stock, same dates';
const DIFF_LABEL = 'Median vs typical stock';

const round4 = (x) => Math.round(x * 1e4) / 1e4;
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Insert into an ascending array, keeping it ascending. */
function insertSorted(arr, x) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] <= x) lo = mid + 1; else hi = mid; }
  arr.splice(lo, 0, x);
}
const sortedMedian = (s) => (s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2);

/**
 * The series, from cached rows. Pure.
 *
 * @param {Object} p
 * @param {Object<string, Array<[string, number, number]>>} p.rowsByDate
 *        date → [symbol, close, turnoverLacs] for every EQ row that day
 * @param {string[]} p.calendar   merged trading calendar, ascending
 * @param {Array<{date, close}>} p.benchmark  NIFTY 50 laid on `calendar`
 * @returns {Object<string, Object>} date → { liquid, '5d': { n, medianExcessPct }, … }
 *          A horizon is present only when it resolved for at least one stock.
 */
function buildUniverseSeries({ rowsByDate, calendar, benchmark, horizons = HORIZONS, floorLacs = MIN_MEDIAN_TURNOVER_LACS }) {
  const T = calendar.length;
  const closes = new Map();     // symbol → Float64Array over the calendar (NaN = no row)
  const turnovers = new Map();  // symbol → ascending turnovers seen so far
  const liquidAt = [];          // calendar index → symbols liquid that session

  for (let i = 0; i < T; i++) {
    const today = [];
    for (const [sym, close, turnover] of rowsByDate[calendar[i]] || []) {
      if (!closes.has(sym)) { closes.set(sym, new Float64Array(T).fill(NaN)); turnovers.set(sym, []); }
      closes.get(sym)[i] = close;
      const seen = turnovers.get(sym);
      insertSorted(seen, turnover);
      // Causal: the median over every session up to and including this one.
      if (sortedMedian(seen) >= floorLacs) today.push(sym);
    }
    liquidAt.push(today);
  }

  const out = {};
  for (let i = 0; i < T; i++) {
    if (!liquidAt[i].length) continue;
    const entry = { liquid: liquidAt[i].length };
    for (const h of horizons) {
      if (i + h >= T) continue;
      const bR = forwardReturn(benchmark, i, h);
      if (bR == null) continue;
      const excess = [];
      for (const sym of liquidAt[i]) {
        const c = closes.get(sym);
        const from = c[i], to = c[i + h];
        // Same arithmetic, and the same refusals, as signalScoring.forwardOutcome.
        if (!(from > 0) || !(to > 0)) continue;
        excess.push(((to / from) - 1) * 100 - bR);
      }
      if (excess.length) entry[`${h}d`] = { n: excess.length, medianExcessPct: round4(median(excess)) };
    }
    out[calendar[i]] = entry;
  }
  return out;
}

/**
 * Which dates a run must read: every calendar date the cache holds no rows
 * for, plus its newest cached date again. Pure.
 *
 * Calendar dates bhavcopy genuinely lacks (its holes, and today before the
 * file publishes) come back empty each run; that is a handful of one-request
 * reads, and it is what lets a hole that NSE later fills heal by itself.
 */
function datesToRead(calendar, cachedDates) {
  const have = new Set(cachedDates);
  const want = calendar.filter(d => !have.has(d));
  const newest = [...cachedDates].sort().at(-1);
  if (newest && !want.includes(newest)) want.push(newest);
  return want.sort();
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

// Each page gets 60 s, as in backup/backup.js: with the Mac asleep a request
// neither succeeds nor fails, and the in-flight guard in dailyJobs would then
// hold every other job behind it. A bounded request fails, and the next tick
// carries on from the cache.
const PAGE_TIMEOUT_MS = 60_000;
// The cache is saved every this many sessions, so a first build cut short
// (sleep, a dropped connection) resumes where it stopped instead of rereading
// the whole table.
const SAVE_EVERY = 20;

/** The EQ rows for one session, as cache tuples. Keyed paging: one read per row. */
async function fetchDateRows(date) {
  const rows = await fetchAllKeyset('nse_bhavcopy', 'symbol,close,high,low,turnover_lacs', ['symbol'],
    (q) => q.eq('trade_date', date).eq('series', 'EQ').abortSignal(AbortSignal.timeout(PAGE_TIMEOUT_MS)));
  // record.js drops a row missing any of close/high/low before it reaches the
  // turnover median, so this does too.
  return rows.filter(r => r.close != null && r.high != null && r.low != null)
    .map(r => [r.symbol, Number(r.close), Number(r.turnover_lacs) || 0]);
}

async function latestBhavDate() {
  const { createClient } = require('../auth/database');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { data, error } = await supabase.from('nse_bhavcopy').select('trade_date')
    .order('trade_date', { ascending: false }).limit(1).abortSignal(AbortSignal.timeout(PAGE_TIMEOUT_MS));
  if (error) throw new Error(`nse_bhavcopy: ${error.message}`);
  return data?.[0]?.trade_date || null;
}

/**
 * One run of the daily job. Skips (one-row probe) unless bhavcopy has a
 * session the series has not seen. Every dependency is injectable so the
 * incremental logic is tested without a database or Yahoo.
 */
async function runUniverseBaseline({
  force = false,
  latest = latestBhavDate, tradingDates = fetchTradingDates, benchmark = fetchBenchmark, dateRows = fetchDateRows,
  cacheFile = CACHE_FILE, seriesFile = SERIES_FILE, log = () => {},
} = {}) {
  const prior = readJson(seriesFile);
  const bhavLast = await latest();
  if (!bhavLast) return { skipped: 'nse_bhavcopy is empty' };
  if (!force && prior?.version === VERSION && prior.bhavLast === bhavLast) return { skipped: 'already current', sessionDate: bhavLast };

  const tdates = await tradingDates();
  if (!tdates.length) return { skipped: 'no bhavcopy calendar' };
  const first = tdates[0];
  // No benchmark, no excess: fail loudly and retry next tick, rather than
  // write a series measured against nothing.
  const benchByDate = await benchmark(first);
  if (!benchByDate?.size) throw new Error(`${BENCHMARK} history unavailable`);
  const calendar = mergeCalendars(tdates, [...benchByDate.keys()], first);

  const cache = readJson(cacheFile);
  const rowsByDate = cache?.version === VERSION ? cache.rowsByDate : {};
  const want = datesToRead(calendar, Object.keys(rowsByDate));
  let read = 0;
  for (const [i, d] of want.entries()) {
    const rows = await dateRows(d);
    if (rows.length) rowsByDate[d] = rows; else delete rowsByDate[d];
    read += rows.length;
    if ((i + 1) % SAVE_EVERY === 0) writeJson(cacheFile, { version: VERSION, rowsByDate });
  }
  writeJson(cacheFile, { version: VERSION, rowsByDate });
  if (want.length > 5) log(`[universe-baseline] read ${want.length} session(s), ${read} rows`);

  const series = buildUniverseSeries({ rowsByDate, calendar, benchmark: alignToCalendar(calendar, benchByDate) });
  const dates = Object.keys(series).sort();
  const lastEntry = series[dates.at(-1)];
  writeJson(seriesFile, {
    version: VERSION, generatedAt: new Date().toISOString(), bhavLast,
    benchmark: BENCHMARK, floorLacs: MIN_MEDIAN_TURNOVER_LACS, horizons: HORIZONS,
    first: dates[0] || null, last: dates.at(-1) || null, sessions: dates.length,
    series,
  });
  return { sessionDate: bhavLast, sessions: dates.length, readSessions: want.length, rowsRead: read, liquid: lastEntry?.liquid ?? 0 };
}

/**
 * The series for the scorecard, or null when there is none it may use: no
 * file yet, unreadable, or written under another VERSION.
 */
function loadUniverseBaseline({ file = SERIES_FILE } = {}) {
  const s = readJson(file);
  if (!s || s.version !== VERSION || !s.series) return null;
  return { ...s, label: LABEL, diffLabel: DIFF_LABEL };
}

module.exports = {
  buildUniverseSeries, datesToRead, runUniverseBaseline, loadUniverseBaseline, fetchDateRows,
  VERSION, HORIZONS, LABEL, DIFF_LABEL, CACHE_FILE, SERIES_FILE,
};
