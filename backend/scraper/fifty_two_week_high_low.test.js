const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { datesToFetch, syncDates, catchUp, parseFiftyTwoWeekCsv, ddmmyyyy } = require('./fifty_two_week_high_low');

const noSleep = async () => {};
const quiet = () => {};
const httpError = (status) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });

describe('datesToFetch', () => {
  // Run 46572863518, 09:32 IST on 1 Dec. The old scraper asked for "today"
  // (01122026), found it, and never asked for 30 Nov.
  test('the 2026-12-01 late run asks for 30 Nov before 1 Dec', () => {
    assert.deepEqual(datesToFetch('2026-11-27', new Date('2026-12-01T04:02:31Z')), ['2026-11-30', '2026-12-01']);
  });

  test('the scheduled 19:00 run asks for that day\'s file only', () => {
    assert.deepEqual(datesToFetch('2026-11-26', new Date('2026-11-27T13:30:00Z')), ['2026-11-27']);
  });

  // Before ~05:00 IST the next file is not out; asking costs one 404.
  test('a run after midnight IST also asks for the new day, never a weekend', () => {
    assert.deepEqual(datesToFetch('2026-11-26', new Date('2026-11-27T22:13:27Z')), ['2026-11-27'], 'Friday slot, run 03:43 IST Saturday');
    assert.deepEqual(datesToFetch('2026-11-27', new Date('2026-11-30T00:00:00Z')), ['2026-11-30'], '05:30 IST Monday');
  });

  test('never reaches behind the newest stored file', () => {
    assert.deepEqual(datesToFetch('2026-12-01', new Date('2026-12-02T13:30:00Z')), ['2026-12-02']);
    assert.deepEqual(datesToFetch('2026-12-02', new Date('2026-12-02T13:30:00Z')), []);
  });

  test('caps one run, oldest first', () => {
    const d = datesToFetch('2026-11-02', new Date('2026-12-02T13:30:00Z'), 3);
    assert.deepEqual(d, ['2026-11-03', '2026-11-04', '2026-11-05']);
  });

  test('with nothing stored, starts a week back', () => {
    assert.deepEqual(datesToFetch(null, new Date('2026-12-02T13:30:00Z')), ['2026-11-26', '2026-11-27', '2026-11-30', '2026-12-01', '2026-12-02']);
  });
});

describe('syncDates', () => {
  const run = (dates, answers) => {
    const asked = [];
    const stored = [];
    return syncDates(dates, {
      fetchCsv: async (d) => { asked.push(d); const a = answers[d]; if (typeof a === 'number') throw httpError(a); return a; },
      store: async (d, text) => { stored.push([d, text]); return 1; },
      sleep: noSleep, log: quiet,
    }).then(r => ({ ...r, asked, storedCalls: stored }));
  };

  test('stores every file in order', async () => {
    const r = await run(['2026-11-30', '2026-12-01'], { '2026-11-30': 'a', '2026-12-01': 'b' });
    assert.deepEqual(r.stored, ['2026-11-30', '2026-12-01']);
    assert.equal(r.error, null);
  });

  // 24 Nov 2026 was a holiday: no file. The next session's file still lands.
  test('a 404 is a holiday or not-yet-published, and the walk goes on', async () => {
    const r = await run(['2026-11-24', '2026-11-25'], { '2026-11-24': 404, '2026-11-25': 'x' });
    assert.deepEqual(r.missing, ['2026-11-24']);
    assert.deepEqual(r.stored, ['2026-11-25']);
    assert.equal(r.error, null);
  });

  // Skipping past a throttled date would store a newer file and leave a hole
  // behind it that forward-only fetching never revisits.
  test('a 403 stops the walk before any later date', async () => {
    const r = await run(['2026-11-30', '2026-12-01', '2026-12-02'], { '2026-11-30': 'a', '2026-12-01': 403, '2026-12-02': 'c' });
    assert.deepEqual(r.stored, ['2026-11-30']);
    assert.deepEqual(r.asked, ['2026-11-30', '2026-12-01']);
    assert.equal(r.stoppedAt, '2026-12-01');
    assert.match(r.error, /HTTP 403 \(archive throttling\)/);
  });

  test('a failed write stops the walk too', async () => {
    const r = await syncDates(['2026-11-30', '2026-12-01'], {
      fetchCsv: async () => 'csv', store: async () => { throw new Error('boom'); }, sleep: noSleep, log: quiet,
    });
    assert.deepEqual(r.stored, []);
    assert.equal(r.stoppedAt, '2026-11-30');
    assert.equal(r.error, 'boom');
  });

  test('waits between requests, not before the first', async () => {
    const waits = [];
    await syncDates(['a', 'b', 'c'], { fetchCsv: async () => 'x', store: async () => 1, sleep: async (ms) => { waits.push(ms); }, log: quiet });
    assert.equal(waits.length, 2);
    assert.ok(waits.every(ms => ms >= 2000), 'archive rate limit: ~2 s apart');
  });
});

// What the workflow step and the gateway (dailyJobs.runArchiveSync) both run.
describe('catchUp', () => {
  const drive = (newest, now, answers) => {
    const asked = [];
    const stored = [];
    return catchUp({
      newest, now,
      fetchCsv: async (d) => { asked.push(d); const a = answers[d]; if (typeof a === 'number') throw httpError(a); if (a === undefined) throw httpError(404); return a; },
      store: async (d) => { stored.push(d); return 1; },
      sleep: noSleep, log: quiet,
    }).then(r => ({ ...r, asked, storedCalls: stored }));
  };

  // Run 49523845109 (the 14 Dec slot) started 16:26 IST on 15 Dec: both files
  // were out, and it asked for both, oldest first.
  test('a late run asks for every file after the newest stored, oldest first', async () => {
    const r = await drive('2026-12-11', new Date('2026-12-15T10:56:52Z'), { '2026-12-14': 'a', '2026-12-15': 'b' });
    assert.deepEqual(r.dates, ['2026-12-14', '2026-12-15']);
    assert.deepEqual(r.storedCalls, ['2026-12-14', '2026-12-15']);
    assert.equal(r.newest, '2026-12-11');
    assert.equal(r.error, null);
  });

  // The gateway on the evening of 14 Dec, where the scheduled run should have been.
  test('on the evening of a session it asks for that session\'s file only', async () => {
    const r = await drive('2026-12-11', new Date('2026-12-14T13:30:00Z'), { '2026-12-14': 'a' });
    assert.deepEqual(r.asked, ['2026-12-14']);
    assert.deepEqual(r.stored, ['2026-12-14']);
  });

  test('up to date asks NSE for nothing', async () => {
    const r = await drive('2026-12-14', new Date('2026-12-14T13:30:00Z'), {});
    assert.deepEqual(r.asked, []);
  });

  test('a 403 stops the walk and is returned, not thrown', async () => {
    const r = await drive('2026-12-08', new Date('2026-12-10T13:30:00Z'), { '2026-12-09': 403, '2026-12-10': 'b' });
    assert.deepEqual(r.asked, ['2026-12-09']);
    assert.equal(r.stoppedAt, '2026-12-09');
    assert.match(r.error, /403/);
  });
});

describe('parseFiftyTwoWeekCsv', () => {
  // The file starts with a disclaimer line before the header.
  const csv = [
    '"Disclaimer - The Data provided in the adjusted 52 week high and adjusted 52 week low columns  are adjusted for corporate actions"',
    '"SYMBOL","SERIES","Adjusted 52_Week_High","52_Week_High_Date","Adjusted 52_Week_Low","52_Week_Low_DT"',
    '"RELIANCE","EQ","1611.80","27-NOV-2026","1114.85","07-APR-2026"',
    '"RELIANCE","EQ","1611.80","27-NOV-2026","1114.85","07-APR-2026"',
    '"TCS","EQ","4300.00","05-DEC-2025","2400.10","30-NOV-2026"',
  ].join('\r\n');

  test('dates every row by the file, not the clock, and dedupes the key', () => {
    const rows = parseFiftyTwoWeekCsv(csv, '2026-12-01');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], {
      trade_date: '2026-12-01', symbol: 'RELIANCE', series: 'EQ', company_name: null,
      adjusted_52_week_high: 1611.8, high_date: '2026-11-27', adjusted_52_week_low: 1114.85, low_date: '2026-04-07',
    });
  });

  test('throws on a file with no header rather than storing nothing', () => {
    assert.throws(() => parseFiftyTwoWeekCsv('<html>Access Denied</html>\n<p>ref</p>', '2026-12-01'), /header row containing SYMBOL/);
  });

  test('builds the archive name', () => {
    assert.equal(ddmmyyyy('2026-11-30'), '30112026');
  });
});
