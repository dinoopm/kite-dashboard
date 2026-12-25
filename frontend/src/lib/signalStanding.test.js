import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MIN_WINDOWS, standingOf, windowsOf } from './signalStanding.js'

const entry = (state, windows, extra = {}) => ({
  headline: { state }, horizons: [{ horizon: '10d', n: 5000, baselineWindows: { n: windows }, ...extra }],
})

test('thousands of firings in a few windows neither prove nor retire a signal', () => {
  assert.equal(standingOf(entry('noise', 4)), 'unproven')
  assert.equal(standingOf(entry('noise', MIN_WINDOWS - 1)), 'unproven')
})

test('still noise after enough independent windows retires it', () => {
  assert.equal(standingOf(entry('noise', MIN_WINDOWS)), 'retired')
})

test('a measured result decides at once, in either direction', () => {
  assert.equal(standingOf(entry('positive', 8)), 'earned')
  assert.equal(standingOf(entry('held', 8)), 'earned')
  assert.equal(standingOf(entry('negative', 8)), 'retired')
  assert.equal(standingOf(entry('refuted', 8)), 'retired')
})

test('no record is unproven, never retired', () => {
  for (const e of [null, undefined, {}, entry('thin', 50), entry('unscoreable', 0), entry('no-data', 0)]) assert.equal(standingOf(e), 'unproven')
})

test('windows come from the same-dates baseline when there is one', () => {
  assert.equal(windowsOf(entry('noise', 4, { windows: { n: 30 } })), 4)
  assert.equal(windowsOf({ horizons: [{ horizon: '10d', windows: { n: 30 } }] }), 30)
})
