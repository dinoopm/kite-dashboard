const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test-key';
const { windowFor } = require('./snapshotPicks');

// The gateway snapshots day D on D+1 with from = isoMinus(30), to = isoMinus(1).
// Run on the evening of D from the workflow, the window must be the same, or
// the two paths would publish different picks for the same day.
test('the window matches what the gateway uses the morning after', () => {
  assert.deepEqual(windowFor('2026-11-20'), { from: '2026-10-22', to: '2026-11-20' });
  const d1 = new Date('2026-11-21T07:00:00Z');
  const isoMinus = (n) => { const d = new Date(d1); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10); };
  assert.deepEqual(windowFor('2026-11-20'), { from: isoMinus(30), to: isoMinus(1) });
});
