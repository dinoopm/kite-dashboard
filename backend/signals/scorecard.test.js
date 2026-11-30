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
    indexThrust: () => ({ signal: 'index_volume_thrust', firings: 0, headline: { state: 'no-data' } }),
    context: async () => ({ seriesBySymbol: { A: bars }, calendar: bars.map(bar => bar.date), calendarGaps: [], benchmark: bars, benchmarkSymbol: 'FIXTURE' }),
    baseline: () => null,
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

// With eight months of bhavcopy, "vs NIFTY 50" mostly records when a signal
// fired: the typical liquid stock beat NIFTY 50 by ~3% over ten sessions in
// April and lagged it by ~5% in October. These hold that the colour is read
// off the difference from the typical stock on the same dates, while the
// number stays excess over NIFTY 50.
describe('headline against the same-dates baseline', () => {
  const B = { floorLacs: 100 };
  const withBase = (over) => rows({ '10d': { n: 8168, unresolved: 0, medianExcessPct: -4.49, windows: CLEAR_LAG, ...over } });
  // scoreSignal's shape for the baseline block; present() turns it into the
  // row fields the headline reads.
  const base = (medianPct, medianDiffPct, windows, extra = {}) =>
    ({ baseline: { n: 8168, missing: 0, medianPct, medianDiffPct, windows, ...extra } });

  test('a signal that only matched the typical stock stays grey, though it lagged NIFTY 50 in every window', () => {
    // Without the baseline the same row is a clear, red lag.
    assert.equal(headline(withBase({}), { benchmarkLabel: 'NIFTY 50' }).state, 'negative');
    const h = headline(withBase(base(-4.86, -0.57, win(8, 9))), { benchmarkLabel: 'NIFTY 50', baseline: B });
    assert.equal(h.state, 'noise');
    assert.equal(h.text, '-4.49% vs NIFTY 50 over 10d; typical stock same dates -4.86% (n=8168) — within noise');
    assert.match(h.detail, /median of every NSE EQ stock with at least ₹1 crore median daily turnover — did -4\.86% against NIFTY 50/);
    assert.match(h.detail, /median difference was -0\.57%/);
    assert.match(h.detail, /8 beat the typical stock and 9 lagged/);
    assert.match(h.detail, /most of the -4\.49% against NIFTY 50 is what any stock did on those dates/);
  });

  test('timing is only blamed when the baseline explains more than the difference does', () => {
    // picks_top10 on 2026-11-28: -3.25% vs NIFTY 50, typical stock -0.61%,
    // difference -1.66% on 2 of 10 windows. Grey, but not "just timing".
    const h = headline(withBase({ medianExcessPct: -3.25, ...base(-0.61, -1.66, win(2, 8)) }), { benchmarkLabel: 'NIFTY 50', baseline: B });
    assert.equal(h.state, 'noise');
    assert.doesNotMatch(h.detail, /what any stock did/);
  });

  test('one that beat the typical stock across enough windows takes its colour, with its NIFTY 50 number unchanged', () => {
    const h = headline(withBase(base(-4.86, 1.38, CLEAR_BEAT)), { benchmarkLabel: 'NIFTY 50', baseline: B });
    assert.equal(h.state, 'positive');
    assert.equal(h.text, '-4.49% vs NIFTY 50 over 10d; typical stock same dates -4.86% (n=8168)');
    assert.match(h.detail, /The colour is this difference, not the -4\.49% against NIFTY 50/);
  });

  test('one that lagged the typical stock across enough windows is red, even above NIFTY 50', () => {
    const h = headline(withBase({ medianExcessPct: 2.1, windows: CLEAR_BEAT, ...base(3.5, -1.2, CLEAR_LAG) }), { benchmarkLabel: 'NIFTY 50', baseline: B });
    assert.equal(h.state, 'negative');
    assert.match(h.text, /^\+2\.1% vs NIFTY 50/);
  });

  test('a warning is held to the typical stock too', () => {
    const held = headline(withBase(base(-3, -1.1, CLEAR_LAG)), { direction: 'bearish', benchmarkLabel: 'NIFTY 50', baseline: B });
    assert.equal(held.state, 'held');
    assert.match(held.text, /— warning held$/);
    // Lagged NIFTY 50 clearly, matched the typical stock: no verdict.
    const none = headline(withBase(base(-4.4, -0.1, win(9, 8))), { direction: 'bearish', benchmarkLabel: 'NIFTY 50', baseline: B });
    assert.equal(none.state, 'noise');
    assert.match(none.detail, /neither held nor was refuted/);
  });

  test('too few firings with a baseline is too few to judge', () => {
    const h = headline(withBase(base(-4.86, 2, CLEAR_BEAT, { n: 12, missing: 8156 })), { benchmarkLabel: 'NIFTY 50', baseline: B });
    assert.equal(h.state, 'thin');
    assert.match(h.text, /same-dates baseline for only 12$/);
    assert.match(h.detail, /8156 resolved firings fall on dates the baseline has not reached yet/);
  });

  test('present carries the baseline through, its window test unrounded, and nulls without one', () => {
    const [r] = present({ '10d': { n: 30, unresolved: 0, medianExcessPct: -1, baseline: { n: 30, missing: 2, medianPct: -1.23456, medianDiffPct: 0.23456, windows: win(13, 4) } } });
    assert.equal(r.baselineMedianExcessPct, -1.23);
    assert.equal(r.vsBaselinePct, 0.23);
    assert.equal(r.baselineN, 30);
    assert.equal(r.baselineMissing, 2);
    assert.equal(r.baselineWindows.pValue, signTestPValue(13, 17));
    const [none] = present({ '10d': { n: 30, unresolved: 0, medianExcessPct: -1 } });
    assert.equal(none.baselineN, null);
    assert.equal(none.baselineMedianExcessPct, null);
  });
});

// The whole path — universe series built by the daily job's own arithmetic,
// then the scorecard — on a synthetic market where NIFTY 50 rises 0.2% a
// session and the typical stock 0.05%, so every stock lags NIFTY 50.
describe('same-dates baseline, end to end', () => {
  const { buildUniverseSeries, LABEL, DIFF_LABEL } = require('./universeBaseline');
  const N = 320;
  const dates = Array.from({ length: N }, (_, i) => new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10));
  const bench = dates.map((date, i) => ({ date, close: 1000 * 1.002 ** i }));
  const typical = (i) => 100 * 1.0005 ** i;
  const rowsByDate = Object.fromEntries(dates.map((d, i) => [d, [['U1', 100 * 1.0004 ** i, 500], ['U2', typical(i), 500], ['U3', 100 * 1.0006 ** i, 500]]]));
  const series = buildUniverseSeries({ rowsByDate, calendar: dates, benchmark: bench });
  const bars = (fn) => dates.map((date, i) => ({ date, close: fn(i), high: fn(i), low: fn(i) }));
  const seriesBySymbol = {
    // The typical stock, nudged ±0.2% in alternate fortnights: half its
    // windows a little ahead of it, half a little behind.
    MATCH: bars(i => typical(i) * (Math.floor(i / 10) % 2 ? 1.002 : 0.998)),
    // Twice the typical stock's drift: ahead of it every window, still well
    // behind NIFTY 50.
    BEAT: bars(i => 100 * 1.001 ** i),
  };
  const firings = (signal, symbol) => Array.from({ length: 31 }, (_, k) => ({ signal, symbol, date: dates[k * 10], source: 'reconstructed', ruleVersion: 'v-test' }));
  const emissions = [...firings('breakout_20d', 'MATCH'), ...firings('ma_cross_up', 'BEAT')];
  const run = (baseline) => runSignalScorecard({
    fetchRows: async () => emissions,
    indexThrust: () => ({ signal: 'index_volume_thrust', firings: 0, headline: { state: 'no-data' } }),
    context: async () => ({ seriesBySymbol, calendar: dates, calendarGaps: [], benchmark: bench, benchmarkSymbol: '^NSEI' }),
    baseline,
  });
  const baseline = () => ({ series, floorLacs: 100, bhavLast: dates.at(-1), label: LABEL, diffLabel: DIFF_LABEL });
  const entry = (r, s) => r.signals.find(x => x.signal === s);

  test('a signal that only matched the typical stock stays grey, though it lagged NIFTY 50', async () => {
    const before = entry(await run(() => null), 'breakout_20d');
    assert.equal(before.headline.state, 'negative');
    const after = entry(await run(baseline), 'breakout_20d');
    assert.equal(after.headline.state, 'noise');
    assert.match(after.headline.text, /^-1\.\d+% vs NIFTY 50 over 10d; typical stock same dates -1\.\d+% \(n=31\) — within noise$/);
    const mid = after.horizons.find(h => h.horizon === '10d');
    assert.equal(mid.baselineN, 31);
    assert.deepEqual([mid.baselineWindows.beat, mid.baselineWindows.lagged], [16, 15]);
  });

  test('one that beat the typical stock across enough windows takes its colour', async () => {
    const after = entry(await run(baseline), 'ma_cross_up');
    assert.equal(after.headline.state, 'positive');
    assert.match(after.headline.text, /^-\d\.\d+% vs NIFTY 50 over 10d; typical stock same dates -\d\.\d+% \(n=31\)$/);
    const mid = after.horizons.find(h => h.horizon === '10d');
    assert.ok(mid.medianExcessPct < 0 && mid.vsBaselinePct > 0.4);
    assert.equal(mid.baselineWindows.beat, 31);
  });

  test('the payload says what the baseline is, or that it is missing', async () => {
    const r = await run(baseline);
    assert.equal(r.params.baseline.label, LABEL);
    assert.ok(r.caveats.some(c => /compared with the typical liquid stock on its own date/.test(c)));
    const none = await run(() => null);
    assert.equal(none.params.baseline, null);
    assert.ok(none.caveats.some(c => /same-dates baseline .* is not available/.test(c)));
  });
});


test('US market severity emissions stay unvalidated and are never scored on an Indian calendar', async () => {
  const { runSignalScorecard } = require('./scorecard');
  let contextCalls = 0;
  const result = await runSignalScorecard({ indexThrust: () => ({ signal: 'index_volume_thrust', firings: 0, headline: { state: 'no-data' } }), fetchRows: async () => [{ signal: 'us_risk_severity', date: '2026-10-27', symbol: 'SPY', source: 'recorded', ruleVersion: 'v1' }], context: async () => { contextCalls++; throw Error('Must not use NIFTY'); }, baseline: () => null });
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
