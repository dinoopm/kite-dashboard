// The Indian RRG universe: the sector and thematic indices GET /api/rrg plots
// against its benchmark when the Indices page asks without a `securities` list
// (which it always does). Kite tradingsymbols as keys, the page's display name
// as values. This used to be two literals inside server.js and a third copy as
// the page's INDICES rows, with nothing holding them together; adding an index
// meant remembering all three. The page's rows now live in
// frontend/src/lib/indiaIndicesList.js, and indiaIndicesList.test.js holds its
// sector rows to this list, as usIndicesList.test.js does for the US page.
//
// Nothing is recorded or scored from this list: Indian quadrant entries are
// `rrg_rotation` in BLOCKED_SIGNALS (their history comes through a live Kite
// session the scheduled recorder does not have). If that changes, the
// thematic members — INDIA DEFENCE, INDIA MANUFACTURING — are not sectors:
// Manufacturing is mostly Auto, Pharma, Capital Goods and Metals stocks
// re-weighted, so pooling its entries with those sectors' would count the same
// moves twice. Score them apart, as the US scores its theme ETFs.
//
// History: an RRG point needs 77 aligned weeks (52-week RS-Ratio average, then
// 26 for momentum), and a full 52-point tail 128. Kite history is fetched four
// years deep. NIFTY INDIA MFG (token 291081) has closes in NSE's daily index
// archive from its first file, 2021-11-26, so it clears that with room.
const INDIA_RRG_NAMES = {
  "NSE:NIFTY BANK": "NIFTY BANK",
  "NSE:NIFTY IT": "NIFTY IT",
  "NSE:NIFTY AUTO": "NIFTY AUTO",
  "NSE:NIFTY PHARMA": "NIFTY PHARMA",
  "NSE:NIFTY FMCG": "NIFTY FMCG",
  "NSE:NIFTY REALTY": "NIFTY REALTY",
  "NSE:NIFTY PSU BANK": "NIFTY PSU BANK",
  "NSE:NIFTY METAL": "NIFTY METAL",
  "NSE:NIFTY INFRA": "NIFTY INFRA",
  "NSE:NIFTY ENERGY": "NIFTY ENERGY",
  "NSE:NIFTY FIN SERVICE": "NIFTY FIN SERVICE",
  "NSE:NIFTY PVT BANK": "NIFTY PRIVATE BANK",
  "NSE:NIFTY CONSR DURBL": "NIFTY CONSUMER DURABLES",
  "NSE:NIFTY HEALTHCARE": "NIFTY HEALTHCARE",
  "NSE:NIFTY MEDIA": "NIFTY MEDIA",
  "NSE:NIFTY COMMODITIES": "NIFTY COMMODITIES",
  "NSE:NIFTY CHEMICALS": "NIFTY CHEMICALS",
  "NSE:NIFTY OIL AND GAS": "NIFTY OIL AND GAS",
  "NSE:NIFTY IND DEFENCE": "NIFTY INDIA DEFENCE",
  "NSE:NIFTY INDIA MFG": "NIFTY INDIA MANUFACTURING",
};

// Insertion order is the order the route computes and the chart colours them.
const INDIA_RRG_KEYS = Object.keys(INDIA_RRG_NAMES);

module.exports = { INDIA_RRG_KEYS, INDIA_RRG_NAMES };
