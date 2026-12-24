import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { bandStripLayout, histogramLayout, zeroStripLayout } from './indicatorGraphics.js'

const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, msg ?? `${a} != ${b}`)

describe('bandStripLayout', () => {
  test('orders the marks lower < middle < upper and keeps them off the edges', () => {
    const l = bandStripLayout({ lower: 95.68, middle: 98.92, upper: 102.17, price: 99 })
    assert.ok(l.lower > 0 && l.lower < l.middle && l.middle < l.upper && l.upper < 100)
    assert.ok(l.price > l.lower && l.price < l.upper)
  })

  test('a symmetric band puts the middle in the centre of the strip', () => {
    close(bandStripLayout({ lower: 90, middle: 100, upper: 110, price: 100 }).middle, 50)
  })

  // The screenshot case: price above the upper band. Clamping it onto the edge
  // would hide the one thing the strip is for.
  test('never clamps a price outside the band onto the band edge', () => {
    const above = bandStripLayout({ lower: 95.68, middle: 98.92, upper: 102.17, price: 104 })
    assert.ok(above.price > above.upper, 'price above the band is drawn right of it')
    assert.ok(above.price < 100, 'and still inside the strip')
    const below = bandStripLayout({ lower: 95.68, middle: 98.92, upper: 102.17, price: 93 })
    assert.ok(below.price < below.lower && below.price > 0)
  })

  test('returns nothing for missing or degenerate input', () => {
    assert.equal(bandStripLayout({ lower: 1, middle: 2, upper: 3, price: null }), null)
    assert.equal(bandStripLayout({ lower: 5, middle: 5, upper: 5, price: 5 }), null, 'zero-width band')
    assert.equal(bandStripLayout({ lower: 6, middle: 5, upper: 4, price: 5 }), null, 'inverted band')
    assert.equal(bandStripLayout(), null)
  })
})

describe('histogramLayout', () => {
  test('bars on both sides share one scale around the zero line', () => {
    const h = histogramLayout([2, -1])
    close(h.zero, 100 * 2 / 3)
    const [up, down] = h.bars
    close(up.top + up.height, h.zero, 'positive bar ends on the zero line')
    close(down.top, h.zero, 'negative bar starts on the zero line')
    close(up.height, 2 * down.height, 'twice the value, twice the length')
    assert.equal(up.sign, 1)
    assert.equal(down.sign, -1)
  })

  test('an all-positive window draws from the bottom edge', () => {
    const h = histogramLayout([0.5, 1, 0.25])
    close(h.zero, 100)
    close(h.bars[1].height, 100)
    close(h.bars[1].top, 0)
  })

  test('an all-negative window hangs from the top edge', () => {
    const h = histogramLayout([-0.5, -1])
    close(h.zero, 0)
    close(h.bars[1].height, 100)
  })

  test('warm-up gaps stay gaps instead of becoming zero bars', () => {
    const h = histogramLayout([null, undefined, NaN, 1])
    assert.deepEqual(h.bars.slice(0, 3), [null, null, null])
    assert.equal(h.bars[3].value, 1)
  })

  test('returns nothing when there is nothing to draw', () => {
    assert.equal(histogramLayout([]), null)
    assert.equal(histogramLayout([null, null]), null)
    assert.equal(histogramLayout([0, 0]), null)
    assert.equal(histogramLayout(undefined), null)
  })
})

describe('zeroStripLayout', () => {
  test('zero is always the middle and signs land on their own side', () => {
    const z = zeroStripLayout({ macd: 0.31, signal: -0.25 })
    assert.equal(z.zero, 50)
    assert.ok(z.macd > 50 && z.macd < 100)
    assert.ok(z.signal < 50 && z.signal > 0)
  })

  test('both marks stay inside the strip', () => {
    const z = zeroStripLayout({ macd: -4, signal: -1 })
    assert.ok(z.macd > 0 && z.signal > z.macd && z.signal < 50)
  })

  test('handles all-zero and missing input', () => {
    assert.deepEqual(zeroStripLayout({ macd: 0, signal: 0 }), { zero: 50, macd: 50, signal: 50 })
    assert.equal(zeroStripLayout({ macd: 1 }), null)
  })
})
