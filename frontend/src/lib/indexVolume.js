// ─── Index volume for the Signal Engine ──────────────────────────────────────
//
// Kite's candles for an index carry 0 volume, so the Signal Engine had no
// volume pane on NIFTY IT and the rest. GET /api/index-volume serves NSE's own
// figure instead — shares traded across the index's constituents, from the
// daily index-close archive (backend/indexVolume.js). Data only, so a test
// can hold the two rules that matter:
//
//   · it is asked for only where the candles have no volume of their own, on
//     an Indian chart — a stock's own volume is never replaced;
//   · it is lined up to the candles by trading date and never shifted: a day
//     the archive lacks is a gap, not the neighbouring day's number.
import { hasTradedVolume } from './volume.js'
import { volumeStats, AVG_PERIOD, MIN_BARS } from './volumeThrust.js'

export const INDEX_VOLUME_POLL_MS = 15_000
export const INDEX_VOLUME_MAX_POLLS = 40 // ~10 minutes of background fill, then stop asking

export const indexVolumeUrl = (symbol) => `/api/index-volume?symbol=${encodeURIComponent(symbol)}`

export function wantsIndexVolume({ bars, market, symbol }) {
  return market === 'IN' && !!symbol && Array.isArray(bars) && bars.length > 0 && !hasTradedVolume(bars)
}

/**
 * One value per bar (null where the archive has no positive volume for that
 * date). `keyOf(bar)` must give the bar's trading date as YYYY-MM-DD — the
 * archive's calendar.
 */
export function alignIndexVolume(bars, series, keyOf) {
  const byDate = new Map((series || []).filter(p => p?.volume > 0).map(p => [p.date, p.volume]))
  return (bars || []).map(b => byDate.get(keyOf(b)) ?? null)
}

/**
 * The volume-thrust statistics (./volumeThrust, the `volume_thrust` rule) run on
 * aligned index volume — the lime bars on an index chart, registered on their
 * own as `index_volume_thrust` because the stock record does not carry over.
 *
 * volumeStats reads a missing volume as 0. On a stock that never happens; here
 * it happens at every edge of what the archive has delivered so far, because
 * the older years arrive in the background. A 20-day baseline averaged over
 * zeros makes the first real days after the gap look like 5× thrusts — a lime
 * bar at the loading frontier that no rule would fire on. So a bar is judged
 * only when its own volume and its whole baseline are known, and a thrust also
 * needs the bar before it judged: otherwise the first day of a run cannot be
 * told from the second.
 */
export function indexVolumeStats(bars, aligned) {
  const list = bars || []
  const s = volumeStats(list.map((b, i) => ({ close: b.close, volume: aligned?.[i] ?? 0 })))
  const n = list.length
  const judged = new Array(n).fill(false)
  for (let i = 0, run = 0; i < n; i++) {
    run = aligned?.[i] > 0 ? run + 1 : 0
    judged[i] = run > AVG_PERIOD // this bar plus the AVG_PERIOD before it
  }
  const ratio = s.ratio.map((r, i) => (judged[i] ? r : null))
  const elevated = s.elevated.map((e, i) => judged[i] && e)
  const thrust = elevated.map((e, i) => i >= MIN_BARS && e && judged[i - 1] && !elevated[i - 1])
  return { ...s, ratio, elevated, thrust }
}
