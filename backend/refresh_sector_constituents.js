// Refresh sector_constituents from NSE's current published lists.
//
//   node refresh_sector_constituents.js            dry run: print what changed
//   node refresh_sector_constituents.js --apply    and write it
//   node refresh_sector_constituents.js --apply --force   also write a sector
//                                                  whose list shrank sharply
//
// Why this exists. The table was filled by pasting each index's list into
// migrate_sector_constituents.js (19 sectors) and the two add_*_sector.js
// scripts, and nothing ever refreshed it. NSE reconstitutes its sector indices
// twice a year (changes take effect at the end of March and September), so a
// pasted list is right the day it is pasted and drifts from then on. Checked
// against niftyindices.com on 2027-01-01, 14 of the 21 lists were stale: 21
// stocks missing and 18 still listed that the index had dropped. Every sector
// page's Stocks tab, the sector breadth panels and the picks engine's
// stock-to-sector mapping read this table.
//
// So this fetches the lists when it runs instead of carrying a copy, and is
// meant to be re-run after each reconstitution (April and October).
//
// Safety, because a bad run must never empty a sector that worked:
//   · a sector whose download fails, or whose file does not parse, is skipped
//     and reported. The run exits non-zero so it cannot be mistaken for a clean
//     one.
//   · a list that shrank below half its current size is skipped unless --force:
//     that is a truncated download far more often than a real reconstitution.
//   · new rows are inserted BEFORE the old ones are deleted, by id. If the
//     insert fails nothing has changed; if the delete fails the sector briefly
//     holds both lists, and re-running cleans it up. Delete-then-insert, which
//     the seed scripts do, leaves an empty sector on a failed insert.
//   · unchanged sectors are not touched. A sector listed in SECTOR_SOURCES but
//     missing from the table is added.
//
// Running migrate_sector_constituents.js again would restore its 2026 seed
// over the top of this: run this straight after it if you ever do.
//
// The server caches each sector's list for 30 minutes
// (SECTOR_CONSTITUENTS_TTL in server.js). Restart the backend after --apply,
// or the old list shows until the cache expires.

const SOURCE_HOSTS = [
  'https://www.niftyindices.com/IndexConstituent/',
  // The same files, also served from NSE's archive: the fallback when
  // niftyindices.com refuses or times out.
  'https://nsearchives.nseindia.com/content/indices/',
];

// sector_key (the Kite tradingsymbol the app uses) → NSE's constituent file.
// A sector added to the table belongs here too, or this cannot refresh it.
const SECTOR_SOURCES = {
  'NSE:NIFTY AUTO': 'ind_niftyautolist.csv',
  'NSE:NIFTY BANK': 'ind_niftybanklist.csv',
  'NSE:NIFTY CAPITAL GOODS': 'ind_niftycapitalgoods_list.csv',
  'NSE:NIFTY CHEMICALS': 'ind_niftychemicals_list.csv',
  'NSE:NIFTY COMMODITIES': 'ind_niftycommoditieslist.csv',
  'NSE:NIFTY CONSR DURBL': 'ind_niftyconsumerdurableslist.csv',
  'NSE:NIFTY ENERGY': 'ind_niftyenergylist.csv',
  'NSE:NIFTY FIN SERVICE': 'ind_niftyfinancelist.csv',
  'NSE:NIFTY FMCG': 'ind_niftyfmcglist.csv',
  'NSE:NIFTY HEALTHCARE': 'ind_niftyhealthcarelist.csv',
  'NSE:NIFTY IND DEFENCE': 'ind_niftyindiadefence_list.csv',
  'NSE:NIFTY INDIA MFG': 'ind_niftyindiamanufacturing_list.csv',
  'NSE:NIFTY INFRA': 'ind_niftyinfralist.csv',
  'NSE:NIFTY IT': 'ind_niftyitlist.csv',
  'NSE:NIFTY MEDIA': 'ind_niftymedialist.csv',
  'NSE:NIFTY METAL': 'ind_niftymetallist.csv',
  'NSE:NIFTY OIL AND GAS': 'ind_niftyoilgaslist.csv',
  'NSE:NIFTY PHARMA': 'ind_niftypharmalist.csv',
  'NSE:NIFTY PSU BANK': 'ind_niftypsubanklist.csv',
  'NSE:NIFTY PVT BANK': 'ind_nifty_privatebanklist.csv',
  'NSE:NIFTY REALTY': 'ind_niftyrealtylist.csv',
};

// Below this fraction of the current list, a new list is treated as a bad
// download rather than a reconstitution (see the header).
const MIN_KEEP_FRACTION = 0.5;

/** Split one CSV line, honouring quoted fields ("Foo, Bar Ltd."). */
function splitCsvLine(line) {
  const out = [];
  let cur = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map(s => s.trim());
}

/**
 * NSE's constituent CSV ("Company Name,Industry,Symbol,Series,ISIN Code") →
 * [{ symbol, name, isin }] in the file's order. Throws on anything else: an
 * HTML error page or a renamed column must stop the sector, not empty it.
 */
function parseConstituentCsv(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) throw new Error('empty file');
  const head = splitCsvLine(lines[0]).map(h => h.toLowerCase());
  const col = (name) => head.indexOf(name);
  const [iName, iSym, iIsin] = [col('company name'), col('symbol'), col('isin code')];
  if (iName < 0 || iSym < 0 || iIsin < 0) throw new Error(`not a constituent list: header was "${lines[0].slice(0, 80)}"`);
  const seen = new Set();
  const rows = [];
  for (const line of lines.slice(1)) {
    const f = splitCsvLine(line);
    const symbol = f[iSym], name = f[iName], isin = f[iIsin];
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    rows.push({ symbol, name: name || symbol, isin: isin || null });
  }
  if (!rows.length) throw new Error('header only, no constituents');
  return rows;
}

/**
 * What changes between the table's rows and the official list.
 * A stock is the same stock if the symbol OR the ISIN matches, so a symbol
 * change (same ISIN) reads as a rename, not a removal plus an addition.
 * `changed` is true for any membership, symbol, name or ISIN difference.
 */
function diffConstituents(current, official) {
  const curBySym = new Map(current.map(r => [r.symbol, r]));
  const curByIsin = new Map(current.filter(r => r.isin).map(r => [r.isin, r]));
  const matched = new Set();
  const added = [], renamed = [], edited = [];
  for (const o of official) {
    const c = curBySym.get(o.symbol) || (o.isin && curByIsin.get(o.isin));
    if (!c) { added.push(o); continue; }
    matched.add(c);
    if (c.symbol !== o.symbol) renamed.push({ from: c.symbol, to: o.symbol, name: o.name });
    else if (c.name !== o.name || (c.isin || null) !== (o.isin || null)) edited.push({ symbol: o.symbol, name: o.name });
  }
  const removed = current.filter(c => !matched.has(c));
  const orderChanged = !added.length && !removed.length && current.map(r => r.symbol).join() !== official.map(r => r.symbol).join();
  return { added, removed, renamed, edited, changed: Boolean(added.length || removed.length || renamed.length || edited.length || orderChanged) };
}

/** Why a new list must not replace the current one without --force, or null. */
function shrinkProblem(currentCount, officialCount) {
  if (currentCount >= 4 && officialCount < currentCount * MIN_KEEP_FRACTION) {
    return `the official list has ${officialCount} stocks against ${currentCount} now — more likely a truncated download than a reconstitution. Re-run, or pass --force if NSE really cut it`;
  }
  return null;
}

async function fetchOfficial(file, { axios, log = () => {} }) {
  const errors = [];
  for (const host of SOURCE_HOSTS) {
    try {
      const r = await axios.get(host + file, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', Accept: 'text/csv,*/*' },
        responseType: 'text', timeout: 20000,
      });
      return { rows: parseConstituentCsv(r.data), url: host + file };
    } catch (err) {
      errors.push(`${new URL(host).host}: ${err.response ? `HTTP ${err.response.status}` : err.message}`);
      log(`  ${file} from ${new URL(host).host} failed (${errors.at(-1)}), trying the next source`);
    }
  }
  throw new Error(errors.join('; '));
}

async function readCurrent(supabase, sectorKey) {
  const { data, error } = await supabase.from('sector_constituents')
    .select('id,symbol,name,isin,sort_order').eq('sector_key', sectorKey).order('sort_order');
  if (error) throw new Error(`reading ${sectorKey}: ${error.message}`);
  return data || [];
}

/** Insert the new list, then delete the old rows by id (see the header). */
async function replaceSector(supabase, sectorKey, currentRows, official) {
  const rows = official.map((o, i) => ({ sector_key: sectorKey, symbol: o.symbol, name: o.name, isin: o.isin, sort_order: i + 1 }));
  const { error: insErr } = await supabase.from('sector_constituents').insert(rows);
  if (insErr) throw new Error(`insert failed, nothing changed: ${insErr.message}`);
  const oldIds = currentRows.map(r => r.id);
  for (let i = 0; i < oldIds.length; i += 200) {
    const { error } = await supabase.from('sector_constituents').delete().in('id', oldIds.slice(i, i + 200));
    if (error) throw new Error(`new rows inserted but the old ones were not removed (${error.message}); re-run to clean up`);
  }
}

const list = (rows, fmt) => rows.map(fmt).join(', ');

async function run({ supabase, axios, apply = false, force = false, log = console.log }) {
  const summary = { checked: 0, same: 0, changed: 0, written: 0, skipped: [], failed: [] };
  for (const [key, file] of Object.entries(SECTOR_SOURCES)) {
    summary.checked++;
    let official, current;
    try {
      ({ rows: official } = await fetchOfficial(file, { axios, log }));
      current = await readCurrent(supabase, key);
    } catch (err) {
      summary.failed.push(key);
      log(`✗ ${key}: ${err.message}`);
      continue;
    }
    const d = diffConstituents(current, official);
    if (!d.changed) { summary.same++; log(`✓ ${key}: up to date (${official.length})`); continue; }
    summary.changed++;
    log(`• ${key}: ${current.length} → ${official.length}`);
    if (d.added.length) log(`    + ${list(d.added, r => `${r.symbol} (${r.name})`)}`);
    if (d.removed.length) log(`    - ${list(d.removed, r => `${r.symbol} (${r.name})`)}`);
    if (d.renamed.length) log(`    ~ ${list(d.renamed, r => `${r.from} → ${r.to}`)}`);
    if (d.edited.length) log(`    name/ISIN updated: ${list(d.edited, r => r.symbol)}`);
    if (!apply) continue;
    const shrink = shrinkProblem(current.length, official.length);
    if (shrink && !force) { summary.skipped.push(key); log(`    skipped: ${shrink}`); continue; }
    try {
      await replaceSector(supabase, key, current, official);
      summary.written++;
      log('    written');
    } catch (err) {
      summary.failed.push(key);
      log(`    ✗ ${err.message}`);
    }
  }

  // Sectors in the table that this cannot refresh: say so, rather than let
  // them go stale unnoticed.
  try {
    const { data } = await supabase.from('sector_constituents').select('sector_key');
    const unknown = [...new Set((data || []).map(r => r.sector_key))].filter(k => !SECTOR_SOURCES[k]);
    if (unknown.length) log(`\nNot refreshed (no official file listed in SECTOR_SOURCES): ${unknown.join(', ')}`);
  } catch { /* informational only */ }

  log(`\n${summary.checked} sectors checked: ${summary.same} up to date, ${summary.changed} changed` +
    (apply ? `, ${summary.written} written` : ' (dry run: pass --apply to write)') +
    (summary.skipped.length ? `, ${summary.skipped.length} skipped` : '') +
    (summary.failed.length ? `, ${summary.failed.length} failed: ${summary.failed.join(', ')}` : ''));
  if (apply && summary.written) log('Restart the backend so the sector pages stop serving their cached lists (30 min).');
  return summary;
}

async function main() {
  require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
  const { createClient } = require('@supabase/supabase-js');
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_KEY must be set in ../.env');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const args = new Set(process.argv.slice(2));
  const summary = await run({ supabase, axios: require('axios'), apply: args.has('--apply'), force: args.has('--force') });
  if (summary.failed.length) process.exitCode = 1;
}

module.exports = { SECTOR_SOURCES, SOURCE_HOSTS, parseConstituentCsv, diffConstituents, shrinkProblem, splitCsvLine, run };

if (require.main === module) {
  main().catch(err => { console.error(err.message); process.exit(1); });
}
