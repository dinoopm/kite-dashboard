const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const topGL = require('./top_gainers_losers');
const volGain = require('./volume_gainers');

// Shapes copied from the live-analysis payloads, cut down to one row each.
const gainers = (ts) => ({ NIFTY: { timestamp: ts, data: [{ symbol: 'AXISBANK', series: 'EQ', open_price: 1392, high_price: 1418, low_price: 1390, ltp: 1415.9, prev_price: 1391, net_price: 24.9, perChange: 1.79, trade_quantity: '10.41 L', turnover: '147.40 Cr' }] } });
const losers = (ts) => ({ NIFTY: { timestamp: ts, data: [{ symbol: 'TCS', series: 'EQ', open_price: 2600, high_price: 2601, low_price: 2580, ltp: 2588.7, prev_price: 2600.2, net_price: -11.5, perChange: -0.44, trade_quantity: '3.64 L', turnover: '94.30 Cr' }] } });
const volume = (ts) => ({ timestamp: ts, data: [{ symbol: 'GUJALKALI', companyName: 'Gujarat Alkalies', volume: '7.91 L', week1AvgVolume: 28917, week1volChange: 27.36, week2AvgVolume: 30000, week2volChange: 26.4, ltp: 618.1, pChange: 4.1, turnover: '49.34 Cr' }] });

// Run 46572863518 started 2026-12-01T04:02Z = 09:32 IST, the 30 Nov slot.
const LATE_RUN = new Date('2026-12-01T04:02:31Z');
const ON_TIME = new Date('2026-12-01T13:30:00Z');      // 19:00 IST
const NEXT_MORNING = new Date('2026-12-01T22:30:00Z'); // 04:00 IST on 2 Dec

describe('top_gainers_losers planWrite', () => {
  test('refuses the seventeen-minute table the 2026-12-01 run stored', () => {
    const p = topGL.planWrite(gainers('01-Dec-2026 09:32:00'), losers('01-Dec-2026 09:32:00'), LATE_RUN);
    assert.equal(p.records.length, 0);
    assert.equal(p.tradeDate, '2026-12-01');
    assert.match(p.problem, /still in progress/);
  });

  test('stores the closing table under NSE\'s date, on time or the morning after', () => {
    for (const now of [ON_TIME, NEXT_MORNING]) {
      const p = topGL.planWrite(gainers('01-Dec-2026 16:00:00'), losers('01-Dec-2026 16:00:00'), now);
      assert.equal(p.problem, undefined);
      assert.deepEqual(p.records.map(r => [r.trade_date, r.symbol, r.category]), [['2026-12-01', 'AXISBANK', 'GAINER'], ['2026-12-01', 'TCS', 'LOSER']]);
      assert.equal(p.records[0].trade_quantity, 1_041_000);
    }
  });

  test('refuses a payload with no timestamp rather than dating it from the clock', () => {
    const p = topGL.planWrite({ NIFTY: { data: gainers('x').NIFTY.data } }, null, ON_TIME);
    assert.equal(p.records.length, 0);
    assert.match(p.problem, /no readable timestamp/);
  });

  test('refuses gainers and losers that name different sessions', () => {
    const p = topGL.planWrite(gainers('01-Dec-2026 16:00:00'), losers('30-Nov-2026 16:00:00'), ON_TIME);
    assert.equal(p.records.length, 0);
    assert.match(p.problem, /dated 2026-12-01 but losers 2026-11-30/);
  });

  test('an empty page is not a problem, just nothing to write', () => {
    const p = topGL.planWrite({ NIFTY: { timestamp: '01-Dec-2026 16:00:00', data: [] } }, null, ON_TIME);
    assert.deepEqual(p.records, []);
    assert.equal(p.problem, undefined);
  });
});

describe('volume_gainers planWrite', () => {
  test('refuses the 2026-12-01 09:32 IST payload', () => {
    const p = volGain.planWrite(volume('01-Dec-2026 09:32:00'), LATE_RUN);
    assert.equal(p.records.length, 0);
    assert.match(p.problem, /09:32 IST/);
  });

  test('stores the closing table under NSE\'s date', () => {
    const p = volGain.planWrite(volume('01-Dec-2026 16:00:00'), NEXT_MORNING);
    assert.equal(p.problem, undefined);
    assert.equal(p.records[0].trade_date, '2026-12-01');
    assert.equal(p.records[0].volume, 791_000);
    assert.equal(p.records[0].turnover, 4934);
  });

  // The old fallback was new Date().toISOString(): at 07:00 IST on 2 Dec that
  // is "2026-12-02" while the page still holds 1 Dec.
  test('refuses a payload with no timestamp', () => {
    const p = volGain.planWrite({ data: volume('x').data }, new Date('2026-12-02T01:30:00Z'));
    assert.equal(p.records.length, 0);
    assert.match(p.problem, /no readable timestamp/);
  });

  test('an empty array is reported as empty, not as a problem', () => {
    assert.deepEqual(volGain.planWrite({ timestamp: '01-Dec-2026 16:00:00', data: [] }), { tradeDate: null, records: [], empty: true });
  });
});
