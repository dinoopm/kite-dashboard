// ─── The signal registry ─────────────────────────────────────────────────────
//
// One place that says: here is every signal the app publishes, here is exactly
// what makes it fire, and here is how much history it needs before it can fire
// at all. Everything downstream — recording emissions, scoring them, rendering
// a track record beside the signal — reads from this list, so a signal cannot
// be added to the UI and quietly skip validation.
//
// Two rules the detectors follow, both of which exist to stop the sample from
// lying:
//
// 1. A signal fires on the TRANSITION, not on the state. "SuperTrend is bullish"
//    is true for forty days running; recording it forty times turns one call
//    into forty rows and makes n look like evidence. Only the flip counts.
//
// 2. Detectors are causal by construction: they read `series` at index i and
//    strictly before, never after. Every indicator in backtest/indicators.js is
//    itself causal, so evaluating at bar i reproduces exactly what the app
//    could have shown on the evening of bar i.
//
// `minBars` is not decoration. VCP needs a 200-day SMA for its Minervini gate;
// nse_bhavcopy currently holds ~74 sessions, so the honest answer today is that
// VCP cannot be validated at all — recorded here with that reason attached
// rather than omitted and forgotten.

const { rollingMax } = require('../backtest/indicators');
const { bandwidthSeries, squeezeMask, MIN_BARS: SQUEEZE_MIN_BARS } = require('../screener/squeeze');
const { MIN_BARS: VCP_MIN_BARS } = require('../screener/vcp');

/** Did SuperTrend flip from BEAR to BULL on bar i? */
function supertrendFlipUp(S, i) {
  const cur = S.supertrend[i]?.direction;
  const prev = S.supertrend[i - 1]?.direction;
  if (cur !== 'BULL' || prev !== 'BEAR') return null;
  return { close: S.closes[i], stop: S.supertrend[i]?.value ?? null };
}

/** Close above the highest high of the prior `window` bars — a fresh breakout. */
function breakout(window) {
  return (S, i) => {
    const prior = rollingMax(S.highs, window, i);
    if (prior == null || !(S.closes[i] > prior)) return null;
    // Yesterday's close must NOT have been above the same window, or a stock
    // grinding up a trend re-emits every single day.
    const priorYday = rollingMax(S.highs, window, i - 1);
    if (priorYday != null && S.closes[i - 1] > priorYday) return null;
    const volRatio = S.vol20avg[i] ? S.volumes[i] / S.vol20avg[i] : null;
    return {
      close: S.closes[i],
      priorHigh: +prior.toFixed(2),
      volRatio: volRatio == null ? null : +volRatio.toFixed(2),
    };
  };
}

/**
 * Did a Bollinger squeeze BEGIN on bar i?
 *
 * The screener field is the state — coiled or not, true for every bar the
 * compression lasts. This is the transition, and the difference is the whole
 * reason both exist: a squeeze running twenty bars is ONE call, and recording
 * the state daily would file it twenty times and make n look like evidence.
 *
 * The mask is computed once per symbol and cached on the series object, since
 * detectAll walks every bar and recomputing a 30-bar rolling minimum per bar
 * would make recording quadratic.
 */
function squeezeStart(S, i) {
  if (!S._bbSqueezeMask) {
    const bbw = bandwidthSeries(S.closes);
    S._bbSqueezeMask = squeezeMask(bbw);
    S._bbw = bbw;
  }
  const mask = S._bbSqueezeMask;
  if (!mask[i] || mask[i - 1]) return null;
  return {
    close: S.closes[i],
    bandwidth: S._bbw[i] == null ? null : +S._bbw[i].toFixed(2),
  };
}

// Relative volume, and the claim built on it: a DEMAND thrust — volume at least
// VOLUME_THRUST_MULT × its own 20-session baseline on a day the close is up.
//
// Three decisions worth stating, because each one changes what the number means.
//
// 1. The baseline excludes the bar being measured. buildSeries' vol20avg[i] sums
//    the 20 bars ENDING AT i-1, so a 5× day is not diluted into a 4.2× day by
//    sitting inside its own average — and the threshold means the same thing on
//    a quiet symbol as on a busy one.
// 2. Volume on its own has no direction. A 3× day that closes down is
//    distribution; pooling it with a 3× day that closes up averages two opposite
//    claims into one meaningless one. Only the up-close case fires here. The
//    down-volume version is a different signal and is NOT claimed by this one.
// 3. News puts a stock "in play" for several sessions, so heavy up days arrive
//    in runs. A run is one call, not four — see rule 1 at the top of this file —
//    so a thrust only counts on the first day of it.
const VOLUME_THRUST_MULT = 2;

/** volume / trailing-20 average at bar i, or null while the baseline is unwarm. */
function relativeVolume(S, i) {
  const avg = S.vol20avg[i];
  if (avg == null || !(avg > 0)) return null;
  const v = S.volumes[i];
  if (v == null) return null;
  return v / avg;
}

/**
 * Does bar i meet the bar (heavy volume, up close), run-position ignored?
 *
 * `mult` is a parameter only so volumeThrustStudy.js can sweep it — the shipped
 * signal is always VOLUME_THRUST_MULT. A threshold picked by eye and never
 * varied is indistinguishable from a threshold picked to flatter the result,
 * so the study reports the whole grid and this is what lets it.
 */
function isThrustBar(S, i, mult = VOLUME_THRUST_MULT) {
  const ratio = relativeVolume(S, i);
  if (ratio == null || ratio < mult) return false;
  const prevClose = S.closes[i - 1];
  return prevClose != null && S.closes[i] > prevClose;
}

/** The thrust itself: bar i meets the bar and bar i-1 did not. */
function volumeThrust(S, i, mult = VOLUME_THRUST_MULT) {
  if (!isThrustBar(S, i, mult) || isThrustBar(S, i - 1, mult)) return null;
  return {
    close: S.closes[i],
    volRatio: +relativeVolume(S, i).toFixed(2),
    avgVol: Math.round(S.vol20avg[i]),
  };
}

// ─── The chart's own Buy signal, and what volume does to it ──────────────────
//
// The Signals tab has drawn 10/50 golden-cross Buy markers since long before
// this registry existed, and nothing has ever measured them. That is the gap
// these three entries close, and they are deliberately three rather than one:
//
//   ma_cross_up     every actionable buy — the baseline
//   ma_cross_volume the ones a volume thrust confirms
//   ma_cross_quiet  the ones it does not
//
// The last two are DISJOINT and together make up the first. That matters: a
// confirmed-vs-baseline comparison is nearly meaningless, because the baseline
// contains the confirmed firings and drags toward them. Confirmed vs quiet is
// the comparison that can actually say whether volume adds anything, so the
// registry records the split rather than leaving it to be eyeballed later.
//
// India cannot answer the question quickly: bhavcopy starts 2026-04-02 and a
// cross needs 50 bars before it can fire at all, so the halves take time to
// fill. volumeThrustStudy.js asks the same question of a decade of US history
// in the meantime — evidence about the RULE, not about Indian stocks, which is
// what these entries will eventually supply.
//
// The rule is ported from frontend/src/lib/signalEngine.js, including its
// dead-cat guard, because a badge must describe the markers on screen. The
// chart's period sliders can move off 10/50; the UI hides the badge when they
// do, since at that point the markers are a variant nothing has scored.
const CROSS_FAST = 10;
const CROSS_SLOW = 50;
const CROSS_MID = 20;    // Bollinger basis, used only by the dead-cat guard
const DROP_LOOKBACK = 10;
const DROP_PCT = 0.10;

// A thrust anywhere in this window confirms the cross. Zero would be too
// strict to mean anything: a 50-bar SMA turns days after the buying that moved
// it, so demanding the heavy day land exactly on the crossover bar would
// mostly measure SMA lag. Swept in volumeThrustStudy.js rather than asserted.
const CONFIRM_WINDOW = 5;

/** SMA(period) over closes, computed once per series and cached on it. */
function smaSeries(S, period) {
  if (!S._sma) S._sma = {};
  if (S._sma[period]) return S._sma[period];
  const out = new Array(S.closes.length).fill(null);
  let sum = 0;
  for (let i = 0; i < S.closes.length; i++) {
    sum += S.closes[i];
    if (i >= period) sum -= S.closes[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  S._sma[period] = out;
  return out;
}

/** The golden cross itself: fast was at or below slow, and now is above. */
function crossedUpAt(S, i) {
  const f = smaSeries(S, CROSS_FAST);
  const sl = smaSeries(S, CROSS_SLOW);
  if (f[i] == null || sl[i] == null || f[i - 1] == null || sl[i - 1] == null) return false;
  return f[i - 1] <= sl[i - 1] && f[i] > sl[i];
}

/**
 * The chart's dead-cat-bounce guard: a cross that fires below the 20-bar mean
 * right after a sharp drop is usually a failed bounce. The UI already excludes
 * these from its buy tally, so scoring them as buys would score a rule nobody
 * is shown.
 */
function deadCatAt(S, i, opts = {}) {
  const { dropPct = DROP_PCT, lookback = DROP_LOOKBACK, midPeriod = CROSS_MID, requireBelowMean = true } = opts;
  const mid = smaSeries(S, midPeriod)[i];
  if (mid == null) return false;
  if (requireBelowMean && !(S.closes[i] < mid)) return false;
  let peak = -Infinity;
  for (let j = Math.max(0, i - lookback); j <= i; j++) peak = Math.max(peak, S.closes[j]);
  return peak > 0 && (peak - S.closes[i]) / peak >= dropPct;
}

/**
 * Index of the most recent bar within `window` sessions of i that met the
 * volume bar, or -1.
 *
 * This uses isThrustBar, not volumeThrust: the run guard exists to stop one
 * episode being RECORDED four times, but for confirmation the question is
 * simply whether heavy demand volume showed up recently — the second day of a
 * heavy run confirms a cross just as well as the first.
 */
function thrustWithin(S, i, window = CONFIRM_WINDOW, mult = VOLUME_THRUST_MULT) {
  for (let k = i; k >= Math.max(1, i - window); k--) if (isThrustBar(S, k, mult)) return k;
  return -1;
}

/** Every actionable buy the chart draws: 10/50 cross, RSI > 50, not dead-cat. */
function maCrossUp(S, i) {
  if (!crossedUpAt(S, i)) return null;
  const rsi = S.rsi14[i];
  if (rsi == null || !(rsi > 50)) return null;
  if (deadCatAt(S, i)) return null;
  const at = thrustWithin(S, i);
  const ratio = relativeVolume(S, i);
  return {
    close: S.closes[i],
    rsi: +rsi.toFixed(1),
    // Carried on every row so the split can be re-cut later — by a wider
    // window, a different multiple — without re-recording anything.
    volRatio: ratio == null ? null : +ratio.toFixed(2),
    confirmed: at >= 0,
    confirmedBarsAgo: at >= 0 ? i - at : null,
  };
}

/** The confirmed half. */
function maCrossVolume(S, i) {
  const hit = maCrossUp(S, i);
  return hit && hit.confirmed ? hit : null;
}

/** The unconfirmed half — the control group, and the reason this is scoreable. */
function maCrossQuiet(S, i) {
  const hit = maCrossUp(S, i);
  return hit && !hit.confirmed ? hit : null;
}

// ─── The dead cat, promoted from veto to signal ──────────────────────────────
//
// Until now the dead-cat rule existed only as a REFUSAL: maCrossUp throws away
// a golden cross that fires below the 20-bar mean right after a sharp drop, and
// the chart paints those crosses amber and excludes them from its buy tally. A
// refusal is still a claim about the future — it says those bounces fail — and
// nothing has ever checked it. An unmeasured filter is worse than an unmeasured
// signal: it removes evidence about itself every time it fires.
//
// Two entries, because "dead cat" names two different sets of bars and pooling
// them would answer neither question:
//
//   dead_cat_bounce  the standalone rule — the first up day inside a sharp
//                    drawdown while price is still under the 20-bar mean. No
//                    crossover is involved, so it fires on the far commoner
//                    case the guard never sees: a market or stock that simply
//                    rallies a day after falling hard.
//   dead_cat_cross   exactly the amber DC markers — a 10/50 golden cross with
//                    RSI > 50 that the guard vetoed. Disjoint from ma_cross_up
//                    and, with it, every RSI-passing cross, so the pair says
//                    whether the veto earns its keep. Their n must never be
//                    added together for the same reason the volume split's
//                    cannot.
//
// Both are BEARISH claims, declared as `direction: 'bearish'`, and the
// scorecard reads a NEGATIVE excess as the claim HOLDING. Without that
// declaration a warning that correctly predicted weakness would render green —
// the colour this app uses for "beat the index" — beside a marker telling you
// not to buy, and a badge that mislabels its own direction is worse than no
// badge at all.

/**
 * Is bar i a bounce bar: an up close, inside a sharp drawdown, still below the
 * 20-bar mean?
 *
 * deadCatAt supplies the context (drop ≥ DROP_PCT from the highest close of the
 * prior DROP_LOOKBACK bars, close under the mean); this adds the bounce itself.
 * An unchanged close is not a bounce — same treatment an unchanged close gets
 * in isThrustBar, and for the same reason: the pattern is a rally that fails,
 * so there has to be a rally.
 */
function isDeadCatBounceBar(S, i, opts) {
  if (!deadCatAt(S, i, opts)) return false;
  const prev = S.closes[i - 1];
  return prev != null && S.closes[i] > prev;
}

/** How far bar i sits below the highest close of the prior DROP_LOOKBACK bars. */
function dropFromPeak(S, i, lookback = DROP_LOOKBACK) {
  let peak = -Infinity;
  for (let j = Math.max(0, i - lookback); j <= i; j++) peak = Math.max(peak, S.closes[j]);
  if (!(peak > 0)) return null;
  return { peak, pct: ((peak - S.closes[i]) / peak) * 100 };
}

/**
 * The standalone signal: the FIRST up day of a bounce inside a sharp drop.
 *
 * `opts` exists for one reason only — deadCatStudy.js sweeps the thresholds —
 * exactly as isThrustBar's `mult` does. The shipped signal is always the bare
 * call: 10% below the 10-bar peak, under the 20-bar mean. A threshold picked by
 * eye and never varied is indistinguishable from one picked to flatter the
 * result, and the sweep is what makes that checkable.
 *
 * The run guard is the same one volumeThrust uses and matters more here, since
 * a failing bounce typically runs three or four green days in a row. Recording
 * each of them would file one episode four times, and — because those four rows
 * sit one bar apart on the same symbol — their forward windows overlap almost
 * completely, so n would quadruple while the independent evidence stayed at
 * one. A quiet or down day ends the run; the next up day inside a still-live
 * drawdown is a fresh call.
 */
function deadCatBounce(S, i, opts = {}) {
  if (!isDeadCatBounceBar(S, i, opts)) return null;
  if (isDeadCatBounceBar(S, i - 1, opts)) return null;
  const drop = dropFromPeak(S, i, opts.lookback ?? DROP_LOOKBACK);
  const mid = smaSeries(S, opts.midPeriod ?? CROSS_MID)[i];
  const rsi = S.rsi14[i];
  return {
    close: S.closes[i],
    mid: +mid.toFixed(2),
    dropPct: +drop.pct.toFixed(2),
    // Carried so the sample can be re-cut later by how deep the hole was,
    // without re-recording anything.
    peak: +drop.peak.toFixed(2),
    rsi: rsi == null ? null : +rsi.toFixed(1),
  };
}

/**
 * The vetoed crosses — the amber DC markers, and nothing else.
 *
 * Deliberately NOT a mirror of maCrossUp with the guard inverted by hand: it
 * calls crossedUpAt and deadCatAt directly, the same two functions maCrossUp
 * calls, so the two sets cannot drift apart into an overlap or a gap.
 */
function deadCatCross(S, i) {
  if (!crossedUpAt(S, i)) return null;
  const rsi = S.rsi14[i];
  if (rsi == null || !(rsi > 50)) return null;
  if (!deadCatAt(S, i)) return null;
  const drop = dropFromPeak(S, i);
  return {
    close: S.closes[i],
    rsi: +rsi.toFixed(1),
    mid: +smaSeries(S, CROSS_MID)[i].toFixed(2),
    dropPct: +drop.pct.toFixed(2),
  };
}

// Signals derived from daily OHLCV. `source: 'reconstructed'` is an admission,
// not a formality: these are recomputed from stored bhavcopy rather than
// captured the day they fired. Bhavcopy closes are not revised and no
// survivorship or surveillance filter is applied at detection time, so the
// reconstruction is faithful — but it is still not the same evidentiary
// standard as stock_pick_snapshots, which was written before the outcome
// existed, and the scorecard labels the two differently.
const PRICE_SIGNALS = [
  {
    name: 'supertrend_flip_up',
    label: 'SuperTrend flip to bullish',
    description: 'ATR(10)×3 SuperTrend turns BULL after being BEAR. Fires once, on the flip bar.',
    minBars: 15,
    source: 'reconstructed',
    detect: supertrendFlipUp,
  },
  {
    name: 'breakout_20d',
    label: '20-day breakout',
    description: 'Close above the highest high of the prior 20 sessions, on a day it was not already above.',
    minBars: 25,
    source: 'reconstructed',
    detect: breakout(20),
  },
  {
    name: 'bb_squeeze',
    label: 'Bollinger squeeze begins',
    description: 'Bollinger bandwidth (20,2) reaches within 5% of its 30-day low, on a bar it was not already there. Fires on the transition into compression, not on every bar of it.',
    minBars: SQUEEZE_MIN_BARS + 1,
    source: 'reconstructed',
    detect: squeezeStart,
  },
  {
    name: 'breakout_55d',
    label: '55-day breakout',
    description: 'Close above the highest high of the prior 55 sessions, on a day it was not already above.',
    minBars: 60,
    source: 'reconstructed',
    detect: breakout(55),
  },
  {
    name: 'volume_thrust',
    label: 'Volume thrust (2× on an up day)',
    description: 'Volume at least 2× the trailing 20-session average on a day the close is up, and only on the first such day of a run.',
    // 20 bars of baseline, plus one more so the previous bar can be tested for
    // the run guard, plus one before THAT for its own up/down close. Starting a
    // bar earlier would make the guard read an undefined close and silently
    // treat the second day of a run as a fresh firing.
    minBars: 22,
    source: 'reconstructed',
    detect: volumeThrust,
  },
  {
    name: 'ma_cross_up',
    label: 'Golden cross buy (10/50, RSI>50)',
    description: 'The Buy marker the Signals tab has always drawn: SMA10 crosses above SMA50 with RSI over 50, dead-cat bounces excluded. Registered as the baseline the volume-confirmed variant is measured against.',
    // SMA50 needs 50 bars and the cross test reads bar i-1, so bar 50 is the
    // first that can fire at all.
    minBars: 51,
    source: 'reconstructed',
    detect: maCrossUp,
  },
  {
    name: 'ma_cross_volume',
    label: 'Golden cross, volume-confirmed',
    description: `The same buy, when a volume thrust (2× the 20-session average on an up close) landed on the cross bar or within the prior ${CONFIRM_WINDOW} sessions. Disjoint from ma_cross_quiet; the two together are ma_cross_up, so their n must never be added.`,
    minBars: 51,
    source: 'reconstructed',
    detect: maCrossVolume,
  },
  {
    name: 'ma_cross_quiet',
    label: 'Golden cross, no volume behind it',
    description: 'The same buy with no volume thrust in the confirmation window. This is the control group: volume confirmation is only worth applying as a filter if these do measurably worse.',
    minBars: 51,
    source: 'reconstructed',
    detect: maCrossQuiet,
  },
  {
    name: 'dead_cat_bounce',
    label: 'Dead-cat bounce (first up day in a sharp drop)',
    description: `The bounce rule on its own, no crossover required: close is at least ${DROP_PCT * 100}% below the highest close of the prior ${DROP_LOOKBACK} sessions AND still under the ${CROSS_MID}-bar mean, on the first up day of that bounce. A BEARISH claim — it says the rally fades, so a negative excess is the claim holding. MEASURED ON US HISTORY and so far NOT supported: deadCatStudy.js finds 4,451 firings across 118 S&P 500 names, 2014-2026, with a 10-day median excess over the S&P of +0.13% (t=1.7, n=4,431) — the wrong sign for the claim, and inside noise. At looser thresholds the wrong sign becomes significant (+0.07%, t=3.5 at a 5% drop; +0.10%, t=3.0 over a 20-bar lookback). The Indian figure below is measured separately and is the one this badge reports.`,
    direction: 'bearish',
    // 20 bars for the mean, plus one so the run guard's previous bar has a mean
    // of its own. Without that extra bar the guard reads a null mean, treats the
    // second day of a bounce as a fresh one, and doubles the sample.
    minBars: 21,
    source: 'reconstructed',
    detect: deadCatBounce,
  },
  {
    name: 'dead_cat_cross',
    label: 'Golden cross the dead-cat guard vetoed',
    description: `The amber DC markers: a ${CROSS_FAST}/${CROSS_SLOW} cross with RSI over 50 that fired below the ${CROSS_MID}-bar mean after a sharp drop, which the chart refuses to show as a buy. Disjoint from ma_cross_up and together with it every RSI-passing cross, so the two must never have their n added. A BEARISH claim: the veto is only worth having if these do measurably worse than the buys it keeps.`,
    direction: 'bearish',
    minBars: 51,
    source: 'reconstructed',
    detect: deadCatCross,
    // Measured before shipping, and the measurement is the point: this fires
    // ZERO times in 118,104 US daily bars across 50 symbols spanning 2015-2026
    // — 1,411 golden crosses, not one of them vetoed — and zero times in 3,000
    // fat-tailed random walks of 300 bars each. The gates are close to mutually
    // exclusive by construction: SMA10 can only cross ABOVE SMA50 on a bar
    // where recent closes are pulling the fast average up, and "10% below the
    // 10-bar peak, still under the 20-bar mean" is the opposite condition.
    //
    // So the amber DC marker, its tally and its legend line describe an event
    // the chart has never drawn, and maCrossUp's dead-cat exclusion has never
    // excluded anything. Kept live rather than deleted for two reasons: the
    // detector is the definition of what those UI elements claim to show, and
    // if the thresholds are ever loosened this starts recording immediately
    // instead of silently going unmeasured.
    neverFiredNote: 'Not a recording bug: this signal is close to unreachable by construction. A 10/50 golden cross needs recent closes pulling the fast average up; the dead-cat guard needs price 10% below its 10-bar peak and under the 20-bar mean. Across 118,104 US daily bars (50 symbols, 2015-2026, 1,411 golden crosses) and 3,000 fat-tailed random walks, the two conditions never once met on the same bar. The consequence is that the chart\'s amber DC marker has never been drawn and its exclusion from the buy tally has never removed a buy — the guard is decoration, not a filter.',
  },
];

// Signals that cannot be evaluated from the history currently stored. Kept in
// the registry on purpose: a signal the dashboard displays but nobody can score
// should be visibly unscored, not silently absent from the scorecard.
const BLOCKED_SIGNALS = [
  ...[
    ['us_credit_divergence', 'Credit divergence near equity highs', 252, 'SPY within 3% of its trailing 252-session closing high while HY OAS widens at least 25 bps over 21 sessions. A candidate early warning; the base tier stays unchanged.'],
    ['us_credit_without_equity', 'Credit stress without equity confirmation', 22, 'HY OAS widening over 21 sessions while VIX remains below 20. Watch: may be sector-specific, not proof of systemic stress.'],
    ['us_ccc_leadership', 'CCC credit widening leads broad HY', 22, 'Positive CCC OAS widening exceeds 2× positive broad HY OAS widening over the same 21 sessions. Optional cross-check, unavailable when the CCC feed is missing.'],
  ].map(([name, label, minBars, description]) => ({ name, label, minBars, description, market: 'US', source: 'recorded',
    blockedReason: 'New, unvalidated credit flag. Trigger/clear transitions and exact input vintages are recorded forward; no return-forecast claim is supported yet. Full point-in-time 2007–present HY OAS history and a resolved forward sample are required. The offline riskSeverity/backtest.js study is separate from the request path, and its results must not be borrowed from an Indian per-stock scorecard.' })),
  {
    name: 'us_risk_severity', label: 'US market risk severity', market: 'US', source: 'recorded', minBars: 252,
    description: 'Daily NEUTRAL / CAUTION / STRESS / CRASH MODE (confirmation) combinations of VIX, 21-session SPY versus TLT price returns, SPY drawdowns and high-yield OAS changes. All three crash checks are required. No match is MIXED; missing inputs are INCOMPLETE.',
    blockedReason: 'These user-defined market-wide severity thresholds have not been validated as return forecasts. Tier transitions are recorded forward in signal_emissions with versioned input snapshots and availability timestamps. The current symbol-versus-index scorer cannot measure a market-wide SPY rule against itself: it needs a separate US absolute-return/drawdown study using data available at each decision time, including lagged credit releases. An offline study now exists in riskSeverity/backtest.js; full historical point-in-time credit coverage and adequate resolved events are still required. Treat this as descriptive risk context, not a buy/sell signal.',
  },
  {
    name: 'risk_regime', label: 'Money flow (risk-on / neutral / risk-off)', market: 'US', source: 'recorded', minBars: 22,
    description: 'Three one-month gauges, each −1/0/+1: the US 10Y yield change (±0.08pp), SPY minus TLT return (±2pp), HYG minus LQD return (±0.5pp). A sum of +2 or more is RISK-ON, −2 or less RISK-OFF, otherwise NEUTRAL. Shown on the Money Flow panel, with a 60-session strip replayed from Yahoo daily closes.',
    blockedReason: 'A descriptive label for what money did over the last month, not a buy/sell signal. Replayed as one on SPY and QQQ for 2007–2026 (backend/moneyFlowTimingStudy.js, reconstructed and in-sample), stepping out on RISK-OFF returned 4.6% / 8.7% a year against 10.4% / 15.4% for holding, and flips into RISK-OFF were followed by slightly above-average returns, not below. It is market-wide, so the per-symbol scorer cannot express it, the same reason us_risk_severity and us_macro_regime sit here. Verdict transitions are recorded forward to signal_emissions after each US close (dailyJobs, risk_regime@<ruleVersion>, anchored on SPY, with the readings and capture time). Each row is the settled read for that session, from daily closes, never the live word, which depends on the hour it is taken. Recording runs from the first gateway run of this rule version (settled-close recording added 2026-11-16); the 60-session strip on the panel is reconstructed and must not be pooled with those rows. The label is also twitchy: in the replay it flipped four times between 15 and 22 Oct 2026 as gauges sat on their bands, so a scorer would have to count regimes, not flips, and would need a floor of ~20 resolved transitions, which is months of recording away. Treat it as a data display.',
    // What the panel quotes. Copied from `node backend/moneyFlowTimingStudy.js`;
    // rerun it and update this when the rule (riskRegime.RULES) changes.
    timingStudy: {
      ranOn: '2026-11-24', period: { from: '2007-05-10', to: '2026-11-20' }, script: 'backend/moneyFlowTimingStudy.js',
      cagr: { SPY: { hold: 10.4, outOnRiskOff: 4.6 }, QQQ: { hold: 15.4, outOnRiskOff: 8.7 } },
    },
  },
  {
    // The Indian counterpart of risk_regime (indiaMoneyFlow.js). Below the
    // BLOCKED_SIGNALS line on purpose: nothing here is fingerprinted into the
    // price detectors' rule version (signals/ruleVersions.js).
    name: 'india_risk_regime', label: 'India money flow (risk-on / neutral / risk-off)', source: 'recorded', minBars: 22,
    description: 'Three one-month gauges over NSE sessions, each −1/0/+1: NIFTY 50 minus the NIFTY 10 yr Benchmark G-Sec index, clean price (±2pp); NIFTY SMALLCAP 250 minus NIFTY 50 (±2pp), standing in for junk-vs-safe credit; and the rupee\'s change against the dollar, from its last London close before the session (±0.5%), standing in for foreign money. A sum of +2 or more is RISK-ON, −2 or less RISK-OFF, otherwise NEUTRAL. Index closes from NSE\'s daily ind_close_all archive, the rupee from Yahoo INR=X. Shown on the India money flow panel with a 60-session strip replayed from the same closes.',
    blockedReason: 'A descriptive label for what money did over the last month, not a buy/sell signal. Replayed as one for 2021-12-27 → 2026-11-27 (backend/indiaMoneyFlowTimingStudy.js; reconstructed, in-sample, and only 4.8 years, because the gilt index cannot be reached further back), stepping out of the NIFTY 50 on RISK-OFF returned 5.6% a year against 9.9% for holding it with dividends, with a deeper drawdown (−21.6% against −15.8%), and holding won in both halves of the span. On NIFTY SMALLCAP 250 (price only, which flatters stepping out) it was 10.3% against 13.6%. The 38 flips into RISK-OFF were followed by above-average 21-session NIFTY returns (+2.8% mean, against +0.8% for any session), not below: the word turns red after a fall, and in this span falls were bought. It is market-wide, so the per-symbol scorer cannot express it, the same reason risk_regime sits here. Verdict transitions are recorded forward to signal_emissions after each NSE close and before the next open (dailyJobs, india_risk_regime@<ruleVersion>, anchored on NIFTY 50, with the readings and capture time); the 60-session strip on the panel is reconstructed and must not be pooled with those rows. Like the US label it is twitchy, about 37 flips a year in the replay, so a scorer would have to count regimes, not flips, and would need ~20 resolved recorded transitions. Treat it as a data display.',
    // What the panel quotes. Copied from `node backend/indiaMoneyFlowTimingStudy.js`;
    // rerun it and update this when the rule (indiaMoneyFlow.RULES) changes.
    timingStudy: {
      ranOn: '2026-11-29', period: { from: '2021-12-27', to: '2026-11-27' }, years: 4.8, script: 'backend/indiaMoneyFlowTimingStudy.js',
      riskOffEpisodes: 38, ruleVersion: 'india-risk-regime-ad0879ee12319032',
      cagr: { NIFTY50: { hold: 9.9, outOnRiskOff: 5.6 }, SMALLCAP250: { hold: 13.6, outOnRiskOff: 10.3 } },
    },
  },
  {
    name: 'rrg_rotation', label: 'RRG quadrant entry (Indian sectors)', source: 'recorded',
    description: 'An Indian sector index entering an RRG quadrant against its benchmark — the same four claims the US entries make (us_rrg_enter_*).',
    blockedReason: 'Not scored for India yet. The sector-index history behind the Indian RRG comes through a live Kite session, which the scheduled recorder does not have, and nse_bhavcopy holds stocks, not indices; an RRG point also needs 77 weeks of history before it exists. The US version IS scored (backend/rrg/scorecard.js, GET /api/rrg/scorecard): over 2017-2026, 29 sector ETFs against SPY, no quadrant entry showed an edge at 8 weeks that chance would not produce, and entering Improving, the textbook step before Leading, was followed by slightly below-benchmark returns. That is a US result and must not be borrowed as an Indian one; until the Indian series is scored the same way, treat the chart as a description of where sectors have been.',
  },
  {
    name: 'analyst_target_upside',
    label: 'Analyst target upside',
    source: 'recorded',
    blockedReason: 'Unscoreable today, and — unlike the price signals here — NOT fixable by waiting for bars to accumulate. Consensus targets are fetched live from Yahoo quoteSummary by /api/holdings-fundamentals and never stored, so no history of them exists. Yahoo exposes only the CURRENT consensus, and targets are revised continuously with no vintage record, which rules out reconstruction in principle: bhavcopy is not revised, so a price detector can be re-run over the past honestly, whereas "what did analysts target on 2026-03-01" is not recoverable from any source this app can reach. It also inherits a selection problem no sample size cures — coverage is not random, and a target is a sell-side artefact whose base rate is overwhelmingly bullish, so "upside > 0" selects almost the whole covered universe rather than a subset. It becomes scoreable only from the day a job starts snapshotting targets, and n then grows forward at one observation per symbol per day, never retroactively. Until then the Portfolio filter is a way to sort what you already own, not evidence that high-upside names outperform.',
  },
  {
    name: 'vcp_setup',
    label: 'VCP setup',
    minBars: 200 + VCP_MIN_BARS,
    source: 'reconstructed',
    blockedReason: 'The Minervini gate needs a 200-day SMA plus a 60-bar base. nse_bhavcopy starts 2026-04-02, so no bar has enough history yet; this becomes scoreable once roughly a year of bhavcopy has accumulated.',
  },
  {
    name: 'base_breakout',
    label: 'Year-long base → fresh BUY',
    minBars: 252 + 50,
    source: 'reconstructed',
    blockedReason: 'Not scoreable on Indian data: the premise is a YEAR of going nowhere, so one firing needs 252 sessions before it, and nse_bhavcopy holds ~82. Becomes measurable here around mid-2027. It HAS been measured on US history instead — backend/baseBreakoutStudy.js, 498 S&P 500 names over 2014-2026, 2,358 firings at the tight setting: 22-day median excess over the index +0.48% (t=4.1), decaying smoothly to nothing as the base is allowed to widen, and no effect at all at 5 or 10 days. Real but small, and the universe is today\'s index members, so survivorship bias flatters it by an unknown amount. Treat as a research filter, not an edge.',
  },
  {
    name: 'alert_any_trigger', label: 'Any trigger (alert filter)', source: 'recorded',
    description: 'The alert lists\' "Any trigger" filter, formerly "Early movers": SuperTrend just turned green, bullish RSI divergence, a fresh 20-day breakout, or volume at 1.2x average or more on an up day.',
    blockedReason: 'Not scored as a combination. It is a union of four unlike events, so one number would mostly measure whichever fires most often. Two are scored on their own (supertrend_flip_up, breakout_20d); RSI divergence and the 1.2x up-day volume rule are not recorded anywhere. Use it to browse a list, not as a signal.',
  },
  {
    name: 'us_trend_position', label: 'US trend position (above / below trend)', market: 'US', source: 'recorded', minBars: 200,
    description: 'On a US instrument page: price against its moving averages, the order of those averages, and MACD, averaged into one percentage. Formerly shown as BULLISH / BEARISH.',
    blockedReason: 'A description of where the price stands, true for weeks at a time, not an event with a date to score from. Nothing records it, and the US scorecard covers only the US quant picks, so no claim about later returns is made.',
  },
  {
    name: 'sector_position_label', label: 'Sector table label', source: 'recorded',
    description: 'The Signal column on the India and US sector tables (LEADING, STRONG and so on), from RRG position, the momentum score and the day\'s move.',
    blockedReason: 'Not scored. The momentum score behind it is computed in the browser and never recorded, so past labels cannot be recovered. The RRG quadrant entries it leans on are scored for US sectors (us_rrg_enter_*). Read the label as a description, not a call.',
  },
  {
    name: 'us_macro_regime',
    label: 'US macro regime (cooling / neutral / re-accelerating)',
    source: 'recorded',
    blockedReason: 'A market-wide claim, not a per-symbol one, so signals/scorecard.js — which measures each symbol against an index — cannot express it, the same reason expiry_volatility sits here. It IS recorded before the outcome exists: dailyJobs writes macro_signal_snapshots every day, and on 2026-09-16 that day\'s snapshot was written at 09:10 UTC against an 18:00 UTC announcement, which is what makes the record checkable at all. It is now also SCORED, by backend/macro/fomc.js and backend/macro/fomcScorecard.js (GET /api/macro/fomc-scorecard): each meeting\'s decision is derived from DFEDTARU — unrevised, and effective the day after the announcement, so the value on the meeting date is deliberately not read — and paired with the bias that predates it. What it still is not is SCOREABLE, because the sample is the problem, not the machinery. A regime is a STATE that persists for months and this repo\'s first rule is that signals fire on transitions, not states, so the honest unit is the FOMC decision: eight a year, floor of 20, roughly two and a half years of live recording away. As of 2026-09-16 the tally is 0 resolved and 1 pending — the panel read hold-compatible into a 25bp hike, and one meeting is not evidence in either direction. A credible sample sooner needs the ALFRED vintage reconstruction (FRED_API_KEY + macro/ingest.js runIngest({ mode: "backfill", asOf }) walked back through history), which would give on the order of 60-90 transitions since 2000 using data as it was actually known at the time; that evidence would be reconstructed and must be reported separately rather than pooled with the recorded rows. Until the recorded sample clears the floor, treat the panel as a data display, not as evidence about anything.',

  },
  {
    name: 'expiry_volatility',
    label: 'Monthly expiry volatility',
    source: 'recorded',
    blockedReason: 'A market-wide claim, not a per-symbol one, so this scorer — which measures each symbol against the index — cannot express it. It IS measured, by backend/expiryStudy.js against every non-expiry session since 2015: over 139 monthly expiries the effect is within noise (intraday range 6% wider, t=0.11). Registered here so a signal that fires on the whole market is not simply absent from the list.',
  },
];

// Signals captured at publication time rather than recomputed. These carry the
// strongest evidence, because the row existed before the outcome did.
const RECORDED_SIGNALS = [
  { name: 'picks_top25', label: 'Quant picks (top 25)', source: 'recorded', description: 'Every symbol written to stock_pick_snapshots that day.' },
  { name: 'picks_top10', label: 'Quant picks (top 10)', source: 'recorded', description: 'The top 10 of the same snapshot — tests whether rank ordering carries information.' },
  { name: 'high_52w',    label: 'New 52-week high',     source: 'recorded', description: 'nse_52_week_high_low reported the stock set its 52-week high that session.' },

  // US picks. Recorded to us_pick_snapshots and scored against SPY by
  // usPicks/scorecard.js — NOT by signals/scorecard.js, whose calendar and
  // benchmark are Indian. `market` is the flag that scorer honours; without it
  // an entry here would be scored against NIFTY on a bhavcopy calendar and
  // rendered as if that meant something.
  { name: 'us_picks_top25', label: 'US quant picks (top 25)', source: 'recorded', market: 'US', scoredBy: '/api/us/stock-picks/scorecard', description: 'Every symbol written to us_pick_snapshots that day. Excess over SPY.' },
  { name: 'us_picks_top10', label: 'US quant picks (top 10)', source: 'recorded', market: 'US', scoredBy: '/api/us/stock-picks/scorecard', description: 'The top 10 of the same snapshot — tests whether rank ordering carries information.' },

  // RRG quadrant entries, US sector ETFs against SPY. A sector's completed-week
  // RRG point moves into a quadrant it was outside for the four weeks before.
  // Scored by rrg/scorecard.js (weekly bars, excess over SPY at 4/8/13 weeks),
  // NOT by signals/scorecard.js — `market: 'US'` is what keeps these off the
  // NIFTY calendar. Two halves, never pooled: the reconstruction from ~11 years
  // of daily bars, and the rows recordRrgEntries writes the weekend an entry
  // happens. A point needs 77 weeks of shared history (52 for RS-Ratio's
  // average, then 26 for RS-Momentum's), plus 4 for the cooldown.
  ...[
    ['Leading', 'bullish', 'RS-Ratio and RS-Momentum both at or above 100: ahead of SPY and above its own recent average. Read as strength.'],
    ['Improving', 'bullish', 'RS-Ratio below 100 with RS-Momentum at or above 100: behind SPY but above its own recent average. Read as the step before Leading.'],
    ['Weakening', 'bearish', 'RS-Ratio at or above 100 with RS-Momentum below 100: ahead of SPY but below its own recent average. Read as an early warning.'],
    ['Lagging', 'bearish', 'RS-Ratio and RS-Momentum both below 100: behind SPY and below its own recent average. Read as weakness.'],
  ].map(([q, direction, what]) => ({
    name: `us_rrg_enter_${q.toLowerCase()}`, label: `RRG: entered ${q}`, source: 'recorded', market: 'US', minBars: 81,
    direction, scoredBy: '/api/rrg/scorecard',
    description: `A US sector ETF's weekly RRG point entered ${q} against SPY, having been outside it for the previous four completed weeks. ${what}`,
  })),

  // The same four claims for the RRG's theme pool (rrg/universe.js
  // US_RRG_THEME_KEYS — physical AI, as ROBO, from 2026-11-26), under names of
  // their own so the sector rows above never absorb a theme's entries. Same
  // detector, same rule version, same scorer; only the pool differs. One fund
  // enters each quadrant a handful of times in nine years, so these read "too
  // few to judge" — visibly unvalidated, which is what they are.
  ...['Leading', 'Improving', 'Weakening', 'Lagging'].map(q => ({
    name: `us_rrg_theme_enter_${q.toLowerCase()}`, label: `RRG theme: entered ${q}`, source: 'recorded', market: 'US', minBars: 81,
    direction: q === 'Leading' || q === 'Improving' ? 'bullish' : 'bearish', scoredBy: '/api/rrg/scorecard',
    description: `A US theme ETF on the RRG (physical AI, as ROBO — robotics & automation) entered ${q} against SPY, having been outside it for the previous four completed weeks. Scored as its own pool, apart from the sector ETFs.`,
  })),
  // The lime bars on an index's Signal Engine chart. Same detector as
  // volume_thrust, on NSE's index volume — but an index's volume is a sum over
  // 50 to 500 stocks, so it is scored apart (signals/indexThrust.js) from NSE's
  // index archive rather than borrowing the stock record, and counted by
  // session because overlapping indices fire on the same heavy days.
  {
    name: 'index_volume_thrust', label: 'Volume thrust on an NSE index', source: 'reconstructed', minBars: 22,
    scoredBy: '/api/signals/scorecard',
    description: 'The volume_thrust rule — volume at least 2× its 20-session baseline on an up close, counted on the first day of a run — on an NSE index, using shares traded across the constituents from NSE\'s daily ind_close_all archive. Scored over the indices the app charts, against NIFTY 50, on the archive\'s own calendar; a session on which several indices fire counts once.',
  },
];

const ALL_SIGNALS = [...PRICE_SIGNALS, ...RECORDED_SIGNALS, ...BLOCKED_SIGNALS];
const signalMeta = (name) => ALL_SIGNALS.find(s => s.name === name) || null;

/**
 * Run every price detector across one symbol's series.
 *
 * `fromDate` skips dates already recorded, so a daily run is cheap and a
 * backfill is the same code path with an earlier start.
 */
function detectAll(S, { fromDate = null } = {}) {
  const out = [];
  for (const sig of PRICE_SIGNALS) {
    for (let i = Math.max(1, sig.minBars); i < S.dates.length; i++) {
      if (fromDate && S.dates[i] < fromDate) continue;
      const meta = sig.detect(S, i);
      if (meta) out.push({ signal: sig.name, date: S.dates[i], meta });
    }
  }
  return out;
}

module.exports = {
  PRICE_SIGNALS, RECORDED_SIGNALS, BLOCKED_SIGNALS, ALL_SIGNALS,
  signalMeta, detectAll, supertrendFlipUp, breakout, squeezeStart,
  volumeThrust, isThrustBar, relativeVolume, VOLUME_THRUST_MULT,
  maCrossUp, maCrossVolume, maCrossQuiet, crossedUpAt, deadCatAt, thrustWithin, smaSeries,
  deadCatBounce, deadCatCross, isDeadCatBounceBar, dropFromPeak,
  CROSS_FAST, CROSS_SLOW, CROSS_MID, CONFIRM_WINDOW, DROP_LOOKBACK, DROP_PCT,
};
