import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { INDICES } from './indiaIndicesList.js'

const require = createRequire(import.meta.url)
const { INDIA_RRG_KEYS, INDIA_RRG_NAMES } = require('../../../backend/rrg/indiaUniverse.js')

// The Indian RRG list was two literals in server.js and a third copy as this
// page's rows. Adding NIFTY INDIA MANUFACTURING meant editing all three; the
// US page had already been bitten by the same thing (usIndicesList.test.js).
// The synthetic Capital Goods row is the one sector row with no Kite token,
// so it has no history for the RRG to read and is rightly left off.
const rrgRows = INDICES.filter(r => r.category === 'sector' && !r.synthetic)

test('every non-synthetic sector row is plotted on the RRG, and nothing else is', () => {
  assert.deepEqual(rrgRows.map(r => r.key).sort(), [...INDIA_RRG_KEYS].sort())
})

test('the chart and the table call each index by the same name', () => {
  for (const row of rrgRows) assert.equal(INDIA_RRG_NAMES[row.key], row.name, row.key)
})

test('NIFTY INDIA MANUFACTURING is keyed by its Kite tradingsymbol', () => {
  // Kite lists it as "NIFTY INDIA MFG" (token 291081). A row keyed by NSE's
  // full name would get no quote, no history and no RRG point, silently.
  const row = INDICES.find(r => r.name === 'NIFTY INDIA MANUFACTURING')
  assert.equal(row?.key, 'NSE:NIFTY INDIA MFG')
  assert.ok(INDIA_RRG_KEYS.includes('NSE:NIFTY INDIA MFG'))
})

test('every row is unique', () => {
  const keys = INDICES.map(r => r.key)
  assert.equal(new Set(keys).size, keys.length)
})
