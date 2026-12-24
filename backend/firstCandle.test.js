const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { walkDailyHistory, createFirstCandleStore } = require('./firstCandle');

// A fake Kite: one candle per weekday between `first` and `last` (inclusive),
// optionally with a suspended stretch, refusing windows over 2000 days.
function fakeKite({ first, last = '2026-12-01', gap = null }) {
  const calls = [];
  const fetchWindow = async (from, to) => {
    calls.push([from, to]);
    if ((to - from) / 86400000 > 2000) throw new Error('interval exceeds max limit: 2000 days');
    const out = [];
    const startDay = new Date(Math.max(from, new Date(first)));
    for (let d = new Date(startDay.toISOString().slice(0, 10)); d <= to; d = new Date(d.getTime() + 86400000)) {
      const day = d.toISOString().slice(0, 10);
      if (day > last) break;
      if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
      if (gap && day >= gap[0] && day <= gap[1]) continue;
      out.push({ date: `${day}T00:00:00+05:30`, close: 100 });
    }
    return out;
  };
  return { fetchWindow, calls };
}

const TODAY = new Date('2026-12-01T12:00:00Z');

describe('walkDailyHistory', () => {
  test('finds a 2021 listing in three calls: two with data, one empty', async () => {
    const kite = fakeKite({ first: '2021-03-15' });
    const bars = await walkDailyHistory(kite.fetchWindow, { today: TODAY });
    assert.equal(bars[0].date.slice(0, 10), '2021-03-15');
    assert.equal(bars.at(-1).date.slice(0, 10), '2026-12-01');
    assert.equal(kite.calls.length, 3);
  });

  test('never asks Kite for more than 2000 days at once', async () => {
    const kite = fakeKite({ first: '2000-01-03' });
    const bars = await walkDailyHistory(kite.fetchWindow, { today: TODAY });
    assert.equal(bars[0].date.slice(0, 10), '2000-01-03');
  });

  // The reason the walk stops on an EMPTY window, not on a late first candle.
  test('is not fooled by a suspension that straddles a window edge', async () => {
    const kite = fakeKite({ first: '2012-06-01', gap: ['2020-11-01', '2021-02-01'] });
    const bars = await walkDailyHistory(kite.fetchWindow, { today: TODAY });
    assert.equal(bars[0].date.slice(0, 10), '2012-06-01');
  });

  test('returns oldest first with no duplicate days across windows', async () => {
    const kite = fakeKite({ first: '2015-01-01' });
    const bars = await walkDailyHistory(kite.fetchWindow, { today: TODAY });
    const days = bars.map(b => b.date.slice(0, 10));
    assert.deepEqual(days, [...new Set(days)].sort());
  });

  test('a failed request aborts instead of being read as "nothing older"', async () => {
    let n = 0;
    const flaky = async () => (++n === 2 ? null : [{ date: '2026-01-01T00:00:00+05:30' }]);
    await assert.rejects(walkDailyHistory(flaky, { today: TODAY }), /failed/);
  });

  test('an instrument with no recent candles yields an empty history', async () => {
    const bars = await walkDailyHistory(async () => [], { today: TODAY });
    assert.deepEqual(bars, []);
  });
});

describe('createFirstCandleStore', () => {
  test('round-trips a date per token and ignores junk', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'first-candle-'));
    const store = createFirstCandleStore(dir);
    assert.equal(store.read(693505), null);
    store.write(693505, '2021-03-15');
    assert.equal(store.read(693505), '2021-03-15');
    fs.writeFileSync(path.join(dir, '1.json'), '{"firstDate":"15-Mar-2021"}');
    assert.equal(store.read(1), null);
    assert.equal(store.read('../../etc/passwd'), null, 'token is sanitised into a plain file name');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
