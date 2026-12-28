import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dayChangePerShare, holdingsDayPnl, netPositions, positionsDayPnl, todaysReturns } from './dayPnl.js'

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg ?? ''} expected ${b}, got ${a}`)

// Shapes as Kite returned them on 2026-12-09; symbols and figures changed.
const HOLDINGS = [
  // Held, untouched today.
  { tradingsymbol: 'AAA', exchange: 'NSE', quantity: 30, t1_quantity: 0, used_quantity: 0, opening_quantity: 30, last_price: 1386, close_price: 1404, day_change: -18 },
  // Held 25 from before; 25 more bought today, which holdings do NOT include.
  { tradingsymbol: 'BBB', exchange: 'NSE', quantity: 25, t1_quantity: 0, used_quantity: 0, opening_quantity: 25, last_price: 1942.5, close_price: 1948, day_change: -5.5 },
  // All 1000 sold today on NSE; the holdings row is on BSE and drops to 0.
  { tradingsymbol: 'CCC', exchange: 'BSE', quantity: 0, t1_quantity: 0, used_quantity: 1000, opening_quantity: 1000, last_price: 215.1, close_price: 214.5, day_change: 0.6 },
]
const NET = [
  // Fresh delivery buy, not a holding yet.
  { tradingsymbol: 'DDD', exchange: 'NSE', product: 'CNC', quantity: 50, overnight_quantity: 0, multiplier: 1, close_price: 1967, last_price: 1888, pnl: -600, m2m: -600 },
  // Today's top-up of BBB.
  { tradingsymbol: 'BBB', exchange: 'NSE', product: 'CNC', quantity: 25, overnight_quantity: 0, multiplier: 1, close_price: 1948, last_price: 1942.5, pnl: -175, m2m: -175 },
  // The CCC sale: Kite's m2m is 1000 × (214.5 sold − 215.7 last).
  { tradingsymbol: 'CCC', exchange: 'NSE', product: 'CNC', quantity: -1000, overnight_quantity: 0, multiplier: 1, close_price: 214.3, last_price: 215.7, sell_price: 214.5, pnl: -1200, m2m: -1200 },
]

test('holdings: today\'s change on settled + T1, and the base the card always used', () => {
  const h = holdingsDayPnl([...HOLDINGS, { tradingsymbol: 'T1', quantity: 0, t1_quantity: 10, last_price: 105, close_price: 100, day_change: 5 }])
  near(h.amount, 30 * -18 + 25 * -5.5 + 10 * 5)
  near(h.openValue, 30 * 1404 + 25 * 1948 + 10 * 100, 'value at yesterday\'s close')
  assert.equal(h.count, 3, 'a holding sold to zero is not counted as held')
})

test('holdings: base equals current value minus today\'s change, as before', () => {
  const h = holdingsDayPnl(HOLDINGS)
  const currentValue = HOLDINGS.reduce((s, x) => s + x.last_price * (x.quantity + x.t1_quantity), 0)
  near(h.openValue, currentValue - h.amount)
})

test('day change falls back to last minus close when Kite sends none', () => {
  assert.equal(dayChangePerShare({ last_price: 110, close_price: 100 }), 10)
  assert.equal(dayChangePerShare({ last_price: 110 }), 0, 'no close: no move rather than a whole price')
  assert.equal(dayChangePerShare({ day_change: '-2.5', last_price: 110, close_price: 100 }), -2.5)
})

test('a holding sold today is re-marked from yesterday\'s close, on the sale\'s exchange', () => {
  const p = positionsDayPnl(NET, HOLDINGS)
  near(p.kiteM2m, -600 - 175 - 1200, 'Kite\'s own figure is kept for the tooltip')
  assert.equal(p.remarks.length, 1)
  assert.equal(p.remarks[0].symbol, 'CCC')
  assert.equal(p.remarks[0].quantity, 1000)
  near(p.remarks[0].amount, 1000 * (215.7 - 214.3))
  // Sale plus re-mark = what the day made on those shares: sold − yesterday's close.
  near(-1200 + p.remarks[0].amount, 1000 * (214.5 - 214.3))
  near(p.amount, -600 - 175 + 1000 * (214.5 - 214.3))
  near(p.soldOpenValue, 1000 * 214.3)
})

test('either way Kite could report a sale, the day\'s P&L on it comes out the same', () => {
  const sale = [{ tradingsymbol: 'CCC', exchange: 'NSE', product: 'CNC', quantity: -1000, overnight_quantity: 0, close_price: 214.3, last_price: 215.7, m2m: -1200 }]
  // As seen: holdings drop the sold shares and report them as used.
  const dropped = todaysReturns([{ tradingsymbol: 'CCC', exchange: 'NSE', quantity: 0, used_quantity: 1000, last_price: 215.7, close_price: 214.3, day_change: 1.4 }], sale)
  // Hypothetical: holdings keep them in quantity and report no used quantity.
  const kept = todaysReturns([{ tradingsymbol: 'CCC', exchange: 'NSE', quantity: 1000, used_quantity: 0, last_price: 215.7, close_price: 214.3, day_change: 1.4 }], sale)
  near(dropped.total, 200)
  near(kept.total, 200)
  assert.equal(kept.positions.remarks.length, 0, 'no re-mark when holdings already carry the shares')
  near(dropped.base, kept.base, 'the sold shares sit in the base once either way')
})

test('the re-mark never covers more shares than holdings say were used', () => {
  const holdings = [{ tradingsymbol: 'X', exchange: 'NSE', quantity: 60, used_quantity: 40, last_price: 101, close_price: 100, day_change: 1 }]
  // Sold 50: 40 out of holdings, 10 more than holdings report (e.g. today's buy sold).
  const p = positionsDayPnl([{ tradingsymbol: 'X', exchange: 'NSE', product: 'CNC', quantity: -50, overnight_quantity: 0, close_price: 100, last_price: 101, m2m: -25 }], holdings)
  assert.equal(p.remarks[0].quantity, 40)
  near(p.amount, -25 + 40 * 1)
  // Sold on both exchanges: the used quantity is shared, not granted twice.
  const both = positionsDayPnl([
    { tradingsymbol: 'X', exchange: 'NSE', product: 'CNC', quantity: -30, overnight_quantity: 0, close_price: 100, last_price: 101, m2m: 0 },
    { tradingsymbol: 'X', exchange: 'BSE', product: 'CNC', quantity: -30, overnight_quantity: 0, close_price: 100, last_price: 101, m2m: 0 },
  ], holdings)
  assert.deepEqual(both.remarks.map(r => r.quantity), [30, 10])
})

test('only delivery equity sales are re-marked', () => {
  const holdings = [{ tradingsymbol: 'X', quantity: 0, used_quantity: 100, last_price: 101, close_price: 100 }]
  const row = { tradingsymbol: 'X', exchange: 'NSE', quantity: -100, overnight_quantity: 0, close_price: 100, last_price: 101, m2m: -50 }
  assert.equal(positionsDayPnl([{ ...row, product: 'MIS' }], holdings).remarks.length, 0, 'an intraday short is a short')
  assert.equal(positionsDayPnl([{ ...row, product: 'CNC', exchange: 'NFO' }], holdings).remarks.length, 0)
  assert.equal(positionsDayPnl([{ ...row, product: 'CNC', overnight_quantity: -100 }], holdings).remarks.length, 0)
  assert.equal(positionsDayPnl([{ ...row, product: 'CNC', close_price: 0 }], holdings).remarks.length, 0, 'no close to mark from')
})

test('a position carried from yesterday adds today\'s m2m, not the P&L since entry', () => {
  const fut = { tradingsymbol: 'NIFTYFUT', exchange: 'NFO', product: 'NRML', quantity: 75, overnight_quantity: 75, multiplier: 1, pnl: 9000, m2m: 1500 }
  near(positionsDayPnl([fut], []).amount, 1500)
  near(positionsDayPnl([{ ...fut, m2m: undefined }], []).amount, 9000, 'no m2m sent: pnl, the only figure there is')
  // A round trip closed today is in m2m as its realised P&L.
  near(positionsDayPnl([{ tradingsymbol: 'Y', exchange: 'NSE', product: 'MIS', quantity: 0, m2m: 320, pnl: 320 }], []).amount, 320)
})

test('net rows only: the day view repeats the same contracts', () => {
  const tagged = [...NET.map(r => ({ ...r, view: 'day' })), ...NET.map(r => ({ ...r, view: 'net' }))]
  assert.equal(netPositions(tagged).length, NET.length)
  assert.equal(netPositions({ net: NET, day: NET }).length, NET.length)
  assert.equal(netPositions({ data: { net: NET, day: [] } }).length, NET.length)
  assert.equal(netPositions({ data: tagged }).length, NET.length)
  assert.deepEqual(netPositions({ net: [], day: [] }), [])
  assert.equal(netPositions(null), null)
  assert.equal(netPositions({ error: 'MCP not connected' }), null, 'an error is unavailable, not zero positions')
})

test('the card total, its split, and what the percentage is of', () => {
  const r = todaysReturns(HOLDINGS, NET)
  const holdingsDay = 30 * -18 + 25 * -5.5
  const positionsDay = -600 - 175 + 1000 * (214.5 - 214.3)
  near(r.holdings.amount, holdingsDay)
  near(r.positions.amount, positionsDay)
  near(r.total, holdingsDay + positionsDay, 'the split adds back to the total')
  near(r.base, 30 * 1404 + 25 * 1948 + 1000 * 214.3, 'holdings at yesterday\'s close, including those sold today')
  near(r.pct, (r.total / r.base) * 100)
})

test('positions unavailable: the total is holdings alone and says so', () => {
  const r = todaysReturns(HOLDINGS, null)
  assert.equal(r.positions, null)
  near(r.total, r.holdings.amount)
  assert.equal(todaysReturns([], []).pct, null, 'no base, no percentage')
})

// Kite's Positions page on 2026-12-28 (figures from the screenshot; AEGISLOG's
// close the day before is illustrative). It showed Total P&L −815; the card
// showed a different Positions figure and nothing on it said why.
test('kitePnl is what Kite\'s Positions page totals, beside the card\'s own figure', () => {
  const holdings = [{ tradingsymbol: 'AEGISLOG', exchange: 'NSE', quantity: 0, t1_quantity: 0, used_quantity: 30, last_price: 1534.7, close_price: 1500, day_change: 34.7 }]
  const net = [
    // Sold from holdings: m2m and pnl are 30 × (1514.80 sold − 1534.70 last).
    { tradingsymbol: 'AEGISLOG', exchange: 'NSE', product: 'CNC', quantity: -30, overnight_quantity: 0, multiplier: 1, close_price: 1500, last_price: 1534.7, sell_price: 1514.8, pnl: -597, m2m: -597 },
    // Bought today: 20 × (1857.10 − 1868).
    { tradingsymbol: 'BHARATFORG', exchange: 'NSE', product: 'CNC', quantity: 20, overnight_quantity: 0, multiplier: 1, close_price: 1860, last_price: 1857.1, pnl: -218, m2m: -218 },
  ]
  const p = positionsDayPnl(net, holdings)
  near(p.kitePnl, -815, 'Kite\'s Total P&L')
  near(p.amount, 30 * (1514.8 - 1500) - 218, 'the sale against yesterday\'s close, plus the buy')
  near(p.amount - p.kitePnl, 30 * (1534.7 - 1500), 'the gap is the move after the sale')
  // On a position carried from yesterday Kite totals P&L since entry.
  const fut = { tradingsymbol: 'NIFTYFUT', exchange: 'NFO', product: 'NRML', quantity: 75, overnight_quantity: 75, multiplier: 1, pnl: 9000, m2m: 1500 }
  const f = positionsDayPnl([fut], [])
  near(f.kitePnl, 9000)
  near(f.amount, 1500)
  near(positionsDayPnl([{ ...fut, pnl: undefined }], []).kitePnl, 1500, 'no pnl sent: m2m, the only figure there is')
})
