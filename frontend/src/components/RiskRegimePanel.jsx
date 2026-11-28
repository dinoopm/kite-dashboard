import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import MoneyFlowPanel from './MoneyFlowPanel'
import { cellTitle, readAtText, timingNote } from '../lib/regimeHistory'

// Risk-On / Risk-Off gauge (/api/risk-regime): are stocks or bonds winning
// the money right now? Three deterministic signals — 10Y yield direction,
// stocks-vs-Treasuries, junk-vs-quality credit — into one verdict. Answers
// "is money moving into bonds?" at a glance. Drawn by MoneyFlowPanel, which
// the India panel shares.
//
// The word moves during the US session (on 23 Nov it flipped four times), so
// the panel re-reads every minute while the market is open and says when its
// read was taken. It used to fetch once per page load against a 6-hour server
// cache, and showed a read 1½ hours old as "today's live read".
const OPEN_POLL_MS = 60 * 1000
const CLOSED_POLL_MS = 15 * 60 * 1000

export default function RiskRegimePanel() {
  const [d, setD] = useState(null)

  useEffect(() => {
    let on = true
    let timer = null
    const load = () => fetch('/api/risk-regime')
      .then(r => (r.ok ? r.json() : null))
      .then(j => { if (on && j && !j.error) setD(j); return j })
      .catch(() => null)
      // Only a read that says the market is closed waits long; a failed one
      // retries in a minute.
      .then(j => { if (on) timer = setTimeout(load, j?.marketOpen === false ? CLOSED_POLL_MS : OPEN_POLL_MS) })
    load()
    return () => { on = false; clearTimeout(timer) }
  }, [])

  if (!d) return null
  return (
    <MoneyFlowPanel
      d={d} title="US money flow" signal="risk_regime" market="US"
      readAt={readAtText(d.asOf, d.marketOpen)} timing={timingNote(d.timingStudy)} cellTitle={cellTitle}
      replayedFrom="daily closes" recordedAfter="the US close"
      footer={<>
        <span style={{ fontSize: '0.74rem', color: 'var(--text-secondary)' }}>🇮🇳 {d.indiaNote}</span>
        <Link to="/us/macro" style={{ marginLeft: 'auto', fontSize: '0.72rem', color: 'var(--accent)', fontWeight: 600, textDecoration: 'none' }}>US Macro →</Link>
      </>}
    />
  )
}
