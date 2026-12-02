const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test-key';
const { snapshotIsDue } = require('./dailyJobs');

describe('snapshotIsDue', () => {
  test('is due when prices are newer than the last snapshot', () => {
    assert.equal(snapshotIsDue('2026-07-24', '2026-07-23'), true);
  });

  test('is not due once the snapshot has caught up', () => {
    assert.equal(snapshotIsDue('2026-07-24', '2026-07-24'), false);
  });

  // Bhavcopy is the trigger rather than the clock, so weekends and holidays
  // need no special handling: no new prices means no new snapshot is owed.
  test('is not due on a day with no new prices', () => {
    assert.equal(snapshotIsDue('2026-07-24', '2026-07-24'), false, 'Saturday: bhavcopy still Friday');
  });

  test('is due when nothing has ever been snapshotted', () => {
    assert.equal(snapshotIsDue('2026-07-24', null), true);
  });

  test('is not due when there are no prices at all', () => {
    assert.equal(snapshotIsDue(null, null), false);
    assert.equal(snapshotIsDue(null, '2026-07-24'), false);
  });

  // The old code set "tried today" before knowing the write worked, so one
  // failure lost the day. Being due is a function of stored state only, which
  // is what makes the retry on the next tick actually retry.
  test('stays due after a failed attempt, since nothing was written', () => {
    const before = snapshotIsDue('2026-07-24', '2026-07-23');
    const afterFailedRun = snapshotIsDue('2026-07-24', '2026-07-23');
    assert.equal(before, true);
    assert.equal(afterFailedRun, true);
  });
});

const { picksWindow, snapshotWriteProblem } = require('./dailyJobs');

describe('picksWindow', () => {
  // Built from the prices' date, not the clock. The gateway's old
  // isoMinus(30)..isoMinus(1) gave D−1's window when run the evening of D.
  test('ends on the newest bhavcopy session', () => {
    assert.deepEqual(picksWindow('2026-11-30'), { from: '2026-11-01', to: '2026-11-30' });
  });
});

describe('snapshotWriteProblem', () => {
  const EVENING = new Date('2026-11-30T13:30:00Z');      // 19:00 IST on 30 Nov
  const LATE_RUN = new Date('2026-12-01T04:03:00Z');     // 09:33 IST on 1 Dec

  test('the scheduled evening run with matching dates may write', () => {
    assert.equal(snapshotWriteProblem({ bhavLast: '2026-11-30', now: EVENING }), null);
    assert.equal(snapshotWriteProblem({ bhavLast: '2026-11-30', snapDate: '2026-11-30', now: EVENING }), null);
    assert.equal(snapshotWriteProblem({ bhavLast: '2026-11-30', snapDate: '2026-11-30', now: new Date('2026-11-30T23:00:00Z') }), null, '04:30 IST next morning');
  });

  // The 30 Nov slot ran at 09:33 IST on 1 Dec. Its snapshot would have been
  // written inside the session whose returns it is scored on.
  test('refuses once the next session has begun', () => {
    assert.match(snapshotWriteProblem({ bhavLast: '2026-11-30', now: LATE_RUN }), /session after 2026-11-30 has begun/);
  });

  // What actually happened: with no 30 Nov 52-week file the snapshot dated
  // itself 27 Nov and was upserted over the snapshot already recorded for it.
  test('refuses a snapshot dated by an older 52-week file', () => {
    assert.match(snapshotWriteProblem({ bhavLast: '2026-11-30', snapDate: '2026-11-27', now: EVENING }), /file 2026-11-30's ranking under 2026-11-27/);
    assert.match(snapshotWriteProblem({ bhavLast: '2026-11-30', snapDate: null, now: EVENING }), /missing/);
  });

  test('refuses with no prices at all', () => {
    assert.equal(snapshotWriteProblem({ bhavLast: null, now: EVENING }), 'no bhavcopy rows at all');
  });
});

const { usSnapshotDue } = require('./dailyJobs');

describe('usSnapshotDue', () => {
  test('due once the SPY session has closed and nothing is recorded for it', () => {
    assert.equal(usSnapshotDue('2026-09-03', '2026-09-02', new Date('2026-09-03T22:30:00Z')), true);
  });
  test('not due while the session is still open', () => {
    assert.equal(usSnapshotDue('2026-09-03', '2026-09-02', new Date('2026-09-03T18:00:00Z')), false);
  });
  // 16:00 EST is 21:00 UTC exactly, so a 21:00 cutoff would fire at the bell
  // with no room for the closing auction to settle.
  test('does not fire at the winter closing bell itself', () => {
    assert.equal(usSnapshotDue('2026-01-14', '2026-01-13', new Date('2026-01-14T21:00:00Z')), false);
    assert.equal(usSnapshotDue('2026-01-14', '2026-01-13', new Date('2026-01-14T22:00:00Z')), true);
  });
  test('a bar from a previous day is closed regardless of the clock', () => {
    assert.equal(usSnapshotDue('2026-09-02', '2026-09-01', new Date('2026-09-03T10:00:00Z')), true);
  });
  test('not due when already recorded', () => {
    assert.equal(usSnapshotDue('2026-09-03', '2026-09-03', new Date('2026-09-03T23:00:00Z')), false);
  });
  test('not due with no SPY bar', () => {
    assert.equal(usSnapshotDue(null, null), false);
  });
});

const { macroRecordDue } = require('./dailyJobs');

// The bug this guards: the macro block used to decide "already done today" from
// the snapshot row and then skip the INGEST as well. The snapshot is written a
// few minutes after 00:00 UTC; the jobs report lands at 12:30 UTC. So on
// 2026-09-04 the panel showed July payrolls all day, and would have until the
// next midnight, with FRED already serving August.
describe('macroRecordDue', () => {
  const scored = ['PAYEMS', 'CPILFESL'];
  const nothing = [{ seriesId: 'PAYEMS', inserted: 0, revised: 0, skipped: 30 }];

  test('due when nothing is recorded for today', () => {
    assert.equal(macroRecordDue(false, nothing, scored).due, true);
  });

  test('not due when today is recorded and the ingest changed nothing', () => {
    assert.equal(macroRecordDue(true, nothing, scored).due, false);
  });

  // The whole point: a release landing after the snapshot must re-record it.
  test('due again when a scored series gains an observation', () => {
    const r = macroRecordDue(true, [{ seriesId: 'PAYEMS', inserted: 1, revised: 0, skipped: 29 }], scored);
    assert.equal(r.due, true);
    assert.deepEqual(r.changed, ['PAYEMS']);
  });

  test('due again on a revision, since revisions move the score too', () => {
    assert.equal(macroRecordDue(true, [{ seriesId: 'PAYEMS', inserted: 0, revised: 2 }], scored).due, true);
  });

  // MICH and the financial series are carried for context and are deliberately
  // not inputs to the composite, so they must not trigger a re-record.
  test('an unscored series changing does not re-record', () => {
    const r = macroRecordDue(true, [{ seriesId: 'MICH', inserted: 1, revised: 0 }], scored);
    assert.equal(r.due, false);
    assert.deepEqual(r.changed, []);
  });

  test('survives an ingest that returned no results at all', () => {
    assert.equal(macroRecordDue(true, [], scored).due, false);
    assert.equal(macroRecordDue(false, [], scored).due, true);
    assert.equal(macroRecordDue(true, null, scored).due, false);
  });
});

describe('regimeRecordDue', () => {
  const { regimeRecordDue } = require('./dailyJobs');
  test('never reads the regime while the US session is open or settling', () => {
    for (const t of ['2026-11-13T13:00:00Z', '2026-11-13T16:30:00Z', '2026-11-13T21:59:00Z']) {
      assert.equal(regimeRecordDue(new Date(t)).due, false, t);
    }
  });
  test('reads it after the close and overnight', () => {
    assert.equal(regimeRecordDue(new Date('2026-11-13T22:00:00Z')).due, true);
    assert.equal(regimeRecordDue(new Date('2026-11-14T03:00:00Z')).due, true);
  });
  test('does not refetch all night after a successful pass', () => {
    const last = { at: Date.parse('2026-11-13T22:05:00Z'), sessionDate: '2026-11-13' };
    assert.equal(regimeRecordDue(new Date('2026-11-14T02:00:00Z'), last).due, false);
    assert.equal(regimeRecordDue(new Date('2026-11-16T22:05:00Z'), last).due, true);
  });
});

describe('rrgRecordDue', () => {
  const { rrgRecordDue } = require('./dailyJobs');
  test('the window opens at the Friday close in New York', () => {
    assert.equal(rrgRecordDue(new Date('2026-11-13T21:00:00Z')).week, '2026-11-06'); // still trading: last week, long past
    const open = rrgRecordDue(new Date('2026-11-13T21:30:00Z'));
    assert.deepEqual([open.due, open.week], [true, '2026-11-13']);
  });
  test('stays open over the weekend and shuts at Monday 13:30 UTC', () => {
    assert.equal(rrgRecordDue(new Date('2026-11-15T23:00:00Z')).due, true);
    assert.equal(rrgRecordDue(new Date('2026-11-16T13:29:00Z')).due, true);
    const late = rrgRecordDue(new Date('2026-11-16T13:30:00Z'));
    assert.equal(late.due, false);
    assert.match(late.reason, /left to the reconstruction/);
  });
  test('a handled week is not fetched again', () => {
    assert.equal(rrgRecordDue(new Date('2026-11-15T23:00:00Z'), '2026-11-13').due, false);
  });
});

describe('logOutcomes', () => {
  test('each job leaves an outcome the status page can read, and the tick is recorded', () => {
    const fs = require('fs'); const os = require('os'); const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-health-'));
    const saved = process.env.HEALTH_LOG_DIR;
    process.env.HEALTH_LOG_DIR = dir;
    delete require.cache[require.resolve('./healthLog')];
    try {
      const { logOutcomes, jobSummary } = require('./dailyJobs');
      logOutcomes({ ranAt: '2026-11-19T22:00:00Z', picks: { saved: 25, snapDate: '2026-11-19' }, macro: { error: 'FRED 503' }, usPicks: { skipped: 'not due' }, trades: null });
      const read = (n) => JSON.parse(fs.readFileSync(path.join(dir, `${n}.json`), 'utf8'));
      assert.equal(read('job-picks').lastOk, true);
      assert.equal(read('job-picks').lastDetail, 'saved 25, snapDate 2026-11-19');
      assert.deepEqual([read('job-macro').lastOk, read('job-macro').lastError], [false, 'FRED 503']);
      assert.equal(read('job-usPicks').lastDetail, 'skipped: not due');
      assert.equal(fs.existsSync(path.join(dir, 'job-trades.json')), false);
      assert.equal(read('tick-daily-jobs').ranAt, '2026-11-19T22:00:00Z');
      assert.equal(jobSummary({ verdict: 'NEUTRAL', sessionDate: '2026-11-19' }), 'verdict NEUTRAL, sessionDate 2026-11-19');
    } finally {
      process.env.HEALTH_LOG_DIR = saved;
      delete require.cache[require.resolve('./healthLog')];
    }
  });
});

describe('fiiDiiSyncDue', () => {
  const { fiiDiiSyncDue } = require('./dailyJobs');
  // 2026-12-01 is a Tuesday; NSE's FII/DII endpoint serves one session at a
  // time, so the question is only ever "does the table have the newest one?"
  test('is due through the next session while the previous one is missing', () => {
    // 12-01 never landed. All of 12-02 until NSE publishes that evening, the
    // endpoint still serves 12-01 — the day this job exists to save.
    for (const t of ['2026-12-02T02:00:00Z', '2026-12-02T09:30:00Z', '2026-12-02T12:00:00Z']) {
      const d = fiiDiiSyncDue(new Date(t), '2026-11-30');
      assert.deepEqual([d.due, d.newest], [true, '2026-12-01'], t);
    }
  });
  test('is not due once the table has the newest session NSE could have posted', () => {
    assert.equal(fiiDiiSyncDue(new Date('2026-12-02T09:30:00Z'), '2026-12-01').due, false);
    assert.equal(fiiDiiSyncDue(new Date('2026-12-05T09:30:00Z'), '2026-12-04').due, false, 'Saturday: Friday is the newest');
  });
  test('the evening of a session makes that session due', () => {
    assert.equal(fiiDiiSyncDue(new Date('2026-12-02T12:29:00Z'), '2026-12-01').due, false, '17:59 IST');
    assert.equal(fiiDiiSyncDue(new Date('2026-12-02T12:30:00Z'), '2026-12-01').due, true, '18:00 IST');
  });
  // A holiday or a late publication: NSE keeps serving the session the table
  // already has. Ask again hourly, not on every 30-minute tick.
  test('after NSE answered with nothing new, waits an hour before asking again', () => {
    const last = { at: Date.parse('2026-12-02T13:00:00Z'), newest: '2026-12-02', served: '2026-12-01' };
    assert.equal(fiiDiiSyncDue(new Date('2026-12-02T13:30:00Z'), '2026-12-01', last).due, false);
    assert.equal(fiiDiiSyncDue(new Date('2026-12-02T14:00:00Z'), '2026-12-01', last).due, true);
    // A new newest session is a new question, whatever the clock says.
    assert.equal(fiiDiiSyncDue(new Date('2026-12-03T12:30:00Z'), '2026-12-01', { ...last, at: Date.parse('2026-12-03T12:20:00Z') }).due, true);
  });
  test('an empty table is due', () => {
    assert.equal(fiiDiiSyncDue(new Date('2026-12-02T09:30:00Z'), null).due, true);
  });
});
