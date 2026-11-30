// ─── Recording signal emissions ──────────────────────────────────────────────
//
// Turns the registry's detectors loose on stored bhavcopy and writes every
// firing to signal_emissions, plus mirrors the two signals that were already
// being captured elsewhere (published picks, 52-week highs) into the same table
// so one scorer can read them all.
//
// Insert-only conflict handling makes every run idempotent: a daily run, a
// re-run after a crash, and a full backfill are the same operation, which is
// what stops the record from developing the holes it exists to detect.
//
// The liquidity floor is a judgement call, stated rather than hidden: a signal
// firing on a stock with ₹20 lakh of daily turnover is not actionable, and
// including such names would let the scorecard be carried by prices nobody
// could have traded at.

const { createClient } = require('../auth/database');
const { buildSeries } = require('../backtest/indicators');
const { detectAll, PRICE_SIGNALS } = require('./registry');
const { ruleFingerprint, versionEmission, seriesInputs } = require('./audit');
const { PRICE_RULE_VERSION } = require('./ruleVersions');
const { DEFAULT_COST_MODEL } = require('../signalScoring');
// The rule is record52wHighs itself, so that is what is fingerprinted. This
// used to be the whole file, which meant adding any OTHER recorder below —
// three were added in November 2026 — gave the 52-week-high record a new
// version each time and split its history for no change in what it records.
// (Function declarations are hoisted, so the reference is valid here.)
const HIGH_RULE_VERSION = ruleFingerprint('high-52w', [record52wHighs.toString()]);

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

const MIN_MEDIAN_TURNOVER_LACS = 100; // ₹1 crore/day median over the window
const UPSERT_CHUNK = 50; // causal input snapshots are larger than scalar emissions

async function fetchAll(table, cols, applyFilters) {
  const PAGE = 1000;
  let offset = 0;
  const out = [];
  for (;;) {
    let q = supabase.from(table).select(cols).range(offset, offset + PAGE - 1);
    if (applyFilters) q = applyFilters(q);
    const { data, error } = await q;
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...(data || []));
    if (!data || data.length < PAGE) break;
    offset += PAGE;
  }
  return out;
}

const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * symbol -> ascending candle array, EQ series only.
 *
 * EQ only is not a filter of convenience: BE/BZ series carry trade-to-trade and
 * surveillance restrictions, and their prints are not comparable to the EQ
 * closes every indicator in this codebase is built on.
 */
async function loadCandles() {
  // One query, every EQ row. A two-step version was tried — screen liquid names
  // on the latest session, then fetch history only for those — and it did cut
  // the read from 29 MB to 18 MB. It was reverted: it produced 4,813 emissions
  // where the full scan produces 7,234, because a stock that was quiet on the
  // single probe day was dropped even though its MEDIAN turnover clears the
  // floor comfortably. Narrowing which symbols get scored to save egress is
  // exactly the kind of silent sample change this module exists to avoid.
  //
  // The read is instead made rare rather than small: dailyJobs only calls this
  // when bhavcopy has advanced past the newest recorded emission, so it runs
  // about once a session instead of every 30 minutes.
  //
  // `open` is not selected — buildSeries exposes it but no detector reads it.
  const rows = await fetchAll('nse_bhavcopy',
    'trade_date,symbol,high,low,close,volume,turnover_lacs',
    (q) => q.eq('series', 'EQ').order('trade_date', { ascending: true }));

  const bySymbol = new Map();
  for (const r of rows) {
    if (r.close == null || r.high == null || r.low == null) continue;
    if (!bySymbol.has(r.symbol)) bySymbol.set(r.symbol, []);
    bySymbol.get(r.symbol).push({
      date: r.trade_date, high: r.high, low: r.low,
      close: r.close, volume: r.volume || 0, turnover: r.turnover_lacs || 0,
    });
  }

  // Drop the illiquid tail before any detector sees it.
  const liquid = new Map();
  let dropped = 0;
  for (const [sym, candles] of bySymbol) {
    if (median(candles.map(c => c.turnover)) < MIN_MEDIAN_TURNOVER_LACS) { dropped++; continue; }
    liquid.set(sym, candles);
  }
  return { bySymbol: liquid, illiquidDropped: dropped, symbolsSeen: bySymbol.size };
}

async function upsertEmissions(rows) {
  let saved = 0;
  for (let i = 0; i < rows.length; i += UPSERT_CHUNK) {
    const chunk = rows.slice(i, i + UPSERT_CHUNK);
    const { data, error } = await supabase.from('signal_emissions')
      .upsert(chunk, { onConflict: 'signal,snap_date,symbol', ignoreDuplicates: true }).select('signal');
    if (error) throw new Error(`signal_emissions: ${error.message}`);
    saved += data?.length || 0;
  }
  return saved;
}

/** Run the price detectors over stored bhavcopy and persist every firing. */
async function recordPriceSignals({ fromDate = null } = {}) {
  const { bySymbol, illiquidDropped, symbolsSeen } = await loadCandles();
  const rows = [];
  let skippedShort = 0;
  const minBarsNeeded = Math.min(...PRICE_SIGNALS.map(s => s.minBars));

  for (const [symbol, candles] of bySymbol) {
    if (candles.length <= minBarsNeeded) { skippedShort++; continue; }
    const S = buildSeries(candles);
    for (const hit of detectAll(S, { fromDate })) {
      const index = S.dates.indexOf(hit.date);
      rows.push(versionEmission(
        { signal: hit.signal, snap_date: hit.date, symbol, source: 'reconstructed', meta: { ...hit.meta, costModel: DEFAULT_COST_MODEL } },
        PRICE_RULE_VERSION, seriesInputs(S, index),
      ));
    }
  }

  const saved = await upsertEmissions(rows);
  const byName = {};
  for (const r of rows) byName[r.signal] = (byName[r.signal] || 0) + 1;
  return { saved, byName, symbols: bySymbol.size, symbolsSeen, illiquidDropped, skippedShort };
}

/**
 * Mirror the published picks into signal_emissions as `recorded` rows.
 *
 * They stay in stock_pick_snapshots as the system of record — this is a copy so
 * that one scorer can compare picks against price signals on identical terms.
 */
async function recordPickSignals({ fromDate = null } = {}) {
  const snaps = await fetchAll('stock_pick_snapshots', 'snap_date,symbol,rank,composite',
    (q) => (fromDate ? q.gte('snap_date', fromDate) : q));
  const rows = [];
  for (const s of snaps) {
    const meta = { rank: s.rank, composite: s.composite };
    rows.push({ signal: 'picks_top25', snap_date: s.snap_date, symbol: s.symbol, source: 'recorded', meta });
    if (s.rank <= 10) rows.push({ signal: 'picks_top10', snap_date: s.snap_date, symbol: s.symbol, source: 'recorded', meta });
  }
  return { saved: await upsertEmissions(rows) };
}

/**
 * New 52-week highs, from the daily snapshot NSE publishes.
 *
 * The table is a running snapshot: each row carries the trailing 52-week high
 * and the date it was set. The obvious test — `high_date === trade_date` — never
 * matches, because NSE computes the file as of the previous session, so
 * `high_date` is at most trade_date − 1. That silently recorded nothing at all
 * until the scorecard reported the signal as "never recorded".
 *
 * A new high is therefore a CHANGE in `high_date` between one snapshot and the
 * next for the same symbol. The emission is dated at the snapshot that revealed
 * it, not at the session the high was actually set: the later date is the first
 * one on which a user could have acted, and dating it earlier would score the
 * signal on a move nobody could have traded.
 */
async function record52wHighs({ fromDate = null } = {}) {
  const rows52 = await fetchAll('nse_52_week_high_low', 'trade_date,symbol,series,adjusted_52_week_high,high_date',
    (q) => (fromDate ? q.gte('trade_date', fromDate) : q));

  // symbol -> snapshots in date order
  const bySymbol = new Map();
  for (const r of rows52) {
    if (r.series && r.series !== 'EQ') continue;
    if (!r.high_date) continue;
    if (!bySymbol.has(r.symbol)) bySymbol.set(r.symbol, []);
    bySymbol.get(r.symbol).push(r);
  }

  const rows = [];
  for (const [symbol, snaps] of bySymbol) {
    snaps.sort((a, b) => String(a.trade_date).localeCompare(String(b.trade_date)));
    for (let i = 1; i < snaps.length; i++) {
      const prev = String(snaps[i - 1].high_date).slice(0, 10);
      const curr = String(snaps[i].high_date).slice(0, 10);
      // Only a FORWARD move counts. The trailing window also drops old highs off
      // the back, which moves high_date backwards — that is a high expiring, not
      // a new one being set.
      if (curr <= prev) continue;
      rows.push(versionEmission({
        signal: 'high_52w', snap_date: snaps[i].trade_date, symbol, source: 'recorded',
        meta: { high: snaps[i].adjusted_52_week_high, highSetOn: curr, costModel: DEFAULT_COST_MODEL },
      }, HIGH_RULE_VERSION, { previousSnapshot: snaps[i - 1], snapshot: snaps[i] }));
    }
  }
  return { saved: await upsertEmissions(rows) };
}

// Market-wide severity is retained separately from Indian per-stock detectors.
// Availability is the recording time, never backdated to a lagged OAS date.
async function recordUsRiskSeverity(snapshot, { db = supabase, now = () => new Date() } = {}) {
  if (snapshot.state === 'INCOMPLETE') return { skipped: 'incomplete inputs' };
  const name = `us_risk_severity@${snapshot.ruleVersion}`;
  const { data, error } = await db.from('signal_emissions').select('snap_date,meta')
    .eq('signal', name).eq('symbol', 'SPY').order('snap_date', { ascending: false }).limit(1);
  if (error) throw new Error('Severity recording lookup failed');
  const previous = data?.[0];
  if (previous?.meta?.asOf > snapshot.asOf) return { skipped: 'older input date' };
  if (previous?.meta?.tier === snapshot.state) return { skipped: 'same tier; no transition' };
  const captured = now().toISOString();
  const row = versionEmission({ signal: 'us_risk_severity', symbol: 'SPY', snap_date: captured.slice(0, 10), source: 'recorded',
    meta: { market: 'US', tier: snapshot.state, priorTier: previous?.meta?.tier || null, asOf: snapshot.asOf, capturedAt: captured, costModel: DEFAULT_COST_MODEL } },
    snapshot.ruleVersion, { metrics: snapshot.metrics, inputs: snapshot.inputs, rules: snapshot.rules, flags: snapshot.flags || [], vintages: snapshot.vintages || [], availableAt: captured });
  const written = await db.from('signal_emissions').upsert([row], { onConflict: 'signal,snap_date,symbol', ignoreDuplicates: true }).select('signal');
  if (written.error) throw new Error('Severity transition could not be recorded');
  return { saved: written.data?.length || 0, capturedAt: captured, dailySnapshot: true };
}

// These flags do not alter the base tier. Store trigger and clear transitions
// separately, retaining the canonical registry identity in meta.signal.
async function recordUsRiskFlags(snapshot, { db = supabase, now = () => new Date() } = {}) {
  if (snapshot.state === 'INCOMPLETE') return { saved: 0, skipped: 'incomplete inputs' };
  let saved = 0;
  for (const flag of snapshot.flags || []) {
    if (typeof flag.triggered !== 'boolean') continue;
    const { data, error } = await db.from('signal_emissions').select('meta')
      .eq('meta->>signal', flag.signal).eq('meta->>ruleVersion', snapshot.ruleVersion)
      .eq('symbol', 'SPY').order('created_at', { ascending: false }).limit(1);
    if (error) throw Error('Risk flag recording lookup failed');
    const previous = data?.[0]?.meta;
    if (previous?.asOf > snapshot.asOf) continue;
    if (previous?.triggered === flag.triggered || (!previous && !flag.triggered)) continue;
    const captured = now().toISOString();
    const row = versionEmission({ signal: flag.signal, symbol: 'SPY', snap_date: captured.slice(0, 10), source: 'recorded',
      meta: { market: 'US', triggered: flag.triggered, event: flag.triggered ? 'triggered' : 'cleared', asOf: snapshot.asOf, capturedAt: captured } },
      snapshot.ruleVersion, { metrics: snapshot.metrics, checks: flag.checks, vintages: snapshot.vintages, rules: snapshot.rules, availableAt: captured });
    row.signal += flag.triggered ? '/triggered' : '/cleared';
    const result = await db.from('signal_emissions').upsert([row], { onConflict: 'signal,snap_date,symbol', ignoreDuplicates: true }).select('signal');
    if (result.error) throw Error('Risk flag transition could not be saved');
    saved += result.data?.length || 0;
  }
  return { saved };
}

/**
 * Money-flow regime (riskRegime.js): record the verdict when it CHANGES,
 * before anything that follows exists.
 *
 * Transitions, not states — a NEUTRAL that holds for six weeks is one call,
 * not thirty rows of evidence. What is written is `snapshot.settled`: the
 * replay's last completed session, computed from daily closes alone. It is
 * never the live word, which takes the 10Y from a live quote and so depends on
 * the hour the job happens to run (see the header of riskRegime.js). snap_date
 * is that session, so one session can hold at most one transition and a re-run
 * at any later hour finds the same answer and writes nothing; capturedAt in
 * meta is the proof of when the row was written.
 */
async function recordRiskRegime(snapshot, { db = supabase, now = () => new Date() } = {}) {
  const settled = snapshot?.settled;
  return recordRegimeTransition(snapshot, {
    signal: 'risk_regime', symbol: 'SPY', market: 'US', db, now,
    readings: settled && { yield: settled.yield, yield1mo: settled.yield1mo, spyTlt1mo: settled.spyTlt1mo, hygLqd1mo: settled.hygLqd1mo },
    source: 'Yahoo daily closes — ^TNX, SPY, TLT, HYG, LQD',
  });
}

/**
 * India money flow (indiaMoneyFlow.js): the same transition record, anchored
 * on NIFTY 50. One difference, on purpose: a session's transition may only be
 * written before the NEXT NSE open (`deadline`, 09:15 IST of the following
 * weekday). Past it, part of the outcome exists, and a row labelled recorded
 * would know some of its own answer — the session is left to the replay, as
 * the RRG recorder leaves a missed week. The US recorder gets the same
 * guarantee from its schedule; this one runs overnight in India, where a Mac
 * that slept through the night would otherwise write the evening's word the
 * next afternoon.
 */
async function recordIndiaRiskRegime(snapshot, { deadline, db = supabase, now = () => new Date() } = {}) {
  const settled = snapshot?.settled;
  if (deadline && settled?.date && now().getTime() >= new Date(deadline).getTime()) {
    return { saved: 0, skipped: 'past the next NSE open — left to the replay', sessionDate: settled.date };
  }
  return recordRegimeTransition(snapshot, {
    signal: 'india_risk_regime', symbol: 'NIFTY 50', market: 'IN', db, now,
    readings: settled && { stocksGilts1mo: settled.stocksGilts1mo, smallcap1mo: settled.smallcap1mo, rupee1mo: settled.rupee1mo, usdInr: settled.usdInr },
    source: 'NSE ind_close_all archive — NIFTY 50, NIFTY SMALLCAP 250, NIFTY 10 yr Benchmark G-Sec (clean price); Yahoo INR=X, prior London close',
  });
}

/** The shared core of both money-flow recorders: one row per change of verdict, keyed on the session. */
async function recordRegimeTransition(snapshot, { signal, symbol, market, readings, source, db, now }) {
  const settled = snapshot?.settled;
  if (!settled?.date || !settled.label) return { saved: 0, skipped: 'no settled session' };
  const name = `${signal}@${snapshot.ruleVersion}`;
  const { data, error } = await db.from('signal_emissions').select('snap_date,meta')
    .eq('signal', name).eq('symbol', symbol).order('snap_date', { ascending: false }).limit(1);
  if (error) throw new Error(`${signal} recording lookup failed`);
  const previous = data?.[0];
  if (previous?.snap_date > settled.date) return { saved: 0, skipped: 'older session' };
  if (previous?.meta?.verdict === settled.label) return { saved: 0, skipped: 'same verdict; no transition' };
  const captured = now().toISOString();
  const row = versionEmission({ signal, symbol, snap_date: settled.date, source: 'recorded',
    meta: { market, verdict: settled.label, priorVerdict: previous?.meta?.verdict || null, score: settled.score, asOf: settled.date, capturedAt: captured } },
    snapshot.ruleVersion, { readings, scores: settled.scores, rules: snapshot.rules, source, availableAt: captured });
  const written = await db.from('signal_emissions').upsert([row], { onConflict: 'signal,snap_date,symbol', ignoreDuplicates: true }).select('signal');
  if (written.error) throw new Error(`${signal} transition could not be recorded`);
  return { saved: written.data?.length || 0, verdict: settled.label, priorVerdict: previous?.meta?.verdict || null, sessionDate: settled.date };
}

/**
 * RRG quadrant entries (rrg/rotation.js): write the entries of ONE completed
 * week, the weekend it completed.
 *
 * `deadline` is the moment that week's outcome starts to exist — the next
 * week's opening bell. A row written after it would be labelled recorded
 * while knowing part of its own answer, which is the one thing the label
 * promises it does not; past the deadline the week is left to the
 * reconstruction, where it belongs. Insert-only on (signal, week, symbol), so
 * a re-run over the same weekend is a no-op.
 *
 * `group` writes a pool scored apart from the sectors (rrg/universe.js themes)
 * under its own names — us_rrg_theme_enter_* — named by the same function the
 * scorer reads them back with.
 */
async function recordRrgEntries(entries, { week, market = 'US', benchmark = 'SPY', group = null, ruleVersion, deadline, db = supabase, now = () => new Date() } = {}) {
  if (!week || !ruleVersion) throw new Error('recordRrgEntries needs a week and a rule version');
  const { signalName } = require('../rrg/rotation');
  const at = now();
  if (deadline && at.getTime() >= new Date(deadline).getTime()) return { saved: 0, week, skipped: 'past the next open — left to the reconstruction' };
  const mine = (entries || []).filter(e => e.date === week);
  if (!mine.length) return { saved: 0, week, entries: 0 };
  const captured = at.toISOString();
  const rows = mine.map(e => versionEmission({
    signal: signalName(market, e.to, group), symbol: e.symbol, snap_date: week, source: 'recorded',
    meta: { market, benchmark, ...(group ? { group } : {}), from: e.from, to: e.to, asOf: week, capturedAt: captured },
  }, ruleVersion, { rsRatio: e.rsRatio, rsMomentum: e.rsMomentum, previousWeek: e.prev || null, availableAt: captured }));
  const written = await db.from('signal_emissions').upsert(rows, { onConflict: 'signal,snap_date,symbol', ignoreDuplicates: true }).select('signal');
  if (written.error) throw new Error('RRG entries could not be recorded');
  return { saved: written.data?.length || 0, week, entries: mine.length };
}

/** Everything, in one idempotent pass. Safe to run daily or over all history. */
async function recordAll({ fromDate = null } = {}) {
  const price = await recordPriceSignals({ fromDate });
  const picks = await recordPickSignals({ fromDate });
  const highs = await record52wHighs({ fromDate });
  return { price, picks, highs, fromDate, recordedAt: new Date().toISOString() };
}

module.exports = { recordRrgEntries, recordRiskRegime, recordIndiaRiskRegime, recordUsRiskFlags, recordUsRiskSeverity, recordAll, recordPriceSignals, recordPickSignals, record52wHighs, loadCandles, PRICE_RULE_VERSION, MIN_MEDIAN_TURNOVER_LACS };
