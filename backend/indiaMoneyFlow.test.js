const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
// No network: the recorder writes to an in-memory stand-in for signal_emissions.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test-key';
const flow = require('./indiaMoneyFlow');
const nse = require('./nseIndexCloses');
const { RULES, SERIES } = flow;

// Weekdays from 2026-06-01 on — an NSE-like calendar.
const sessions = (n, from = '2026-06-01') => nse.weekdaysBetween(from, '2027-12-31').slice(0, n);
// A series that moves `pctPerSession` every session.
const drift = (dates, start, pctPerSession) => dates.map((date, i) => ({ date, close: start * (1 + pctPerSession / 100) ** i }));

describe('scoreIndiaRegime', () => {
  test('each gauge is −1/0/+1 against its band; two agreeing make a verdict', () => {
    const s = flow.scoreIndiaRegime({ stocksGilts1mo: 2.1, smallcap1mo: 2.5, rupee1mo: 0 });
    assert.deepEqual(s.scores, { stocksGilts: 1, smallcaps: 1, rupee: 0 });
    assert.equal(s.label, 'RISK-ON');
    assert.equal(flow.scoreIndiaRegime({ stocksGilts1mo: -2.1, smallcap1mo: 1.9, rupee1mo: -0.6 }).label, 'RISK-OFF');
    assert.equal(flow.scoreIndiaRegime({ stocksGilts1mo: 5, smallcap1mo: -5, rupee1mo: 0.4 }).label, 'NEUTRAL');
    // On the band is inside it ("tied"), as in the US rule.
    assert.equal(flow.scoreIndiaRegime({ stocksGilts1mo: 2, smallcap1mo: 2, rupee1mo: 0.5 }).score, 0);
  });
});

describe('rupeeAsOf', () => {
  const at = flow.rupeeAsOf([
    { date: '2026-11-26', close: 92.2 }, { date: '2026-11-27', close: 92.4 },
    { date: '2026-11-28', close: 93.0 }, // Yahoo's weekend live quote, not a close
    { date: '2026-11-25', close: null },
  ]);
  // The same-day London bar closes after NSE does; the NSE close may only see the one before.
  test('takes the last London close strictly before the NSE session', () => {
    assert.equal(at('2026-11-27').close, 92.2);
    assert.equal(at('2026-11-26'), null);
  });
  test('ignores weekend bars and missing closes', () => {
    assert.equal(at('2026-11-30').close, 92.4, 'Monday sees Friday, not the Saturday quote');
  });
});

describe('indiaRegimeHistory', () => {
  const dates = sessions(90);
  const rupeeDates = nse.weekdaysBetween('2026-05-25', '2026-12-31');
  const inputs = (over = {}) => ({
    stocks: drift(dates, 25000, 0.2), gilts: drift(dates, 1000, 0), smallcaps: drift(dates, 17000, 0.3),
    rupee: drift(rupeeDates, 90, 0), ...over,
  });

  test('replays the rule session by session on the archive calendar', () => {
    const h = flow.indiaRegimeHistory(inputs(), { sessions: Infinity });
    assert.equal(h.length, 90 - RULES.windowSessions);
    assert.equal(h[0].date, dates[RULES.windowSessions]);
    // NIFTY +0.2%/session over 21 → ~+4.3% vs flat gilts; smallcaps ~+2.1pp ahead; rupee flat.
    assert.ok(Math.abs(h[0].stocksGilts1mo - (1.002 ** 21 - 1) * 100) < 0.01);
    assert.deepEqual(h[0].scores, { stocksGilts: 1, smallcaps: 1, rupee: 0 });
    assert.equal(h[0].label, 'RISK-ON');
    assert.equal(flow.indiaRegimeHistory(inputs()).length, flow.HISTORY_SESSIONS);
  });

  test('a falling rupee scores against risk', () => {
    // USD/INR up 0.05% a session → the rupee ~1% weaker over the window.
    const h = flow.indiaRegimeHistory(inputs({ rupee: drift(rupeeDates, 90, 0.05) }), { sessions: 1 });
    assert.ok(h[0].rupee1mo < -RULES.rupeeBandPct, String(h[0].rupee1mo));
    assert.equal(h[0].scores.rupee, -1);
  });

  test('a session whose gilt close is missing is not on the calendar', () => {
    const gilts = drift(dates, 1000, 0).filter(r => r.date !== dates[40]);
    const h = flow.indiaRegimeHistory(inputs({ gilts }), { sessions: Infinity });
    assert.ok(!h.some(x => x.date === dates[40]));
  });

  test('no rupee before the window means no reading, not a zero', () => {
    const h = flow.indiaRegimeHistory(inputs({ rupee: drift(nse.weekdaysBetween('2026-08-01', '2026-12-31'), 90, 0) }), { sessions: Infinity });
    assert.ok(h.length > 0 && h[0].date > '2026-08-01');
  });
});

describe('gaugesFor', () => {
  const settled = (scores, x) => ({ scores, stocksGilts1mo: x[0], smallcap1mo: x[1], rupee1mo: x[2], usdInr: 92.24 });
  test('each gauge says which way it leans and what it stands in for', () => {
    const g = flow.gaugesFor(settled({ stocksGilts: 1, smallcaps: -1, rupee: 0 }, [11.33, -7.27, 0.31]));
    assert.deepEqual(g.map(x => x.id), ['stocks-vs-gilts', 'smallcaps', 'rupee']);
    assert.equal(g[0].value, '+11.3pp');
    assert.match(g[0].detail, /stocks beating gilts by 11.3pp/);
    assert.match(g[1].detail, /large caps ahead by 7.3pp/);
    assert.match(g[2].detail, /roughly flat \(₹92.24 a dollar\)/);
    for (const x of g) assert.ok(x.standsFor.length > 20, x.id);
    assert.match(g[1].standsFor, /junk/);
    assert.match(g[2].standsFor, /Foreign money/);
  });
  test('a reading just past its band never displays as sitting on it', () => {
    const g = flow.gaugesFor(settled({ stocksGilts: 0, smallcaps: 0, rupee: -1 }, [1.2, 0.3, -0.52]));
    assert.equal(g[2].value, '-0.52%');
  });
});

describe('calendar helpers', () => {
  test('nextNseOpen is 09:15 IST on the next weekday', () => {
    assert.equal(flow.nextNseOpen('2026-11-26'), '2026-11-27T03:45:00.000Z');
    assert.equal(flow.nextNseOpen('2026-11-27'), '2026-11-30T03:45:00.000Z', 'Friday → Monday');
  });
  test('newestPostableSession waits for 18:00 IST on a weekday', () => {
    assert.equal(flow.newestPostableSession(new Date('2026-11-27T12:00:00Z')), '2026-11-26'); // 17:30 IST Fri
    assert.equal(flow.newestPostableSession(new Date('2026-11-27T13:00:00Z')), '2026-11-27'); // 18:30 IST Fri
    assert.equal(flow.newestPostableSession(new Date('2026-11-29T06:00:00Z')), '2026-11-27'); // Sunday
    assert.equal(flow.newestPostableSession(new Date('2026-11-30T02:00:00Z')), '2026-11-27'); // Mon 07:30 IST
  });
  test('sessionsBehind counts weekdays to the newest postable session', () => {
    const sun = new Date('2026-11-29T06:00:00Z');
    assert.equal(flow.sessionsBehind('2026-11-27', sun), 0);
    assert.equal(flow.sessionsBehind('2026-11-25', sun), 2);
    assert.equal(flow.sessionsBehind(null, sun), null);
  });
});

describe('indiaMoneyFlow', () => {
  test('reads the cached archive and the rupee into one settled read', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'india-flow-'));
    const store = nse.createStore(dir);
    const dates = sessions(120, '2026-06-01');
    dates.forEach((d, i) => store.write(d, { date: d, v: 2, rows: {
      [SERIES.stocks]: [0, 0, 0, 0, 0, 25000 * 0.997 ** i],
      [SERIES.gilts]: [0, 0, 0, 0, 0, 1000 * 1.0005 ** i],
      [SERIES.smallcaps]: [0, 0, 0, 0, 0, 17000 * 0.995 ** i],
    } }));
    const now = new Date(`${dates[dates.length - 1]}T14:00:00Z`);
    const fetchRupee = async () => drift(nse.weekdaysBetween('2026-04-01', '2026-12-31'), 90, 0.04);
    const r = await flow.indiaMoneyFlow({ now, store, topUp: false, fetchRupee });
    assert.equal(r.verdict.label, 'RISK-OFF');
    assert.equal(r.verdict.tone, 'alert');
    assert.equal(r.settled.date, dates[dates.length - 1]);
    assert.equal(r.sessionDate, r.settled.date);
    assert.equal(r.sessionsBehind, 0);
    assert.equal(r.history.length, flow.HISTORY_SESSIONS);
    assert.equal(r.since.label, 'RISK-OFF');
    assert.equal(r.gauges.length, 3);
    assert.deepEqual(r.calendarGaps, []);
    assert.equal(r.ruleVersion, flow.RULE_VERSION);
    assert.equal(r.validation.headline.state, 'unscoreable');
    assert.equal(r.validation.headline.text, 'Unvalidated');
    assert.match(r.validation.headline.detail, /not a buy\/sell signal/);
    assert.equal(r.timingStudy.cagr.NIFTY50.hold, 9.9);
  });

  test('an empty cache is an error, not an empty panel', async () => {
    const store = nse.createStore(fs.mkdtempSync(path.join(os.tmpdir(), 'india-flow-')));
    await assert.rejects(flow.indiaMoneyFlow({ store, topUp: false, fetchRupee: async () => [] }), /not enough NSE index history/);
  });
});

// CLAUDE.md: register, record, badge — or block with the reason — and never
// let a descriptive entry move the price detectors' fingerprint.
describe('registry entry', () => {
  const meta = require('./signals/registry').signalMeta('india_risk_regime');
  test('is blocked as a description, with the replay that shows why', () => {
    assert.ok(meta, 'registered');
    assert.match(meta.blockedReason, /^A descriptive label .* not a buy\/sell signal/);
    assert.equal(meta.market, undefined, 'an Indian entry (market IN by default)');
    const s = meta.timingStudy;
    assert.ok(s.ranOn && s.period.from && s.period.to && s.years, 'dated, with its span');
    assert.ok(fs.existsSync(path.join(__dirname, '..', s.script)), s.script);
    assert.ok(s.cagr.NIFTY50.hold > s.cagr.NIFTY50.outOnRiskOff, 'what the panel says');
  });
  test('the quoted replay was run under the current rule — rerun the study if this fails', () => {
    assert.equal(meta.timingStudy.ruleVersion, flow.RULE_VERSION);
  });
  test('sits below BLOCKED_SIGNALS, outside the price-rule fingerprint', () => {
    const { detectorSourceOf } = require('./signals/ruleVersions');
    const src = fs.readFileSync(require.resolve('./signals/registry'), 'utf8');
    assert.ok(src.includes("name: 'india_risk_regime'"));
    assert.ok(!detectorSourceOf(src).includes('india_risk_regime'));
  });
});

describe('status and scheduling', () => {
  test('the recording job is on the status page, and a failed run raises it', () => {
    const { JOBS, evaluate } = require('./systemStatus');
    assert.equal(JOBS.indiaMoneyFlow.label, 'India Money Flow recording');
    const now = Date.parse('2026-11-29T12:00:00Z');
    const r = evaluate({
      tick: { ranAt: new Date(now - 6e5).toISOString(), finishedAt: new Date(now - 6e5).toISOString() },
      scheduled: { startedAt: new Date(now - 864e5).toISOString(), tickMs: 30 * 60 * 1000 },
      outcomes: { 'job-indiaMoneyFlow': { lastOk: false, lastOkAt: new Date(now - 864e5).toISOString(), lastErrorAt: new Date(now - 6e5).toISOString(), lastError: 'NSE index archive is 6 sessions behind', consecutiveFailures: 2 } },
    }, now);
    const c = r.checks.find(x => x.id === 'job-indiaMoneyFlow');
    assert.equal(c.state, 'fail');
    assert.match(c.summary, /6 sessions behind/);
  });

  test('reads only outside the NSE session, at most hourly, and stops once the newest session is in', () => {
    const { indiaFlowRecordDue } = require('./dailyJobs');
    const at = (iso) => new Date(iso);
    assert.equal(indiaFlowRecordDue(at('2026-11-27T05:00:00Z')).due, false, '10:30 IST, trading');
    assert.equal(indiaFlowRecordDue(at('2026-11-27T12:00:00Z')).due, false, '17:30 IST, file not out');
    assert.equal(indiaFlowRecordDue(at('2026-11-27T13:00:00Z')).due, true, '18:30 IST');
    assert.equal(indiaFlowRecordDue(at('2026-11-28T05:00:00Z')).due, true, 'Saturday morning');
    const last = { at: at('2026-11-27T13:00:00Z').getTime(), sessionDate: '2026-11-26' };
    assert.equal(indiaFlowRecordDue(at('2026-11-27T13:30:00Z'), last).due, false, 'read within the hour');
    assert.equal(indiaFlowRecordDue(at('2026-11-27T14:05:00Z'), last).due, true, 'an hour on, Friday still missing');
    assert.match(indiaFlowRecordDue(at('2026-11-28T05:00:00Z'), { at: 0, sessionDate: '2026-11-27' }).reason, /already read/);
  });
});
