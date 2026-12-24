// ─── An instrument's whole daily history, and its first trading day ─────────
//
// The instrument page builds its timeframe buttons (1Y … MAX) from the first
// day a stock has a candle, so a stock listed two years ago no longer offers a
// "5Y" chart that is really since-listing. Kite is the source: its day candles
// begin on the listing day (MTARTECH: 2021-03-15, its NSE debut) or around
// 2000-01-03 for anything older (RELIANCE has nothing in 1996), and it refuses
// any single request longer than 2000 days.
//
// So we walk backwards from today in windows just under that cap and stop at
// the first window that comes back EMPTY. Not at a window whose first candle
// starts late: a long suspension straddling a window edge looks exactly like a
// listing day, and only the empty window after it proves nothing older exists.
// That costs one cheap extra call per stock, and the first date is then kept
// on disk, because it never changes.
//
// A failed request (fetcher returns null) aborts the walk rather than being
// read as "no older data" — a dropped call would otherwise record a wrong
// first date permanently.

const fs = require('fs');
const path = require('path');

const WINDOW_DAYS = 1990;   // Kite: "interval exceeds max limit: 2000 days"
const MAX_WINDOWS = 15;     // ~80 years; Kite has nothing before ~2000 anyway
const DAY_MS = 86400000;

function dedupeSort(candles) {
  const byDay = new Map();
  for (const c of candles) {
    if (c && c.date) byDay.set(String(c.date).slice(0, 10), c);
  }
  return [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, c]) => c);
}

/**
 * @param {(from: Date, to: Date) => Promise<Array|null>} fetchWindow day candles in [from, to], null on failure
 * @param {{ today?: Date, windowDays?: number, maxWindows?: number }} [opts]
 * @returns {Promise<Array>} every candle, oldest first
 */
async function walkDailyHistory(fetchWindow, { today = new Date(), windowDays = WINDOW_DAYS, maxWindows = MAX_WINDOWS } = {}) {
  const chunks = [];
  let end = new Date(today);
  for (let i = 0; i < maxWindows; i++) {
    const start = new Date(end.getTime() - windowDays * DAY_MS);
    const data = await fetchWindow(start, end);
    if (!Array.isArray(data)) throw new Error('Kite history request failed while looking for the first candle');
    if (data.length === 0) break;
    chunks.push(...data);
    end = new Date(start.getTime() - DAY_MS);
  }
  return dedupeSort(chunks);
}

/**
 * First-candle dates kept one file per token under `dir`, so the gateway and
 * every session worker can read and write without locking each other out.
 */
function createFirstCandleStore(dir) {
  const file = (token) => path.join(dir, `${String(token).replace(/[^0-9A-Za-z_-]/g, '')}.json`);
  return {
    read(token) {
      try {
        const { firstDate } = JSON.parse(fs.readFileSync(file(token), 'utf8'));
        return /^\d{4}-\d{2}-\d{2}$/.test(firstDate) ? firstDate : null;
      } catch {
        return null;
      }
    },
    write(token, firstDate) {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${file(token)}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ firstDate, recordedAt: new Date().toISOString() }));
      fs.renameSync(tmp, file(token));
    },
  };
}

module.exports = { walkDailyHistory, createFirstCandleStore, dedupeSort, WINDOW_DAYS };
