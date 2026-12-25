// The "any trigger" filter on the technical-alert lists: the stock shows at
// least one of four things. It was called "Early movers" and said to catch
// stocks "before they confirm", which is a forecast nobody had checked. It is
// a union of unlike events, two of them scored on their own and two not
// scored at all, so it is named for what it does. Registered as
// alert_any_trigger (blocked), with the reason it has no record of its own.
export const ANY_TRIGGER_TITLE = 'Stocks showing at least one of: SuperTrend just turned green, bullish RSI divergence, a fresh 20-day breakout, or volume at 1.2× average or more on an up day. A shortcut for browsing the list. The combination has not been measured, so it says nothing about what happens next.'
export const SUPER_FLIP_TITLE = 'SuperTrend(10,3) turned from red to green on the latest candle. See its track record before reading it as an entry.'

export function hasAnyTrigger(s) {
  if (s.supertrend?.flippedToBull) return true
  if (s.divergence === 'BUY SETUP') return true
  if (s.isBreakout) return true
  return (s.volSurge ?? 0) >= 1.2 && s.volumeConfirmedSide === 'up'
}
