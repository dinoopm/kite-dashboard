// ─── Would timing the NIFTY with India Money Flow have worked? ───────────────
//
// The India panel's red RISK-OFF reads as "sell", exactly as the US one did.
// This asks the same question moneyFlowTimingStudy.js asked of the S&P 500,
// on as much Indian history as the inputs allow:
//
//   if you had held the NIFTY only when the word allowed it, how would you
//   have done against simply holding?
//
// Same discipline as the US study, and the same code wherever the arithmetic
// is the same (timingRun, flipForwards, baseForwards, labelLookup, the
// strategies, the cost and the lag all come from moneyFlowTimingStudy.js):
//
// 1. NO RE-IMPLEMENTATION. The word comes from indiaMoneyFlow.indiaRegimeHistory
//    — the panel's rule over the panel's inputs.
// 2. NO LOOK-AHEAD. The word for a session is known once NSE posts that
//    session's file; the trade happens at the next close (LAG = 2).
// 3. FAIR CASH. Out of the market earns the overnight rate — NSE's NIFTY 1D
//    Rate Index, from the same archive — not zero.
// 4. FAIR HOLDING. Holding the NIFTY earns its dividends: NIFTY 50 is turned
//    into a total-return series with NSE's own NIFTY50 Dividend Points index
//    (cumulative within the financial year, reset each April). Without it,
//    holding would be docked ~1.3% a year and stepping out would look better
//    than it was. NIFTY SMALLCAP 250 has no dividend-points index in the
//    archive, so it is price-only — which flatters stepping out of it, and is
//    labelled so.
// 5. COSTS. 0.05% per switch, as in the US study.
// 6. FLIPS, NOT STATES, for the event table.
//
// SPAN. The gilt index is only in the cached archive from 2021-11-26, and
// nowhere this app can reach goes further back (Yahoo has no Indian gilt
// series with history; NSE's history endpoints refused on 2026-11-26), so the
// replay runs from late December 2021: about five years, one market path —
// the 2022 sell-off, the 2023–24 smallcap run, the correction after. That is
// short. The number of separate RISK-OFF stretches is reported with the
// result, and the panel refuses to quote the comparison below MIN_EPISODES
// (indiaMoneyFlow.js).
//
// RECONSTRUCTED and in-sample, like the US study. The result is copied into
// the registry (india_risk_regime.timingStudy) with the date it was run; rerun
// when the rule changes:
//   node backend/indiaMoneyFlowTimingStudy.js [--dir=<nse-index-eod cache>]

const { timingRun, flipForwards, baseForwards, labelLookup, STRATEGIES, COST, LAG } = require('./moneyFlowTimingStudy');
const { indiaRegimeHistory, rupeeCloses, SERIES, MIN_EPISODES } = require('./indiaMoneyFlow');
const nse = require('./nseIndexCloses');

const HORIZONS = [21, 63];
const START = '2021-01-01';
const NAMES = Object.freeze({ dividendPoints: 'NIFTY50 DIVIDEND POINTS', cash: 'NIFTY 1D RATE INDEX' });

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const summarise = (rs) => ({ n: rs.length, mean: mean(rs), median: median(rs), up: rs.length ? rs.filter(v => v > 0).length / rs.length : null });

/**
 * Price closes + NSE dividend points → [{date, adj}], a total-return path.
 * Dividend points accumulate through the financial year and reset to zero in
 * April; a drop marks the reset, and the new year's points so far are that
 * day's dividend. A missing points value adds nothing. Pure.
 */
function totalReturnSeries(prices, dividendPoints) {
  const pts = new Map((dividendPoints || []).map(r => [r.date, r.close]));
  const out = [];
  let adj = null, prevPrice = null, prevPts = null;
  for (const { date, close } of prices) {
    const p = pts.has(date) ? pts.get(date) : null;
    if (adj == null) adj = close;
    else {
      let div = 0;
      if (p != null && prevPts != null) div = p >= prevPts ? p - prevPts : p;
      adj *= (close + div) / prevPrice;
    }
    out.push({ date, adj });
    prevPrice = close;
    if (p != null) prevPts = p;
  }
  return out;
}

/** Daily cash return from an overnight-rate index: from `date` to the next row. Pure. */
function cashFromIndex(rows) {
  const next = new Map();
  for (let i = 0; i + 1 < rows.length; i++) next.set(rows[i].date, rows[i + 1].close / rows[i].close - 1);
  return (d) => next.get(d) ?? 0;
}

/** Separate stretches of a label in the replay. Pure. */
function episodes(history, label) {
  return history.filter((h, i) => h.label === label && (i === 0 || history[i - 1].label !== label)).length;
}

async function yahooDates(symbol, period1) {
  const YahooFinance = require('yahoo-finance2').default;
  const yf = new YahooFinance({ suppressNotices: ['yahooSurvey'] });
  const c = await yf.chart(symbol, { period1, interval: '1d' }, { validateResult: false });
  // ^NSEI bars are stamped at the 09:15 IST open, i.e. the previous evening in UTC.
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
  return c.quotes.filter(q => q.close != null).map(q => fmt.format(q.date));
}

async function runIndiaMoneyFlowTimingStudy({ store = nse.createStore(), fetchRupee = rupeeCloses, fetchBenchDates = (from) => yahooDates('^NSEI', from) } = {}) {
  const { series, calendar, holes } = nse.readCloses(
    [SERIES.stocks, SERIES.gilts, SERIES.smallcaps, NAMES.dividendPoints, NAMES.cash], { from: START, store });
  const rupee = await fetchRupee(START);
  const history = indiaRegimeHistory({ stocks: series[SERIES.stocks], gilts: series[SERIES.gilts], smallcaps: series[SERIES.smallcaps], rupee }, { sessions: Infinity });
  if (history.length < 2) throw new Error('India money flow timing study: not enough history in the archive cache');
  const from = history[0].date, to = history[history.length - 1].date;

  // The archive's calendar against Yahoo's ^NSEI: a session one has and the
  // other lacks is reported, never silently absorbed into a 21-bar window.
  let calendarGaps = null;
  try {
    const bench = await fetchBenchDates(START);
    const have = new Set(calendar);
    calendarGaps = { archiveLacks: bench.filter(d => d >= calendar[0] && d <= calendar[calendar.length - 1] && !have.has(d)), unfetchedWeekdays: holes };
  } catch (e) { calendarGaps = { error: e.message, unfetchedWeekdays: holes }; }

  const labelAt = labelLookup(history);
  const cashAt = cashFromIndex(series[NAMES.cash]);
  const flips = history.filter((h, i) => i && h.label !== history[i - 1].label).length;
  const mid = history[Math.floor(history.length / 2)].date;
  const periods = [['whole', from, null], ['firstHalf', from, mid], ['secondHalf', mid, null]];
  const assets = {
    NIFTY50: totalReturnSeries(series[SERIES.stocks], series[NAMES.dividendPoints]),
    SMALLCAP250: series[SERIES.smallcaps].map(r => ({ date: r.date, adj: r.close })), // price only — see header
  };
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
  const years = history.length / 252;
  const share = (l) => history.filter(h => h.label === l).length / history.length;
  return {
    period: { from, to }, sessions: history.length, years, flipsPerYear: flips / years,
    riskOffEpisodes: episodes(history, 'RISK-OFF'), riskOnEpisodes: episodes(history, 'RISK-ON'),
    timeIn: { 'RISK-ON': share('RISK-ON'), NEUTRAL: share('NEUTRAL'), 'RISK-OFF': share('RISK-OFF') },
    strategies, events, calendarGaps, cost: COST, lag: LAG, ranAt: new Date().toISOString(),
  };
}

module.exports = { runIndiaMoneyFlowTimingStudy, totalReturnSeries, cashFromIndex, episodes, MIN_EPISODES, NAMES };

if (require.main === module) {
  require('dotenv').config({ path: __dirname + '/../.env', quiet: true });
  const dirArg = process.argv.find(a => a.startsWith('--dir='));
  const store = nse.createStore(dirArg ? dirArg.slice(6) : undefined);
  const pct = (v) => (v == null ? '–' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`);
  runIndiaMoneyFlowTimingStudy({ store }).then(out => {
    console.log(`India Money Flow replayed ${out.period.from} → ${out.period.to}: ${out.sessions} sessions (${out.years.toFixed(1)} years), ${out.flipsPerYear.toFixed(0)} flips a year.`);
    console.log(`Separate stretches: RISK-OFF ${out.riskOffEpisodes} (${out.riskOffEpisodes >= MIN_EPISODES ? 'enough' : 'too few'} for the panel to quote), RISK-ON ${out.riskOnEpisodes}. Time in: ${Object.entries(out.timeIn).map(([k, v]) => `${k} ${(v * 100).toFixed(0)}%`).join(', ')}.`);
    console.log(`Calendar: archive lacks ${out.calendarGaps?.archiveLacks?.length ?? '?'} ^NSEI session(s) ${JSON.stringify(out.calendarGaps?.archiveLacks || out.calendarGaps?.error)}; unfetched weekdays ${out.calendarGaps?.unfetchedWeekdays?.length}.`);
    console.log(`Trade at the close after the word is known; cash at the NIFTY 1D Rate Index; ${out.cost * 100}% a switch.\n`);
    for (const [sym, byPeriod] of Object.entries(out.strategies)) {
      for (const [p, rows] of Object.entries(byPeriod)) {
        if (p === 'sameCloseOutOnRiskOff') continue;
        for (const [k, r] of Object.entries(rows)) console.log(`${sym.padEnd(11)} ${p.padEnd(10)} ${k.padEnd(13)} CAGR ${pct(r.cagr).padStart(7)}  maxDD ${pct(r.maxDD).padStart(7)}  Sharpe ${r.sharpe?.toFixed(2)}  invested ${(r.invested * 100).toFixed(0)}%  switches/yr ${r.switchesPerYear.toFixed(0)}`);
      }
      const s = byPeriod.sameCloseOutOnRiskOff;
      console.log(`${sym.padEnd(11)} whole      same close (optimistic) out on RISK-OFF  CAGR ${pct(s.cagr)}  Sharpe ${s.sharpe?.toFixed(2)}\n`);
    }
    for (const [sym, byH] of Object.entries(out.events)) {
      for (const [h, e] of Object.entries(byH)) {
        console.log(`${sym} ${h}: base mean ${pct(e.base.mean)} · into RISK-OFF n ${e.intoRiskOff.n} mean ${pct(e.intoRiskOff.mean)} median ${pct(e.intoRiskOff.median)} · into RISK-ON n ${e.intoRiskOn.n} mean ${pct(e.intoRiskOn.mean)} median ${pct(e.intoRiskOn.median)}`);
      }
    }
    const w = (sym, k) => +(out.strategies[sym].whole[k].cagr * 100).toFixed(1);
    console.log(`\nFor registry india_risk_regime.timingStudy: ranOn '${new Date(out.ranAt).toLocaleDateString('en-CA')}', period { from: '${out.period.from}', to: '${out.period.to}' }, ` +
      `riskOffEpisodes ${out.riskOffEpisodes}, cagr { NIFTY50: { hold: ${w('NIFTY50', 'hold')}, outOnRiskOff: ${w('NIFTY50', 'outOnRiskOff')} }, SMALLCAP250: { hold: ${w('SMALLCAP250', 'hold')}, outOnRiskOff: ${w('SMALLCAP250', 'outOnRiskOff')} } }`);
    process.exit(0);
  }).catch(e => { console.error(e.message); process.exit(1); });
}
