// ─── Feed ingest health ──────────────────────────────────────────────────────
//
// Written after nse_bhavcopy was found to be silently missing three sessions
// (2026-07-03, 07-06, 07-07) that NSE actually traded. Nothing broke, nothing
// logged, and every downstream number — momentum, 52-week strength, backtest
// horizons — was computed over a calendar with holes and then reported to two
// decimal places. Unmonitored ingest is worse than a loud failure: it produces
// confident, wrong output.
//
// The index is the reference calendar. If NIFTY 50 printed a close on a date,
// the market was open, and a price table with no rows for that date is missing
// data — not observing a holiday. That single comparison catches the whole
// class of problem without needing an exchange holiday list.
//
// Pure functions first (findGaps/checkFreshness) so the logic is testable
// without a database; the fetching wrapper is the thin part.

const YahooFinance = require('yahoo-finance2').default;
const { createClient } = require('@supabase/supabase-js');

const yf = new YahooFinance({ suppressNotices: ['yahooSurvey'] });
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

const INDEX = '^NSEI';

/**
 * Sessions the index traded that the table never ingested.
 *
 * Bounded at BOTH ends, and both bounds matter:
 *
 *   · `since` — a table that only starts in May must not be reported as missing
 *     all of April.
 *   · the table's own last row — bhavcopy publishes hours after the close, so
 *     the index prints today's bar before the price feed does. Counting that as
 *     a "missing session" would raise a false alarm every single afternoon.
 *     A hole is only a hole once the feed has moved PAST it; anything at or
 *     after the last ingested date is merely not-yet-arrived, which is what
 *     checkFreshness is for.
 */
function findGaps(tableDates, indexDates, since) {
  const sorted = [...tableDates].sort();
  const have = new Set(tableDates);
  const from = since || (sorted.length ? sorted[0] : null);
  const until = sorted[sorted.length - 1];
  if (!from || !until) return [];
  return indexDates.filter(d => d >= from && d < until && !have.has(d)).sort();
}

/**
 * Gaps that are real, understood, and can never be filled.
 *
 * An entry here is not a mute button. It is a claim that the cause is known and
 * the data is unrecoverable, which is why each one has to carry its reason —
 * a date silenced without a stated cause is indistinguishable from one silenced
 * because it was inconvenient. Dates NOT declared here still raise the banner,
 * so a recorder that breaks tomorrow is exactly as loud as it ever was.
 *
 * The point of declaring them is that a warning which can never be cleared
 * gets ignored, and then the next real gap is ignored with it.
 */
// 2026-11-30 below, in all three tables, has one cause: GitHub started the
// Market Data Sync run for the 30 Nov slot (46572863518) at 09:32 IST on 1 Dec,
// 13.5 h late and inside the next session. scraper/sessionClock.js has the
// whole account and the guards that now refuse each of these writes.
// 2026-12-08/09/10/14 below have the same root: GitHub's scheduler, ever later
// (10.7 h, 14.9 h, 17.2 h and 21.4 h after those slots' 19:00 IST cron).
const ACKNOWLEDGED_GAPS = {
  stock_pick_snapshots: {
    dates: ['2026-07-16', '2026-07-17', '2026-11-19', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-14'],
    reason: '2026-07-16/17: daily recording fired lazily off a page view and set its done-flag before the write landed (it runs on a timer in dailyJobs.js now). 2026-11-19: the snapshot was written only by the laptop\'s timer, and the laptop slept with its lid shut through 2026-11-20 (pmset: Clamshell Sleep; every Supabase request in the maintenance wakes failed with "fetch failed"); when it woke, 11-20 had traded, so the job took 11-20 instead. The snapshot now also runs in the Market Data Sync workflow right after bhavcopy (backend/scripts/snapshotPicks.js). 2026-11-30: the workflow ran at 09:32 IST on 12-01, inside the next session, and with no 11-30 52-week file the snapshot dated itself by the newest one and wrote 11-30\'s ranking over the 11-27 snapshot instead (the gateway repeated it through the afternoon). 11-27 was restored on 2026-12-02 from backups/stock_pick_snapshots/inc-2026-11-28T2354Z, and the 15 picks emissions the overwrite added were removed; the overwritten rows are kept in backups/repairs/2026-12-02-late-run/. Snapshots are now refused once the next session has begun and whenever their date is not the prices\' date (snapshotWriteProblem in dailyJobs.js). 2026-12-01: the gateway wrote it at 14:05 IST on 12-02, inside the 12-02 session, ranking on inputs that included the 12-01 rows of a 09:32 intraday movers table; deleted on 2026-12-03 (copy in backups/repairs/2026-12-02-late-run/). 2026-12-02: no Market Data Sync run came between 17:25 IST on 12-02, before that day\'s bhavcopy was published, and 21:29 IST on 12-03, so 12-02\'s prices arrived only after 12-03 had traded; that run stored both sessions and snapshotted 12-03. 2026-12-08/09/10/14: the snapshot needs that day\'s bhavcopy, which only the workflow fetched, and GitHub started it ever later (every workflow in the repo alike). The 12-08 slot (run 48194083750, 05:43 IST on 12-09) met HTTP 403 from NSE on every request and stored no bhavcopy; the 12-09 slot began 09:54 IST on 12-10 (48471734661), the 12-10 slot 12:13 IST on 12-11 (48730544406) and the 12-14 slot 16:26 IST on 12-15 (49523845109) — each after the next session had opened, so each snapshot step refused, as it should. The gateway now fetches bhavcopy and the 52-week file itself (runArchiveSync in dailyJobs.js). A snapshot reconstructed after the fact is not the same evidence, so none of these can be recovered.',
  },
  volume_gainers: {
    dates: ['2026-11-02', '2026-11-30', '2026-12-01', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-14'],
    reason: '2026-11-02: NSE switched the live-analysis payload from numbers to display strings ("84.53 L", "10.06 Cr", "51.83 K") between the 10-30 and 11-02 runs; Postgres rejected them at the upsert and the scraper wrote nothing. Fixed in scraper/nseNumber.js. 2026-11-30: the workflow for that day ran at 09:32 IST on 12-01, when the page already held 12-01\'s first seventeen minutes; payloads for a session still in progress are now refused (scraper/sessionClock.js). 2026-12-01: that 09:32 table was stored as 12-01 (median NIFTY-50 turnover 7,184 lakh against 42,000-90,000 on the days around it) and deleted on 2026-12-02 (copy in backups/repairs/2026-12-02-late-run/); GitHub then started the 12-01 slot about 22 h late (run 46875981800, 17:25 IST on 12-02), when the page already held 12-02, so no 12-01 closing table was ever read. 2026-12-08: that slot\'s run (48194083750, 05:43 IST on 12-09) got HTTP 403 on all three attempts, and the next run began after 12-09 had opened. 2026-12-09, 12-10, 12-14: those slots began at 09:54 IST on 12-10, 12:13 IST on 12-11 and 16:26 IST on 12-15; the first two found the next session in progress and refused it, the third found the next session\'s closing table. Nothing but that workflow writes this table. The endpoint only ever serves the latest session, so none of these days can be re-scraped. (top_gainers_losers lost 11-30, 12-01, 12-08, 12-09, 12-10 and 12-14 the same way; it is not a monitored feed.)',
  },
  nse_52_week_high_low: {
    dates: ['2026-11-30'],
    reason: 'The scraper chose files by the run\'s clock (today\'s, else yesterday\'s), and the 11-30 run started at 09:32 IST on 12-01, after 12-01\'s file was out, so it stored 12-01 and never asked for 11-30. The file is still in NSE\'s archive but is deliberately NOT backfilled: record52wHighs dates a new high at the first snapshot that revealed it, and the highs 11-30\'s file would reveal are already recorded at 12-01, on 12-01. Inserting 11-30 now would write fresh `recorded` high_52w rows dated 11-30 on 12-02 — after the outcome had begun — and attribute those highs twice. The scraper now fetches forward from the newest stored file, never behind it (scraper/fifty_two_week_high_low.js).',
  },
};

/** Split found gaps into ones worth an alarm and ones already accounted for. */
function partitionGaps(gaps, acknowledged) {
  const known = new Set(acknowledged?.dates || []);
  return {
    gaps: gaps.filter(d => !known.has(d)),
    acknowledged: gaps.filter(d => known.has(d)),
  };
}

/**
 * How stale a feed is, measured in index sessions rather than calendar days —
 * a feed last written on Friday is not "3 days behind" on Monday, it is current.
 *
 * `graceSessions` exists because feeds legitimately land late: the bhavcopy for
 * a session publishes after the close, so being one session behind during
 * market hours is normal, not an outage.
 */
function checkFreshness(lastDate, indexDates, { graceSessions = 1 } = {}) {
  if (!lastDate) return { lastDate: null, sessionsBehind: null, stale: true };
  const after = indexDates.filter(d => d > lastDate);
  return {
    lastDate,
    sessionsBehind: after.length,
    stale: after.length > graceSessions,
  };
}

/**
 * Distinct dates present in `table`, ascending.
 *
 * `probeSymbol` is the whole trick. These tables hold one row per symbol per
 * session, so paging them just to learn which DATES exist read 217,000 rows of
 * nse_bhavcopy — 5.8 MB — to discover 78 distinct days, on every check. A
 * symbol that trades every session answers the same question in 78 rows.
 *
 * The probe must be a name that never misses a session, or a real gap would be
 * indistinguishable from that one stock not trading. RELIANCE is the same
 * choice marketSeries makes for the trading calendar.
 */
async function fetchDates(table, col, probeSymbol) {
  const PAGE = 1000;
  const seen = new Set();
  let offset = 0;
  for (;;) {
    let q = supabase.from(table).select(col).order(col, { ascending: true });
    if (probeSymbol) q = q.eq('symbol', probeSymbol);
    const { data, error } = await q.range(offset, offset + PAGE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    for (const r of data || []) seen.add(String(r[col]).slice(0, 10));
    if (!data || data.length < PAGE) break;
    offset += PAGE;
  }
  return [...seen].sort();
}

/** Index sessions since `period1`, as ascending YYYY-MM-DD. */
async function fetchIndexDates(period1) {
  const c = await yf.chart(INDEX, { period1, interval: '1d' });
  return (c.quotes || []).filter(q => q.close != null)
    .map(q => q.date.toISOString().slice(0, 10)).sort();
}

// Feeds worth watching, with how late each is allowed to be. nse_bhavcopy is
// the one everything else derives from, so it gets the tightest grace.
// `probe` names a symbol present every session, so the date list costs a few
// dozen rows instead of the whole table. Feeds with no such guarantee (a stock
// only appears in volume_gainers on days it surged) are read in full, which is
// affordable because those tables are far smaller.
// `checkGaps: false` for feeds whose write days are not the index's trading
// days. The macro recorder runs on its own schedule — GitHub Actions on
// weekdays, dailyJobs whenever the server is up — so every weekend would show
// as a "missing session" and the banner would cry wolf permanently. Freshness
// is still checked, which is the question that matters: has the automation
// stopped?
const FEEDS = [
  { table: 'nse_bhavcopy',           col: 'trade_date', grace: 1, label: 'Bhavcopy (prices)',   probe: 'RELIANCE' },
  { table: 'nse_52_week_high_low',   col: 'trade_date', grace: 2, label: '52-week highs/lows',  probe: 'RELIANCE' },
  { table: 'volume_gainers',         col: 'trade_date', grace: 2, label: 'Volume gainers' },
  { table: 'stock_pick_snapshots',   col: 'snap_date',  grace: 2, label: 'Published picks' },
  // One row per session, written by the Market Data Sync workflow. Added after
  // 2026-11-13, when NSE started refusing the scraper's homepage handshake and
  // the day's row only existed because someone noticed GitHub's failure email.
  // NSE serves only the latest session, so a missed day is lost on the evening
  // of the next one. One session of grace, not two: two kept 12-01's hole green
  // through all of 12-02, the only day it could still be fetched, and would
  // have turned red on 12-03 when nothing could be done. Red while the next
  // session trades is the alarm with time left to act on it.
  { table: 'fii_dii_activity',       col: 'trade_date', grace: 1, label: 'FII / DII flows' },
  // A stalled macro sync is invisible otherwise: the panel keeps rendering
  // last week's regime with no indication that nothing has updated it. Three
  // sessions of grace covers a long weekend plus one missed run.
  { table: 'macro_signal_snapshots', col: 'snap_date',  grace: 3, label: 'Macro regime', checkGaps: false },
];

/**
 * Check every feed against the index calendar.
 *
 * Returns `ok: false` when anything is stale or has holes, so a caller can log
 * loudly or a UI can show a banner. Individual feed failures degrade to an
 * `error` on that row rather than sinking the whole report — a health check
 * that dies when one thing is broken is useless precisely when it is needed.
 */
async function checkDataHealth({ since = '2026-04-01' } = {}) {
  const indexDates = await fetchIndexDates(since);
  const feeds = [];

  for (const f of FEEDS) {
    try {
      const dates = await fetchDates(f.table, f.col, f.probe);
      const declared = ACKNOWLEDGED_GAPS[f.table];
      const found = f.checkGaps === false ? [] : findGaps(dates, indexDates);
      const { gaps, acknowledged } = partitionGaps(found, declared);
      const fresh = checkFreshness(dates[dates.length - 1], indexDates, { graceSessions: f.grace });
      feeds.push({
        table: f.table, label: f.label,
        first: dates[0] || null, last: fresh.lastDate,
        sessions: dates.length,
        sessionsBehind: fresh.sessionsBehind,
        stale: fresh.stale,
        gaps,
        // Reported so the fact survives in the payload, but deliberately not
        // part of `ok` — nothing downstream can act on it.
        acknowledged,
        acknowledgedReason: acknowledged.length ? declared.reason : null,
        ok: !fresh.stale && gaps.length === 0,
      });
    } catch (err) {
      feeds.push({ table: f.table, label: f.label, ok: false, error: err.message });
    }
  }

  return {
    index: { symbol: INDEX, sessions: indexDates.length, last: indexDates[indexDates.length - 1] || null },
    feeds,
    ok: feeds.every(f => f.ok),
    checkedAt: new Date().toISOString(),
  };
}

/** One-line-per-problem log. Silent when everything is healthy. */
function logDataHealth(report) {
  if (report.ok) return;
  for (const f of report.feeds) {
    if (f.ok) continue;
    if (f.error) { console.error(`[data-health] ${f.table}: check failed — ${f.error}`); continue; }
    if (f.stale) console.error(`[data-health] ${f.table}: ${f.sessionsBehind} session(s) behind (last ${f.last})`);
    if (f.gaps?.length) console.error(`[data-health] ${f.table}: missing ${f.gaps.length} traded session(s) — ${f.gaps.join(', ')}`);
  }
}

module.exports = {
  checkDataHealth, logDataHealth, findGaps, checkFreshness,
  partitionGaps, ACKNOWLEDGED_GAPS, FEEDS,
};
