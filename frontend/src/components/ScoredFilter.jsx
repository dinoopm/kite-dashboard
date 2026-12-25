import SignalScore from './SignalScore'
import { useSignalScore } from '../lib/useSignalScore'
import { MIN_WINDOWS, standingOf } from '../lib/signalStanding'

// A filter button that its own track record can take away. While the signal is
// unproven or earned the button shows; once it is retired (lib/signalStanding)
// a short note stands in its place. Nobody has to remember to remove a filter
// that failed, and it returns by itself if a later rule version does better.
export function ScoredFilter({ signal, label, market = 'IN', children }) {
  const { entry } = useSignalScore(signal, { market })
  if (standingOf(entry) !== 'retired') return children
  return (
    <span title={`${entry.headline.text}\n\nA filter is withdrawn when its signal measurably lagged, or still cannot be told apart from chance after ${MIN_WINDOWS} independent windows. The full record is on the Track Record page.`}
      style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', fontStyle: 'italic', cursor: 'help', alignSelf: 'center' }}>
      {label} withdrawn: no edge found
    </span>
  )
}

// What the alert filters have been worth, beside the filters themselves. One
// component so the three alert lists cannot drift apart.
export function AlertFilterRecord({ market = 'IN', breakouts = true, style }) {
  return (
    <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', marginBottom: '1rem', ...style }}>
      {breakouts && <SignalScore signal="breakout_20d" label="🚀 20d breakouts" market={market} />}
      <SignalScore signal="supertrend_flip_up" label="⚡ Super-flips" market={market} />
      <SignalScore signal="alert_any_trigger" label="Any trigger" market={market} />
    </div>
  )
}
