import { todaysReturns } from '../lib/dayPnl'

// Portfolio's "Today's Returns": holdings plus open positions, with the two
// parts on their own line so the total can be checked against Kite's Holdings
// and Positions pages, and the percentage labelled with what it is of. The
// arithmetic, and why a holding sold today is re-marked, is in lib/dayPnl.js.

const inr = (n) => `₹${Math.abs(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
const signed = (n) => `${n >= 0 ? '+' : '−'}${inr(n)}`
const tone = (n) => (n >= 0 ? 'positive' : 'negative')

/**
 * @param holdings   Kite holdings rows
 * @param positions  net position rows, or null when they could not be loaded
 * @param priv       the page's privacy mask for amounts
 */
export default function TodaysReturnsCard({ holdings, positions, priv = (s) => s }) {
  const r = todaysReturns(holdings, positions)
  const h = r.holdings
  const p = r.positions
  // Kite's Positions page total, shown beside ours only when they differ, so
  // the difference is visible where the numbers are rather than only in the
  // tooltip. Half a rupee absorbs float noise in the sums.
  const kiteDiffers = p && p.count > 0 && Math.abs(p.kitePnl - p.amount) >= 0.5

  const note = [
    `Holdings ${priv(signed(h.amount))}: today's change on the ${h.count} holding${h.count === 1 ? '' : 's'} still held (settled + T1).`,
  ]
  if (!p) {
    note.push('Positions did not load, so the total is holdings only.')
  } else if (p.count) {
    note.push(`Positions ${priv(signed(p.amount))} over ${p.count} net position${p.count === 1 ? '' : 's'}, from Kite's m2m (today's mark-to-market). For one carried from yesterday that is today's move, not the P&L since entry that Kite's Positions page totals.`)
    if (p.remarks.length) {
      note.push(`Kite's m2m sums to ${priv(signed(p.kiteM2m))}; the other ${priv(signed(p.amount - p.kiteM2m))} re-marks holdings sold today. Kite prices such a sale against the last price, but the shares were held at yesterday's close, so they are marked from that close:`)
      for (const m of p.remarks) note.push(`  ${m.symbol} × ${m.quantity} sold: ${priv(signed(m.amount))}`)
    }
    if (kiteDiffers) {
      note.push(`Kite's Positions page totals ${priv(signed(p.kitePnl))}: P&L since entry, with a holding sold today priced against the last price. Neither is what today made, so the two figures differ by ${priv(signed(p.amount - p.kitePnl))}.`)
    }
  } else {
    note.push('No positions today.')
  }
  note.push(`The percentage is of the holdings' value at yesterday's close, ${priv(inr(r.base))}${p?.soldOpenValue ? ', counting shares sold today' : ''}. Positions add to the amount but not to that base: an F&O position's notional is not money put in, and an intraday trade is flat by the close.`)

  const part = { fontSize: '0.75rem', whiteSpace: 'nowrap', color: 'var(--text-secondary)' }

  return (
    <div
      className="glass-panel stat-card"
      data-testid="todays-returns-card"
      title={note.join('\n')}
      style={{ padding: '1.25rem', borderLeft: `3px solid ${r.total >= 0 ? 'var(--success)' : 'var(--danger)'}` }}
    >
      <span className="label" style={{ fontSize: '0.8rem', textTransform: 'uppercase', letterSpacing: '0.5px', opacity: 0.7 }}>Today's Returns</span>
      <span className={`value ${tone(r.total)}`} style={{ fontSize: '1.5rem', fontWeight: '700' }}>
        {priv(signed(r.total))}
      </span>
      <span className="label" style={{ fontSize: '0.75rem', margin: '0.25rem 0 0', textTransform: 'none', letterSpacing: 0 }}>
        {r.pct != null && (
          <span className={tone(r.total)}>{priv(`${r.pct >= 0 ? '+' : '−'}${Math.abs(r.pct).toFixed(2)}%`)} </span>
        )}
        of holdings at yesterday's close
      </span>
      <div style={{ display: 'flex', flexWrap: 'wrap', columnGap: '0.6rem', marginTop: '0.35rem' }}>
        <span style={part}>Holdings <span className={tone(h.amount)}>{priv(signed(h.amount))}</span></span>
        {!p && <span style={{ ...part, color: '#fbbf24' }}>positions not loaded</span>}
        {p && p.count > 0 && (
          <span style={part}>Positions <span className={tone(p.amount)}>{priv(signed(p.amount))}</span></span>
        )}
        {kiteDiffers && (
          <span style={part}>Kite shows <span className={tone(p.kitePnl)}>{priv(signed(p.kitePnl))}</span></span>
        )}
        {p && p.count === 0 && <span style={part}>no positions</span>}
      </div>
    </div>
  )
}
