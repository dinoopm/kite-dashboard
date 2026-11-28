import { useSignalScore } from '../lib/useSignalScore'

// ─── Track-record badge ──────────────────────────────────────────────────────
//
// Renders beside a signal, not on a separate validation page. The separation was
// the problem: a breakout filter looks authoritative on its own, and the only
// place saying whether breakouts have actually worked was a panel nobody opens.
// Putting the number where the claim is made is the whole point.
//
// The badge never flatters. It shows excess over NIFTY rather than raw return,
// stays grey and says "too few to judge" below the sample floor, stays grey
// with its number shown when the edge is within noise, and renders negative
// edges in the same size type as positive ones.

const TONE = {
  positive:      { color: '#34d399', border: 'rgba(52,211,153,0.35)', bg: 'rgba(52,211,153,0.10)' },
  negative:      { color: '#fca5a5', border: 'rgba(252,165,165,0.35)', bg: 'rgba(252,165,165,0.10)' },
  thin:          { color: 'var(--text-secondary)', border: 'var(--border)', bg: 'transparent' },
  // Enough firings, but the independent windows split the way coin flips
  // would (backend signalScoring.distinguishable). Grey, for buys and warnings
  // alike: a +0.08% median in green is how a dashboard talks someone into a
  // habit. The text still carries the number, so nothing is hidden — it is
  // just not called a result.
  noise:         { color: 'var(--text-secondary)', border: 'var(--border)', bg: 'transparent' },
  'no-data':     { color: 'var(--text-secondary)', border: 'var(--border)', bg: 'transparent' },
  'no-benchmark':{ color: 'var(--text-secondary)', border: 'var(--border)', bg: 'transparent' },
  unscoreable:   { color: '#fcd34d', border: 'rgba(252,211,77,0.35)', bg: 'rgba(252,211,77,0.08)' },
  // A bearish signal is a warning, and a warning that worked must never be
  // green: green means "beat the index" everywhere else in this app, and next
  // to a marker saying do-not-buy it would read as the opposite of what it
  // measures. Amber — the dead cat's own colour on the chart — for a warning
  // that held; grey for one the data refused to support, which is a signal
  // being wrong, not a loss being made.
  held:          { color: '#fbbf24', border: 'rgba(251,191,36,0.35)', bg: 'rgba(251,191,36,0.10)' },
  refuted:       { color: 'var(--text-secondary)', border: 'var(--border)', bg: 'transparent' },
}

// Everything in signal_emissions comes from nse_bhavcopy and is scored against
// NIFTY 50. That is a fact about the DATA, not a detail of presentation: a
// number measured on Indian prices, rendered beside a US chart, is a false
// provenance however carefully it is captioned. So a non-Indian market gets an
// explicitly empty record instead of a borrowed one — which still satisfies the
// rule that an unvalidated signal must LOOK unvalidated.
const NO_RECORD = {
  state: 'unscoreable',
  text: 'not measured here',
  detail: 'The India scorecard is built from nse_bhavcopy and scored against NIFTY 50; the US scorecard covers only the US quant picks. This signal is in neither, so there is nothing to show.\n\nbackend/volumeThrustStudy.js (the volume-confirmed cross) and backend/deadCatStudy.js (the dead-cat bounce) ask the same questions of a decade of US history — run those for the US answer. Their results are not wired into this badge.',
}

/**
 * @param {string} signal  registry name, e.g. 'breakout_20d'
 * @param {string} [label] leading text; defaults to "Track record"
 * @param {string} [market] which market the SIGNAL IS BEING SHOWN ON, not which
 *   one it was scored on. 'IN' reads the India scorecard; 'US' reads the US
 *   picks scorecard, which carries us_picks_top25/top10 and nothing else. A US
 *   signal absent from it still renders the explicitly-empty badge.
 */
export default function SignalScore(props) {
  // A source-specific blocked registry entry may be supplied directly by the
  // feature endpoint. It must not borrow another market's track record.
  if (props.entry) return <Badge tone={TONE[props.entry.headline.state] || TONE['no-data']} label={props.label} headline={props.entry.headline} detail={props.entry.headline.detail} style={props.style} />
  return <FetchedSignalScore {...props} />
}

function FetchedSignalScore({ signal, label, source, style, market = 'IN' }) {
  const { entry, error, loading } = useSignalScore(signal, { source, market })

  // Off the Indian market, only a signal the US scorecard actually carries has
  // a record. Everything else keeps the explicitly empty badge — a US chart
  // must never borrow a number measured on Indian prices.
  if (market !== 'IN') {
    if (loading) return null
    if (!entry) return <Badge tone={TONE.unscoreable} label={label} headline={NO_RECORD} style={style} />
  } else {
    if (loading) return null
    // A failed scorecard fetch must not shout on top of the signal it
    // annotates — the signal is still usable, we just cannot say whether it
    // works.
    if (error || !entry) return null
  }

  const h = entry.headline
  const detail = [
    h.detail,
    entry.description,
    entry.ruleVersion ? `Rule version: ${entry.ruleVersion}. Inputs saved for ${entry.inputSnapshots || 0} observations.` : null,
    ...((entry.horizons || []).filter(row => row.horizon === '10d').map(row =>
      `10 sessions: median long-holding return after illustrative costs ${row.medianNetPct == null ? 'unavailable' : `${row.medianNetPct}%`}; median maximum adverse move ${row.medianMaxAdversePct == null ? 'unavailable' : `${row.medianMaxAdversePct}%`} (${row.nAdverse || 0} paths measured).`)),
    entry.firings ? `${entry.firings} firings across ${entry.symbols} symbols since ${entry.firstFired}.` : null,
    entry.source === 'reconstructed'
      ? 'Reconstructed from stored daily prices — faithful, but assembled after the fact.'
      : entry.source === 'recorded' ? 'Recorded the day it fired, before the outcome existed.'
        : 'No recorded provenance is available.',
  ].filter(Boolean).join('\n\n')

  return <Badge tone={TONE[h.state] || TONE['no-data']} label={label} headline={h} detail={detail} style={style} />
}

function Badge({ tone, label, headline, detail, style }) {
  return (
    <span
      title={detail || headline.detail}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: '0.35rem',
        padding: '0.12rem 0.45rem', borderRadius: '5px',
        border: `1px solid ${tone.border}`, background: tone.bg, color: tone.color,
        fontSize: '0.65rem', fontWeight: 600, whiteSpace: 'nowrap', cursor: 'help',
        ...style,
      }}
    >
      <span style={{ opacity: 0.75, fontWeight: 500 }}>{label || 'Track record'}</span>
      {headline.text}
    </span>
  )
}
