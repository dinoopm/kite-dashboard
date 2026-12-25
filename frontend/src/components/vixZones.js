// India-VIX zone thresholds + lookup, shared by the gauge, the VIX page, and
// the dashboard widget. Kept in a plain module (no components) so fast-refresh
// stays happy in the files that render the gauge.

// `read` says what the level means, never what to do about it. It used to give
// orders (buy puts, tighten stops, "be greedy when others are fearful") that
// nothing here had measured. The forward-return table on the VIX page is the
// app's only evidence about what followed.
export const VIX_ZONES = [
  { max: 12, label: 'VERY CALM', emoji: '🟢', color: '#10b981', bg: 'rgba(16,185,129,0.12)',
    read: 'Below 12, the lowest of the five bands. Options are pricing small NIFTY moves.' },
  { max: 18, label: 'CALM', emoji: '🟢', color: '#6ee7b7', bg: 'rgba(110,231,183,0.10)',
    read: '12 to 18. Options are pricing moderate NIFTY moves.' },
  { max: 25, label: 'ELEVATED', emoji: '🟡', color: '#eab308', bg: 'rgba(234,179,8,0.12)',
    read: '18 to 25. Options are pricing larger NIFTY moves than in the calmer bands.' },
  { max: 35, label: 'HIGH', emoji: '🔴', color: '#f97316', bg: 'rgba(249,115,22,0.12)',
    read: '25 to 35. Options are pricing large NIFTY swings.' },
  { max: 100, label: 'VERY HIGH', emoji: '🔴', color: '#ef4444', bg: 'rgba(239,68,68,0.15)',
    read: 'Above 35, the highest of the five bands. Options are pricing very large NIFTY swings.' },
];

export function getVixZone(vix) {
  for (const z of VIX_ZONES) {
    if (vix <= z.max) return z;
  }
  return VIX_ZONES[VIX_ZONES.length - 1];
}
