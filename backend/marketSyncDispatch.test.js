const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const D = require('./marketSyncDispatch');

// 2026-12-14 is a Monday. Slots are 13:30 and 14:30 UTC (19:00 / 20:00 IST).
describe('latestSlot / nextSlot', () => {
  test('a slot counts once it is ten minutes past', () => {
    assert.equal(D.latestSlot(new Date('2026-12-14T13:40:00Z')).toISOString(), '2026-12-14T13:30:00.000Z');
    assert.equal(D.latestSlot(new Date('2026-12-14T13:39:00Z')).toISOString(), '2026-12-11T14:30:00.000Z', 'not yet: Friday\'s 20:00');
    assert.equal(D.latestSlot(new Date('2026-12-14T23:00:00Z')).toISOString(), '2026-12-14T14:30:00.000Z');
  });
  test('weekends have no slots', () => {
    assert.equal(D.latestSlot(new Date('2026-12-13T12:00:00Z')).toISOString(), '2026-12-11T14:30:00.000Z', 'Sunday');
    assert.equal(D.nextSlot(new Date('2026-12-11T15:00:00Z')).toISOString(), '2026-12-14T13:30:00.000Z', 'Friday evening → Monday');
  });
  test('the slots are the schedule', () => {
    const [min, hours, , , days] = D.SCHEDULE.split(' ');
    assert.deepEqual(hours.split(',').map(h => [Number(h), Number(min)]), D.SLOTS_UTC);
    assert.equal(days, '1-5');
  });
});

describe('dispatchProblem', () => {
  const job = { jobid: 7, schedule: D.SCHEDULE, active: true };
  const run = (start_time, status = 'succeeded', return_message = '1 row') => ({ ...job, start_time, status, return_message });
  const now = new Date('2026-12-14T15:00:00Z');

  test('a job that ran both of today\'s slots is fine', () => {
    assert.equal(D.dispatchProblem([run('2026-12-14T14:30:00.2Z'), run('2026-12-14T13:30:00.1Z')], now), null);
  });
  test('a job set up after the last slot, never run yet, is fine', () => {
    assert.equal(D.dispatchProblem([{ ...job, start_time: null, status: null }], now), null);
  });
  test('no job, a disabled job or a different schedule is a problem', () => {
    assert.match(D.dispatchProblem([], now), /no pg_cron job named market-data-sync-dispatch/);
    assert.match(D.dispatchProblem([{ ...run('2026-12-14T14:30:00Z'), active: false }], now), /disabled/);
    assert.match(D.dispatchProblem([{ ...run('2026-12-14T14:30:00Z'), schedule: '0 14 * * *' }], now), /runs on "0 14 \* \* \*"/);
  });
  // The point of the check: an expired token is a 401 at 19:00, and the status
  // page has to say so that evening, not when the feed goes stale a day later.
  test('GitHub refusing the token is a problem, with GitHub\'s reason', () => {
    const p = D.dispatchProblem([run('2026-12-14T14:30:00Z', 'failed', 'ERROR:  GitHub answered HTTP 401: {"message":"Bad credentials"}')], now);
    assert.match(p, /dispatch failed: .*HTTP 401.*Bad credentials/);
  });
  test('a missed slot is a problem once the job has run before', () => {
    assert.match(D.dispatchProblem([run('2026-12-11T14:30:00Z')], now), /no dispatch for the 2026-12-14T14:30Z slot/);
  });
  test('a run that never finished is a problem after ten minutes', () => {
    assert.equal(D.dispatchProblem([run('2026-12-14T14:30:00Z', 'running')], new Date('2026-12-14T14:39:00Z')), null, 'nine minutes in');
    assert.match(D.dispatchProblem([run('2026-12-14T14:30:00Z', 'running')], now), /stuck in "running"/);
  });
});

describe('checkDispatch', () => {
  const rpcReturning = (answer) => ({ rpc: async (name) => { assert.equal(name, 'market_sync_dispatch_status'); return answer; } });
  const now = new Date('2026-12-14T15:00:00Z');

  test('not set up yet is quiet', async () => {
    const r = await D.checkDispatch({ now, supabase: rpcReturning({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.market_sync_dispatch_status' } }) });
    assert.match(r.skipped, /not set up/);
  });
  test('reports the last dispatch', async () => {
    const r = await D.checkDispatch({ now, supabase: rpcReturning({ data: [{ schedule: D.SCHEDULE, active: true, start_time: '2026-12-14T14:30:00Z', status: 'succeeded' }], error: null }) });
    assert.deepEqual(r, { lastDispatch: '2026-12-14T14:30:00Z' });
  });
  test('throws a problem, so the status page goes red', async () => {
    const sb = rpcReturning({ data: [{ schedule: D.SCHEDULE, active: true, start_time: '2026-12-14T14:30:00Z', status: 'failed', return_message: 'GitHub answered HTTP 401' }], error: null });
    await assert.rejects(D.checkDispatch({ now, supabase: sb }), /HTTP 401/);
  });
  test('any other rpc error throws', async () => {
    await assert.rejects(D.checkDispatch({ now, supabase: rpcReturning({ data: null, error: { code: '42501', message: 'permission denied' } }) }), /permission denied/);
  });
});

// The SQL, the workflow file and this module name the same things. A renamed
// workflow or a moved cron slot would otherwise only show up as a 404 in
// cron.job_run_details on the first evening.
describe('the SQL and the workflow agree', () => {
  const { SQL } = require('./migrate_market_sync_dispatch');
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', D.WORKFLOW_FILE), 'utf8');

  test('the dispatched file is Market Data Sync and accepts workflow_dispatch', () => {
    assert.match(workflow, /^name: Market Data Sync$/m);
    assert.match(workflow, /^\s+workflow_dispatch:/m);
  });
  test('the SQL posts to that workflow, on the schedule this module checks', () => {
    assert.ok(SQL.includes(`/repos/${D.REPO}/actions/workflows/${D.WORKFLOW_FILE}/dispatches`));
    assert.ok(SQL.includes(`cron.schedule('${D.JOB_NAME}', '${D.SCHEDULE}'`));
    assert.ok(SQL.includes(`name = '${D.VAULT_SECRET}'`));
    assert.ok(SQL.includes(`{"ref":"${D.REF}"}`));
  });
  // While the workflow keeps GitHub's own schedule as well, the two must name
  // the same slots. Once dispatched runs are proven and that schedule (now a
  // run 11-21 h late that goes red inside the next session) is removed, there
  // is nothing left to compare.
  test('the dispatch slots are the workflow\'s own cron slots, while it has any', () => {
    const m = workflow.match(/cron:\s*'([^']+)'/);
    if (m) assert.equal(m[1], D.SCHEDULE);
  });
  // Anyone with the anon key can call what PostgREST serves.
  test('the dispatcher is not in an API-served schema, and the status function is service_role only', () => {
    assert.match(SQL, /create or replace function ops\.dispatch_market_data_sync\(\)/);
    assert.match(SQL, /revoke all on function public\.market_sync_dispatch_status\(\) from public, anon, authenticated;/);
    assert.match(SQL, /grant execute on function public\.market_sync_dispatch_status\(\) to service_role;/);
  });
});
