import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { smaCrosses, crossView, orderByCross, sessionCalendar, exchangeDay, sessionDoneTest } from './smaCross.js'
import { computeSMA } from './sectorAnalytics.js'

const NSE = { timeZone: 'Asia/Kolkata', closeMinutes: 16 * 60 }
const LATER = new Date('2026-12-04T06:00:00Z') // a Friday, every test bar long finished

// Weekdays from 2026-11-02 (a Monday), stamped the way Kite stamps a daily bar.
function weekdays(count, from = '2026-11-02') {
  const out = []
  for (let d = new Date(`${from}T00:00:00Z`); out.length < count; d = new Date(d.getTime() + 86400000)) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10))
  }
  return out
}
const kiteBars = (days, closes) => days.map((d, i) => ({ date: `${d}T00:00:00+05:30`, close: closes[i] }))

// 3-bar average, worked by hand: below from 11-05, first close back above on
// 11-11 (7 >= (7+6+7)/3), above since.
const DAYS = weekdays(10)
const CLOSES = [10, 10, 10, 9, 8, 7, 6, 7, 9, 12]

describe('smaCrosses', () => {
  test('dates the first close on the current side and counts the sessions after it', () => {
    const t = smaCrosses(kiteBars(DAYS, CLOSES), { periods: [3], ...NSE, now: LATER })[3]
    assert.equal(t.state, 'above')
    assert.equal(t.crossDate, '2026-11-11')
    assert.equal(t.sessionsAgo, 2)
    assert.equal(t.asOf, '2026-11-13')
    assert.equal(t.openBar, null)
  })

  // The card's column is `lastClose >= computeSMA(closes, period)`. If the
  // cross were decided by a different float, a stock could sit in "Above"
  // with a cross history that says it is below.
  test('the latest side is the column test exactly, on random series', () => {
    let s = 42
    for (let run = 0; run < 200; run++) {
      const days = weekdays(260, '2025-11-03')
      let p = 100
      const closes = days.map(() => {
        s = (s * 1103515245 + 12345) % 2147483648
        p = Math.round(p * (1 + (s / 2147483648 - 0.5) * 0.03) * 100) / 100
        return p
      })
      const t = smaCrosses(kiteBars(days, closes), { ...NSE, now: LATER })
      for (const period of [50, 200]) {
        const column = closes.at(-1) >= computeSMA(closes, period)
        assert.equal(t[period].state === 'above', column, `run ${run}, period ${period}`)
      }
    }
  })

  test('a close exactly on the average counts as above, as the column does', () => {
    // Last close 10, its 3-bar mean (9 + 11 + 10) / 3 = 10 exactly.
    const t = smaCrosses(kiteBars(weekdays(4), [5, 9, 11, 10]), { periods: [3], ...NSE, now: LATER })[3]
    assert.equal(t.state, 'above')
    assert.equal(10 >= computeSMA([5, 9, 11, 10], 3), true, 'the column agrees')
  })

  test("today's bar is left out until 16:00 IST, then counted", () => {
    const days = weekdays(10, '2026-11-20') // ends Thursday 2026-12-03
    const closes = [10, 10, 10, 9, 8, 7, 6, 7, 9, 12]
    const during = smaCrosses(kiteBars(days, closes), { periods: [3], ...NSE, now: new Date('2026-12-03T09:00:00Z') })[3] // 14:30 IST
    assert.equal(during.openBar, '2026-12-03')
    assert.equal(during.asOf, '2026-12-02')
    const after = smaCrosses(kiteBars(days, closes), { periods: [3], ...NSE, now: new Date('2026-12-03T10:45:00Z') })[3] // 16:15 IST
    assert.equal(after.openBar, null)
    assert.equal(after.asOf, '2026-12-03')
  })

  test('a side held since the first bar with an average has no date, only a lower bound', () => {
    const t = smaCrosses(kiteBars(weekdays(6), [1, 2, 3, 4, 5, 6]), { periods: [3], ...NSE, now: LATER })[3]
    assert.equal(t.state, 'above')
    assert.equal(t.crossDate, null)
    assert.equal(t.sessionsAgo, null)
    assert.equal(t.atLeast, 3)
    assert.equal(t.measuredSince, '2026-11-04')
  })

  test('too little history gives null for that period only', () => {
    const t = smaCrosses(kiteBars(DAYS, CLOSES), { periods: [3, 50], ...NSE, now: LATER })
    assert.ok(t[3])
    assert.equal(t[50], null)
    assert.equal(t.sessions.length, 10)
  })

  test('junk closes are dropped and a repeated day keeps its last close', () => {
    const bars = [...kiteBars(DAYS, CLOSES), { date: DAYS[9] + 'T00:00:00+05:30', close: 5 }, { date: '2026-11-30T00:00:00+05:30', close: null }]
    const t = smaCrosses(bars, { periods: [3], ...NSE, now: LATER })[3]
    assert.equal(t.asOf, '2026-11-13')
    assert.equal(t.state, 'below', 'the repeated 11-13 bar (close 5) replaced the 12')
  })
})

describe('exchangeDay', () => {
  test('reads Kite and Alpaca stamps in the exchange zone, bare days as they are', () => {
    assert.equal(exchangeDay('2026-12-03T00:00:00+05:30', 'Asia/Kolkata'), '2026-12-03')
    assert.equal(exchangeDay('2026-12-03T05:00:00Z', 'America/New_York'), '2026-12-03')
    assert.equal(exchangeDay('2026-12-03', 'America/New_York'), '2026-12-03', 'never shifted through UTC')
    assert.equal(exchangeDay('not a date', 'Asia/Kolkata'), null)
    assert.equal(exchangeDay(null, 'Asia/Kolkata'), null)
  })

  test('a session is done after the close time on its own day, or any later day', () => {
    const done = sessionDoneTest(NSE, new Date('2026-12-03T10:00:00Z')) // 15:30 IST
    assert.equal(done('2026-12-02'), true)
    assert.equal(done('2026-12-03'), false)
  })
})

describe('crossView and the shared calendar', () => {
  test('a stock suspended after its cross is counted on the sector calendar, not its own bars', () => {
    const a = smaCrosses(kiteBars(DAYS, CLOSES), { periods: [3], ...NSE, now: LATER })
    const bDays = DAYS.filter(d => d !== '2026-11-12')
    const b = smaCrosses(kiteBars(bDays, [10, 10, 10, 9, 8, 7, 6, 7, 12]), { periods: [3], ...NSE, now: LATER })
    assert.equal(b[3].crossDate, '2026-11-11')
    assert.equal(b[3].sessionsAgo, 1, 'own bars skip the suspended day')
    const calendar = sessionCalendar([a.sessions, b.sessions])
    assert.equal(crossView(b[3], true, calendar).sessionsAgo, 2)
  })

  test('a live bar across the line from the last close is pending, with no date', () => {
    const t = smaCrosses(kiteBars(DAYS, CLOSES), { periods: [3], ...NSE, now: LATER })[3]
    const v = crossView(t, false, [])
    assert.equal(v.pending, true)
    assert.equal(v.side, 'below')
    assert.equal(v.closeSide, 'above')
    assert.equal(v.fresh, false)
    assert.equal(crossView(t, true, []).pending, false)
  })

  test('fresh means a close across within the last five sessions', () => {
    const t = smaCrosses(kiteBars(DAYS, CLOSES), { periods: [3], ...NSE, now: LATER })[3]
    assert.equal(crossView(t, true).fresh, true)
    assert.equal(crossView({ ...t, sessionsAgo: 5 }, true).fresh, false)
    assert.equal(crossView(null, true), null)
  })
})

describe('orderByCross', () => {
  const v = (extra) => ({ pending: false, sessionsAgo: null, atLeast: null, ...extra })
  test('crossing now, then newest cross, then held all history, then no data; ties by name', () => {
    const items = [
      { name: 'Old', cross: v({ sessionsAgo: 40 }) },
      { name: 'No data A' },
      { name: 'Held long', cross: v({ atLeast: 700 }) },
      { name: 'Zeta new', cross: v({ sessionsAgo: 1 }) },
      { name: 'Alpha new', cross: v({ sessionsAgo: 1 }) },
      { name: 'Now', cross: v({ pending: true }) },
      { name: 'Held short', cross: v({ atLeast: 300 }) },
      { name: 'No data B' },
    ]
    assert.deepEqual(orderByCross(items).map(i => i.name),
      ['Now', 'Alpha new', 'Zeta new', 'Old', 'Held short', 'Held long', 'No data A', 'No data B'])
  })
})
