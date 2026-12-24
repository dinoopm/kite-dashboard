// Per-market configuration for the shared sector drill-down.
//
// SectorDetail (India) and UsSectorDetail (US) were near-identical copies —
// ~1200 lines each, differing only in the values below. The copies drifted:
// fixes landed on one file and not the other. Everything that genuinely
// differs between the two markets now lives here, so the page itself has a
// single implementation.

// ETF tickers are opaque, so the US drill-down maps them to readable names.
//
// This duplicates US_LABELS in backend/alpaca.js, and the duplication has a
// cost worth knowing: the seven thematic rows were added and renamed on the
// backend only, so their drill-downs kept showing the bare ticker until this
// copy caught up. The page now prefers the name the API returns, which makes
// the backend authoritative; this map is the pre-fetch fallback, used for the
// breadcrumb and the "Loading …" line before the response lands.
const US_LABELS = {
  SPY: 'S&P 500', QQQ: 'Nasdaq 100', DIA: 'Dow 30', IWM: 'Russell 2000',
  VTI: 'Total Market', RSP: 'S&P 500 Equal Wt', MDY: 'S&P MidCap 400',
  IJR: 'S&P SmallCap 600', IWB: 'Russell 1000',
  XLK: 'Technology', XLF: 'Financials', XLV: 'Health Care',
  XLY: 'Consumer Discretionary', XLP: 'Consumer Staples', XLE: 'Energy',
  XLI: 'Industrials', XLB: 'Materials', XLRE: 'Real Estate', XLU: 'Utilities',
  XLC: 'Communication Services', SMH: 'Semiconductors', XBI: 'Biotech',
  KRE: 'Regional Banks', ITB: 'Homebuilders', XOP: 'Oil & Gas E&P',
  XRT: 'Retail', IYT: 'Transports', GDX: 'Gold Miners', IGV: 'Software',
  CIBR: 'Cybersecurity', UFO: 'Space Technology', ITA: 'Aerospace & Defence',
  QTUM: 'Quantum & Machine Learning', WQTM: 'Quantum Computing (pure)',
  HYDR: 'Hydrogen Energy', REMX: 'Rare Earth Metals', URA: 'Uranium',
  ICLN: 'Clean Energy', ROBO: 'Robotics & Automation (Physical AI)',
};

// The RRG plots one dot per constituent and labels it with the ticker, which is
// all that fits on the chart but tells you nothing about the company. Both
// markets already hold the real names in the constituent list, so build a
// key → name lookup the legend and tooltip can show underneath the ticker.
// Names identical to the ticker (the RRG's own fallback) are dropped rather
// than rendered twice.
const subtitleFromConstituents = (constituents) => {
  const byKey = {};
  for (const c of constituents || []) {
    if (c.key && c.name && c.name !== c.key && c.name !== c.symbol) byKey[c.key] = c.name;
  }
  return (sector) => byKey[sector.key] || null;
};

export const INDIA_MARKET = {
  id: 'india',
  // Route segment inserted after /api — India endpoints are unprefixed.
  apiPrefix: '',
  benchmarkKey: 'NSE:NIFTY 50',
  benchmarkLabel: 'NIFTY 50',
  currency: '₹',
  locale: 'en-IN',
  indicesRoute: '/indices',
  // "NSE:NIFTY PHARMA" → "NIFTY PHARMA"
  sectorNameFor: (key) => key.split(':')[1] || key,
  instrumentHref: (s) => `/instrument/${s.token}?symbol=${encodeURIComponent(s.symbol)}`,
  // Technical Alerts is backed by /api/sector-alerts, which is India-only.
  hasAlertsTab: true,
  // When a daily bar counts as a finished close, for the breadth cards' cross
  // dates (lib/smaCross.js): 16:00 IST, half an hour after NSE's bell, so the
  // closing price is in before a cross is dated on it.
  sessionClock: { timeZone: 'Asia/Kolkata', closeMinutes: 16 * 60 },
  rrgExtraProps: (constituents) => ({
    subtitleFn: subtitleFromConstituents(constituents),
  }),
};

export const US_MARKET = {
  id: 'us',
  apiPrefix: '/us',
  benchmarkKey: 'SPY',
  benchmarkLabel: 'SPY',
  currency: '$',
  locale: 'en-US',
  indicesRoute: '/us',
  sectorNameFor: (key) => US_LABELS[key] || key,
  instrumentHref: (s) => `/us/${encodeURIComponent(s.token)}`,
  // No /api/us/sector-alerts endpoint exists, so the tab stays hidden.
  hasAlertsTab: false,
  // 16:15 New York, the cut lib/ma50Cross.js and rrg/series.js use.
  sessionClock: { timeZone: 'America/New_York', closeMinutes: 16 * 60 + 15 },
  // US names trade 4 AM–8 PM ET around the regular session; /api/us/quotes
  // returns that print beside the regular close when asked (`outOfHours`).
  // India's quotes have no equivalent, so it never asks.
  hasExtendedHours: true,
  // Alpaca answers 100 symbols of daily bars in one request, so the drill-down
  // does not have to walk an index one stock at a time. India has no equivalent
  // bulk endpoint, so it keeps the per-symbol path.
  batchHistoryPath: '/us/historical-batch',
  // US sector keys are plain tickers, so the RRG can link straight to them
  // and needs no name shortening.
  rrgExtraProps: (constituents) => ({
    getNavHref: (sector) => `/us/${encodeURIComponent(sector.key)}`,
    shortNameFn: (name) => name,
    defaultVisibleKeys: constituents.map(c => c.key),
    subtitleFn: subtitleFromConstituents(constituents),
  }),
};
