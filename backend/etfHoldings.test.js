const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// getEtfHoldings records every fetch for /status. Point that at a scratch
// directory before anything loads healthLog, or these stubbed fetches would
// land in the real backend/data/health and show on the status page.
process.env.HEALTH_LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'holdings-health-'));
const { readOne } = require('./healthLog');

const {
  parseDefiance, parseFirstTrust, parseGlobalXCsv, splitCsvLine, cleanSymbol, ISSUER_SOURCES,
  parseGlobalXPage, parseStockAnalysisPage, getEtfHoldings, holdingsFailure, HOLDINGS_SOURCES,
} = require('./etfHoldings');

// Fixtures are trimmed real responses, captured 2026-08-13. The parsers are
// pure, so they are tested here rather than by hitting five fund websites —
// but every shape below (the stray non-holdings table, the quoted thousands
// separators, the Bloomberg country codes) is one the live pages actually
// contain, not an invented edge case.

const DEFIANCE_QTUM = `
<table><tr><th>Ticker</th><th>Name</th></tr>
  <tr><td>ARQQ</td><td >Arqit Quantum Inc</td><td>G0454E113</td><td >2.31%</td><td>1,204,996</td></tr>
  <tr><td>IONQ</td><td >Ionq Inc</td><td>46222L108</td><td >0.89%</td><td>1,138,941</td></tr>
  <tr><td>RGTI</td><td >Rigetti Computing Inc</td><td>76655K102</td><td >0.72%</td><td>2,004,111</td></tr>
</table>
<table><tr><td>Fund inception</td><td>September 2018</td><td>not a holding</td></tr></table>`;

const FIRST_TRUST_CIBR = `
<table>
  <tr><td>Palo Alto Networks, Inc.</td><td>PANW</td><td>697435105</td><td>Software</td><td align="right">4,016,403</td></tr>
  <tr><td>CrowdStrike Holdings, Inc.</td><td>CRWD</td><td>22788C105</td><td>Software</td><td align="right">1,200,000</td></tr>
</table>`;

const GLOBALX_URA_CSV = [
  'Global X Uranium ETF',
  'Fund Holdings Data as of 08/12/2026',
  '% of Net Assets,Ticker,Name,SEDOL,Market Price ($),Shares Held,Market Value ($)',
  '22.32,CCO CN,CAMECO CORP,2175672,99.09,"14,000,000.00","1,387,260,000.00"',
  '6.19,OKLO,OKLO INC,BMD78K7,45.13,"8,679,272.00","391,695,545.36"',
  '3.35,EFR CN,ENERGY FUELS INC,2310624,11.20,"1,000,000.00","11,200,000.00"',
  '1.80,YCA LN,YELLOW CAKE PLC,BF50RG4,8.10,"500,000.00","4,050,000.00"',
  '0.14,MGA CN,MEGA URANIUM LTD,2817833,0.438108234155149,"20,013,978.00","8,768,288.56"',
  ',,CASH,,,,',
  '',
].join('\n');

describe('parseDefiance', () => {
  const rows = parseDefiance(DEFIANCE_QTUM);

  test('reads ticker and name in issuer column order', () => {
    assert.deepEqual(rows[0], { symbol: 'ARQQ', name: 'Arqit Quantum Inc' });
  });

  // The whole reason this parser exists: StockAnalysis's free tier caps at the
  // top 25 by weight, and QTUM is near equal-weight, so the three names anyone
  // opens a quantum fund to see were below the cut.
  test('reaches the small positions the capped source omits', () => {
    for (const s of ['IONQ', 'RGTI']) {
      assert.ok(rows.some(r => r.symbol === s), `${s} missing`);
    }
  });

  test('ignores tables that are not holdings', () => {
    assert.equal(rows.length, 3);
    assert.ok(!rows.some(r => r.name.includes('inception')));
  });
});

describe('parseFirstTrust', () => {
  test('reads the opposite column order without confusing name for ticker', () => {
    const rows = parseFirstTrust(FIRST_TRUST_CIBR);
    assert.deepEqual(rows[0], { symbol: 'PANW', name: 'Palo Alto Networks, Inc.' });
    assert.equal(rows.length, 2);
  });
});

describe('splitCsvLine', () => {
  // Global X quotes only the fields containing commas, so a naive split shifts
  // every column after the first thousands-separated number.
  test('keeps quoted commas inside their field', () => {
    assert.deepEqual(
      splitCsvLine('22.32,CCO CN,CAMECO CORP,2175672,99.09,"14,000,000.00"'),
      ['22.32', 'CCO CN', 'CAMECO CORP', '2175672', '99.09', '14,000,000.00'],
    );
  });
});

describe('parseGlobalXCsv', () => {
  const rows = parseGlobalXCsv(GLOBALX_URA_CSV);

  test('skips the title preamble and finds the header row', () => {
    assert.ok(rows.length > 0);
    assert.ok(!rows.some(r => r.name.includes('Fund Holdings Data')));
  });

  test('maps a confirmed dual listing to its US ticker', () => {
    // Cameco is 22.3% of URA and was dropped by both sources before this.
    const ccj = rows.find(r => r.symbol === 'CCJ');
    assert.ok(ccj, 'Cameco missing');
    assert.equal(ccj.name, 'CAMECO CORP');
    assert.ok(rows.some(r => r.symbol === 'UUUU'), 'Energy Fuels missing');
  });

  test('drops foreign lines with no US listing rather than inventing one', () => {
    // "MGA CN" must not become "MGA" (Magna International) and "YCA LN" must
    // not become "YCA". A generated ticker that prices while naming the wrong
    // company is worse than a missing row.
    for (const s of ['MGA', 'YCA', 'CCO']) {
      assert.ok(!rows.some(r => r.symbol === s), `invented ${s}`);
    }
  });

  test('drops the cash row', () => {
    assert.ok(!rows.some(r => /cash/i.test(r.name)));
  });

  test('returns nothing rather than guessing when the header is absent', () => {
    assert.deepEqual(parseGlobalXCsv('no header here\njust,some,text'), []);
  });
});

describe('cleanSymbol', () => {
  test('resolves mapped foreign tickers and rejects unmapped ones', () => {
    assert.equal(cleanSymbol('CCO CN'), 'CCJ');
    assert.equal(cleanSymbol('7203 JP'), 'TM');
    assert.equal(cleanSymbol('U-U CN'), null);   // explicitly dropped
    assert.equal(cleanSymbol('336260 KS'), null); // unmapped, has a space
    assert.equal(cleanSymbol('BRK.B'), 'BRK.B');
  });

  test('supports the new exchange tags without inventing US symbols', () => {
    assert.equal(cleanSymbol('@TSX-CCO'), 'CCJ');
    assert.equal(cleanSymbol('@TSX-NXE'), 'NXE');
    assert.equal(cleanSymbol('@TSX-DML'), 'DNN');
    assert.equal(cleanSymbol('@TSX-EFR'), 'UUUU');
    assert.equal(cleanSymbol('@TSX-MGA'), null);
    assert.equal(cleanSymbol('@LON-KAP'), null);
    assert.equal(cleanSymbol('=n/a'), null);
    assert.equal(cleanSymbol('N/A'), null);
  });
});

// Shape captured from Global X's redesigned page on 2026-11-01. The public
// table shows only three holdings, but the streamed component has all rows.
const embeddedHoldings = [
  { ticker: 'CCO CN', name: 'CAMECO CORP' },
  { ticker: 'U-U CN', name: 'SPROTT PHYSICAL URANIUM TR' },
  { ticker: 'NXE CN', name: 'NEXGEN ENERGY LTD' },
  { ticker: 'OKLO', name: 'OKLO INC' },
  { ticker: 'DML CN', name: 'DENISON MINES CORP' },
  { ticker: '', name: 'CASH' },
];
const streamRecord = `96:${JSON.stringify(['$', 'div', null, { children: { holdings: embeddedHoldings } }])}\n`;
const GLOBALX_PAGE = `<table><tr><td>CCO CN</td></tr></table>
<script>self.__next_f.push([0])</script>
<script>self.__next_f.push(${JSON.stringify([1, streamRecord.slice(0, 100)])})</script>
<script>self.__next_f.push(${JSON.stringify([1, streamRecord.slice(100)])})</script>`;
const STOCKANALYSIS_PAGE = `<script>data:[
{no:1,s:"$CCJ",n:"Cameco Corporation",holdingWeight:23.61},
{no:2,s:"@TSX-NXE",n:"NexGen Energy Ltd.",holdingWeight:6.3},
{no:3,n:"Centrus Energy Corp.",s:"$LEU",holdingWeight:1.2},
{no:4,s:"@TSX-MGA",n:"Mega Uranium",holdingWeight:.1},
{no:5,s:"=n/a",n:"Cash",holdingWeight:.1}]
</script>`;

describe('redesigned holdings sources', () => {
  test('reads the full embedded issuer list across stream chunks', () => {
    assert.deepEqual(parseGlobalXPage(GLOBALX_PAGE), [
      { symbol: 'CCJ', name: 'CAMECO CORP' },
      { symbol: 'NXE', name: 'NEXGEN ENERGY LTD' },
      { symbol: 'OKLO', name: 'OKLO INC' },
      { symbol: 'DNN', name: 'DENISON MINES CORP' },
    ]);
  });

  test('ignores unrelated and malformed issuer scripts', () => {
    assert.deepEqual(parseGlobalXPage('<script>throw new Error("Do not execute page scripts")</script><script>self.__next_f.push([invalid])</script>'), []);
  });

  test('supports both fallback field orders and known foreign aliases', () => {
    assert.deepEqual(parseStockAnalysisPage(STOCKANALYSIS_PAGE), [
      { symbol: 'CCJ', name: 'Cameco Corporation' },
      { symbol: 'NXE', name: 'NexGen Energy Ltd.' },
      { symbol: 'LEU', name: 'Centrus Energy Corp.' },
    ]);
  });

  test('decodes quoted company names and deduplicates tickers', () => {
    const row = `{no:1,s:"$TEST",n:${JSON.stringify('A "Quoted" Company')}}`;
    assert.deepEqual(parseStockAnalysisPage(`${row}${row}`), [{ symbol: 'TEST', name: 'A "Quoted" Company' }]);
  });

  test('fetches modern issuer holdings and retains fallback-only names', async t => {
    const urls = [];
    t.mock.method(global, 'fetch', async url => {
      urls.push(url);
      if (url.includes('globalxetfs.com')) return new Response(GLOBALX_PAGE);
      if (url.includes('/api/')) return new Response('', { status: 404 });
      return new Response(STOCKANALYSIS_PAGE);
    });
    const rows = await getEtfHoldings('URA');
    assert.deepEqual(rows.map(row => row.symbol), ['CCJ', 'NXE', 'OKLO', 'DNN', 'LEU']);
    assert.equal(rows[0].name, 'CAMECO CORP');
    assert.equal(urls.length, 3);
  });

  test('the fallback remains usable when the issuer is unavailable', async t => {
    t.mock.method(global, 'fetch', async url => {
      if (url.includes('globalxetfs.com')) return new Response('', { status: 503 });
      if (url.includes('/api/')) return new Response('', { status: 404 });
      return new Response(STOCKANALYSIS_PAGE);
    });
    const rows = await getEtfHoldings('HYDR');
    assert.deepEqual(rows.map(row => row.symbol), ['CCJ', 'NXE', 'LEU']);
  });
});

// Trimmed from stockanalysis.com/etf/ufo/holdings/ on 2026-12-09. Rows stopped
// being {no:1,s:…,n:…} objects and became positional arrays whose meaning is
// given by the adjacent `columns` list. Numbers are JS literals (.13, -.11),
// so the rows are not JSON. The format change emptied every StockAnalysis fund
// at once: Space Technology (UFO) showed "holdings could not be loaded".
const STOCKANALYSIS_COLUMNAR_PAGE = `<script>{relatedEtfs:{data:{columns:["s","n"],rows:[["$ARKX","ARK Space Exploration ETF"]]}},`
  + `holdingsTable:{query:{type:"a",index:"holdings",holdingsOf:"UFO",main:"holdingWeight",sortDirection:"desc",columns:["no","s","n","holdingWeight","holdingShares","price","change"],count:null},`
  + `data:{columns:["s","n","holdingWeight","holdingShares","price","change"],rows:[`
  + `["$SPCX","Space Exploration Technologies Corp.",14.37,433509,135.125,5.4],`
  + `["$GRMN","Garmin Ltd.",5.5,75600,287.05,.13],`
  + `["$TRMB","Trimble Inc.",4.94,361676,54.76,-.11],`
  + `["@TSX-MDA","MDA Space Ltd.",3.66,460269,44.8,2.03],`
  + `["$GSAT","Globalstar, Inc.",3.54,163509,86.75,.49],`
  + `["@TYO-9412","SKY Perfect JSAT Corporation",1.18,426767,1771,.68],`
  + `["$HAWK","HawkEye 360, Inc.",1.17,236031,18.99,null]],noStart:1},resultsCount:25,paginated:false,hasShares:true}}</script>`;

describe('StockAnalysis columnar payload (2026-12)', () => {
  test('reads symbol and name from the holdings table rows', () => {
    assert.deepEqual(parseStockAnalysisPage(STOCKANALYSIS_COLUMNAR_PAGE), [
      { symbol: 'SPCX', name: 'Space Exploration Technologies Corp.' },
      { symbol: 'GRMN', name: 'Garmin Ltd.' },
      { symbol: 'TRMB', name: 'Trimble Inc.' },
      // @TSX-MDA and @TYO-9412 have no confirmed US line, so they are dropped
      // rather than guessed — same rule as the object-literal format.
      { symbol: 'GSAT', name: 'Globalstar, Inc.' },
      { symbol: 'HAWK', name: 'HawkEye 360, Inc.' },
    ]);
  });

  test('ignores tables on the page that are not the holdings table', () => {
    const rows = parseStockAnalysisPage(STOCKANALYSIS_COLUMNAR_PAGE);
    assert.ok(!rows.some(r => r.symbol === 'ARKX'));
  });

  test('locates symbol and name by the columns list, not by position', () => {
    const page = `holdingsTable:{data:{columns:["holdingWeight","n","price","s"],rows:[[4.66,"Rocket Lab Corporation",57.14,"$RKLB"],[1.2,"A \\"Quoted\\" Co, Inc.",1,"$TEST"]]}}`;
    assert.deepEqual(parseStockAnalysisPage(page), [
      { symbol: 'RKLB', name: 'Rocket Lab Corporation' },
      { symbol: 'TEST', name: 'A "Quoted" Co, Inc.' },
    ]);
  });

  test('a holdings table without symbol and name columns yields nothing', () => {
    assert.deepEqual(parseStockAnalysisPage('holdingsTable:{data:{columns:["price","change"],rows:[[1,2]]}}'), []);
  });

  test('a fund served only by StockAnalysis resolves end to end', async t => {
    t.mock.method(global, 'fetch', async url => {
      if (url.includes('/api/')) return new Response('{"status":404}', { status: 404 });
      return new Response(STOCKANALYSIS_COLUMNAR_PAGE);
    });
    const rows = await getEtfHoldings('UFO');
    assert.deepEqual(rows.map(r => r.symbol), ['SPCX', 'GRMN', 'TRMB', 'GSAT', 'HAWK']);
    assert.equal(holdingsFailure('UFO'), null);
  });

  // What the page shows when a fund has no curated fallback. Before, every
  // failure read "please try again", including this one, which no retry fixes.
  test('an unreadable page is reported as such, not as a transient failure', async t => {
    t.mock.method(global, 'fetch', async url => {
      if (url.includes('/api/')) return new Response('{"status":404}', { status: 404 });
      return new Response('<html>a page in some future shape</html>');
    });
    assert.equal(await getEtfHoldings('REMX'), null);
    assert.equal(holdingsFailure('remx'), 'StockAnalysis returned the REMX holdings page, but no holdings could be read from it');
  });

  test('an HTTP failure names the status', async t => {
    t.mock.method(global, 'fetch', async () => new Response('', { status: 503 }));
    assert.equal(await getEtfHoldings('ICLN'), null);
    assert.match(holdingsFailure('ICLN'), /HTTP 503/);
  });
});

describe('ISSUER_SOURCES', () => {
  // Measured, not assumed: the first version of this change routed UFO to
  // Procure's fund page, which publishes only a top-10 table — 10 names against
  // StockAnalysis's 24. The only full Procure lists are semi-annual
  // Schedule-of-Investments files, four months stale. An issuer source is only
  // worth having when it beats what it replaces.
  test('does not route UFO to its issuer', () => {
    assert.equal(ISSUER_SOURCES.UFO, undefined);
  });

  test('covers the funds whose issuers do serve a full current list', () => {
    assert.deepEqual(Object.keys(ISSUER_SOURCES).sort(), ['CIBR', 'HYDR', 'QTUM', 'URA']);
  });

  test('every source declares a URL and a parser', () => {
    for (const [sym, src] of Object.entries(ISSUER_SOURCES)) {
      assert.match(src.url, /^https:\/\//, `${sym} url`);
      assert.equal(typeof src.parse, 'function', `${sym} parser`);
    }
  });
});

// What /status reads (systemStatus.js, "ETF holdings sources"). Each source
// keeps every fund's latest outcome, so "one fund blipped" and "the source
// returns nothing for every fund" can be told apart there.
describe('source health records', () => {
  test('each source records each fund it was asked for, and a union records its two halves apart', async t => {
    t.mock.method(global, 'fetch', async url => {
      if (url.includes('defianceetfs.com')) return new Response('<html>no holdings table any more</html>');
      if (url.includes('ssga.com')) return new Response('', { status: 404 });
      if (url.includes('/api/')) return new Response('', { status: 404 });
      if (url.includes('/robo/')) return new Response('<html>a page in some future shape</html>');
      return new Response(STOCKANALYSIS_COLUMNAR_PAGE);
    });
    // QTUM still resolves (StockAnalysis carries it), but its issuer failed,
    // and that is recorded against the issuer, not hidden by the union.
    assert.equal((await getEtfHoldings('QTUM')).length, 5);
    assert.equal(await getEtfHoldings('ROBO'), null);
    assert.equal(await getEtfHoldings('XBI'), null);

    const sa = readOne('holdings-stockanalysis');
    assert.equal(sa.label, 'StockAnalysis');
    assert.deepEqual([sa.funds.QTUM.ok, sa.funds.QTUM.count], [true, 5]);
    assert.equal(sa.funds.ROBO.ok, false);
    assert.match(sa.funds.ROBO.error, /ROBO holdings page, but no holdings could be read/);
    assert.equal(sa.lastOkFund, 'QTUM');

    const defiance = readOne('holdings-defiance');
    assert.equal(defiance.funds.QTUM.ok, false);
    assert.match(defiance.funds.QTUM.error, /issuer QTUM: no holdings parsed/);
    assert.equal(defiance.lastOkAt, null);

    assert.equal(readOne('holdings-ssga').funds.XBI.ok, false);
    assert.match(readOne('holdings-ssga').funds.XBI.error, /SSGA XBI 404/);
  });

  test('a timeout is recorded in words, not as an AbortError', async t => {
    t.mock.method(global, 'fetch', async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); });
    assert.equal(await getEtfHoldings('KRE'), null);
    assert.equal(readOne('holdings-ssga').funds.KRE.error, 'the holdings source did not answer within 12 seconds');
  });

  // A source /status does not list would record into a file nobody reads.
  test('every issuer reports under a source the status page lists', () => {
    for (const [sym, src] of Object.entries(ISSUER_SOURCES)) assert.ok(HOLDINGS_SOURCES[src.source], `${sym} -> ${src.source}`);
    assert.ok(HOLDINGS_SOURCES.stockanalysis && HOLDINGS_SOURCES.ssga);
  });
});
