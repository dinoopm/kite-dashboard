import { COMPARISON_INDICES } from '../lib/indexComparison'
import ComparisonStockSearch from './ComparisonStockSearch'

export default function IndexComparisonControls({ model, loading, indices = COMPARISON_INDICES, returnNote = 'Price returns, excluding dividends.', sourceNote, formatStartDate = value => value }) {
  const { selected, states, comparison, toggle, retry } = model
  const allIndices = model.indices || indices
  const failed = selected.some(id => states[id]?.error)
  const labelOf = id => allIndices.find(index => index.id === id)?.label || id
  // Which index moved the start, not only that something did: on MAX for a
  // 2000-era stock it is Midcap 100 / Smallcap 250, whose Kite history is shorter.
  const late = comparison.lateStarts?.length ? comparison.lateStarts : null
  const shortenedNote = !comparison.shortened ? ''
    : late ? ` This range starts ${formatStartDate(comparison.rangeStart)}, but ${late.map(l => labelOf(l.id)).join(' and ')} ${late.length > 1 ? 'have' : 'has'} no data that early, so every line starts later. Untick ${late.length > 1 ? 'them' : 'it'} to compare from ${formatStartDate(comparison.rangeStart)}.`
      : ' Comparison starts later because earlier shared data is unavailable.'
  return <fieldset className="glass-panel" style={{ margin: '0 0 0.75rem', padding: '0.75rem 1rem', minWidth: 0 }}>
    <legend style={{ fontSize: '0.8rem', padding: '0 0.35rem' }}>Compare returns</legend>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem 1.5rem' }}>
      {indices.map(index => <label key={index.id} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', fontSize: '0.85rem' }}>
        <input type="checkbox" checked={selected.includes(index.id)} onChange={() => toggle(index.id)} />
        <span style={{ color: index.color }}>━</span> {index.label}
      </label>)}
      {model.stock && <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', fontSize: '0.85rem' }}>
        <input type="checkbox" checked={model.stock.enabled} onChange={model.stock.toggle} />
        <span style={{ color: '#60a5fa' }}>━</span> Compare another stock
      </label>}
    </div>
    {model.stock?.enabled && <ComparisonStockSearch model={model.stock} />}
    <div aria-live="polite" style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '0.6rem' }}>
      {!selected.length ? 'Select indices to compare percentage changes over the selected timeframe.'
        : loading ? 'Loading the instrument for the selected timeframe…'
          : comparison.base ? `Change from ${formatStartDate(comparison.startDate)}: all lines start at 0% on the same date. ${returnNote}${shortenedNote}`
            : 'The price chart remains visible until matching index history is available.'}
      {selected.map(id => {
        const label = labelOf(id)
        const state = states[id]
        const lateStart = late?.find(l => l.id === id)
        const message = state?.error || (state?.loading || !state ? 'Loading…'
          : loading ? null
          : comparison.unavailable.includes(id) ? 'No common dates in this timeframe.'
            : [lateStart && `No Kite data before ${formatStartDate(lateStart.date)} in this range.`,
              comparison.endMissing?.includes(id) && 'Latest stock session is missing from index history.'].filter(Boolean).join(' ') || null)
        return message && <div key={id} style={{ marginTop: '0.35rem' }}>{label}: {message}</div>
      })}
      {failed && <button type="button" onClick={retry} style={{ marginTop: '0.5rem', cursor: 'pointer' }}>Retry index data</button>}
      {sourceNote && <div style={{ marginTop: '0.35rem' }}>{sourceNote}</div>}
    </div>
  </fieldset>
}
