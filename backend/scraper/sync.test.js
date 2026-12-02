const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

// The gateway's daily jobs import this module for its fetch. It must do
// nothing on require — the CLI's run() ends in process.exit(1) on failure,
// which inside the gateway would take the whole server down.
describe('scraper/sync as a module', () => {
  test('requiring it starts no fetch and exposes the fetch path', () => {
    const exit = process.exit;
    process.exit = () => { throw new Error('process.exit called on require'); };
    try {
      const m = require('./sync');
      assert.equal(typeof m.fetchFiiDii, 'function');
      assert.equal(typeof m.toRow, 'function');
    } finally { process.exit = exit; }
  });

  test('toRow keeps both halves of one day together', () => {
    const { toRow } = require('./sync');
    const row = toRow([
      { category: 'DII', date: '01-Dec-2026', buyValue: '16116.61', sellValue: '16235.97', netValue: '-119.36' },
      { category: 'FII/FPI', date: '01-Dec-2026', buyValue: '18,270.23', sellValue: '17666.17', netValue: '604.06' },
    ]);
    assert.deepEqual(row, { trade_date: '2026-12-01', fii_buy: 18270.23, fii_sell: 17666.17, fii_net: 604.06, dii_buy: 16116.61, dii_sell: 16235.97, dii_net: -119.36 });
    assert.throws(() => toRow([{ category: 'DII', date: '01-Dec-2026' }]), /missing FII\/FPI/);
    assert.throws(() => toRow([{ category: 'DII', date: '01-Dec-2026' }, { category: 'FII/FPI', date: '30-Nov-2026' }]), /different days/);
  });
});
