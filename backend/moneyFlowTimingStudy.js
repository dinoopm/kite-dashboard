// ─── Would timing the S&P 500 / Nasdaq 100 with Money Flow have worked? ──────
//
// The Money Flow panel says RISK-ON / NEUTRAL / RISK-OFF, and the natural
// reading of a red RISK-OFF is "sell". The registry calls it a data display
// that was never tested as a forecast (risk_regime, blocked); this asks the
// question a reader actually has, on 19 years of US history:
//
//   if you had held SPY or QQQ only when the word allowed it, how would you
//   have done against simply holding?
//
// Choices that decide whether this is evidence or decoration:
//
// 1. NO RE-IMPLEMENTATION. The word comes from riskRegime.regimeHistory —
//    the same rule, thresholds and closes the panel replays.
// 2. NO LOOK-AHEAD. The word is known after the close it is computed from;
//    the trade happens at the NEXT close, so it earns from the session after
//    that (LAG = 2). Acting at the same close is reported separately as the
//    optimistic case, never as the headline.
// 3. FAIR CASH. Out of the market earns the 3-month T-bill (^IRX), not zero —
//    zero would make every "stay out" rule look worse than it is.
// 4. COSTS. 0.05% per switch. The word flips ~50 times a year.
// 5. FLIPS, NOT STATES. The event table measures from each change of word,
//    against the base rate of every day in the same period. Flips cluster, so
//    the effective sample is well under the count printed.
//
// This is RECONSTRUCTED evidence — rules written in 2026, replayed backwards,
// in-sample — and is labelled so wherever it is quoted. The result is copied
// into the registry (risk_regime.timingStudy) with the date it was run; rerun
// this when the rule changes:  node backend/moneyFlowTimingStudy.js

const { regimeHistory } = require('./riskRegime');

const COST = 0.0005;
const LAG = 2;
const HORIZONS = [21, 63];
const START = '2006-01-01'; // HYG, the youngest input, starts April 2007.

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** The latest settled word on or before a date — a bond holiday carries the last one. Pure. */
function labelLookup(history) {
  const dates = history.map(h => h.date);
  return (d) => {
    let lo = 0, hi = dates.length - 1, at = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (dates[m] <= d) { at = m; lo = m + 1; } else hi = m - 1; }
    return at < 0 ? null : history[at].label;
  };
}

/** Daily cash return from ^IRX (annual %, quoted daily), carried over missing days. Pure. */
function cashLookup(irx) {
  const rows = [...irx].sort((a, b) => (a.date < b.date ? -1 : 1));
  return (d) => {
    let lo = 0, hi = rows.length - 1, at = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (rows[m].date <= d) { at = m; lo = m + 1; } else hi = m - 1; }
    return at < 0 ? 0 : rows[at].close / 100 / 252;
  };
}

/**
 * One strategy over one asset. `asset` is [{date, adj}] (dividend-adjusted),
 * `inMarket(label)` says whether the word allows holding. The position on
 * day i is decided by the word at day i − lag. Pure.
 */
function timingRun(asset, labelAt, cashAt, inMarket, { lag = LAG, cost = COST, from = null, to = null } = {}) {
  let eq = 1, peak = 1, maxDD = 0, prev = null, switches = 0, held = 0, n = 0;
  const excess = [];
  for (let i = Math.max(lag, 1); i < asset.length; i++) {
    const d = asset[i].date;
    if ((from && d < from) || (to && d > to)) continue;
    const label = labelAt(asset[i - lag].date);
    if (!label) continue;
    const pos = inMarket(label) ? 1 : 0;
    const cash = cashAt(asset[i - 1].date);
    let r = pos ? asset[i].adj / asset[i - 1].adj - 1 : cash;
    if (prev != null && pos !== prev) { r -= cost; switches++; }
    prev = pos;
    eq *= 1 + r; peak = Math.max(peak, eq); maxDD = Math.min(maxDD, eq / peak - 1);
    excess.push(r - cash); held += pos; n++;
  }
  if (!n) return null;
  const years = n / 252;
  const m = mean(excess);
  const sd = Math.sqrt(mean(excess.map(x => (x - m) ** 2)));
  return { cagr: eq ** (1 / years) - 1, maxDD, sharpe: sd ? (m * 252) / (sd * Math.sqrt(252)) : null, invested: held / n, switchesPerYear: switches / years, years };
}

/** Forward h-session returns from the close after each flip INTO `into`. Pure. */
function flipForwards(history, asset, into, h) {
  const idx = new Map(asset.map((r, i) => [r.date, i]));
  const out = [];
  history.forEach((x, k) => {
    if (!k || x.label !== into || history[k - 1].label === into) return;
    const i = idx.get(x.date);
    if (i != null && i + 1 + h < asset.length) out.push(asset[i + 1 + h].adj / asset[i + 1].adj - 1);
  });
  return out;
}

/** Every day's forward h-session return from `from` on — the base rate. Pure. */
function baseForwards(asset, h, from) {
  const out = [];
  for (let i = 0; i + 1 + h < asset.length; i++) if (asset[i].date >= from) out.push(asset[i + 1 + h].adj / asset[i + 1].adj - 1);
  return out;
}

const summarise = (rs) => ({ n: rs.length, mean: mean(rs), median: median(rs), up: rs.length ? rs.filter(v => v > 0).length / rs.length : null });

const STRATEGIES = {
  hold: () => true,
  outOnRiskOff: (l) => l !== 'RISK-OFF',
  onlyRiskOn: (l) => l === 'RISK-ON',
};

async function yahooSeries(symbol) {
  const YahooFinance = require('yahoo-finance2').default;
  const yf = new YahooFinance({ suppressNotices: ['yahooSurvey'] });
  const c = await yf.chart(symbol, { period1: START, interval: '1d' }, { validateResult: false });
  return c.quotes.filter(q => q.close != null).map(q => ({ date: q.date.toISOString().slice(0, 10), close: q.close, adj: q.adjclose ?? q.close }));
}

async function runMoneyFlowTimingStudy({ fetchSeries = yahooSeries } = {}) {
  const [tnx, spy, tlt, hyg, lqd, qqq, irx] = await Promise.all(['^TNX', 'SPY', 'TLT', 'HYG', 'LQD', 'QQQ', '^IRX'].map(fetchSeries));
  const history = regimeHistory({ tnx, spy, tlt, hyg, lqd }, { sessions: Infinity });
  const from = history[0].date, to = history[history.length - 1].date;
  const labelAt = labelLookup(history), cashAt = cashLookup(irx);
  const flips = history.filter((h, i) => i && h.label !== history[i - 1].label).length;
  const periods = [['whole', from, null], ['2007–12', from, '2012-12-31'], ['2013–19', '2013-01-01', '2019-12-31'], ['2020–', '2020-01-01', null]];
  const assets = { SPY: spy, QQQ: qqq };
  const strategies = {}, events = {};
  for (const [sym, asset] of Object.entries(assets)) {
    strategies[sym] = {};
    for (const [p, f, t] of periods) {
      strategies[sym][p] = Object.fromEntries(Object.entries(STRATEGIES).map(([k, rule]) => [k, timingRun(asset, labelAt, cashAt, rule, { from: f, to: t })]));
    }
    strategies[sym].sameCloseOutOnRiskOff = timingRun(asset, labelAt, cashAt, STRATEGIES.outOnRiskOff, { lag: 1, from });
    events[sym] = {};
    for (const h of HORIZONS) {
      events[sym][`${h}d`] = {
        base: summarise(baseForwards(asset, h, from)),
        intoRiskOff: summarise(flipForwards(history, asset, 'RISK-OFF', h)),
        intoRiskOn: summarise(flipForwards(history, asset, 'RISK-ON', h)),
      };
    }
  }
  return { period: { from, to }, sessions: history.length, flipsPerYear: flips / (history.length / 252), strategies, events, cost: COST, lag: LAG, ranAt: new Date().toISOString() };
}

module.exports = { runMoneyFlowTimingStudy, timingRun, flipForwards, baseForwards, labelLookup, cashLookup, STRATEGIES, COST, LAG };

if (require.main === module) {
  require('dotenv').config({ path: __dirname + '/../.env', quiet: true });
  const pct = (v) => (v == null ? '–' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`);
  runMoneyFlowTimingStudy().then(out => {
    console.log(`Money Flow replayed ${out.period.from} → ${out.period.to}: ${out.sessions} sessions, ${out.flipsPerYear.toFixed(0)} flips a year.`);
    console.log(`Trade at the close after the word is known; cash at ^IRX; ${out.cost * 100}% a switch.\n`);
    for (const [sym, byPeriod] of Object.entries(out.strategies)) {
      for (const [p, rows] of Object.entries(byPeriod)) {
        if (p === 'sameCloseOutOnRiskOff') continue;
        for (const [k, r] of Object.entries(rows)) console.log(`${sym} ${p.padEnd(8)} ${k.padEnd(13)} CAGR ${pct(r.cagr).padStart(7)}  maxDD ${pct(r.maxDD).padStart(7)}  Sharpe ${r.sharpe.toFixed(2)}  invested ${(r.invested * 100).toFixed(0)}%`);
      }
      const s = byPeriod.sameCloseOutOnRiskOff;
      console.log(`${sym} whole    same close (optimistic) out on RISK-OFF  CAGR ${pct(s.cagr)}  Sharpe ${s.sharpe.toFixed(2)}\n`);
    }
    for (const [sym, byH] of Object.entries(out.events)) {
      for (const [h, e] of Object.entries(byH)) {
        console.log(`${sym} ${h}: base mean ${pct(e.base.mean)} · into RISK-OFF n ${e.intoRiskOff.n} mean ${pct(e.intoRiskOff.mean)} median ${pct(e.intoRiskOff.median)} · into RISK-ON n ${e.intoRiskOn.n} mean ${pct(e.intoRiskOn.mean)}`);
      }
    }
    const w = (sym, k) => +(out.strategies[sym].whole[k].cagr * 100).toFixed(1);
    console.log(`\nFor registry risk_regime.timingStudy: ranOn '${new Date(out.ranAt).toLocaleDateString('en-CA')}', period '${out.period.from} → ${out.period.to}', ` +
      `cagr { SPY: { hold: ${w('SPY', 'hold')}, outOnRiskOff: ${w('SPY', 'outOnRiskOff')} }, QQQ: { hold: ${w('QQQ', 'hold')}, outOnRiskOff: ${w('QQQ', 'outOnRiskOff')} } }`);
    process.exit(0);
  }).catch(e => { console.error(e.message); process.exit(1); });
}
