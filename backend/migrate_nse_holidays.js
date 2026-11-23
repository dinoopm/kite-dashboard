// Run once: node migrate_nse_holidays.js
//
// The exchange's published trading holidays, one row per (segment, date).
//
// Stored rather than hardcoded because a holiday list is the kind of constant
// that rots: NSE publishes one calendar year at a time, several dates move with
// the lunar calendar, and the exchange adds closures mid-year. A list checked
// into the repo would be correct on the day it was written and quietly wrong
// from the next December onwards, with nothing in the UI to show it.
//
// `segment` is part of the key because NSE's calendars genuinely differ — the
// currency and commodity desks keep their own closures. The dashboard reads CM
// (cash equities); the column means a later FO reader cannot accidentally be
// served the equity list.
//
// `fetched_at` is what lets the UI say how old the answer is. A calendar is
// only as trustworthy as its last refresh, and a reader that cannot tell a
// list pulled this morning from one pulled last year cannot judge it.
//
// Supabase's JS client can't run DDL, so this prints the CREATE TABLE for the
// SQL editor and then verifies the table is reachable.
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { createClient } = require('@supabase/supabase-js');

const DDL = `
-- NSE published trading holidays, one row per segment per date
create table if not exists nse_holidays (
  segment      text not null default 'CM',
  holiday_date date not null,
  description  text not null,
  week_day     text,
  fetched_at   timestamptz not null default now(),
  primary key (segment, holiday_date)
);
create index if not exists nse_holidays_date_idx on nse_holidays (holiday_date);
`;

async function main() {
  console.log('\n=== Run this SQL in your Supabase SQL editor (one-time) ===');
  console.log(DDL);
  console.log('===========================================================\n');

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    console.log('SUPABASE_URL / SUPABASE_SERVICE_KEY not set — skipping verification.');
    return;
  }

  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { error } = await supabase.from('nse_holidays').select('holiday_date').limit(1);
  if (error) {
    console.log(`❌ nse_holidays: NOT reachable — ${error.message}`);
    console.log('   → Paste the SQL above into the Supabase SQL editor, then re-run.');
    process.exitCode = 1;
  } else {
    console.log('✓ nse_holidays: reachable');
    console.log('   → Populate it with: node scraper/nse_holidays.js');
  }
}

main().catch(err => { console.error(err); process.exit(1); });
