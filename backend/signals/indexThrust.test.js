const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const iv = require('../indexVolume');
const t = require('./indexThrust');

// scorecard.js builds its Supabase client at load; these tests never reach it.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test-key';
const { indexThrustEntry, runSignalScorecard, MIN_N } = require('./scorecard');

// A synthetic archive on the real file layout. Every index trades a flat 100
// shares a day at a flat close unless a test says otherwise; NIFTY 50 stays at
// 1000 throughout, so excess over it equals raw return and every figure below
// can be checked by hand.
const DATES = iv.weekdaysBetween('2024-01-01', '2024-07-31'); // 153 weekdays
const T = 60; // the thrust session

function archive({ it = {}, bank = {}, holes = [], stale = [], length = 120 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idxthrust-'));
  DATES.slice(0, length).forEach((date, i) => {
    if (holes.includes(i)) return; // never fetched: no file at all
    const row = (vol, close) => [vol, 1, close, close, close * 0.99, close];
    const rows = {
      'NIFTY 50': row(100, 1000),
      'NIFTY IT': row(it.vol?.[i] === undefined ? 100 : it.vol[i], it.close?.(i) ?? 100),
      'NIFTY BANK': row(bank.vol?.[i] === undefined ? 100 : bank.vol[i], bank.close?.(i) ?? 200),
    };
    const day = stale.includes(i) ? { date, rows } : { date, v: iv.STORE_VERSION, rows };
    fs.writeFileSync(path.join(dir, `${date}.json`), JSON.stringify(day));
  });
  return dir;
}

// NIFTY IT: 2.5x volume on an up close at T, a second heavy up day at T+1 (the
// same run, so not a second firing), then +1 a day. NIFTY BANK: 3x on an up
// close at T, flat afterwards. Both on one session.
const IT = { vol: { [T]: 250, [T + 1]: 260 }, close: (i) => (i < T ? 100 : 101 + (i - T)) };
const BANK = { vol: { [T]: 300 }, close: (i) => (i < T ? 200 : 202) };
const names = ['NIFTY BANK', 'NIFTY IT'];

describe('scoreIndexThrust', () => {
  test('fires where volume_thrust fires: the first heavy up day of a run, once', () => {
    const r = t.scoreIndexThrust({ dir: archive({ it: IT, bank: BANK }), names });
    assert.equal(r.available, true);
    assert.deepEqual(r.firings.map(f => [f.symbol, f.date]), [['NIFTY BANK', DATES[T]], ['NIFTY IT', DATES[T]]]);
    assert.equal(r.sessionsFired, 1);
    // NIFTY IT from 101 to 106 over 5 sessions; NIFTY BANK flat; NIFTY 50 flat.
    const itR = (106 - 101) / 101 * 100;
    assert.equal(r.stats['5d'].n, 2);
    assert.ok(Math.abs(r.stats['5d'].medianExcessPct - itR / 2) < 1e-9);
    // One session, so one pooled observation: the average of the two.
    assert.equal(r.pooled['5d'].sessions, 1);
    assert.ok(Math.abs(r.pooled['5d'].medianExcessPct - itR / 2) < 1e-9);
    // The every-session yardstick covers each session whose window resolves.
    assert.equal(r.baseline['5d'].sessions, 120 - 5);
  });

  test('the every-session baseline averages all indices on each session', () => {
    const { sessions } = t.usableSessions(t.loadArchive(archive({ it: IT, bank: BANK })));
    const bench = t.buildThrustSeries(sessions, 'NIFTY 50').bars;
    const series = { 'NIFTY IT': t.buildThrustSeries(sessions, 'NIFTY IT').bars, 'NIFTY BANK': t.buildThrustSeries(sessions, 'NIFTY BANK').bars };
    const b = t.baselineBySession(sessions, series, bench, [5]);
    // Session T: IT +4.95%, BANK 0 -> 2.48%. Session T+10: IT 111 -> 116, BANK 0.
    const expectT = ((106 - 101) / 101 * 100) / 2;
    assert.ok(b['5d'].meanExcessPct > 0);
    assert.ok(Math.abs(b['5d'].medianExcessPct - 0) < 3, 'mostly flat sessions');
    const one = t.baselineBySession(sessions.slice(T, T + 6), Object.fromEntries(Object.entries(series).map(([k, v]) => [k, v.slice(T, T + 6)])), bench.slice(T, T + 6), [5]);
    assert.equal(one['5d'].sessions, 1);
    assert.ok(Math.abs(one['5d'].medianExcessPct - expectT) < 1e-9);
  });

  test('a day an index has no volume blanks its baseline for the next twenty sessions', () => {
    const it = { ...IT, vol: { ...IT.vol, [T - 5]: null } };
    const r = t.scoreIndexThrust({ dir: archive({ it, bank: BANK }), names });
    assert.deepEqual(r.firings.map(f => f.symbol), ['NIFTY BANK']);
  });

  // A weekday with no file is not a holiday — it was never fetched — so
  // counting sessions across it would quietly stretch every horizon.
  test('scoring starts after the last unknown or close-less day, and says so', () => {
    const r = t.scoreIndexThrust({ dir: archive({ it: IT, bank: BANK, holes: [10], stale: [20] }), names });
    assert.equal(r.period.first, DATES[21]);
    assert.equal(r.holes, 2);
    assert.equal(r.firings.length, 2, 'T is still 39 sessions into the usable stretch');
    const late = t.scoreIndexThrust({ dir: archive({ it: IT, bank: BANK, holes: [T - 10] }), names });
    assert.deepEqual(late.firings, [], 'a hole ten sessions before T leaves too short a baseline');
  });

  test('a holiday NSE published no file for is skipped, not a hole', () => {
    const dir = archive({ it: IT, bank: BANK, holes: [10] });
    fs.writeFileSync(path.join(dir, `${DATES[10]}.json`), JSON.stringify({ date: DATES[10], missing: true }));
    const r = t.scoreIndexThrust({ dir, names });
    assert.equal(r.holes, 0);
    assert.equal(r.period.first, DATES[0]);
    assert.equal(r.period.sessions, 119);
  });

  test('refuses to score a short archive and says why', () => {
    const r = t.scoreIndexThrust({ dir: archive({ length: 30 }), names });
    assert.equal(r.available, false);
    assert.match(r.reason, /30 sessions/);
    const stale = t.scoreIndexThrust({ dir: archive({ stale: [100] }), names });
    assert.equal(stale.available, false);
    assert.match(stale.reason, /refetched/);
  });

  test('the universe is the indices the app charts, never the benchmark', () => {
    const u = t.universe();
    assert.ok(u.includes('NIFTY IT') && u.includes('NIFTY FINANCIAL SERVICES'));
    assert.ok(!u.includes('NIFTY 50'));
    assert.ok(u.length >= 25, `only ${u.length}`);
    assert.match(t.RULE_VERSION, /^index-volume-thrust-[0-9a-f]{16}$/);
  });
});

describe('indexThrustEntry', () => {
  const notes = [];
  const quiet = { note: (name, outcome) => notes.push([name, outcome.ok]) }; // never the real health files

  const result = (sessions, edge) => ({
    available: true, ruleVersion: 'index-volume-thrust-x', benchmark: 'NIFTY 50', universe: names, indicesWithData: 2,
    firings: Array.from({ length: sessions * 3 }, (_, i) => ({ symbol: names[i % 2], date: `d${i % sessions}` })),
    sessionsFired: sessions, firstFired: '2022-01-03', lastFired: '2026-11-02', holes: 0,
    period: { first: '2021-12-01', last: '2026-11-25', sessions: 1230 },
    stats: { '10d': { n: sessions * 3, unresolved: 0, hitRate: 0.6, medianPct: 1, meanPct: 1, medianExcessPct: 0.9, meanExcessPct: 0.9, hitRateExcess: 0.6, nExcess: sessions * 3, nNet: 0, medianNetPct: null, meanNetPct: null, hitRateNet: null, outcomesAfterCosts: {}, nAdverse: 0, adverseUnresolved: 0, medianMaxAdversePct: null, worstMaxAdversePct: null } },
    pooled: { '10d': { sessions, unresolved: 1, medianPct: 0.5, meanPct: 0.5, hitRate: 0.55, nExcess: sessions, medianExcessPct: edge, meanExcessPct: edge, hitRateExcess: 0.52 } },
  });

  // Three firings a session would clear the floor on firings alone (3 x 12 =
  // 36); the session count is what decides.
  test('below the floor in SESSIONS it says too few, however many firings', () => {
    const e = indexThrustEntry(() => result(12, 0.8), quiet);
    assert.equal(e.headline.state, 'thin');
    assert.match(e.headline.text, /n=12/);
    assert.match(e.headline.detail, /Only 12 sessions/);
    assert.equal(e.firings, 36);
  });

  test('leads with the session figure against NIFTY 50, and quotes the per-firing one beside it', () => {
    const e = indexThrustEntry(() => result(MIN_N + 5, -0.4), quiet);
    assert.equal(e.headline.state, 'negative');
    assert.equal(e.headline.text, `-0.4% vs NIFTY 50 over 10d (n=${MIN_N + 5})`);
    assert.match(e.headline.detail, /next 10 sessions was -0.4%, over 25 sessions/);
    assert.match(e.headline.detail, /Counted by session/);
    assert.match(e.headline.detail, /median 10-session excess 0.9% over 75 firings/);
    assert.equal(e.source, 'reconstructed');
    assert.equal(e.sessions, MIN_N + 5);
  });

  // Over 2021-26 the charted indices beat NIFTY 50 on most windows anyway; a
  // thrust that merely matches that must not show in the winning colour.
  test('above NIFTY 50 but below an ordinary session is not a win', () => {
    const r = result(MIN_N + 10, 0.08);
    r.baseline = { '10d': { sessions: 1200, medianExcessPct: 0.21, meanExcessPct: 0.19, hitRateExcess: 0.566 } };
    const e = indexThrustEntry(() => r, quiet);
    assert.equal(e.headline.state, 'negative');
    assert.equal(e.headline.text, `+0.08% vs NIFTY 50 over 10d; any session +0.21% (n=${MIN_N + 10})`);
    assert.match(e.headline.detail, /did not improve on what holding them did anyway/);
    r.baseline['10d'].medianExcessPct = -0.1;
    assert.equal(indexThrustEntry(() => r, quiet).headline.state, 'positive');
  });

  test('a missing or unreadable archive is said plainly, never scored', () => {
    assert.equal(indexThrustEntry(() => ({ available: false, reason: 'Not enough usable index history: 0 sessions.' }), quiet).headline.text, 'Index history loading');
    notes.length = 0;
    assert.equal(indexThrustEntry(() => { throw new Error('EACCES'); }, quiet).headline.text, 'Could not be scored');
    assert.deepEqual(notes, [['scorecard-index-thrust', false]], 'an unreadable archive reaches /status, not just a grey badge');
  });

  test('it rides the India scorecard even with no signal_emissions, and only once', async () => {
    const card = await runSignalScorecard({ fetchRows: async () => [], indexThrust: () => indexThrustEntry(() => result(30, 0.2), quiet) });
    const rows = card.signals.filter(s => s.signal === 'index_volume_thrust');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].headline.state, 'positive');
  });
});
