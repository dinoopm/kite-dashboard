// ─── NSE index volume ────────────────────────────────────────────────────────
//
// Kite reports 0 volume on every bar of an index — an index is calculated, not
// traded — so the Signal Engine had no volume pane for NIFTY IT and the rest,
// while every US row (an ETF, which does trade) had one. NSE publishes what an
// index's volume means: the shares traded across its constituents that
// session. It is in the daily index-close archive, one CSV per trading day
// covering every index:
//
//   https://archives.nseindia.com/content/indices/ind_close_all_DDMMYYYY.csv
//   Index Name,Index Date,Open…,Closing Index Value,…,Volume,Turnover (Rs. Cr.),…
//
// Chosen over the tracking ETF's volume (which measures trading in the ETF,
// and exists for few sector indices) and over summing constituents out of
// nse_bhavcopy (which starts 2026-04-02 and drops sessions). NSE's JSON
// history endpoint answered 301 and niftyindices' refused, on 2026-11-26.
//
// The archive is not revised and stays up, so this is a CACHE, not a record:
// each day's file is parsed once into backend/data/nse-index-eod/<date>.json
// and can be rebuilt from NSE at any time — nothing here needs backing up. A
// weekday NSE has no file for (a holiday) is cached as missing only once it is
// old enough that "not published yet" is impossible.
//
// One file holds every index, so the first chart that asks fills the cache
// for all of them. The most recent weeks are fetched before answering; the
// rest of the five years is fetched in the background, politely, one file at
// a time, and the caller is told how many days are still pending.
//
// Each cached day keeps every index's volume, turnover and OHLC (STORE_VERSION
// 2). The OHLC is what lets signals/indexThrust.js score the lime thrust bars
// the Signal Engine draws on an index: forward returns need closes, and NIFTY
// 50's own row in the same file is the benchmark, on the same calendar. Days
// cached before closes were kept (version 1) still serve volume and are
// refetched once, by the same paced backfill.

const fs = require('fs');
const path = require('path');

const ARCHIVE = 'https://archives.nseindia.com/content/indices/ind_close_all_';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
const DEFAULT_DIR = path.join(__dirname, 'data', 'nse-index-eod');
const YEARS = 5;              // the Signal Engine loads 5Y of bars
const SYNC_DAYS = 30;         // weekdays fetched before answering (~6 weeks)
const SYNC_CONCURRENCY = 2;
const BACKFILL_DELAY_MS = 2000;
const UNPUBLISHED_DAYS = 4;   // a 404 younger than this may just be "not out yet"
const RECENT_MISS_TTL_MS = 30 * 60 * 1000;
const STORE_VERSION = 2;      // 2: rows carry OHLC; 1 (no `v`): volume and turnover only
// Positions in a cached row. Volume and turnover stay first so a version-1 row
// reads the same way for the chart.
const ROW = Object.freeze({ VOLUME: 0, TURNOVER: 1, OPEN: 2, HIGH: 3, LOW: 4, CLOSE: 5 });
// archives.nseindia.com also serves the bhavcopy and every other NSE file this
// app ingests, and it rate-limits: on 2026-11-26 about 330 requests in two
// minutes (six at a time) turned every file, bhavcopy included, into a 403.
// So the pace above is slow on purpose, and a 403 or 429 stops ALL fetching
// here for BLOCK_MS rather than retrying into the block and keeping it alive.
const BLOCK_MS = 2 * 60 * 60 * 1000;

// ─── Names ───────────────────────────────────────────────────────────────────
//
// The archive spells indices out ("Nifty Financial Services"); Kite's
// tradingsymbols abbreviate them ("NIFTY FIN SERVICE"). Both are normalised —
// upper case, "&" as AND, single spaces — and the abbreviations that still
// differ are mapped here. Every index key the app renders is held to this by
// indexVolume.test.js against the archive's own name list.
const normName = (s) => String(s || '').toUpperCase().replace(/&/g, ' AND ').replace(/\s+/g, ' ').trim();

const KITE_ALIASES = {
  'NIFTY INFRA': 'NIFTY INFRASTRUCTURE',
  'NIFTY FIN SERVICE': 'NIFTY FINANCIAL SERVICES',
  'NIFTY PVT BANK': 'NIFTY PRIVATE BANK',
  'NIFTY CONSR DURBL': 'NIFTY CONSUMER DURABLES',
  'NIFTY HEALTHCARE': 'NIFTY HEALTHCARE INDEX',
  'NIFTY IND DEFENCE': 'NIFTY INDIA DEFENCE',
  'NIFTY TOTAL MKT': 'NIFTY TOTAL MARKET',
  'NIFTY MID SELECT': 'NIFTY MIDCAP SELECT',
  'NIFTY SMLCAP 250': 'NIFTY SMALLCAP 250',
  'NIFTY SMLCAP 100': 'NIFTY SMALLCAP 100',
  'NIFTY SMLCAP 50': 'NIFTY SMALLCAP 50',
  'NIFTY SERV SECTOR': 'NIFTY SERVICES SECTOR',
  'NIFTY CONSUMPTION': 'NIFTY INDIA CONSUMPTION',
  'NIFTY GROWSECT 15': 'NIFTY GROWTH SECTORS 15',
  'NIFTY IND DIGITAL': 'NIFTY INDIA DIGITAL',
  'NIFTY INDIA MFG': 'NIFTY INDIA MANUFACTURING',
  'NIFTY MIDSML 400': 'NIFTY MIDSMALLCAP 400',
  'NIFTY LARGEMID250': 'NIFTY LARGEMIDCAP 250',
  'NIFTY MICROCAP250': 'NIFTY MICROCAP 250',
  'NIFTY CAPITAL MKT': 'NIFTY CAPITAL MARKETS',
};

/** "NSE:NIFTY FIN SERVICE" / "NIFTY FIN SERVICE" → "NIFTY FINANCIAL SERVICES". */
function nseNameFor(symbol) {
  const raw = String(symbol || '');
  if (/^(BSE|NFO|MCX|CDS|BFO):/i.test(raw)) return null; // not in NSE's index archive
  const n = normName(raw.replace(/^NSE:/i, ''));
  if (!n) return null;
  return KITE_ALIASES[n] || n;
}

// ─── Parsing ─────────────────────────────────────────────────────────────────

/** One CSV line → fields; handles quoted fields with commas or doubled quotes. */
function splitCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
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
 * ind_close_all CSV → { date: 'YYYY-MM-DD', rows: { NORMALISED NAME: [volume, turnoverCr] } }.
 * Columns are found by header name, not position, so a reordered file fails
 * loudly (no Volume column → throw) instead of reading turnover as volume.
 */
function parseIndCloseAll(csv) {
  const lines = String(csv || '').split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) throw new Error('index archive: empty file');
  const head = splitCsvLine(lines[0]).map(h => h.toLowerCase());
  const col = (re) => head.findIndex(h => re.test(h));
  const iName = col(/^index name$/), iDate = col(/^index date$/), iVol = col(/^volume$/), iTurn = col(/^turnover/);
  const ohlc = [/^open index value$/, /^high index value$/, /^low index value$/, /^closing index value$/].map(col);
  // Closes are what the thrust scorer measures, so a file without them is as
  // unexpected as one without volume.
  if (iName < 0 || iDate < 0 || iVol < 0 || ohlc[3] < 0) throw new Error(`index archive: unexpected header "${lines[0].slice(0, 120)}"`);
  const rows = {};
  let date = null;
  for (const line of lines.slice(1)) {
    const f = splitCsvLine(line);
    const name = normName(f[iName]);
    if (!name) continue;
    const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(f[iDate] || '');
    if (m && !date) date = `${m[3]}-${m[2]}-${m[1]}`;
    rows[name] = [num(f[iVol]), iTurn >= 0 ? num(f[iTurn]) : null, ...ohlc.map(i => (i >= 0 ? num(f[i]) : null))];
  }
  if (!date) throw new Error('index archive: no Index Date in file');
  return { date, v: STORE_VERSION, rows };
}

// ─── Calendar ────────────────────────────────────────────────────────────────

/** Today's date in India, as YYYY-MM-DD — the archive's calendar. */
function istToday(now = new Date()) {
  return new Date(now.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

/** Every Monday–Friday from `from` to `to` inclusive (ISO dates), oldest first. */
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

// ─── Store ───────────────────────────────────────────────────────────────────

/** One JSON per day. Writes go through a temp file and a rename, so a reader never sees half a file. */
function createStore(dir = DEFAULT_DIR) {
  const file = (iso) => path.join(dir, `${iso}.json`);
  const mem = new Map();
  return {
    dir,
    read(iso) {
      if (mem.has(iso)) return mem.get(iso);
      try {
        const v = JSON.parse(fs.readFileSync(file(iso), 'utf8'));
        mem.set(iso, v);
        return v;
      } catch { return null; }
    },
    write(iso, value) {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${file(iso)}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(value));
      fs.renameSync(tmp, file(iso));
      mem.set(iso, value);
    },
  };
}

async function httpGet(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) });
  return { status: r.status, text: r.status === 200 ? await r.text() : '' };
}

// ─── Fetching ────────────────────────────────────────────────────────────────

const recentMiss = new Map(); // iso -> ts: a recent 404, not cached, not retried for a while
const block = { until: 0 };   // set by a 403/429: no request to the archive before this

class ArchiveBlocked extends Error {}

/**
 * Fetch and cache one day. Returns 'ok', 'missing' (cached holiday),
 * 'unpublished' (recent 404, not cached) — or throws on anything else, which
 * is never cached, so a network blip cannot become a permanent hole. A 403 or
 * 429 is the archive refusing us, not a missing file: it sets the block and
 * throws ArchiveBlocked.
 */
async function fetchDay(iso, { store, get = httpGet, now = new Date(), clock = Date.now }) {
  if (clock() < block.until) throw new ArchiveBlocked(`index archive refusing requests until ${new Date(block.until).toISOString()}`);
  const today = istToday(now);
  const r = await get(archiveUrl(iso));
  if (r.status === 403 || r.status === 429) {
    block.until = clock() + BLOCK_MS;
    console.warn(`[index-volume] NSE archive answered ${r.status}; pausing all index-volume fetches for ${BLOCK_MS / 60000} min`);
    throw new ArchiveBlocked(`index archive ${iso}: HTTP ${r.status}`);
  }
  if (r.status === 404) {
    // Young 404s may just be "not out yet" — unless a LATER session is already
    // cached, which proves NSE has published past this day, so it was a
    // holiday. Without that, a holiday stayed an unknown hole for four days,
    // and the thrust scorer, which starts after the last hole, had two
    // sessions to work with instead of five years.
    const publishedSince = weekdaysBetween(iso, today).slice(1).some(d => store.read(d)?.rows);
    if (ageDays(iso, today) < UNPUBLISHED_DAYS && !publishedSince) { recentMiss.set(iso, Date.now()); return 'unpublished'; }
    store.write(iso, { date: iso, missing: true });
    return 'missing';
  }
  if (r.status !== 200) throw new Error(`index archive ${iso}: HTTP ${r.status}`);
  const parsed = parseIndCloseAll(r.text);
  // The file must describe the day it was asked for; anything else is not
  // cached. One exception, narrow on purpose: NSE wrote a few files with the
  // date month-first (ind_close_all_06042023/10042023/11042023 say
  // "04-06-2023" — NIFTY 50 at 17,599, an April level, not June's or
  // October's), so a date that matches once day and month are swapped is the
  // day asked for, misprinted. Left refused, those days were permanent holes,
  // and the thrust scorer starts after the last hole.
  if (parsed.date !== iso) {
    const [y, a, b] = parsed.date.split('-');
    if (`${y}-${b}-${a}` !== iso) throw new Error(`index archive ${iso}: file is dated ${parsed.date}`);
    parsed.date = iso;
  }
  store.write(iso, parsed);
  return 'ok';
}

const needs = (store, iso) => {
  if (store.read(iso)) return false;
  const miss = recentMiss.get(iso);
  return !(miss && Date.now() - miss < RECENT_MISS_TTL_MS);
};
/** A trading day cached before rows carried OHLC: fine for volume, refetched for closes. */
const isStale = (day) => !!day && !day.missing && day.v !== STORE_VERSION;
const wanted = (store, iso) => needs(store, iso) || isStale(store.read(iso));

/** Fetch these days now, a few at a time. Failures are counted, not thrown. */
async function fetchNow(dates, opts, concurrency = SYNC_CONCURRENCY) {
  const queue = [...dates];
  let failed = 0;
  const worker = async () => {
    while (queue.length) {
      const iso = queue.shift();
      try { await fetchDay(iso, opts); } catch (e) { failed++; if (e instanceof ArchiveBlocked) queue.length = 0; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  return { failed };
}

// One background backfill per process, newest day first, one request every
// BACKFILL_DELAY_MS — a year in about eight minutes, five in about forty-five.
// It stops at the first refusal (the block then holds every caller off) or
// after a run of other failures; the next request starts it again.
const backfill = { running: null, queue: new Set() };
function startBackfill(dates, opts) {
  for (const d of dates) backfill.queue.add(d);
  if (backfill.running) return backfill.running;
  backfill.running = (async () => {
    let streak = 0;
    while (backfill.queue.size && streak < 5) {
      const iso = [...backfill.queue].sort().pop();
      backfill.queue.delete(iso);
      if (!wanted(opts.store, iso)) continue;
      try { await fetchDay(iso, opts); streak = 0; }
      catch (e) {
        if (e instanceof ArchiveBlocked) { backfill.queue.clear(); break; }
        streak++; if (streak === 5) console.warn(`[index-volume] backfill paused after 5 failures (last: ${e.message})`);
      }
      await new Promise(r => setTimeout(r, opts.delayMs ?? BACKFILL_DELAY_MS));
    }
  })().finally(() => { backfill.running = null; });
  return backfill.running;
}

// The NSE indices the app actually charts: the Dashboard's list in server.js,
// the Indices page's rows (frontend/src/lib/indiaIndicesList.js) and the India
// RRG universe (rrg/indiaUniverse.js), plus SectorIndices.jsx for the headline
// and benchmark keys it still holds. Read from those files rather than copied,
// so the thrust scorer measures exactly the charts the lime bars appear on,
// and indexVolume.test.js holds every one of them to a name the archive knows.
// When the page's rows moved out of SectorIndices.jsx this list had to follow
// them, or the scorer's universe fell from 31 indices to 12 without a word.
const APP_INDEX_SOURCES = [
  'server.js',
  'rrg/indiaUniverse.js',
  '../frontend/src/lib/indiaIndicesList.js',
  '../frontend/src/pages/SectorIndices.jsx',
];
function appIndexKeys(root = __dirname) {
  const src = APP_INDEX_SOURCES.map(f => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } }).join('\n');
  return [...new Set((src.match(/"NSE:NIFTY[^"]*"/g) || []).map(k => k.slice(1, -1)))];
}

let defaultStore = null;

/**
 * The volume series for one index, as far as the cache reaches.
 *
 * @returns {{ symbol, nseName, matched, series: [{date, volume, turnoverCr}], pending, source }}
 *   matched  false when the name never appears in the archive (BSE indices,
 *            India VIX, a name the alias table does not know) — the caller
 *            keeps saying "no volume" rather than drawing an empty pane.
 *   pending  weekdays in the window not cached yet (being fetched in the
 *            background); the caller may ask again.
 */
async function getIndexVolume(symbol, { years = YEARS, syncDays = SYNC_DAYS, store, get = httpGet, now = new Date(), background = true, delayMs } = {}) {
  store = store || (defaultStore ||= createStore());
  const nseName = nseNameFor(symbol);
  const base = { symbol, nseName, source: 'NSE index close archive (ind_close_all): shares traded across the index constituents' };
  if (!nseName) return { ...base, matched: false, series: [], pending: 0 };

  const today = istToday(now);
  const start = new Date(`${today}T00:00:00Z`); start.setUTCFullYear(start.getUTCFullYear() - years);
  const days = weekdaysBetween(start.toISOString().slice(0, 10), today);
  const opts = { store, get, now, delayMs };

  const blocked = () => (Date.now() < block.until ? new Date(block.until).toISOString() : null);
  // The sync fetch covers the calendar's newest `syncDays` weekdays and nothing
  // older. It used to take the newest `syncDays` MISSING days — which, once the
  // recent weeks are cached, is the backfill's own frontier — so every 15-second
  // poll from an open chart pulled 30 more files at full speed, on top of the
  // paced backfill: ~146 archive requests a minute on 2026-11-26, the kind of
  // burst that got this Mac refused earlier that night. Older gaps belong to the
  // backfill alone, which spaces its requests.
  const recent = (syncDays > 0 ? days.slice(-syncDays) : []).filter(d => needs(store, d)); // slice(-0) would be every day
  if (!blocked()) await fetchNow(recent, opts);
  const stillMissing = days.filter(d => needs(store, d));
  // Version-1 days already have their volume, so they are not `pending` for the
  // chart; they ride the same paced queue so the scorer gets closes for them.
  const stale = days.filter(d => isStale(store.read(d)));
  if (background && (stillMissing.length || stale.length) && !blocked()) startBackfill([...stillMissing, ...stale], opts);

  const series = [];
  let matched = false;
  for (const d of days) {
    const day = store.read(d);
    const row = day?.rows?.[nseName];
    if (!row) continue;
    matched = true;
    if (row[ROW.VOLUME] > 0) series.push({ date: d, volume: row[ROW.VOLUME], turnoverCr: row[ROW.TURNOVER] });
  }
  // `blockedUntil`: the archive refused us and nothing is being fetched until
  // then, so a caller must not present `pending` as "loading".
  return { ...base, matched, series, pending: stillMissing.length, blockedUntil: blocked() };
}

module.exports = {
  getIndexVolume, parseIndCloseAll, nseNameFor, normName, weekdaysBetween, istToday, archiveUrl,
  createStore, fetchDay, startBackfill, ArchiveBlocked, KITE_ALIASES, BLOCK_MS,
  STORE_VERSION, ROW, isStale, DEFAULT_DIR, appIndexKeys,
  _backfill: backfill, _recentMiss: recentMiss, _block: block,
};
