import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { timeframesSince, yearsSince, DEFAULT_TIMEFRAMES, formatDay, historySpan, historyCaption } from './timeframes.js'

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

// MEESHO: first candle 2025-12-10, seen on 2026-12-04. The case that started this.
const DEC4 = new Date(2026, 11, 4)

describe('historySpan', () => {
  test('under a year it counts days, so 359 days never reads as "1.0 years"', () => {
    assert.equal(yearsSince('2025-12-10', DEC4), 1, 'the rounding historySpan exists to avoid')
    assert.equal(historySpan('2025-12-10', DEC4), '359 days')
    assert.equal(historySpan('2026-12-03', DEC4), '1 day')
  })

  test('"1.0 years" appears on exactly the day the 1Y button does', () => {
    assert.ok(timeframesSince('2025-12-04', DEC4).includes('1Y'))
    assert.equal(historySpan('2025-12-04', DEC4), '1.0 years')
    assert.ok(!timeframesSince('2025-12-05', DEC4).includes('1Y'))
    assert.equal(historySpan('2025-12-05', DEC4), '364 days')
  })

  test('years are floored from whole months, never rounded up', () => {
    assert.equal(historySpan('2021-03-15', TODAY), '5.6 years') // 68 whole months
    assert.equal(historySpan('2000-01-03', TODAY), '26.8 years') // 322 months = 26.83
    assert.equal(historySpan('2021-12-02', TODAY), '4.9 years') // one day short of 5
  })

  test('unknown or future dates', () => {
    assert.equal(historySpan(null, TODAY), null)
    assert.equal(historySpan('2027-01-01', TODAY), '0 days')
  })
})

describe('formatDay', () => {
  test('prints the chart axis style and passes anything else through', () => {
    assert.equal(formatDay('2025-12-10'), 'Dec 10, 2025')
    assert.equal(formatDay('2005-04-01T00:00:00+05:30'), 'Apr 1, 2005')
    assert.equal(formatDay('Dec 10, 2025'), 'Dec 10, 2025')
    assert.equal(formatDay(null), null)
  })
})

describe('historyCaption', () => {
  test('a stock under a year old says when it listed and that 1Y and longer cannot exist', () => {
    const options = timeframesSince('2025-12-10', DEC4)
    assert.deepEqual(options, ['1D', '1W', '1M', '3M', '6M', 'YTD', 'MAX'])
    const line = historyCaption('2025-12-10', 'MAX', options, DEC4)
    assert.match(line, /Dec 10, 2025, 359 days ago/)
    assert.match(line, /1Y and longer are not offered/)
    assert.equal(historyCaption('2025-12-10', '3M', options, DEC4), line, 'shown on every range, not only MAX')
  })

  test('names the first range that is missing', () => {
    const options = timeframesSince('2023-06-01', DEC4)
    assert.match(historyCaption('2023-06-01', '1Y', options, DEC4), /4Y and longer are not offered/)
  })

  test('a long history needs no caption except on MAX', () => {
    const options = timeframesSince('2012-06-01', DEC4)
    assert.equal(historyCaption('2012-06-01', '5Y', options, DEC4), null)
    assert.equal(historyCaption('2012-06-01', 'MAX', options, DEC4),
      'MAX: everything since the first trading day on Kite, Jun 1, 2012 (14.5 years).')
  })

  test("a first date at Kite's 2000 floor is called the floor, not the listing day", () => {
    const options = timeframesSince('2000-01-03', DEC4)
    assert.match(historyCaption('2000-01-03', 'MAX', options, DEC4), /^MAX starts Jan 3, 2000, where Kite's daily history begins/)
    assert.equal(historyCaption('2000-01-03', '25Y', options, DEC4), null)
  })

  test('says nothing while the first date is unknown', () => {
    assert.equal(historyCaption(null, 'MAX', DEFAULT_TIMEFRAMES, DEC4), null)
  })
})
