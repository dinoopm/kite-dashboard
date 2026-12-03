import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { timeframesSince, yearsSince, DEFAULT_TIMEFRAMES } from './timeframes.js'

const TODAY = new Date(2026, 11, 1) // 2026-12-01, local

describe('timeframesSince', () => {
  // MTARTECH: Kite's first candle is its NSE listing day, 2021-03-15.
  test('a stock listed in March 2021 gets every year to 5 and MAX, nothing longer', () => {
    assert.deepEqual(timeframesSince('2021-03-15', TODAY),
      ['1D', '1W', '1M', '3M', '6M', 'YTD', '1Y', '2Y', '3Y', '4Y', '5Y', 'MAX'])
  })

  test('a two-year-old listing loses 3Y, 4Y and 5Y instead of repeating since-listing under them', () => {
    const tfs = timeframesSince('2024-09-20', TODAY)
    assert.ok(tfs.includes('2Y'))
    for (const tf of ['3Y', '4Y', '5Y']) assert.ok(!tfs.includes(tf), `${tf} must not be offered`)
    assert.equal(tfs.at(-1), 'MAX')
  })

  test('offers a year only once the stock has traded for all of it', () => {
    assert.ok(timeframesSince('2025-12-01', TODAY).includes('1Y'), 'exactly one year')
    assert.ok(!timeframesSince('2025-12-02', TODAY).includes('1Y'), 'one day short')
  })

  // Kite starts around 2000-01-03 for old stocks such as RELIANCE.
  test('a long history gets a ladder: every year to 5, then every 5', () => {
    const years = timeframesSince('2000-01-03', TODAY).filter(tf => /^\d+Y$/.test(tf))
    assert.deepEqual(years, ['1Y', '2Y', '3Y', '4Y', '5Y', '10Y', '15Y', '20Y', '25Y'])
  })

  test('a listing from this year has no YTD (it would equal MAX) and no full-year window', () => {
    const tfs = timeframesSince('2026-08-10', TODAY)
    assert.deepEqual(tfs, ['1D', '1W', '1M', '3M', 'MAX'])
  })

  test('a listing from last week keeps only the intraday and weekly views plus MAX', () => {
    assert.deepEqual(timeframesSince('2026-11-25', TODAY), ['1D', '1W', 'MAX'])
  })

  test('month arithmetic clamps to the end of a short month', () => {
    // 31 Mar − 1 month is 28 Feb 2026 (not 3 Mar), so a 28 Feb listing covers 1M.
    assert.ok(timeframesSince('2026-02-28', new Date(2026, 2, 31)).includes('1M'))
    assert.ok(!timeframesSince('2026-03-01', new Date(2026, 2, 31)).includes('1M'))
  })

  test('falls back to the old fixed row while the first date is unknown', () => {
    assert.equal(timeframesSince(null, TODAY), DEFAULT_TIMEFRAMES)
    assert.equal(timeframesSince('15-Mar-2021', TODAY), DEFAULT_TIMEFRAMES)
    assert.equal(timeframesSince(undefined), DEFAULT_TIMEFRAMES)
  })
})

describe('yearsSince', () => {
  test('rounds to one decimal', () => {
    assert.equal(yearsSince('2021-03-15', TODAY), 5.7)
  })
  test('is null for an unknown date and never negative', () => {
    assert.equal(yearsSince(null, TODAY), null)
    assert.equal(yearsSince('2027-01-01', TODAY), 0)
  })
})
