const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const iv = require('./indexVolume');

// Verbatim from NSE's ind_close_all_25112026.csv (header and three rows),
// including India VIX, which has no volume, and an "&" in a name.
const CSV = [
  'Index Name,Index Date,Open Index Value,High Index Value,Low Index Value,Closing Index Value,Points Change,Change(%),Volume,Turnover (Rs. Cr.),P/E,P/B,Div Yield',
  'Nifty IT,25-11-2026,32554.45,32682.85,31991.9,32207.55,356.75,1.12,36531302,5383.12,19.57,5.6,3.58',
  'India VIX,25-11-2026,17.6975,18.2375,16.4275,17.67,-0.03,-.16,-,-,-,-,-',
  'Nifty Oil & Gas,25-11-2026,11367.35,11501.05,11341.65,11418.55,111.65,.99,76026192,4139.38,9.93,1.4,2.94',
].join('\r\n');

// Every index name in that file, in its order — the names the aliases must hit.
const ARCHIVE_NAMES = [
  "Nifty 50", "Nifty Next 50", "Nifty 100", "Nifty 200", "Nifty 500", "Nifty Midcap 50", "NIFTY Midcap 100",
  "NIFTY Smallcap 100", "Nifty50 Dividend Points", "Nifty Auto", "Nifty Bank", "Nifty Energy",
  "Nifty Financial Services", "Nifty FMCG", "Nifty IT", "Nifty Media", "Nifty Metal", "Nifty MNC",
  "Nifty Pharma", "Nifty PSU Bank", "Nifty Realty", "Nifty India Consumption", "Nifty Commodities",
  "Nifty Dividend Opportunities 50", "Nifty Infrastructure", "Nifty PSE", "Nifty Services Sector",
  "Nifty50 Shariah", "Nifty500 Shariah", "Nifty Low Volatility 50", "Nifty Alpha 50", "Nifty High Beta 50",
  "Nifty100 Equal Weight", "Nifty100 Liquid 15", "Nifty CPSE", "Nifty50 Value 20", "Nifty Midcap Liquid 15",
  "Nifty Shariah 25", "India VIX", "Nifty Growth Sectors 15", "Nifty50 TR 1x Inverse",
  "Nifty50 TR 2x Leverage", "Nifty50 PR 1x Inverse", "Nifty50 PR 2x Leverage", "NIFTY100 Quality 30",
  "Nifty 50 Futures Index", "Nifty 50 Arbitrage", "Nifty 50 Futures TR Index",
  "Nifty India Corporate Group Index - Mahindra Group",
  "Nifty India Corporate Group Index - Aditya Birla Group", "Nifty India Corporate Group Index - Tata Group",
  "Nifty India Corporate Group Index - Tata Group 25% Cap", "Nifty Private Bank", "Nifty Smallcap 250",
  "Nifty Smallcap 50", "Nifty Midcap 150", "Nifty Midcap Select", "NIFTY LargeMidcap 250",
  "NIFTY SME EMERGE", "Nifty Oil & Gas", "Nifty Financial Services 25/50", "Nifty Healthcare Index",
  "Nifty500 Multicap 50:25:25", "Nifty Microcap 250", "Nifty Total Market", "Nifty India Digital",
  "Nifty Mobility", "Nifty India Defence", "Nifty Financial Services Ex-Bank", "Nifty Housing",
  "Nifty Transportation & Logistics", "Nifty MidSmall Financial Services", "Nifty MidSmall Healthcare",
  "Nifty MidSmall IT & Telecom", "Nifty MidSmall India Consumption", "Nifty REITs & InvITs",
  "Nifty Core Housing", "Nifty500 Multicap Infrastructure 50:30:20", "Nifty Rural", "Nifty Capital Markets",
  "Nifty India New Age Consumption", "Nifty India Select 5 Corporate Groups (MAATR)",
  "Nifty India Railways PSU", "Nifty Consumer Durables", "Nifty Non-Cyclical Consumer",
  "Nifty500 Multicap India Manufacturing 50:30:20", "Nifty EV & New Age Automotive",
  "Nifty500 LargeMidSmall Equal-Cap Weighted", "Nifty India Tourism", "Nifty MidSmallcap 400", "Nifty IPO",
  "Nifty India Internet", "Nifty Chemicals", "Nifty Conglomerate 50",
  "Nifty Commercial & Transport Services", "Nifty Next 100", "Nifty India Infrastructure & Logistics",
  "Nifty India FPI 150", "Nifty NBFC", "Nifty Small Finance Banks & Microfinance Institutions", "Nifty 1000",
  "Nifty Waves", "Nifty Smallcap 500", "Nifty Cement", "Nifty REITs & Realty", "Nifty Construction",
  "Nifty Hospitals", "Nifty Housing Finance", "Nifty Insurance", "Nifty Power", "Nifty Retail",
  "Nifty500 Healthcare", "Nifty MidSmallcap400 50:50", "Nifty Consumer Services", "Nifty Capital Goods",
  "Nifty Telecommunications", "Nifty Sugar & Ethanol", "Nifty500 Ahimsa", "Nifty REITs & InvITs 90:10",
  "Nifty AI Catalysts", "Nifty500 Quality 50", "Nifty500 Growth 50", "Nifty100 Low Volatility 30",
  "NIFTY Quality Low-Volatility 30", "NIFTY Alpha Quality Low-Volatility 30",
  "NIFTY Alpha Quality Value Low-Volatility 30", "NIFTY200 Quality 30", "NIFTY Midcap150 Quality 50",
  "Nifty200 Momentum 30", "Nifty India Manufacturing", "Nifty100 ESG Sector Leaders", "Nifty200 Alpha 30",
  "Nifty Midcap150 Momentum 50", "Nifty Smallcap250 Quality 50", "Nifty Smallcap250 Momentum Quality 100",
  "Nifty MidSmallcap400 Momentum Quality 100", "Nifty500 Momentum 50", "Nifty200 Value 30",
  "Nifty Top 10 Equal Weight", "Nifty500 Multicap Momentum Quality 50", "Nifty Top 15 Equal Weight",
  "Nifty Top 20 Equal Weight", "Nifty500 Low Volatility 50", "NIFTY100 ESG", "NIFTY100 Enhanced ESG",
  "NIFTY500 Value 50", "NIFTY100 Alpha 30", "Nifty500 Multifactor MQVLv 50", "NIFTY Alpha Low-Volatility 30",
  "Nifty500 Flexicap Quality 30", "Nifty Total Market Momentum Quality 50", "Nifty1000 Equal Weight",
  "Nifty High Dividend Yield 15", "Nifty500 Equal Weight", "NIFTY50 Equal Weight",
  "Nifty India Defence Equal Weight", "Nifty 8-13 yr G-Sec", "Nifty 4-8 yr G-Sec Index",
  "Nifty 11-15 yr G-Sec Index", "Nifty 15 yr and above G-Sec Index", "Nifty Composite G-sec Index",
  "Nifty 10 yr Benchmark G-Sec", "Nifty 10 yr Benchmark G-Sec (Clean Price)",
  "Nifty BHARAT Bond Index - April 2030", "Nifty BHARAT Bond Index - April 2031",
  "Nifty BHARAT Bond Index - April 2032", "Nifty BHARAT Bond Index - April 2033", "Nifty 1D Rate Index",
  "Nifty50 USD",
];
describe('parseIndCloseAll', () => {
  test('reads volume, turnover and OHLC by header, keyed by normalised name and the file date', () => {
    const p = iv.parseIndCloseAll(CSV);
    assert.equal(p.date, '2026-11-25');
    assert.equal(p.v, iv.STORE_VERSION);
    // volume, turnover, open, high, low, close
    assert.deepEqual(p.rows['NIFTY IT'], [36531302, 5383.12, 32554.45, 32682.85, 31991.9, 32207.55]);
    assert.deepEqual(p.rows['NIFTY OIL AND GAS'], [76026192, 4139.38, 11367.35, 11501.05, 11341.65, 11418.55]);
    assert.equal(p.rows['NIFTY IT'][iv.ROW.CLOSE], 32207.55);
    assert.deepEqual(p.rows['INDIA VIX'], [null, null, 17.6975, 18.2375, 16.4275, 17.67]); // "-" is no volume, never 0 shares
  });
  // A reordered or renamed file must fail, not read turnover as volume.
  test('refuses a file without a Volume column, or without a date', () => {
    assert.throws(() => iv.parseIndCloseAll(CSV.replace('Volume,', 'Shares,')), /unexpected header/);
    assert.throws(() => iv.parseIndCloseAll(CSV.replace('Closing Index Value', 'Close')), /unexpected header/);
    assert.throws(() => iv.parseIndCloseAll(CSV.replace(/25-11-2026/g, '')), /no Index Date/);
    assert.throws(() => iv.parseIndCloseAll(''), /empty/);
  });
});

describe('names', () => {
  test("Kite's abbreviations map to the archive's spelling", () => {
    assert.equal(iv.nseNameFor('NSE:NIFTY FIN SERVICE'), 'NIFTY FINANCIAL SERVICES');
    assert.equal(iv.nseNameFor('NIFTY PVT BANK'), 'NIFTY PRIVATE BANK');
    assert.equal(iv.nseNameFor('NIFTY OIL AND GAS'), 'NIFTY OIL AND GAS');
    assert.equal(iv.nseNameFor('NIFTY IT'), 'NIFTY IT');
    assert.equal(iv.nseNameFor('BSE:SENSEX'), null);
    assert.equal(iv.nseNameFor(''), null);
  });

  // The app's own index lists, read from the files that hold them, so a row
  // added there with a name the archive spells differently fails here instead
  // of silently showing "no volume".
  test('every NSE index the app renders resolves to a name in the archive', () => {
    const keys = iv.appIndexKeys(); // the same list the thrust scorer measures
    assert.ok(keys.length >= 25, `only ${keys.length} index keys found — did the lists move?`);
    const names = new Set(ARCHIVE_NAMES.map(iv.normName));
    const unresolved = keys.filter(k => !names.has(iv.nseNameFor(k)));
    assert.deepEqual(unresolved, []);
  });
});

test('calendar: weekdays only, and India\'s date, not UTC\'s', () => {
  assert.deepEqual(iv.weekdaysBetween('2026-11-20', '2026-11-24'), ['2026-11-20', '2026-11-23', '2026-11-24']);
  assert.equal(iv.istToday(new Date('2026-11-25T19:00:00Z')), '2026-11-26'); // 00:30 IST
  assert.equal(iv.archiveUrl('2026-11-25'), 'https://archives.nseindia.com/content/indices/ind_close_all_25112026.csv');
});

describe('getIndexVolume', () => {
  let dir, store;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idxvol-'));
    store = iv.createStore(dir);
    iv._recentMiss.clear();
    iv._block.until = 0;
  });
  const now = new Date('2026-11-26T06:00:00Z'); // Thursday, 11:30 IST: 26 Nov not published yet
  const fileFor = (iso, vol) => CSV.replace(/25-11-2026/g, `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}`).replace('36531302', String(vol));
  // A fake archive: 18 Nov is a holiday, 26 Nov not out yet, every other weekday has a file.
  const archive = (calls) => async (url) => {
    const m = /_(\d{2})(\d{2})(\d{4})\.csv$/.exec(url);
    const iso = `${m[3]}-${m[2]}-${m[1]}`;
    calls.push(iso);
    if (iso === '2026-11-18' || iso === '2026-11-26') return { status: 404, text: '' };
    return { status: 200, text: fileFor(iso, 1000 + Number(m[1])) };
  };

  test('fetches the recent days, caches them, and answers from the cache next time', async () => {
    const calls = [];
    const r = await iv.getIndexVolume('NSE:NIFTY IT', { years: 0, syncDays: 10, store, get: archive(calls), now, background: false });
    // years:0 → only today, which is unpublished: nothing cached, so nothing known yet.
    assert.deepEqual([r.matched, r.series.length, r.nseName], [false, 0, 'NIFTY IT']);
    // The newest 7 weekdays: 18 (holiday) through 26 (just tried, not out yet).
    const r2 = await iv.getIndexVolume('NSE:NIFTY IT', { years: 1, syncDays: 7, store, get: archive(calls), now, background: false });
    assert.equal(r2.matched, true);
    assert.deepEqual(r2.series.map(p => p.date), ['2026-11-19', '2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25']);
    assert.deepEqual(r2.series.at(-1), { date: '2026-11-25', volume: 1025, turnoverCr: 5383.12 });
    assert.ok(r2.pending > 200, 'the rest of the year is left pending, not fetched inline');
    // The holiday is cached as missing; the unpublished day is not cached at all.
    assert.deepEqual(store.read('2026-11-18'), { date: '2026-11-18', missing: true });
    assert.equal(store.read('2026-11-26'), null);
    calls.length = 0;
    await iv.getIndexVolume('NSE:NIFTY IT', { years: 1, syncDays: 7, store, get: archive(calls), now, background: false });
    assert.ok(!calls.includes('2026-11-25') && !calls.includes('2026-11-18'), `refetched cached days: ${calls}`);
    assert.ok(!calls.includes('2026-11-26'), 'a recent 404 is not retried at once');
  });

  // Each open chart polls every 15 s. When the sync window was "the newest N
  // MISSING days", every poll after the first reached past the cached weeks and
  // pulled the backfill's frontier at full speed — ~146 archive requests a
  // minute live. Older gaps are the paced backfill's alone.
  test('a repeat call fetches nothing older than the newest syncDays weekdays', async () => {
    const calls = [];
    await iv.getIndexVolume('NSE:NIFTY IT', { years: 1, syncDays: 7, store, get: archive(calls), now, background: false });
    assert.deepEqual(calls.sort(), ['2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26']);
    calls.length = 0;
    for (let i = 0; i < 3; i++) {
      const r = await iv.getIndexVolume('NSE:NIFTY IT', { years: 1, syncDays: 7, store, get: archive(calls), now, background: false });
      assert.ok(r.pending > 200);
    }
    assert.deepEqual(calls, [], `polls reached past the recent window: ${calls}`);
  });

  // Days cached before rows carried OHLC still have their volume, so the chart
  // does not wait on them — but the scorer needs their closes, so the paced
  // backfill refetches them once.
  test('a day cached without closes is not pending, and the backfill refetches it', async () => {
    store.write('2026-11-20', { date: '2026-11-20', rows: { 'NIFTY IT': [999, 1] } }); // version 1
    assert.equal(iv.isStale(store.read('2026-11-20')), true);
    assert.equal(iv.isStale({ date: '2026-11-18', missing: true }), false);
    const calls = [];
    const r = await iv.getIndexVolume('NSE:NIFTY IT', { years: 0, syncDays: 0, store, get: archive(calls), now, background: false });
    assert.equal(r.pending, 1); // only today, which is unpublished
    await iv.startBackfill(['2026-11-20'], { store, get: archive(calls), now, delayMs: 0 });
    assert.deepEqual(calls, ['2026-11-20']);
    assert.equal(store.read('2026-11-20').v, iv.STORE_VERSION);
    assert.equal(store.read('2026-11-20').rows['NIFTY IT'][iv.ROW.CLOSE], 32207.55);
    calls.length = 0;
    await iv.startBackfill(['2026-11-20'], { store, get: archive(calls), now, delayMs: 0 });
    assert.deepEqual(calls, [], 'a current day is not refetched');
  });

  test('a recent 404 is "not out yet", never a cached hole', async () => {
    const calls = [];
    assert.equal(await iv.fetchDay('2026-11-26', { store, get: archive(calls), now }), 'unpublished');
    assert.equal(store.read('2026-11-26'), null);
    // Two days old is still "may not be out yet"; a week old is a holiday.
    assert.equal(await iv.fetchDay('2026-11-24', { store, get: async () => ({ status: 404, text: '' }), now }), 'unpublished');
    assert.equal(await iv.fetchDay('2026-11-18', { store, get: archive(calls), now }), 'missing');
    assert.deepEqual(store.read('2026-11-18'), { date: '2026-11-18', missing: true });
  });

  test('a young 404 with a later session already cached is a holiday, not "not out yet"', async () => {
    const gone = async () => ({ status: 404, text: '' });
    assert.equal(await iv.fetchDay('2026-11-24', { store, get: gone, now }), 'unpublished'); // nothing after it yet
    assert.equal(await iv.fetchDay('2026-11-25', { store, get: archive([]), now }), 'ok');
    assert.equal(await iv.fetchDay('2026-11-24', { store, get: gone, now }), 'missing');
    assert.deepEqual(store.read('2026-11-24'), { date: '2026-11-24', missing: true });
  });

  test('errors and misdated files are never cached', async () => {
    await assert.rejects(iv.fetchDay('2026-11-20', { store, get: async () => ({ status: 503, text: '' }), now }), /HTTP 503/);
    await assert.rejects(iv.fetchDay('2026-11-20', { store, get: async () => ({ status: 200, text: CSV }), now }), /dated 2026-11-25/);
    assert.equal(store.read('2026-11-20'), null);
  });

  // NSE's ind_close_all_10042023.csv says "04-10-2023": month first.
  test('a file dated month-first is the day asked for; any other mismatch is still refused', async () => {
    const monthFirst = CSV.replace(/25-11-2026/g, '04-10-2023');
    assert.equal(await iv.fetchDay('2023-04-10', { store, get: async () => ({ status: 200, text: monthFirst }), now }), 'ok');
    assert.equal(store.read('2023-04-10').date, '2023-04-10');
    await assert.rejects(iv.fetchDay('2023-04-11', { store, get: async () => ({ status: 200, text: monthFirst }), now }), /dated 2023-10-04/);
  });

  test('the background backfill fills the gap, newest first', async () => {
    const calls = [];
    await iv.getIndexVolume('NSE:NIFTY IT', { years: 0, syncDays: 0, store, get: archive(calls), now, background: false });
    await iv.startBackfill(['2026-11-17', '2026-11-18', '2026-11-19'], { store, get: archive(calls), now, delayMs: 0 });
    assert.deepEqual(calls.slice(-3), ['2026-11-19', '2026-11-18', '2026-11-17']);
    assert.ok(store.read('2026-11-17').rows['NIFTY IT']);
  });

  test('an index the archive does not know says so, rather than an empty pane', async () => {
    const calls = [];
    const r = await iv.getIndexVolume('BSE:SENSEX', { store, get: archive(calls), now, background: false });
    assert.equal(r.matched, false);
    assert.equal(calls.length, 0);
    await iv.getIndexVolume('NSE:NIFTY IT', { years: 0, syncDays: 3, store, get: archive(calls), now, background: false });
    const vix = await iv.getIndexVolume('NSE:INDIA VIX', { years: 0, syncDays: 0, store, get: archive(calls), now, background: false });
    assert.deepEqual(vix.series, []); // matched, but "-" volume is never drawn as zero
  });

  // The archive host also serves the bhavcopy. A refusal must stop every
  // fetch here at once — retrying into a rate limit is what keeps it alive.
  test('a 403 is a refusal, not a missing file: nothing cached, every fetch stops', async () => {
    const calls = [];
    const refuse = async (url) => { calls.push(url); return { status: 403, text: '' }; };
    await assert.rejects(iv.fetchDay('2026-11-20', { store, get: refuse, now }), iv.ArchiveBlocked);
    assert.equal(store.read('2026-11-20'), null);
    assert.ok(iv._block.until > Date.now() + iv.BLOCK_MS - 60_000);
    // Blocked: the next fetch does not even ask.
    await assert.rejects(iv.fetchDay('2026-11-19', { store, get: refuse, now }), /refusing requests until/);
    assert.equal(calls.length, 1);
    const r = await iv.getIndexVolume('NIFTY IT', { years: 1, syncDays: 10, store, get: refuse, now });
    assert.equal(calls.length, 1, 'getIndexVolume asked while blocked');
    assert.ok(r.blockedUntil);
    assert.equal(iv._backfill.running, null, 'a backfill was started while blocked');
  });

  test('the sync fetch and the backfill both stop at the first refusal', async () => {
    let n = 0;
    const okThenRefuse = async (url) => {
      n++;
      if (n > 2) return { status: 429, text: '' };
      const m = /_(\d{2})(\d{2})(\d{4})\.csv$/.exec(url);
      return { status: 200, text: fileFor(`${m[3]}-${m[2]}-${m[1]}`, 5) };
    };
    const r = await iv.getIndexVolume('NIFTY IT', { years: 1, syncDays: 30, store, get: okThenRefuse, now });
    assert.ok(n <= 4, `kept asking after a 429: ${n} requests`); // two workers may each be mid-request
    assert.ok(r.blockedUntil);
    iv._block.until = 0;
    n = 100; // every request now refused
    await iv.startBackfill(['2026-10-01', '2026-10-02', '2026-10-05'], { store, get: okThenRefuse, now, delayMs: 0 });
    assert.equal(n, 101, 'backfill kept going after a refusal');
  });
});

