// NSE published trading holidays (holiday-master, CM segment) → nse_holidays.
//
// Usage:
//   node nse_holidays.js        — refresh the published calendar
//
// Unlike every other scraper here this one is not daily data: the list changes
// a handful of times a year, so the sync workflow runs it alongside the rest
// and the upsert is almost always a no-op. That is the point — a calendar
// nobody refreshes is one that expires without anyone noticing, and the cost of
// checking daily is one request.
//
// It is also the only scraper whose failure is survivable in a specific way:
// a stale list does not produce wrong numbers, because backend/nseHolidays.js
// reports `open: null` for any year the table does not cover rather than
// assuming the market trades. The dashboard goes quiet instead of lying.
const axios = require('axios');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const { parseHolidayMaster } = require('../nseHolidays');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

const SEGMENT = 'CM'; // cash equities — the only segment this dashboard trades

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

async function run() {
    const session = axios.create({ headers, withCredentials: true });

    console.log('[Holidays] Initiating handshake...');
    let cookies = '';
    try {
        const handshakeRes = await session.get('https://www.nseindia.com', { timeout: 10000 });
        cookies = handshakeRes.headers['set-cookie'] ? handshakeRes.headers['set-cookie'].join('; ') : '';
    } catch (e) {
        console.log('[Holidays] Handshake failed, proceeding anyway...');
    }

    await new Promise(r => setTimeout(r, 1000));

    const url = 'https://www.nseindia.com/api/holiday-master?type=trading';
    console.log(`[Holidays] Fetching: ${url}`);

    const res = await session.get(url, {
        headers: { ...headers, 'Accept': 'application/json', 'Cookie': cookies },
        timeout: 15000,
    });

    // parseHolidayMaster throws when the CM segment is absent rather than
    // falling back to another desk's calendar — see nseHolidays.js.
    const { holidays, skipped } = parseHolidayMaster(res.data, SEGMENT);
    if (skipped.length) {
        console.log(`[Holidays] ${skipped.length} row(s) had an unreadable date, skipped: ${skipped.join(', ')}`);
    }
    if (!holidays.length) {
        throw new Error(`holiday-master returned no usable ${SEGMENT} dates`);
    }

    const years = [...new Set(holidays.map(h => h.date.slice(0, 4)))].sort();
    const records = holidays.map(h => ({
        segment: SEGMENT,
        holiday_date: h.date,
        description: h.description,
        week_day: h.weekDay,
        fetched_at: new Date().toISOString(),
    }));

    console.log(`[Holidays] ${records.length} ${SEGMENT} holidays for ${years.join(', ')}. Upserting...`);

    const { error } = await supabase
        .from('nse_holidays')
        .upsert(records, { onConflict: 'segment, holiday_date' });
    if (error) throw error;

    // Printed every run so a stale calendar is visible in the workflow log
    // rather than only in the UI: if this stops naming the current year, the
    // dashboard has stopped being able to answer.
    console.log(`✅ Success: Synced ${records.length} NSE ${SEGMENT} holidays covering ${years.join(', ')}.`);
}

run().catch(err => {
    console.error('❌ Sync Failed:', err.message);
    process.exit(1);
});
