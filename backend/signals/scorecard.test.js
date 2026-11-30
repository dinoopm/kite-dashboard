const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test-key';
const { headline, present, MIN_N } = require('./scorecard');
const { runSignalScorecard } = require('./scorecard');

const rows = (over) => present({ '5d': { n: 0, unresolved: 0 }, '10d': { n: 0, unresolved: 0 }, ...over });

describe('present', () => {
  test('converts rates to percentages and rounds returns', () => {
    const [r] = present({ '10d': { n: 30, unresolved: 4, hitRate: 0.4567, medianPct: 1.23456, medianExcessPct: -0.98765, hitRateExcess: 0.4 } });
    assert.equal(r.hitRatePct, 45.7);
    assert.equal(r.medianPct, 1.23);
    assert.equal(r.medianExcessPct, -0.99);
    assert.equal(r.hitRateExcessPct, 40);
  });

  test('flags a thin sample', () => {
    const [r] = present({ '10d': { n: MIN_N - 1, unresolved: 0, medianExcessPct: 5 } });
    assert.equal(r.underSampled, true);
    assert.match(r.verdict, /too few/);
  });
});

test('scores versions and evidence sources separately without broker or database access', async () => {
  const emissions = [
    { signal: 'breakout_20d', source: 'recorded', ruleVersion: 'v1', symbol: 'A', date: '2026-10-05', inputsRecorded: true },
    { signal: 'breakout_20d', source: 'recorded', ruleVersion: 'v2', symbol: 'A', date: '2026-10-05', inputsRecorded: true },
    { signal: 'breakout_20d', source: 'reconstructed', ruleVersion: 'v2', symbol: 'A', date: '2026-10-05' },
  ];
  const bars = Array.from({ length: 23 }, (_, i) => ({ date: i === 0 ? '2026-10-05' : `later-${i}`, close: 100 + i, low: 95 + i }));
  const result = await runSignalScorecard({
    fetchRows: async () => emissions,
    indexThrust: () => ({ signal: 'index_volume_thrust', firings: 0, headline: { state: 'no-data' } }),
    context: async () => ({ seriesBySymbol: { A: bars }, calendar: bars.map(bar => bar.date), calendarGaps: [], benchmark: bars, benchmarkSymbol: 'FIXTURE' }),
  });
  const groups = result.signals.filter(signal => signal.signal === 'breakout_20d');
  assert.equal(groups.length, 3);
  assert.ok(groups.every(group => group.firings === 1));
  assert.equal(groups[0].inputSnapshots, 1);
  assert.ok(groups[0].horizons[0].medianNetPct < groups[0].horizons[0].medianPct);
  assert.ok(groups[0].horizons[0].medianMaxAdversePct < 0);
  assert.ok(result.currentRuleVersions.breakout_20d.startsWith('price-rules-'));
});

describe('headline', () => {
  test('refuses to speak for a signal that cannot be scored', () => {
    const h = headline([], { blockedReason: 'needs a 200-day SMA' });
    assert.equal(h.state, 'unscoreable');
    assert.match(h.detail, /200-day SMA/);
  });

  test('says so when nothing has resolved', () => {
    assert.equal(headline(rows()).state, 'no-data');
  });

  // A signal is not allowed to look validated on a handful of firings.
  test('will not call a direction below the sample floor', () => {
    const h = headline(rows({ '10d': { n: 5, unresolved: 0, medianExcessPct: 9.9 } }));
    assert.equal(h.state, 'thin');
    assert.match(h.text, /too few/);
  });

  test('reports a positive edge once the sample is adequate', () => {
    const h = headline(rows({ '10d': { n: 60, unresolved: 3, medianExcessPct: 1.4 } }));
    assert.equal(h.state, 'positive');
    assert.match(h.text, /\+1\.4% vs NIFTY over 10d \(n=60\)/);
  });

  test('reports a negative edge just as plainly', () => {
    const h = headline(rows({ '10d': { n: 60, unresolved: 3, medianExcessPct: -1.4 } }));
    assert.equal(h.state, 'negative');
    assert.match(h.detail, /lagged the index by 1\.4%/);
  });

  test('marks a reconstructed sample as such', () => {
    const h = headline(rows({ '10d': { n: 60, unresolved: 0, medianExcessPct: 0.5 } }), { source: 'reconstructed' });
    assert.match(h.detail, /reconstructed from stored prices/);
  });

  // A warning is vindicated by the OPPOSITE arithmetic to a buy, and the badge
  // colours follow `state`, so getting this backwards would paint a correct
  // warning in the colour this app uses for "beat the index".
  test('a bearish signal that lagged the index is the claim HOLDING', () => {
    const h = headline(rows({ '10d': { n: 60, unresolved: 0, medianExcessPct: -1.4 } }), { direction: 'bearish' });
    assert.equal(h.state, 'held');
    assert.match(h.text, /warning held/);
    assert.ok(!/positive|negative/.test(h.state), 'must not borrow the bullish states');
  });

  test('a bearish signal that BEAT the index is the claim refuted', () => {
    const h = headline(rows({ '10d': { n: 60, unresolved: 0, medianExcessPct: 1.4 } }), { direction: 'bearish' });
    assert.equal(h.state, 'refuted');
    assert.match(h.text, /warning did not hold/);
    assert.match(h.detail, /evidence against acting on the warning/);
  });

  test('direction does not let a thin sample speak either way', () => {
    const h = headline(rows({ '10d': { n: 4, unresolved: 0, medianExcessPct: -9 } }), { direction: 'bearish' });
    assert.equal(h.state, 'thin');
  });

  test('degrades to raw return when there is no benchmark', () => {
    const h = headline(rows({ '10d': { n: 60, unresolved: 0, medianPct: 2, medianExcessPct: null } }));
    assert.equal(h.state, 'no-benchmark');
    assert.match(h.detail, /mostly reflects the market/);
  });

  test('names the benchmark it was given', () => {
    const h = headline(rows({ '10d': { n: 60, unresolved: 0, medianExcessPct: 1.4 } }), { benchmarkLabel: 'SPY' });
    assert.match(h.text, /vs SPY over 10d/);
  });
});


test('US market severity emissions stay unvalidated and are never scored on an Indian calendar', async () => {
  const { runSignalScorecard } = require('./scorecard');
  let contextCalls = 0;
  const result = await runSignalScorecard({ indexThrust: () => ({ signal: 'index_volume_thrust', firings: 0, headline: { state: 'no-data' } }), fetchRows: async () => [{ signal: 'us_risk_severity', date: '2026-10-27', symbol: 'SPY', source: 'recorded', ruleVersion: 'v1' }], context: async () => { contextCalls++; throw Error('Must not use NIFTY'); } });
  assert.equal(contextCalls, 0);
  const entry = result.signals.find(s => s.signal === 'us_risk_severity');
  assert.equal(entry.headline.state, 'unscoreable');
});

// The emissions read was reworked on 2026-11-16 after it began timing out (see
// fetchAllKeyset): meta-derived fields are read once per signal name instead
// of once per row. These hold the rule that makes that safe.
describe('attachMeta', () => {
  const { attachMeta } = require('./scorecard');
  const rows = [
    { signal: 'breakout_20d@v1', snap_date: '2026-06-01', symbol: 'AAA', source: 'reconstructed' },
    { signal: 'breakout_20d@v1', snap_date: '2026-06-02', symbol: 'BBB', source: 'reconstructed' },
    { signal: 'bb_squeeze', snap_date: '2026-06-01', symbol: 'AAA', source: 'reconstructed' },
  ];
  const meta = { canonicalSignal: 'breakout_20d', ruleVersion: 'v1', costModel: { version: 'illustrative-v1' }, inputSnapshot: 'true' };

  test('fields shared by a signal name are read once and applied to all its rows', async () => {
    let exactCalls = 0;
    const out = await attachMeta(rows, {
      sample: async (name) => (name === 'breakout_20d@v1' ? meta : {}),
      exact: async () => { exactCalls++; return []; },
    });
    assert.equal(exactCalls, 0);
    assert.deepEqual(out.filter(r => r.signal === 'breakout_20d@v1').map(r => r.ruleVersion), ['v1', 'v1']);
    assert.equal(out[0].costModel.version, 'illustrative-v1');
    // A legacy row has none of these, and must come back with nulls, not undefined.
    assert.deepEqual([out[2].canonicalSignal, out[2].ruleVersion, out[2].costModel, out[2].inputSnapshot], [null, null, null, null]);
  });

  // The assumption is checked, not trusted: if a name's first and last rows
  // differ, that name is read row by row.
  test('a signal name whose rows disagree is read exactly', async () => {
    const out = await attachMeta(rows, {
      sample: async (name, ascending) => (name === 'breakout_20d@v1' ? { ...meta, inputSnapshot: ascending ? 'true' : 'false' } : {}),
      exact: async (name) => (name === 'breakout_20d@v1' ? [
        { snap_date: '2026-06-01', symbol: 'AAA', ...meta, inputSnapshot: 'true' },
        { snap_date: '2026-06-02', symbol: 'BBB', ...meta, inputSnapshot: 'false' },
      ] : []),
    });
    assert.deepEqual(out.filter(r => r.signal === 'breakout_20d@v1').map(r => r.inputSnapshot), ['true', 'false']);
  });
});
