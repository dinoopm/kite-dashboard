const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.HEALTH_LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'alerts-'));
const { planAlerts, notifyFromStatus, REMIND_MS } = require('./alerts');

const T0 = Date.parse('2026-11-19T21:00:00Z');
const fail = (id, summary = 'x') => ({ id, label: id.toUpperCase(), state: 'fail', summary });
const ok = (id, summary = 'fine') => ({ id, label: id.toUpperCase(), state: 'ok', summary });

describe('planAlerts', () => {
  test('a new failure is announced once, not on every pass', () => {
    const a = planAlerts({ failing: {} }, [fail('scraper', 'Run FII/DII Scraper failed')], T0);
    assert.deepEqual(a.messages.map(m => [m.kind, m.title]), [['broken', 'Broken: SCRAPER']]);
    const b = planAlerts(a.next, [fail('scraper')], T0 + 30 * 60 * 1000);
    assert.deepEqual(b.messages, []);
  });

  test('a failure that lasts a day gets one reminder', () => {
    const a = planAlerts({ failing: {} }, [fail('job')], T0);
    const b = planAlerts(a.next, [fail('job')], T0 + REMIND_MS);
    assert.deepEqual(b.messages.map(m => m.kind), ['still']);
    assert.match(b.messages[0].body, /^Since 2026-11-19 21:00 UTC/);
    assert.deepEqual(planAlerts(b.next, [fail('job')], T0 + REMIND_MS + 3600e3).messages, []);
  });

  test('a recovery is announced, and the failure forgotten', () => {
    const a = planAlerts({ failing: {} }, [fail('feed')], T0);
    const b = planAlerts(a.next, [ok('feed', 'Current — last 2026-11-19')], T0 + 3600e3);
    assert.deepEqual(b.messages.map(m => [m.kind, m.title, m.body]), [['recovered', 'Recovered: FEED', 'Current — last 2026-11-19']]);
    assert.deepEqual(b.next.failing, {});
  });

  // A check missing from one pass (GitHub unreachable, say) has not recovered.
  test('a failing check that disappears is neither recovered nor forgotten', () => {
    const a = planAlerts({ failing: {} }, [fail('wf')], T0);
    const b = planAlerts(a.next, [], T0 + 3600e3);
    assert.deepEqual(b.messages, []);
    assert.ok(b.next.failing.wf);
  });

  test('warnings never notify', () => {
    assert.deepEqual(planAlerts({ failing: {} }, [{ id: 'orphans', label: 'X', state: 'warn', summary: 's' }], T0).messages, []);
  });

  // 28 Nov 18:06 IST: one "fetch failed" on the first pass after the Mac woke
  // sent "Broken: Indian picks snapshot", and the next tick sent "Recovered".
  // The same two passes through the real status checks now send nothing; a
  // second failure in a row still does.
  test('a job that fails once and recovers on the next tick sends nothing', () => {
    const { evaluate } = require('./systemStatus');
    const at = '2026-11-28T12:36:39.515Z';
    const t1 = Date.parse(at) + 1000;
    const t2 = t1 + 1800e3;
    const pass = (rec, now) => evaluate({ scheduled: { startedAt: '2026-11-28T10:00:00Z', tickMs: 1800e3 }, tick: { ranAt: new Date(now - 30e3).toISOString(), finishedAt: new Date(now - 1000).toISOString() }, outcomes: { 'job-picks': rec } }, now).checks;
    const failed = { lastOk: false, lastOkAt: '2026-11-27T12:36:00Z', lastRunAt: at, lastErrorAt: at, lastError: 'stock_pick_snapshots: TypeError: fetch failed', consecutiveFailures: 1 };

    const a = planAlerts({ failing: {} }, pass(failed, t1), t1);
    assert.deepEqual(a.messages, []);
    const recovered = { ...failed, lastOk: true, lastOkAt: new Date(t2 - 1000).toISOString(), lastRunAt: new Date(t2 - 1000).toISOString(), lastDetail: 'skipped: already current', consecutiveFailures: 0 };
    assert.deepEqual(planAlerts(a.next, pass(recovered, t2), t2).messages, []);
    const again = { ...failed, lastRunAt: new Date(t2 - 1000).toISOString(), lastErrorAt: new Date(t2 - 1000).toISOString(), consecutiveFailures: 2 };
    assert.deepEqual(planAlerts(a.next, pass(again, t2), t2).messages.map(m => m.title), ['Broken: Indian picks snapshot']);
  });
});

test('notifyFromStatus sends each message where configured and remembers it across restarts', async () => {
  const desktop = []; const hooks = [];
  const deps = { now: T0, env: { NOTIFY_WEBHOOK_URL: 'https://example.org/topic' }, desktop: async (m) => { desktop.push(m.title); return true; }, webhook: async (u, m) => { hooks.push([u, m.title]); return true; } };
  const r = await notifyFromStatus({ checks: [fail('scorecard')] }, deps);
  assert.deepEqual(r.sent.map(s => [s.title, s.via]), [['Broken: SCORECARD', process.platform === 'darwin' ? ['desktop', 'webhook'] : ['webhook']]]);
  assert.deepEqual(hooks, [['https://example.org/topic', 'Broken: SCORECARD']]);
  // Same failure on the next pass (e.g. after a restart): nothing new is sent.
  const again = await notifyFromStatus({ checks: [fail('scorecard')] }, { ...deps, now: T0 + 1800e3 });
  assert.deepEqual(again.sent, []);
  // No webhook configured, desktop off: nothing goes anywhere, state still advances.
  const quiet = await notifyFromStatus({ checks: [ok('scorecard')] }, { ...deps, now: T0 + 3600e3, env: { NOTIFY_DESKTOP: '0' } });
  assert.deepEqual(quiet.sent.map(s => [s.kind, s.via]), [['recovered', []]]);
});
