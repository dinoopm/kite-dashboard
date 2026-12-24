import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ma50Trend, crossView, sessionCalendar, orderByCross, freshCount, sessionComplete,
  MA_PERIOD, FRESH_SESSIONS, PATH_SESSIONS, SESSION_CLOCK,
} from './ma50Cross.js'
import { historyPricingInputs, returnsAtPrice } from './usIndexPricing.js'

// Weekday dates ENDING on a fixed session, as every live row does (they all
// end on the latest close), stamped the way Alpaca stamps a daily bar — New
// York midnight in UTC — so the ET-date reading is exercised too.
function bars(closes, end = '2026-12-02') {
  const out = []
  const d = new Date(`${end}T05:00:00Z`)
  for (let i = closes.length - 1; i >= 0; i--) {
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1)
    out.unshift({ date: d.toISOString(), close: closes[i] })
    d.setUTCDate(d.getUTCDate() - 1)
  }
  return out
}
const flat = (n, v = 100) => Array.from({ length: n }, () => v)
const etDay = (bar) => bar.date.slice(0, 10)

test('too little history for a 50-day average gives no trend at all', () => {
  assert.equal(ma50Trend(bars(flat(MA_PERIOD - 1))), null)
  assert.equal(ma50Trend([]), null)
  assert.equal(ma50Trend(null), null)
})

test('the cross is the first close on the new side, counted in bars, not calendar days', () => {
  // 60 flat closes, then a jump: bar 60 is the first close above its average.
  // Four more bars follow, one across a weekend, so calendar days ≠ sessions.
  const b = bars([...flat(60), 110, 111, 112, 113, 114])
  const t = ma50Trend(b)
  assert.equal(t.state, 'above')
  assert.equal(t.crossDate, etDay(b[60]))
  assert.equal(t.sessionsAgo, 4)
  assert.equal(t.atLeast, null)
  assert.equal(t.asOf, etDay(b[b.length - 1]))
})

test('a fall below is found the same way, and a cross on the latest bar is 0 sessions ago', () => {
  const b = bars([...flat(55, 100), ...flat(10, 105), 90])
  const t = ma50Trend(b)
  assert.equal(t.state, 'below')
  assert.equal(t.crossDate, etDay(b[b.length - 1]))
  assert.equal(t.sessionsAgo, 0)
})

test('a close exactly on the average counts as below, as the panel’s column test does', () => {
  const t = ma50Trend(bars(flat(70, 100)))
  assert.equal(t.state, 'below')
})

test('a side held since the first measurable bar is reported as a lower bound, not a date', () => {
  // Rising every day: above its average from bar 49 (the first that has one).
  const closes = Array.from({ length: 80 }, (_, i) => 100 + i)
  const t = ma50Trend(bars(closes))
  assert.equal(t.state, 'above')
  assert.equal(t.crossDate, null)
  assert.equal(t.sessionsAgo, null)
  assert.equal(t.atLeast, 80 - MA_PERIOD)
})

test('the latest 50-day average is bit-identical to the one the panel’s column is decided by', () => {
  // If these could differ, a row could sit in ABOVE while its own cross
  // history said it closed below — the two numbers must be the same number.
  const closes = Array.from({ length: 300 }, (_, i) => 100 + 10 * Math.sin(i / 7) + i * 0.013)
  const b = bars(closes)
  const t = ma50Trend(b)
  const inputs = historyPricingInputs(b)
  assert.equal(t.sma50, inputs.sma50)
  assert.equal(t.state === 'above', returnsAtPrice(inputs, closes[closes.length - 1]).aboveSma50)
})

test('distance, its recent path and the slope of the average are reported', () => {
  const closes = [...flat(60, 100), ...Array.from({ length: 20 }, (_, i) => 101 + i)]
  const t = ma50Trend(bars(closes))
  const last = closes.length - 1
  const sma = closes.slice(last - 49, last + 1).reduce((s, v) => s + v, 0) / 50
  assert.ok(Math.abs(t.distPct - (closes[last] / sma - 1) * 100) < 1e-9)
  assert.equal(t.distPath.length, PATH_SESSIONS)
  assert.ok(Math.abs(t.distPath[t.distPath.length - 1] - t.distPct) < 1e-9)
  assert.equal(t.slope, 'rising')
  assert.ok(t.slopePct > 0)

  const down = ma50Trend(bars([...flat(60, 100), ...Array.from({ length: 20 }, (_, i) => 99 - i)]))
  assert.equal(down.slope, 'falling')
  assert.equal(ma50Trend(bars(flat(70, 100))).slope, 'flat')
})

test('bars arriving unsorted or with junk closes are cleaned before counting', () => {
  const b = bars([...flat(60), 110, 111, 112])
  const shuffled = [b[61], ...b.slice(0, 61), { date: b[62].date, close: null }, b[62]].reverse()
  const t = ma50Trend(shuffled)
  assert.equal(t.crossDate, etDay(b[60]))
  assert.equal(t.sessionsAgo, 2)
})

// ─── Live view: the column a row sits in comes from the live price ──────────

const rowFrom = (id, closes, extra = {}) => {
  const b = bars(closes)
  const ma50 = ma50Trend(b)
  const inputs = historyPricingInputs(b)
  const price = extra.price ?? closes[closes.length - 1]
  return {
    id, name: id, category: 'sector', price, ma50,
    history: b.map(x => ({ date: x.date, close: x.close })),
    ...returnsAtPrice(inputs, price), ...extra,
  }
}

test('a live price across the line from the last close is "crossing now", not a dated cross', () => {
  // Closes say below since bar 60; the live price is above the same average.
  const row = rowFrom('XLK', [...flat(60, 100), 95, 94, 93], { price: 120 })
  assert.equal(row.aboveSma50, true)
  const v = crossView(row)
  assert.equal(v.pending, true)
  assert.equal(v.fresh, false)
  assert.equal(v.side, 'above')
  assert.ok(v.distPct > 0, 'distance follows the live price, so its sign matches the column')
})

test('sessions are counted on the calendar every row shares, so one missing bar does not shorten a count', () => {
  const full = rowFrom('XLF', [...flat(60), 110, 111, 112, 113, 114])
  // A thin fund with the same closes but no bar on one session after its cross.
  const thinBars = bars([...flat(60), 110, 111, 112, 113, 114])
  thinBars.splice(62, 1)
  const thin = { ...full, id: 'HYDR', ma50: ma50Trend(thinBars), history: thinBars }
  assert.equal(thin.ma50.sessionsAgo, 3, 'its own bars undercount')
  const calendar = sessionCalendar([full, thin])
  assert.equal(crossView(thin, { calendar }).sessionsAgo, 4)
  assert.equal(crossView(full, { calendar }).sessionsAgo, 4)
})

test('a cross older than the shared calendar falls back to the row’s own bar count', () => {
  // Above from bar 60 and climbing, so it never falls back below: 199 sessions.
  const row = rowFrom('XLE', [...flat(60), ...Array.from({ length: 200 }, (_, i) => 110 + i * 0.1)])
  assert.equal(row.ma50.sessionsAgo, 199)
  const calendar = sessionCalendar([{ history: row.history.slice(-120) }])
  assert.equal(crossView(row, { calendar }).sessionsAgo, 199)
})

test('fresh means the cross bar is one of the last FRESH_SESSIONS sessions', () => {
  const mk = (after) => rowFrom('X', [...flat(60), ...flat(after + 1, 110)])
  assert.equal(crossView(mk(FRESH_SESSIONS - 1)).fresh, true)
  assert.equal(crossView(mk(FRESH_SESSIONS)).fresh, false)
})

test('each column reads newest cross first: crossing now, then by sessions, long-held and unknown last', () => {
  const rows = [
    rowFrom('OLD', [...flat(60), ...flat(40, 110)]),            // above, 39 sessions
    rowFrom('NEW', [...flat(60), ...flat(2, 110)]),             // above, 1 session
    rowFrom('HELD', Array.from({ length: 80 }, (_, i) => 100 + i)), // above all history
    rowFrom('NOW', [...flat(60, 100), 95, 94], { price: 130 }),  // closes below, live above
    rowFrom('MID', [...flat(60), ...flat(10, 110)]),            // above, 9 sessions
    rowFrom('TIEB', [...flat(60), ...flat(10, 110)]),           // ties broken by ticker
    { id: 'NODATA', name: 'NODATA', category: 'sector', aboveSma50: true, ma50: null },
  ]
  const ordered = orderByCross(rows).map(r => r.id)
  assert.deepEqual(ordered, ['NOW', 'NEW', 'MID', 'TIEB', 'OLD', 'HELD', 'NODATA'])
})

test('the BELOW column orders the same way: the most recent fall first', () => {
  // A rising lead-in puts each one above first (flat closes sit ON the average,
  // which counts as below), so the drop to 80 is a real fall.
  const up = Array.from({ length: 60 }, (_, i) => 100 + i * 0.5)
  const rows = [
    rowFrom('LONG', [...up, ...flat(30, 80)]),
    rowFrom('JUST', [...up, 80]),
    rowFrom('WEEK', [...up, ...flat(5, 80)]),
  ]
  assert.deepEqual(rows.map(r => r.ma50.sessionsAgo), [29, 0, 4])
  assert.deepEqual(orderByCross(rows).map(r => r.id), ['JUST', 'WEEK', 'LONG'])
  assert.equal(freshCount(rows), 2)
})

// ─── An unfinished session is not a close ───────────────────────────────────

test('a session is complete at 16:15 New York on its own date, as weekComplete reads a week', () => {
  assert.equal(sessionComplete('2026-12-02', new Date('2026-12-03T15:00:00Z')), true)
  assert.equal(sessionComplete('2026-12-03', new Date('2026-12-03T21:14:00Z')), false) // 16:14 ET
  assert.equal(sessionComplete('2026-12-03', new Date('2026-12-03T21:15:00Z')), true)  // 16:15 ET
  assert.equal(sessionComplete('2026-12-04', new Date('2026-12-03T23:00:00Z')), false)
})

test('today’s bar while the session trades is left out of the cross history', () => {
  // Below its average through Dec 2; today's partial bar jumps above it.
  const up = Array.from({ length: 60 }, (_, i) => 100 + i * 0.5)
  const b = bars([...up, ...flat(5, 80), 200], '2026-12-03')
  const midday = new Date('2026-12-03T17:00:00Z') // 12:00 ET
  const during = ma50Trend(b, { now: midday })
  assert.equal(during.state, 'below')
  assert.equal(during.asOf, '2026-12-02')
  assert.equal(during.openBar, '2026-12-03')
  assert.equal(during.sessionsAgo, 4)

  const after = ma50Trend(b, { now: new Date('2026-12-03T21:30:00Z') }) // 16:30 ET
  assert.equal(after.state, 'above')
  assert.equal(after.sessionsAgo, 0)
  assert.equal(after.openBar, null)

  // On the page, the live price above its average shows as crossing now.
  const inputs = historyPricingInputs(b)
  const row = { id: 'X', price: 200, ma50: during, pricingInputs: inputs, history: b, ...returnsAtPrice(inputs, 200) }
  const calendar = sessionCalendar([row], { now: midday })
  assert.equal(calendar[calendar.length - 1], '2026-12-02', 'the open session is not on the calendar yet')
  const v = crossView(row, { calendar })
  assert.equal(v.pending, true)
  assert.equal(v.side, 'above')
  assert.equal(v.closeSide, 'below')

  // Page left open past the bell: the calendar now holds Dec 3, the row's
  // history (loaded at midday) does not. The count stays as of its own close.
  const lateCalendar = sessionCalendar([row], { now: new Date('2026-12-03T21:30:00Z') })
  assert.equal(lateCalendar[lateCalendar.length - 1], '2026-12-03')
  const quiet = { ...row, price: 70, ...returnsAtPrice(inputs, 70) }
  assert.equal(crossView(quiet, { calendar: lateCalendar }).sessionsAgo, 4)
})

// ─── Indian indices: IST dates, final at 16:00 IST ──────────────────────────
// Kite stamps an Indian daily bar at IST midnight ("2026-12-09T00:00:00+05:30").
// Read in New York that instant is 13:30 the DAY BEFORE, so every Indian bar
// read on the US clock would be filed a session early, and today's bar would
// be "complete" from 01:45 IST.
function istBars(closes, end = '2026-12-09') {
  return bars(closes, end).map(b => ({ ...b, date: `${b.date.slice(0, 10)}T00:00:00+05:30` }))
}
const IN = { clock: SESSION_CLOCK.IN }

test('an Indian session is complete at 16:00 IST on its own date', () => {
  assert.equal(sessionComplete('2026-12-09', new Date('2026-12-09T10:29:00Z'), SESSION_CLOCK.IN), false) // 15:59 IST
  assert.equal(sessionComplete('2026-12-09', new Date('2026-12-09T10:30:00Z'), SESSION_CLOCK.IN), true)  // 16:00 IST
  // The US clock, unchanged by the option existing: 16:15 New York.
  assert.equal(sessionComplete('2026-12-09', new Date('2026-12-09T10:30:00Z')), false)
})

test('Indian bars are dated in IST, not shifted a day by a New York reading', () => {
  const up = Array.from({ length: 60 }, (_, i) => 100 + i * 0.5)
  const b = istBars([...up, ...flat(3, 80)], '2026-12-09')
  const evening = new Date('2026-12-09T13:00:00Z') // 18:30 IST
  const t = ma50Trend(b, { now: evening, ...IN })
  assert.equal(t.asOf, '2026-12-09')
  assert.equal(t.crossDate, '2026-12-07')
  assert.equal(t.sessionsAgo, 2)
  assert.equal(t.openBar, null)
  const cal = sessionCalendar([{ history: b }], { now: evening, ...IN })
  assert.equal(cal[cal.length - 1], '2026-12-09')
  assert.equal(cal.includes('2026-12-06'), false, 'no Saturday: nothing was read a day early')
})

test('today’s Indian bar is left out until 16:00 IST', () => {
  const up = Array.from({ length: 60 }, (_, i) => 100 + i * 0.5)
  const b = istBars([...up, ...flat(3, 80), 200], '2026-12-10')
  const midday = new Date('2026-12-10T06:30:00Z') // 12:00 IST
  const during = ma50Trend(b, { now: midday, ...IN })
  assert.equal(during.state, 'below')
  assert.equal(during.asOf, '2026-12-09')
  assert.equal(during.openBar, '2026-12-10')
  assert.equal(sessionCalendar([{ history: b }], { now: midday, ...IN }).at(-1), '2026-12-09')

  const after = ma50Trend(b, { now: new Date('2026-12-10T10:45:00Z'), ...IN }) // 16:15 IST
  assert.equal(after.state, 'above')
  assert.equal(after.sessionsAgo, 0)
  assert.equal(after.openBar, null)
})

test('the Indian columns order the same way, on the shared IST calendar', () => {
  const up = Array.from({ length: 60 }, (_, i) => 100 + i * 0.5)
  const evening = new Date('2026-12-09T13:00:00Z')
  const row = (id, closes, price) => {
    const history = istBars(closes, '2026-12-09')
    const ma50 = ma50Trend(history, { now: evening, ...IN })
    return { id, history, ma50, price, aboveSma50: price > ma50.sma50, sma50: ma50.sma50 }
  }
  const older = row('NSE:NIFTY IT', [...up, ...flat(6, 80)], 80)
  const newer = row('NSE:NIFTY BANK', [...up, ...flat(2, 80)], 80)
  const ordered = orderByCross([older, newer], { ...IN, calendar: sessionCalendar([older, newer], { now: evening, ...IN }) })
  assert.deepEqual(ordered.map(r => [r.id, r.cross.sessionsAgo]), [['NSE:NIFTY BANK', 1], ['NSE:NIFTY IT', 5]])
  assert.equal(freshCount([older, newer], { now: evening, ...IN }), 1)
})

// The Indian page has no pricingInputs. Its column is decided against the
// average of the last 50 bars INCLUDING today's, carried as row.sma50, and
// the distance must be measured against that same average or its sign can
// disagree with the column the row is listed in.
test('distance follows row.sma50 when a page has no pricingInputs', () => {
  const t = ma50Trend(istBars(flat(60, 100), '2026-12-09'), { now: new Date('2026-12-09T13:00:00Z'), ...IN })
  const v = crossView({ id: 'X', price: 99, ma50: t, sma50: 98, aboveSma50: true })
  assert.ok(v.distPct > 0, 'listed above, so the distance is positive')
  assert.equal(v.side, 'above')
})
