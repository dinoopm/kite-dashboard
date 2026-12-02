const path = require('path');

const { withRetry } = require('./withRetry');
const { parseNseNumber, toShares, toLakhs } = require('./nseNumber');
const { parseNseDate, livePageProblem } = require('./sessionClock');

// Importable without side effects, so the dating rules below can be tested:
// Chrome, the .env and the Supabase client load only inside run().

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/**
 * One attempt in a fresh browser. Throws when the payload never arrives, so
 * the retry wrapper starts a clean session rather than reusing one NSE has just
 * refused — see withRetry.js for the 2026-11-02 run that motivated this.
 */
async function captureOnce(attempt) {
    let browser;
    try {
        console.log(`[VolGain] Attempt ${attempt}: launching headless browser...`);
        const puppeteer = require('puppeteer');
        browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
        const page = await browser.newPage();
        await page.setUserAgent(UA);

        let volumeJson = null;
        page.on('response', async (response) => {
            const url = response.url();
            if (url.includes('live-analysis-volume') && response.status() === 200) {
                try {
                    volumeJson = await response.json();
                    console.log(`[VolGain] Intercepted from: ${url}`);
                } catch (e) {
                    console.error('[VolGain] Failed to parse response:', e.message);
                }
            }
        });

        // Warm the session cookies on the homepage, but never die on it. This
        // step used waitUntil: 'networkidle2' and it is what failed the whole
        // Market Data Sync run on 2026-09-08 ("Navigation timeout of 60000 ms
        // exceeded"): the NSE homepage keeps long-polling, so networkidle2
        // there is a coin flip on a slow runner. Kept, because it costs a
        // second and may still help under rate limiting, but non-fatal.
        console.log('[VolGain] Establishing NSE session...');
        try {
            await page.goto('https://www.nseindia.com', { waitUntil: 'domcontentloaded', timeout: 20000 });
            await new Promise(r => setTimeout(r, 2000));
        } catch (e) {
            console.warn(`[VolGain] Session warm-up skipped: ${e.message}`);
        }

        console.log('[VolGain] Loading volume gainers page...');
        const resp = await page.goto('https://www.nseindia.com/market-data/volume-gainers-spurts', {
            waitUntil: 'domcontentloaded',
            timeout: 60000,
        });
        if (resp && resp.status() >= 400) throw new Error(`page answered HTTP ${resp.status()}`);

        // Wait for the XHR we actually want, and stop the moment it lands.
        const deadline = Date.now() + 45000;
        while (!volumeJson && Date.now() < deadline) await new Promise(r => setTimeout(r, 500));

        if (!volumeJson) throw new Error('page loaded but the volume gainers payload never arrived');
        return volumeJson;
    } finally {
        if (browser) await browser.close().catch(() => {});
    }
}

function toRecord(d, tradeDate) {
    return {
        trade_date: tradeDate,
        symbol: d.symbol,
        company_name: d.companyName || null,
        // volume and turnover arrive as display strings since 2026-11-02
        // ("2.52 L", "10.06 Cr"); see nseNumber.js for each column's unit.
        volume: toShares(d.volume),
        week1_avg_volume: parseNseNumber(d.week1AvgVolume),
        week1_vol_change: parseNseNumber(d.week1volChange),
        week2_avg_volume: parseNseNumber(d.week2AvgVolume),
        week2_vol_change: parseNseNumber(d.week2volChange),
        ltp: parseNseNumber(d.ltp),
        pct_change: parseNseNumber(d.pChange),
        turnover: toLakhs(d.turnover),
    };
}

/**
 * The rows to store, dated by NSE's timestamp, or the reason not to store any.
 *
 * Two things changed here after run 46572863518 (09:32 IST, 1 Dec) stored 1
 * Dec's first seventeen minutes as that day's volume spurts: a payload for a
 * session still in progress is refused (livePageProblem), and a payload with
 * no timestamp is refused instead of being dated by `new Date()` — the UTC
 * date, which between 05:30 and 09:00 IST is already the next day while the
 * page still holds the last session.
 */
function planWrite(volumeJson, now = new Date()) {
    const { data, timestamp } = volumeJson || {};
    if (!Array.isArray(data) || data.length === 0) return { tradeDate: null, records: [], empty: true };
    const tradeDate = parseNseDate(timestamp);
    const problem = livePageProblem(tradeDate, now);
    if (problem) return { tradeDate, records: [], rows: data.length, problem };
    return { tradeDate, records: data.map(d => toRecord(d, tradeDate)) };
}

async function run() {
    try {
        const volumeJson = await withRetry('[VolGain]', 3, captureOnce);

        const { tradeDate, records, empty, rows, problem } = planWrite(volumeJson);
        if (empty) {
            console.log('[VolGain] Empty data array — market may be closed.');
            return;
        }
        // Red, not green: when this fires the previous session's table is gone
        // for good (the endpoint serves only the latest session).
        if (problem) {
            console.error(`❌ [VolGain] Refusing to write ${rows} rows: ${problem}.`);
            process.exit(1);
        }

        console.log(`[VolGain] ${records.length} records for ${tradeDate}. Upserting...`);

        const { createClient } = require('@supabase/supabase-js');
        const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
        for (let i = 0; i < records.length; i += 500) {
            const batch = records.slice(i, i + 500);
            const { error } = await supabase
                .from('volume_gainers')
                .upsert(batch, { onConflict: 'trade_date, symbol' });
            if (error) throw error;
        }

        console.log(`✅ Success: Synced ${records.length} volume gainer records for ${tradeDate}.`);
    } catch (err) {
        console.error('❌ Sync Failed:', err.message);
        process.exit(1);
    }
}

if (require.main === module) {
    require('dotenv').config({ path: path.join(__dirname, '../../.env') });
    run();
}

module.exports = { planWrite };
