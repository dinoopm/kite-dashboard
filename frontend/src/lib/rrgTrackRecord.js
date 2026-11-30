// ─── Which scored row an RRG track-record badge shows ────────────────────────
//
// GET /api/rrg/scorecard lists two pools side by side: the sector ETFs
// (us_rrg_enter_*) and the themes scored apart from them (us_rrg_theme_enter_*,
// physical AI as ROBO). A badge must read its own pool's row and never the
// other's — a theme borrowing the sectors' ~200 entries would look measured
// when it has six. Data only, so a test can hold that.

/** Same names as backend/rrg/rotation.js signalName for market 'US'. */
export const rrgSignalName = (quadrant, group = null) =>
  `us_rrg_${group ? `${group}_` : ''}enter_${quadrant.toLowerCase()}`

// Recorded evidence wins once it can speak; until then the reconstruction is
// shown, and the tooltip says how far the recorded half has got.
const SPEAKS = new Set(['positive', 'negative', 'held', 'refuted'])

export function entryFor(card, quadrant, group = null) {
  const name = rrgSignalName(quadrant, group)
  const recon = card.signals.find(s => s.signal === name && s.source === 'reconstructed')
  const rec = card.signals.find(s => s.signal === name && s.source === 'recorded')
  const recordedSpeaks = rec && (SPEAKS.has(rec.headline.state) || /no clear edge/.test(rec.headline.text))
  const shown = recordedSpeaks ? rec : recon
  if (!shown) return null
  const other = recordedSpeaks
    ? `Reconstructed history: ${recon?.headline.text || 'unavailable'}.`
    : `Recorded live so far: ${rec?.firings || 0} entr${rec?.firings === 1 ? 'y' : 'ies'} — not yet enough to judge by itself.`
  return { ...shown, headline: { ...shown.headline, detail: `${shown.description ? `${shown.description}\n\n` : ''}${shown.headline.detail}\n\n${other}` } }
}
