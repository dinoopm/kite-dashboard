// ─── Words for the Money Flow history strip ─────────────────────────────────
//
// The backend replays the regime for the last 60 completed sessions and says
// when the current word began (riskRegime.js: regimeHistory / sinceFor). This
// turns that into the one line the panel shows, so "it was risk-off before"
// is answered on the panel rather than by asking.

const fmtDay = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
const sessionsText = (n) => `${n} session${n === 1 ? '' : 's'}`

/** "NEUTRAL since 13 Nov — RISK-OFF before that, 22 Oct – 12 Nov (16 sessions)." */
export function sinceText(since, historyLength) {
  if (!since) return null
  const prev = since.previous
  const before = prev
    ? `${prev.label} before that, ${prev.from === prev.to ? fmtDay(prev.from) : `${fmtDay(prev.from)} – ${fmtDay(prev.to)}`} (${sessionsText(prev.sessions)}).`
    : ''
  if (since.since == null) {
    // Today's live read differs from the last settled session: it changed
    // today, and no completed session carries it yet.
    return `${since.label} as of today's live read${prev ? ` — ${before}` : '.'}`
  }
  if (since.atLeast) return `${since.label} for all of the last ${sessionsText(historyLength)}.`
  return `${since.label} since ${fmtDay(since.since)}${prev ? ` — ${before}` : '.'}`
}

/**
 * When the panel's read was taken, so "live" can be checked rather than
 * trusted: "Read 22:57 · US market open, updates every minute". The panel once
 * showed a read 1½ hours old with nothing to say so. `timeZone` defaults to
 * the viewer's.
 */
export function readAtText(asOf, marketOpen, { now = new Date(), timeZone } = {}) {
  const at = new Date(asOf)
  if (!asOf || Number.isNaN(at.getTime())) return null
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone })
  const dayOf = (d) => d.toLocaleDateString('en-CA', { timeZone })
  const day = dayOf(at) === dayOf(now) ? '' : `${at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone })}, `
  return `Read ${day}${time} · ${marketOpen ? 'US market open, updates every minute' : 'US market closed'}`
}

/**
 * What the word did as a buy/sell rule, from the registry's copy of
 * backend/moneyFlowTimingStudy.js. A red RISK-OFF reads as "sell"; replayed
 * on the S&P 500 and Nasdaq 100, acting on it lost to holding, so the panel
 * says so next to the word rather than leaving the colour to imply it.
 */
export function timingNote(study) {
  const c = study?.cagr
  if (!c?.SPY || !c?.QQQ || !study.period) return null
  const years = `${study.period.from.slice(0, 4)}–${study.period.to.slice(0, 4)}`
  return {
    lead: 'Not a buy/sell signal.',
    detail: `Replayed over ${years}, stepping out of the S&P 500 / Nasdaq 100 on RISK-OFF returned ${c.SPY.outOnRiskOff}% / ${c.QQQ.outOnRiskOff}% a year, against ${c.SPY.hold}% / ${c.QQQ.hold}% for holding.`,
  }
}

/** How many times the word changed across the strip — its twitchiness, shown, not hidden. */
export function changesIn(history) {
  let n = 0
  for (let i = 1; i < (history?.length || 0); i++) if (history[i].label !== history[i - 1].label) n++
  return n
}

const signed = (v, d = 1) => (v == null ? '–' : `${v >= 0 ? '+' : ''}${v.toFixed(d)}`)

/** One cell's tooltip: the date, the word, and the three readings behind it. */
export function cellTitle(h) {
  return `${fmtDay(h.date)} · ${h.label}\n10Y ${h.yield?.toFixed(2)}% (${signed(h.yield1mo, 2)}pp in a month) · S&P vs Treasuries ${signed(h.spyTlt1mo)}pp · junk vs IG ${signed(h.hygLqd1mo)}pp`
}

export { fmtDay }
