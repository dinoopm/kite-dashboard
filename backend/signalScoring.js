// Scoring for the app's own signals.
//
// Every signal here — Hidden Leaders, momentum ranks, breakouts, VCP — asserts
// something about the future and is then never checked. This module closes
// that loop: given the dates a signal fired and the price series afterwards,
// it reports what actually happened.
//
// Two deliberate choices:
//
// 1. Excess return over a benchmark is the headline, not raw return. A signal
//    that returns +4% in a month when the index returned +6% did not find
//    strength, it found a laggard. Raw return mostly measures the market.
//
// 2. Median alongside mean. One 300% outlier can carry a mean while the median
//    trade lost money; a signal you act on repeatedly lives on the median.
//
// Nothing here fetches — callers pass the series, which keeps it pure and
// testable, and keeps lookahead bias visible: a signal dated T is scored from
// the close at T forward, never from data the signal could not have seen.

/**
 * Forward return, in percent, from `fromIdx` to `horizon` bars later.
 * Returns null when the series does not extend far enough — an unresolved
 * signal must not be silently scored as flat.
 */
function forwardReturn(series, fromIdx, horizon) {
  if (!Array.isArray(series)) return null;
  if (fromIdx < 0 || fromIdx >= series.length) return null;
  const toIdx = fromIdx + horizon;
  if (toIdx >= series.length) return null;
  const from = series[fromIdx]?.close;
  const to = series[toIdx]?.close;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from === 0) return null;
  return ((to - from) / from) * 100;
}

/** Index of the bar on `date` (YYYY-MM-DD), or -1. */
function indexOfDate(series, date) {
  if (!Array.isArray(series) || !date) return -1;
  const want = String(date).slice(0, 10);
  return series.findIndex(b => String(b.date).slice(0, 10) === want);
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

// Illustrative all-in fee and slippage assumptions, not broker-specific rates.
const DEFAULT_COST_MODEL = Object.freeze({ version: 'illustrative-v1', feeBpsPerSide: 10, slippageBpsPerSide: 5 });

function validateCostModel(model) {
  for (const key of ['feeBpsPerSide', 'slippageBpsPerSide']) {
    if (!Number.isFinite(model?.[key]) || model[key] < 0) throw new TypeError(`Invalid ${key}`);
  }
  if (model.feeBpsPerSide + model.slippageBpsPerSide >= 10000) throw new TypeError('Costs must be below 100% per side');
  return model;
}

function forwardOutcome(series, fromIdx, horizon, { entryPrice, costModel } = {}) {
  if (!Number.isInteger(horizon) || horizon < 1 || !Array.isArray(series) || fromIdx < 0 || fromIdx + horizon >= series.length) return null;
  const entry = entryPrice ?? series[fromIdx]?.close;
  const exit = series[fromIdx + horizon]?.close;
  if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(exit) || exit <= 0) return null;
  const grossReturnPct = ((exit / entry) - 1) * 100;
  let netReturnPct = null;
  if (costModel) {
    validateCostModel(costModel);
    const rate = (costModel.feeBpsPerSide + costModel.slippageBpsPerSide) / 10000;
    netReturnPct = ((exit * (1 - rate)) / (entry * (1 + rate)) - 1) * 100;
  }
  // Exclude the observation-day low: it may precede an intraday observation.
  // Any missing session low leaves the adverse-move measurement unresolved.
  const path = series.slice(fromIdx + 1, fromIdx + horizon + 1);
  const pathComplete = path.every(bar => Number.isFinite(bar.low) && bar.low > 0);
  const maxAdversePct = pathComplete ? Math.min(0, (Math.min(...path.map(bar => bar.low)) / entry - 1) * 100) : null;
  return {
    grossReturnPct, netReturnPct, maxAdversePct, pathComplete,
    exitDate: series[fromIdx + horizon].date,
    outcomeAfterCosts: netReturnPct === null ? null : netReturnPct > 0 ? 'gain' : netReturnPct < 0 ? 'loss' : 'flat',
  };
}

// ─── Can this edge be told apart from no edge at all? ───────────────────────
//
// Past MIN_N the badges used to colour any median by its sign, so +0.08% on
// 330 firings showed in the winning colour. The firing count is the wrong n:
// two firings a few sessions apart share most of a 10-session path, and fifty
// symbols firing on one market-wide day are close to one observation. What
// the sample really holds is roughly the calendar sessions it spans divided by
// the horizon, and that is the n this test uses.
//
// The unit is the INDEPENDENT WINDOW. Walk the resolved firings in calendar
// order; the first opens a window, every firing within `horizon` sessions of
// that opener joins it, and the first firing past it opens the next. Each
// window is scored once, by the median excess of its firings: beat or lagged.
// Then a sign test asks how often a fair coin, flipped once per window, would
// split at least that unevenly. Exact binomial, two-sided, nothing estimated.
//
// Why a sign test and not a t-test: the headline is a MEDIAN, and the sign
// test is the test of a median — it asks the same question the badge answers,
// and one 40% outlier cannot move it. Why windows rather than firings: a
// signal that fired three hundred times inside two bursts has two pieces of
// evidence, and this says two.
//
// Approximate on purpose, and conservative: adjacent windows can still share
// a few sessions of path (a firing at the end of one and the start of the next),
// and treating a window of thirty firings as ONE vote throws away whatever
// independence there was between its stocks. Both errors lean towards "within
// noise", which is the side a dashboard should lean.

const NOISE_ALPHA = 0.05;

/**
 * Group observations into independent windows of `horizon` calendar sessions.
 * @param {Array<{pos:number, excess:number}>} obs  pos = index on the shared calendar
 */
function independentWindows(obs, horizon) {
  const sorted = [...obs].sort((a, b) => a.pos - b.pos);
  const windows = [];
  for (const o of sorted) {
    const open = windows[windows.length - 1];
    if (!open || o.pos >= open.start + horizon) windows.push({ start: o.pos, values: [o.excess] });
    else open.values.push(o.excess);
  }
  return windows;
}

/**
 * P(a fair coin splits at least as unevenly as `k` of `n`), two-sided. Exact:
 * summed in log space so that n in the hundreds does not overflow.
 */
function signTestPValue(k, n) {
  if (!n) return 1;
  const hi = Math.max(k, n - k);
  const logFact = [0];
  for (let i = 1; i <= n; i++) logFact[i] = logFact[i - 1] + Math.log(i);
  let tail = 0;
  for (let i = hi; i <= n; i++) tail += Math.exp(logFact[n] - logFact[i] - logFact[n - i] - n * Math.LN2);
  return Math.min(1, 2 * tail);
}

/**
 * The window sign test for one horizon's excess observations.
 * @returns {{n:number, beat:number, lagged:number, flat:number, pValue:number}|null}
 *   n is every window; a window whose median excess is exactly zero is `flat`
 *   and, as usual for a sign test, sits out of it.
 */
function windowSignTest(obs, horizon) {
  if (!obs.length) return null;
  const outcomes = independentWindows(obs, horizon).map(w => median(w.values));
  const beat = outcomes.filter(x => x > 0).length;
  const lagged = outcomes.filter(x => x < 0).length;
  return { n: outcomes.length, beat, lagged, flat: outcomes.length - beat - lagged, pValue: signTestPValue(beat, beat + lagged) };
}

/**
 * Does a median excess of `edge` stand apart from noise, given its windows?
 * Both must hold: the windows split unevenly enough that a coin rarely would,
 * AND they split the same way as the median. A pooled median that beat while
 * most windows lagged is one big window carrying the rest — not a result.
 */
function distinguishable(windows, edge) {
  if (!windows || edge == null || edge === 0) return false;
  if (!(windows.pValue <= NOISE_ALPHA)) return false;
  return edge > 0 ? windows.beat > windows.lagged : windows.lagged > windows.beat;
}

/**
 * Score a set of signal emissions.
 *
 * @param {Array<{symbol: string, date: string}>} emissions  when the signal fired
 * @param {Object<string, Array<{date,close}>>} seriesBySymbol  price history per symbol
 * @param {Object} [opts]
 * @param {number[]} [opts.horizons]   forward windows in trading days
 * @param {Array<{date,close}>} [opts.benchmark]  series to measure excess against
 * @param {Object<string, Object>} [opts.baselineByDate]  date → { '10d': {
 *          medianExcessPct } … }: what a pick with no skill scored over the
 *          same window, in the same excess terms (signals/universeBaseline).
 * @returns {Object} per-horizon stats: { n, hitRate, medianPct, meanPct,
 *          medianExcessPct, hitRateExcess, unresolved, windows, baseline }
 *
 * `windows` is the independent-window sign test above, on the excess figures.
 * It needs the benchmark to be laid on the same calendar as the series (both
 * market contexts do this), because a firing's place on the calendar is read
 * off the benchmark.
 *
 * `hitRate` is the fraction that rose; `hitRateExcess` the fraction that beat
 * the benchmark. When a benchmark is supplied the excess figures are the ones
 * worth reading.
 *
 * `baseline` (only when baselineByDate is given) holds the zero-skill line:
 * `medianPct`, the median of the baseline over each firing's own date — so a
 * date that fired fifty times counts fifty times, as it does in the signal's
 * own median — and the per-firing difference (firing excess minus the
 * baseline on that date): its median and its window sign test. The
 * difference is taken BEFORE windowing, so a firing is only ever compared
 * with its own weeks, never with the period as a whole; that is what removes
 * "when it fired" from the answer. `missing` counts resolved firings whose
 * date the baseline has no value for (it runs a session behind, at worst);
 * they are left out of the comparison, not scored as matching it.
 */
function scoreSignal(emissions, seriesBySymbol, opts = {}) {
  const horizons = opts.horizons || [5, 22];
  const benchmark = opts.benchmark || null;
  const baselineByDate = opts.baselineByDate || null;
  const out = {};

  for (const h of horizons) {
    const raw = [];
    const excess = [];
    const placed = [];  // { pos, excess } for the window test
    const baseline = [];      // the zero-skill excess on each firing's date
    const vsBaseline = [];    // { pos, excess: firing excess − that }
    let baselineMissing = 0;
    const net = [];
    const adverse = [];
    let adverseUnresolved = 0;
    let unresolved = 0;

    for (const e of emissions || []) {
      const series = seriesBySymbol?.[e?.symbol];
      const idx = indexOfDate(series, e?.date);
      if (idx < 0) { unresolved++; continue; }

      const result = forwardOutcome(series, idx, h, { entryPrice: e.entryPrice, costModel: e.costModel || opts.costModel });
      if (!result) { unresolved++; continue; }
      const r = result.grossReturnPct;
      raw.push(r);
      if (result.netReturnPct !== null) net.push(result.netReturnPct);
      if (result.maxAdversePct !== null) adverse.push(result.maxAdversePct);
      else adverseUnresolved++;

      if (benchmark) {
        const bIdx = indexOfDate(benchmark, e.date);
        const bR = bIdx >= 0 ? forwardReturn(benchmark, bIdx, h) : null;
        // Only count excess when the benchmark resolves over the same window,
        // otherwise the comparison is against nothing.
        if (bR != null) {
          excess.push(r - bR);
          placed.push({ pos: bIdx, excess: r - bR });
          if (baselineByDate) {
            const b = baselineByDate[String(e.date).slice(0, 10)]?.[`${h}d`]?.medianExcessPct;
            if (Number.isFinite(b)) { baseline.push(b); vsBaseline.push({ pos: bIdx, excess: r - bR - b }); }
            else baselineMissing++;
          }
        }
      }
    }

    out[`${h}d`] = {
      n: raw.length,
      unresolved,
      hitRate: raw.length ? raw.filter(r => r > 0).length / raw.length : null,
      medianPct: median(raw),
      meanPct: mean(raw),
      medianExcessPct: excess.length ? median(excess) : null,
      meanExcessPct: excess.length ? mean(excess) : null,
      hitRateExcess: excess.length ? excess.filter(r => r > 0).length / excess.length : null,
      nExcess: excess.length,
      windows: windowSignTest(placed, h),
      baseline: baselineByDate ? {
        n: baseline.length,
        missing: baselineMissing,
        medianPct: median(baseline),
        medianDiffPct: median(vsBaseline.map(o => o.excess)),
        windows: windowSignTest(vsBaseline, h),
      } : null,
      nNet: net.length,
      medianNetPct: median(net),
      meanNetPct: mean(net),
      hitRateNet: net.length ? net.filter(r => r > 0).length / net.length : null,
      outcomesAfterCosts: { gains: net.filter(r => r > 0).length, losses: net.filter(r => r < 0).length, flat: net.filter(r => r === 0).length },
      nAdverse: adverse.length,
      adverseUnresolved,
      medianMaxAdversePct: median(adverse),
      worstMaxAdversePct: adverse.length ? Math.min(...adverse) : null,
    };
  }

  return out;
}

/**
 * A blunt readability helper: turn a horizon's stats into a one-line verdict.
 * Deliberately conservative — below `minN` it refuses to call anything, because
 * a 70% hit rate on seven samples is noise, and presenting it as a result is
 * how a dashboard talks someone into a bad habit.
 */
function summarise(stat, { minN = 20 } = {}) {
  if (!stat || !stat.n) return 'no resolved signals';
  if (stat.n < minN) return `n=${stat.n} — too few to judge`;
  const edge = stat.medianExcessPct;
  if (edge == null) return `n=${stat.n}, median ${stat.medianPct.toFixed(2)}% (no benchmark)`;
  const dir = edge > 0 ? 'beat' : 'lagged';
  const said = `n=${stat.n}, median ${dir} benchmark by ${Math.abs(edge).toFixed(2)}%`;
  // With a zero-skill baseline the verdict, like the badge, is about the
  // difference from it: the excess alone mostly says when the signal fired.
  const b = stat.baseline;
  if (b) {
    if (b.n < minN) return `${said}; same-dates baseline for only ${b.n} — too few to judge`;
    const vs = `${said}; typical stock same dates ${b.medianPct.toFixed(2)}%, median difference ${b.medianDiffPct > 0 ? '+' : ''}${b.medianDiffPct.toFixed(2)}%`;
    return distinguishable(b.windows, b.medianDiffPct) ? vs : `${vs} — within noise (${b.windows.n} independent windows)`;
  }
  // Same rule as the badge: a direction is only named when it stands apart
  // from noise. Stats without a window test (built elsewhere) are not tested,
  // and say so rather than borrowing a verdict.
  if (!stat.windows) return `${said} — independence not tested`;
  return distinguishable(stat.windows, edge) ? said : `${said} — within noise (${stat.windows.n} independent windows)`;
}

module.exports = {
  forwardReturn, forwardOutcome, indexOfDate, scoreSignal, summarise, DEFAULT_COST_MODEL, validateCostModel,
  independentWindows, signTestPValue, windowSignTest, distinguishable, NOISE_ALPHA,
};
