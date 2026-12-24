import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { explainMacd, explainBollinger, trailingRun } from './indicatorExplain.js'

const all = (e) => [...e.what, ...e.now, ...e.words].join(' ')

// No sentence may say what price will do. The cards' words are untested, so
// the explanation must stay on what the numbers are and what already happened.
const FORECAST = /\b(will|expect\w*|likely|should|buy|sell|target)\b/i

// The user's screenshot, 2026-11-27: Line negative but above its Signal.
const SHOT = { macd: -14.88, signal: -27.22, histogram: 12.35 }
const hist = [-3, -5, -8, -11, -9, -6, -4, -2, -1, 2, 3, 5, 6, 7, 8, 9, 10, 12.35]
const dates = hist.map((_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)

describe('trailingRun', () => {
  test('counts the newest run of same-sign bars and where it starts', () => {
    assert.deepEqual(trailingRun([-1, -2, 1, 2, 3]), { sign: 1, length: 3, start: 2, wholeWindow: false })
  })
  test('notices when the run covers every bar shown', () => {
    assert.equal(trailingRun([null, 1, 2]).wholeWindow, true)
  })
  test('skips trailing gaps and gives up on nothing', () => {
    assert.equal(trailingRun([1, 2, null]).length, 2)
    assert.equal(trailingRun([null, null]), null)
    assert.equal(trailingRun([1, 0]), null, 'a zero newest bar has no side')
    assert.equal(trailingRun(undefined), null)
  })
})

describe('explainMacd', () => {
  const e = explainMacd({ ...SHOT, series: { histogram: hist, dates } })

  test('puts the Line in rupees between the two averages', () => {
    assert.match(e.now[0], /₹14\.88 below the 26-day average/)
  })

  test('explains a negative Line above its Signal as catching up, not as a cross into positive', () => {
    assert.match(e.now[1], /12\.35 above its Signal/)
    assert.match(e.now[1], /catching up/)
  })

  test('says how long the Histogram has been on its side, with the date it started', () => {
    assert.match(e.now[2], /above zero for the last 9 trading days \(since 2026\u201111\u201110\)/)
  })

  // The confusing part of the screenshot: a red -14.88 labelled BULLISH.
  test('explains why LINE says Bullish beside a negative number', () => {
    assert.match(e.words[0], /negative number right now/)
  })

  test('calls LINE and HISTOGRAM the same fact said twice', () => {
    assert.match(e.words[1], /same fact/)
  })

  test('explains why SIGNAL disagrees with the other two', () => {
    assert.match(e.words[2], /disagrees/)
  })

  test('says the words are untested and makes no forecast', () => {
    assert.match(e.words.at(-1), /not something this app has tested/)
    assert.doesNotMatch(all(e), FORECAST)
  })

  test('covers the other three sign combinations without forecasting', () => {
    const behind = explainMacd({ macd: -5, signal: -3, histogram: -2 })
    assert.match(behind.now[1], /falling further behind/)
    const ahead = explainMacd({ macd: 5, signal: 3, histogram: 2 })
    assert.match(ahead.now[1], /pulling further ahead/)
    const shrinking = explainMacd({ macd: 5, signal: 7, histogram: -2 })
    assert.match(shrinking.now[1], /lead has been shrinking/)
    for (const x of [behind, ahead, shrinking]) assert.doesNotMatch(all(x), FORECAST)
  })

  test('without a series it describes the strip instead of bars, and skips the run', () => {
    const bare = explainMacd(SHOT)
    assert.match(bare.what.at(-1), /strip/)
    assert.equal(bare.now.length, 2)
  })

  test('returns nothing when a number is missing', () => {
    assert.equal(explainMacd({ macd: 1, signal: null, histogram: 1 }), null)
    assert.equal(explainMacd(), null)
  })
})

describe('explainBollinger', () => {
  // Same screenshot: price above the Upper band.
  const above = explainBollinger({ lower: 1099.65, middle: 1192.18, upper: 1284.71, price: 1297.9 })

  test('says how far outside the band the price is, in Indian number format', () => {
    assert.match(above.now[0], /₹1,297\.90, is ₹13\.19 above the Upper band \(₹1,284\.71\)/)
  })

  test('gives the band width as a measure of movement, not direction', () => {
    assert.match(above.now[1], /₹185\.06 wide, 15\.5% of the Middle/)
  })

  test('gives both readings of a close above the Upper band', () => {
    assert.match(above.words[0], /slip back/)
    assert.match(above.words[0], /ride along the Upper band/)
  })

  test('says MIDDLE repeats the SMA 20 card', () => {
    assert.match(above.words[2], /same word as the SMA 20 card/)
  })

  test('describes inside and below positions', () => {
    const upperHalf = explainBollinger({ lower: 90, middle: 100, upper: 110, price: 104 })
    assert.match(upperHalf.now[0], /upper half: ₹4\.00 above the Middle and ₹6\.00 below the Upper band/)
    const lowerHalf = explainBollinger({ lower: 90, middle: 100, upper: 110, price: 93 })
    assert.match(lowerHalf.now[0], /lower half/)
    const below = explainBollinger({ lower: 90, middle: 100, upper: 110, price: 85 })
    assert.match(below.now[0], /₹5\.00 below the Lower band/)
  })

  test('makes no forecast in any position', () => {
    for (const price of [85, 93, 104, 115]) {
      assert.doesNotMatch(all(explainBollinger({ lower: 90, middle: 100, upper: 110, price })), FORECAST)
    }
  })

  test('returns nothing for missing or degenerate input', () => {
    assert.equal(explainBollinger({ lower: 1, middle: 2, upper: 3 }), null)
    assert.equal(explainBollinger({ lower: 5, middle: 5, upper: 5, price: 5 }), null)
  })
})
