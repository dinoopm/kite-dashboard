// ─── NSE index closes, from NSE's daily index-close archive ──────────────────
//
// India Money Flow needs daily closes of three NSE indices — NIFTY 50, NIFTY
// SMALLCAP 250 and the 10-year benchmark G-sec index — on ONE calendar, from a
// source the gateway can read without a Kite session (the scheduled recorder
// never has one). NSE publishes every index's close in one CSV per session:
//
//   https://archives.nseindia.com/content/indices/ind_close_all_DDMMYYYY.csv
//
// Those files are cached one JSON per day in backend/data/nse-index-eod/, in
// the format indexVolume.js writes (STORE_VERSION 2):
//
//   { date, v: 2, rows: { 'NIFTY 50': [volume, turnoverCr, open, high, low, close], … } }
//   { date, missing: true }   — a weekday NSE published no file for (a holiday)
//
// This module reads that cache, and tops up only the newest few sessions —
// enough for the daily read to be current when no chart has asked for index
// volume. It never backfills: the five years already cached are what the
// replay uses, and a deep backfill belongs to indexVolume.js's paced queue.
// The two write the same files in the same shape, through a temp file and a
// rename, so either can read what the other wrote. (indexVolume.js was still
// uncommitted in the main checkout when this was written; once it lands, this
// file's fetch can become a call into it.)
//
// The archive rate-limits — on 2026-11-26 a burst of about 330 requests turned
// every NSE file, bhavcopy included, into a 403 — so a pass here asks for at
// most a handful of days, one at a time, and a 403 or 429 stops all fetching
// from this module for two hours.

const fs = require('fs');
const path = require('path');

const ARCHIVE = 'https://archives.nseindia.com/content/indices/ind_close_all_';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
const DEFAULT_DIR = path.join(__dirname, 'data', 'nse-index-eod');
const STORE_VERSION = 2;
const CLOSE = 5;                       // position of the close in a cached row
const TOP_UP_WEEKDAYS = 6;             // newest weekdays a pass may fetch
const UNPUBLISHED_DAYS = 4;            // a 404 younger than this may be "not out yet"
const RECENT_MISS_TTL_MS = 30 * 60 * 1000;
const BLOCK_MS = 2 * 60 * 60 * 1000;
// NSE posts the day's file in the evening; asking earlier only collects 404s.
const PUBLISHED_AFTER_IST_MIN = 18 * 60;

// Archive names, normalised the way indexVolume.js does — upper case, "&" as
// AND, single spaces — so a key here is a key there.
const normName = (s) => String(s || '').toUpperCase().replace(/&/g, ' AND ').replace(/\s+/g, ' ').trim();

/** One CSV line → fields; handles quoted fields with commas or doubled quotes. Pure. */
function splitCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map(s => s.trim());
}

const num = (s) => {
  const t = String(s ?? '').replace(/,/g, '').trim();
  if (!t || t === '-') return null;
  const v = Number(t);
  return Number.isFinite(v) ? v : null;
};

/**
 * ind_close_all CSV → { date, v: 2, rows }. Columns are found by header name,
 * so a reordered file is read correctly and one without closes throws rather
 * than caching nulls. Pure.
 */
function parseIndCloseAll(csv) {
  const lines = String(csv || '').split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) throw new Error('index archive: empty file');
  const head = splitCsvLine(lines[0]).map(h => h.toLowerCase());
  const col = (re) => head.findIndex(h => re.test(h));
  const iName = col(/^index name$/), iDate = col(/^index date$/), iVol = col(/^volume$/), iTurn = col(/^turnover/);
  const ohlc = [/^open index value$/, /^high index value$/, /^low index value$/, /^closing index value$/].map(col);
  if (iName < 0 || iDate < 0 || ohlc[3] < 0) throw new Error(`index archive: unexpected header "${lines[0].slice(0, 120)}"`);
  const rows = {};
  let date = null;
  for (const line of lines.slice(1)) {
    const f = splitCsvLine(line);
    const name = normName(f[iName]);
    if (!name) continue;
    const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(f[iDate] || '');
    if (m && !date) date = `${m[3]}-${m[2]}-${m[1]}`;
    rows[name] = [iVol >= 0 ? num(f[iVol]) : null, iTurn >= 0 ? num(f[iTurn]) : null, ...ohlc.map(i => (i >= 0 ? num(f[i]) : null))];
  }
  if (!date) throw new Error('index archive: no Index Date in file');
  return { date, v: STORE_VERSION, rows };
}

/** India's wall clock: { date: 'YYYY-MM-DD', minutes, weekday 0–6 }. Pure. */
function istParts(now = new Date()) {
  const t = new Date(now.getTime() + 5.5 * 3600 * 1000);
  return { date: t.toISOString().slice(0, 10), minutes: t.getUTCHours() * 60 + t.getUTCMinutes(), weekday: t.getUTCDay() };
}

/** Every Monday–Friday from `from` to `to` inclusive, oldest first. Pure. */
function weekdaysBetween(from, to) {
  const out = [];
  const d = new Date(`${from}T00:00:00Z`), end = new Date(`${to}T00:00:00Z`);
  for (; d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const archiveUrl = (iso) => `${ARCHIVE}${iso.slice(8, 10)}${iso.slice(5, 7)}${iso.slice(0, 4)}.csv`;
const ageDays = (iso, today) => (new Date(`${today}T00:00:00Z`) - new Date(`${iso}T00:00:00Z`)) / 86400000;

/** One JSON per day; writes go through a temp file and a rename. */
function createStore(dir = DEFAULT_DIR) {
  const file = (iso) => path.join(dir, `${iso}.json`);
  return {
    dir,
    read(iso) { try { return JSON.parse(fs.readFileSync(file(iso), 'utf8')); } catch { return null; } },
    write(iso, value) {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${file(iso)}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(value));
      fs.renameSync(tmp, file(iso));
    },
    dates() { try { return fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map(f => f.slice(0, 10)).sort(); } catch { return []; } },
  };
}

/**
 * Closes of `names` on every cached session from `from` on, on the archive's
 * own calendar (one file per session holds every index, so the series cannot
 * disagree about which days traded). `holes` are weekdays between the first
 * and last cached session with no file at all — neither a session nor a known
 * holiday — so a caller can say its window may span an unfetched day rather
 * than count bars across it silently. Pure over the store.
 */
function readCloses(names, { from, store = createStore() } = {}) {
  const keys = names.map(normName);
  const series = Object.fromEntries(keys.map(k => [k, []]));
  const known = new Set();
  const calendar = [];
  for (const d of store.dates()) {
    if (from && d < from) continue;
    const day = store.read(d);
    if (!day) continue;
    known.add(d);
    if (!day.rows) continue;
    calendar.push(d);
    for (const k of keys) {
      const close = day.rows[k]?.[CLOSE];
      if (close != null && Number.isFinite(close)) series[k].push({ date: d, close });
    }
  }
  const holes = calendar.length ? weekdaysBetween(calendar[0], calendar[calendar.length - 1]).filter(d => !known.has(d)) : [];
  return { series, calendar, holes };
}

async function httpGet(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://www.nseindia.com/' }, signal: AbortSignal.timeout(15_000) });
  return { status: r.status, text: r.status === 200 ? await r.text() : '' };
}

const recentMiss = new Map();   // iso → ts of a young 404, not retried for a while
const block = { until: 0 };     // set by a 403/429

/**
 * The newest sessions the cache lacks, fetched one at a time. Today counts
 * only once NSE has had time to post it (18:00 IST). A young 404 is "not out
 * yet" and is retried after half an hour; an old one — or one with a later
 * session already cached — is a holiday and is written as missing, the way
 * indexVolume.js marks it. Anything else is never cached, so a network blip
 * cannot become a permanent hole. Returns what happened; never throws.
 */
async function topUpRecent({ store = createStore(), get = httpGet, now = new Date(), clock = Date.now, weekdays = TOP_UP_WEEKDAYS } = {}) {
  const ist = istParts(now);
  const toDay = new Date(`${ist.date}T00:00:00Z`);
  if (ist.minutes < PUBLISHED_AFTER_IST_MIN) toDay.setUTCDate(toDay.getUTCDate() - 1);
  const to = toDay.toISOString().slice(0, 10);
  const from = new Date(toDay); from.setUTCDate(from.getUTCDate() - 14);
  const wanted = weekdaysBetween(from.toISOString().slice(0, 10), to).slice(-weekdays)
    .filter(d => !store.read(d))
    .filter(d => { const m = recentMiss.get(d); return !(m && clock() - m < RECENT_MISS_TTL_MS); });
  const out = { fetched: [], holidays: [], unpublished: [], failed: [], blockedUntil: null };
  for (const iso of wanted.reverse()) { // newest first: it is the one the read needs
    if (clock() < block.until) { out.blockedUntil = new Date(block.until).toISOString(); break; }
    let r;
    try { r = await get(archiveUrl(iso)); } catch (e) { out.failed.push(`${iso}: ${e.message}`); continue; }
    if (r.status === 403 || r.status === 429) {
      block.until = clock() + BLOCK_MS;
      out.blockedUntil = new Date(block.until).toISOString();
      console.warn(`[nse-index-closes] NSE archive answered ${r.status}; no archive requests from here for ${BLOCK_MS / 60000} min`);
      break;
    }
    if (r.status === 404) {
      const publishedSince = weekdaysBetween(iso, ist.date).slice(1).some(d => store.read(d)?.rows);
      if (ageDays(iso, ist.date) < UNPUBLISHED_DAYS && !publishedSince) { recentMiss.set(iso, clock()); out.unpublished.push(iso); continue; }
      store.write(iso, { date: iso, missing: true });
      out.holidays.push(iso);
      continue;
    }
    if (r.status !== 200) { out.failed.push(`${iso}: HTTP ${r.status}`); continue; }
    try {
      const parsed = parseIndCloseAll(r.text);
      if (parsed.date !== iso) { out.failed.push(`${iso}: file is dated ${parsed.date}`); continue; }
      store.write(iso, parsed);
      out.fetched.push(iso);
    } catch (e) { out.failed.push(`${iso}: ${e.message}`); }
  }
  return out;
}

module.exports = {
  readCloses, topUpRecent, parseIndCloseAll, createStore, normName, istParts, weekdaysBetween, archiveUrl,
  DEFAULT_DIR, STORE_VERSION, BLOCK_MS, _block: block, _recentMiss: recentMiss,
};
