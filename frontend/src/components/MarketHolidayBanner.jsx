import { useEffect, useState } from 'react'
import { holidayBannerText, shortDate } from '../lib/marketHolidays'

// ─── App-wide notice that NSE is shut today, or at the next session ─────────
//
// Sits under the system-status banner on every page. Informational, so blue
// rather than the status banner's red, and only on the holiday and the day
// before it (Friday or the weekend for a Monday holiday) — see
// holidayNotice in backend/marketHolidays.js for why not weekends or a week
// ahead. The list comes from NSE, fetched daily by the gateway; the next few
// holidays are in the tooltip.
//
// Re-checks hourly, so a tab left open rolls over at IST midnight. A failed
// fetch shows nothing: whether the list itself is current is the "NSE holiday
// calendar" row on the Status page.

const POLL_MS = 60 * 60 * 1000

export default function MarketHolidayBanner() {
  const [data, setData] = useState(null)

  useEffect(() => {
    let on = true
    const pull = () => fetch('/api/market-holidays')
      .then(r => (r.ok ? r.json() : null))
      .then(j => { if (on) setData(j) })
      .catch(() => {})
    pull()
    const timer = setInterval(() => { if (!document.hidden) pull() }, POLL_MS)
    return () => { on = false; clearInterval(timer) }
  }, [])

  const text = holidayBannerText(data?.notice)
  if (!text) return null
  const next = (data.upcoming || []).map(h => `${shortDate(h.date)} — ${h.name}`).join('\n')

  return (
    <div role="status" data-testid="market-holiday-banner" title={next ? `Upcoming NSE holidays:\n${next}` : undefined} style={{
      border: '1px solid rgba(56,189,248,0.45)', background: 'rgba(56,189,248,0.08)', borderRadius: '8px',
      padding: '0.55rem 0.9rem', margin: '0 0 1rem', fontSize: '0.8rem', color: 'var(--text-primary)',
      display: 'flex', gap: '0.4rem 0.8rem', flexWrap: 'wrap', alignItems: 'baseline',
    }}>
      <strong style={{ color: 'var(--accent)' }}>Market holiday</strong>
      <span style={{ flex: '1 1 320px' }}>{text}</span>
    </div>
  )
}
