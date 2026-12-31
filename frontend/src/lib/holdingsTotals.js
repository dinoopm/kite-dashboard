// ─── Invested, current value and P&L over Kite holdings ──────────────────────
//
// The Dashboard's Net Portfolio and the Portfolio page used to add these up
// separately, and disagreed. Portfolio counted `quantity + t1_quantity`; the
// Dashboard counted `quantity` alone, so shares bought in the last session and
// not yet settled (T1) were missing from its Invested and Current Value. Its
// Equities card took P&L from Kite's per-row `pnl`, a third way, so its
// percentage divided one set of shares' P&L by another set's cost. Both pages
// now call this.
//
// Why `quantity + t1_quantity`:
//   • As seen in the live account on 2026-12-09 (lib/dayPnl.js), `quantity`
//     does not include T1 shares. Shares bought yesterday sit in `t1_quantity`
//     until they settle.
//   • The Dashboard's earlier `t1_quantity + realised_quantity` missed holdings
//     like ZENTEC (quantity 117, both sub-fields 0). That is why it moved to
//     `quantity`, which in turn dropped T1. This sum covers both cases.
//   • A holding sold today drops out of `quantity` (reported as
//     `used_quantity`), as on Kite's Holdings page.
//
// Mutual fund rows carry no `t1_quantity`, so the same sum is their quantity.

/** Shares held, settled plus T1. */
export const heldQty = (h) => (Number(h?.quantity) || 0) + (Number(h?.t1_quantity) || 0)

/**
 * @returns {{ invested, value, pl, plPct }}  plPct is null with nothing invested,
 *   so an empty book shows no percentage rather than 0%.
 */
export function holdingsTotals(rows) {
  let invested = 0, value = 0
  for (const h of Array.isArray(rows) ? rows : []) {
    const q = heldQty(h)
    if (!q) continue
    invested += (Number(h?.average_price) || 0) * q
    value += (Number(h?.last_price) || 0) * q
  }
  const pl = value - invested
  return { invested, value, pl, plPct: invested ? (pl / invested) * 100 : null }
}
