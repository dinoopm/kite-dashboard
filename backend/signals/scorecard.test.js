const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test-key';
const { headline, present, MIN_N } = require('./scorecard');
const { runSignalScorecard } = require('./scorecard');

const { signTestPValue } = require('../signalScoring');

const rows = (over) => present({ '5d': { n: 0, unresolved: 0 }, '10d': { n: 0, unresolved: 0 }, ...over });
// The independent-window sign test scoreSignal attaches; built by hand here so
// each case states exactly how the windows split.
const win = (beat, lagged, flat = 0) => ({ n: beat + lagged + flat, beat, lagged, flat, pValue: signTestPValue(beat, beat + lagged) });
const CLEAR_BEAT = win(15, 2);
const CLEAR_LAG = win(2, 15);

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
    const h = headline(rows({ '10d': { n: 60, unresolved: 3, medianExcessPct: 1.4, windows: CLEAR_BEAT } }));
    assert.equal(h.state, 'positive');
    assert.match(h.text, /\+1\.4% vs NIFTY over 10d \(n=60\)/);
  });

  test('reports a negative edge just as plainly', () => {
    const h = headline(rows({ '10d': { n: 60, unresolved: 3, medianExcessPct: -1.4, windows: CLEAR_LAG } }));
    assert.equal(h.state, 'negative');
    assert.match(h.detail, /lagged the index by 1\.4%/);
  });

  test('marks a reconstructed sample as such', () => {
    const h = headline(rows({ '10d': { n: 60, unresolved: 0, medianExcessPct: 0.5, windows: CLEAR_BEAT } }), { source: 'reconstructed' });
    assert.match(h.detail, /reconstructed from stored prices/);
  });

  // A warning is vindicated by the OPPOSITE arithmetic to a buy, and the badge
  // colours follow `state`, so getting this backwards would paint a correct
  // warning in the colour this app uses for "beat the index".
  test('a bearish signal that lagged the index is the claim HOLDING', () => {
    const h = headline(rows({ '10d': { n: 60, unresolved: 0, medianExcessPct: -1.4, windows: CLEAR_LAG } }), { direction: 'bearish' });
    assert.equal(h.state, 'held');
    assert.match(h.text, /warning held/);
    assert.ok(!/positive|negative/.test(h.state), 'must not borrow the bullish states');
  });

  test('a bearish signal that BEAT the index is the claim refuted', () => {
    const h = headline(rows({ '10d': { n: 60, unresolved: 0, medianExcessPct: 1.4, windows: CLEAR_BEAT } }), { direction: 'bearish' });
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

  // ─── within noise ─────────────────────────────────────────────────────────
  // Past the sample floor, a sign is not a result. These hold both sides of
  // the line, for buys and for warnings, and that the number stays visible.

  test('a small edge the windows cannot tell from chance is noise, number still shown', () => {
    const h = headline(rows({ '10d': { n: 330, unresolved: 0, medianExcessPct: 0.08, windows: win(9, 8) } }));
    assert.equal(h.state, 'noise');
    assert.match(h.text, /^\+0\.08% vs NIFTY over 10d \(n=330\) — within noise$/);
    assert.match(h.detail, /330 firings are grouped into independent 10-session windows: 17 of them\. 9 beat NIFTY and 8 lagged/);
    assert.match(h.detail, /cannot be told apart from no edge/);
  });

  test('a big median on a handful of windows is still noise — n is windows, not firings', () => {
    const h = headline(rows({ '10d': { n: 5000, unresolved: 0, medianExcessPct: -5.3, windows: win(0, 3) } }));
    assert.equal(h.state, 'noise');
    assert.match(h.detail, /With 3 independent windows, even every one agreeing/);
  });

  test('the same edge across enough independent windows takes its colour', () => {
    const h = headline(rows({ '10d': { n: 330, unresolved: 0, medianExcessPct: 0.08, windows: win(13, 4) } }));
    assert.equal(h.state, 'positive');
    assert.match(h.detail, /13 beat NIFTY and 4 lagged; a fair coin, tossed once per window, splits at least that unevenly 4\.9% of the time/);
  });

  test('just short of the line stays grey', () => {
    assert.equal(headline(rows({ '10d': { n: 330, unresolved: 0, medianExcessPct: 0.4, windows: win(12, 5) } })).state, 'noise');
  });

  test('a median the windows disagree with is noise, not a result', () => {
    // One fat window beat; most lagged. The pooled median is that one window.
    assert.equal(headline(rows({ '10d': { n: 330, unresolved: 0, medianExcessPct: 0.6, windows: CLEAR_LAG } })).state, 'noise');
  });

  test('a warning inside the noise neither held nor was refuted', () => {
    for (const edge of [-0.3, 0.3]) {
      const h = headline(rows({ '10d': { n: 120, unresolved: 0, medianExcessPct: edge, windows: win(8, 9) } }), { direction: 'bearish' });
      assert.equal(h.state, 'noise', `edge ${edge}`);
      assert.match(h.detail, /neither held nor was refuted/);
    }
  });

  test('a warning past the noise line is tested on the lagging side', () => {
    const held = headline(rows({ '10d': { n: 120, unresolved: 0, medianExcessPct: -0.9, windows: CLEAR_LAG } }), { direction: 'bearish' });
    assert.equal(held.state, 'held');
    assert.match(held.detail, /2 beat NIFTY and 15 lagged/);
    // Lagging median, but most windows beat: not a held warning.
    assert.equal(headline(rows({ '10d': { n: 120, unresolved: 0, medianExcessPct: -0.9, windows: CLEAR_BEAT } }), { direction: 'bearish' }).state, 'noise');
  });

  test('rows without a window test are not given a colour they were never tested for', () => {
    const h = headline([{ horizon: '10d', n: 60, unresolved: 0, medianExcessPct: 2, underSampled: false }]);
    assert.equal(h.state, 'noise');
    assert.match(h.detail, /was not measured, so no direction is claimed/);
  });

  test('the sample floor still comes first', () => {
    assert.equal(headline(rows({ '10d': { n: MIN_N - 1, unresolved: 0, medianExcessPct: 3, windows: CLEAR_BEAT } })).state, 'thin');
  });

  test('present carries the window test through, unrounded', () => {
    const [r] = present({ '10d': { n: 30, unresolved: 0, medianExcessPct: 1, windows: win(13, 4) } });
    assert.equal(r.windows.pValue, signTestPValue(13, 17));
  });

  test('names the benchmark it was given', () => {
    const h = headline(rows({ '10d': { n: 60, unresolved: 0, medianExcessPct: 1.4 } }), { benchmarkLabel: 'SPY' });
    assert.match(h.text, /vs SPY over 10d/);
  });
});


test('US market severity emissions stay unvalidated and are never scored on an Indian calendar', async () => {
  const { runSignalScorecard } = require('./scorecard');
  let contextCalls = 0;
  const result = await runSignalScorecard({ fetchRows: async () => [{ signal: 'us_risk_severity', date: '2026-10-27', symbol: 'SPY', source: 'recorded', ruleVersion: 'v1' }], context: async () => { contextCalls++; throw Error('Must not use NIFTY'); } });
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
