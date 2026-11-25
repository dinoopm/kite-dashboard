const { test } = require('node:test');
const assert = require('node:assert/strict');
const { timingRun, flipForwards, baseForwards, labelLookup, cashLookup, STRATEGIES } = require('./moneyFlowTimingStudy');

const day = (i) => new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10);
// An asset that rises exactly 1% every day.
const rising = (n) => Array.from({ length: n }, (_, i) => ({ date: day(i), adj: 100 * 1.01 ** i }));
const noCash = () => 0;

test('labelLookup carries the last settled word over a missing day', () => {
  const at = labelLookup([{ date: day(1), label: 'RISK-ON' }, { date: day(3), label: 'RISK-OFF' }]);
  assert.equal(at(day(0)), null);
  assert.equal(at(day(2)), 'RISK-ON');
  assert.equal(at(day(5)), 'RISK-OFF');
});

test('cashLookup turns ^IRX annual percent into a daily return', () => {
  const at = cashLookup([{ date: day(0), close: 5.04 }]);
  assert.ok(Math.abs(at(day(4)) - 0.0504 / 252) < 1e-12);
  assert.equal(at('2019-01-01'), 0);
});

// The word for day k is known after its close; trading at the next close means
// it first earns on day k + 2. A rule that leaked the same day's word would
// earn one more day.
test('a word changes the position two sessions later, never the same day', () => {
  const asset = rising(10);
  const hist = asset.map((r, i) => ({ date: r.date, label: i < 5 ? 'RISK-OFF' : 'NEUTRAL' }));
  const r = timingRun(asset, labelLookup(hist), noCash, STRATEGIES.outOnRiskOff, { cost: 0 });
  // Returns on days 2..9 (8 days); held from day 7 (word at day 5) → 3 days.
  assert.equal(r.invested, 3 / 8);
  // Same close: returns on days 1..9 (9 days); held from day 6 → 4 days.
  const sameClose = timingRun(asset, labelLookup(hist), noCash, STRATEGIES.outOnRiskOff, { cost: 0, lag: 1 });
  assert.equal(sameClose.invested, 4 / 9);
});

test('holding through a 1%-a-day rise compounds to exactly that; a switch costs its fee', () => {
  const asset = rising(253);
  const all = asset.map(r => ({ date: r.date, label: 'NEUTRAL' }));
  const hold = timingRun(asset, labelLookup(all), noCash, STRATEGIES.hold, { cost: 0 });
  assert.ok(Math.abs(hold.cagr - (1.01 ** 252 - 1)) < 1e-9, String(hold.cagr));
  assert.equal(hold.maxDD, 0);
  const flip = asset.map((r, i) => ({ date: r.date, label: i === 100 ? 'RISK-OFF' : 'NEUTRAL' }));
  const out = timingRun(asset, labelLookup(flip), noCash, STRATEGIES.outOnRiskOff, { cost: 0.0005 });
  assert.equal(out.switchesPerYear * out.years, 2, 'out for one day and back in');
  assert.ok(out.cagr < hold.cagr);
});

test('flipForwards measures from the close after each flip into the word, once per flip', () => {
  const asset = rising(40);
  const hist = asset.map((r, i) => ({ date: r.date, label: i >= 10 && i < 12 ? 'RISK-OFF' : i >= 20 ? 'RISK-OFF' : 'NEUTRAL' }));
  const rs = flipForwards(hist, asset, 'RISK-OFF', 5);
  assert.equal(rs.length, 2, 'flips on day 10 and day 20; staying RISK-OFF is not a new event');
  for (const v of rs) assert.ok(Math.abs(v - (1.01 ** 5 - 1)) < 1e-12);
  assert.equal(baseForwards(asset, 5, day(0)).length, 40 - 6);
});
