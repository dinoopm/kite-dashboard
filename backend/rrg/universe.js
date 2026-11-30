// The US RRG universe: the sector and thematic ETFs the US Indices page plots
// against its benchmark. A copy of the list the page and the /api/us/rrg route
// each hold (frontend INDICES with category "sector", minus WQTM, whose
// history is too short for a multi-quarter window). The recorder runs with no
// page open, so it cannot be handed the list the way the route is; if a row is
// added to the page, add it here or its rotation is never recorded.
const US_RRG_KEYS = [
  'XLK', 'XLF', 'XLV', 'XLY', 'XLP', 'XLE', 'XLI', 'XLB', 'XLRE', 'XLU', 'XLC',
  'SMH', 'XBI', 'KRE', 'ITB', 'XOP', 'XRT', 'IYT', 'GLD', 'GDX', 'IGV',
  'CIBR', 'UFO', 'ITA', 'QTUM', 'HYDR', 'REMX', 'URA', 'ICLN',
];
const US_RRG_BENCHMARK = 'SPY';

// ─── Themes: on the same chart, scored apart from the list above ─────────────
//
// A theme is not a sector, and the four us_rrg_enter_* claims are scored over
// US_RRG_KEYS as one pool. Adding a fund there changes every one of those rows
// — their n, their medians, and what "a sector entered Leading" means — so a
// theme added after the scorecard's first run (2026-11-16) goes here instead.
// It plots on the chart like any row, its entries are recorded and scored by
// the same code, and its claims carry their own names (us_rrg_theme_enter_*),
// so the sector rows above stay exactly what they were.
//
// The eight thematic funds already in US_RRG_KEYS (CIBR … ICLN) predate this
// split and stay where they are: moving them would rewrite the sector rows
// just as surely as adding one.
//
// A theme pool this small is honest but not informative: one fund over nine
// years enters each quadrant three to ten times, so its badges say "too few
// to judge" and will for a long time. That is the point of scoring it anyway.
//
//   ROBO  Physical AI, as robotics & automation. ROBO Global Robotics &
//         Automation Index, ~80 names, near equal-weight. Picked on
//         2026-11-26 over the funds closer to the name because the RRG needs
//         77 weeks of history before its first point: KOID (KraneShares
//         humanoid & embodied intelligence, 2025-06) had 2 points, WDRN
//         (WisdomTree physical AI, 2026-05) none. Over KOID's 77 weeks ROBO's
//         weekly excess over SPY correlated 0.82 with KOID's — the closest of
//         the long-history funds (BOTZ 0.77, ARKQ 0.62, ROBT 0.47). ARKQ and
//         Roundhill's HUMN are actively managed, which the US Indices page
//         rules out for theme proxies.
const US_RRG_THEME_KEYS = ['ROBO'];

module.exports = { US_RRG_KEYS, US_RRG_THEME_KEYS, US_RRG_BENCHMARK };
