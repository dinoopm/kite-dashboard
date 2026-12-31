import { test } from 'node:test'
import assert from 'node:assert/strict'
import { heldQty, holdingsTotals } from './holdingsTotals.js'

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg ?? ''} expected ${b}, got ${a}`)

// Shapes as Kite returns them; symbols and figures made up.
const ROWS = [
  // Held and settled.
  { tradingsymbol: 'AAA', quantity: 30, t1_quantity: 0, realised_quantity: 30, average_price: 1000, last_price: 1100 },
  // Bought in the last session, not yet settled: quantity 0, all of it T1.
  { tradingsymbol: 'T1', quantity: 0, t1_quantity: 20, realised_quantity: 0, average_price: 1868, last_price: 1857.1 },
  // The ZENTEC case: quantity set, both sub-fields 0.
  { tradingsymbol: 'ZEN', quantity: 117, t1_quantity: 0, realised_quantity: 0, average_price: 1500, last_price: 1400 },
  // Sold in full today: out of quantity, reported as used_quantity.
  { tradingsymbol: 'SOLD', quantity: 0, t1_quantity: 0, used_quantity: 30, average_price: 1400, last_price: 1534.7 },
]

test('held quantity is settled plus T1', () => {
  assert.deepEqual(ROWS.map(heldQty), [30, 20, 117, 0])
  assert.equal(heldQty({ quantity: '5', t1_quantity: '2' }), 7, 'Kite numbers as strings')
  assert.equal(heldQty({}), 0)
})

test('T1 shares count towards invested and value; a holding sold today does not', () => {
  const t = holdingsTotals(ROWS)
  near(t.invested, 30 * 1000 + 20 * 1868 + 117 * 1500)
  near(t.value, 30 * 1100 + 20 * 1857.1 + 117 * 1400)
  near(t.pl, t.value - t.invested, 'P&L is value minus invested, the same shares on both sides')
  near(t.plPct, (t.pl / t.invested) * 100)
})

test('the Dashboard\'s old quantity-only sum left T1 shares out', () => {
  const oldInvested = ROWS.reduce((s, h) => s + h.average_price * (h.quantity || 0), 0)
  near(holdingsTotals(ROWS).invested - oldInvested, 20 * 1868)
})

test('mutual funds have no T1 field, so their quantity is used as is', () => {
  const t = holdingsTotals([{ tradingsymbol: 'MF1', quantity: 123.456, average_price: 50, last_price: 55 }])
  near(t.invested, 123.456 * 50)
  near(t.value, 123.456 * 55)
})

test('nothing held: zero amounts and no percentage', () => {
  assert.deepEqual(holdingsTotals([]), { invested: 0, value: 0, pl: 0, plPct: null })
  assert.deepEqual(holdingsTotals(null), { invested: 0, value: 0, pl: 0, plPct: null })
})
