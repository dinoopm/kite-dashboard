// ─── Indian picks snapshot, runnable anywhere (GitHub Actions) ───────────────
//
// The daily picks snapshot used to be written only by the gateway's timer, on
// the laptop. On 2026-11-20 the laptop slept with its lid shut all day; the
// 19 Nov snapshot was never written, and by the time it woke, 20 Nov had
// traded, so a snapshot made then would no longer be "written before the
// outcome" — the day was lost for good (CLAUDE.md, ACKNOWLEDGED_GAPS).
//
// This runs the same snapshot as a step in the Market Data Sync workflow,
// right after the Bhavcopy scraper, so day D's snapshot is written the evening
// D's prices land, whether or not the laptop is awake. Completion is decided by
// the table, so whichever of this and the gateway's job runs second finds the
// day done and does nothing. Since GitHub started running this workflow after
// the next session had opened (9, 10 and 14 Dec 2026 were refused here), the
// gateway also fetches bhavcopy itself (runArchiveSync in dailyJobs.js) and is
// usually first on an evening the laptop is awake; this step covers the
// evenings it is not.
//
// Inputs match what the gateway uses when it runs the morning after (D+1):
// `to` is D, `from` is 30 days before D+1. Only Supabase is read — the engine
// needs no Kite session, Yahoo or LLM for this.
//
//   node backend/scripts/snapshotPicks.js            write it if due
//   node backend/scripts/snapshotPicks.js --dry-run  compute and print, write nothing

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });

const DRY = process.argv.includes('--dry-run');

/** The factor window for prices up to `bhavLast` — the gateway's, shared. */
function windowFor(bhavLast) {
  return require('../dailyJobs').picksWindow(bhavLast);
}

async function main() {
  const { picksSnapshotDue, snapshotWriteProblem } = require('../dailyJobs');
  const state = await picksSnapshotDue();
  console.log(`bhavcopy at ${state.bhavLast}, last snapshot ${state.snapLast} — ${state.due ? 'due' : 'already current'}`);
  if (!state.due && !DRY) return { skipped: 'already current', ...state };
  if (!state.bhavLast) throw new Error('no bhavcopy rows at all');
  // A late GitHub run is the case this exists for: the 30 Nov slot ran at
  // 09:32 IST on 1 Dec, inside the next session. Thrown, so the step goes red
  // — the day is lost, and a green run would hide that. See dailyJobs.
  const late = snapshotWriteProblem({ bhavLast: state.bhavLast });
  if (late && !DRY) throw new Error(late);
  const { buildFactorUniverse, saveDailySnapshot } = require('../picks/engine');
  const universe = await buildFactorUniverse(windowFor(state.bhavLast));
  const wrong = snapshotWriteProblem({ bhavLast: state.bhavLast, snapDate: universe.period?.fiftyTwoSnapshotDate || null });
  if (wrong && !DRY) throw new Error(wrong);
  if (DRY) {
    if (late || wrong) console.log(`dry run: a real run would refuse — ${late || wrong}`);
    const { rankUniverse } = require('../picks/engine');
    const top = rankUniverse(universe.stocks).slice(0, 25);
    const snapDate = universe.period?.fiftyTwoSnapshotDate || universe.period?.to;
    console.log(`dry run: would snapshot ${snapDate}: ${top.map(r => r.symbol).join(' ')}`);
    return { dryRun: true, snapDate, symbols: top.map(r => r.symbol) };
  }
  const r = await saveDailySnapshot(universe);
  console.log(`✅ picks snapshot ${r.snapDate}: ${r.saved} rows`);
  return r;
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch(e => { console.error('❌ picks snapshot failed:', e.message); process.exit(1); });
}

module.exports = { windowFor, main };
