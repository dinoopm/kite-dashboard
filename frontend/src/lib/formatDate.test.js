import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { fmtDate, fmtChartDate } from './formatDate.js'

test('fmtDate names the month and keeps the field order', () => {
  assert.equal(fmtDate('2026-07-13'), '2026-Jul-13')
  assert.equal(fmtDate('2026-07-13 15:30'), '2026-Jul-13 15:30')
  assert.equal(fmtDate('no date here'), 'no date here')
})

describe('fmtChartDate', () => {
  // The US instrument tooltip printed Alpaca's daily stamp as "11/14/2025, 10:30:00 AM".
  test('a daily US bar: the New York day, month by name, no time', () => {
    assert.equal(fmtChartDate('2025-11-14T05:00:00Z', { timeZone: 'America/New_York' }), '2025-Nov-14')
    // Summer time: midnight EDT is 04:00Z.
    assert.equal(fmtChartDate('2025-07-01T04:00:00Z', { timeZone: 'America/New_York' }), '2025-Jul-01')
  })

  test('the day is read in the exchange zone, not the viewer one', () => {
    // New York midnight is the previous evening in Los Angeles.
    assert.equal(fmtChartDate('2025-11-14T05:00:00Z', { timeZone: 'America/Los_Angeles' }), '2025-Nov-13')
    assert.equal(fmtChartDate('2025-11-14T05:00:00Z', { timeZone: 'America/New_York' }), '2025-Nov-14')
  })

  test('an intraday bar keeps its time, on a 24-hour clock', () => {
    assert.equal(fmtChartDate('2026-11-24T16:05:00Z', { intraday: true, timeZone: 'Asia/Kolkata' }), '2026-Nov-24 21:35')
    assert.equal(fmtChartDate('2026-11-24T18:30:00Z', { intraday: true, timeZone: 'Asia/Kolkata' }), '2026-Nov-25 00:00')
  })

  test('a bare day is not shifted by any zone', () => {
    assert.equal(fmtChartDate('2025-11-14', { timeZone: 'America/Los_Angeles' }), '2025-Nov-14')
  })

  test('labels that are not ISO dates pass through', () => {
    assert.equal(fmtChartDate('Dec 19, 2025'), 'Dec 19, 2025')
    assert.equal(fmtChartDate(null), '')
    assert.equal(fmtChartDate(''), '')
  })
})
