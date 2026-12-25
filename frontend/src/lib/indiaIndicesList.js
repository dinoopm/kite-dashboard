// ─── The India Indices page's rows ──────────────────────────────────────────
//
// Data only, so a test can hold the rule that used to live in nobody's head:
// every non-synthetic sector row here is plotted on the RRG, and the RRG's
// list is the backend's (backend/rrg/indiaUniverse.js, the default set GET
// /api/rrg computes — this page never sends its own). A row added here and not
// there shows in the table but never on the chart; one added there and not
// here plots a dot with no row, no RS columns and no momentum score beside
// it. See indiaIndicesList.test.js.
//
// Keys are Kite tradingsymbols, which is how quotes and history resolve, so
// NIFTY INDIA MANUFACTURING is "NIFTY INDIA MFG" (token 291081) — the name NSE
// and niftyindices.com use is only the display name.

export const INDICES = [
  { key: "NSE:NIFTY 50", name: "NIFTY 50", category: "broad" },
  { key: "NSE:NIFTY NEXT 50", name: "NIFTY NEXT 50", category: "broad" },
  { key: "NSE:NIFTY 100", name: "NIFTY 100", category: "broad" },
  { key: "NSE:NIFTY 200", name: "NIFTY 200", category: "broad" },
  { key: "NSE:NIFTY 500", name: "NIFTY 500", category: "broad" },
  { key: "NSE:NIFTY TOTAL MKT", name: "NIFTY TOTAL MKT", category: "broad" },
  { key: "NSE:NIFTY MIDCAP 150", name: "NIFTY MIDCAP 150", category: "broad" },
  { key: "NSE:NIFTY MIDCAP 100", name: "MIDCAP 100", category: "broad" },
  { key: "NSE:NIFTY MID SELECT", name: "NIFTY MID SELECT", category: "broad" },
  { key: "NSE:NIFTY SMLCAP 250", name: "NIFTY SMLCAP 250", category: "broad" },
  { key: "NSE:NIFTY SMLCAP 100", name: "SMLCAP 100", category: "broad" },
  { key: "BSE:SENSEX", name: "SENSEX", category: "broad" },
  { key: "NSE:NIFTY BANK", name: "NIFTY BANK", category: "sector" },
  { key: "NSE:NIFTY IT", name: "NIFTY IT", category: "sector" },
  { key: "NSE:NIFTY AUTO", name: "NIFTY AUTO", category: "sector" },
  { key: "NSE:NIFTY PHARMA", name: "NIFTY PHARMA", category: "sector" },
  { key: "NSE:NIFTY FMCG", name: "NIFTY FMCG", category: "sector" },
  { key: "NSE:NIFTY REALTY", name: "NIFTY REALTY", category: "sector" },
  { key: "NSE:NIFTY PSU BANK", name: "NIFTY PSU BANK", category: "sector" },
  { key: "NSE:NIFTY METAL", name: "NIFTY METAL", category: "sector" },
  { key: "NSE:NIFTY INFRA", name: "NIFTY INFRA", category: "sector" },
  { key: "NSE:NIFTY ENERGY", name: "NIFTY ENERGY", category: "sector" },
  { key: "NSE:NIFTY FIN SERVICE", name: "NIFTY FIN SERVICE", category: "sector" },
  { key: "NSE:NIFTY PVT BANK", name: "NIFTY PRIVATE BANK", category: "sector" },
  { key: "NSE:NIFTY CONSR DURBL", name: "NIFTY CONSUMER DURABLES", category: "sector" },
  { key: "NSE:NIFTY HEALTHCARE", name: "NIFTY HEALTHCARE", category: "sector" },
  { key: "NSE:NIFTY MEDIA", name: "NIFTY MEDIA", category: "sector" },
  { key: "NSE:NIFTY COMMODITIES", name: "NIFTY COMMODITIES", category: "sector" },
  { key: "NSE:NIFTY CHEMICALS", name: "NIFTY CHEMICALS", category: "sector" },
  { key: "NSE:NIFTY OIL AND GAS", name: "NIFTY OIL AND GAS", category: "sector" },
  { key: "NSE:NIFTY IND DEFENCE", name: "NIFTY INDIA DEFENCE", category: "sector" },
  { key: "NSE:NIFTY INDIA MFG", name: "NIFTY INDIA MANUFACTURING", category: "sector" },
  // Synthetic: no tradable Kite index exists, so this row is built from an
  // equal-weighted composite of its constituents (see /api/sector-composite).
  { key: "NSE:NIFTY CAPITAL GOODS", name: "NIFTY CAPITAL GOODS", category: "sector", synthetic: true },
  { key: "NSE:GOLDBEES", name: "GOLDBEES", category: "commodity" },
  { key: "NSE:SILVERBEES", name: "SILVERBEES", category: "commodity" },
  { key: "NSE:HINDZINC", name: "HINDUSTAN ZINC", category: "commodity" },
  { key: "NSE:HINDCOPPER", name: "HINDUSTAN COPPER", category: "commodity" },
];
