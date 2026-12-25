const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { evaluate, fetchWorkflows } = require('./systemStatus');

const NOW = Date.parse('2026-11-19T12:00:00Z');
const iso = (hoursAgo) => new Date(NOW - hoursAgo * 3600 * 1000).toISOString();
const ok = (hoursAgo, detail = 'ran') => ({ lastOk: true, lastOkAt: iso(hoursAgo), lastRunAt: iso(hoursAgo), lastDetail: detail });
const healthy = () => ({
  tick: { ranAt: iso(0.2), finishedAt: iso(0.2) },
  scheduled: { startedAt: iso(30), tickMs: 30 * 60 * 1000 },
  outcomes: Object.fromEntries(['picks', 'emissions', 'macro', 'usPicks', 'usRiskSeverity', 'riskRegime', 'rrgRotation'].map(k => [`job-${k}`, ok(0.2)])),
});
const find = (r, id) => r.checks.find(c => c.id === id);

describe('evaluate', () => {
  test('a healthy system has no failures and raises no banner', () => {
    const r = evaluate(healthy(), NOW);
    assert.equal(r.ok, true);
    assert.equal(r.counts.fail, 0);
  });

  test('a job that failed several runs in a row is a failure, with its error and streak', () => {
    const i = healthy();
    i.outcomes['job-picks'] = { lastOk: false, lastOkAt: iso(26), lastErrorAt: iso(0.5), lastError: 'statement timeout', consecutiveFailures: 3 };
    const c = find(evaluate(i, NOW), 'job-picks');
    assert.equal(c.state, 'fail');
    assert.match(c.summary, /statement timeout/);
    assert.match(c.summary, /3 runs in a row/);
  });

  // 28 Nov: the first pass after the Mac woke lost one Supabase call, the
  // banner went red and a notification went out, and the next tick fixed it.
  describe('a job failure waits for its retry', () => {
    const failed = (minsAgo, extra = {}) => ({ lastOk: false, lastOkAt: iso(26), lastRunAt: iso(minsAgo / 60), lastErrorAt: iso(minsAgo / 60),
      lastError: 'stock_pick_snapshots: TypeError: fetch failed', consecutiveFailures: 1, ...extra });
    const picks = (i, rec) => { i.outcomes['job-picks'] = rec; return find(evaluate(i, NOW), 'job-picks'); };

    test('the first failure warns, with its error and the retry, and raises no banner', () => {
      const i = healthy();
      const c = picks(i, failed(18));
      assert.equal(c.state, 'warn');
      assert.match(c.summary, /^Failed 18 min ago: stock_pick_snapshots: TypeError: fetch failed/);
      assert.match(c.summary, /retries on the next tick/);
      assert.equal(evaluate(i, NOW).ok, true);
    });

    test('a second failure in a row is a failure', () => {
      const c = picks(healthy(), failed(5, { consecutiveFailures: 2 }));
      assert.equal(c.state, 'fail');
      assert.match(c.summary, /2 runs in a row/);
    });

    // The retry never came: the scheduler stopped, or this job was skipped.
    test('a single failure with no run since for over one and a half ticks is a failure', () => {
      const i = healthy();
      i.tick = { ranAt: iso(50 / 60), finishedAt: iso(50 / 60) }; // the pass that failed, and none since
      const c = picks(i, failed(50));
      assert.equal(c.state, 'fail');
      assert.match(c.summary, /no run since/i);
      assert.equal(picks(i, failed(40)).state, 'warn');
      // The tick length is the scheduler's own record of it; 30 minutes without one.
      i.scheduled = { ...i.scheduled, tickMs: 10 * 60 * 1000 };
      assert.equal(picks(i, failed(20)).state, 'fail');
      i.scheduled = null;
      assert.equal(picks(i, failed(40)).state, 'warn');
      assert.equal(picks(i, failed(50)).state, 'fail');
      // No timestamp to age it by is not a fresh failure.
      assert.equal(picks(i, failed(5, { lastErrorAt: undefined })).state, 'fail');
    });

    test('a success after the failure clears it', () => {
      const c = picks(healthy(), { ...failed(48), lastOk: true, lastOkAt: iso(0.2), lastRunAt: iso(0.2), lastDetail: 'skipped: already current', consecutiveFailures: 0 });
      assert.equal(c.state, 'ok');
      assert.match(c.summary, /skipped: already current/);
    });
  });

  // A job that silently stopped being run — no error, just nothing — while the
  // scheduler keeps ticking. The case nothing else would catch.
  test('a job with no success for longer than its quiet window, while the scheduler ticks, has stopped', () => {
    const i = healthy();
    i.outcomes['job-emissions'] = ok(9);
    assert.equal(find(evaluate(i, NOW), 'job-emissions').state, 'fail');
    i.outcomes['job-rrgRotation'] = ok(9); // weekly job, 30 h window
    assert.equal(find(evaluate(i, NOW), 'job-rrgRotation').state, 'ok');
  });

  test('a scheduler with no pass for over two and a half ticks has stopped', () => {
    const i = healthy();
    i.tick = { ranAt: iso(2), finishedAt: iso(2) };
    const c = find(evaluate(i, NOW), 'scheduler');
    assert.equal(c.state, 'fail');
    assert.match(c.action, /npm start/);
  });

  test('never-run and not-yet-built are unknown, not alarms', () => {
    const r = evaluate({ outcomes: {} }, NOW);
    assert.equal(r.counts.fail, 0);
    assert.equal(find(r, 'scheduler').state, 'unknown');
    assert.equal(find(r, 'scorecard-india-signals').state, 'unknown');
  });

  // The failure that started this: badges hide when their scorecard fails.
  test('a scorecard whose last build failed is a failure until a later build succeeds', () => {
    const i = healthy();
    i.outcomes['scorecard-india-signals'] = { lastOk: false, lastErrorAt: iso(1), lastError: 'canceling statement due to statement timeout', lastOkAt: iso(48) };
    assert.equal(find(evaluate(i, NOW), 'scorecard-india-signals').state, 'fail');
    i.outcomes['scorecard-india-signals'] = { lastOk: true, lastErrorAt: iso(5), lastError: 'x', lastOkAt: iso(1), lastDetail: '45 entries' };
    assert.equal(find(evaluate(i, NOW), 'scorecard-india-signals').state, 'ok');
  });

  test('a stale or gapped feed fails; one that could not be checked only warns', () => {
    const i = { ...healthy(), feeds: { feeds: [
      { table: 'fii_dii_activity', label: 'FII / DII flows', stale: true, sessionsBehind: 3, last: '2026-11-13' },
      { table: 'nse_bhavcopy', label: 'Bhavcopy', gaps: ['2026-07-03'], last: '2026-11-18' },
      { table: 'volume_gainers', label: 'Volume gainers', error: 'timeout' },
      { table: 'stock_pick_snapshots', label: 'Picks', last: '2026-11-18', gaps: [] },
    ] } };
    const r = evaluate(i, NOW);
    assert.deepEqual(['feed-fii_dii_activity', 'feed-nse_bhavcopy', 'feed-volume_gainers', 'feed-stock_pick_snapshots'].map(id => find(r, id).state), ['fail', 'fail', 'warn', 'ok']);
  });

  test('a failed workflow run fails and names its failed steps; an unreachable GitHub only warns', () => {
    const i = { ...healthy(), workflows: { runs: [{ name: 'Market Data Sync', path: 'a.yml', conclusion: 'failure', at: iso(15), failedSteps: ['Run FII/DII Scraper'] }] } };
    const c = find(evaluate(i, NOW), 'wf-a.yml');
    assert.equal(c.state, 'fail');
    assert.match(c.summary, /Run FII\/DII Scraper/);
    assert.equal(find(evaluate({ ...healthy(), workflows: { error: 'GitHub 403' } }, NOW), 'workflows').state, 'warn');
  });

  // Pending restarts and stray processes are worth knowing, not alarms.
  test('code older than the files on disk, and orphaned workers, warn with what to do', () => {
    const i = { ...healthy(), newestSource: { file: 'backend/x.js', mtime: iso(1) }, gateway: { startedAt: iso(5) }, worker: { startedAt: iso(0.5) },
      processes: { workers: 1, orphans: [{ pid: 45571, started: '2026-10-08' }, { pid: 12305, started: '2026-10-09' }] } };
    const r = evaluate(i, NOW);
    assert.equal(find(r, 'code-gateway').state, 'warn');
    assert.match(find(r, 'code-gateway').action, /npm start/);
    assert.equal(find(r, 'code-worker').state, 'ok');
    assert.equal(find(r, 'orphans').state, 'warn');
    assert.equal(find(r, 'orphans').action, 'Stop them with: kill 45571 12305');
    assert.equal(r.ok, true);
  });

  test('failures sort first', () => {
    const i = healthy();
    i.outcomes['job-macro'] = { lastOk: false, lastErrorAt: iso(1), lastError: 'x', consecutiveFailures: 2 };
    assert.equal(evaluate(i, NOW).checks[0].id, 'job-macro');
  });
});

test('fetchWorkflows keeps the latest completed run per workflow and reads failed steps', async () => {
  const pages = {
    '/actions/runs?per_page=40&event=schedule': { workflow_runs: [
      { id: 3, name: 'Market Data Sync', path: 'm.yml', status: 'in_progress', conclusion: null, created_at: '2026-11-19T11:00:00Z' },
      { id: 2, name: 'Market Data Sync', path: 'm.yml', status: 'completed', conclusion: 'failure', created_at: '2026-11-18T21:00:00Z', html_url: 'u2' },
      { id: 1, name: 'Market Data Sync', path: 'm.yml', status: 'completed', conclusion: 'success', created_at: '2026-11-17T21:00:00Z' },
      { id: 9, name: 'Macro Data Sync', path: 'x.yml', status: 'completed', conclusion: 'success', created_at: '2026-11-18T21:00:00Z' },
    ] },
    '/actions/runs/2/jobs': { jobs: [{ steps: [{ name: 'Run FII/DII Scraper', conclusion: 'failure' }, { name: 'Run Bhavcopy Scraper', conclusion: 'success' }] }] },
  };
  const fetchImpl = async (url) => {
    const key = url.replace('https://api.github.com/repos/o/r', '');
    return { ok: true, json: async () => pages[key] };
  };
  pages['/actions/runs?per_page=40&event=workflow_dispatch&branch=main'] = { workflow_runs: [] };
  const r = await fetchWorkflows('o/r', { fetchImpl });
  assert.deepEqual(r.runs.map(w => [w.name, w.conclusion, w.failedSteps]), [['Macro Data Sync', 'success', []], ['Market Data Sync', 'failure', ['Run FII/DII Scraper']]]);
  assert.equal((await fetchWorkflows(null)).error, 'no GitHub remote configured');
});

// Market Data Sync has had no schedule of its own since 15 Dec 2026: pg_cron
// dispatches it. Reading scheduled runs only froze its row on that morning's
// failure, red for ten days over seventeen good runs, and would have hidden a
// real failure just as well.
describe('workflows started by workflow_dispatch', () => {
  const run = (id, conclusion, created_at) => ({ id, name: 'Market Data Sync', path: 'm.yml', status: 'completed', conclusion, created_at });
  const latest = async (scheduled, dispatched) => {
    const fetchImpl = async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/jobs')) return { ok: true, json: async () => ({ jobs: [] }) };
      return { ok: true, json: async () => ({ workflow_runs: u.searchParams.get('event') === 'schedule' ? scheduled : dispatched }) };
    };
    return (await fetchWorkflows('o/r', { fetchImpl })).runs.map(w => [w.name, w.conclusion]);
  };
  const early = '2026-12-15T10:56:09Z', late = '2026-12-24T14:30:01Z';
  test('a newer dispatched success clears an old scheduled failure', async () => {
    assert.deepEqual(await latest([run(1, 'failure', early)], [run(2, 'success', late)]), [['Market Data Sync', 'success']]);
  });
  test('a newer dispatched failure is reported over an old scheduled success', async () => {
    assert.deepEqual(await latest([run(1, 'success', early)], [run(2, 'failure', late)]), [['Market Data Sync', 'failure']]);
  });
  test('an older dispatched run does not replace a newer scheduled one', async () => {
    assert.deepEqual(await latest([run(2, 'failure', late)], [run(1, 'success', early)]), [['Market Data Sync', 'failure']]);
  });
});

describe('backup checks', () => {
  const bk = (manifest) => ({ ...healthy(), backups: [{ id: 'backup-public', label: 'Market data backup', manifest, never: 'No backup yet.' }] });
  const tables = { trade_log: { mode: 'incremental', parts: [{ rows: 2 }, { rows: 1 }] }, fii: { mode: 'full', parts: [{ rows: 140 }, { rows: 143 }] } };
  test('a recent clean run is ok and counts rows once per full table', () => {
    const c = find(evaluate(bk({ lastRunAt: iso(3), tables, lastFailed: [] }), NOW), 'backup-public');
    assert.equal(c.state, 'ok');
    assert.match(c.summary, /2 tables, 146 rows/);
  });
  test('a table that failed to copy, or no run for two days, is broken', () => {
    assert.equal(find(evaluate(bk({ lastRunAt: iso(3), tables, lastFailed: ['trade_log'] }), NOW), 'backup-public').state, 'fail');
    assert.equal(find(evaluate(bk({ lastRunAt: iso(60), tables, lastFailed: [] }), NOW), 'backup-public').state, 'fail');
  });
  test('never having run is unknown, not an alarm', () => {
    assert.equal(find(evaluate(bk({ tables: {} }), NOW), 'backup-public').state, 'unknown');
  });
  // 25 Nov: three tables cut off by the Mac sleeping raised the red banner.
  test('a copy cut off by sleep is a warning while it retries, broken after two days without a good copy', () => {
    const t = (okH) => ({ ...tables, trade_log: { ...tables.trade_log, lastOkAt: iso(okH) } });
    const slept = (okH, extra = {}) => find(evaluate(bk({ lastRunAt: iso(3), tables: t(okH), lastFailed: ['trade_log'], lastInterrupted: ['trade_log'], ...extra }), NOW), 'backup-public');
    assert.equal(slept(20).state, 'warn');
    assert.match(slept(20).summary, /cut off by the Mac sleeping: trade_log/);
    assert.equal(slept(50).state, 'fail');
    assert.match(slept(50).summary, /no good copy for 50 hours/);
    // A real failure beside it is still a failure, and names only the real one.
    const mixed = find(evaluate(bk({ lastRunAt: iso(3), tables: t(20), lastFailed: ['trade_log', 'fii'], lastInterrupted: ['trade_log'] }), NOW), 'backup-public');
    assert.equal(mixed.state, 'fail');
    assert.match(mixed.summary, /1 table\(s\) not copied — fii\./);
  });
});

// 9 Dec 2026: StockAnalysis reshaped its holdings payload and the parser read
// nothing from any fund it serves. Eleven US drilldowns broke at once — some
// showed an error, the rest quietly showed ten curated names — and /status
// stayed green, because the only trace was a console.warn per fund. What the
// check has to tell apart is one fund's fetch blipping (a warning at most)
// from a source returning nothing for every fund it is asked for (a failure).
describe('ETF holdings sources', () => {
  const min = (m) => new Date(NOW - m * 60 * 1000).toISOString();
  const good = (m, count = 25) => ({ ok: true, at: min(m), count });
  const bad = (m, error = 'StockAnalysis returned the UFO holdings page, but no holdings could be read from it') => ({ ok: false, at: min(m), error });
  const source = (funds, lastOk = null) => ({ name: 'holdings-stockanalysis', label: 'StockAnalysis', funds,
    lastOkAt: lastOk && min(lastOk[1]), lastOkFund: lastOk && lastOk[0] });
  const check = (rec) => {
    const i = healthy();
    if (rec) i.outcomes['holdings-stockanalysis'] = rec;
    const r = evaluate(i, NOW);
    return { c: find(r, 'holdings-stockanalysis'), ok: r.ok };
  };

  test('every known source is listed, and one never fetched from is unknown, not ok', () => {
    const r = evaluate(healthy(), NOW);
    for (const key of ['stockanalysis', 'ssga', 'defiance', 'firsttrust', 'globalx']) assert.ok(find(r, `holdings-${key}`), key);
    assert.equal(find(r, 'holdings-stockanalysis').state, 'unknown');
    assert.equal(r.ok, true);
  });

  test('a source whose latest fetch for each fund worked is ok, with when it last answered', () => {
    const { c } = check(source({ SMH: good(30), GDX: good(90, 22) }, ['SMH', 30]));
    assert.equal(c.state, 'ok');
    assert.match(c.summary, /2 of 2 fund/);
    assert.match(c.summary, /30 min ago \(SMH\)/);
  });

  // The 9 Dec shape: two different funds come back empty after the source
  // last worked. A retry cannot fix a parser that reads nothing.
  test('two funds failing since the source last returned holdings is a failure and raises the banner', () => {
    const { c, ok } = check(source({ SMH: good(26 * 60), UFO: bad(40), ITA: bad(12, 'StockAnalysis returned the ITA holdings page, but no holdings could be read from it') }, ['SMH', 26 * 60]));
    assert.equal(c.state, 'fail');
    assert.equal(ok, false);
    assert.match(c.summary, /2 funds/);
    assert.match(c.summary, /ITA, UFO/);           // newest first
    assert.match(c.summary, /ITA holdings page/);  // the latest error, verbatim
    assert.match(c.summary, /26 h ago \(SMH\)/);
    assert.equal(c.since, min(40));
    assert.match(c.action, /backend\/etfHoldings\.js/);
  });

  test('a source that has never returned holdings fails once two funds have come back empty', () => {
    const { c } = check(source({ UFO: bad(40), REMX: bad(5) }));
    assert.equal(c.state, 'fail');
    assert.match(c.summary, /not returned holdings for any fund/);
  });

  // One fund is not the source. It may be the fund (a renamed ticker, a page
  // that 404s) or one dropped connection; either way, nothing else is lost.
  test('one fund failing since the source last worked is a warning, not a banner', () => {
    const { c, ok } = check(source({ SMH: good(300), UFO: bad(10) }, ['SMH', 300]));
    assert.equal(c.state, 'warn');
    assert.equal(ok, true);
    assert.match(c.summary, /UFO/);
    assert.match(c.summary, /second fund/);
  });

  test('a failure followed by the source working for another fund is a warning about that fund only', () => {
    const { c } = check(source({ UFO: bad(120), SMH: good(30) }, ['SMH', 30]));
    assert.equal(c.state, 'warn');
    assert.match(c.summary, /UFO/);
    assert.match(c.summary, /answered for other funds since/);
  });

  // A burst (several funds fetched at once) finishes successes first and
  // timeouts last, 12 seconds later. Those timeouts happen "after the last
  // success" by the clock, but they are blips inside a burst that worked.
  test('failures finishing seconds after a success in the same burst do not count as the source failing', () => {
    const sec = (s) => new Date(NOW - 60 * 60 * 1000 + s * 1000).toISOString();
    const rec = source({ SMH: { ok: true, at: sec(0), count: 25 }, UFO: { ok: false, at: sec(12), error: 'the holdings source did not answer within 12 seconds' },
      ITA: { ok: false, at: sec(13), error: 'the holdings source did not answer within 12 seconds' } });
    rec.lastOkAt = sec(0); rec.lastOkFund = 'SMH';
    assert.equal(check(rec).c.state, 'warn');
  });

  test('a fund that failed and then worked on its next fetch leaves the source ok', () => {
    // The record keeps each fund's latest attempt, so a retry that worked replaces the failure.
    assert.equal(check(source({ UFO: good(5), SMH: good(30) }, ['UFO', 5])).c.state, 'ok');
  });

  test('a superseded failure older than two days stops warning', () => {
    const { c } = check(source({ UFO: bad(49 * 60), SMH: good(30) }, ['SMH', 30]));
    assert.equal(c.state, 'ok');
  });

  // Holdings are fetched lazily, so a broken source can go days without a
  // fetch. Only a success clears a failure: age alone never turns red to green.
  test('a failure stays a failure however old it is, until a fetch succeeds', () => {
    const { c } = check(source({ SMH: good(10 * 24 * 60), UFO: bad(6 * 24 * 60), ITA: bad(5 * 24 * 60) }, ['SMH', 10 * 24 * 60]));
    assert.equal(c.state, 'fail');
    assert.match(c.summary, /5 days ago/);
  });
});
