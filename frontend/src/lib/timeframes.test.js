import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { timeframesSince, startsBeforeHistory, yearsSince, DEFAULT_TIMEFRAMES, formatDay, historySpan, historyCaption } from './timeframes.js'

const TODAY = new Date(2026, 11, 1) // 2026-12-01, local

// BANK10ADD, a DSP bank ETF: first candle 2026-03-12, seen on 2026-12-07.
const DEC7 = new Date(2026, 11, 7)
const short = (firstDate, today = TODAY) =>
  timeframesSince(firstDate, today).filter(tf => startsBeforeHistory(tf, firstDate, today))

describe('timeframesSince', () => {
  test('a nine-month-old ETF still gets YTD and 1Y to 5Y', () => {
    assert.deepEqual(timeframesSince('2026-03-12', DEC7), [...DEFAULT_TIMEFRAMES, 'MAX'])
  })

  test('the row is the same for a stock listed last week and one listed in 2021', () => {
    assert.deepEqual(timeframesSince('2026-11-25', TODAY), [...DEFAULT_TIMEFRAMES, 'MAX'])
    assert.deepEqual(timeframesSince('2021-03-15', TODAY), [...DEFAULT_TIMEFRAMES, 'MAX'])
  })

  // Kite starts around 2000-01-03 for old stocks such as RELIANCE. The rungs
  // past 5Y are only for stocks that have them.
  test('a long history gets a ladder: every year to 5, then every 5', () => {
    const years = timeframesSince('2000-01-03', TODAY).filter(tf => /^\d+Y$/.test(tf))
    assert.deepEqual(years, ['1Y', '2Y', '3Y', '4Y', '5Y', '10Y', '15Y', '20Y', '25Y'])
    assert.ok(timeframesSince('2016-12-01', TODAY).includes('10Y'), 'exactly ten years')
    assert.ok(!timeframesSince('2016-12-02', TODAY).includes('10Y'), 'one day short')
  })

  test('keeps the fixed row, without MAX, while the first date is unknown', () => {
    assert.equal(timeframesSince(null, TODAY), DEFAULT_TIMEFRAMES)
    assert.equal(timeframesSince('15-Mar-2021', TODAY), DEFAULT_TIMEFRAMES)
    assert.equal(timeframesSince(undefined), DEFAULT_TIMEFRAMES)
  })
})

describe('startsBeforeHistory', () => {
  test('marks every range that begins before the first candle', () => {
    assert.deepEqual(short('2026-03-12', DEC7), ['YTD', '1Y', '2Y', '3Y', '4Y', '5Y'])
    assert.deepEqual(short('2024-09-20'), ['3Y', '4Y', '5Y'])
    assert.deepEqual(short('2021-03-15'), [])
    assert.deepEqual(short('2000-01-03'), [])
  })

  test('a listing from last week: every range but 1D and MAX', () => {
    assert.deepEqual(short('2026-11-25'), DEFAULT_TIMEFRAMES.filter(tf => tf !== '1D'))
  })

  test('a range is whole on the day the stock completes it, not before', () => {
    assert.equal(startsBeforeHistory('1Y', '2025-12-01', TODAY), false, 'exactly one year')
    assert.equal(startsBeforeHistory('1Y', '2025-12-02', TODAY), true, 'one day short')
    assert.equal(startsBeforeHistory('1W', '2026-11-24', TODAY), false)
    assert.equal(startsBeforeHistory('YTD', '2026-01-01', TODAY), false)
    assert.equal(startsBeforeHistory('YTD', '2026-01-02', TODAY), true)
  })

  test('month arithmetic clamps to the end of a short month', () => {
    // 31 Mar − 1 month is 28 Feb 2026 (not 3 Mar), so a 28 Feb listing covers 1M.
    assert.equal(startsBeforeHistory('1M', '2026-02-28', new Date(2026, 2, 31)), false)
    assert.equal(startsBeforeHistory('1M', '2026-03-01', new Date(2026, 2, 31)), true)
  })

  test('never marks anything while the first date is unknown', () => {
    assert.equal(startsBeforeHistory('5Y', null, TODAY), false)
    assert.equal(startsBeforeHistory('5Y', '15-Mar-2021', TODAY), false)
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

  test('"1.0 years" appears on exactly the day 1Y becomes whole', () => {
    assert.equal(startsBeforeHistory('1Y', '2025-12-04', DEC4), false)
    assert.equal(historySpan('2025-12-04', DEC4), '1.0 years')
    assert.equal(startsBeforeHistory('1Y', '2025-12-05', DEC4), true)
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
  test('a range cut short says so, with the date it really starts', () => {
    for (const tf of ['YTD', '1Y', '5Y']) {
      assert.equal(historyCaption('2026-03-12', tf, DEC7),
        `${tf} is cut short: the first trading day on Kite is Mar 12, 2026, 270 days ago. Everything here covers since then, the same as MAX.`)
    }
  })

  test('on a whole range, a short history explains the dashed buttons', () => {
    const line = historyCaption('2026-03-12', '3M', DEC7)
    assert.equal(line, 'First trading day on Kite: Mar 12, 2026, 270 days ago. Dashed ranges start before that, so they show the same as MAX.')
    assert.equal(historyCaption('2026-03-12', 'MAX', DEC7), line)
    assert.match(historyCaption('2023-06-01', '1Y', DEC4), /^First trading day on Kite: Jun 1, 2023, 3\.5 years ago\. Dashed/)
  })

  test('a long history needs no caption except on MAX', () => {
    assert.equal(historyCaption('2012-06-01', '5Y', DEC4), null)
    assert.equal(historyCaption('2012-06-01', 'MAX', DEC4),
      'MAX: everything since the first trading day on Kite, Jun 1, 2012 (14.5 years).')
  })

  test("a first date at Kite's 2000 floor is called the floor, not the listing day", () => {
    assert.match(historyCaption('2000-01-03', 'MAX', DEC4), /^MAX starts Jan 3, 2000, where Kite's daily history begins/)
    assert.equal(historyCaption('2000-01-03', '25Y', DEC4), null)
  })

  test('says nothing while the first date is unknown', () => {
    assert.equal(historyCaption(null, 'MAX', DEC4), null)
  })
})
