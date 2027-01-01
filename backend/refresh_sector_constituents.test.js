const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const R = require('./refresh_sector_constituents');

const CSV = [
  'Company Name,Industry,Symbol,Series,ISIN Code',
  'Ashok Leyland Ltd.,Capital Goods,ASHOKLEY,EQ,INE208A01029',
  '"Mahindra & Mahindra, Ltd.",Automobile and Auto Components,M&M,EQ,INE101A01026',
  'Hyundai Motor India Ltd.,Automobile and Auto Components,HYUNDAI,EQ,INE0V6F01027',
].join('\r\n') + '\r\n';

describe('parseConstituentCsv', () => {
  test('reads NSE\'s columns in file order, with quoted names and a BOM', () => {
    assert.deepEqual(R.parseConstituentCsv('\uFEFF' + CSV), [
      { symbol: 'ASHOKLEY', name: 'Ashok Leyland Ltd.', isin: 'INE208A01029' },
      { symbol: 'M&M', name: 'Mahindra & Mahindra, Ltd.', isin: 'INE101A01026' },
      { symbol: 'HYUNDAI', name: 'Hyundai Motor India Ltd.', isin: 'INE0V6F01027' },
    ]);
  });

  test('anything that is not a constituent list throws instead of returning nothing', () => {
    assert.throws(() => R.parseConstituentCsv('<html><body>Access Denied</body></html>'), /not a constituent list/);
    assert.throws(() => R.parseConstituentCsv('Company Name,Industry,Symbol,Series,ISIN Code\n'), /header only/);
    assert.throws(() => R.parseConstituentCsv(''), /empty file/);
  });
});

describe('diffConstituents', () => {
  const cur = [
    { symbol: 'ASHOKLEY', name: 'Ashok Leyland Ltd.', isin: 'INE208A01029' },
    { symbol: 'EXIDEIND', name: 'Exide Industries Ltd.', isin: 'INE302A01020' },
    { symbol: 'OLDSYM', name: 'Renamed Co', isin: 'INE000000001' },
  ];

  test('additions, removals, and a symbol change matched by ISIN', () => {
    const d = R.diffConstituents(cur, [
      { symbol: 'ASHOKLEY', name: 'Ashok Leyland Ltd.', isin: 'INE208A01029' },
      { symbol: 'HYUNDAI', name: 'Hyundai Motor India Ltd.', isin: 'INE0V6F01027' },
      { symbol: 'NEWSYM', name: 'Renamed Co', isin: 'INE000000001' },
    ]);
    assert.deepEqual(d.added.map(r => r.symbol), ['HYUNDAI']);
    assert.deepEqual(d.removed.map(r => r.symbol), ['EXIDEIND']);
    assert.deepEqual(d.renamed, [{ from: 'OLDSYM', to: 'NEWSYM', name: 'Renamed Co' }]);
    assert.equal(d.changed, true);
  });

  test('the same list is unchanged; a new company name or a new order is a change', () => {
    assert.equal(R.diffConstituents(cur, cur.map(r => ({ ...r }))).changed, false);
    const renamedCo = cur.map(r => (r.symbol === 'ASHOKLEY' ? { ...r, name: 'Ashok Leyland Limited' } : r));
    assert.deepEqual(R.diffConstituents(cur, renamedCo).edited, [{ symbol: 'ASHOKLEY', name: 'Ashok Leyland Limited' }]);
    assert.equal(R.diffConstituents(cur, [...cur].reverse()).changed, true);
  });
});

test('shrinkProblem: a list under half its size is held back; small sectors and growth are not', () => {
  assert.match(R.shrinkProblem(40, 12), /12 stocks against 40/);
  assert.equal(R.shrinkProblem(40, 20), null);
  assert.equal(R.shrinkProblem(3, 1), null, 'too small to judge');
  assert.equal(R.shrinkProblem(19, 22), null);
});

test('every configured file name is an NSE constituent list', () => {
  for (const [key, file] of Object.entries(R.SECTOR_SOURCES)) {
    assert.match(key, /^NSE:NIFTY /);
    assert.match(file, /^ind_nifty[a-z_]+\.csv$/i, key);
  }
});

// ── run(), against a fake Supabase and a fake axios ─────────────────────────

function fakeSupabase(rowsByKey, { failInsert = false } = {}) {
  let nextId = 1000;
  const table = Object.entries(rowsByKey).flatMap(([key, rows]) => rows.map((r, i) => ({ id: nextId++, sector_key: key, sort_order: i + 1, ...r })));
  const ops = [];
  const client = {
    table, ops,
    from() {
      return {
        select(cols) {
          const q = { key: null };
          const result = () => ({ data: table.filter(r => q.key == null || r.sector_key === q.key).map(r => ({ ...r })), error: null });
          const chain = {
            eq(_c, v) { q.key = v; return chain; },
            order() { return Promise.resolve(result()); },
            then(res, rej) { return Promise.resolve(result()).then(res, rej); },
          };
          void cols;
          return chain;
        },
        insert(rows) {
          ops.push(['insert', rows[0]?.sector_key, rows.length]);
          if (failInsert) return Promise.resolve({ error: { message: 'boom' } });
          for (const r of rows) table.push({ id: nextId++, ...r });
          return Promise.resolve({ error: null });
        },
        delete() {
          return {
            in(_c, ids) {
              ops.push(['delete', ids.length]);
              for (const id of ids) { const i = table.findIndex(r => r.id === id); if (i >= 0) table.splice(i, 1); }
              return Promise.resolve({ error: null });
            },
          };
        },
      };
    },
  };
  return client;
}

const csvOf = (rows) => ['Company Name,Industry,Symbol,Series,ISIN Code', ...rows.map(r => `${r.name},X,${r.symbol},EQ,${r.isin}`)].join('\n');
const AUTO_NOW = [
  { symbol: 'ASHOKLEY', name: 'Ashok Leyland Ltd.', isin: 'INE208A01029' },
  { symbol: 'EXIDEIND', name: 'Exide Industries Ltd.', isin: 'INE302A01020' },
];
const AUTO_OFFICIAL = [
  { symbol: 'ASHOKLEY', name: 'Ashok Leyland Ltd.', isin: 'INE208A01029' },
  { symbol: 'HYUNDAI', name: 'Hyundai Motor India Ltd.', isin: 'INE0V6F01027' },
];
const BANK = [{ symbol: 'HDFCBANK', name: 'HDFC Bank Ltd.', isin: 'INE040A01034' }];

// Serves AUTO_OFFICIAL for the Auto file, BANK for the Bank file, and 404 for
// every other sector, which run() must report as failed and leave alone.
function fakeAxios({ failHost = null, files = { 'ind_niftyautolist.csv': AUTO_OFFICIAL, 'ind_niftybanklist.csv': BANK } } = {}) {
  const calls = [];
  return {
    calls,
    async get(url) {
      calls.push(url);
      if (failHost && url.includes(failHost)) { const e = new Error('refused'); e.response = { status: 403 }; throw e; }
      const rows = files[url.split('/').pop()];
      if (!rows) { const e = new Error('not found'); e.response = { status: 404 }; throw e; }
      return { data: csvOf(rows) };
    },
  };
}

describe('run', () => {
  const quiet = () => {};

  test('a dry run reports changes and writes nothing', async () => {
    const db = fakeSupabase({ 'NSE:NIFTY AUTO': AUTO_NOW, 'NSE:NIFTY BANK': BANK });
    const s = await R.run({ supabase: db, axios: fakeAxios(), log: quiet });
    assert.equal(s.changed, 1);
    assert.equal(s.same, 1);
    assert.equal(s.written, 0);
    assert.deepEqual(db.ops, []);
  });

  test('--apply inserts the new list before deleting the old rows, and leaves unchanged sectors alone', async () => {
    const db = fakeSupabase({ 'NSE:NIFTY AUTO': AUTO_NOW, 'NSE:NIFTY BANK': BANK });
    const s = await R.run({ supabase: db, axios: fakeAxios(), apply: true, log: quiet });
    assert.equal(s.written, 1);
    assert.deepEqual(db.ops, [['insert', 'NSE:NIFTY AUTO', 2], ['delete', 2]]);
    const auto = db.table.filter(r => r.sector_key === 'NSE:NIFTY AUTO').sort((a, b) => a.sort_order - b.sort_order);
    assert.deepEqual(auto.map(r => [r.symbol, r.sort_order]), [['ASHOKLEY', 1], ['HYUNDAI', 2]]);
    assert.equal(db.table.filter(r => r.sector_key === 'NSE:NIFTY BANK').length, 1);
  });

  test('a listed sector missing from the table is added', async () => {
    const db = fakeSupabase({ 'NSE:NIFTY AUTO': AUTO_OFFICIAL });
    const s = await R.run({ supabase: db, axios: fakeAxios(), apply: true, log: quiet });
    assert.equal(s.written, 1);
    assert.deepEqual(db.ops, [['insert', 'NSE:NIFTY BANK', 1]]);
  });

  test('sectors whose file cannot be fetched are reported as failed and untouched', async () => {
    const db = fakeSupabase({ 'NSE:NIFTY AUTO': AUTO_NOW, 'NSE:NIFTY BANK': BANK });
    const s = await R.run({ supabase: db, axios: fakeAxios(), apply: true, log: quiet });
    assert.equal(s.failed.length, Object.keys(R.SECTOR_SOURCES).length - 2, 'every sector the fake does not serve');
    assert.ok(s.failed.includes('NSE:NIFTY IT'));
  });

  test('falls back to NSE\'s archive when niftyindices.com refuses', async () => {
    const ax = fakeAxios({ failHost: 'niftyindices' });
    const db = fakeSupabase({ 'NSE:NIFTY AUTO': AUTO_NOW, 'NSE:NIFTY BANK': BANK });
    const s = await R.run({ supabase: db, axios: ax, apply: true, log: quiet });
    assert.equal(s.written, 1);
    assert.ok(ax.calls.some(u => u === 'https://nsearchives.nseindia.com/content/indices/ind_niftyautolist.csv'));
  });

  test('a list that shrank sharply is held back unless --force', async () => {
    const big = Array.from({ length: 10 }, (_, i) => ({ symbol: `S${i}`, name: `Stock ${i}`, isin: `INE00000000${i}` }));
    const files = { 'ind_niftyautolist.csv': big.slice(0, 3) };
    let db = fakeSupabase({ 'NSE:NIFTY AUTO': big });
    let s = await R.run({ supabase: db, axios: fakeAxios({ files }), apply: true, log: quiet });
    assert.deepEqual(s.skipped, ['NSE:NIFTY AUTO']);
    assert.deepEqual(db.ops, []);
    db = fakeSupabase({ 'NSE:NIFTY AUTO': big });
    s = await R.run({ supabase: db, axios: fakeAxios({ files }), apply: true, force: true, log: quiet });
    assert.equal(s.written, 1);
  });

  test('a failed insert deletes nothing', async () => {
    const db = fakeSupabase({ 'NSE:NIFTY AUTO': AUTO_NOW, 'NSE:NIFTY BANK': BANK }, { failInsert: true });
    const s = await R.run({ supabase: db, axios: fakeAxios(), apply: true, log: quiet });
    assert.ok(s.failed.includes('NSE:NIFTY AUTO'));
    assert.deepEqual(db.ops, [['insert', 'NSE:NIFTY AUTO', 2]]);
    assert.equal(db.table.filter(r => r.sector_key === 'NSE:NIFTY AUTO').length, 2, 'the old list is intact');
  });
});
