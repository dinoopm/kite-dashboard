import SignalScore from './SignalScore'
import { sinceText, changesIn, fmtDay } from '../lib/regimeHistory'

// ─── One Money Flow panel, for either market ────────────────────────────────
//
// The US panel (RiskRegimePanel, /api/risk-regime) and the India one
// (IndiaMoneyFlowPanel, /api/india-money-flow) answer the same question with
// the same shape — a verdict, three gauges, a 60-session strip, and what
// acting on the word did — so they draw it the same way. Each wrapper fetches
// its own read and says the market-specific words; nothing here knows which
// market it is showing.

const TONE = {
  good: { color: '#34d399', border: 'rgba(52,211,153,0.45)', bg: 'rgba(52,211,153,0.06)' },
  neutral: { color: 'var(--text-secondary)', border: 'var(--border)', bg: 'transparent' },
  alert: { color: '#f87171', border: 'rgba(239,68,68,0.5)', bg: 'rgba(239,68,68,0.06)' },
}
const dot = (score) => (score > 0 ? '#34d399' : score < 0 ? '#f87171' : 'var(--text-secondary)')

// Strip colours follow the verdict badge: green / red for the two calls, a
// recessive grey for NEUTRAL so the eye lands on the stretches that said
// something.
const CELL = { 'RISK-ON': '#34d399', 'RISK-OFF': '#f87171', NEUTRAL: 'rgba(148,163,184,0.32)' }

/**
 * The last 60 sessions, one cell each, replayed from daily closes. Shown so
 * the current word has context ("since when, after what?") and so its
 * twitchiness is visible: a label that flips four times in a week reads very
 * differently from one that has held for a month.
 */
function RegimeStrip({ history, since, name, cellTitle, replayedFrom, recordedAfter }) {
  if (!history?.length) return null
  const flips = changesIn(history)
  const line = sinceText(since, history.length)
  const runs = []
  for (const h of history) {
    const last = runs[runs.length - 1]
    if (last && last.label === h.label) last.n++
    else runs.push({ label: h.label, n: 1, from: h.date })
  }
  const aria = `${name} over the last ${history.length} sessions: ` + runs.map(r => `${r.label} for ${r.n} from ${fmtDay(r.from)}`).join(', ')
  return (
    <div style={{ marginTop: '0.8rem' }}>
      {line && <div style={{ fontSize: '0.78rem', color: 'var(--text-primary)', marginBottom: '0.4rem' }}>{line}</div>}
      <div role="img" aria-label={aria} style={{ display: 'flex', gap: '2px', height: '12px' }}>
        {history.map(h => (
          <span key={h.date} title={cellTitle(h)} style={{ flex: '1 1 0', minWidth: 0, borderRadius: '2px', background: CELL[h.label] || CELL.NEUTRAL, cursor: 'help' }} />
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.3rem', fontSize: '0.68rem', color: 'var(--text-secondary)' }}>
        <span>{fmtDay(history[0].date)}</span>
        <span>{fmtDay(history[history.length - 1].date)}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.4rem 0.9rem', flexWrap: 'wrap', marginTop: '0.25rem', fontSize: '0.68rem', color: 'var(--text-secondary)', lineHeight: 1.45 }}>
        <span style={{ display: 'inline-flex', gap: '0.7rem', flexWrap: 'wrap' }}>
          {['RISK-ON', 'NEUTRAL', 'RISK-OFF'].map(l => (
            <span key={l} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
              <i style={{ width: '9px', height: '9px', borderRadius: '2px', background: CELL[l], display: 'inline-block' }} />{l}
            </span>
          ))}
        </span>
        <span>
          {flips} change{flips === 1 ? '' : 's'} in {history.length} sessions. Replayed from {replayedFrom} with today's rules. From now on, each change is also recorded after {recordedAfter}.
        </span>
      </div>
    </div>
  )
}

/**
 * @param d          the read: { verdict, gauges, history, since, validation }
 * @param title      "US money flow" / "India money flow"
 * @param signal     registry name for the badge
 * @param market     'US' | 'IN', for the badge
 * @param readAt     when the read was taken, in words (or null)
 * @param timing     { lead, detail } — what acting on the word did — or null
 * @param cellTitle  one strip cell's tooltip
 * @param replayedFrom / recordedAfter  the strip's caveat, in this market's words
 * @param note       anything the strip needs said beneath it (calendar gaps)
 * @param footer     the bottom row, or nothing
 */
export default function MoneyFlowPanel({ d, title, signal, market, readAt, timing, cellTitle, replayedFrom, recordedAfter, note, footer }) {
  const t = TONE[d.verdict.tone] || TONE.neutral
  return (
    <div className="glass-panel" style={{ padding: '1.1rem 1.3rem', marginBottom: '1.5rem', borderLeft: `3px solid ${t.color}`, background: t.bg }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.7rem', flexWrap: 'wrap', marginBottom: '0.7rem' }}>
        <span style={{ fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-secondary)' }}>{title}</span>
        <span style={{
          fontSize: '0.72rem', fontWeight: 800, letterSpacing: '0.5px',
          color: t.color, border: `1px solid ${t.border}`, borderRadius: '5px', padding: '0.1rem 0.5rem',
        }}>{d.verdict.label}</span>
        <span style={{ fontSize: '0.85rem', color: 'var(--text-primary)' }}>{d.verdict.text}</span>
        {readAt && <span style={{ fontSize: '0.7rem', color: 'var(--text-secondary)' }}>{readAt}</span>}
        {d.validation && <SignalScore signal={signal} market={market} entry={d.validation} style={{ marginLeft: 'auto' }} />}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '0.6rem 1.4rem' }}>
        {d.gauges.map(g => (
          <div key={g.id} style={{ display: 'flex', gap: '0.55rem', alignItems: 'baseline' }}>
            <span style={{ flexShrink: 0, width: '8px', height: '8px', borderRadius: '50%', background: dot(g.score), position: 'relative', top: '-1px' }} />
            <div>
              <div style={{ fontSize: '0.78rem', fontWeight: 600 }}>
                {g.label} <span style={{ color: 'var(--text-secondary)', fontWeight: 700 }}>{g.value}</span>
              </div>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', lineHeight: 1.45 }}>{g.detail}</div>
              {/* What the gauge stands in for, when it is a proxy rather than the thing itself. */}
              {g.standsFor && <div style={{ fontSize: '0.66rem', color: 'var(--text-secondary)', opacity: 0.75, lineHeight: 1.4, marginTop: '0.15rem' }}>{g.standsFor}</div>}
            </div>
          </div>
        ))}
      </div>

      <RegimeStrip history={d.history} since={d.since} name={title} cellTitle={cellTitle} replayedFrom={replayedFrom} recordedAfter={recordedAfter} />

      {note && <div style={{ marginTop: '0.35rem', fontSize: '0.68rem', color: '#fbbf24', lineHeight: 1.45 }}>{note}</div>}

      {timing && (
        <div style={{ marginTop: '0.55rem', fontSize: '0.72rem', color: 'var(--text-secondary)', lineHeight: 1.45 }}>
          <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{timing.lead}</span> {timing.detail}
        </div>
      )}

      {footer && (
        <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.6rem', flexWrap: 'wrap', marginTop: '0.7rem', paddingTop: '0.6rem', borderTop: '1px solid var(--border)' }}>
          {footer}
        </div>
      )}
    </div>
  )
}
