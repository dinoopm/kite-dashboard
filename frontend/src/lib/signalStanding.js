// ─── What a signal's track record lets the app do with it ───────────────────
//
// A badge beside a filter is honest, but it changes nothing: the filter stays
// on screen looking just as useful whatever its number says. This is the rule
// that lets the evidence act. It reads the headline the scorer already
// produced and adds one thing, how many INDEPENDENT windows stand behind it.
//
//   earned    beat its benchmark (or a warning held), beyond noise
//   retired   had a fair chance and did not: a measured loss, or still
//             indistinguishable from chance after MIN_WINDOWS windows
//   unproven  everything else: too early, blocked, or not measured
//
// Firings are not the test. In December 2026 breakout_20d had 1,941 resolved
// firings under its current rules and four independent 10-session windows, and
// four coin tosses cannot retire a signal any more than they can prove one.
// Twenty windows is the scorecards' own "too few to judge" line, applied to
// the observations that are actually independent: about ten months.
export const MIN_WINDOWS = 20

export function windowsOf(entry) {
  const mid = (entry?.horizons || []).find(h => h.horizon === '10d')
  return (mid?.baselineWindows || mid?.windows)?.n || 0
}

export function standingOf(entry) {
  const state = entry?.headline?.state
  if (state === 'positive' || state === 'held') return 'earned'
  if (state === 'negative' || state === 'refuted') return 'retired'
  if (state === 'noise' && windowsOf(entry) >= MIN_WINDOWS) return 'retired'
  return 'unproven'
}
