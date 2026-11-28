const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test-key';
const { buildUniverseSeries, datesToRead, runUniverseBaseline, loadUniverseBaseline, VERSION } = require('./universeBaseline');
const { MIN_MEDIAN_TURNOVER_LACS } = require('./record');

// A flat benchmark keeps the arithmetic readable: excess is then raw return.
const cal = (n) => Array.from({ length: n }, (_, i) => `2026-05-${String(i + 1).padStart(2, '0')}`);
const flat = (calendar, close = 100) => calendar.map(date => ({ date, close }));

describe('buildUniverseSeries', () => {
  test('the median liquid stock, in excess of the benchmark, over each horizon', () => {
    const calendar = cal(4);
    const rowsByDate = {
      [calendar[0]]: [['A', 100, 500], ['B', 100, 500], ['C', 100, 500]],
      [calendar[1]]: [['A', 101, 500], ['B', 102, 500], ['C', 110, 500]],
      [calendar[2]]: [['A', 102, 500], ['B', 104, 500], ['C', 90, 500]],
      [calendar[3]]: [['A', 103, 500], ['B', 106, 500], ['C', 80, 500]],
    };
    const benchmark = calendar.map((date, i) => ({ date, close: 100 + i })); // +1% on day one
    const s = buildUniverseSeries({ rowsByDate, calendar, benchmark, horizons: [1, 2], floorLacs: 100 });
    // Day 0 → 1: A +1, B +2, C +10; NIFTY +1. Median excess: B, +1.
    assert.equal(s[calendar[0]]['1d'].n, 3);
    assert.equal(s[calendar[0]]['1d'].medianExcessPct, 1);
    assert.equal(s[calendar[0]].liquid, 3);
    // Day 0 → 2: A +2, B +4, C −10; NIFTY +2. Median excess: A, 0.
    assert.equal(s[calendar[0]]['2d'].medianExcessPct, 0);
    // The last session has no forward window at either horizon: no entry for
    // it, rather than a zero.
    assert.equal(s[calendar[3]]['1d'], undefined);
    assert.equal(s[calendar[2]]['2d'], undefined);
  });

  test('liquidity is the same floor as signals/record.js, read causally', () => {
    assert.equal(MIN_MEDIAN_TURNOVER_LACS, 100);
    const calendar = cal(4);
    // ILL starts thin and turns liquid: its median over sessions 0..t only
    // crosses ₹1 cr once the liquid days outnumber the thin ones. A whole-
    // history median (what record.js computes on its run day) would let day
    // 3's turnover decide day 0's membership — reading the future.
    const rowsByDate = Object.fromEntries(calendar.map((d, i) => [d, [
      ['LIQ', 100, 500],
      ['ILL', 100 + i * 10, [10, 400, 400, 400][i]],
    ]]));
    const s = buildUniverseSeries({ rowsByDate, calendar, benchmark: flat(calendar), horizons: [1] });
    assert.equal(s[calendar[0]].liquid, 1);          // ILL: median 10
    assert.equal(s[calendar[1]].liquid, 2);          // ILL: median of 10, 400 = 205
    assert.equal(s[calendar[0]]['1d'].medianExcessPct, 0);  // LIQ alone, flat
  });

  test('a value, once resolved, does not change as history grows', () => {
    const calendar = cal(6);
    const rowsByDate = Object.fromEntries(calendar.map((d, i) => [d, [['A', 100 + i, 500], ['B', 100 + 2 * i, 50 + 100 * i]]]));
    const short = buildUniverseSeries({ rowsByDate, calendar: calendar.slice(0, 4), benchmark: flat(calendar.slice(0, 4)), horizons: [1] });
    const long = buildUniverseSeries({ rowsByDate, calendar, benchmark: flat(calendar), horizons: [1] });
    for (const d of calendar.slice(0, 3)) assert.deepEqual(long[d], short[d], d);
  });

  test('a hole in bhavcopy or the benchmark leaves the window unresolved, not flat', () => {
    const calendar = cal(3);
    const rowsByDate = { [calendar[0]]: [['A', 100, 500]], [calendar[2]]: [['A', 103, 500]] };
    const s = buildUniverseSeries({ rowsByDate, calendar, benchmark: flat(calendar), horizons: [1, 2] });
    assert.equal(s[calendar[0]]['1d'], undefined);   // A has no close on day 1
    assert.equal(s[calendar[0]]['2d'].medianExcessPct, 3);
    const noBench = buildUniverseSeries({ rowsByDate, calendar, benchmark: calendar.map(date => ({ date, close: date === calendar[2] ? null : 100 })), horizons: [2] });
    assert.equal(noBench[calendar[0]]['2d'], undefined);
  });
});

describe('datesToRead', () => {
  test('new sessions, holes, and the newest cached session again', () => {
    const calendar = ['d1', 'd2', 'd3', 'd4', 'd5'];
    assert.deepEqual(datesToRead(calendar, ['d1', 'd3']), ['d2', 'd3', 'd4', 'd5']);
    assert.deepEqual(datesToRead(calendar, []), calendar);
    assert.deepEqual(datesToRead(calendar, calendar), ['d5']);
  });
});

describe('runUniverseBaseline', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'universe-baseline-'));

  // A fake bhavcopy that grows one session at a time. `reads` records which
  // dates the job asked the database for.
  function world(n) {
    const calendar = cal(n);
    const rows = Object.fromEntries(calendar.map((d, i) => [d, [['A', 100 + i, 500], ['B', 100 + 2 * i, 500], ['C', 100, 500]]]));
    const state = { upTo: n, reads: [] };
    const deps = {
      latest: async () => calendar[state.upTo - 1],
      tradingDates: async () => calendar.slice(0, state.upTo),
      benchmark: async () => new Map(calendar.slice(0, state.upTo).map(d => [d, 100])),
      dateRows: async (d) => { state.reads.push(d); return calendar.indexOf(d) < state.upTo ? rows[d] || [] : []; },
    };
    return { calendar, rows, state, deps };
  }

  test('reads everything once, then only what is new', async () => {
    const dir = tmp();
    const files = { cacheFile: path.join(dir, 'cache.json'), seriesFile: path.join(dir, 'series.json') };
    const w = world(30);
    w.state.upTo = 25;

    const first = await runUniverseBaseline({ ...w.deps, ...files });
    assert.equal(first.readSessions, 25);
    assert.equal(first.sessionDate, w.calendar[24]);
    const s1 = loadUniverseBaseline({ file: files.seriesFile });
    assert.equal(s1.version, VERSION);
    assert.equal(s1.series[w.calendar[0]]['10d'].n, 3);

    // Nothing new: a one-row probe, no reads.
    w.state.reads = [];
    assert.equal((await runUniverseBaseline({ ...w.deps, ...files })).skipped, 'already current');
    assert.deepEqual(w.state.reads, []);

    // One new session: that session, plus the previous newest read again.
    w.state.upTo = 26;
    const third = await runUniverseBaseline({ ...w.deps, ...files });
    assert.deepEqual(w.state.reads, [w.calendar[24], w.calendar[25]]);
    assert.equal(third.sessionDate, w.calendar[25]);
    const s3 = loadUniverseBaseline({ file: files.seriesFile });
    // A 22-session window from day 3 resolves only now; earlier values stand.
    assert.equal(s1.series[w.calendar[3]]['22d'], undefined);
    assert.ok(s3.series[w.calendar[3]]['22d']);
    assert.deepEqual(s3.series[w.calendar[0]], s1.series[w.calendar[0]]);
  });

  test('a session read mid-ingest is completed on the next run', async () => {
    const dir = tmp();
    const files = { cacheFile: path.join(dir, 'cache.json'), seriesFile: path.join(dir, 'series.json') };
    const w = world(15);
    w.state.upTo = 14;
    const full = w.rows[w.calendar[13]];
    w.rows[w.calendar[13]] = full.slice(0, 1);   // only A has landed
    await runUniverseBaseline({ ...w.deps, ...files });
    w.rows[w.calendar[13]] = full;
    w.state.upTo = 15;
    await runUniverseBaseline({ ...w.deps, ...files });
    const cache = JSON.parse(fs.readFileSync(files.cacheFile, 'utf8'));
    assert.equal(cache.rowsByDate[w.calendar[13]].length, 3);
  });

  test('a first build cut short keeps what it read, and the retry reads only the rest', async () => {
    const dir = tmp();
    const files = { cacheFile: path.join(dir, 'cache.json'), seriesFile: path.join(dir, 'series.json') };
    const w = world(30);
    const flaky = { ...w.deps, dateRows: async (d) => { if (d === w.calendar[25]) throw new Error('fetch failed'); return w.deps.dateRows(d); } };
    await assert.rejects(runUniverseBaseline({ ...flaky, ...files }), /fetch failed/);
    assert.equal(fs.existsSync(files.seriesFile), false);
    w.state.reads = [];
    await runUniverseBaseline({ ...w.deps, ...files });
    // 20 sessions were saved before the failure; the retry reads the newest
    // of those again and the ten it never had.
    assert.deepEqual(w.state.reads, w.calendar.slice(19));
  });

  test('no benchmark is a failure to retry, not a series measured against nothing', async () => {
    const dir = tmp();
    const w = world(5);
    await assert.rejects(
      runUniverseBaseline({ ...w.deps, benchmark: async () => new Map(), cacheFile: path.join(dir, 'c.json'), seriesFile: path.join(dir, 's.json') }),
      /history unavailable/,
    );
    assert.equal(fs.existsSync(path.join(dir, 's.json')), false);
  });

  test('a file from another version is not used', () => {
    const dir = tmp();
    const file = path.join(dir, 's.json');
    fs.writeFileSync(file, JSON.stringify({ version: VERSION + 1, series: {} }));
    assert.equal(loadUniverseBaseline({ file }), null);
    assert.equal(loadUniverseBaseline({ file: path.join(dir, 'missing.json') }), null);
  });
});
