// ─── India Money Flow: is money leaning toward risk or toward safety? ────────
//
// The Indian counterpart of riskRegime.js, built the same way: three one-month
// gauges, each −1 / 0 / +1, summed into RISK-ON / NEUTRAL / RISK-OFF. It
// describes what money did; it forecasts nothing (registry: india_risk_regime,
// blocked — see indiaMoneyFlowTimingStudy.js for what acting on it did).
//
// The US gauges do not translate, so the families were chosen from what India
// actually has, and checked for independence over the replay (2021-12-27 →
// 2026-11-27, 1,214 sessions of 21-session readings, signed as below):
//
//   1. Stocks vs gilts — NIFTY 50 minus the NIFTY 10 yr Benchmark G-Sec index
//      (clean price; both price-only, as SPY and TLT are in the US gauge).
//      Domestic money choosing between equities and government bonds. Honest
//      caveat: the gilt leg moves about 1pp a month against the NIFTY's 4–5,
//      so this reads mostly as the NIFTY's own month (correlation 0.97).
//   2. Smallcaps vs NIFTY 50 — NIFTY SMALLCAP 250 minus NIFTY 50. Risk appetite
//      inside equities, standing in for junk-vs-investment-grade credit, which
//      India has no liquid market for. Correlation with (1): 0.09.
//   3. The rupee — its one-month change against the dollar (Yahoo INR=X).
//      Foreign money: a falling rupee is capital leaving. Correlation with (1):
//      0.41 (foreign selling hits the NIFTY and the rupee together), with
//      (2): −0.01. The largest overlap of the three, and r² = 0.17.
//
// Considered and left out, so nobody adds them back without reading why:
//   · India 10Y yield direction, the US panel's first gauge. Indian gilts are
//     not a safe haven — over the same span gilt prices rose WITH the NIFTY
//     (correlation +0.48), and the 2022 sell-off came with rising yields. A
//     "falling yield = money into safety" gauge would read India backwards,
//     and the bond leg is already in (1); scoring it twice counts one fact
//     twice.
//   · India VIX. Its one-month change tracks the NIFTY's (−0.43) about as
//     closely as the rupee does, but it measures option prices, not where
//     money went.
//   · FII/DII cash flows. fii_dii_activity starts 2026-04-23: too short to
//     replay, so a gauge built on it could never be shown to mean anything.
//
// Bands were set from each reading's spread, never from returns, and before
// the replay was run: roughly 0.4–0.55 of a standard deviation, rounded.
// Stocks vs gilts takes the US stocks-vs-Treasuries band (±2pp; sd 3.6pp),
// smallcaps ±2pp (sd 3.9pp), the rupee ±0.5% (sd 1.1%). Each gauge reads
// "flat" on 41–48% of sessions.
//
// ONE READ, NOT TWO. The US panel shows a live intraday word and records the
// settled one, and had to explain why they can differ. This panel only shows
// the settled read: the last NSE session in the archive, from closes alone.
// What the panel says is exactly what the recorder writes. The rupee enters
// as its last London close BEFORE that session — Yahoo's INR=X day ends at
// London midnight, after NSE has closed, so the same-day bar would know
// something the NSE close did not. Lagged one bar, the read is causal at the
// NSE close and complete as soon as NSE posts its file.

const YahooFinance = require('yahoo-finance2').default;
const { band, roundKeepingSide, sinceFor } = require('./riskRegime');
const { ruleFingerprint } = require('./signals/audit');
const nse = require('./nseIndexCloses');

const yf = new YahooFinance({ suppressNotices: ['yahooSurvey'] });

const r1 = (v) => (v == null || !isFinite(v) ? null : +v.toFixed(1));
const r2 = (v) => (v == null || !isFinite(v) ? null : +v.toFixed(2));

const SERIES = Object.freeze({
  stocks: 'NIFTY 50',
  gilts: 'NIFTY 10 YR BENCHMARK G-SEC (CLEAN PRICE)',
  smallcaps: 'NIFTY SMALLCAP 250',
  rupee: 'INR=X',
});

const RULES = Object.freeze({
  windowSessions: 21,       // NSE sessions ≈ 1 month
  stocksGiltsBandPp: 2,     // NIFTY 50 − 10Y G-sec 1mo return gap inside ±this is "tied"
  smallcapBandPp: 2,        // SMALLCAP 250 − NIFTY 50 1mo return gap inside ±this is "tied"
  rupeeBandPct: 0.5,        // rupee's 1mo change vs the dollar inside ±this is "flat"
  verdictAt: 2,             // |sum of gauge scores| needed for RISK-ON / RISK-OFF
});
const HISTORY_SESSIONS = 60;
// The replay is quoted on the panel only past this many separate RISK-OFF
// stretches — below it, one or two episodes decide the whole comparison and
// the panel says "too few to judge" instead (CLAUDE.md's ~20 floor).
const MIN_EPISODES = 20;

/** The rule: three one-month readings → three scores and a label. Pure. */
function scoreIndiaRegime({ stocksGilts1mo, smallcap1mo, rupee1mo }, rules = RULES) {
  const scores = {
    stocksGilts: band(stocksGilts1mo, rules.stocksGiltsBandPp),
    smallcaps: band(smallcap1mo, rules.smallcapBandPp),
    rupee: band(rupee1mo, rules.rupeeBandPct),
  };
  const score = scores.stocksGilts + scores.smallcaps + scores.rupee; // −3…+3
  const label = score >= rules.verdictAt ? 'RISK-ON' : score <= -rules.verdictAt ? 'RISK-OFF' : 'NEUTRAL';
  return { scores, score, label };
}

/**
 * The latest rupee close from a London day strictly BEFORE `date` (see the
 * header: the same-day bar closes after NSE does). Weekend bars are dropped —
 * Yahoo appends a live quote stamped with the weekend day, which is not a
 * close. Pure.
 */
function rupeeAsOf(rows) {
  const sorted = (rows || []).filter(r => r.close != null && isFinite(r.close))
    .filter(r => { const wd = new Date(`${r.date}T00:00:00Z`).getUTCDay(); return wd !== 0 && wd !== 6; })
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return (date) => {
    let lo = 0, hi = sorted.length - 1, at = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (sorted[m].date < date) { at = m; lo = m + 1; } else hi = m - 1; }
    return at < 0 ? null : sorted[at];
  };
}

/**
 * The three readings for session i of `dates`, or null when an input is
 * missing. Signed so that positive always leans to risk: stocks beating gilts,
 * smallcaps beating the NIFTY, the rupee firming. Pure.
 */
function readingsAt(maps, rupeeAt, dates, i, w) {
  const at = (k) => maps[k].get(dates[i]);
  const then = (k) => maps[k].get(dates[i - w]);
  const pct = (k) => (at(k) / then(k) - 1) * 100;
  const inrNow = rupeeAt(dates[i]), inrThen = rupeeAt(dates[i - w]);
  if (!inrNow || !inrThen) return null;
  return {
    stocksGilts1mo: pct('stocks') - pct('gilts'),
    smallcap1mo: pct('smallcaps') - pct('stocks'),
    rupee1mo: (inrThen.close / inrNow.close - 1) * 100,
    usdInr: inrNow.close, usdInrDate: inrNow.date,
  };
}

// Changes when the thresholds, the inputs or the scoring change — not when a
// comment does. The series names and the rupee's one-bar lag are part of the
// rule, so they are in it.
const RECORD_INPUTS = 'nse-index-archive-closes+inr-prior-london-close';
const RULE_VERSION = ruleFingerprint('india-risk-regime', [
  JSON.stringify(RULES), JSON.stringify(SERIES), scoreIndiaRegime.toString(), band.toString(),
  readingsAt.toString(), rupeeAsOf.toString(), RECORD_INPUTS,
]);

/**
 * Replay the rule over every NSE session the inputs cover; the last
 * `sessions` are returned. Dates are the archive's — the three index series
 * come from one file per session, so they share a calendar by construction.
 * Pure.
 */
function indiaRegimeHistory({ stocks, gilts, smallcaps, rupee }, { sessions = HISTORY_SESSIONS, rules = RULES } = {}) {
  const maps = Object.fromEntries(Object.entries({ stocks, gilts, smallcaps }).map(([k, rows]) => [k, new Map((rows || []).map(r => [r.date, r.close]))]));
  const dates = [...maps.stocks.keys()].filter(d => maps.gilts.has(d) && maps.smallcaps.has(d)).sort();
  const rupeeAt = rupeeAsOf(rupee);
  const w = rules.windowSessions;
  const out = [];
  for (let i = w; i < dates.length; i++) {
    const x = readingsAt(maps, rupeeAt, dates, i, w);
    if (!x) continue;
    const { label, score, scores } = scoreIndiaRegime(x, rules);
    out.push({
      date: dates[i], label, score, scores,
      stocksGilts1mo: r2(x.stocksGilts1mo), smallcap1mo: r2(x.smallcap1mo), rupee1mo: r2(x.rupee1mo), usdInr: r2(x.usdInr),
    });
  }
  return out.slice(-sessions);
}

const VERDICT_TEXT = {
  'RISK-ON': { tone: 'good', text: 'Money is leaning into Indian equities and smallcaps — no flight to safety.' },
  'RISK-OFF': { tone: 'alert', text: 'Money is leaning toward safety — gilts, large caps or the dollar are winning.' },
  NEUTRAL: { tone: 'neutral', text: 'No decisive rotation between risk and safety right now.' },
};

/**
 * The three gauges for the panel, from one settled session. Each says what it
 * stands in for, because none of them is the thing itself. Display numbers
 * never sit across their own band line (roundKeepingSide). Pure.
 */
function gaugesFor(s, rules = RULES) {
  const sg = roundKeepingSide(s.stocksGilts1mo, rules.stocksGiltsBandPp, 1);
  const sm = roundKeepingSide(s.smallcap1mo, rules.smallcapBandPp, 1);
  const rp = roundKeepingSide(s.rupee1mo, rules.rupeeBandPct, 1);
  const signed = (v, unit) => `${v >= 0 ? '+' : ''}${v}${unit}`;
  return [
    {
      id: 'stocks-vs-gilts', label: 'NIFTY 50 vs 10Y G-sec (1mo)', value: signed(sg, 'pp'), raw: sg, score: s.scores.stocksGilts,
      detail: s.scores.stocksGilts > 0 ? `stocks beating gilts by ${sg}pp — money in risk`
        : s.scores.stocksGilts < 0 ? `gilts beating stocks by ${-sg}pp — money in safety`
        : 'stocks and gilts roughly tied — no rotation',
      standsFor: 'Domestic money choosing equities or government bonds. Gilts move little, so this is mostly the NIFTY\'s own month.',
    },
    {
      id: 'smallcaps', label: 'Smallcaps vs NIFTY 50 (1mo)', value: signed(sm, 'pp'), raw: sm, score: s.scores.smallcaps,
      detail: s.scores.smallcaps > 0 ? `smallcaps ahead by ${sm}pp — risk appetite is on`
        : s.scores.smallcaps < 0 ? `large caps ahead by ${-sm}pp — flight to quality`
        : 'smallcaps and large caps roughly tied',
      standsFor: 'Stands in for junk-vs-safe credit, which India has no liquid market for: NIFTY SMALLCAP 250 against NIFTY 50.',
    },
    {
      id: 'rupee', label: 'Rupee vs dollar (1mo)', value: signed(rp, '%'), raw: rp, score: s.scores.rupee,
      detail: s.scores.rupee > 0 ? `rupee firmer by ${rp}% — foreign money arriving`
        : s.scores.rupee < 0 ? `rupee weaker by ${-rp}% — foreign money leaving`
        : `rupee roughly flat (₹${s.usdInr?.toFixed(2)} a dollar)`,
      standsFor: 'Foreign money, read off the currency (FII flow data only starts Apr 2026). RBI intervention damps it.',
    },
  ];
}

/** The registry's verdict on this rule, shaped for <SignalScore entry=…>. */
function validationEntry() {
  const meta = require('./signals/registry').signalMeta('india_risk_regime');
  return {
    signal: 'india_risk_regime', ruleVersion: RULE_VERSION, source: 'recorded',
    headline: { state: 'unscoreable', text: 'Unvalidated', detail: meta?.blockedReason || 'Not in the signal registry.' },
    description: meta?.description || null, horizons: [],
  };
}

/** The registry's copy of the replay, with the floor the panel quotes it above. */
function timingStudyForPanel() {
  const s = require('./signals/registry').signalMeta('india_risk_regime')?.timingStudy;
  return s ? { ...s, minEpisodes: MIN_EPISODES } : null;
}

/** Yahoo INR=X daily closes, dated by the London day each bar covers. */
async function rupeeCloses(period1) {
  const c = await yf.chart(SERIES.rupee, { period1, interval: '1d' }, { validateResult: false });
  // Yahoo stamps FX bars at London midnight — 23:00 UTC the day before while
  // BST is in force — so slicing the ISO string files every summer bar under
  // the previous day. Date them in the exchange's own zone.
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: c.meta?.exchangeTimezoneName || 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });
  return c.quotes.filter(q => q.close != null).map(q => ({ date: fmt.format(q.date), close: q.close }));
}

/**
 * When a session's outcome starts to exist: 09:15 IST (03:45 UTC) on the next
 * weekday. A holiday makes this earlier than the real next open, never later
 * — the safe side for a deadline. Pure.
 */
function nextNseOpen(sessionDate) {
  const d = new Date(`${sessionDate}T03:45:00Z`);
  do d.setUTCDate(d.getUTCDate() + 1); while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString();
}

/**
 * The newest session NSE could have posted by `now`: today from 18:00 IST on
 * a weekday, otherwise the weekday before. A holiday is not known here, so
 * this can name a day that never traded — callers use it as an upper bound.
 * Pure.
 */
function newestPostableSession(now = new Date()) {
  const ist = nse.istParts(now);
  const d = new Date(`${ist.date}T00:00:00Z`);
  const weekday = ist.weekday >= 1 && ist.weekday <= 5;
  if (!(weekday && ist.minutes >= 18 * 60)) {
    do d.setUTCDate(d.getUTCDate() - 1); while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  }
  return d.toISOString().slice(0, 10);
}

/** Weekdays between a read's session and the newest one NSE could have posted. Pure. */
function sessionsBehind(sessionDate, now = new Date()) {
  if (!sessionDate) return null;
  return Math.max(0, nse.weekdaysBetween(sessionDate, newestPostableSession(now)).length - 1);
}
// More than this and the archive is not just a holiday or two behind: the
// read is stale, and the recording job says so as a failure.
const STALE_AFTER_WEEKDAYS = 4;

// How long one read is served. The read changes once a day, when NSE posts the
// session's file in the evening; half an hour bounds how late the panel can be
// to show it, and how often the archive is asked for a file not yet out.
const READ_MAX_AGE_MS = 30 * 60 * 1000;

// ~7 months back: 60 replayed sessions, each needing 21 before it, plus holidays.
const START = (now) => { const d = new Date(now); d.setUTCMonth(d.getUTCMonth() - 7); return d.toISOString().slice(0, 10); };

async function indiaMoneyFlow({ now = new Date(), store = nse.createStore(), topUp = true, fetchRupee = rupeeCloses, get } = {}) {
  const from = START(now);
  // Fetch the newest sessions the cache lacks (a handful of requests at most),
  // so the read is current even when no chart has asked for index volume.
  const archive = topUp ? await nse.topUpRecent({ store, now, ...(get ? { get } : {}) }) : null;
  const { series, holes } = nse.readCloses([SERIES.stocks, SERIES.gilts, SERIES.smallcaps], { from, store });
  const rupee = await fetchRupee(from);
  const history = indiaRegimeHistory({ stocks: series[SERIES.stocks], gilts: series[SERIES.gilts], smallcaps: series[SERIES.smallcaps], rupee });
  if (!history.length) throw new Error('India money flow: not enough NSE index history in the archive cache');
  const settled = history[history.length - 1];
  const verdict = { label: settled.label, ...VERDICT_TEXT[settled.label] };
  return {
    verdict, score: settled.score, gauges: gaugesFor(settled),
    history, since: sinceFor(history, settled.label),
    // What the recorder writes, and what the panel shows: one settled session.
    settled, sessionDate: settled.date, sessionsBehind: sessionsBehind(settled.date, now),
    // Weekdays inside the strip with no archive file at all — a window that
    // spans one counts bars across a hole, and the panel says so.
    calendarGaps: holes.filter(d => d >= history[0].date),
    archive: archive && { fetched: archive.fetched, blockedUntil: archive.blockedUntil, failed: archive.failed },
    rules: RULES, series: SERIES, ruleVersion: RULE_VERSION, validation: validationEntry(),
    timingStudy: timingStudyForPanel(),
    asOf: now.toISOString(),
    source: 'NSE daily index archive (NIFTY 50, NIFTY SMALLCAP 250, NIFTY 10 yr Benchmark G-Sec clean price) + Yahoo INR=X',
  };
}

module.exports = {
  indiaMoneyFlow, scoreIndiaRegime, indiaRegimeHistory, rupeeAsOf, readingsAt, gaugesFor, rupeeCloses, nextNseOpen,
  newestPostableSession, sessionsBehind, STALE_AFTER_WEEKDAYS,
  RULES, SERIES, RULE_VERSION, HISTORY_SESSIONS, READ_MAX_AGE_MS, MIN_EPISODES,
};
