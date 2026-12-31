// ─── The holiday banner's wording ────────────────────────────────────────────
//
// Turns /api/market-holidays' `notice` (backend/marketHolidays.js decides
// whether there is one) into the sentence the banner shows. Dates are
// formatted by hand, not with toLocaleDateString, so the wording does not
// shift with the browser's locale or time zone: an ISO date here is an IST
// calendar date and must print as that date everywhere.

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** '2027-01-26' → 'Tue 26 Jan'. */
export function shortDate(iso) {
  const d = new Date(`${iso}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return String(iso)
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`
}

// NSE closes the regular session on Diwali (Laxmi Pujan) but usually holds a
// one-hour Muhurat session that evening, announced by circular. "Closed" alone
// would be wrong for anyone planning to trade it.
const MUHURAT = /laxmi\s*pujan|lakshmi\s*puja|diwali|muhurat/i

/**
 * The banner's text, or null when there is nothing to say.
 * @param notice  { kind: 'today'|'upcoming', date, name, nextSession, daysAway? }
 */
export function holidayBannerText(notice) {
  if (!notice || !notice.date || !notice.name) return null
  const when = notice.kind === 'today'
    ? 'today'
    : notice.daysAway === 1 ? `tomorrow, ${shortDate(notice.date)},` : `on ${shortDate(notice.date)}`
  const resumes = notice.nextSession ? ` Trading resumes ${shortDate(notice.nextSession)}.` : ''
  const muhurat = MUHURAT.test(notice.name) ? ' NSE usually holds a short Muhurat trading session that evening; its circular gives the time.' : ''
  return `NSE is closed ${when} for ${notice.name}.${resumes}${muhurat}`
}
