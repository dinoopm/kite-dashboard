// ─── Words for the India Money Flow panel ───────────────────────────────────
//
// The India read is settled-only (backend/indiaMoneyFlow.js): one NSE session,
// from closes, the same thing the recorder writes. So the panel never says
// "live" — it says which close it is reading — and its timing line quotes the
// replay against holding the NIFTY, or refuses to when the replay is too thin.

import { fmtDay } from './regimeHistory.js'

const monthYear = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' })

/**
 * "As of the 27 Nov NSE close · updates after each close". A gap of two or
 * more weekdays is said out loud: a long weekend explains some, an archive
 * that stopped arriving explains the rest, and the reader can tell which.
 */
export function indiaReadAtText(sessionDate, sessionsBehind) {
  if (!sessionDate) return null
  const base = `As of the ${fmtDay(sessionDate)} NSE close`
  if (sessionsBehind >= 2) return `${base} · ${sessionsBehind} weekdays with no newer NSE file`
  return `${base} · updates after each close`
}

/**
 * What the word did as a buy/sell rule, from the registry's copy of
 * backend/indiaMoneyFlowTimingStudy.js. Below the study's own floor of
 * separate RISK-OFF stretches it says "too few to judge" rather than quote a
 * comparison one or two episodes decided.
 */
export function indiaTimingNote(study) {
  const c = study?.cagr
  if (!c?.NIFTY50 || !study.period) return null
  const span = `${monthYear(study.period.from)}–${monthYear(study.period.to)}`
  const lead = 'Not a buy/sell signal.'
  // Without the episode count and its floor there is no way to tell whether
  // the comparison means anything, so it is not quoted at all.
  if (study.riskOffEpisodes == null || study.minEpisodes == null) return null
  if (study.riskOffEpisodes < study.minEpisodes) {
    return { lead, detail: `Replayed over ${span}, it turned RISK-OFF only ${study.riskOffEpisodes} times — too few to judge it as one.` }
  }
  const years = study.years ? `${study.years} years, as far back as the gilt index goes` : 'as far back as the gilt index goes'
  const small = c.SMALLCAP250 ? `; on the Smallcap 250, ${c.SMALLCAP250.outOnRiskOff}% against ${c.SMALLCAP250.hold}%` : ''
  return {
    lead,
    detail: `Replayed over ${span} (${years}), stepping out of the NIFTY 50 on RISK-OFF returned ${c.NIFTY50.outOnRiskOff}% a year, against ${c.NIFTY50.hold}% for holding it with dividends${small}.`,
  }
}

const signed = (v, d = 1, unit = '') => (v == null ? '–' : `${v >= 0 ? '+' : ''}${v.toFixed(d)}${unit}`)

/** One strip cell's tooltip: the date, the word, and the three readings behind it. */
export function indiaCellTitle(h) {
  return `${fmtDay(h.date)} · ${h.label}\nNIFTY vs gilts ${signed(h.stocksGilts1mo, 1, 'pp')} · smallcaps vs NIFTY ${signed(h.smallcap1mo, 1, 'pp')} · rupee ${signed(h.rupee1mo, 1, '%')}`
}

/** Weekdays inside the strip with no archive file, said rather than counted across. */
export function gapNote(gaps) {
  if (!gaps?.length) return null
  const shown = gaps.slice(0, 3).map(fmtDay).join(', ')
  return `${gaps.length} weekday${gaps.length === 1 ? '' : 's'} in this span had no NSE archive file (${shown}${gaps.length > 3 ? ', …' : ''}), so a month there may count one session short.`
}
