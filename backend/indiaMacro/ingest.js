const path = require('node:path');
const { createStore } = require('./store');
const { createSources } = require('./sources');
const { createIndiaMacroService } = require('./service');

// Whether one series' result turns the run red. A red run is not just a GitHub
// email: systemStatus reads the latest scheduled run, so it also raises the
// banner on every page and alerts.js sends a notification. It has to mean that
// someone needs to act.
//
// On 6 Dec 2026 cga.nic.in did not answer for the minute this job spent on
// it. Nothing was lost — the fiscal series is monthly, the last good release
// stayed on the dashboard marked as a failed update, and the other five
// series were stored — but the run went red after weeks of clean runs and every
// alarm went off. That is the alarm that stops being read. So a host that was
// unreachable or overloaded (sources.js marks those `transient`) on the first
// failure in a row is a warning, the same rule systemStatus applies to the
// daily jobs. A second failure in a row is an alarm; so is anything that needs
// a code change — a changed page layout, a value that fails validation, a
// TLS error — and any series that did not reach shared storage.
// `failures` counts consecutive failed checks from the shared state, so the
// gateway's own retries count too.
function verdict(r) {
  if (r.skipped) return 'ok';
  if (r.persistence !== 'shared') return 'fail';
  if (!r.error) return 'ok';
  return r.transient && r.failures === 1 ? 'warn' : 'fail';
}

// Annotations surface on the run page without failing it. Escaping per the
// workflow-command spec, so a message cannot end the command early.
function annotate(level, title, message) {
  if (process.env.GITHUB_ACTIONS !== 'true') return console.warn(`[india-macro] ${level}: ${title} — ${message}`);
  const esc = s => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.log(`::${level} title=${esc(title).replace(/:/g, '%3A').replace(/,/g, '%2C')}::${esc(message)}`);
}

async function main() {
  require('dotenv').config({ path: path.resolve(__dirname, '../../.env'), quiet: true });
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) throw new Error('Shared India macro sync requires SUPABASE_URL and SUPABASE_SERVICE_KEY');
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(15000) }) } });
  const service = createIndiaMacroService({ store: createStore({ supabase }), sources: createSources() });
  const result = await service.sync({ force: process.argv.includes('--force') });
  console.log(JSON.stringify(result.results, null, 2));
  let failed = false;
  for (const r of result.results) {
    const v = verdict(r);
    if (v === 'warn') annotate('warning', `India macro: ${r.key}`, `${r.error}. First failed check in a row; the last good release is kept and the next run retries. A second failure in a row fails this job.`);
    if (v === 'fail') {
      failed = true;
      annotate('error', `India macro: ${r.key}`, r.persistence !== 'shared' ? `Not stored in shared storage (${r.persistence}).` : `${r.error}${r.failures > 1 ? ` (${r.failures} failed checks in a row)` : ''}.`);
    }
  }
  if (failed) process.exitCode = 1;
}
if (require.main === module) main().catch(e => { console.error('[india-macro]', e.message); process.exitCode = 1; });
module.exports = { main, verdict };
