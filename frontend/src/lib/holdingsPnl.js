// ─── Gains and losses across the equity holdings ─────────────────────────────
//
// "Total Returns" is one net figure: +₹23,815 can be ₹2.6 lakh of winners
// minus ₹2.4 lakh of losers, or nothing much happening at all. The split says
// which, using the same per-holding P&L the table's P&L column shows, so the
// two cards add up to what a reader would get by totalling that column.

/** Quantity held, settled plus T1 — the figure every column of the table uses. */
export const heldQuantity = (h) => (Number(h?.quantity) || 0) + (Number(h?.t1_quantity) || 0)

/**
 * One holding's P&L, as the table's P&L column shows it: Kite's own `pnl`
 * when it sends one, otherwise current value minus cost on the held quantity.
 */
export function holdingPnl(h) {
  if (h?.pnl !== undefined && h?.pnl !== null && Number.isFinite(Number(h.pnl))) return Number(h.pnl)
  const q = heldQuantity(h)
  return q * (Number(h?.last_price) || 0) - q * (Number(h?.average_price) || 0)
}

/**
 * Every holding, not the filtered view: a search box should not change what
 * the portfolio has made or lost. A holding exactly at cost is neither.
 *
 * @returns {{ gain, loss, gainers, losers, flat, gainCost, lossCost }}
 *   gain      sum of the positive P&Ls (≥ 0)
 *   loss      sum of the negative P&Ls (≤ 0)
 *   gainCost  what the winners cost, so the gain can be read as a percentage
 *   lossCost  what the losers cost
 */
export function splitGainsLosses(holdings) {
  const out = { gain: 0, loss: 0, gainers: 0, losers: 0, flat: 0, gainCost: 0, lossCost: 0 }
  for (const h of Array.isArray(holdings) ? holdings : []) {
    const p = holdingPnl(h)
    const cost = heldQuantity(h) * (Number(h?.average_price) || 0)
    if (p > 0) { out.gain += p; out.gainers++; out.gainCost += cost }
    else if (p < 0) { out.loss += p; out.losers++; out.lossCost += cost }
    else out.flat++
  }
  return out
}
