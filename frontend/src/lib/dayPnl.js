// ─── Today's P&L across holdings and open positions ──────────────────────────
//
// The Portfolio page's "Today's Returns" card used to add up holdings only, so
// a day with intraday or F&O trades, or a delivery buy made today, showed a
// figure that left them out. This adds Kite's positions to it without counting
// any share twice, and says what the percentage is a percentage of.
//
// What Kite reports, as seen in the live account on 2026-12-09:
//
//   • A delivery (CNC) buy made today is a position, NOT a holding. A stock
//     already held, bought again today, keeps its old holdings row
//     (`opening_quantity` and `quantity` unchanged); the new shares appear only
//     in positions until they settle into holdings as T1 the next day. So the
//     holdings sum (quantity + t1_quantity) and the positions sum do not
//     overlap on a buy.
//
//   • A holding sold today leaves holdings' `quantity` (0 after a full sale)
//     and shows as `used_quantity`, and appears in positions as a CNC row with
//     negative quantity and `overnight_quantity` 0. Kite's `m2m` on that row is
//     sell value minus quantity × LAST price: it prices the sale as if it were
//     a fresh short. But the shares were held at yesterday's close, so what the
//     day made on them is sell value minus quantity × CLOSE. Left alone, a
//     holding sold at +0.1% on a stock that then rose 0.6% shows as a loss.
//     Those shares are re-marked from the position row's own close (same
//     exchange as the sale; the holdings row can be on the other exchange).
//
//   • Positions carry `pnl` and `m2m`, no `day_m2m`. `m2m` is the day's mark-to-
//     market: for a position carried from yesterday (F&O), today's move only;
//     for one opened today it equals `pnl`. `pnl` on a carried position is the
//     P&L since entry, which is not today's return. The `net` view is used: the
//     same contract also appears in `day`, and the two must never be summed.

/** Quantity held, settled plus T1 — what the holdings table and card count. */
const heldQty = (h) => (Number(h?.quantity) || 0) + (Number(h?.t1_quantity) || 0)

const num = (v) => (v === undefined || v === null || v === '' ? NaN : Number(v))

/** Per-share move today: Kite's `day_change`, else last minus close. */
export function dayChangePerShare(h) {
  const dc = num(h?.day_change)
  if (Number.isFinite(dc)) return dc
  const last = Number(h?.last_price) || 0
  return last - (Number(h?.close_price) || last)
}

/**
 * Holdings still held, moved by today's change.
 * `openValue` is what those shares were worth at yesterday's close — the base
 * the card always used (current value minus today's change).
 */
export function holdingsDayPnl(holdings) {
  let amount = 0, openValue = 0, count = 0
  for (const h of Array.isArray(holdings) ? holdings : []) {
    const q = heldQty(h)
    if (!q) continue
    const dc = dayChangePerShare(h)
    amount += dc * q
    openValue += ((Number(h?.last_price) || 0) - dc) * q
    count++
  }
  return { amount, openValue, count }
}

/**
 * The `net` position rows out of whatever /api/positions sent: the
 * `{ net, day }` object kiteTools builds, a bare row list tagged with `view`,
 * or either wrapped in `{ data }`. Null when it is none of these, so the card
 * can say positions are unavailable instead of showing them as zero.
 */
export function netPositions(parsed) {
  if (!parsed || typeof parsed !== 'object') return null
  if (Array.isArray(parsed)) {
    return parsed.some(r => r?.view) ? parsed.filter(r => r?.view === 'net') : parsed
  }
  if (Array.isArray(parsed.net)) return parsed.net
  if ('data' in parsed) return netPositions(parsed.data)
  return null
}

const EQUITY = new Set(['NSE', 'BSE'])

/**
 * Today's P&L on the net positions, with holdings sold today re-marked from
 * yesterday's close (see the header).
 *
 * The re-mark covers at most the shares holdings report as `used_quantity`
 * for that symbol, matched across NSE and BSE. If Kite ever kept sold shares
 * in `quantity` (and reported no used quantity), holdings would already move
 * them to the last price and Kite's m2m would carry them from there, so no
 * re-mark is needed and none is made: the two cases cannot both apply.
 *
 * @returns {{ amount, kiteM2m, kitePnl, count, remarks: Array<{ symbol, quantity, amount, closeValue }>, soldOpenValue }}
 *   amount         what the card adds: kiteM2m plus every re-mark
 *   kiteM2m        Kite's own figure, Σ m2m over net rows
 *   kitePnl        what Kite's Positions page totals ("Total P&L"), Σ pnl:
 *                  the number the card is checked against. It differs from
 *                  `amount` by the re-marks and, on a position carried from
 *                  yesterday, by everything before today. On 2026-12-28 a
 *                  holding sold today made the two disagree with no
 *                  explanation on the card, only in its tooltip.
 *   soldOpenValue  re-marked shares at yesterday's close, for the % base
 */
export function positionsDayPnl(positions, holdings) {
  const used = new Map()
  for (const h of Array.isArray(holdings) ? holdings : []) {
    const u = Number(h?.used_quantity) || 0
    if (u > 0 && h?.tradingsymbol) used.set(h.tradingsymbol, (used.get(h.tradingsymbol) || 0) + u)
  }
  let kiteM2m = 0, kitePnl = 0, count = 0, soldOpenValue = 0
  const remarks = []
  for (const p of Array.isArray(positions) ? positions : []) {
    const m2m = Number.isFinite(num(p?.m2m)) ? num(p.m2m) : (Number(p?.pnl) || 0)
    kiteM2m += m2m
    kitePnl += Number.isFinite(num(p?.pnl)) ? num(p.pnl) : m2m
    count++
    const qty = Number(p?.quantity) || 0
    const close = Number(p?.close_price) || 0
    if (p?.product !== 'CNC' || !EQUITY.has(p?.exchange) || qty >= 0 || Number(p?.overnight_quantity) || !close) continue
    const left = used.get(p.tradingsymbol) || 0
    const k = Math.min(-qty, left)
    if (k <= 0) continue
    used.set(p.tradingsymbol, left - k)
    const mult = Number(p?.multiplier) || 1
    const amount = k * ((Number(p?.last_price) || 0) - close) * mult
    remarks.push({ symbol: p.tradingsymbol, quantity: k, amount, closeValue: k * close * mult })
    soldOpenValue += k * close * mult
  }
  const amount = kiteM2m + remarks.reduce((s, r) => s + r.amount, 0)
  return { amount, kiteM2m, kitePnl, count, remarks, soldOpenValue }
}

/**
 * The card's figures. `positions` is the net row list, or null when it could
 * not be loaded — then the total is holdings only and says so.
 *
 * The percentage is of what the holdings were worth at yesterday's close,
 * including any sold today. Positions add to the amount but not the base: an
 * F&O position's notional is not money put in, and an intraday trade is flat
 * by the close, so neither has a value comparable to a holding's.
 */
export function todaysReturns(holdings, positions) {
  const h = holdingsDayPnl(holdings)
  const p = Array.isArray(positions) ? positionsDayPnl(positions, holdings) : null
  const total = h.amount + (p ? p.amount : 0)
  const base = h.openValue + (p ? p.soldOpenValue : 0)
  return { total, base, pct: base ? (total / base) * 100 : null, holdings: h, positions: p }
}
