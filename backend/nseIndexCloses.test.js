const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const nse = require('./nseIndexCloses');

const tmpStore = () => nse.createStore(fs.mkdtempSync(path.join(os.tmpdir(), 'nse-eod-')));
const day = (date, closes) => ({ date, v: 2, rows: Object.fromEntries(Object.entries(closes).map(([k, c]) => [k, [null, null, null, null, null, c]])) });

const CSV = (date = '27-11-2026') => [
  'Index Name,Index Date,Open Index Value,High Index Value,Low Index Value,Closing Index Value,Points Change,Change(%),Volume,Turnover (Rs. Cr.),P/E,P/B,Div Yield',
  `Nifty 50,${date},25500.1,25650.0,25480.2,"25,607.20",107.1,0.42,312345678,"24,567.89",22.1,3.6,1.2`,
  `Nifty Smallcap 250,${date},17800,17900,17750,17829.9,10,0.06,123,456,30,4,0.6`,
  `Nifty 10 yr Benchmark G-Sec (Clean Price),${date},1021.4,1022.1,1020.9,1021.85,0.2,0.02,-,-,-,-,-`,
].join('\n');

describe('parseIndCloseAll', () => {
  test('reads closes by header name, normalising names the way indexVolume.js does', () => {
    const p = nse.parseIndCloseAll(CSV());
    assert.equal(p.date, '2026-11-27');
    assert.equal(p.v, nse.STORE_VERSION);
    assert.deepEqual(p.rows['NIFTY 50'], [312345678, 24567.89, 25500.1, 25650, 25480.2, 25607.2]);
    assert.equal(p.rows['NIFTY 10 YR BENCHMARK G-SEC (CLEAN PRICE)'][5], 1021.85);
    assert.equal(p.rows['NIFTY 10 YR BENCHMARK G-SEC (CLEAN PRICE)'][0], null, 'a "-" is no value, not zero');
  });

  test('a file without closes throws rather than caching nulls', () => {
    assert.throws(() => nse.parseIndCloseAll('Index Name,Index Date,Volume\nNifty 50,27-11-2026,1'), /unexpected header/);
    assert.throws(() => nse.parseIndCloseAll(''), /empty/);
  });
});

describe('readCloses', () => {
  test('one calendar from the archive files; a weekday with no file is a hole, a holiday is not', () => {
    const store = tmpStore();
    store.write('2026-11-23', day('2026-11-23', { 'NIFTY 50': 100, 'NIFTY SMALLCAP 250': 50 }));
    store.write('2026-11-24', { date: '2026-11-24', missing: true });
    // 2026-11-25 never fetched
    store.write('2026-11-26', day('2026-11-26', { 'NIFTY 50': 101 }));
    store.write('2026-11-27', day('2026-11-27', { 'NIFTY 50': 102, 'NIFTY SMALLCAP 250': 51 }));
    const r = nse.readCloses(['Nifty 50', 'NIFTY SMALLCAP 250'], { store });
    assert.deepEqual(r.calendar, ['2026-11-23', '2026-11-26', '2026-11-27']);
    assert.deepEqual(r.holes, ['2026-11-25']);
    assert.deepEqual(r.series['NIFTY 50'].map(x => x.close), [100, 101, 102]);
    assert.deepEqual(r.series['NIFTY SMALLCAP 250'].map(x => x.date), ['2026-11-23', '2026-11-27'], 'a missing row is absent, not zero');
    assert.deepEqual(nse.readCloses(['NIFTY 50'], { store, from: '2026-11-26' }).calendar, ['2026-11-26', '2026-11-27']);
  });

  test('an empty or absent cache reads as nothing', () => {
    const r = nse.readCloses(['NIFTY 50'], { store: nse.createStore(path.join(os.tmpdir(), 'nse-eod-does-not-exist')) });
    assert.deepEqual(r, { series: { 'NIFTY 50': [] }, calendar: [], holes: [] });
  });
});

describe('topUpRecent', () => {
  beforeEach(() => { nse._block.until = 0; nse._recentMiss.clear(); });
  // 2026-11-27 is a Friday. 19:00 IST = 13:30 UTC.
  const evening = new Date('2026-11-27T13:30:00Z');
  const fileFor = (url) => { const m = /_(\d{2})(\d{2})(\d{4})\.csv$/.exec(url); return `${m[3]}-${m[2]}-${m[1]}`; };

  test('fetches the newest missing sessions, newest first, and caches them', async () => {
    const store = tmpStore();
    for (const d of ['2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25']) store.write(d, day(d, { 'NIFTY 50': 1 }));
    const asked = [];
    const get = async (url) => { const iso = fileFor(url); asked.push(iso); return { status: 200, text: CSV(iso.split('-').reverse().join('-')) }; };
    const r = await nse.topUpRecent({ store, get, now: evening });
    assert.deepEqual(asked, ['2026-11-27', '2026-11-26']);
    assert.deepEqual(r.fetched, ['2026-11-27', '2026-11-26']);
    assert.equal(store.read('2026-11-27').rows['NIFTY 50'][5], 25607.2);
  });

  test('does not ask for today before NSE posts it (18:00 IST)', async () => {
    const store = tmpStore();
    const asked = [];
    const get = async (url) => { asked.push(fileFor(url)); return { status: 404, text: '' }; };
    await nse.topUpRecent({ store, get, now: new Date('2026-11-27T10:00:00Z'), weekdays: 2 }); // 15:30 IST
    assert.deepEqual(asked, ['2026-11-26', '2026-11-25']);
  });

  test('a young 404 is "not out yet": not cached, and not asked again for half an hour', async () => {
    const store = tmpStore();
    let calls = 0;
    const get = async () => { calls++; return { status: 404, text: '' }; };
    let t = evening.getTime();
    const r = await nse.topUpRecent({ store, get, now: evening, clock: () => t, weekdays: 1 });
    assert.deepEqual(r.unpublished, ['2026-11-27']);
    assert.equal(store.read('2026-11-27'), null);
    await nse.topUpRecent({ store, get, now: evening, clock: () => t, weekdays: 1 });
    assert.equal(calls, 1);
    t += 31 * 60 * 1000;
    await nse.topUpRecent({ store, get, now: evening, clock: () => t, weekdays: 1 });
    assert.equal(calls, 2);
  });

  test('a 404 with a later session already cached is a holiday, written as missing', async () => {
    const store = tmpStore();
    store.write('2026-11-27', day('2026-11-27', { 'NIFTY 50': 1 }));
    const get = async () => ({ status: 404, text: '' });
    const r = await nse.topUpRecent({ store, get, now: evening, weekdays: 2 });
    assert.deepEqual(r.holidays, ['2026-11-26']);
    assert.deepEqual(store.read('2026-11-26'), { date: '2026-11-26', missing: true });
  });

  test('a 403 stops every request from here for two hours', async () => {
    const store = tmpStore();
    let calls = 0;
    const get = async () => { calls++; return { status: 403, text: '' }; };
    const t = evening.getTime();
    const r = await nse.topUpRecent({ store, get, now: evening, clock: () => t });
    assert.equal(calls, 1, 'stops at the first refusal');
    assert.ok(r.blockedUntil);
    await nse.topUpRecent({ store, get, now: evening, clock: () => t + 60 * 60 * 1000 });
    assert.equal(calls, 1, 'still blocked an hour later');
    await nse.topUpRecent({ store, get, now: evening, clock: () => t + nse.BLOCK_MS + 1 });
    assert.equal(calls, 2);
  });

  test('a network error or a file for another day is reported, never cached, never thrown', async () => {
    const store = tmpStore();
    const get = async (url) => { if (fileFor(url) === '2026-11-27') throw new Error('socket hang up'); return { status: 200, text: CSV('01-01-2020') }; };
    const r = await nse.topUpRecent({ store, get, now: evening, weekdays: 2 });
    assert.equal(r.failed.length, 2);
    assert.match(r.failed[0], /socket hang up/);
    assert.match(r.failed[1], /dated 2020-01-01/);
    assert.equal(store.read('2026-11-26'), null);
  });
});
