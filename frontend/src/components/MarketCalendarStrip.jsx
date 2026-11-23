import { useState, useEffect } from 'react';
import { fetchWithAbort } from '../hooks/useFetchWithAbort';
import { fmtDate } from '../lib/formatDate';

// Whether NSE trades today, and when it next shuts. Reads /api/market-calendar,
// which is backed by the exchange's own published holiday list.
//
// The three states are deliberately distinct, and the third is the reason this
// component is worth having:
//
//   open      — green, a normal session
//   closed    — amber, with the holiday's name or "weekend"
//   unknown   — grey, because the stored calendar does not cover this year
//
// That last state is not an error to paper over. NSE publishes one year at a
// time, so a list nobody refreshed goes blind every January, and the honest
// rendering of "I don't have the calendar for 2027" is a grey strip saying so
// — not a green one implying the market is open. A trading dashboard that
// guesses "open" on Republic Day is worse than one that admits it doesn't know.

const DOT = { open: 'var(--success)', closed: '#fbbf24', unknown: 'var(--text-secondary)' };

function MarketCalendarStrip() {
  const [cal, setCal] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetchWithAbort('/api/market-calendar', { signal: controller.signal });
        if (!res.ok) return;
        const j = await res.json();
        if (!j?.error) setCal(j);
      } catch (err) {
        if (err.name === 'AbortError') return;
        // Render nothing rather than a second red strip: a backend that is
        // down already shows in the app-wide status banner, and two alarms for
        // one fault train people to ignore both. This is only quiet on the
        // page — the route reports every failure through noteOutcome
        // ('market-calendar'), so a calendar that cannot be read surfaces on
        // /status instead of vanishing with the strip.
      }
    })();
    return () => controller.abort();
  }, []);

  if (!cal) return null;

  const state = cal.open === true ? 'open' : cal.open === false ? 'closed' : 'unknown';

  let headline;
  if (state === 'open') headline = 'NSE open today';
  else if (cal.reason === 'holiday') headline = `NSE closed — ${cal.holiday?.description || 'trading holiday'}`;
  else if (cal.reason === 'weekend') headline = 'NSE closed — weekend';
  else headline = `NSE calendar has no ${cal.date?.slice(0, 4)} dates`;

  // What to say second. For a known day: the next closure, or the next session
  // when the market is shut right now. For an uncovered year: which years the
  // list does hold, so the gap is a fact rather than a shrug.
  const detail = [];
  if (state === 'unknown') {
    detail.push(cal.coveredYears?.length
      ? `Stored list covers ${cal.coveredYears.join(', ')} — status unknown until it is refreshed`
      : 'No published holidays stored — status unknown until the calendar is synced');
  } else {
    if (state === 'closed' && cal.nextSession) detail.push(`Next session ${fmtDate(cal.nextSession)}`);
    if (cal.nextHoliday) {
      detail.push(`Next holiday ${fmtDate(cal.nextHoliday.date)} — ${cal.nextHoliday.description}`);
    } else if (cal.coveredYears?.length) {
      detail.push(`No further holidays in ${cal.coveredYears[cal.coveredYears.length - 1]}`);
    }
  }

  return (
    <div
      className="glass-panel"
      style={{
        display: 'flex', alignItems: 'baseline', gap: '0.7rem', flexWrap: 'wrap',
        padding: '0.7rem 1.1rem', marginBottom: '1.5rem', fontSize: '0.86rem',
      }}
    >
      <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
        <span
          aria-hidden="true"
          style={{
            width: '8px', height: '8px', borderRadius: '50%', background: DOT[state],
            boxShadow: state === 'unknown' ? 'none' : `0 0 10px ${DOT[state]}`,
          }}
        />
        <strong style={{ color: state === 'unknown' ? 'var(--text-secondary)' : 'var(--text-primary)' }}>
          {headline}
        </strong>
      </span>
      {detail.length > 0 && (
        <span style={{ color: 'var(--text-secondary)' }}>{detail.join(' · ')}</span>
      )}
      {/* How old the calendar is, because "closed — Republic Day" off a list
          pulled eleven months ago deserves to be read differently from the
          same sentence off this morning's. */}
      {cal.fetchedAt && (
        <span style={{ marginLeft: 'auto', color: 'var(--text-secondary)', fontSize: '0.75rem' }}>
          NSE list fetched {fmtDate(String(cal.fetchedAt).slice(0, 10))}
        </span>
      )}
    </div>
  );
}

export default MarketCalendarStrip;
