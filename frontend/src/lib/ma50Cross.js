// ─── When did it cross its 50-day average? ──────────────────────────────────
//
// The US sector breadth panel used to list "Above 50DMA" and "Below 50DMA" as
// two flat columns. That answers "how many", not "which of these just turned":
// a fund that closed above its average yesterday and one that has been above
// it since spring sat side by side, indistinguishable. This file turns each
// fund's daily closes into the dates that tell them apart.
//
// Everything here is a description of closes that already happened — when the
// side last changed, how far the price is from the average, which way the
// average itself is moving. None of it is a forecast, and nothing here ranks
// funds by what they might do next: the panel orders by how recently each one
// crossed, which is a fact about the past. If a "recent cross" ordering or
// marker is ever presented as predictive, it needs a registry entry and a
// scorecard first (CLAUDE.md, "validate before you add").
//
// Definitions, chosen to agree with the panel's existing column test:
//   50DMA at bar i  = mean of the 50 closes ending at bar i (inclusive)
//   above at bar i  = close_i > 50DMA_i — strictly, as returnsAtPrice decides
//                     the column; a close exactly on the line counts as below
//   cross           = the first close on the current side; "N sessions ago"
//                     counts the sessions after that bar, so a cross on the
//                     latest bar is 0
//
// Only finished sessions count. During the trading day the series ends in
// today's bar, whose "close" is just the latest print; a cross on it is no
// more settled than the live price. So today's bar is left out until the
// market's session clock says it is final (SESSION_CLOCK below), and a live
// price across the line from the last finished close shows as "crossing now"
// with no date — never as a cross "0 sessions ago" that may undo itself by the
// bell.
//
// Sessions are bars, never calendar days. And they are counted on the calendar
// every loaded row shares (sessionCalendar), not on one fund's own bars: a thin
// ETF with no print one day has no bar for it, and counting its own bars would
// make its cross look a session more recent than it was.

export const MA_PERIOD = 50

// Each market's bars are dated in its own time zone, and a session is final
// at `closeMinutes` past local midnight on its own date.
//   US  16:15 New York, the cut rrg/series.js weekComplete reads a week by.
//   IN  16:00 IST, the line the sector detail page (marketConfig.js) and the
//       NSE scrapers (backend/scraper/sessionClock.js) already use: the
//       closing auction ends at 15:40 and index closes are set from it.
// The zone matters as much as the hour. Kite stamps an Indian daily bar at IST
// midnight, which in New York is 13:30 the day before, so an Indian series
// read on the US clock files every bar a session early.
export const SESSION_CLOCK = {
  US: { timeZone: 'America/New_York', closeMinutes: 16 * 60 + 15 },
  IN: { timeZone: 'Asia/Kolkata', closeMinutes: 16 * 60 },
}
// The average's direction is its change over the last two weeks: one week of a
// 50-bar mean moves too little to read, a month lags the turn it describes.
export const SLOPE_SESSIONS = 10
// A display band, not a signal threshold: an average that moved less than this
// over SLOPE_SESSIONS draws as flat rather than as an arrow that means nothing.
export const FLAT_SLOPE_PCT = 0.25
// "New" marker: the cross bar is one of the last five sessions — a trading week.
export const FRESH_SESSIONS = 5
// Length of the distance path the row's small line draws.
export const PATH_SESSIONS = 20

// A fresh Intl formatter per bar cost 2.6 s for one pass over four years of
// ~30 funds, measured, again on each render while rows stream in. So there is
// one formatter per zone, and the local day of a given timestamp — which never
// changes — is converted once per zone.
const formatters = new Map()
function formatterFor(timeZone, withClock) {
  const key = `${timeZone}|${withClock}`
  let f = formatters.get(key)
  if (!f) {
    f = withClock
      ? new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      : new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    formatters.set(key, f)
  }
  return f
}

const dayCache = new Map()
/** An instant as its calendar date in `timeZone`; a plain date passes through. */
function localDay(value, timeZone) {
  if (typeof value !== 'string') value = value instanceof Date ? value.toISOString() : null
  if (!value) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  const key = `${timeZone}|${value}`
  let d = dayCache.get(key)
  if (d === undefined) {
    const t = new Date(value)
    d = Number.isFinite(+t) ? formatterFor(timeZone, false).format(t) : null
    if (dayCache.size > 100_000) dayCache.clear()
    dayCache.set(key, d)
  }
  return d
}

// The clock is read once per pass, not once per bar.
function completeBefore(now, { timeZone, closeMinutes } = SESSION_CLOCK.US) {
  const p = Object.fromEntries(formatterFor(timeZone, true).formatToParts(now).map(x => [x.type, x.value]))
  const today = `${p.year}-${p.month}-${p.day}`
  const closed = +p.hour * 60 + +p.minute >= closeMinutes
  return (date) => date < today || (date === today && closed)
}

/**
 * Has the regular session on this local date finished? Its clock's close on
 * the day itself (16:15 New York by default), or any later date. Early-close
 * days read as open until then — late, never early.
 */
export function sessionComplete(date, now = new Date(), clock = SESSION_CLOCK.US) {
  return completeBefore(now, clock)(date)
}

/**
 * One fund's 50-day-average history, from its daily bars ({ date, close }).
 * Null when there are fewer than MA_PERIOD usable closes.
 *
 *   state      'above' | 'below', at the latest close
 *   crossDate  local date of the first close on that side; null when the side
 *              has held since the first bar that has an average (then
 *              `atLeast` is the lower bound on how long, in sessions)
 *   sessionsAgo  bars after crossDate in this fund's own series
 *   sma50, lastClose, distPct   latest average, close and % distance
 *   distPath   % distance at each of the last PATH_SESSIONS closes
 *   slopePct, slope   the average's % change over SLOPE_SESSIONS, and
 *              'rising' | 'falling' | 'flat' (null when too short)
 *   asOf       local date of the latest finished close
 *   openBar    local date of a bar left out because its session is still
 *              trading, else null
 */
export function ma50Trend(bars, { period = MA_PERIOD, now = new Date(), clock = SESSION_CLOCK.US } = {}) {
  // Clean and sort: one close per local date, last write wins, junk dropped.
  const byDate = new Map()
  for (const b of bars || []) {
    if (!b || !(Number.isFinite(b.close) && b.close > 0)) continue
    const date = localDay(b.date, clock.timeZone)
    if (date) byDate.set(date, b.close)
  }
  const all = [...byDate].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const complete = completeBefore(now, clock)
  const pts = all.filter(([d]) => complete(d))
  const openBar = pts.length < all.length ? all[all.length - 1][0] : null
  const n = pts.length
  if (n < period) return null
  const dates = pts.map(p => p[0])
  const closes = pts.map(p => p[1])

  // Each window summed from zero, left to right — the same order as
  // historyPricingInputs' slice().reduce(), so once the session is over the
  // latest average here is the same float the panel's column was decided by,
  // not one rounding away.
  const sma = new Array(n).fill(null)
  for (let i = period - 1; i < n; i++) {
    let sum = 0
    for (let j = i - period + 1; j <= i; j++) sum += closes[j]
    sma[i] = sum / period
  }
  const above = (i) => closes[i] > sma[i]
  const dist = (i) => (closes[i] / sma[i] - 1) * 100

  const last = n - 1
  const first = period - 1
  const isAbove = above(last)
  let runStart = last
  while (runStart > first && above(runStart - 1) === isAbove) runStart--
  // Held since the first measurable bar: the cross is older than the data, so
  // there is no date to give — only how long it has held at least.
  const censored = runStart === first

  const pathFrom = Math.max(first, last - PATH_SESSIONS + 1)
  const distPath = []
  for (let i = pathFrom; i <= last; i++) distPath.push(dist(i))

  let slopePct = null, slope = null
  if (last - SLOPE_SESSIONS >= first) {
    slopePct = (sma[last] / sma[last - SLOPE_SESSIONS] - 1) * 100
    slope = slopePct > FLAT_SLOPE_PCT ? 'rising' : slopePct < -FLAT_SLOPE_PCT ? 'falling' : 'flat'
  }

  return {
    state: isAbove ? 'above' : 'below',
    crossDate: censored ? null : dates[runStart],
    sessionsAgo: censored ? null : last - runStart,
    atLeast: censored ? last - first : null,
    sma50: sma[last],
    lastClose: closes[last],
    distPct: dist(last),
    distPath,
    slopePct,
    slope,
    asOf: dates[last],
    openBar,
  }
}

/**
 * Every finished session any loaded row has a bar for, as sorted local dates.
 * Built from the rows' `history` tails, so it reaches back as far as those do
 * (~120 sessions); a cross older than that is counted on the row's own bars.
 */
export function sessionCalendar(rows, { now = new Date(), clock = SESSION_CLOCK.US } = {}) {
  const complete = completeBefore(now, clock)
  const set = new Set()
  for (const r of rows || []) {
    for (const b of r?.history || []) {
      const d = localDay(b?.date, clock.timeZone)
      if (d && complete(d)) set.add(d)
    }
  }
  return [...set].sort()
}

/**
 * What one panel row shows. The column a row sits in is decided by the LIVE
 * price against the same average (row.aboveSma50); the cross history is
 * decided by closes. When the two disagree the price is across the line but no
 * close has put it there yet: that is `pending` — "crossing now" — and it gets
 * no date or session count, because there is no cross to date.
 */
export function crossView(row, { calendar } = {}) {
  const t = row?.ma50
  if (!t) return null
  const closeSide = t.state
  const live = typeof row.aboveSma50 === 'boolean' ? (row.aboveSma50 ? 'above' : 'below') : closeSide
  const pending = live !== closeSide

  // Counted up to this row's own last finished close, so the count always
  // matches the date it is stated "as of" — a page left open past the bell
  // has a calendar that already holds today, and a history that does not.
  let sessionsAgo = t.sessionsAgo
  if (t.crossDate && calendar?.length && t.crossDate >= calendar[0]) {
    sessionsAgo = 0
    for (const d of calendar) if (d > t.crossDate && d <= t.asOf) sessionsAgo++
  }
  // Distance follows the live price against the average the column was
  // decided by (which includes today's bar while it trades), so its sign
  // always agrees with the column the row is listed in. The US page carries
  // that average in pricingInputs; the Indian page, which has none, as sma50.
  const colSma = row.pricingInputs?.sma50 > 0 ? row.pricingInputs.sma50 : row.sma50 > 0 ? row.sma50 : t.sma50
  const distPct = row.price > 0 && colSma > 0 ? (row.price / colSma - 1) * 100 : t.distPct

  return {
    side: live,
    closeSide,
    pending,
    crossDate: t.crossDate,
    sessionsAgo,
    atLeast: t.atLeast,
    fresh: !pending && sessionsAgo != null && sessionsAgo < FRESH_SESSIONS,
    distPct,
    distPath: t.distPath,
    slope: t.slope,
    slopePct: t.slopePct,
    asOf: t.asOf,
    openBar: t.openBar,
  }
}

// Sort key groups: crossing now, dated crosses, held for all history, unknown.
const group = (v) => (!v ? 3 : v.pending ? 0 : v.sessionsAgo != null ? 1 : 2)

/**
 * One column's rows, newest cross first, each carrying its `cross` view.
 * Ties go by ticker: an order that broke them by distance or slope would be
 * ranking by "strength", which this panel does not claim to measure.
 */
export function orderByCross(rows, { clock = SESSION_CLOCK.US, calendar = sessionCalendar(rows, { clock }) } = {}) {
  return (rows || [])
    .map(r => ({ ...r, cross: crossView(r, { calendar }) }))
    .sort((a, b) => {
      const ga = group(a.cross), gb = group(b.cross)
      if (ga !== gb) return ga - gb
      if (ga === 1 && a.cross.sessionsAgo !== b.cross.sessionsAgo) return a.cross.sessionsAgo - b.cross.sessionsAgo
      if (ga === 2 && a.cross.atLeast !== b.cross.atLeast) return a.cross.atLeast - b.cross.atLeast
      return String(a.id).localeCompare(String(b.id))
    })
}

/** How many rows closed across within the last FRESH_SESSIONS sessions. */
export function freshCount(rows, { clock = SESSION_CLOCK.US, now = new Date(), calendar = sessionCalendar(rows, { clock, now }) } = {}) {
  return (rows || []).filter(r => crossView(r, { calendar })?.fresh).length
}
