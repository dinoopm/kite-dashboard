const path = require('path');
const { istNow, weekdaysBetween } = require('./sessionClock');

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
// is declared in ACKNOWLEDGED_GAPS instead (dataHealth.js).
//
// Importable without side effects: axios, the .env and Supabase load in run().

// Bounds one run's requests. archives.nseindia.com throttles (403/429) past a
// couple of requests every few seconds, and a table more than a week behind is
// an outage to look at, not something to hammer the archive over; later runs
// carry on from wherever this one stopped.
const MAX_FILES_PER_RUN = 7;
const GAP_BETWEEN_REQUESTS_MS = 2500;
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

/**
 * The files this run should ask for: weekdays after the newest stored file, up
 * to today in IST. Holidays are in the list (nothing here knows them) and
 * answer 404, which is normal. With nothing stored, start a week back.
 */
function datesToFetch(newestStored, now = new Date(), max = MAX_FILES_PER_RUN) {
    const today = istNow(now).date;
    const weekAgo = new Date(`${today}T00:00:00Z`);
    weekAgo.setUTCDate(weekAgo.getUTCDate() - 7);
    return weekdaysBetween(newestStored || weekAgo.toISOString().slice(0, 10), today, max);
}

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

/**
 * Walk the dates in order and decide, per answer, whether to go on.
 *
 * `fetchCsv(date)` resolves to the file's text, or rejects with an axios-style
 * error. `store(date, text)` writes it. Pure apart from those two, so the walk
 * is tested without NSE or Supabase.
 *
 *   · 404 — a holiday, or the file is not out yet. Skip it and go on: a later
 *     file existing means this one never will (NSE publishes in order), and if
 *     none exists yet the next run asks again.
 *   · 403 / 429 — the archive is throttling. Stop: every further request makes
 *     it worse, and skipping ahead would leave a hole behind the new newest row.
 *   · anything else — stop for the same reason.
 */
async function syncDates(dates, { fetchCsv, store, sleep = (ms) => new Promise(r => setTimeout(r, ms)), log = console.log }) {
    const result = { stored: [], missing: [], stoppedAt: null, error: null };
    for (let i = 0; i < dates.length; i++) {
        const date = dates[i];
        if (i > 0) await sleep(GAP_BETWEEN_REQUESTS_MS);
        let text;
        try {
            text = await fetchCsv(date);
        } catch (e) {
            const status = e.response && e.response.status;
            if (status === 404) { log(`[52W Scraper] ${date}: no file (404) — holiday, or not published yet.`); result.missing.push(date); continue; }
            result.stoppedAt = date;
            result.error = status ? `HTTP ${status}${status === 403 || status === 429 ? ' (archive throttling)' : ''}` : e.message;
            return result;
        }
        try {
            const n = await store(date, text);
            log(`[52W Scraper] ${date}: stored ${n} rows.`);
            result.stored.push(date);
        } catch (e) {
            result.stoppedAt = date;
            result.error = e.message;
            return result;
        }
    }
    return result;
}

async function run() {
    const axios = require('axios');
    const { createClient } = require('@supabase/supabase-js');
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    const { data: newestRow, error: newestErr } = await supabase
        .from('nse_52_week_high_low').select('trade_date')
        .eq('symbol', PROBE_SYMBOL).order('trade_date', { ascending: false }).limit(1);
    if (newestErr) throw new Error(`reading the newest stored file: ${newestErr.message}`);
    const newest = newestRow && newestRow[0] ? String(newestRow[0].trade_date).slice(0, 10) : null;
    const dates = datesToFetch(newest);
    console.log(`[52W Scraper] Newest stored file ${newest || 'none'}; asking for ${dates.length ? dates.join(', ') : 'nothing (up to date)'}.`);
    if (!dates.length) return;

    const session = axios.create({ headers, withCredentials: true });
    let cookies = '';
    try {
        const handshakeRes = await session.get('https://www.nseindia.com', { timeout: 10000 });
        cookies = handshakeRes.headers['set-cookie'] ? handshakeRes.headers['set-cookie'].join('; ') : '';
    } catch (e) {
        console.log(`[52W Scraper] Handshake failed, proceeding anyway...`);
    }
    await new Promise(r => setTimeout(r, 1000));

    const fetchCsv = async (date) => {
        const url = `https://archives.nseindia.com/content/CM_52_wk_High_low_${ddmmyyyy(date)}.csv`;
        console.log(`[52W Scraper] Fetching CSV: ${url}`);
        const res = await session.get(url, { headers: { ...headers, 'Cookie': cookies }, responseType: 'text', timeout: 15000 });
        return res.data;
    };
    const store = async (date, text) => {
        const rows = parseFiftyTwoWeekCsv(text, date);
        for (let i = 0; i < rows.length; i += 500) {
            const { error } = await supabase
                .from('nse_52_week_high_low')
                .upsert(rows.slice(i, i + 500), { onConflict: 'trade_date,symbol,series' });
            if (error) throw new Error(`Supabase upsert at batch ${i}: ${error.message}`);
        }
        return rows.length;
    };

    const r = await syncDates(dates, { fetchCsv, store });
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

module.exports = { datesToFetch, syncDates, parseFiftyTwoWeekCsv, ddmmyyyy, MAX_FILES_PER_RUN };
