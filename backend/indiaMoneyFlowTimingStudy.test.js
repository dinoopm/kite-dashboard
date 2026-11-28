const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runIndiaMoneyFlowTimingStudy, totalReturnSeries, cashFromIndex, episodes, NAMES } = require('./indiaMoneyFlowTimingStudy');
const { SERIES } = require('./indiaMoneyFlow');
const nse = require('./nseIndexCloses');

// NSE's dividend points accumulate through the financial year and reset in April.
test('totalReturnSeries adds each day\'s dividend points, through the April reset', () => {
  const prices = ['2026-03-30', '2026-03-31', '2026-04-01', '2026-04-02'].map(date => ({ date, close: 100 }));
  const pts = [
    { date: '2026-03-30', close: 200 },
    { date: '2026-03-31', close: 201 }, // +1 point
    { date: '2026-04-01', close: 0 },   // the reset: no dividend
    { date: '2026-04-02', close: 2 },   // +2 points in the new year
  ];
  const tr = totalReturnSeries(prices, pts);
  assert.equal(tr[0].adj, 100);
  assert.ok(Math.abs(tr[1].adj - 101) < 1e-9);
  assert.ok(Math.abs(tr[2].adj - 101) < 1e-9);
  assert.ok(Math.abs(tr[3].adj - 101 * 1.02) < 1e-9);
});

test('a day with no dividend-points value adds nothing, and the price still moves', () => {
  const tr = totalReturnSeries([{ date: 'a', close: 100 }, { date: 'b', close: 110 }], []);
  assert.ok(Math.abs(tr[1].adj - 110) < 1e-9);
});

test('cashFromIndex earns the overnight index from one session to the next', () => {
  const at = cashFromIndex([{ date: 'a', close: 1000 }, { date: 'b', close: 1000.2 }, { date: 'c', close: 1000.4 }]);
  assert.ok(Math.abs(at('a') - 0.0002) < 1e-12);
  assert.equal(at('c'), 0, 'no next session yet');
});

test('episodes counts separate stretches, not sessions', () => {
  const h = ['NEUTRAL', 'RISK-OFF', 'RISK-OFF', 'NEUTRAL', 'RISK-OFF'].map(label => ({ label }));
  assert.equal(episodes(h, 'RISK-OFF'), 2);
  assert.equal(episodes([{ label: 'RISK-OFF' }], 'RISK-OFF'), 1);
});

// End to end over a synthetic archive: the word comes from the panel's own
// replay, holding earns the NIFTY with dividends, and calendar gaps against
// ^NSEI are reported.
test('runs the panel\'s rule over the cached archive and reports its span and gaps', async () => {
  const store = nse.createStore(fs.mkdtempSync(path.join(os.tmpdir(), 'india-study-')));
  const dates = nse.weekdaysBetween('2022-01-03', '2022-12-30');
  dates.forEach((d, i) => {
    // The NIFTY swings on a 60-session cycle, so the word changes.
    const cycle = Math.sin(i / 60 * 2 * Math.PI);
    store.write(d, { date: d, v: 2, rows: {
      [SERIES.stocks]: [0, 0, 0, 0, 0, 17000 * (1 + 0.08 * cycle) * 1.0003 ** i],
      [SERIES.gilts]: [0, 0, 0, 0, 0, 1000],
      [SERIES.smallcaps]: [0, 0, 0, 0, 0, 9000 * (1 + 0.12 * cycle) * 1.0003 ** i],
      [NAMES.dividendPoints]: [0, 0, 0, 0, 0, i * 0.5],
      [NAMES.cash]: [0, 0, 0, 0, 0, 2000 * 1.0002 ** i],
    } });
  });
  const rupee = nse.weekdaysBetween('2021-12-01', '2022-12-31').map(date => ({ date, close: 75 }));
  const out = await runIndiaMoneyFlowTimingStudy({ store, fetchRupee: async () => rupee, fetchBenchDates: async () => [...dates, '2022-02-05'] });
  assert.equal(out.period.from, dates[21]);
  assert.equal(out.period.to, dates[dates.length - 1]);
  assert.ok(out.riskOffEpisodes >= 2 && out.riskOnEpisodes >= 2, JSON.stringify(out.timeIn));
  assert.deepEqual(out.calendarGaps.archiveLacks, ['2022-02-05']);
  const w = out.strategies.NIFTY50.whole;
  assert.equal(w.hold.invested, 1);
  assert.ok(w.outOnRiskOff.invested < 1);
  assert.ok(out.events.NIFTY50['21d'].intoRiskOff.n >= 1);
  assert.ok(out.strategies.SMALLCAP250.whole.hold);
});
