// NSE full bhavcopy (sec_bhavdata_full) — daily OHLCV + delivery data for every
// listed stock. This is the universe-wide price history the movers feeds can't
// give: true momentum, volume-vs-own-average, liquidity screens and
// forward-return backtesting all build on this table.
//
// Usage:
//   node bhavcopy.js        — catch up: every weekday after the newest stored session, up to today (IST)
//   node bhavcopy.js 90     — backfill the last 90 calendar days (404s = holidays, skipped)
//   node bhavcopy.js 2026-07-03,2026-07-06   — re-sync specific sessions
//
// The explicit-date form exists because the ingest silently dropped 2026-07-03,
// 07-06 and 07-07 — sessions NSE traded and this table never got. backend/
// dataHealth.js now detects that and names the dates; this is how you repair
// them without re-fetching every day since.
//
// The no-argument form is what the Market Data Sync workflow runs. It used to
// pick the file by the run's IST clock: today's, else yesterday's. GitHub
// starts that workflow 6–22 h late (the 1 Dec 2026 slot began at 17:25 IST on
// 2 Dec), and a run that starts after the next session's file is out takes
// that file and never asks for the session its slot was for. Now the table
// decides: the forward walk in archiveCatchUp.js, the same one the 52-week
// scraper uses, from the newest stored session (probed on RELIANCE, as
// dataHealth does) up to today, oldest first, at most 7 files, ~2.5 s apart.
//
// Unlike the 52-week file, a bhavcopy is published after its session closes,
// labelled with that session's date and never revised, and the price
// detectors that read it write `reconstructed` rows (signals/record.js) — so a
// hole behind the newest row can safely be filled later with the
// explicit-date form. The default walk is still forward only: what a
// scheduled run should fetch is what came after the last thing it stored, and
// dataHealth names any hole behind that.
//
// Importable without side effects: axios, the .env and Supabase load in run()
// (or, for the gateway's catch-up, in catchUpTable with its own client).
const path = require('path');
const { istNow } = require('./sessionClock');
const { datesToFetch, syncDates } = require('./archiveCatchUp');

const LABEL = 'Bhavcopy';
const PROBE_SYMBOL = 'RELIANCE';   // in every session's file; same probe dataHealth uses
const UPSERT_BATCH = 500;
// The explicit-date and backfill modes keep their old pacing. They are run by
// hand, watched, and re-run on a 403.
const REPAIR_GAP_MS = 400;
const BACKFILL_MAX_ERRORS = 5;

const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Connection': 'keep-alive',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1'
};

// Only cash-equity series worth screening (skips derivatives-linked, SME, debt).
const KEEP_SERIES = new Set(['EQ', 'BE']);

const ddmmyyyy = (iso) => `${iso.slice(8, 10)}${iso.slice(5, 7)}${iso.slice(0, 4)}`;
const archiveUrl = (iso) => `https://archives.nseindia.com/products/content/sec_bhavdata_full_${ddmmyyyy(iso)}.csv`;
const isISODate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);

/**
 * The command line as a mode. A date list means exactly those sessions,
 * regardless of the machine's timezone; a malformed one is refused whole
 * rather than half-run.
 */
function parseArgs(arg) {
    const a = String(arg || '').trim();
    if (a.includes('-')) {
        const dates = a.split(',').map(s => s.trim());
        if (dates.some(d => !isISODate(d))) return { error: `Bad date list "${a}" — expected YYYY-MM-DD[,YYYY-MM-DD...]` };
        return { mode: 'dates', dates };
    }
    const days = parseInt(a, 10) || 0;
    return days > 0 ? { mode: 'backfill', days } : { mode: 'catchup' };
}

/**
 * The last `days` calendar days and today, in IST, oldest first. Weekends are
 * in the list, as they always were; NSE answers them with 404 or the previous
 * session's file, and either is handled.
 *
 * The old helper added 5:30 to the machine's LOCAL clock — right on a UTC
 * runner, a day ahead on the IST laptop after 18:30.
 */
function backfillDates(days, now = new Date()) {
    const today = istNow(now).date;
    const out = [];
    for (let off = days; off >= 0; off--) {
        const d = new Date(`${today}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() - off);
        out.push(d.toISOString().slice(0, 10));
    }
    return out;
}

// Values arrive with stray spaces; '-' means not applicable (e.g. delivery for BE).
const num = (s) => {
    const v = (s || '').trim();
    if (!v || v === '-') return null;
    const n = Number(v.replace(/,/g, ''));
    return isFinite(n) ? n : null;
};

// '19-Jun-2026' → '2026-06-19'. The file's own DATE1 is authoritative: NSE
// serves the previous session's file under weekend/holiday URLs, so stamping
// rows with the REQUESTED date would store Friday prices as Sunday data.
const MONTHS = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
const parseFileDate = (s) => {
    const m = (s || '').trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
    if (!m || !MONTHS[m[2].toUpperCase()]) return null;
    return `${m[3]}-${MONTHS[m[2].toUpperCase()]}-${m[1].padStart(2, '0')}`;
};

/**
 * The file as EQ/BE rows dated by the file's DATE1 (falling back to the
 * requested date only if the column is absent). Throws on anything it cannot
 * read — an Access Denied page served with 200, a changed header, a file with
 * no equity rows — naming what it saw, rather than writing nothing quietly.
 */
function parseBhavcopyCsv(text, requestedDate) {
    const lines = String(text).split(/\r?\n/).map(l => l.trim()).filter(l => l);
    if (lines.length < 2 || !/SYMBOL/i.test(lines[0])) {
        throw new Error(`unexpected CSV. First line: ${(lines[0] || '').slice(0, 120)}`);
    }

    const cols = lines[0].split(',').map(c => c.trim().toUpperCase());
    const idx = (name) => cols.indexOf(name);
    const iSym = idx('SYMBOL'), iSer = idx('SERIES'), iDate = idx('DATE1');
    const need = {
        prev_close: idx('PREV_CLOSE'), open: idx('OPEN_PRICE'), high: idx('HIGH_PRICE'),
        low: idx('LOW_PRICE'), last_price: idx('LAST_PRICE'), close: idx('CLOSE_PRICE'),
        avg_price: idx('AVG_PRICE'), volume: idx('TTL_TRD_QNTY'), turnover_lacs: idx('TURNOVER_LACS'),
        trades: idx('NO_OF_TRADES'), deliv_qty: idx('DELIV_QTY'), deliv_per: idx('DELIV_PER'),
    };
    if (iSym < 0 || iSer < 0 || need.close < 0) {
        throw new Error(`missing columns. Header: ${cols.join('|')}`);
    }

    const records = [];
    let fileDate = null;
    for (let i = 1; i < lines.length; i++) {
        const c = lines[i].split(',');
        const series = (c[iSer] || '').trim();
        if (!KEEP_SERIES.has(series)) continue;
        const symbol = (c[iSym] || '').trim();
        if (!symbol) continue;
        const rowDate = (iDate >= 0 ? parseFileDate(c[iDate]) : null) || requestedDate;
        if (!fileDate) fileDate = rowDate;
        const row = { trade_date: rowDate, symbol, series };
        for (const [k, j] of Object.entries(need)) row[k] = j >= 0 ? num(c[j]) : null;
        records.push(row);
    }
    if (!records.length) throw new Error('0 EQ/BE rows parsed.');
    return { fileDate, records };
}

/** Parse one file and hand it to `upsert` in batches. Resolves to the row count. */
async function storeFile(date, text, { upsert, log = console.log }) {
    const { fileDate, records } = parseBhavcopyCsv(text, date);
    if (fileDate !== date) {
        log(`[${LABEL}] ${date}: URL serves the ${fileDate} session (weekend/holiday alias) — storing under ${fileDate}.`);
    }
    for (let i = 0; i < records.length; i += UPSERT_BATCH) await upsert(records.slice(i, i + UPSERT_BATCH));
    return records.length;
}

/**
 * The default run: every weekday after `newest` up to today in IST, through
 * the shared walk — 404 skipped (holiday, or the day's file not out yet),
 * 403/429/anything else stops it. `fetchCsv(date)` and `upsert(rows)` are
 * injected so the whole path is tested without NSE or Supabase.
 */
async function catchUp({ newest, now = new Date(), fetchCsv, upsert, sleep, log = console.log, max }) {
    const dates = datesToFetch(newest, now, max);
    log(`[${LABEL}] Newest stored session ${newest || 'none'}; asking for ${dates.length ? dates.join(', ') : 'nothing (up to date)'}.`);
    const r = await syncDates(dates, { fetchCsv, store: (d, text) => storeFile(d, text, { upsert, log }), sleep, log, label: LABEL });
    return { newest, dates, ...r };
}

/**
 * The explicit-date and backfill modes: try every date, count what happened.
 * Unlike the walk, a failure does not stop the rest — these are repairs run by
 * hand, where the operator wants the full tally — except that a backfill gives
 * up after `maxErrors`.
 */
async function syncEach(dates, { fetchCsv, upsert, sleep = (ms) => new Promise(r => setTimeout(r, ms)), log = console.log, maxErrors = Infinity }) {
    let ok = 0, missing = 0, errors = 0;
    for (let i = 0; i < dates.length; i++) {
        const date = dates[i];
        if (i > 0) await sleep(REPAIR_GAP_MS);
        try {
            const n = await storeFile(date, await fetchCsv(date), { upsert, log });
            log(`[${LABEL}] ${date}: synced ${n} EQ/BE rows.`);
            ok++;
        } catch (e) {
            const status = e.response && e.response.status;
            if (status === 404) {
                log(`[${LABEL}] ${date}: not available (404) — holiday/weekend or not published yet.`);
                missing++;
                continue;
            }
            log(`[${LABEL}] ${date}: failed — ${status ? `HTTP ${status}` : e.message}`);
            errors++;
            if (errors >= maxErrors) { log(`[${LABEL}] Too many errors — aborting.`); break; }
        }
    }
    return { ok, missing, errors };
}

/**
 * fetchCsv for the real archive. The homepage handshake happens on the first
 * request, so a run with nothing to fetch never touches NSE.
 */
function nseFetcher(axios, log = console.log) {
    const session = axios.create({ headers, withCredentials: true });
    let cookies = null;
    return async (date) => {
        if (cookies === null) {
            log(`[${LABEL}] Connecting to NSE...`);
            try {
                const hs = await session.get('https://www.nseindia.com', { timeout: 10000 });
                cookies = hs.headers['set-cookie'] ? hs.headers['set-cookie'].join('; ') : '';
            } catch (e) {
                cookies = '';
                log(`[${LABEL}] Handshake failed, proceeding anyway...`);
            }
            await new Promise(r => setTimeout(r, 1000));
        }
        const res = await session.get(archiveUrl(date), { headers: { ...headers, 'Cookie': cookies }, responseType: 'text', timeout: 20000 });
        return res.data;
    };
}

async function readNewestSession(supabase) {
    const { data, error } = await supabase
        .from('nse_bhavcopy').select('trade_date')
        .eq('symbol', PROBE_SYMBOL).order('trade_date', { ascending: false }).limit(1);
    if (error) throw new Error(`reading the newest stored session: ${error.message}`);
    return data && data[0] ? String(data[0].trade_date).slice(0, 10) : null;
}

const upsertInto = (supabase) => async (rows) => {
    const { error } = await supabase.from('nse_bhavcopy').upsert(rows, { onConflict: 'trade_date,symbol,series' });
    if (!error) return;
    const hint = /does not exist|schema cache/i.test(error.message)
        ? ' — table missing: run `node ../migrate_bhavcopy.js` and paste the SQL into the Supabase SQL editor'
        : '';
    throw new Error(`nse_bhavcopy upsert: ${error.message}${hint}`);
};

/**
 * The default catch-up against a given Supabase client: what the workflow step
 * runs, and what the gateway runs when that workflow is late (dailyJobs.js,
 * archiveSyncDue). Resolves to the walk's result; never throws for NSE's
 * answers — the caller decides what a stopped walk means.
 */
async function catchUpTable(supabase, { now = new Date(), log = console.log } = {}) {
    return catchUp({
        newest: await readNewestSession(supabase), now, log,
        fetchCsv: nseFetcher(require('axios'), log),
        upsert: upsertInto(supabase),
    });
}

async function run(arg = process.argv[2]) {
    const args = parseArgs(arg);
    if (args.error) throw new Error(args.error);

    const { createClient } = require('@supabase/supabase-js');
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    if (args.mode === 'catchup') {
        const r = await catchUpTable(supabase);
        if (r.error) {
            // Red: the table did not advance as far as it could have, and the
            // next run resumes from the newest session that did land.
            throw new Error(`stopped at ${r.stoppedAt}: ${r.error}. Stored ${r.stored.length ? r.stored.join(', ') : 'nothing'}; the next run resumes from there.`);
        }
        console.log(`[${LABEL}] Done. Stored ${r.stored.length ? r.stored.join(', ') : 'nothing new'}.`);
        return;
    }

    const fetchCsv = nseFetcher(require('axios'));
    const upsert = upsertInto(supabase);

    if (args.mode === 'dates') {
        const r = await syncEach(args.dates, { fetchCsv, upsert });
        console.log(`[${LABEL}] Repair done: ${r.ok} synced, ${r.missing} not available, ${r.errors} errors.`);
        if (r.errors || r.missing) throw new Error(`repair incomplete: ${r.missing} not available, ${r.errors} errors.`);
        return;
    }

    const r = await syncEach(backfillDates(args.days), { fetchCsv, upsert, maxErrors: BACKFILL_MAX_ERRORS });
    console.log(`[${LABEL}] Backfill done: ${r.ok} days synced, ${r.missing} missing (holidays), ${r.errors} errors.`);
    if (r.errors) throw new Error(`backfill had ${r.errors} errors.`);
}

if (require.main === module) {
    require('dotenv').config({ path: path.join(__dirname, '../../.env') });
    run().catch((e) => { console.error(`❌ [${LABEL}] ${e.message}`); process.exit(1); });
}

module.exports = {
    parseArgs, backfillDates, parseBhavcopyCsv, archiveUrl, catchUp, catchUpTable, syncEach, run,
};
