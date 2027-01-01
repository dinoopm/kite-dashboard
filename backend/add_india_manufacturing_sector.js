// Run once: node add_india_manufacturing_sector.js
// Adds NSE:NIFTY INDIA MFG (NIFTY INDIA MANUFACTURING) to sector_constituents,
// so its row on the Indices page drills into its holdings like every other
// sector row instead of a "holdings could not be loaded" Stocks tab.
// Idempotent: clears any existing rows for this sector_key, then re-inserts.
// Touches no other sector — migrate_sector_constituents.js wipes the whole
// table, which is not something to run just to add one index.
//
// Source: niftyindices.com IndexConstituent/ind_niftyindiamanufacturing_list.csv,
// fetched 2026-11-30: 77 stocks as published that day, demerged listings
// (TMCV/TMPV, VAML/VEDL) included. NSE rebalances semi-annually — re-fetch and
// re-run after March and September, or the Stocks tab drifts from the index.
// Superseded for refreshing by refresh_sector_constituents.js, which fetches
// the current list itself: re-running this restores the 2026-11-30 copy.
require('dotenv').config({ path: '../.env' });
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// The Kite tradingsymbol, which is the key the Indices page and /api/rrg use.
const SECTOR_KEY = 'NSE:NIFTY INDIA MFG';

// [symbol, name, isin]
const CONSTITUENTS = [
  ['ABB', 'ABB India Ltd.', 'INE117A01022'],
  ['AIAENG', 'AIA Engineering Ltd.', 'INE212H01026'],
  ['APLAPOLLO', 'APL Apollo Tubes Ltd.', 'INE702C01027'],
  ['ALKEM', 'Alkem Laboratories Ltd.', 'INE540L01014'],
  ['AMBER', 'Amber Enterprises India Ltd.', 'INE371P01015'],
  ['ANTHEM', 'Anthem Biosciences Ltd.', 'INE0CZ201020'],
  ['ASHOKLEY', 'Ashok Leyland Ltd.', 'INE208A01029'],
  ['ASTRAL', 'Astral Ltd.', 'INE006I01046'],
  ['AUROPHARMA', 'Aurobindo Pharma Ltd.', 'INE406A01037'],
  ['BAJAJ-AUTO', 'Bajaj Auto Ltd.', 'INE917I01010'],
  ['BALKRISIND', 'Balkrishna Industries Ltd.', 'INE787D01026'],
  ['BEL', 'Bharat Electronics Ltd.', 'INE263A01024'],
  ['BHARATFORG', 'Bharat Forge Ltd.', 'INE465A01025'],
  ['BPCL', 'Bharat Petroleum Corporation Ltd.', 'INE029A01011'],
  ['BLUESTARCO', 'Blue Star Ltd.', 'INE472A01039'],
  ['BOSCHLTD', 'Bosch Ltd.', 'INE323A01026'],
  ['CGPOWER', 'CG Power and Industrial Solutions Ltd.', 'INE067A01029'],
  ['CIPLA', 'Cipla Ltd.', 'INE059A01026'],
  ['COCHINSHIP', 'Cochin Shipyard Ltd.', 'INE704P01025'],
  ['COROMANDEL', 'Coromandel International Ltd.', 'INE169A01031'],
  ['CROMPTON', 'Crompton Greaves Consumer Electricals Ltd.', 'INE299U01018'],
  ['CUMMINSIND', 'Cummins India Ltd.', 'INE298A01020'],
  ['DIVISLAB', 'Divi\'s Laboratories Ltd.', 'INE361B01024'],
  ['DIXON', 'Dixon Technologies (India) Ltd.', 'INE935N01020'],
  ['DRREDDY', 'Dr. Reddy\'s Laboratories Ltd.', 'INE089A01031'],
  ['EICHERMOT', 'Eicher Motors Ltd.', 'INE066A01021'],
  ['ESCORTS', 'Escorts Kubota Ltd.', 'INE042A01014'],
  ['GVT&D', 'GE Vernova T&D India Ltd.', 'INE200A01026'],
  ['HAVELLS', 'Havells India Ltd.', 'INE176B01034'],
  ['HSCL', 'Himadri Speciality Chemical Ltd.', 'INE019C01026'],
  ['HINDALCO', 'Hindalco Industries Ltd.', 'INE038A01020'],
  ['HAL', 'Hindustan Aeronautics Ltd.', 'INE066F01020'],
  ['HINDCOPPER', 'Hindustan Copper Ltd.', 'INE531E01026'],
  ['HINDZINC', 'Hindustan Zinc Ltd.', 'INE267A01025'],
  ['POWERINDIA', 'Hitachi Energy India Ltd.', 'INE07Y701011'],
  ['HYUNDAI', 'Hyundai Motor India Ltd.', 'INE0V6F01027'],
  ['IOC', 'Indian Oil Corporation Ltd.', 'INE242A01010'],
  ['JSWSTEEL', 'JSW Steel Ltd.', 'INE019A01038'],
  ['JINDALSTEL', 'Jindal Steel Ltd.', 'INE749A01030'],
  ['KPRMILL', 'K.P.R. Mill Ltd.', 'INE930H01031'],
  ['KEI', 'KEI Industries Ltd.', 'INE878B01027'],
  ['KAYNES', 'Kaynes Technology India Ltd.', 'INE918Z01012'],
  ['LAURUSLABS', 'Laurus Labs Ltd.', 'INE947Q01028'],
  ['LINDEINDIA', 'Linde India Ltd.', 'INE473A01011'],
  ['LUPIN', 'Lupin Ltd.', 'INE326A01037'],
  ['MRF', 'MRF Ltd.', 'INE883A01011'],
  ['M&M', 'Mahindra & Mahindra Ltd.', 'INE101A01026'],
  ['MARUTI', 'Maruti Suzuki India Ltd.', 'INE585B01010'],
  ['MAZDOCK', 'Mazagoan Dock Shipbuilders Ltd.', 'INE249Z01020'],
  ['NAVINFLUOR', 'Navin Fluorine International Ltd.', 'INE048G01026'],
  ['PIIND', 'PI Industries Ltd.', 'INE603J01030'],
  ['PAGEIND', 'Page Industries Ltd.', 'INE761H01022'],
  ['PIDILITIND', 'Pidilite Industries Ltd.', 'INE318A01026'],
  ['POLYCAB', 'Polycab India Ltd.', 'INE455K01017'],
  ['RELIANCE', 'Reliance Industries Ltd.', 'INE002A01018'],
  ['SRF', 'SRF Ltd.', 'INE647A01010'],
  ['MOTHERSON', 'Samvardhana Motherson International Ltd.', 'INE775A01035'],
  ['ENRIN', 'Siemens Energy India Ltd.', 'INE1NPP01017'],
  ['SIEMENS', 'Siemens Ltd.', 'INE003A01024'],
  ['SOLARINDS', 'Solar Industries India Ltd.', 'INE343H01029'],
  ['SONACOMS', 'Sona BLW Precision Forgings Ltd.', 'INE073K01018'],
  ['SUNPHARMA', 'Sun Pharmaceutical Industries Ltd.', 'INE044A01036'],
  ['SUPREMEIND', 'Supreme Industries Ltd.', 'INE195A01028'],
  ['SUZLON', 'Suzlon Energy Ltd.', 'INE040H01021'],
  ['TVSMOTOR', 'TVS Motor Company Ltd.', 'INE494B01023'],
  ['TMCV', 'Tata Motors Ltd.', 'INE1TAE01010'],
  ['TMPV', 'Tata Motors Passenger Vehicles Ltd.', 'INE155A01022'],
  ['TATASTEEL', 'Tata Steel Ltd.', 'INE081A01020'],
  ['TORNTPHARM', 'Torrent Pharmaceuticals Ltd.', 'INE685A01028'],
  ['TIINDIA', 'Tube Investments of India Ltd.', 'INE974X01010'],
  ['UNOMINDA', 'UNO Minda Ltd.', 'INE405E01023'],
  ['UPL', 'UPL Ltd.', 'INE628A01036'],
  ['VAML', 'Vedanta Aluminium Metal Ltd.', 'INE1CDF01017'],
  ['VEDL', 'Vedanta Ltd.', 'INE205A01025'],
  ['VOLTAS', 'Voltas Ltd.', 'INE226A01021'],
  ['WELCORP', 'Welspun Corp Ltd.', 'INE191B01025'],
  ['ZYDUSLIFE', 'Zydus Lifesciences Ltd.', 'INE010B01027'],
];

async function main() {
  const rows = CONSTITUENTS.map(([symbol, name, isin], i) => ({
    sector_key: SECTOR_KEY, symbol, name, isin, sort_order: i + 1,
  }));

  console.log(`Clearing existing rows for ${SECTOR_KEY}...`);
  const { error: delErr } = await supabase
    .from('sector_constituents').delete().eq('sector_key', SECTOR_KEY);
  if (delErr) { console.error('Delete failed:', delErr.message); process.exit(1); }

  console.log(`Inserting ${rows.length} rows...`);
  const { error } = await supabase.from('sector_constituents').insert(rows);
  if (error) { console.error('Insert failed:', error.message); process.exit(1); }

  console.log(`Done! ${SECTOR_KEY} seeded with ${rows.length} constituents.`);
}

main().catch(console.error);
