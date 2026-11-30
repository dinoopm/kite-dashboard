import { test } from 'node:test'
import assert from 'node:assert/strict'
import { holdingPnl, heldQuantity, splitGainsLosses } from './holdingsPnl.js'

test('a holding\'s P&L is Kite\'s own figure when sent, else value minus cost on settled + T1', () => {
  assert.equal(holdingPnl({ pnl: 120.5, quantity: 10, average_price: 1, last_price: 1 }), 120.5)
  assert.equal(holdingPnl({ quantity: 10, t1_quantity: 5, average_price: 100, last_price: 110 }), 150)
  assert.equal(holdingPnl({ pnl: null, quantity: 2, average_price: 50, last_price: 40 }), -20)
  assert.equal(heldQuantity({ quantity: '3', t1_quantity: undefined }), 3)
})

test('gains and losses are summed apart and add back to the net', () => {
  const holdings = [
    { tradingsymbol: 'A', pnl: 90811.64, quantity: 285, average_price: 34.56, last_price: 353.2 },
    { tradingsymbol: 'B', quantity: 1296, average_price: 233.67, last_price: 267 },
    { tradingsymbol: 'C', quantity: 1210, average_price: 284.71, last_price: 227 },
    { tradingsymbol: 'D', quantity: 10, average_price: 50, last_price: 50 },
  ]
  const s = splitGainsLosses(holdings)
  const bPnl = 1296 * 267 - 1296 * 233.67
  const cPnl = 1210 * 227 - 1210 * 284.71
  assert.ok(Math.abs(s.gain - (90811.64 + bPnl)) < 1e-6)
  assert.ok(Math.abs(s.loss - cPnl) < 1e-6)
  assert.equal(s.gainers, 2)
  assert.equal(s.losers, 1)
  assert.equal(s.flat, 1, 'a holding at cost is neither a gain nor a loss')
  assert.ok(Math.abs(s.gainCost - (285 * 34.56 + 1296 * 233.67)) < 1e-6)
  assert.ok(Math.abs(s.lossCost - 1210 * 284.71) < 1e-6)
  const net = holdings.reduce((sum, h) => sum + holdingPnl(h), 0)
  assert.ok(Math.abs(s.gain + s.loss - net) < 1e-6)
})

test('nothing held, or not a list, is zero across the board', () => {
  for (const v of [[], null, undefined]) {
    assert.deepEqual(splitGainsLosses(v), { gain: 0, loss: 0, gainers: 0, losers: 0, flat: 0, gainCost: 0, lossCost: 0 })
  }
})
