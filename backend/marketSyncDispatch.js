// ─── Who starts the Market Data Sync workflow, and is it still doing it ──────
//
// GitHub's own `schedule:` trigger for that workflow became useless in late
// 2026. It never dropped a day outright; it started each run later and later,
// for every workflow in the repo alike — about 3.5 h after the 19:00 IST cron in
// September, 6–9 h in November, and 11–21 h by December, when most runs began
// after the next session had opened. The picks snapshot and the live-analysis
// scrapers then refuse, correctly, and the day is lost (8, 9, 10 and 14 Dec;
// ACKNOWLEDGED_GAPS in dataHealth.js).
//
// A workflow_dispatch run starts within a minute or two, so Supabase's pg_cron
// asks GitHub to start the workflow at the slots below, with a token kept in
// Supabase Vault. migrate_market_sync_dispatch.js holds the SQL. The function
// it installs raises on any answer but 2xx, so a revoked or expired token is a
// `failed` row in cron.job_run_details, with GitHub's reason in it.
//
// Nothing reads cron.job_run_details on its own, so the gateway does, every
// tick (checkDispatch, reported as the `dispatch` job in systemStatus). An
// expired token would otherwise put this back to GitHub's lag without a word —
// the gap would surface a day later, as a stale feed, once the day was lost.
//
// Pure apart from checkDispatch's one rpc, so the rules are tested with a
// fixed clock.

const REPO = 'dinoopm/kite-dashboard';
const WORKFLOW_FILE = 'fii_dii_sync.yml';   // name: Market Data Sync
const REF = 'main';
const JOB_NAME = 'market-data-sync-dispatch';
const VAULT_SECRET = 'github_market_sync_dispatch';
// 13:30 and 14:30 UTC are 19:00 and 20:00 IST, Monday to Friday: the slots the
// workflow's own cron had, the second one for a bhavcopy published late. The
// workflow has no `schedule:` of its own any more (removed 2026-12-15, once the
// first evening of dispatched runs started on the minute).
// pg_cron on Supabase runs in UTC, and IST has no daylight saving.
const SLOTS_UTC = [[13, 30], [14, 30]];
const SCHEDULE = '30 13,14 * * 1-5';

// pg_cron starts a job within seconds of its minute; a slot counts as missed
// once it is this long past with no run.
const SLOT_GRACE_MS = 10 * 60 * 1000;
// A run still `starting`/`running` after this long is stuck, not slow. The
// whole job is one HTTP call with a 5 s timeout.
const STUCK_AFTER_MS = 10 * 60 * 1000;

const isWeekdayUtc = (d) => d.getUTCDay() >= 1 && d.getUTCDay() <= 5;

/** The newest slot at least SLOT_GRACE_MS before `now`. */
function latestSlot(now = new Date()) {
  const cutoff = now.getTime() - SLOT_GRACE_MS;
  for (let back = 0; back < 8; back++) {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - back));
    if (!isWeekdayUtc(day)) continue;
    for (const [h, m] of [...SLOTS_UTC].reverse()) {
      const t = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, m);
      if (t <= cutoff) return new Date(t);
    }
  }
  return null;
}

/** The first slot after `now`. */
function nextSlot(now = new Date()) {
  for (let ahead = 0; ahead < 8; ahead++) {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ahead));
    if (!isWeekdayUtc(day)) continue;
    for (const [h, m] of SLOTS_UTC) {
      const t = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, m);
      if (t > now.getTime()) return new Date(t);
    }
  }
  return null;
}

/**
 * What is wrong with the dispatch, or null. `rows` is market_sync_dispatch_status():
 * the job's settings on every row, its newest runs first (start_time null on
 * the one row of a job that has never run).
 *
 * A job that has never run is not a problem: right after setup the newest slot
 * is before the job existed. Once it has run, every slot after must have a run.
 */
function dispatchProblem(rows, now = new Date()) {
  if (!rows || !rows.length) return `there is no pg_cron job named ${JOB_NAME}; run the cron.schedule step of migrate_market_sync_dispatch.js`;
  const { active, schedule } = rows[0];
  if (active === false) return `the pg_cron job ${JOB_NAME} is disabled (cron.alter_job ... active := true)`;
  if (schedule !== SCHEDULE) return `the pg_cron job ${JOB_NAME} runs on "${schedule}" but this check expects "${SCHEDULE}"; change SCHEDULE in marketSyncDispatch.js along with it`;
  const last = rows.find(r => r.start_time);
  if (!last) return null;
  const started = Date.parse(last.start_time);
  const slot = latestSlot(now);
  if (slot && started < slot.getTime() - 60 * 1000) {
    return `no dispatch for the ${slot.toISOString().slice(0, 16)}Z slot; the last was ${last.start_time} (pg_cron not running the job?)`;
  }
  if (last.status === 'failed') return `the ${last.start_time} dispatch failed: ${last.return_message || 'no message'}`;
  if (last.status !== 'succeeded' && now.getTime() - started > STUCK_AFTER_MS) {
    return `the ${last.start_time} dispatch is stuck in "${last.status}"`;
  }
  return null;
}

/**
 * The gateway's check (dailyJobs `dispatch`). Not set up yet reads as skipped,
 * so the status page stays quiet until the SQL has been run; after that, any
 * problem throws and goes red like any other job.
 */
async function checkDispatch({ supabase, now = new Date() }) {
  const { data, error } = await supabase.rpc('market_sync_dispatch_status');
  if (error) {
    if (error.code === 'PGRST202' || /could not find the function/i.test(error.message || '')) {
      return { skipped: 'not set up (node migrate_market_sync_dispatch.js)' };
    }
    throw new Error(`market_sync_dispatch_status: ${error.message}`);
  }
  const rows = data || [];
  const problem = dispatchProblem(rows, now);
  if (problem) throw new Error(problem);
  const last = rows.find(r => r.start_time);
  if (!last) return { skipped: `scheduled, not run yet; first at ${nextSlot(now)?.toISOString().slice(0, 16)}Z` };
  return { lastDispatch: last.start_time };
}

module.exports = {
  REPO, WORKFLOW_FILE, REF, JOB_NAME, VAULT_SECRET, SLOTS_UTC, SCHEDULE,
  latestSlot, nextSlot, dispatchProblem, checkDispatch,
};
