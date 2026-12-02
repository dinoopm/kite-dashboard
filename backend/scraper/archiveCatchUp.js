const { istNow, weekdaysBetween } = require('./sessionClock');

// ─── Forward catch-up over NSE's dated archive files ─────────────────────────
//
// archives.nseindia.com names its daily files by session date (the 52-week
// file, the full bhavcopy). The Market Data Sync workflow used to pick which
// file to fetch by the run's clock — today's, else yesterday's — and GitHub
// starts that workflow 6–22 h late. A run that starts more than a day after
// its slot then fetches the newest file and never asks for the one its slot
// was for.
//
// The table decides instead: fetch every weekday file after the newest one
// stored, oldest first, up to today in IST. Shared by every archive scraper so
// they walk the same dates by the same rules; what a file means, and how it is
// stored, stays in each scraper.
//
// Pure apart from the injected fetch/store, so the walk is tested without NSE
// or Supabase.

// Bounds one run's requests. archives.nseindia.com throttles (403/429) past a
// couple of requests every few seconds, and a table more than a week behind is
// an outage to look at, not something to hammer the archive over; later runs
// carry on from wherever this one stopped.
const MAX_FILES_PER_RUN = 7;
const GAP_BETWEEN_REQUESTS_MS = 2500;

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

/**
 * Walk the dates in order and decide, per answer, whether to go on.
 *
 * `fetchCsv(date)` resolves to the file's text, or rejects with an axios-style
 * error. `store(date, text)` writes it and resolves to a row count. `label`
 * prefixes the log lines.
 *
 *   · 404 — a holiday, or the file is not out yet. Skip it and go on: a later
 *     file existing means this one never will (NSE publishes in order), and if
 *     none exists yet the next run asks again.
 *   · 403 / 429 — the archive is throttling. Stop: every further request makes
 *     it worse, and skipping ahead would leave a hole behind the new newest row
 *     that a forward-only walk never revisits.
 *   · anything else, including a failed store — stop for the same reason.
 */
async function syncDates(dates, { fetchCsv, store, sleep = (ms) => new Promise(r => setTimeout(r, ms)), log = console.log, label = 'Archive' }) {
    const result = { stored: [], missing: [], stoppedAt: null, error: null };
    for (let i = 0; i < dates.length; i++) {
        const date = dates[i];
        if (i > 0) await sleep(GAP_BETWEEN_REQUESTS_MS);
        let text;
        try {
            text = await fetchCsv(date);
        } catch (e) {
            const status = e.response && e.response.status;
            if (status === 404) { log(`[${label}] ${date}: no file (404) — holiday, or not published yet.`); result.missing.push(date); continue; }
            result.stoppedAt = date;
            result.error = status ? `HTTP ${status}${status === 403 || status === 429 ? ' (archive throttling)' : ''}` : e.message;
            return result;
        }
        try {
            const n = await store(date, text);
            log(`[${label}] ${date}: stored ${n} rows.`);
            result.stored.push(date);
        } catch (e) {
            result.stoppedAt = date;
            result.error = e.message;
            return result;
        }
    }
    return result;
}

module.exports = { datesToFetch, syncDates, MAX_FILES_PER_RUN, GAP_BETWEEN_REQUESTS_MS };
