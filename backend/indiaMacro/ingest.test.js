const { test } = require('node:test');
const assert = require('node:assert/strict');
const { verdict } = require('./ingest');
const ok = { key: 'fiscal', error: null, transient: false, failures: 0, persistence: 'shared', added: 0 };
test('a host that is down for one check warns; a second failure in a row fails the run', () => {
  const down = { ...ok, error: 'Request to cga.nic.in failed (UND_ERR_CONNECT_TIMEOUT)', transient: true };
  assert.equal(verdict({ ...down, failures: 1 }), 'warn');
  assert.equal(verdict({ ...down, failures: 2 }), 'fail');
});
test('anything that needs a code change fails at once', () => {
  assert.equal(verdict({ ...ok, error: 'CGA fiscal-deficit row missing', failures: 1 }), 'fail');
  assert.equal(verdict({ ...ok, error: 'Request to cga.nic.in failed (CERT_HAS_EXPIRED)', failures: 1 }), 'fail');
});
test('a series not stored in shared storage fails even when its source worked', () => {
  assert.equal(verdict({ ...ok, persistence: 'local' }), 'fail');
  assert.equal(verdict({ ...ok, error: 'x', transient: true, failures: 1, persistence: 'local' }), 'fail');
});
test('clean and skipped series pass', () => {
  assert.equal(verdict(ok), 'ok');
  assert.equal(verdict({ key: 'cpi', skipped: true }), 'ok');
});
