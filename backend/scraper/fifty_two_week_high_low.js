const path = require('path');
const { datesToFetch, syncDates: walkDates, MAX_FILES_PER_RUN } = require('./archiveCatchUp');

// ─── NSE's 52-week high/low file, one per session ────────────────────────────
//
// archives.nseindia.com/content/CM_52_wk_High_low_DDMMYYYY.csv is published on
// the morning OF session DDMMYYYY, before it opens, and is computed through the
// previous close — every row stored so far has high_date at most trade_date − 1
// (record52wHighs in signals/record.js relies on exactly that). trade_date here
// is the file's date, nothing else.
//
// Which files to fetch used to be decided by the run's clock: today's, else
// yesterday's. GitHub starts this workflow 6–14 h late, and once a late run
// lands after the next morning's file is out, "today" is the next session — so
// the 30 Nov slot, run at 09:32 IST on 1 Dec, fetched 1 Dec's file and never
// asked for 30 Nov's. The picks snapshot, which dates itself from the newest
// file here, then filed 30 Nov's ranking under 27 Nov.
//
// Now the table decides: fetch every weekday file after the newest one stored,
// oldest first, up to today. Forward only, never behind the newest row. A file
// added behind a newer one would make record52wHighs write `recorded` high_52w
// rows for a date days after the outcome began, and re-attribute highs already
// recorded at the later date — two rows for one fact. A file that was skipped
// is declared in ACKNOWLEDGED_GAPS instead (dataHealth.js). Which dates, how
// many per run, how far apart and when to stop is the forward walk in
// archiveCatchUp.js, shared with bhavcopy.js.
//
// Importable without side effects: axios, the .env and Supabase load in run()
// (or, for the gateway's catch-up, in catchUpTable with its own client).

const PROBE_SYMBOL = 'RELIANCE';   // in every file; same probe dataHealth uses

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

const ddmmyyyy = (iso) => `${iso.slice(8, 10)}${iso.slice(5, 7)}${iso.slice(0, 4)}`;

const MONTHS = {
    JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06',
    JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12'
};

function parseNseDate(s) {
    if (!s) return null;
    const cleaned = s.trim().replace(/^"|"$/g, '');
    const m = cleaned.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
    if (!m) return null;
    const day = m[1].padStart(2, '0');
    const month = MONTHS[m[2].toUpperCase()];
    if (!month) return null;
    return `${m[3]}-${month}-${day}`;
}

function parseCsvLine(line) {
    const cols = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            inQuotes = !inQuotes;
        } else if (ch === ',' && !inQuotes) {
            cols.push(cur);
            cur = '';
        } else {
            cur += ch;
        }
    }
    cols.push(cur);
    return cols.map(c => c.trim());
}

function findHeaderIndex(headerCols, candidates) {
    const normalized = headerCols.map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
    for (const cand of candidates) {
        const target = cand.toLowerCase().replace(/[^a-z0-9]/g, '');
        const idx = normalized.indexOf(target);
        if (idx !== -1) return idx;
    }
    return -1;
}

/**
 * The CSV as rows for `dbDate`, deduplicated on the table's key. Throws on a
 * file it cannot read, naming the first lines, rather than writing nothing
 * quietly.
 */
function parseFiftyTwoWeekCsv(text, dbDate) {
    const lines = String(text).split(/\r?\n/).map(l => l.trim()).filter(l => l);
    if (lines.length < 2) throw new Error('Empty or unexpected CSV');

    // Scan up to first 10 lines for the row that looks like a header (contains SYMBOL).
    let headerRowIdx = -1;
    for (let i = 0; i < Math.min(10, lines.length); i++) {
        if (/(^|,)\s*"?SYMBOL"?\s*(,|$)/i.test(lines[i])) {
            headerRowIdx = i;
            break;
        }
    }
    if (headerRowIdx < 0) {
        throw new Error(`Could not locate header row containing SYMBOL. First lines: ${lines.slice(0, 3).map(l => l.slice(0, 120)).join(' / ')}`);
    }
    const headerCols = parseCsvLine(lines[headerRowIdx]);

    const idxSymbol = findHeaderIndex(headerCols, ['SYMBOL']);
    const idxSeries = findHeaderIndex(headerCols, ['SERIES']);
    const idxName = findHeaderIndex(headerCols, ['SECURITY NAME', 'Security Name', 'COMPANY NAME']);
    const idxHigh = findHeaderIndex(headerCols, ['Adjusted 52_Week_High', 'Adjusted_52_Week_High', '52 Week High', '52_Week_High']);
    const idxHighDt = findHeaderIndex(headerCols, ['52_Week_High_Date', '52_Week_High_DT', '52 Week High Date']);
    const idxLow = findHeaderIndex(headerCols, ['Adjusted 52_Week_Low', 'Adjusted_52_Week_Low', '52 Week Low', '52_Week_Low']);
    const idxLowDt = findHeaderIndex(headerCols, ['52_Week_Low_Date', '52_Week_Low_DT', '52 Week Low Date']);

    if (idxSymbol < 0 || idxHigh < 0 || idxLow < 0) {
        throw new Error(`Could not locate required columns. Headers: ${headerCols.join(' | ')}`);
    }

    // Dedupe by PK (trade_date, symbol, series) — CSV can contain repeat rows.
    const dedup = new Map();
    for (let i = headerRowIdx + 1; i < lines.length; i++) {
        const cols = parseCsvLine(lines[i]);
        if (!cols[idxSymbol]) continue;
        const r = {
            trade_date: dbDate,
            symbol: cols[idxSymbol],
            series: idxSeries >= 0 ? (cols[idxSeries] || '') : '',
            company_name: idxName >= 0 ? (cols[idxName] || null) : null,
            adjusted_52_week_high: parseFloat(cols[idxHigh]) || null,
            high_date: idxHighDt >= 0 ? parseNseDate(cols[idxHighDt]) : null,
            adjusted_52_week_low: parseFloat(cols[idxLow]) || null,
            low_date: idxLowDt >= 0 ? parseNseDate(cols[idxLowDt]) : null
        };
        dedup.set(`${r.trade_date}|${r.symbol}|${r.series}`, r);
    }
    return [...dedup.values()];
}

// The walk, with this scraper's log label. Exported under the old name so
// callers and tests keep working.
const syncDates = (dates, opts) => walkDates(dates, { label: '52W Scraper', ...opts });

/**
 * The default run: every weekday file after `newest` up to today in IST, oldest
 * first, through the shared walk. `fetchCsv(date)` and `store(date, text)` are
 * injected so the path is tested without NSE or Supabase.
 */
async function catchUp({ newest, now = new Date(), fetchCsv, store, sleep, log = console.log, max }) {
    const dates = datesToFetch(newest, now, max);
    log(`[52W Scraper] Newest stored file ${newest || 'none'}; asking for ${dates.length ? dates.join(', ') : 'nothing (up to date)'}.`);
    const r = await syncDates(dates, { fetchCsv, store, sleep, log });
    return { newest, dates, ...r };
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
            cookies = '';
            try {
                const handshakeRes = await session.get('https://www.nseindia.com', { timeout: 10000 });
                cookies = handshakeRes.headers['set-cookie'] ? handshakeRes.headers['set-cookie'].join('; ') : '';
            } catch (e) {
                log(`[52W Scraper] Handshake failed, proceeding anyway...`);
            }
            await new Promise(r => setTimeout(r, 1000));
        }
        const url = `https://archives.nseindia.com/content/CM_52_wk_High_low_${ddmmyyyy(date)}.csv`;
        log(`[52W Scraper] Fetching CSV: ${url}`);
        const res = await session.get(url, { headers: { ...headers, 'Cookie': cookies }, responseType: 'text', timeout: 15000 });
        return res.data;
    };
}

async function readNewestFile(supabase) {
    const { data, error } = await supabase
        .from('nse_52_week_high_low').select('trade_date')
        .eq('symbol', PROBE_SYMBOL).order('trade_date', { ascending: false }).limit(1);
    if (error) throw new Error(`reading the newest stored file: ${error.message}`);
    return data && data[0] ? String(data[0].trade_date).slice(0, 10) : null;
}

const storeInto = (supabase) => async (date, text) => {
    const rows = parseFiftyTwoWeekCsv(text, date);
    for (let i = 0; i < rows.length; i += 500) {
        const { error } = await supabase
            .from('nse_52_week_high_low')
            .upsert(rows.slice(i, i + 500), { onConflict: 'trade_date,symbol,series' });
        if (error) throw new Error(`Supabase upsert at batch ${i}: ${error.message}`);
    }
    return rows.length;
};

/**
 * The whole catch-up against a given Supabase client: what the workflow step
 * runs, and what the gateway runs when that workflow is late (dailyJobs.js,
 * archiveSyncDue). Resolves to the walk's result; never throws for NSE's
 * answers — the caller decides what a stopped walk means.
 */
async function catchUpTable(supabase, { now = new Date(), log = console.log } = {}) {
    return catchUp({
        newest: await readNewestFile(supabase), now, log,
        fetchCsv: nseFetcher(require('axios'), log),
        store: storeInto(supabase),
    });
}

async function run() {
    const { createClient } = require('@supabase/supabase-js');
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    const r = await catchUpTable(supabase);
    if (r.error) {
        // Red: the table did not advance as far as it could have. The old
        // scraper logged a 403 and exited 0, which is how a throttled day
        // passes as a green run.
        throw new Error(`stopped at ${r.stoppedAt}: ${r.error}. Stored ${r.stored.length ? r.stored.join(', ') : 'nothing'}; the next run resumes from there.`);
    }
    console.log(`[52W Scraper] Done. Stored ${r.stored.length ? r.stored.join(', ') : 'nothing new'}.`);
}

if (require.main === module) {
    require('dotenv').config({ path: path.join(__dirname, '../../.env') });
    run().catch((e) => { console.error(`❌ [52W Scraper] ${e.message}`); process.exit(1); });
}

module.exports = { datesToFetch, syncDates, catchUp, catchUpTable, parseFiftyTwoWeekCsv, ddmmyyyy, MAX_FILES_PER_RUN };
