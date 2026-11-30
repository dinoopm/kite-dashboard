const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { forwardReturn, indexOfDate, scoreSignal, summarise, independentWindows, signTestPValue, distinguishable } = require('./signalScoring');

// Deterministic series: close = base * (1 + step)^i, one bar per day.
const series = (base, step, n = 60, startDay = 1) =>
  Array.from({ length: n }, (_, i) => ({
    date: `2026-03-${String(startDay + i).padStart(2, '0')}`,
    close: +(base * Math.pow(1 + step, i)).toFixed(4),
  }));

const FLAT = series(100, 0);
const UP = series(100, 0.01);    // +1%/day
const DOWN = series(100, -0.01); // -1%/day

describe('forwardReturn', () => {
  test('measures the move over the horizon', () => {
    const r = forwardReturn(UP, 0, 10);
    // Fixture closes are rounded to 4dp, so allow a hair of drift.
    assert.ok(Math.abs(r - (Math.pow(1.01, 10) - 1) * 100) < 1e-3, `got ${r}`);
  });

  test('is zero for a flat series', () => {
    assert.equal(forwardReturn(FLAT, 5, 10), 0);
  });

  test('returns null rather than scoring an unresolved signal', () => {
    assert.equal(forwardReturn(UP, UP.length - 3, 10), null, 'horizon runs past the data');
    assert.equal(forwardReturn(UP, -1, 5), null);
    assert.equal(forwardReturn(UP, 999, 5), null);
    assert.equal(forwardReturn(null, 0, 5), null);
  });

  test('does not divide by a zero base price', () => {
    const zeroed = [{ date: '2026-03-01', close: 0 }, { date: '2026-03-02', close: 10 }];
    assert.equal(forwardReturn(zeroed, 0, 1), null);
  });
});

describe('indexOfDate', () => {
  test('finds a bar by plain date', () => {
    assert.equal(indexOfDate(UP, '2026-03-05'), 4);
  });
  test('matches an ISO timestamp against the date portion', () => {
    const iso = [{ date: '2026-03-05T00:00:00Z', close: 1 }];
    assert.equal(indexOfDate(iso, '2026-03-05'), 0);
  });
  test('returns -1 for a missing or absent date', () => {
    assert.equal(indexOfDate(UP, '2020-01-01'), -1);
    assert.equal(indexOfDate(UP, null), -1);
    assert.equal(indexOfDate(null, '2026-03-05'), -1);
  });
});

describe('scoreSignal', () => {
  const bySymbol = { WINNER: UP, LOSER: DOWN, FLAT };

  test('reports a perfect hit rate when every pick rose', () => {
    const s = scoreSignal(
      [{ symbol: 'WINNER', date: '2026-03-02' }, { symbol: 'WINNER', date: '2026-03-05' }],
      bySymbol, { horizons: [5] },
    );
    assert.equal(s['5d'].n, 2);
    assert.equal(s['5d'].hitRate, 1);
    assert.ok(s['5d'].medianPct > 0);
  });

  test('reports a zero hit rate when every pick fell', () => {
    const s = scoreSignal(
      [{ symbol: 'LOSER', date: '2026-03-02' }, { symbol: 'LOSER', date: '2026-03-05' }],
      bySymbol, { horizons: [5] },
    );
    assert.equal(s['5d'].hitRate, 0);
    assert.ok(s['5d'].medianPct < 0);
  });

  // The distinction the module exists to make.
  test('a signal that rises but lags the benchmark shows negative excess', () => {
    const slowUp = series(100, 0.002);      // +0.2%/day
    const fastBench = series(500, 0.01);    // +1%/day
    const s = scoreSignal(
      [{ symbol: 'SLOW', date: '2026-03-02' }],
      { SLOW: slowUp },
      { horizons: [10], benchmark: fastBench },
    );
    assert.equal(s['10d'].hitRate, 1, 'it did rise');
    assert.ok(s['10d'].medianPct > 0, 'raw return positive');
    assert.ok(s['10d'].medianExcessPct < 0, 'but it lagged the benchmark');
    assert.equal(s['10d'].hitRateExcess, 0);
  });

  test('median resists a single outlier that would carry the mean', () => {
    const moon = series(1, 0.5, 60);       // absurd winner
    const bySym = { LOSER: DOWN, MOON: moon };
    const emissions = [
      ...Array.from({ length: 5 }, () => ({ symbol: 'LOSER', date: '2026-03-02' })),
      { symbol: 'MOON', date: '2026-03-02' },
    ];
    const s = scoreSignal(emissions, bySym, { horizons: [5] });
    assert.ok(s['5d'].meanPct > 0, 'mean dragged positive by the outlier');
    assert.ok(s['5d'].medianPct < 0, 'median still reflects the typical trade');
  });

  test('counts unresolved emissions instead of scoring them', () => {
    const s = scoreSignal(
      [
        { symbol: 'WINNER', date: '2026-03-02' },
        { symbol: 'WINNER', date: '2026-04-99' },  // no such bar
        { symbol: 'UNKNOWN', date: '2026-03-02' }, // no series
        { symbol: 'WINNER', date: UP[UP.length - 1].date }, // horizon runs off the end
      ],
      bySymbol, { horizons: [5] },
    );
    assert.equal(s['5d'].n, 1);
    assert.equal(s['5d'].unresolved, 3);
  });

  test('excludes an emission whose benchmark window does not resolve', () => {
    const shortBench = series(100, 0.01, 3);
    const s = scoreSignal(
      [{ symbol: 'WINNER', date: '2026-03-02' }],
      bySymbol, { horizons: [5], benchmark: shortBench },
    );
    assert.equal(s['5d'].n, 1, 'raw return still scored');
    assert.equal(s['5d'].nExcess, 0, 'excess not fabricated');
    assert.equal(s['5d'].medianExcessPct, null);
  });

  test('handles no emissions without throwing', () => {
    const s = scoreSignal([], bySymbol, { horizons: [5] });
    assert.equal(s['5d'].n, 0);
    assert.equal(s['5d'].hitRate, null);
    assert.deepEqual(Object.keys(scoreSignal(null, bySymbol, { horizons: [5] })), ['5d']);
  });

  test('scores each requested horizon separately', () => {
    const s = scoreSignal([{ symbol: 'WINNER', date: '2026-03-02' }], bySymbol, { horizons: [5, 22] });
    assert.ok(s['22d'].medianPct > s['5d'].medianPct, 'longer horizon compounds further');
  });
});

// ─── the noise test ─────────────────────────────────────────────────────────
// The n that matters is independent windows, not firings. These hold the
// grouping, the exact binomial, and the rule that both have to agree with the
// median before a badge may take a colour.

describe('independentWindows', () => {
  test('firings within one horizon of a window\'s opener share it; the next one past opens another', () => {
    const w = independentWindows([0, 3, 9, 10, 12, 25].map(pos => ({ pos, excess: 1 })), 10);
    assert.deepEqual(w.map(x => [x.start, x.values.length]), [[0, 3], [10, 2], [25, 1]]);
  });

  test('order of input does not matter — the calendar does', () => {
    const a = independentWindows([{ pos: 12, excess: 1 }, { pos: 0, excess: 2 }, { pos: 10, excess: 3 }], 10);
    assert.deepEqual(a.map(x => x.start), [0, 10]);
  });

  test('fifty symbols on one day are one window, not fifty', () => {
    const w = independentWindows(Array.from({ length: 50 }, () => ({ pos: 7, excess: 0.5 })), 10);
    assert.equal(w.length, 1);
  });

  test('a signal firing every session for 100 sessions has about 100 / horizon windows', () => {
    const w = independentWindows(Array.from({ length: 100 }, (_, pos) => ({ pos, excess: 1 })), 10);
    assert.equal(w.length, 10);
  });
});

describe('signTestPValue', () => {
  // Hand-checkable against a binomial table: P(X ≥ 13 | n=17, p=½) = 3214 / 2^17.
  test('matches the exact two-sided binomial', () => {
    assert.ok(Math.abs(signTestPValue(13, 17) - 2 * 3214 / 131072) < 1e-12);
    assert.ok(Math.abs(signTestPValue(4, 17) - 2 * 3214 / 131072) < 1e-12, 'symmetric');
    assert.ok(Math.abs(signTestPValue(5, 5) - 0.0625) < 1e-12);
    assert.ok(Math.abs(signTestPValue(6, 6) - 0.03125) < 1e-12);
  });

  test('an even split is p = 1, never above it', () => {
    assert.equal(signTestPValue(10, 20), 1);
    assert.equal(signTestPValue(0, 0), 1);
  });

  test('does not overflow on hundreds of windows', () => {
    const p = signTestPValue(300, 500);
    assert.ok(p > 0 && p < 1e-4, `got ${p}`);
  });
});

describe('distinguishable', () => {
  const w = (beat, lagged) => ({ n: beat + lagged, beat, lagged, flat: 0, pValue: signTestPValue(beat, beat + lagged) });

  test('needs the windows to split unevenly enough that a coin rarely would', () => {
    assert.equal(distinguishable(w(13, 4), 0.8), true);
    assert.equal(distinguishable(w(12, 5), 0.8), false, 'p ≈ 0.14 is what chance does');
  });

  test('five windows can never be enough, however one-sided', () => {
    assert.equal(distinguishable(w(5, 0), 3), false);
  });

  test('a warning is tested on the lagging side', () => {
    assert.equal(distinguishable(w(4, 13), -0.8), true);
    assert.equal(distinguishable(w(13, 4), -0.8), false, 'median lagged but most windows beat');
  });

  test('a median the windows disagree with is not a result', () => {
    assert.equal(distinguishable(w(4, 13), 0.3), false);
  });

  test('missing window stats are untested, so not distinguishable', () => {
    assert.equal(distinguishable(null, 2), false);
    assert.equal(distinguishable(w(20, 0), 0), false);
  });
});

describe('scoreSignal window test', () => {
  const N = 220;
  const cal = (step, base = 100) => Array.from({ length: N }, (_, i) => ({ date: `d${String(i).padStart(3, '0')}`, close: +(base * Math.pow(1 + step, i)).toFixed(6) }));
  const bench = cal(0.001, 1000);
  const fast = cal(0.003);

  // The case that started this: every firing beat, n is large, and it is all
  // one burst. It is one piece of evidence and must be scored as one.
  test('forty firings in one burst are one window and stay within noise', () => {
    const emissions = Array.from({ length: 40 }, (_, i) => ({ symbol: 'FAST', date: `d${String(5 + (i % 4)).padStart(3, '0')}` }));
    const s = scoreSignal(emissions, { FAST: fast }, { horizons: [10], benchmark: bench });
    assert.equal(s['10d'].nExcess, 40);
    assert.equal(s['10d'].hitRateExcess, 1);
    assert.deepEqual([s['10d'].windows.n, s['10d'].windows.beat], [1, 1]);
    assert.equal(distinguishable(s['10d'].windows, s['10d'].medianExcessPct), false);
  });

  test('the same edge spread over twenty separate windows is distinguishable', () => {
    const emissions = Array.from({ length: 20 }, (_, i) => ({ symbol: 'FAST', date: `d${String(i * 10).padStart(3, '0')}` }));
    const s = scoreSignal(emissions, { FAST: fast }, { horizons: [10], benchmark: bench });
    assert.equal(s['10d'].windows.n, 20);
    assert.ok(s['10d'].windows.pValue < 1e-5);
    assert.equal(distinguishable(s['10d'].windows, s['10d'].medianExcessPct), true);
  });

  test('no benchmark, no window test', () => {
    const s = scoreSignal([{ symbol: 'FAST', date: 'd000' }], { FAST: fast }, { horizons: [10] });
    assert.equal(s['10d'].windows, null);
  });
});

describe('scoreSignal same-dates baseline', () => {
  const N = 220;
  const cal = (step, base = 100) => Array.from({ length: N }, (_, i) => ({ date: `d${String(i).padStart(3, '0')}`, close: +(base * Math.pow(1 + step, i)).toFixed(6) }));
  const bench = cal(0.001, 1000);
  const slow = cal(0.0002);   // lags the benchmark on every window
  const fr = (s, i, h) => (s[i + h].close / s[i].close - 1) * 100;
  const excess = (s, i, h) => fr(s, i, h) - fr(bench, i, h);

  test('the baseline is read on each firing\'s own date, and the difference is per firing', () => {
    // Two firings on d000, one on d050. The typical stock on d000 did exactly
    // what SLOW did; on d050 it did 1 point better.
    const baselineByDate = {
      d000: { '10d': { medianExcessPct: excess(slow, 0, 10) } },
      d050: { '10d': { medianExcessPct: excess(slow, 50, 10) + 1 } },
    };
    const emissions = [{ symbol: 'SLOW', date: 'd000' }, { symbol: 'SLOW', date: 'd000' }, { symbol: 'SLOW', date: 'd050' }];
    const s = scoreSignal(emissions, { SLOW: slow }, { horizons: [10], benchmark: bench, baselineByDate });
    const b = s['10d'].baseline;
    assert.equal(b.n, 3);
    assert.equal(b.missing, 0);
    // d000 counts twice, as it does in the signal's own median.
    assert.ok(Math.abs(b.medianPct - excess(slow, 0, 10)) < 1e-9);
    assert.ok(Math.abs(b.medianDiffPct) < 1e-9);  // [0, 0, −1]
    assert.equal(b.windows.n, 2);
  });

  test('a firing on a date the baseline has not reached is counted, not compared', () => {
    const s = scoreSignal([{ symbol: 'SLOW', date: 'd000' }, { symbol: 'SLOW', date: 'd100' }], { SLOW: slow },
      { horizons: [10], benchmark: bench, baselineByDate: { d000: { '10d': { medianExcessPct: 0 } } } });
    assert.equal(s['10d'].baseline.n, 1);
    assert.equal(s['10d'].baseline.missing, 1);
    assert.equal(s['10d'].nExcess, 2);
  });

  test('lagging the benchmark everywhere, but beating the typical stock everywhere, is distinguishable on the difference', () => {
    const emissions = Array.from({ length: 20 }, (_, i) => ({ symbol: 'SLOW', date: `d${String(i * 10).padStart(3, '0')}` }));
    // The typical stock did half a point worse than SLOW on every date.
    const baselineByDate = Object.fromEntries(emissions.map(e => {
      const i = Number(e.date.slice(1));
      return [e.date, { '10d': { medianExcessPct: excess(slow, i, 10) - 0.5 } }];
    }));
    const s = scoreSignal(emissions, { SLOW: slow }, { horizons: [10], benchmark: bench, baselineByDate });
    assert.ok(s['10d'].medianExcessPct < 0);
    assert.equal(s['10d'].windows.lagged, 20);
    assert.equal(s['10d'].baseline.windows.beat, 20);
    assert.equal(distinguishable(s['10d'].baseline.windows, s['10d'].baseline.medianDiffPct), true);
    assert.ok(Math.abs(s['10d'].baseline.medianDiffPct - 0.5) < 1e-9);
  });

  test('without a baseline there is no baseline block', () => {
    const s = scoreSignal([{ symbol: 'SLOW', date: 'd000' }], { SLOW: slow }, { horizons: [10], benchmark: bench });
    assert.equal(s['10d'].baseline, null);
  });
});

describe('summarise', () => {
  test('refuses to call a result on a small sample', () => {
    assert.match(summarise({ n: 7, medianPct: 5, medianExcessPct: 3 }), /too few/);
  });

  test('says nothing when no signals resolved', () => {
    assert.match(summarise({ n: 0 }), /no resolved/);
    assert.match(summarise(null), /no resolved/);
  });

  test('reports direction against the benchmark once the sample is adequate', () => {
    assert.match(summarise({ n: 40, medianPct: 1, medianExcessPct: 2.5 }), /beat benchmark by 2\.50%/);
    assert.match(summarise({ n: 40, medianPct: 1, medianExcessPct: -1.25 }), /lagged benchmark by 1\.25%/);
  });

  test('falls back to raw return when there is no benchmark', () => {
    assert.match(summarise({ n: 40, medianPct: 1.5, medianExcessPct: null }), /no benchmark/);
  });

  test('names a direction only when it stands apart from noise', () => {
    const windows = (beat, lagged) => ({ n: beat + lagged, beat, lagged, flat: 0, pValue: signTestPValue(beat, beat + lagged) });
    assert.match(summarise({ n: 330, medianPct: 1, medianExcessPct: 0.08, windows: windows(9, 8) }), /within noise \(17 independent windows\)/);
    assert.doesNotMatch(summarise({ n: 330, medianPct: 1, medianExcessPct: 0.9, windows: windows(15, 2) }), /noise|not tested/);
    assert.match(summarise({ n: 40, medianPct: 1, medianExcessPct: 2.5 }), /independence not tested/);
  });

  test('with a baseline, the verdict is about the difference from it', () => {
    const windows = (beat, lagged) => ({ n: beat + lagged, beat, lagged, flat: 0, pValue: signTestPValue(beat, beat + lagged) });
    const lagNifty = { n: 300, medianPct: -2, medianExcessPct: -4.49, windows: windows(1, 16) };
    assert.match(summarise({ ...lagNifty, baseline: { n: 300, medianPct: -4.86, medianDiffPct: -0.57, windows: windows(8, 9) } }),
      /lagged benchmark by 4\.49%; typical stock same dates -4\.86%, median difference -0\.57% — within noise \(17 independent windows\)/);
    assert.doesNotMatch(summarise({ ...lagNifty, baseline: { n: 300, medianPct: -4.86, medianDiffPct: 0.9, windows: windows(15, 2) } }), /noise/);
    assert.match(summarise({ ...lagNifty, baseline: { n: 5, medianPct: -4.86, medianDiffPct: 0.9, windows: windows(5, 0) } }), /baseline for only 5 — too few/);
  });
});
