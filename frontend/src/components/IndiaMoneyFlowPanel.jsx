import { useState, useEffect } from 'react'
import MoneyFlowPanel from './MoneyFlowPanel'
import { indiaReadAtText, indiaTimingNote, indiaCellTitle, gapNote } from '../lib/indiaMoneyFlow'

// India money flow (/api/india-money-flow): is money leaning toward risk or
// toward safety in Indian markets? Three gauges — NIFTY 50 vs the 10Y G-sec
// index, smallcaps vs NIFTY 50, the rupee — into one verdict, drawn exactly
// like the US panel (MoneyFlowPanel). See backend/indiaMoneyFlow.js for why
// those three and not the US ones.
//
// Settled closes only: the word changes once a day, after NSE posts the
// session's index file in the evening. Re-reading every half hour is enough
// to pick that up the same evening.
const POLL_MS = 30 * 60 * 1000

export default function IndiaMoneyFlowPanel() {
  const [d, setD] = useState(null)

  useEffect(() => {
    let on = true
    let timer = null
    const load = () => fetch('/api/india-money-flow')
      .then(r => (r.ok ? r.json() : null))
      .then(j => { if (on && j && !j.error) setD(j) })
      .catch(() => null)
      .then(() => { if (on) timer = setTimeout(load, POLL_MS) })
    load()
    return () => { on = false; clearTimeout(timer) }
  }, [])

  if (!d) return null
  return (
    <MoneyFlowPanel
      d={d} title="India money flow" signal="india_risk_regime" market="IN"
      readAt={indiaReadAtText(d.sessionDate, d.sessionsBehind)} timing={indiaTimingNote(d.timingStudy)} cellTitle={indiaCellTitle}
      replayedFrom="NSE closes" recordedAfter="the NSE close"
      note={gapNote(d.calendarGaps)}
    />
  )
}
