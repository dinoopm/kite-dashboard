// ─── Volume thrust on NSE indices, scored ────────────────────────────────────
//
// The Signal Engine draws lime bars on an index's volume: the `volume_thrust`
// rule (volume ≥ 2× its 20-session baseline on an up close, first day of a run)
// run on NSE's index volume — shares traded across the constituents, from the
// daily ind_close_all archive cached by ../indexVolume.js. volume_thrust's own
// record is measured on single stocks; an index's volume is a sum over 50 to
// 500 of them, so its thrust is a different event and is scored here, apart.
//
// Decisions, each of which changes what the number means:
//
// 1. One detector. Firings come from registry.volumeThrust itself, fed a
//    series built from the archive — not a copy of the rule — so the bars the
//    stock recorder fires on and the bars scored here cannot drift apart.
//
// 2. One calendar. The archive holds every index for every session, NIFTY 50
//    included, so closes, volume and the benchmark share a calendar by
//    construction. Horizons count sessions in it. A weekday with no file at
//    all is UNKNOWN (never fetched), not a holiday — NSE's 404 is cached as
//    `missing` only once it is old enough to be a holiday — so scoring starts
//    after the last unknown day rather than letting a hole shorten a window.
//
// 3. A baseline needs all twenty days. A day an index has no volume makes the
//    20-day average unknown for the next twenty, rather than averaging a zero
//    in — the same rule the chart applies (frontend/src/lib/indexVolume.js),
//    and for the same reason: an average over a hole manufactures thrusts.
//
// 4. Excess over NIFTY 50, which is therefore not in the universe — measured
//    against itself it would add rows of exactly zero. And beside it, the
//    same excess on EVERY session (`baseline`): over 2021-26 the charted
//    mid, small and sector indices beat NIFTY 50 on most 10-day windows
//    anyway, so "beat NIFTY 50 after a thrust" flatters the thrust exactly as
//    raw return flatters everything in a rising market. The question is
//    whether a thrust day does better than an ordinary day, and the
//    scorecard colours the badge by that comparison.
//
// 5. The universe is the indices the app charts (indexVolume.appIndexKeys),
//    which overlap heavily: NIFTY 100 contains NIFTY 50, NIFTY 500 contains
//    both, and a heavy market day fires a dozen of them at once. Counting
//    each as a firing would be one fact counted a dozen times, so the scorer
//    also returns the firings pooled by SESSION — each session's firings
//    averaged into one observation — and the scorecard leads with that.
//
// Reconstructed, not recorded: computed after the fact from an archive NSE
// does not revise, by a causal detector. Faithful, but a weaker standard than
// a row written the day it fired; nothing records these live yet.

const fs = require('fs');
const path = require('path');
const { volumeThrust } = require('./registry');
const { ruleFingerprint } = require('./audit');
const { PRICE_RULE_VERSION } = require('./ruleVersions');
const { scoreSignal, forwardReturn, windowSignTest, DEFAULT_COST_MODEL } = require('../signalScoring');
const iv = require('../indexVolume');

const BENCHMARK = 'NIFTY 50';
const AVG_PERIOD = 20; // registry buildSeries' vol20avg: the 20 bars ending at i-1
const MIN_BARS = 22;   // registry minBars for volume_thrust

/** The app's charted NSE indices, as archive names, benchmark excluded. */
function universe(keys = iv.appIndexKeys()) {
  return [...new Set(keys.map(iv.nseNameFor).filter(Boolean))].filter(n => n !== BENCHMARK).sort();
}

/**
 * Every cached day, read straight from disk (not through the store's memory
 * cache, which in a long-lived worker can still hold a day from before it was
 * refetched with closes).
 *
 * @returns {{ sessions: [{date, rows}], unknown: string[], stale: string[] }}
 *   unknown  weekdays between the first and last cached day with no file
 *   stale    sessions cached before rows carried OHLC — no closes yet
 */
function loadArchive(dir = iv.DEFAULT_DIR) {
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort(); } catch { /* no cache yet */ }
  const byDate = new Map();
  for (const f of files) {
    try { byDate.set(f.slice(0, 10), JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch { /* half-written or corrupt: treated as unknown */ }
  }
  const dates = [...byDate.keys()];
  if (!dates.length) return { sessions: [], unknown: [], stale: [] };
  const sessions = [], unknown = [], stale = [];
  for (const d of iv.weekdaysBetween(dates[0], dates[dates.length - 1])) {
    const day = byDate.get(d);
    if (!day) unknown.push(d);
    else if (day.missing) continue; // a holiday NSE published no file for
    else if (iv.isStale(day)) stale.push(d);
    else sessions.push({ date: d, rows: day.rows || {} });
  }
  return { sessions, unknown, stale };
}

/**
 * The sessions after the last day that cannot be used. A hole mid-series
 * would make "10 sessions later" silently mean 11, so rather than score
 * across one the window starts after it, and the caller reports what was cut.
 */
function usableSessions({ sessions, unknown, stale }) {
  const holes = [...unknown, ...stale].sort();
  const lastHole = holes[holes.length - 1];
  return { sessions: lastHole ? sessions.filter(s => s.date > lastHole) : sessions, holes };
}

/** registry.volumeThrust's series shape, for one index, on the archive calendar. */
function buildThrustSeries(sessions, name) {
  const R = iv.ROW;
  const rows = sessions.map(s => s.rows[name] || null);
  const volumes = rows.map(r => (r && r[R.VOLUME] > 0 ? r[R.VOLUME] : null));
  const closes = rows.map(r => (r && Number.isFinite(r[R.CLOSE]) ? r[R.CLOSE] : null));
  const vol20avg = volumes.map((_, i) => {
    if (i < AVG_PERIOD) return null;
    let sum = 0;
    for (let k = i - AVG_PERIOD; k < i; k++) { if (volumes[k] == null) return null; sum += volumes[k]; }
    return sum / AVG_PERIOD;
  });
  // signalScoring's series shape: entry at the firing-day close; lows for the
  // adverse-move figure, which stays unresolved where a low is missing.
  const bars = sessions.map((s, i) => ({ date: s.date, close: closes[i], low: rows[i] && Number.isFinite(rows[i][R.LOW]) ? rows[i][R.LOW] : null }));
  return { volumes, closes, vol20avg, bars };
}

/**
 * Thrust firings for each index. A bar whose predecessor has no baseline is
 * skipped: "first day of a run" cannot be told from "second day" there.
 */
function findFirings(sessions, names) {
  const firings = [];
  const seriesBySymbol = {};
  for (const name of names) {
    const S = buildThrustSeries(sessions, name);
    if (!S.closes.some(c => c != null)) continue;
    seriesBySymbol[name] = S.bars;
    for (let i = MIN_BARS; i < sessions.length; i++) {
      if (S.vol20avg[i - 1] == null) continue;
      const hit = volumeThrust(S, i);
      if (hit) firings.push({ symbol: name, date: sessions[i].date, volRatio: hit.volRatio });
    }
  }
  return { firings, seriesBySymbol };
}

// Covers the detector (through the price-rule fingerprint, which hashes the
// registry's detection code) and everything here that decides what fires or
// what it is measured against. Not the universe: an index added to the app's
// lists adds firings under the same rule.
const RULE_VERSION = ruleFingerprint('index-volume-thrust', [
  PRICE_RULE_VERSION, buildThrustSeries.toString(), findFirings.toString(), usableSessions.toString(), BENCHMARK, AVG_PERIOD, MIN_BARS,
]);

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * Every index's excess over the benchmark from each session, averaged into one
 * number per session — null where the window has not resolved. What holding
 * these indices did from that session, thrust or not.
 */
function sessionExcess(seriesBySymbol, benchmark, h) {
  const names = Object.keys(seriesBySymbol);
  return benchmark.map((_, i) => {
    const bR = forwardReturn(benchmark, i, h);
    if (bR == null) return null;
    const x = names.map(n => forwardReturn(seriesBySymbol[n], i, h)).filter(v => v != null).map(v => v - bR);
    return x.length ? mean(x) : null;
  });
}

/**
 * Firings pooled by session: each session's resolved firings averaged into one
 * observation, raw and in excess of the benchmark over the same window.
 * Sessions where nothing has resolved yet are counted as unresolved.
 *
 * Two window sign tests ride along (signalScoring.windowSignTest), because
 * overlapping 10- and 22-session windows on sessions days apart are not
 * independent evidence however many there are:
 *   windows    on the excess over the benchmark, for the generic headline
 *   vsSession  on each thrust session's excess MINUS the same indices'
 *              excess from that same session — the paired form of "did a
 *              thrust beat an ordinary day?", which is the question the
 *              badge's colour answers. Paired on the session, so a regime in
 *              which every index beat NIFTY 50 lifts both sides equally.
 */
function pooledBySession(firings, seriesBySymbol, benchmark, horizons) {
  const byDate = new Map();
  for (const f of firings) {
    if (!byDate.has(f.date)) byDate.set(f.date, []);
    byDate.get(f.date).push(f);
  }
  const out = {};
  for (const h of horizons) {
    const raw = [], excess = [], excessObs = [], diffObs = [];
    const ordinary = sessionExcess(seriesBySymbol, benchmark, h);
    let unresolved = 0;
    for (const [date, group] of byDate) {
      const bIdx = benchmark.findIndex(b => b.date === date);
      const bR = bIdx >= 0 ? forwardReturn(benchmark, bIdx, h) : null;
      const r = [], x = [];
      for (const f of group) {
        const s = seriesBySymbol[f.symbol];
        const idx = s.findIndex(b => b.date === date);
        const fr = forwardReturn(s, idx, h);
        if (fr == null) continue;
        r.push(fr);
        if (bR != null) x.push(fr - bR);
      }
      if (!r.length) { unresolved++; continue; }
      raw.push(mean(r));
      if (!x.length) continue;
      const sx = mean(x);
      excess.push(sx);
      excessObs.push({ pos: bIdx, excess: sx });
      if (ordinary[bIdx] != null) diffObs.push({ pos: bIdx, excess: sx - ordinary[bIdx] });
    }
    const diffs = diffObs.map(o => o.excess);
    out[`${h}d`] = {
      sessions: raw.length,
      unresolved,
      medianPct: median(raw),
      meanPct: mean(raw),
      hitRate: raw.length ? raw.filter(v => v > 0).length / raw.length : null,
      nExcess: excess.length,
      medianExcessPct: median(excess),
      meanExcessPct: mean(excess),
      hitRateExcess: excess.length ? excess.filter(v => v > 0).length / excess.length : null,
      windows: windowSignTest(excessObs, h),
      vsSession: { n: diffs.length, medianDiffPct: median(diffs), windows: windowSignTest(diffObs, h) },
    };
  }
  return out;
}

/**
 * The same pooled excess on every session, thrust or not: each session's
 * indices averaged into one observation. What holding these indices did
 * anyway, against which a thrust has to add something.
 */
function baselineBySession(sessions, seriesBySymbol, benchmark, horizons) {
  const out = {};
  for (const h of horizons) {
    const excess = sessionExcess(seriesBySymbol, benchmark, h).filter(v => v != null);
    out[`${h}d`] = {
      sessions: excess.length,
      medianExcessPct: median(excess),
      meanExcessPct: mean(excess),
      hitRateExcess: excess.length ? excess.filter(v => v > 0).length / excess.length : null,
    };
  }
  return out;
}

/**
 * Score the index thrusts over whatever usable archive is on disk.
 *
 * @returns {{ available: boolean, reason?: string, ruleVersion, benchmark,
 *   universe: string[], indicesWithData: number, firings, sessionsFired,
 *   stats (scoreSignal, per firing), pooled (per session), baseline (every
 *   session), period, holes }}
 */
function scoreIndexThrust({ dir = iv.DEFAULT_DIR, names = universe(), horizons = [5, 10, 22] } = {}) {
  const archive = loadArchive(dir);
  const { sessions, holes } = usableSessions(archive);
  const base = { ruleVersion: RULE_VERSION, benchmark: BENCHMARK, universe: names, holes: holes.length, unknownDays: archive.unknown.length, staleDays: archive.stale.length };
  if (sessions.length < MIN_BARS + Math.max(...horizons)) {
    const why = archive.stale.length
      ? `${archive.stale.length} cached sessions predate closes being kept and are being refetched from NSE's archive.`
      : archive.unknown.length ? `${archive.unknown.length} weekdays in the cache have never been fetched.` : 'The NSE index archive has not been cached yet — open any index chart to start it.';
    return { ...base, available: false, reason: `Not enough usable index history: ${sessions.length} sessions. ${why}` };
  }
  const benchmark = buildThrustSeries(sessions, BENCHMARK).bars;
  if (!benchmark.some(b => b.close != null)) return { ...base, available: false, reason: `${BENCHMARK} is not in the cached archive.` };

  const { firings, seriesBySymbol } = findFirings(sessions, names);
  const stats = scoreSignal(firings, seriesBySymbol, { horizons, benchmark, costModel: DEFAULT_COST_MODEL });
  const pooled = pooledBySession(firings, seriesBySymbol, benchmark, horizons);
  const baseline = baselineBySession(sessions, seriesBySymbol, benchmark, horizons);
  const dates = firings.map(f => f.date).sort();
  return {
    ...base,
    available: true,
    indicesWithData: Object.keys(seriesBySymbol).length,
    firings,
    sessionsFired: new Set(dates).size,
    firstFired: dates[0] || null,
    lastFired: dates[dates.length - 1] || null,
    stats,
    pooled,
    baseline,
    period: { first: sessions[0].date, last: sessions[sessions.length - 1].date, sessions: sessions.length },
  };
}

module.exports = { scoreIndexThrust, buildThrustSeries, findFirings, pooledBySession, baselineBySession, loadArchive, usableSessions, universe, RULE_VERSION, BENCHMARK };
