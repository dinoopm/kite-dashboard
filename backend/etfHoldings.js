// Live ETF holdings for the US drilldown ("Stocks" tab). Replaces the curated
// 10-name stubs in alpaca.js with each fund's actual membership.
//
// Sources, by issuer:
//   • SPDR / State Street (XBI, KRE, XOP, XRT, DIA, …) — full daily-holdings
//     xlsx. Returns the complete membership (e.g. XBI ≈ 150 names).
//   • Defiance (QTUM), First Trust (CIBR), Global X (URA, HYDR) and Procure
//     (UFO) — the issuer's own full-holdings page, parsed per issuer below.
//   • Everyone else (VanEck SMH/GDX/REMX, iShares ITB/IYT/IGV/ITA, …) —
//     StockAnalysis.com. iShares/VanEck sit behind Akamai bot-management, so
//     their own CSV/ajax endpoints can't be fetched server-side (even via a
//     headless browser the full list comes from a blocked ajax call);
//     StockAnalysis is the reliable uniform source, but its free tier caps at
//     the top ~25 by weight, so those funds' drilldowns remain partial.
//
// 24h in-memory cache + in-flight coalescing, mirroring usUniverses.js. On any
// failure the caller falls back to the curated US_CONSTITUENTS stub.
const fflate = require('fflate');
const cheerio = require('cheerio');
const { readOne, noteRecord } = require('./healthLog');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
const TTL = 24 * 60 * 60 * 1000;
const fetchSource = (url) => fetch(url, {
  headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12_000),
});
const cache = {};    // sym -> { data, ts }
const inflight = {}; // sym -> Promise

// SPDR funds resolvable from State Street's public daily-holdings xlsx.
const SSGA_FUNDS = new Set(['XBI', 'KRE', 'XOP', 'XRT', 'DIA']);

// StockAnalysis tags non-US-primary listings with the home exchange
// ("!tsx/AEM"), and the segment after the slash is the HOME ticker, not the US
// one. For many dual-listed names they coincide (AEM, WPM, FNV, PAAS…), so the
// default is to use that segment — but where they differ, or where the name has
// no US exchange listing at all (OTC-only), Alpaca can't price it and the row
// would render as "–" / 0.00%. This map fixes the known offenders: value is the
// US ticker, null means drop the row. Same treatment for German-listed ADR rows
// ("EDG.DE") whose real US ADR trades under another symbol.
const FOREIGN_US_MAP = {
  'TSX/K': 'KGC',    // Kinross Gold
  'TSX/ABX': 'B',    // Barrick Mining
  'TSX/IMG': 'IAG',  // IAMGOLD
  'TSX/ELD': 'EGO',  // Eldorado Gold
  'TSX/CCO': 'CCJ',  // Cameco
  'TSX/NXE': 'NXE',  // NexGen Energy
  'TSX/EFR': 'UUUU', // Energy Fuels
  'TSX/DML': 'DNN',  // Denison Mines
  'TSX/LUG': null,   // Lundin Gold — OTC only (LUGDF)
  'TSX/DPM': null,   // DPM Metals — OTC only (DPMLF)
  'TSX/EDV': null,   // Endeavour Mining — OTC only (EDVMF)
  'ASX/NST': null,   // Northern Star Resources — OTC only (NESRF)
  'ASX/EVN': null,   // Evolution Mining — OTC only (CAHPF)
  'LON/FRES': null,  // Fresnillo — OTC only (FNLPF)
  'EDG.DE': 'GFI',   // Gold Fields ADR
  'HAM.DE': 'HMY',   // Harmony Gold ADR

  // Global X's CSVs use Bloomberg tickers, so foreign lines read "CCO CN"
  // (exchange after a space) rather than "TSX/CCO". Only entries whose US line
  // was confirmed by name are listed — the country code is NOT stripped
  // programmatically, because "CCO" alone is Clear Channel Outdoor and a
  // generated ticker that prices successfully while naming the wrong company is
  // worse than a missing row.
  //
  // This matters most on URA, where Cameco alone is 22.3% of the fund and was
  // being dropped by both sources, so the drilldown silently omitted its
  // largest position.
  'CCO CN': 'CCJ',   // Cameco
  'NXE CN': 'NXE',   // NexGen Energy
  'EFR CN': 'UUUU',  // Energy Fuels
  'DML CN': 'DNN',   // Denison Mines
  'BHP AU': 'BHP',   // BHP Group ADR
  'SSW SJ': 'SBSW',  // Sibanye Stillwater ADR
  '7203 JP': 'TM',   // Toyota Motor ADR
  // Considered and deliberately dropped: no ordinary US listing to price.
  'U-U CN': null,    // Sprott Physical Uranium Trust — OTC only (SRUUF)
  'KAP LI': null,    // Kazatomprom — London GDR
  'YCA LN': null,    // Yellow Cake — London only
};

// Normalize to a ticker Alpaca can price: letters with an optional dot class
// (BRK.B). Cash/derivative rows fail the test → dropped.
const cleanSymbol = (raw) => {
  if (typeof raw !== 'string') return null;
  let s = (raw || '').replace(/^[$!]/, '').trim().toUpperCase();
  if (s.startsWith('=') || s === 'N/A') return null;
  // The new StockAnalysis payload uses @TSX-NXE instead of !tsx/NXE.
  // Resolve only confirmed aliases; an unrecognized foreign ticker must not
  // accidentally become a different company with the same US ticker.
  if (s.startsWith('@')) {
    const key = s.slice(1).replace('-', '/');
    return key in FOREIGN_US_MAP ? FOREIGN_US_MAP[key] : null;
  }
  if (s in FOREIGN_US_MAP) return FOREIGN_US_MAP[s];
  if (s.includes('/')) s = s.split('/').pop(); // "TSX/AEM" -> "AEM"
  return /^[A-Z]{1,6}(\.[A-Z])?$/.test(s) ? s : null;
};

// ─── SPDR / State Street: full holdings from the daily xlsx ──────────────────
async function fetchSSGA(sym) {
  const url = `https://www.ssga.com/us/en/intermediary/etfs/library-content/products/fund-data/etfs/us/holdings-daily-us-en-${sym.toLowerCase()}.xlsx`;
  const resp = await fetchSource(url);
  if (!resp.ok) throw new Error(`SSGA ${sym} ${resp.status}`);
  const files = fflate.unzipSync(new Uint8Array(await resp.arrayBuffer()));
  const dec = new TextDecoder();

  // sharedStrings holds the text values referenced by t="s" cells.
  const shared = [];
  if (files['xl/sharedStrings.xml']) {
    const $s = cheerio.load(dec.decode(files['xl/sharedStrings.xml']), { xmlMode: true });
    $s('si').each((_, si) => shared.push($s(si).find('t').map((__, t) => $s(t).text()).get().join('')));
  }
  const sheetKey = Object.keys(files).find(f => /^xl\/worksheets\/sheet1\.xml$/.test(f));
  if (!sheetKey) throw new Error(`SSGA ${sym}: no sheet`);

  const $ = cheerio.load(dec.decode(files[sheetKey]), { xmlMode: true });
  const rows = [];
  $('row').each((_, row) => {
    rows.push($(row).find('c').map((__, c) => {
      const v = $(c).find('v').first().text();
      if (!v) return '';
      return $(c).attr('t') === 's' ? (shared[+v] ?? '') : v;
    }).get());
  });

  const hi = rows.findIndex(r => r.some(x => (x || '').trim().toLowerCase() === 'ticker'));
  if (hi < 0) throw new Error(`SSGA ${sym}: no header`);
  const hdr = rows[hi].map(x => (x || '').trim().toLowerCase());
  const ti = hdr.indexOf('ticker');
  const ni = hdr.indexOf('name');

  const out = [];
  const seen = new Set();
  for (const r of rows.slice(hi + 1)) {
    const symbol = cleanSymbol(r[ti]);
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    out.push({ symbol, name: (r[ni] || symbol).trim() });
  }
  if (!out.length) throw new Error(`SSGA ${sym}: no holdings parsed`);
  return out;
}

// ─── Issuer-direct parsers ───────────────────────────────────────────────────
// StockAnalysis caps its free tier at the top 25 by weight — its own page says
// "Top 25" and offers Pro for the rest. For a cap-weighted fund that is most of
// the money, but the thematic funds are near equal-weight, so the cap silently
// amputates the theme: QTUM's page omitted IONQ, RGTI and QBTS, which are the
// three names anyone opens a quantum fund to see. Verified against Defiance's
// own full-holdings page: 71 holdings, all three present.
//
// So where an issuer publishes the full list server-side, read it from them.
// Each parser takes already-fetched markup, which keeps them testable without
// the network — the fixtures in etfHoldings.test.js are trimmed real responses.
//
// Not every issuer can be read this way, and the split is measured, not assumed:
// iShares (ITA, ITB, IYT, IGV) answers its own CSV endpoint with 1.4MB of HTML
// and VanEck (REMX, SMH, GDX) redirects forever — both sit behind Akamai bot
// management. Those stay on StockAnalysis and stay capped.

// Rows are identified by a CUSIP-shaped cell rather than by table position, so
// a layout change drops the fund back to the fallback instead of parsing some
// other table on the page into nonsense.
const looksLikeCusip = (s) => /^[0-9A-Z]{9}$/.test((s || '').trim());

/** Defiance (QTUM): <td>TICKER</td><td>Name</td><td>CUSIP</td><td>weight</td> */
function parseDefiance(html) {
  return parseHoldingsTable(html, { symbolCol: 0, nameCol: 1, cusipCol: 2 });
}

/** First Trust (CIBR): <td>Name</td><td>TICKER</td><td>CUSIP</td><td>sector</td> */
function parseFirstTrust(html) {
  return parseHoldingsTable(html, { symbolCol: 1, nameCol: 0, cusipCol: 2 });
}

function parseHoldingsTable(html, { symbolCol, nameCol, cusipCol }) {
  const $ = cheerio.load(html);
  const out = [];
  const seen = new Set();
  $('tr').each((_, tr) => {
    const cells = $(tr).find('td').map((__, td) => $(td).text().trim()).get();
    if (cells.length <= cusipCol || !looksLikeCusip(cells[cusipCol])) return;
    const symbol = cleanSymbol(cells[symbolCol]);
    if (!symbol || seen.has(symbol)) return;
    seen.add(symbol);
    out.push({ symbol, name: cells[nameCol] || symbol });
  });
  return out;
}

/**
 * Global X (URA, HYDR): the fund page links a dated full-holdings CSV, e.g.
 * .../holdings/ura_full-holdings_20260812.csv. Header row is
 *   % of Net Assets,Ticker,Name,SEDOL,Market Price ($),Shares Held,Market Value
 *
 * The CSV is the complete list — 63 lines for URA against the 13 StockAnalysis
 * exposes — but its tickers are Bloomberg-style, so foreign lines read "CCO CN"
 * (Cameco, Toronto) and "BKY SM" (Madrid). Those are dropped by cleanSymbol,
 * and deliberately NOT repaired by stripping the country code: "CCO" is Clear
 * Channel Outdoor, a different company entirely. Stripping suffixes generates
 * tickers that price successfully and name the wrong business, which is worse
 * than a short list. The union with StockAnalysis below recovers the dual-listed
 * names properly, through FOREIGN_US_MAP, which was curated for exactly this.
 */
function parseGlobalXCsv(text) {
  const out = [];
  const seen = new Set();
  const lines = text.split(/\r?\n/);
  const hi = lines.findIndex(l => /(^|,)ticker(,|$)/i.test(l));
  if (hi < 0) return out;
  const hdr = splitCsvLine(lines[hi]).map(h => h.trim().toLowerCase());
  const ti = hdr.indexOf('ticker');
  const ni = hdr.indexOf('name');
  if (ti < 0) return out;
  for (const line of lines.slice(hi + 1)) {
    if (!line.trim()) continue;
    const cells = splitCsvLine(line);
    const symbol = cleanSymbol(cells[ti]);
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    out.push({ symbol, name: (cells[ni] || symbol).trim() });
  }
  return out;
}

// Global X's new page publishes all holdings in JSON React stream records.
// The visible table contains only three rows. Read the embedded data as JSON,
// without evaluating any script from the page, and retain our US alias rules.
function parseGlobalXPage(html) {
  const $ = cheerio.load(html);
  const chunks = [];
  $('script').each((_, script) => {
    const match = ($(script).html() || '').match(/^\s*self\.__next_f\.push\((\[[\s\S]*\])\)\s*;?\s*$/);
    if (!match) return;
    try {
      const chunk = JSON.parse(match[1])[1];
      if (typeof chunk === 'string') chunks.push(chunk);
    } catch { /* An unrelated or incomplete stream entry is not holdings data. */ }
  });

  const out = [];
  const seen = new Set();
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.holdings)) {
      for (const row of value.holdings) {
        const symbol = cleanSymbol(row?.ticker);
        if (!symbol || seen.has(symbol)) continue;
        seen.add(symbol);
        out.push({ symbol, name: (row.name || symbol).trim() });
      }
      return;
    }
    for (const child of Object.values(value)) visit(child);
  };
  for (const record of chunks.join('').split('\n')) {
    if (!record.includes('"holdings":')) continue;
    try { visit(JSON.parse(record.slice(record.indexOf(':') + 1))); }
    catch { /* Stream control records are not JSON holdings records. */ }
  }
  return out;
}

// StockAnalysis has reshaped this payload three times. The current shape
// (seen 2026-12-09) is positional:
//   holdingsTable:{query:{…},data:{columns:["s","n","holdingWeight",…],
//                                  rows:[["$GRMN","Garmin Ltd.",5.5,…],…]}}
// The object-literal shape below matched nothing once this shipped, so every
// StockAnalysis-only fund (UFO, ITA, REMX, ICLN, ROBO, SMH, GDX, …) resolved to
// null at once — the ones with no curated stub showed "holdings could not be
// loaded", the rest silently fell back to ten hand-picked names.
//
// The object-literal reader stays as a fallback, newest shape first: it costs
// nothing, and a page still served in the older shape keeps resolving.
function parseStockAnalysisPage(html) {
  const columnar = parseStockAnalysisColumnar(html);
  return columnar.length ? columnar : parseStockAnalysisObjects(html);
}

// Anchored on `holdingsTable:` so a related-ETFs or peer table elsewhere on
// the page, which uses the same columns/rows shape, is never read as the
// fund's membership. Symbol and name are found by name in `columns`, never by
// position: the object format already swapped n,s once.
function parseStockAnalysisColumnar(html) {
  const anchor = html.indexOf('holdingsTable:');
  if (anchor < 0) return [];
  const head = /data:\{columns:(\[[^\]]*\]),rows:\[/g;
  head.lastIndex = anchor;
  const m = head.exec(html);
  if (!m) return [];
  let columns;
  try { columns = JSON.parse(m[1]); } catch { return []; }
  const si = columns.indexOf('s');
  const ni = columns.indexOf('n');
  if (si < 0 || ni < 0) return [];

  const out = [];
  const seen = new Set();
  for (const cells of scanLiteralRows(html, head.lastIndex)) {
    const raw = cells[si];
    if (typeof raw !== 'string') continue;
    const symbol = cleanSymbol(raw);
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    const name = typeof cells[ni] === 'string' ? cells[ni].trim() : '';
    out.push({ symbol, name: name || symbol });
  }
  return out;
}

// Reads `[cell,…],[cell,…]…]` starting at `pos` (just inside `rows:[`). Cells
// are JSON strings or bare JS literals (.13, -.11, null). Strings are decoded;
// bare literals are returned as `null` because only the string columns are
// used. Stops at the closing bracket, or at anything it does not recognise —
// a malformed payload yields the rows read so far, never a guess.
function scanLiteralRows(text, pos) {
  const rows = [];
  const cell = /\s*("(?:\\.|[^"\\])*"|[^,\]"[{]*)\s*([,\]])/y;
  while (pos < text.length) {
    while (text[pos] === ',' || /\s/.test(text[pos] || '')) pos++;
    if (text[pos] !== '[') break;          // `]` closes rows; anything else is unexpected
    pos++;
    const cells = [];
    let closed = false;
    while (true) {
      cell.lastIndex = pos;
      const c = cell.exec(text);
      if (!c) break;
      pos = cell.lastIndex;
      if (c[1].startsWith('"')) {
        try { cells.push(JSON.parse(c[1])); } catch { cells.push(null); }
      } else {
        cells.push(null);
      }
      if (c[2] === ']') { closed = true; break; }
    }
    if (!closed) break;
    rows.push(cells);
  }
  return rows;
}

function parseStockAnalysisObjects(html) {
  const out = [];
  const seen = new Set();
  // Field order is not a contract: the source changed n,s into s,n. Match
  // each holding row first, then read the named string fields independently.
  for (const match of html.matchAll(/\{no:\d+,[^{}]*\}/g)) {
    const name = match[0].match(/(?:^|,)n:("(?:\\.|[^"\\])*")/);
    const ticker = match[0].match(/(?:^|,)s:("(?:\\.|[^"\\])*")/);
    if (!name || !ticker) continue;
    try {
      const symbol = cleanSymbol(JSON.parse(ticker[1]));
      if (!symbol || seen.has(symbol)) continue;
      seen.add(symbol);
      out.push({ symbol, name: JSON.parse(name[1]).trim() || symbol });
    } catch { /* Ignore malformed rows rather than guessing a ticker. */ }
  }
  return out;
}

// Fields are quoted only when they contain a comma ("20,013,978.00"), so a
// split on commas alone corrupts every row after the first quoted number.
function splitCsvLine(line) {
  const cells = [];
  let cur = '', inQuotes = false;
  for (const ch of line) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ',' && !inQuotes) { cells.push(cur); cur = ''; }
    else cur += ch;
  }
  cells.push(cur);
  return cells;
}

// Funds whose issuer serves the full list, with the URL and parser for each.
//
// Procure (UFO) is absent on purpose: its fund page publishes only a top-10
// table, and the only full lists are semi-annual Schedule-of-Investments
// spreadsheets, the newest dated April 2025. A four-month-old membership is not
// an improvement on a capped current one, so UFO stays on StockAnalysis.
// `source` is the key its health is recorded under (HOLDINGS_SOURCES below).
const ISSUER_SOURCES = {
  QTUM: { source: 'defiance', url: 'https://www.defianceetfs.com/qtum-full-holdings/', parse: parseDefiance },
  CIBR: { source: 'firsttrust', url: 'https://www.ftportfolios.com/Retail/Etf/EtfHoldings.aspx?Ticker=CIBR', parse: parseFirstTrust },
  // Two hops: the CSV filename carries the as-of date, so it has to be read off
  // the fund page rather than constructed.
  URA:  { source: 'globalx', url: 'https://www.globalxetfs.com/funds/ura/', parse: parseGlobalXCsv, csvFrom: 'ura' },
  HYDR: { source: 'globalx', url: 'https://www.globalxetfs.com/funds/hydr/', parse: parseGlobalXCsv, csvFrom: 'hydr' },
};

async function fetchIssuer(sym) {
  const src = ISSUER_SOURCES[sym];
  const resp = await fetchSource(src.url);
  if (!resp.ok) throw new Error(`issuer ${sym} ${resp.status}`);
  let body = await resp.text();

  if (src.csvFrom) {
    const m = body.match(new RegExp(`https?://[^"'\\\\\\s]*${src.csvFrom}_full-holdings_\\d+\\.csv`, 'i'));
    if (!m) {
      const embedded = parseGlobalXPage(body);
      if (embedded.length) return embedded;
      throw new Error(`issuer ${sym}: no holdings CSV or embedded list`);
    }
    const csv = await fetchSource(m[0]);
    if (!csv.ok) throw new Error(`issuer ${sym} csv ${csv.status}`);
    body = await csv.text();
  }

  const out = src.parse(body);
  if (!out.length) throw new Error(`issuer ${sym}: no holdings parsed`);
  return out;
}

// ─── Everyone else: StockAnalysis.com (top ~25 by weight) ────────────────────
// The old JSON API (/api/symbol/e/<sym>/holdings) started returning 404, so
// primary is now the holdings page itself: the SvelteKit payload embeds rows
// as JS object literals like {no:7,n:"ASML Holding N.V.",s:"$ASML",...}. The
// API is still tried first in case it comes back.
async function fetchStockAnalysis(sym) {
  const out = [];
  const seen = new Set();
  const push = (rawSym, rawName) => {
    const symbol = cleanSymbol(rawSym);
    if (!symbol || seen.has(symbol)) return;
    seen.add(symbol);
    out.push({ symbol, name: (rawName || symbol).trim() });
  };

  const resp = await fetchSource(`https://stockanalysis.com/api/symbol/e/${sym}/holdings`);
  if (resp.ok) {
    const j = await resp.json().catch(() => null);
    for (const h of j?.data?.holdings || []) push(h.s, h.n);
  }

  if (!out.length) {
    const page = await fetchSource(`https://stockanalysis.com/etf/${sym.toLowerCase()}/holdings/`);
    if (!page.ok) throw new Error(`StockAnalysis answered HTTP ${page.status} for the ${sym} holdings page`);
    const html = await page.text();
    for (const row of parseStockAnalysisPage(html)) push(row.symbol, row.name);
  }

  // Worded for the page, not just the log: this sentence is what a reader sees
  // when a fund has no curated fallback. It is the case a retry cannot fix —
  // the page arrived and this parser could not read it.
  if (!out.length) throw new Error(`StockAnalysis returned the ${sym} holdings page, but no holdings could be read from it`);
  return out;
}

// ─── Source health, for /status ──────────────────────────────────────────────
// On 2026-12-09 StockAnalysis reshaped its payload and this module read nothing
// from any fund it serves. Eleven US drilldowns broke at once and /status stayed
// green: the only trace was a console.warn per fund, in a terminal nobody reads.
//
// So every fetch from a source is recorded against that source, keyed by fund:
// one file per source (healthLog's `holdings-<source>`), holding each fund's
// latest outcome and when the source last returned anything at all. That is
// what lets systemStatus.js tell one fund blipping (a warning at most) from a
// source that returns nothing for every fund it is asked for (a failure).
// A union fund records its two halves apart, so an issuer site going dark is
// visible even while StockAnalysis keeps its page filled.
//
// The record is read-modify-written, and the gateway and every session worker
// fetch holdings, so two fetches finishing in the same instant in different
// processes can drop one fund's update. The next fetch of that fund restores
// it; a lock would cost more than that is worth.
const HOLDINGS_SOURCES = {
  stockanalysis: 'StockAnalysis',
  ssga: 'State Street (SPDR xlsx)',
  defiance: 'Defiance (QTUM)',
  firsttrust: 'First Trust (CIBR)',
  globalx: 'Global X (URA, HYDR)',
};

// Shown on the sector page and on /status, so worded for a reader.
const describeFailure = (e) => (e?.name === 'TimeoutError' ? 'the holdings source did not answer within 12 seconds' : String(e?.message || e));

function noteHoldingsOutcome(source, sym, { ok, count = null, error = null }, at = new Date()) {
  try {
    const name = `holdings-${source}`;
    const prev = readOne(name) || {};
    const iso = new Date(at).toISOString();
    const fund = ok ? { ok: true, at: iso, count } : { ok: false, at: iso, error: String(error).slice(0, 300) };
    noteRecord(name, {
      label: HOLDINGS_SOURCES[source] || source,
      lastOkAt: ok ? iso : prev.lastOkAt || null,
      lastOkFund: ok ? sym : prev.lastOkFund || null,
      funds: { ...(prev.funds || {}), [sym]: fund },
    });
  } catch { /* health logging must never break the fetch it is watching */ }
}

/** Runs one source's fetch for one fund and records how it went. Rethrows. */
async function fromSource(source, sym, fetcher) {
  try {
    const out = await fetcher(sym);
    noteHoldingsOutcome(source, sym, { ok: true, count: out.length });
    return out;
  } catch (e) {
    noteHoldingsOutcome(source, sym, { ok: false, error: describeFailure(e) });
    throw e;
  }
}

/**
 * Union of the issuer's list and StockAnalysis's, issuer first.
 *
 * Union rather than "issuer instead of", because neither source dominates and
 * the first attempt at this made three drilldowns WORSE — measured, which is
 * the only reason it was caught:
 *
 *      fund    StockAnalysis   issuer alone
 *      QTUM              21              68
 *      CIBR              21              38
 *      URA               13              12
 *      HYDR              14               7
 *
 * The issuer files are complete but list foreign lines in Bloomberg form, which
 * this module drops as unpriceable; StockAnalysis is capped at 25 but has
 * already resolved the dual-listed names to their US tickers. Taking both keeps
 * every name either one can name correctly, and cannot return fewer than the
 * capped list it replaced.
 *
 * If the issuer fetch fails outright, the StockAnalysis list still stands on its
 * own, so a fund site changing shape degrades to the old behaviour rather than
 * emptying a page.
 */
async function fetchIssuerUnion(sym) {
  const errors = [];
  const [issuer, fallback] = await Promise.all([
    fromSource(ISSUER_SOURCES[sym].source, sym, fetchIssuer).catch(e => {
      console.warn(`[etfHoldings] ${sym} issuer fetch failed (${e.message}); using StockAnalysis alone`);
      errors.push(`the issuer site failed (${e.message})`);
      return [];
    }),
    fromSource('stockanalysis', sym, fetchStockAnalysis).catch(e => { errors.push(e.message); return []; }),
  ]);
  const out = [...issuer];
  const seen = new Set(issuer.map(h => h.symbol));
  for (const h of fallback) {
    if (seen.has(h.symbol)) continue;
    seen.add(h.symbol);
    out.push(h);
  }
  if (!out.length) throw new Error(errors.length ? errors.join('; ') : `neither source listed any holdings for ${sym}`);
  return out;
}

// Why the last fetch for a fund failed, kept so the route can tell the page
// something truer than "please try again". Cleared on the next success.
const lastFailure = {}; // sym -> message
const holdingsFailure = (symbol) => lastFailure[symbol.toUpperCase()] || null;

// Returns [{ symbol, name }] for the ETF, or null if it can't be resolved.
async function getEtfHoldings(symbol) {
  const sym = symbol.toUpperCase();
  const hit = cache[sym];
  if (hit && Date.now() - hit.ts < TTL) return hit.data;
  if (inflight[sym]) return inflight[sym];

  inflight[sym] = (async () => {
    try {
      let data;
      if (SSGA_FUNDS.has(sym)) {
        data = await fromSource('ssga', sym, fetchSSGA);
      } else if (ISSUER_SOURCES[sym]) {
        data = await fetchIssuerUnion(sym);
      } else {
        data = await fromSource('stockanalysis', sym, fetchStockAnalysis);
      }
      cache[sym] = { data, ts: Date.now() };
      delete lastFailure[sym];
      return data;
    } catch (e) {
      console.warn(`[etfHoldings] ${sym} failed: ${e.message}`);
      lastFailure[sym] = describeFailure(e);
      return hit ? hit.data : null; // stale beats nothing
    } finally {
      delete inflight[sym];
    }
  })();
  return inflight[sym];
}

module.exports = {
  getEtfHoldings,
  holdingsFailure,
  HOLDINGS_SOURCES,
  // Exported for tests: the parsers are pure, so they are checked against
  // trimmed real responses rather than by hitting five fund websites.
  parseDefiance, parseFirstTrust, parseGlobalXCsv, parseGlobalXPage, parseStockAnalysisPage,
  splitCsvLine, cleanSymbol, ISSUER_SOURCES,
};
