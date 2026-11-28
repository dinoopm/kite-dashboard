const { test } = require('node:test');
const assert = require('node:assert/strict');
// No network: persistence goes to an in-memory stand-in for signal_emissions.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test-key';
const { recordIndiaRiskRegime, recordRiskRegime } = require('./record');

function database() {
  const rows = [];
  const db = { from: () => {
    const filters = [];
    const query = {
      select: () => query, eq: (k, v) => { filters.push([k, v]); return query; }, order: () => query,
      limit: async () => ({ data: rows.filter(r => filters.every(([k, v]) => r[k] === v)).sort((a, b) => b.snap_date.localeCompare(a.snap_date)).slice(0, 1), error: null }),
      upsert: added => ({ select: async () => {
        const fresh = added.filter(row => !rows.some(r => r.signal === row.signal && r.symbol === row.symbol && r.snap_date === row.snap_date));
        rows.push(...fresh); return { data: fresh, error: null };
      } }),
    };
    return query;
  } };
  return { db, rows };
}

const read = (label, date) => ({
  verdict: { label }, ruleVersion: 'india-risk-regime-test', rules: { windowSessions: 21 },
  settled: { date, label, score: label === 'RISK-OFF' ? -2 : 0, scores: { stocksGilts: -1, smallcaps: -1, rupee: 0 }, stocksGilts1mo: -4.2, smallcap1mo: -3.1, rupee1mo: 0.2, usdInr: 92.24 },
});
// 2026-11-27 (Fri) evening IST; the next open is Monday 09:15 IST.
const now = () => new Date('2026-11-27T14:00:00Z');
const deadline = '2026-11-30T03:45:00.000Z';

test('records the first verdict, then only changes, anchored on NIFTY 50', async () => {
  const { db, rows } = database();
  assert.equal((await recordIndiaRiskRegime(read('RISK-OFF', '2026-11-26'), { db, now, deadline })).saved, 1);
  assert.equal((await recordIndiaRiskRegime(read('RISK-OFF', '2026-11-27'), { db, now, deadline })).skipped, 'same verdict; no transition');
  const r = await recordIndiaRiskRegime(read('NEUTRAL', '2026-11-27'), { db, now, deadline });
  assert.equal(r.saved, 1);
  assert.equal(r.priorVerdict, 'RISK-OFF');
  const last = rows.at(-1);
  assert.equal(last.signal, 'india_risk_regime@india-risk-regime-test');
  assert.equal(last.symbol, 'NIFTY 50');
  assert.equal(last.source, 'recorded');
  assert.equal(last.meta.market, 'IN');
  assert.equal(last.meta.verdict, 'NEUTRAL');
  assert.equal(last.meta.inputs.readings.smallcap1mo, -3.1);
  assert.match(last.meta.inputs.source, /ind_close_all/);
});

// Past the next open part of the outcome exists; a row written then would be
// labelled recorded while knowing some of its own answer.
test('refuses a session once the next NSE open has passed', async () => {
  const { db, rows } = database();
  const late = () => new Date('2026-11-30T04:00:00Z');
  const r = await recordIndiaRiskRegime(read('RISK-OFF', '2026-11-27'), { db, now: late, deadline });
  assert.match(r.skipped, /past the next NSE open/);
  assert.equal(rows.length, 0);
});

test('writes nothing without a settled session, and never an older session over a newer one', async () => {
  const { db, rows } = database();
  assert.equal((await recordIndiaRiskRegime({ settled: null, ruleVersion: 'x' }, { db, now })).skipped, 'no settled session');
  await recordIndiaRiskRegime(read('NEUTRAL', '2026-11-27'), { db, now, deadline });
  assert.equal((await recordIndiaRiskRegime(read('RISK-OFF', '2026-11-26'), { db, now, deadline })).skipped, 'older session');
  assert.equal(rows.length, 1);
});

test('the two markets keep separate records', async () => {
  const { db, rows } = database();
  await recordIndiaRiskRegime(read('RISK-OFF', '2026-11-27'), { db, now, deadline });
  const us = { verdict: { label: 'RISK-OFF' }, ruleVersion: 'risk-regime-test', rules: {}, settled: { date: '2026-11-27', label: 'RISK-OFF', score: -2, scores: {}, yield: 4.9 } };
  assert.equal((await recordRiskRegime(us, { db, now })).saved, 1, 'an Indian RISK-OFF is not the US one');
  assert.deepEqual(rows.map(r => [r.symbol, r.meta.market]), [['NIFTY 50', 'IN'], ['SPY', 'US']]);
});
