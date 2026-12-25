// The label in the Signal column of the India and US sector tables. Each one
// describes where a sector stands; none says what to do. They used to read
// "HIGH-CONVICTION BUY" (pulsing), "DIAMOND IN THE ROUGH", "TRAP ZONE" and
// "Do not touch", on rules nothing had ever measured. The conditions are
// unchanged. Registered as sector_position_label (blocked).
const label = (text, bg, color, rank, title, logicDesc, extra = {}) =>
  ({ label: text, bg, color, rank, title, logicDesc, border: 'none', isNew: false, ...extra })

const NEUTRAL = label('⚖️ NEUTRAL', 'transparent', 'var(--text-secondary)', 1, '', 'None of the other conditions is met.')

/**
 * @param {Array<{rsRatio:number, rsMomentum:number}>} series weekly RRG points, oldest first
 * @param {number|null} score  the table's 0–100 momentum score
 * @param {(ratio:number, momentum:number) => string} quadrantOf
 */
export function sectorLabel({ series = [], quadrant, score, dayChange = 0, quadrantOf }) {
  const now = series.at(-1)
  if (!now || score == null) return { ...NEUTRAL }
  const prev = series.length >= 2 ? series.at(-2) : null
  const ratio = now.rsRatio, momentum = now.rsMomentum
  const ratioDelta = prev ? ratio - prev.rsRatio : 0
  const momentumDelta = prev ? momentum - prev.rsMomentum : 0
  const last4 = series.slice(-4).map(p => p.rsMomentum)
  const rising3 = last4.length === 4 && last4[3] > last4[2] && last4[2] > last4[1] && last4[1] > last4[0]
  const wasStrong = prev
    ? (prev.rsRatio > 102 && prev.rsMomentum > 101) || (quadrantOf(prev.rsRatio, prev.rsMomentum) === 'Improving' && prev.rsMomentum > 101)
    : false

  if (ratio > 102 && momentum > 101 && score > 90) return label('LEADING, STRONG', '#10b981', '#fff', 5,
    'Well ahead of the benchmark, and the gap has been widening.',
    'RS-Ratio above 102, RS-Momentum above 101 and a momentum score above 90.', { isNew: !wasStrong })
  if (quadrant === 'Leading' && momentumDelta < 0 && score > 60) return label('LEADING, SLOWING', '#16a34a', '#fff', 4,
    'Ahead of the benchmark, by a shrinking margin.',
    'In the Leading quadrant (RS-Ratio and RS-Momentum both at or above 100), with RS-Momentum down on last week.')
  if (quadrant === 'Improving' && momentum > 101 && rising3 && score > 65) return label('IMPROVING, RISING', '#0ea5e9', '#000', 3,
    'Behind the benchmark, and catching up.',
    'In the Improving quadrant, with RS-Momentum above 101 and up three weeks running.', { isNew: !wasStrong })
  if (quadrant === 'Lagging' && momentumDelta > 0 && ratioDelta > 0) return label('LAGGING, STEADIER', '#0369a1', '#fff', 2,
    'Behind the benchmark, by a little less than last week.',
    'In the Lagging quadrant, with RS-Ratio and RS-Momentum both up on last week.')
  if (dayChange > 1 && quadrant === 'Lagging' && momentum < 101) return label('UP TODAY, LAGGING', '#374151', '#e5e7eb', 0,
    'Up more than 1% today, but behind the benchmark over the past weeks.',
    'In the Lagging quadrant with a gain of more than 1% today.')
  if (quadrant === 'Weakening' && momentum < 99 && dayChange < 0) return label('WEAKENING', '#f97316', '#000', 1,
    'Still ahead of the benchmark, but losing ground.',
    'In the Weakening quadrant, with RS-Momentum below 99 and a loss today.')
  if (ratio < 95 && momentum < 95) return label('WEAK ON BOTH', '#374151', '#e5e7eb', 0,
    'Well behind the benchmark, and still losing ground.',
    'RS-Ratio and RS-Momentum both below 95.')
  return { ...NEUTRAL }
}
