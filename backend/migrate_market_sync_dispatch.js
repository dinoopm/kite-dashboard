// Run once: node migrate_market_sync_dispatch.js
//
// Supabase's pg_cron starts the Market Data Sync workflow at 19:00 and 20:00
// IST on weekdays, because GitHub's own schedule for it had drifted to 11–21 h
// late by December 2026 (marketSyncDispatch.js has the account). Prints the
// SQL for the Supabase SQL editor, then reads back what pg_cron has done.
//
// Before the SQL, two things only the account owner can do:
//
//   1. A GitHub fine-grained personal access token. github.com → Settings →
//      Developer settings → Fine-grained tokens → Generate new token.
//      Repository access: only dinoopm/kite-dashboard.
//      Permissions: Actions → Read and write. Nothing else.
//      Its expiry is when the dispatch stops; the status page says so the
//      first evening after (job "Market Data Sync dispatch").
//
//   2. That token in Supabase Vault, named exactly `github_market_sync_dispatch`:
//      Supabase dashboard → Integrations → Vault → Add new secret. Prefer the
//      form to `select vault.create_secret(...)`: the SQL editor keeps every
//      query it ran, token included. To replace it later, edit the secret in
//      the same screen; nothing else changes.
//
// Why each piece is the way it is:
//
//   · `http`, not `pg_net`. pg_net is asynchronous and keeps responses for six
//     hours; a 401 at 19:00 would be gone by the morning. `http` answers inside
//     the call, so a non-2xx raises, and pg_cron files the job as `failed` with
//     GitHub's answer in cron.job_run_details, which keeps it.
//   · The dispatcher lives in schema `ops`, which PostgREST does not serve, so
//     nobody can start workflows through the API with the anon key.
//   · market_sync_dispatch_status() is in `public` so the gateway can call it
//     over rpc, and only service_role may execute it.
//
// Re-running the SQL is safe: `create or replace`, and cron.schedule with a
// job name updates that job instead of adding a second one.
// .env loads in main(), so the test can read SQL without picking up credentials.
const D = require('./marketSyncDispatch');

const SQL = `
-- 1. Extensions (also under Database → Extensions in the dashboard)
create extension if not exists pg_cron with schema pg_catalog;
grant usage on schema cron to postgres;
grant all privileges on all tables in schema cron to postgres;
create extension if not exists http with schema extensions;

-- 2. The dispatcher: one POST to GitHub; anything but 2xx raises, so pg_cron
--    records the failure with GitHub's reason.
create schema if not exists ops;
revoke all on schema ops from public;

create or replace function ops.dispatch_market_data_sync()
returns void
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  token text;
  res extensions.http_response;
begin
  select decrypted_secret into token
    from vault.decrypted_secrets where name = '${D.VAULT_SECRET}';
  if token is null then
    raise exception 'no Vault secret named ${D.VAULT_SECRET}';
  end if;
  res := extensions.http((
    'POST',
    'https://api.github.com/repos/${D.REPO}/actions/workflows/${D.WORKFLOW_FILE}/dispatches',
    array[
      extensions.http_header('Authorization', 'Bearer ' || token),
      extensions.http_header('Accept', 'application/vnd.github+json'),
      extensions.http_header('X-GitHub-Api-Version', '2022-11-28'),
      extensions.http_header('User-Agent', 'kite-dashboard-market-sync')
    ],
    'application/json',
    '{"ref":"${D.REF}"}'
  )::extensions.http_request);
  if res.status < 200 or res.status > 299 then
    raise exception 'GitHub answered HTTP %: %', res.status, left(res.content, 300);
  end if;
end;
$fn$;
revoke all on function ops.dispatch_market_data_sync() from public;

-- 3. When: 13:30 and 14:30 UTC = 19:00 and 20:00 IST, Monday to Friday.
select cron.schedule('${D.JOB_NAME}', '${D.SCHEDULE}', 'select ops.dispatch_market_data_sync()');

-- 4. What the gateway reads (marketSyncDispatch.checkDispatch): the job's
--    settings and its newest runs.
create or replace function public.market_sync_dispatch_status()
returns table (jobid bigint, schedule text, active boolean, start_time timestamptz, status text, return_message text)
language sql
stable
security definer
set search_path = ''
as $fn$
  select j.jobid, j.schedule, j.active, d.start_time, d.status, d.return_message
    from cron.job j
    left join cron.job_run_details d on d.jobid = j.jobid
   where j.jobname = '${D.JOB_NAME}'
   order by d.start_time desc nulls last
   limit 5;
$fn$;
revoke all on function public.market_sync_dispatch_status() from public, anon, authenticated;
grant execute on function public.market_sync_dispatch_status() to service_role;
`;

// Run on its own, after the SQL above, to prove the token works. It starts a
// real Market Data Sync run: between 09:00 and 16:00 IST the gainers and
// volume steps refuse a session in progress and that run goes red, so test
// after 16:00 IST. A wrong token raises here, with GitHub's answer.
const TEST_SQL = `select ops.dispatch_market_data_sync();`;

async function main() {
  require('dotenv').config({ path: '../.env' });
  console.log('\n=== Before the SQL: a GitHub token in Supabase Vault (see the top of this file) ===');
  console.log(`    Fine-grained token, only ${D.REPO}, Actions: Read and write.`);
  console.log(`    Vault secret name: ${D.VAULT_SECRET}\n`);
  console.log('=== Run this SQL in your Supabase SQL editor (one-time) ===');
  console.log(SQL);
  console.log('=== Then, after 16:00 IST, this alone, to prove the token (it starts a real run) ===');
  console.log(`\n${TEST_SQL}\n`);
  console.log('===========================================================\n');

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    console.log('SUPABASE_URL / SUPABASE_SERVICE_KEY not set — skipping verification.');
    return;
  }

  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { data, error } = await supabase.rpc('market_sync_dispatch_status');
  if (error) {
    console.log(`❌ market_sync_dispatch_status: ${error.message}`);
    console.log('   → Paste the SQL above into the Supabase SQL editor, then re-run.');
    process.exitCode = 1;
    return;
  }
  const rows = data || [];
  if (!rows.length) {
    console.log(`❌ no pg_cron job named ${D.JOB_NAME} — step 3 of the SQL did not run.`);
    process.exitCode = 1;
    return;
  }
  console.log(`✓ pg_cron job ${D.JOB_NAME}: "${rows[0].schedule}", ${rows[0].active ? 'active' : 'DISABLED'}`);
  const runs = rows.filter(r => r.start_time);
  if (!runs.length) console.log(`   no runs yet; the first is ${D.nextSlot().toISOString().slice(0, 16)}Z`);
  for (const r of runs) console.log(`   ${r.start_time}  ${r.status}${r.status === 'failed' ? `  ${r.return_message}` : ''}`);
  const problem = D.dispatchProblem(rows);
  if (problem) { console.log(`❌ ${problem}`); process.exitCode = 1; }
  console.log('\n   A run that GitHub accepted shows in the Actions tab as "Market Data Sync", event workflow_dispatch.');
}

if (require.main === module) main().catch(err => { console.error(err); process.exit(1); });

module.exports = { SQL, TEST_SQL };
