const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

// Loaded with no credentials in the environment: the old module built a
// Supabase client and called run() on require, so requiring it at all threw
// ("supabaseUrl is required") or went to NSE.
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_KEY;
const bhav = require('./bhavcopy');

const noSleep = async () => {};
const quiet = () => {};
const httpError = (status) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });

// sec_bhavdata_full, cut down: values carry a leading space, '-' means not
// applicable (delivery for BE), and only EQ/BE are kept.
const HEADER = 'SYMBOL, SERIES, DATE1, PREV_CLOSE, OPEN_PRICE, HIGH_PRICE, LOW_PRICE, LAST_PRICE, CLOSE_PRICE, AVG_PRICE, TTL_TRD_QNTY, TURNOVER_LACS, NO_OF_TRADES, DELIV_QTY, DELIV_PER';
const csvFor = (nseDate) => [
  HEADER,
  `RELIANCE, EQ, ${nseDate}, 1580.10, 1582.00, 1601.50, 1575.25, 1598.00, 1597.40, 1590.12, 8123456, 129178.55, 201345, 4061728, 50.00`,
  `SOMEBE, BE, ${nseDate}, 41.20, 41.00, 42.00, 40.50, 41.90, 41.85, 41.40, 10000, 4.14, 120, -, -`,
  `NIFTYBEES, ETF, ${nseDate}, 280.00, 280.10, 281.00, 279.50, 280.70, 280.65, 280.30, 500000, 1401.50, 9000, 250000, 50.00`,
].join('\r\n');

describe('importing', () => {
  test('loads no network or database client until run()', () => {
    const loaded = Object.keys(require.cache).filter(p => /node_modules[\\/](axios|@supabase|dotenv)[\\/]/.test(p));
    assert.deepEqual(loaded, []);
    assert.equal(typeof bhav.run, 'function');
  });
});

describe('parseArgs', () => {
  test('no argument is the forward catch-up', () => {
    assert.deepEqual(bhav.parseArgs(''), { mode: 'catchup' });
  });

  test('a number is the N-day backfill, a date list is a repair', () => {
    assert.deepEqual(bhav.parseArgs('90'), { mode: 'backfill', days: 90 });
    assert.deepEqual(bhav.parseArgs('2026-07-03,2026-07-06'), { mode: 'dates', dates: ['2026-07-03', '2026-07-06'] });
  });

  test('a malformed date list is refused, not half-run', () => {
    assert.match(bhav.parseArgs('2026-07-03,07-06').error, /Bad date list/);
  });
});

describe('backfillDates', () => {
  // The old helper added 5:30 to the machine's LOCAL clock, so on the IST
  // laptop at 20:00 it named tomorrow. Now it is the IST date wherever it runs.
  test('the last N calendar days in IST, oldest first, including today', () => {
    assert.deepEqual(bhav.backfillDates(3, new Date('2026-12-02T14:30:00Z')), ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']);
  });

  test('after 18:30 UTC it is already the next day in IST', () => {
    assert.deepEqual(bhav.backfillDates(0, new Date('2026-12-01T19:00:00Z')), ['2026-12-02']);
  });
});

describe('parseBhavcopyCsv', () => {
  test('keeps EQ/BE, reads numbers, and dates rows by the file', () => {
    const { fileDate, records } = bhav.parseBhavcopyCsv(csvFor('01-Dec-2026'), '2026-12-01');
    assert.equal(fileDate, '2026-12-01');
    assert.deepEqual(records.map(r => [r.trade_date, r.symbol, r.series]), [['2026-12-01', 'RELIANCE', 'EQ'], ['2026-12-01', 'SOMEBE', 'BE']]);
    assert.equal(records[0].close, 1597.4);
    assert.equal(records[0].volume, 8123456);
    assert.equal(records[1].deliv_qty, null, "'-' is not applicable, not zero");
  });

  // NSE answers a weekend/holiday URL with the previous session's file.
  // Stamped with the requested date it would store Friday's prices as Monday's.
  test('a holiday URL serving the previous session is stored under that session', () => {
    const { fileDate, records } = bhav.parseBhavcopyCsv(csvFor('23-Nov-2026'), '2026-11-24');
    assert.equal(fileDate, '2026-11-23');
    assert.ok(records.every(r => r.trade_date === '2026-11-23'));
  });

  test('throws on an HTML page served with 200 rather than storing nothing', () => {
    assert.throws(() => bhav.parseBhavcopyCsv('<html>Access Denied</html>\n<p>ref</p>', '2026-12-01'), /unexpected CSV/);
  });

  test('throws when no EQ/BE row survives', () => {
    assert.throws(() => bhav.parseBhavcopyCsv([HEADER, ' X, ETF, 01-Dec-2026, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1'].join('\n'), '2026-12-01'), /0 EQ\/BE rows/);
  });

  test('builds the archive URL from the ISO date', () => {
    assert.equal(bhav.archiveUrl('2026-11-30'), 'https://archives.nseindia.com/products/content/sec_bhavdata_full_30112026.csv');
  });
});

describe('catchUp (the no-argument default)', () => {
  // answers: date → CSV text, or an HTTP status to throw.
  const drive = (newest, now, answers) => {
    const asked = [];
    const upserts = [];
    return bhav.catchUp({
      newest, now,
      fetchCsv: async (d) => { asked.push(d); const a = answers[d]; if (typeof a === 'number') throw httpError(a); if (a === undefined) throw httpError(404); return a; },
      upsert: async (rows) => { upserts.push(...rows.map(r => `${r.trade_date} ${r.symbol}`)); },
      sleep: noSleep, log: quiet,
    }).then(r => ({ ...r, asked, upserts }));
  };

  // The 1 Dec slot started at 17:25 IST on 2 Dec. Had it started after 2 Dec's
  // file was out, the old rule — today's file, else yesterday's — would have
  // stored 2 Dec and never asked for 1 Dec.
  test('a run more than a day late fetches every session it missed, oldest first', async () => {
    const r = await drive('2026-11-30', new Date('2026-12-02T14:00:00Z'), { '2026-12-01': csvFor('01-Dec-2026'), '2026-12-02': csvFor('02-Dec-2026') });
    assert.deepEqual(r.asked, ['2026-12-01', '2026-12-02']);
    assert.deepEqual(r.stored, ['2026-12-01', '2026-12-02']);
    assert.deepEqual(r.upserts, ['2026-12-01 RELIANCE', '2026-12-01 SOMEBE', '2026-12-02 RELIANCE', '2026-12-02 SOMEBE']);
    assert.equal(r.error, null);
  });

  test('a Friday slot run on Monday evening asks for Friday and Monday, never the weekend', async () => {
    const r = await drive('2026-11-26', new Date('2026-11-30T14:30:00Z'), { '2026-11-27': csvFor('27-Nov-2026'), '2026-11-30': csvFor('30-Nov-2026') });
    assert.deepEqual(r.asked, ['2026-11-27', '2026-11-30']);
    assert.deepEqual(r.stored, ['2026-11-27', '2026-11-30']);
  });

  // Bhavcopy for a session is published after its close. At 10:00 the day's
  // file is not out; that is a 404 and a green run, and the next slot gets it.
  test("today's file not out yet is a 404, not a failure", async () => {
    const r = await drive('2026-12-01', new Date('2026-12-02T04:30:00Z'), { '2026-12-02': 404 });
    assert.deepEqual(r.missing, ['2026-12-02']);
    assert.deepEqual(r.stored, []);
    assert.equal(r.error, null);
  });

  test('a holiday 404 is skipped and the next session still lands', async () => {
    const r = await drive('2026-11-23', new Date('2026-11-25T14:00:00Z'), { '2026-11-24': 404, '2026-11-25': csvFor('25-Nov-2026') });
    assert.deepEqual(r.missing, ['2026-11-24']);
    assert.deepEqual(r.stored, ['2026-11-25']);
  });

  // Going on past a throttled date would store a newer session, and the next
  // run, reading the newest stored date, would never ask for this one again.
  for (const status of [403, 429, 500]) {
    test(`HTTP ${status} stops the walk before any later date and reports it`, async () => {
      const r = await drive('2026-11-27', new Date('2026-12-02T14:00:00Z'), { '2026-11-30': csvFor('30-Nov-2026'), '2026-12-01': status, '2026-12-02': csvFor('02-Dec-2026') });
      assert.deepEqual(r.asked, ['2026-11-30', '2026-12-01']);
      assert.deepEqual(r.stored, ['2026-11-30']);
      assert.equal(r.stoppedAt, '2026-12-01');
      assert.match(r.error, new RegExp(`HTTP ${status}`));
    });
  }

  test('an Access Denied page served with 200 stops the walk too', async () => {
    const r = await drive('2026-11-30', new Date('2026-12-02T14:00:00Z'), { '2026-12-01': '<html>Access Denied</html>\n<p/>', '2026-12-02': csvFor('02-Dec-2026') });
    assert.deepEqual(r.stored, []);
    assert.equal(r.stoppedAt, '2026-12-01');
    assert.match(r.error, /unexpected CSV/);
  });

  test('a failed upsert stops the walk', async () => {
    const r = await bhav.catchUp({
      newest: '2026-11-30', now: new Date('2026-12-02T14:00:00Z'),
      fetchCsv: async (d) => csvFor(`${d.slice(8, 10)}-Dec-2026`),
      upsert: async () => { throw new Error('nse_bhavcopy upsert: timeout'); },
      sleep: noSleep, log: quiet,
    });
    assert.deepEqual(r.stored, []);
    assert.equal(r.stoppedAt, '2026-12-01');
    assert.match(r.error, /timeout/);
  });

  test('up to date asks NSE for nothing', async () => {
    const r = await drive('2026-12-02', new Date('2026-12-02T14:00:00Z'), {});
    assert.deepEqual(r.dates, []);
    assert.deepEqual(r.asked, []);
  });

  test('at most seven files a run, oldest first; the next run resumes', async () => {
    const r = await drive('2026-11-02', new Date('2026-12-02T14:00:00Z'), {});
    assert.deepEqual(r.asked, ['2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10', '2026-11-11']);
  });

  test('about 2.5 s between archive requests, none before the first', async () => {
    const waits = [];
    await bhav.catchUp({
      newest: '2026-11-25', now: new Date('2026-12-02T14:00:00Z'),
      fetchCsv: async () => { throw httpError(404); }, upsert: async () => {},
      sleep: async (ms) => { waits.push(ms); }, log: quiet,
    });
    assert.equal(waits.length, 4, 'five dates, four gaps');
    assert.ok(waits.every(ms => ms >= 2000));
  });

  test('logs under the Bhavcopy label, not the 52-week one', async () => {
    const lines = [];
    await bhav.catchUp({
      newest: '2026-12-01', now: new Date('2026-12-02T14:00:00Z'),
      fetchCsv: async () => { throw httpError(404); }, upsert: async () => {},
      sleep: noSleep, log: (s) => lines.push(s),
    });
    assert.ok(lines.length && lines.every(s => s.startsWith('[Bhavcopy]')), lines.join('\n'));
  });
});

describe('syncEach (explicit dates and N-day backfill)', () => {
  test('tries every date, counting synced, missing and errors', async () => {
    const r = await bhav.syncEach(['2026-07-03', '2026-07-04', '2026-07-06'], {
      fetchCsv: async (d) => { if (d === '2026-07-04') throw httpError(404); if (d === '2026-07-06') throw httpError(403); return csvFor('03-Jul-2026'); },
      upsert: async () => {}, sleep: noSleep, log: quiet,
    });
    assert.deepEqual(r, { ok: 1, missing: 1, errors: 1 });
  });

  test('the backfill gives up after maxErrors', async () => {
    let asked = 0;
    const r = await bhav.syncEach(['a', 'b', 'c', 'd'], {
      fetchCsv: async () => { asked++; throw httpError(500); }, upsert: async () => {}, sleep: noSleep, log: quiet, maxErrors: 2,
    });
    assert.equal(asked, 2);
    assert.equal(r.errors, 2);
  });
});
