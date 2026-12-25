import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useParams, useNavigate, useLocation, Link } from 'react-router-dom';
import { BarChart, Bar, XAxis, YAxis, Tooltip, Cell as RechartsCell, ResponsiveContainer } from 'recharts';
import RRGChart from '../../components/RRGChart';
import AlertRow from '../../components/alerts/AlertRow';
import ConvictionModal from '../../components/alerts/ConvictionModal';
import TradePlanModal from '../../components/alerts/TradePlanModal';
import { biasClass } from '../../components/alerts/biasClass';
import { breakoutRank, breakoutLabel } from '../../lib/breakout';
import { extendedColumn, extendedFor, extendedQuoteLine } from '../../lib/usSession';
import { fetchWithAbort } from '../../hooks/useFetchWithAbort';
import { computeSectorBreadth } from '../../lib/sectorBreadth';
import { smaCrosses } from '../../lib/smaCross';
import {
  W_1W, W_1M, W_3M,
  calculateHistoricalReturns, computeRsi14, rsiMultiplierFor,
  computeSMA, resampleToWeeklyHighs, findHiddenLeaders,
} from '../../lib/sectorAnalytics';
import SectorBreadthPanel from '../../components/SectorBreadthPanel';
import SignalScore from '../../components/SignalScore';
import SectorAdxChart from '../../components/SectorAdxChart';

const ALERTS_REFRESH_MS = 60_000;

const API = import.meta.env.VITE_API_URL || '';

const HIST_FETCH_DELAY_MS = 1500;
// Above this many constituents the per-symbol loop is the wrong tool: at 1.5s
// per uncached name a 500-stock index would take twelve minutes. Below it the
// batch round trip buys nothing, and the per-symbol path is the one every
// market supports.
const BATCH_HISTORY_MIN = 30;
// Symbols per batch request. The endpoint caps at 120; 60 keeps each response
// (four years of daily bars per symbol) small enough that the first rows appear
// quickly instead of after one huge payload.
const BATCH_HISTORY_CHUNK = 60;
const HIST_CACHE_DELAY_MS = 50;
const RRG_POLL_MS = 10_000;
const RRG_MAX_WARMUP_POLLS = 18;

// ─── Colour helpers ──────────────────────────────────────────────────
const pctColor = (v) => {
  if (v == null) return 'var(--text-secondary)';
  if (v > 0) return '#22c55e';
  if (v < 0) return '#ef4444';
  return 'var(--text-secondary)';
};

const fmtPct = (v) => {
  if (v == null) return '–';
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
};

// ─── Sortable column header ──────────────────────────────────────────
function SortTh({ label, sortKey, sortConfig, onSort, style }) {
  const active = sortConfig.key === sortKey;
  return (
    <th
      onClick={() => onSort(sortKey)}
      style={{ cursor: 'pointer', padding: '0.5rem', whiteSpace: 'nowrap', userSelect: 'none', position: 'sticky', top: 0, background: '#0f0f1e', zIndex: 5, color: active ? 'var(--accent)' : 'var(--text-secondary)', ...style }}
    >
      {label} {active ? (sortConfig.direction === 'desc' ? '▼' : '▲') : '↕'}
    </th>
  );
}

// ─── Pre-market / after-hours cell ───────────────────────────────────
// Price over its move from the last regular close (not over 1D's base: before
// the open, 1D is still yesterday's full session). The tooltip says when the
// print was and which feed, because the free Alpaca feed runs 15 min behind
// and a thin name's newest print can be an hour old.
function ExtendedCell({ ext, market }) {
  if (!ext) return <td style={{ padding: '0.4rem', textAlign: 'right', color: 'var(--text-secondary)' }}>–</td>;
  const line = extendedQuoteLine(ext);
  const title = `${line.label} · ${line.when}${line.note ? ` · ${line.note}` : ''} · vs ${market.currency}${ext.base.toFixed(2)} close`;
  return (
    <td title={title} style={{ padding: '0.4rem', textAlign: 'right', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
      <div style={{ color: 'var(--text-primary)' }}>{market.currency}{ext.price.toLocaleString(market.locale, { maximumFractionDigits: 2 })}</div>
      <div style={{ fontSize: '0.7rem', fontWeight: 600, color: pctColor(ext.changePct) }}>{fmtPct(ext.changePct)}</div>
    </td>
  );
}

// ─── Main page ───────────────────────────────────────────────────────
export default function SectorDetailPage({ market }) {
  const { sectorId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const sectorKey = decodeURIComponent(sectorId);
  // The static per-market map is the fallback; the API carries the same label
  // and is authoritative once it lands, so a rename on the backend shows here
  // without the frontend copy having to be updated in step.
  const [fetchedName, setFetchedName] = useState(null);
  const sectorName = fetchedName || market.sectorNameFor(sectorKey);

  const { momentumScore: inheritedScore = null, rrgQuadrant: inheritedQuadrant = null } = location.state || {};

  // ── Phase 1 state ──
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [sectorQuote, setSectorQuote] = useState(null);  // { price, change1D }
  const [sectorReturns, setSectorReturns] = useState(null);
  const [sectorHistory, setSectorHistory] = useState([]);
  const [sectorRsi14, setSectorRsi14] = useState(null);
  const [benchmarkReturns, setBenchmarkReturns] = useState(null);
  const [constituents, setConstituents] = useState([]);
  const [constituentsError, setConstituentsError] = useState(null);
  const [stockError, setStockError] = useState(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // Which keys the ROTATION GRAPH plots, when that is deliberately not the
  // constituent list. A broad index drills into all 500 of its members for the
  // table, but 500 dots is not a rotation graph, so the API hands back the
  // eleven sector ETFs for the RRG. Empty means "same as the constituents",
  // which is every other page.
  const [rrgKeys, setRrgKeys] = useState([]);
  // Holdings the fund really owns but this app cannot price — foreign listings
  // and cash-sweep funds. Reported by the API so a short list is explained.
  const [excluded, setExcluded] = useState([]);

  // ── Phase 2 state ──
  const [stockData, setStockData] = useState([]);
  const [histLoadedCount, setHistLoadedCount] = useState(0);

  // ── RRG state ──
  const [rrg, setRrg] = useState(null);
  const [rrgLoading, setRrgLoading] = useState(true);
  const [rrgBenchmark] = useState(sectorKey);
  const [rrgTailLength, setRrgTailLength] = useState(6);
  const [rrgHidden, setRrgHidden] = useState({});
  const [rrgAnimating, setRrgAnimating] = useState(false);
  const [rrgAnimFrame, setRrgAnimFrame] = useState(0);
  const [rrgScrubEnd, setRrgScrubEnd] = useState(null);
  const [rrgTooltip, setRrgTooltip] = useState(null);
  const rrgAnimRef = useRef(null);
  const rrgSvgRef = useRef(null);
  const rrgContainerRef = useRef(null);
  const rrgPollCount = useRef(0);
  const rrgPollTimer = useRef(null);
  const rrgRefreshedAfterLoad = useRef(false);

  // ── UI state ──
  const [activeTab, setActiveTab] = useState('overview');
  // Tabs whose data has been fetched at least once. Technical Alerts is
  // deferred until the user opens that tab so we don't pay for ~30 stocks of
  // alert computation on every sector page load.
  const [loadedTabs, setLoadedTabs] = useState(() => new Set(['overview']));
  const [sortConfig, setSortConfig] = useState({ key: 'momentumScore', direction: 'desc' });
  const [searchQuery, setSearchQuery] = useState('');

  // ── Technical Alerts tab state ──
  const [sectorAlerts, setSectorAlerts] = useState(null);
  const [sectorAlertsSummary, setSectorAlertsSummary] = useState(null);
  const [sectorAlertsLoading, setSectorAlertsLoading] = useState(false);
  const [sectorAlertsError, setSectorAlertsError] = useState(null);
  const [sectorAlertsLastUpdated, setSectorAlertsLastUpdated] = useState(null);
  const [alertFilter, setAlertFilter] = useState('all'); // all | bullish | bearish
  const [alertFilterBreakouts, setAlertFilterBreakouts] = useState(false);
  const [alertFilterSuperFlips, setAlertFilterSuperFlips] = useState(false);
  const [alertFilterEarly, setAlertFilterEarly] = useState(false);
  const [alertSearch, setAlertSearch] = useState('');
  const [alertSortDir, setAlertSortDir] = useState('desc'); // confidence sort direction
  const [convictionStock, setConvictionStock] = useState(null);
  const [tradePlanStock, setTradePlanStock] = useState(null);

  const mountedRef = useRef(true);
  useEffect(() => { return () => { mountedRef.current = false; }; }, []);

  // ─── Phase 1: load sector header + constituents ───────────────────
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    async function load() {
      setLoading(true);
      setError(null);
      setConstituentsError(null);
      setStockError(null);
      setConstituents([]);
      setStockData([]);
      setHistLoadedCount(0);
      setRrg(null);
      setRrgLoading(true);
      rrgRefreshedAfterLoad.current = false;
      try {
        // Fetch sector + benchmark quotes
        const qRes = await fetchWithAbort(`${API}/api${market.apiPrefix}/quotes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ instruments: [sectorKey, market.benchmarkKey] }),
          signal
        });
        const qRaw = await qRes.json();
        const quotes = qRaw?.content?.[0]?.text ? JSON.parse(qRaw.content[0].text) : {};
        const sq = quotes[sectorKey];
        const nq = quotes[market.benchmarkKey];

        if (signal.aborted) return;
        if (sq) {
          const price = sq.last_price ?? sq.ohlc?.close ?? 0;
          const prevClose = sq.ohlc?.close ?? price;
          const change1D = prevClose ? ((price - prevClose) / prevClose) * 100 : 0;
          setSectorQuote({ price, change1D });
        }

        const benchmarkToken = nq?.instrument_token ? String(nq.instrument_token) : null;

        // Parallel: fetch sector history + benchmark history + constituents
        const [sectorHistRes, benchmarkHistRes, constRes] = await Promise.allSettled([
          sq?.instrument_token
            ? fetchWithAbort(`${API}/api${market.apiPrefix}/historical-full/${sq.instrument_token}`, { signal }).then(r => r.json())
            : Promise.resolve(null),
          benchmarkToken
            ? fetchWithAbort(`${API}/api${market.apiPrefix}/historical-full/${benchmarkToken}`, { signal }).then(r => r.json())
            : Promise.resolve(null),
          fetchWithAbort(`${API}/api${market.apiPrefix}/sector-constituents/${encodeURIComponent(sectorKey)}`, { signal }).then(r => r.json()),
        ]);

        if (signal.aborted) return;

        const parseHistPayload = (val) => {
          const txt = val?.content?.[0]?.text;
          if (!txt) return null;
          try { const arr = JSON.parse(txt); return Array.isArray(arr) ? arr : null; } catch { return null; }
        };

        // Sector history
        const sectorArr = sectorHistRes.status === 'fulfilled' ? parseHistPayload(sectorHistRes.value) : null;
        if (sectorArr?.length) {
          const sorted = [...sectorArr].sort((a, b) => a.date.localeCompare(b.date));
          const price = sq?.last_price ?? sq?.ohlc?.close ?? sorted[sorted.length - 1]?.close ?? 0;
          setSectorHistory(sorted);
          setSectorReturns(calculateHistoricalReturns(sorted, price));
          setSectorRsi14(computeRsi14(sorted));
        }

        // benchmark history → returns only
        const niftyArr = benchmarkHistRes.status === 'fulfilled' ? parseHistPayload(benchmarkHistRes.value) : null;
        if (niftyArr?.length) {
          const sorted = [...niftyArr].sort((a, b) => a.date.localeCompare(b.date));
          const price = nq?.last_price ?? sorted[sorted.length - 1]?.close ?? 0;
          setBenchmarkReturns(calculateHistoricalReturns(sorted, price));
        }

        // Constituents
        if (constRes.status === 'fulfilled' && Array.isArray(constRes.value?.constituents)) {
          setConstituents(constRes.value.constituents);
          setRrgKeys(constRes.value.rrgKeys || []);
          setExcluded(constRes.value.excluded || []);
          if (constRes.value.sector?.name) setFetchedName(constRes.value.sector.name);
          if (!constRes.value.constituents.length) setRrgLoading(false);
        } else {
          console.warn('sector-constituents:', constRes.status === 'fulfilled' ? constRes.value?.error : constRes.reason?.message);
          // The server sends `reason` when it knows why (source down, page it
          // could not read, nothing US-priceable). Show that: "please try
          // again" is wrong when a retry cannot succeed.
          const reason = constRes.status === 'fulfilled' ? constRes.value?.reason : null;
          setConstituentsError(reason
            ? `The sector’s holdings are unavailable. ${reason}`
            : 'The sector’s holdings could not be loaded. Please try again.');
          setRrgLoading(false);
        }

        setLoading(false);
      } catch (err) {
        if (err.name === 'AbortError' || signal.aborted) return;
        setError(err.message); setLoading(false);
      }
    }

    load();
    return () => controller.abort();
  }, [sectorKey, market, loadAttempt]);

  // What the RRG is actually plotting. Normally the constituents themselves —
  // but a broad index drills into all 500 members for the table while the
  // rotation graph stays on the eleven sector ETFs, and rrgExtraProps feeds
  // `defaultVisibleKeys`. Passing the 500 stock keys there would mark every
  // sector dot the API returned as "not in the default set" and start the
  // chart completely empty.
  const rrgUniverse = useMemo(
    () => (rrgKeys.length ? rrgKeys.map(k => ({ key: k, symbol: k, name: k })) : constituents),
    [rrgKeys, constituents]
  );

  // Constituents we can actually load history for. A row with no resolvable
  // token (delisted / merged-away name the data source no longer quotes) can
  // never load, so it must not count toward the loading total or the RRG-ready
  // gate — otherwise the loader hangs at N-1/N indefinitely.
  const loadableCount = useMemo(() => constituents.filter(c => c.token).length, [constituents]);

  // ─── Phase 2: progressive stock history ──────────────────────────
  useEffect(() => {
    if (constituents.length === 0) return;
    const controller = new AbortController();
    const { signal } = controller;

    async function loadStocks() {
      // Get live prices first
      const instruments = constituents.filter(c => c.token).map(c => c.key);
      if (instruments.length === 0) return;

      let qRaw;
      try {
        const qRes = await fetchWithAbort(`${API}/api${market.apiPrefix}/quotes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // `outOfHours` returns the pre-market / after-hours print as its own
          // field rather than folding it into last_price, so Price and 1D stay
          // the regular session and line up with the 1W–3Y columns beside them.
          body: JSON.stringify({ instruments, ...(market.hasExtendedHours ? { outOfHours: true } : {}) }),
          signal
        });
        qRaw = await qRes.json();
        if (!qRes.ok || qRaw.error || qRaw.isError) throw new Error('Stock quotes unavailable');
      } catch (e) {
        if (e.name === 'AbortError' || signal.aborted) return;
        throw e;
      }
      const quotes = qRaw?.content?.[0]?.text ? JSON.parse(qRaw.content[0].text) : {};

      if (signal.aborted) return;

      // Initialise stockData with live quotes
      const initial = constituents.map(c => {
        const q = quotes[c.key];
        const price = q?.last_price ?? q?.ohlc?.close ?? 0;
        const prevClose = q?.ohlc?.close ?? price;
        const change1D = prevClose ? ((price - prevClose) / prevClose) * 100 : 0;
        return {
          symbol: c.symbol, name: c.name, key: c.key, token: c.token,
          price, '1D': change1D, ext: q?.out_of_hours ?? null,
          '1W': null, '1M': null, '3M': null, '6M': null, '1Y': null, '2Y': null, '3Y': null,
          rsi14: null, sma20: null, sma50: null, sma200: null, aboveSma20: null, aboveSma50: null, aboveSma200: null,
          smaCross: null, breakout: null, weeklyHighs: null, pastRawMomentum: null, histLoaded: false,
        };
      });
      setStockData(initial);

      // One symbol's candles → the patch the table row renders. Extracted so
      // the batched loader and the one-at-a-time loader below cannot drift into
      // computing different columns for the same stock.
      const rowPatchFrom = (arr) => {
        if (!arr?.length) return null;
        const sorted = [...arr].sort((a, b) => a.date.localeCompare(b.date));
        const price = sorted[sorted.length - 1]?.close ?? 0;
        const returns = calculateHistoricalReturns(sorted, price);
        const rsi14 = computeRsi14(sorted);
        const closes = sorted.map(cc => cc.close);
        const sma20 = computeSMA(closes, 20);
        const sma50 = computeSMA(closes, 50);
        const sma200 = computeSMA(closes, 200);
        const lastClose = closes[closes.length - 1];
        const prevDayClose = sorted[sorted.length - 2]?.close;
        const weeklyHighs = resampleToWeeklyHighs(sorted);

        // Past raw momentum, anchored 5 trading days back. Uses trading-day
        // index lookups (5/22/66) so the 1W rank-change in the table stays
        // comparable to the SectorIndices "Momentum Ranking" delta logic.
        const N = sorted.length;
        const anchorPastIdx = N - 1 - 5;
        let pastRawMomentum = null;
        if (anchorPastIdx >= 66) {
          const anchor = sorted[anchorPastIdx]?.close;
          const c1w = sorted[anchorPastIdx - 5]?.close;
          const c1m = sorted[anchorPastIdx - 22]?.close;
          const c3m = sorted[anchorPastIdx - 66]?.close;
          if (anchor && c1w && c1m && c3m) {
            const r1w = ((anchor - c1w) / c1w) * 100;
            const r1m = ((anchor - c1m) / c1m) * 100;
            const r3m = ((anchor - c3m) / c3m) * 100;
            const pastRsi14 = computeRsi14(sorted.slice(0, anchorPastIdx + 1));
            pastRawMomentum = (r1w * W_1W + r1m * W_1M + r3m * W_3M) * rsiMultiplierFor(pastRsi14);
          }
        }
        // When each average was last crossed, for the breadth cards. Same
        // bars and the same >= test as aboveSma50/200 below (lib/smaCross.js).
        const smaCross = smaCrosses(sorted, { periods: [50, 200], ...market.sessionClock });
        return {
          returns, price, prevDayClose, rsi14, sma20, sma50, sma200, lastClose,
          breakout: breakoutRank(sorted), weeklyHighs, pastRawMomentum, smaCross,
        };
      };

      const applyRow = (key, p) => setStockData(prev => prev.map(s =>
        s.key === key
          // When the live quote was missing (price 0 — e.g. a stock dark on
          // NSE but served from BSE history), recover both the price and the
          // 1D from the history series so the row isn't a blank dash / flat
          // 0.00%. 1D uses the last two daily closes, matching how 1W–3Y are
          // derived. A real live price keeps its real-time price and 1D.
          ? { ...s, ...p.returns, price: s.price || p.price, '1D': (!s.price && p.prevDayClose) ? ((p.price - p.prevDayClose) / p.prevDayClose) * 100 : s['1D'], rsi14: p.rsi14, sma20: p.sma20, sma50: p.sma50, sma200: p.sma200, aboveSma20: p.sma20 != null ? p.lastClose >= p.sma20 : null, aboveSma50: p.sma50 != null ? p.lastClose >= p.sma50 : null, aboveSma200: p.sma200 != null ? p.lastClose >= p.sma200 : null, smaCross: p.smaCross, breakout: p.breakout, weeklyHighs: p.weeklyHighs, pastRawMomentum: p.pastRawMomentum, histLoaded: true }
          : s
      ));

      const loadable = constituents.filter(c => c.token);

      // ── Batched history, where the market offers it ──
      //
      // The one-at-a-time loop below paces itself at 1.5s per uncached symbol
      // to stay under the upstream rate limit. That is fine for a ten-name ETF
      // and unusable for an index: the S&P 500 drill-down would take twelve
      // minutes to fill its last row. Where a batch endpoint exists it answers
      // a chunk of symbols per round trip, and each chunk is applied as it
      // lands so rows keep filling progressively rather than all at the end.
      //
      // A failed chunk falls through to the per-symbol path for its members
      // rather than leaving those rows permanently blank.
      const missed = [];
      if (market.batchHistoryPath && loadable.length > BATCH_HISTORY_MIN) {
        for (let i = 0; i < loadable.length; i += BATCH_HISTORY_CHUNK) {
          if (signal.aborted) return;
          const chunk = loadable.slice(i, i + BATCH_HISTORY_CHUNK);
          try {
            const bRes = await fetchWithAbort(`${API}/api${market.batchHistoryPath}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ symbols: chunk.map(c => c.token) }),
              signal,
            });
            const bData = await bRes.json();
            const bars = bData?.bars || {};
            if (signal.aborted) return;
            let done = 0;
            for (const c of chunk) {
              const patch = rowPatchFrom(bars[c.token]);
              if (patch) { applyRow(c.key, patch); done++; }
              // No bars in the batch response — retried one at a time below,
              // so it is counted there and not here.
              else missed.push(c);
            }
            setHistLoadedCount(n => n + done);
          } catch (e) {
            if (e.name === 'AbortError' || signal.aborted) return;
            console.warn('batch history failed for', chunk.length, 'symbols:', e.message);
            missed.push(...chunk);
          }
        }
      }

      // Progressively load history — everything the batch path did not cover,
      // which is the whole list on India and on any market without the endpoint.
      const sequential = (market.batchHistoryPath && loadable.length > BATCH_HISTORY_MIN)
        ? missed
        : constituents;
      for (const c of sequential) {
        if (signal.aborted) break;
        if (!c.token) continue;

        let hitCache = true;
        try {
          const hRes = await fetchWithAbort(`${API}/api${market.apiPrefix}/historical-full/${c.token}`, { signal });
          const hData = await hRes.json();
          hitCache = !!hData?.cached;

          let arr = null;
          if (hData?.content?.[0]?.text) {
            try { const p = JSON.parse(hData.content[0].text); if (Array.isArray(p)) arr = p; } catch { /* unparseable history: treated as none */ }
          }

          const patch = arr?.length && !signal.aborted ? rowPatchFrom(arr) : null;
          if (patch) applyRow(c.key, patch);
        } catch (e) {
          if (e.name === 'AbortError' || signal.aborted) break;
          console.warn('history failed for', c.symbol, e.message);
        }

        // Count every constituent we actually attempted — success OR empty/failed
        // history — so the loader can reach 100%. A stock that returns no data
        // (e.g. delisted mid-index after a merger) must not leave the progress
        // bar stuck one short forever.
        if (!signal.aborted) setHistLoadedCount(n => n + 1);

        if (signal.aborted) break;
        await new Promise(r => setTimeout(r, hitCache ? HIST_CACHE_DELAY_MS : HIST_FETCH_DELAY_MS));
      }
    }

    loadStocks().catch(err => {
      if (signal.aborted) return;
      console.warn('Stock data failed:', err.message);
      setStockError('Stock prices could not be loaded. Please try again.');
    });
    return () => controller.abort();
  }, [constituents, market]);

  // ─── Phase 3: RRG polling ─────────────────────────────────────────
  const fetchRRG = useCallback(async (signal) => {
    if (constituents.length === 0) return false;
    try {
      const securities = (rrgKeys.length ? rrgKeys : constituents.filter(c => c.key).map(c => c.key)).join(',');
      const url = `${API}/api${market.apiPrefix}/rrg?benchmark=${encodeURIComponent(sectorKey)}&securities=${encodeURIComponent(securities)}`;
      const res = await fetchWithAbort(url, { signal });
      const data = await res.json();
      if (data?.sectors?.length > 0) {
        setRrg(data);
        setRrgLoading(false);
        return true;
      }
    } catch (e) {
      if (e.name === 'AbortError' || (signal && signal.aborted)) return false;
      console.warn('RRG fetch failed:', e.message);
    }
    return false;
  }, [sectorKey, constituents, rrgKeys, market]);

  useEffect(() => {
    if (constituents.length === 0) return;
    rrgPollCount.current = 0;
    const controller = new AbortController();
    const { signal } = controller;

    const poll = async () => {
      if (signal.aborted) return;
      // Pause polling when tab is hidden — resume via visibilitychange below.
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        rrgPollTimer.current = setTimeout(poll, RRG_POLL_MS);
        return;
      }
      const gotData = await fetchRRG(signal);
      if (signal.aborted) return;
      rrgPollCount.current++;
      if (gotData) {
        return;
      }
      if (rrgPollCount.current < RRG_MAX_WARMUP_POLLS) {
        const delay = rrgPollCount.current < 3 ? 3000 : RRG_POLL_MS;
        rrgPollTimer.current = setTimeout(poll, delay);
      } else {
        setRrgLoading(false);
      }
    };
    poll();
    return () => {
      controller.abort();
      if (rrgPollTimer.current) clearTimeout(rrgPollTimer.current);
    };
  }, [constituents, fetchRRG]);

  // One-shot: re-fetch RRG once ALL stock histories are warm so the chart
  // reflects complete data, not just the partial snapshot from the first poll.
  useEffect(() => {
    if (loadableCount === 0 || histLoadedCount < loadableCount) return;
    if (rrgRefreshedAfterLoad.current) return;
    rrgRefreshedAfterLoad.current = true;
    const controller = new AbortController();
    fetchRRG(controller.signal);
    return () => controller.abort();
  }, [histLoadedCount, loadableCount, fetchRRG]);

  // ─── Derived / computed ───────────────────────────────────────────
  const enrichedStockData = useMemo(() => {
    const loaded = stockData.filter(s => s.histLoaded);
    if (loaded.length < Math.ceil(constituents.length * 0.6)) return stockData;

    // Compute raw momentum score
    const withRaw = stockData.map(s => {
      if (!s.histLoaded) return { ...s, rawMomentum: null };
      const raw = (s['1W'] ?? 0) * W_1W + (s['1M'] ?? 0) * W_1M + (s['3M'] ?? 0) * W_3M;
      const mult = rsiMultiplierFor(s.rsi14);
      return { ...s, rawMomentum: raw * mult };
    });

    const scorable = withRaw.filter(s => s.rawMomentum !== null);
    if (scorable.length === 0) return withRaw;

    const sorted = [...scorable].sort((a, b) => a.rawMomentum - b.rawMomentum);
    const rankMap = {};
    sorted.forEach((s, i) => {
      rankMap[s.key] = Math.round((i / (sorted.length - 1 || 1)) * 99) + 1;
    });

    // 1W rank-change: position-rank today vs 5 trading days ago. Both ranks
    // use the same scoring formula (1W·1M·3M weighted, RSI-adjusted) so the
    // delta reflects movement, not methodology drift.
    const rankPositions = (arr, key) => {
      const sortedDesc = [...arr].sort((a, b) => b[key] - a[key]);
      const ranks = {};
      sortedDesc.forEach((s, i) => { ranks[s.key] = i + 1; });
      return ranks;
    };
    const curRanks  = rankPositions(scorable, 'rawMomentum');
    const pastScorable = withRaw.filter(s => s.pastRawMomentum != null);
    const pastRanks = rankPositions(pastScorable, 'pastRawMomentum');

    return withRaw.map(s => {
      const curRank  = curRanks[s.key]  ?? null;
      const pastRank = pastRanks[s.key] ?? null;
      const weeklyRankDelta = (curRank != null && pastRank != null) ? pastRank - curRank : null;
      return {
        ...s,
        momentumScore: rankMap[s.key] ?? null,
        weeklyRankDelta,
        weeklyRankCur: curRank,
        weeklyRankPast: pastRank,
        rsVsSector: s['1M'] != null && sectorReturns?.['1M'] != null ? s['1M'] - sectorReturns['1M'] : null,
        rsVsNifty: s['1M'] != null && benchmarkReturns?.['1M'] != null ? s['1M'] - benchmarkReturns['1M'] : null,
      };
    });
  }, [stockData, constituents.length, sectorReturns, benchmarkReturns]);

  const sectorBreadth = useMemo(() => computeSectorBreadth(enrichedStockData), [enrichedStockData]);

  const hiddenLeaders = useMemo(
    () => findHiddenLeaders(sectorHistory, enrichedStockData),
    [sectorHistory, enrichedStockData]
  );

  // Pre-market / after-hours column: null during the regular session (and
  // always for India), so the table only grows a column when there is
  // something to put in it. Named for the session the rows are in.
  const extColumn = useMemo(() => extendedColumn(stockData), [stockData]);

  // ─── Sort & filter for Stocks table ──────────────────────────────
  const sortedStocks = useMemo(() => {
    let rows = [...enrichedStockData];
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      rows = rows.filter(s => s.name.toLowerCase().includes(q) || s.symbol.toLowerCase().includes(q));
    }
    if (sortConfig.key) {
      // The extended column sorts by what it shows: a print from the other
      // session renders as a dash, so it sorts as one.
      const valueOf = sortConfig.key === 'extPct'
        ? (s) => extendedFor(s, extColumn)?.changePct
        : (s) => s[sortConfig.key];
      rows.sort((a, b) => {
        const av = valueOf(a) ?? -Infinity;
        const bv = valueOf(b) ?? -Infinity;
        return sortConfig.direction === 'desc' ? bv - av : av - bv;
      });
    }
    return rows;
  }, [enrichedStockData, sortConfig, searchQuery, extColumn]);

  const requestSort = (key) => {
    setSortConfig(prev => ({ key, direction: prev.key === key && prev.direction === 'desc' ? 'asc' : 'desc' }));
  };

  // ─── Momentum bar chart data ──────────────────────────────────────
  const barChartData = useMemo(() => {
    const scored = enrichedStockData.filter(s => s.momentumScore != null);
    if (scored.length === 0) return { top: [], bottom: [] };
    const sorted = [...scored].sort((a, b) => b.momentumScore - a.momentumScore);
    const top = sorted.slice(0, 10).map(s => ({ name: s.symbol, score: s.momentumScore }));
    const bottom = sorted.slice(-10).reverse().map(s => ({ name: s.symbol, score: s.momentumScore }));
    return { top, bottom };
  }, [enrichedStockData]);

  // ─── Render helpers ───────────────────────────────────────────────
  const quadrantBadge = (q) => {
    const colors = { Leading: '#22c55e', Weakening: '#eab308', Lagging: '#ef4444', Improving: '#3b82f6' };
    const emojis = { Leading: '🟢', Weakening: '🟡', Lagging: '🔴', Improving: '🔵' };
    if (!q) return null;
    return (
      <span style={{ fontSize: '0.75rem', fontWeight: 700, padding: '0.2rem 0.5rem', borderRadius: '4px', border: `1px solid ${colors[q] || '#888'}`, color: colors[q] || '#888', background: colors[q] ? `${colors[q]}15` : 'transparent' }}>
        {emojis[q]} {q}
      </span>
    );
  };

  const SmaCell = ({ v }) => {
    if (v === null || v === undefined) return <td style={{ padding: '0.4rem', textAlign: 'center', color: 'var(--text-secondary)' }}>–</td>;
    return <td style={{ padding: '0.4rem', textAlign: 'center', color: v ? '#22c55e' : '#ef4444' }}>{v ? '▲' : '▼'}</td>;
  };

  // Breakout indicator — shows the longest horizon at a new high (3Y…1M), or Near.
  const BreakoutCell = ({ v }) => {
    const base = { padding: '0.4rem', textAlign: 'center', whiteSpace: 'nowrap' };
    if (v == null) return <td style={{ ...base, color: 'var(--text-secondary)' }}>–</td>;
    const { text, color } = breakoutLabel(v);
    const title = v >= 2 ? `Breakout — closed at a new ${text.replace('🚀 ', '')} high`
      : v === 1 ? 'Near breakout — within 1.5% of the 1-month high' : 'Below the 1-month high';
    return <td style={{ ...base, color, fontWeight: v >= 1 ? 700 : 400 }} title={title}>{text}</td>;
  };

  const Cell = ({ value }) => (
    <td style={{ padding: '0.4rem', color: pctColor(value), fontWeight: value != null ? 600 : 400, textAlign: 'right' }}>
      {fmtPct(value)}
    </td>
  );

  // ─── Tab content ──────────────────────────────────────────────────
  const renderOverview = () => (
    <div>
      {/* Momentum Bar Charts */}
      {(barChartData.top.length > 0 || barChartData.bottom.length > 0) && (
        <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginBottom: '1rem' }}>
          {[{ data: barChartData.top, title: 'Top 10 — Leaders', subtitle: 'Highest momentum score' },
            { data: barChartData.bottom, title: 'Bottom 10 — Laggards', subtitle: 'Lowest momentum score' }].map(({ data, title, subtitle }) => (
            <div key={title} className="glass-panel" style={{ padding: '1.5rem', flex: '1 1 380px' }}>
              <h3 style={{ margin: '0 0 0.2rem 0', fontSize: '1rem' }}>{title}</h3>
              <p style={{ margin: '0 0 0.75rem 0', color: 'var(--text-secondary)', fontSize: '0.78rem' }}>{subtitle}</p>
              <ResponsiveContainer width="100%" height={220}>
                <BarChart data={data} layout="vertical" margin={{ left: 70, right: 20, top: 5, bottom: 5 }}>
                  <XAxis type="number" domain={[0, 100]} tick={{ fill: 'var(--text-secondary)', fontSize: 10 }} />
                  <YAxis dataKey="name" type="category" width={65} tick={{ fill: 'var(--text-primary)', fontSize: 11 }} />
                  <Tooltip
                    formatter={v => [v, 'Momentum Score']}
                    contentStyle={{ background: '#0f1117', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 8, fontSize: '0.82rem', color: '#fff', padding: '0.5rem 0.75rem' }}
                    labelStyle={{ color: '#fff', fontWeight: 700, marginBottom: '0.2rem' }}
                    itemStyle={{ color: '#94a3b8' }}
                    cursor={{ fill: 'rgba(255,255,255,0.05)' }}
                  />
                  <Bar dataKey="score" radius={[0, 4, 4, 0]}>
                    {data.map((entry, i) => (
                      <RechartsCell key={i} fill={entry.score >= 60 ? '#22c55e' : entry.score >= 40 ? '#eab308' : '#ef4444'} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          ))}
        </div>
      )}

      {/* Trend strength over time. Gated on bars actually being in hand: the
          card's own "not available" state is for a sector that can never have
          ADX, not for one that is still loading. */}
      {sectorHistory.length > 0 && <SectorAdxChart bars={sectorHistory} />}

      {/* Sector breadth analyser */}
      <SectorBreadthPanel
        breadth={sectorBreadth}
        instrumentHref={market.instrumentHref}
        loading={!constituentsError && !stockError && histLoadedCount < loadableCount}
        emptyMessage={constituentsError || stockError
          ? 'Sector breadth is unavailable until the stock data loads.'
          : constituents.length === 0
            ? 'No constituent stocks are available for this sector.'
            : 'Not enough price history to calculate sector breadth.'}
      />
    </div>
  );

  const renderStocks = () => {
    const totalStocks = loadableCount;
    const pct = totalStocks > 0 ? Math.round((histLoadedCount / totalStocks) * 100) : 0;
    const stillLoading = !stockError && histLoadedCount < totalStocks;
    return (
    <div className="glass-panel" style={{ padding: '1rem' }}>
      <div style={{ marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
        <input
          type="text"
          placeholder="Search stocks…"
          value={searchQuery}
          onChange={e => setSearchQuery(e.target.value)}
          style={{ padding: '0.5rem 1rem', borderRadius: '8px', border: '1px solid var(--border)', background: 'var(--bg-dark)', color: 'var(--text-primary)', width: '240px', fontSize: '0.9rem', outline: 'none' }}
        />
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flex: 1, minWidth: '200px' }}>
          {stillLoading && (
            <div style={{ width: '14px', height: '14px', border: '2px solid rgba(255,255,255,0.1)', borderTop: '2px solid var(--accent)', borderRadius: '50%', animation: 'spin 0.9s linear infinite' }} />
          )}
          <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
            {histLoadedCount}/{totalStocks} stocks loaded
          </span>
          {excluded.length > 0 && (
            <span
              title={`Held by the fund but not priceable on US market data — foreign listings and cash funds:\n\n${excluded.map(e => `${e.symbol} — ${e.name}`).join('\n')}`}
              style={{ fontSize: '0.75rem', color: '#fcd34d', whiteSpace: 'nowrap', cursor: 'help', borderBottom: '1px dotted rgba(252,211,77,0.5)' }}
            >
              +{excluded.length} not priceable
            </span>
          )}
          <div style={{ flex: 1, height: '4px', background: 'rgba(255,255,255,0.06)', borderRadius: '2px', overflow: 'hidden', maxWidth: '240px' }}>
            <div style={{ width: `${pct}%`, height: '100%', background: stillLoading ? 'var(--accent)' : '#22c55e', transition: 'width 0.3s ease' }} />
          </div>
          {stillLoading && (
            <span style={{ fontSize: '0.7rem', color: 'var(--text-secondary)' }}>
              Fetching 3Y history (rate-limited, ~1.5s per stock)
            </span>
          )}
        </div>
      </div>
      {/* The Breakout column reads as a buy cue (🚀), so the closest measured
          rules ride beside it. On US sectors the badge says "not measured
          here" rather than borrowing an Indian result. */}
      <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', margin: '0 0 0.6rem', fontSize: '0.72rem', color: 'var(--text-secondary)' }}>
        <span>Breakout column — track record of the nearest scored rules:</span>
        <SignalScore signal="breakout_20d" label="20-day breakout" market={market.id === 'us' ? 'US' : 'IN'} />
        <SignalScore signal="breakout_55d" label="55-day breakout" market={market.id === 'us' ? 'US' : 'IN'} />
      </div>
      <div style={{ maxHeight: '70vh', overflow: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
          <thead style={{ position: 'sticky', top: 0, background: '#0f0f1e', zIndex: 5 }}>
            <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.1)' }}>
              <th style={{ textAlign: 'left', padding: '0.5rem', color: 'var(--text-secondary)', whiteSpace: 'nowrap', position: 'sticky', top: 0, background: '#0f0f1e', zIndex: 5, width: '150px' }}>Name</th>
              <th style={{ textAlign: 'right', padding: '0.5rem', color: 'var(--text-secondary)', position: 'sticky', top: 0, background: '#0f0f1e', zIndex: 5 }}>Price</th>
              {extColumn && (
                <SortTh label={extColumn.label} sortKey="extPct" sortConfig={sortConfig} onSort={requestSort} style={{ textAlign: 'right' }} />
              )}
              {['1D','1W','1M','3M','6M','1Y','2Y','3Y'].map(k => (
                <SortTh key={k} label={k} sortKey={k} sortConfig={sortConfig} onSort={requestSort} style={{ textAlign: 'right' }} />
              ))}
              <SortTh label="RSI" sortKey="rsi14" sortConfig={sortConfig} onSort={requestSort} style={{ textAlign: 'right' }} />
              <SortTh label="Score" sortKey="momentumScore" sortConfig={sortConfig} onSort={requestSort} style={{ textAlign: 'right' }} />
              <SortTh label="1W Δ" sortKey="weeklyRankDelta" sortConfig={sortConfig} onSort={requestSort} style={{ textAlign: 'right' }} />
              <SortTh label="SMA 20" sortKey="aboveSma20" sortConfig={sortConfig} onSort={requestSort} style={{ textAlign: 'center' }} />
              <SortTh label="SMA 200" sortKey="aboveSma200" sortConfig={sortConfig} onSort={requestSort} style={{ textAlign: 'center' }} />
              <SortTh label="Breakout" sortKey="breakout" sortConfig={sortConfig} onSort={requestSort} style={{ textAlign: 'center' }} />
            </tr>
          </thead>
          <tbody>
            {sortedStocks.map((s, idx) => (
              <tr
                key={s.key}
                onClick={() => s.token && navigate(market.instrumentHref(s))}
                style={{ cursor: s.token ? 'pointer' : 'default', borderBottom: idx !== sortedStocks.length - 1 ? '1px solid rgba(255,255,255,0.04)' : 'none', transition: 'background 0.15s' }}
                onMouseOver={e => e.currentTarget.style.background = 'rgba(255,255,255,0.02)'}
                onMouseOut={e => e.currentTarget.style.background = 'transparent'}
              >
                <td style={{ padding: '0.4rem', fontWeight: 600, maxWidth: '150px' }}>
                  <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={s.name}>{s.name}</div>
                  <div style={{ fontSize: '0.7rem', color: 'var(--text-secondary)' }}>{s.symbol}</div>
                </td>
                <td style={{ padding: '0.4rem', textAlign: 'right', fontWeight: 600 }}>
                  {s.price ? `${market.currency}${s.price.toLocaleString(market.locale, { maximumFractionDigits: 2 })}` : '–'}
                </td>
                {extColumn && <ExtendedCell ext={extendedFor(s, extColumn)} market={market} />}
                <Cell value={s['1D']} />
                <Cell value={s['1W']} />
                <Cell value={s['1M']} />
                <Cell value={s['3M']} />
                <Cell value={s['6M']} />
                <Cell value={s['1Y']} />
                <Cell value={s['2Y']} />
                <Cell value={s['3Y']} />
                <td style={{ padding: '0.4rem', textAlign: 'right', color: s.rsi14 >= 70 ? '#ef4444' : s.rsi14 <= 30 ? '#22c55e' : 'var(--text-primary)' }}>
                  {s.rsi14 != null ? s.rsi14 : '–'}
                </td>
                <td style={{ padding: '0.4rem', textAlign: 'right', fontWeight: 700, color: s.momentumScore >= 60 ? '#22c55e' : s.momentumScore >= 40 ? '#eab308' : s.momentumScore != null ? '#ef4444' : 'var(--text-secondary)' }}>
                  {s.momentumScore != null ? s.momentumScore : '–'}
                </td>
                <td style={{ padding: '0.4rem', textAlign: 'right', whiteSpace: 'nowrap' }}
                    title={
                      s.weeklyRankCur != null && s.weeklyRankPast != null
                        ? `Rank #${s.weeklyRankCur} (was #${s.weeklyRankPast} 1W ago)`
                        : s.weeklyRankCur != null
                          ? `Rank #${s.weeklyRankCur} — no comparable history 1W ago`
                          : 'Insufficient history for rank-change'
                    }>
                  {(() => {
                    const d = s.weeklyRankDelta;
                    if (s.weeklyRankCur == null && s.weeklyRankPast == null) {
                      return <span style={{ color: 'var(--text-secondary)' }}>–</span>;
                    }
                    if (d == null) {
                      return <span style={{ color: '#a855f7', fontWeight: 700, fontSize: '0.72rem' }}>NEW</span>;
                    }
                    if (d > 0) return <span style={{ color: '#22c55e', fontWeight: 700 }}>↑ +{d}</span>;
                    if (d < 0) return <span style={{ color: '#ef4444', fontWeight: 700 }}>↓ {d}</span>;
                    return <span style={{ color: '#94a3b8' }}>–</span>;
                  })()}
                </td>
                <SmaCell v={s.aboveSma20} />
                <SmaCell v={s.aboveSma200} />
                <BreakoutCell v={s.breakout} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
    );
  };

  // ── Technical Alerts: fetch when tab is opened, then refresh every 60 s ──
  useEffect(() => {
    if (!loadedTabs.has('alerts')) return;

    const controller = new AbortController();
    const { signal } = controller;
    let timer = null;

    const fireIfVisible = (fn) => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') fn();
    };

    const pull = async () => {
      try {
        if (!signal.aborted && !sectorAlerts) setSectorAlertsLoading(true);
        // Sector-alerts can take 30–60s on cold cache because the backend
        // refreshes today's candle for each constituent sequentially. Bump
        // the timeout to 2 minutes for this endpoint specifically.
        const res = await fetchWithAbort(`${API}/api${market.apiPrefix}/sector-alerts/${encodeURIComponent(sectorKey)}`, { signal, timeoutMs: 120_000 });
        const body = await res.json();
        if (signal.aborted) return;
        if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
        setSectorAlerts(body.alerts || []);
        setSectorAlertsSummary(body.summary || null);
        setSectorAlertsError(null);
        setSectorAlertsLastUpdated(new Date());
      } catch (err) {
        if (err.name === 'AbortError' || signal.aborted) return;
        if (err.name === 'RateLimitedError') return;
        setSectorAlertsError(err.message);
      } finally {
        if (!signal.aborted) setSectorAlertsLoading(false);
      }
    };

    pull();
    timer = setInterval(() => fireIfVisible(pull), ALERTS_REFRESH_MS);
    return () => {
      controller.abort();
      if (timer) clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedTabs, sectorKey]);

  const renderAlerts = () => {
    if (sectorAlertsLoading && !sectorAlerts) return (
      <div className="glass-panel" style={{ padding: '2rem', textAlign: 'center' }}>
        <div className="loader" style={{ margin: '0 auto 1rem', width: '32px', height: '32px', borderWidth: '4px' }} />
        <p style={{ color: 'var(--text-primary)', fontWeight: 600, marginBottom: '0.25rem' }}>
          Computing technical alerts…
        </p>
        <p style={{ color: 'var(--text-secondary)', fontSize: '0.8rem' }}>
          Indicators (RSI, SMA, VWAP, money flow) are being calculated for each constituent. This can take up to 60 s on a cold cache.
        </p>
      </div>
    );
    if (sectorAlertsError) return (
      <div className="glass-panel" style={{ padding: '1.5rem' }}>
        <p style={{ color: 'var(--danger, #ef4444)' }}>Failed to load alerts: {sectorAlertsError}</p>
      </div>
    );
    if (!sectorAlerts || sectorAlerts.length === 0) {
      const total = sectorAlertsSummary?.totalConstituents ?? constituents.length;
      const notReady = sectorAlertsSummary?.notReady?.length ?? 0;
      return (
        <div className="glass-panel" style={{ padding: '1.5rem' }}>
          <p style={{ color: 'var(--text-secondary)', marginBottom: '0.5rem' }}>
            No alerts available yet for this sector.
          </p>
          {notReady > 0 && (
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
              {notReady} of {total} stocks haven't been warmed in the historical cache yet.
              Open the <strong>Stocks</strong> tab — it loads 5-year history per name — then return here.
            </p>
          )}
        </div>
      );
    }

    const bullishCount = sectorAlerts.filter(s => biasClass(s) === 'bullish').length;
    const bearishCount = sectorAlerts.filter(s => biasClass(s) === 'bearish').length;
    const breakoutCount = sectorAlerts.filter(s => s.isBreakout).length;
    const superFlipCount = sectorAlerts.filter(s => s.supertrend?.flippedToBull).length;
    // Early movers — any one of: fresh ST flip, bullish RSI divergence,
    // fresh breakout, buy-side volume ≥1.2× on up-day. Mirrors the Alerts
    // page rule and matches the STRONG BUY volume floor.
    const isEarlyMover = (s) => {
      if (s.supertrend?.flippedToBull) return true;
      if (s.divergence === 'BUY SETUP') return true;
      if (s.isBreakout) return true;
      if ((s.volSurge ?? 0) >= 1.2 && s.volumeConfirmedSide === 'up') return true;
      return false;
    };
    const earlyCount = sectorAlerts.filter(isEarlyMover).length;

    const filtered = sectorAlerts
      .filter(s => s.symbol.toLowerCase().includes(alertSearch.toLowerCase()))
      .filter(s => alertFilter === 'all' ? true : biasClass(s) === alertFilter)
      .filter(s => alertFilterBreakouts ? s.isBreakout : true)
      .filter(s => alertFilterSuperFlips ? s.supertrend?.flippedToBull : true)
      .filter(s => alertFilterEarly ? isEarlyMover(s) : true)
      .slice()
      .sort((a, b) => {
        const dir = alertSortDir === 'desc' ? -1 : 1;
        return ((a.confidence ?? 0) - (b.confidence ?? 0)) * dir;
      });

    const summary = sectorAlertsSummary;
    const filterPill = (key, label, count) => (
      <button
        key={key}
        onClick={() => setAlertFilter(key)}
        style={{
          padding: '0.4rem 0.9rem',
          borderRadius: '6px',
          border: alertFilter === key ? '1px solid var(--accent)' : '1px solid var(--border)',
          background: alertFilter === key ? 'rgba(0, 188, 212, 0.12)' : 'transparent',
          color: alertFilter === key ? 'var(--accent)' : 'var(--text-secondary)',
          cursor: 'pointer',
          fontWeight: alertFilter === key ? 600 : 400,
          fontSize: '0.8rem'
        }}
      >
        {label}{count !== undefined ? ` (${count})` : ''}
      </button>
    );

    return (
      <div className="glass-panel" style={{ padding: '1rem' }}>
        {/* Banner with cache status */}
        {summary && (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
              <strong style={{ color: 'var(--text-primary)' }}>{summary.readyCount}</strong> / {summary.totalConstituents} stocks loaded
              {summary.notReady?.length > 0 && (
                <span style={{ marginLeft: '0.6rem', color: '#f59e0b' }}>
                  • {summary.notReady.length} pending — open the Stocks tab to warm the cache
                </span>
              )}
            </div>
            {sectorAlertsLastUpdated && (
              <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                ● Live · {sectorAlertsLastUpdated.toLocaleTimeString()}
              </span>
            )}
          </div>
        )}

        {/* Filter row */}
        <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap', alignItems: 'center' }}>
          {filterPill('all', 'All', sectorAlerts.length)}
          {filterPill('bullish', 'Bullish', bullishCount)}
          {filterPill('bearish', 'Bearish', bearishCount)}
          <button
            onClick={() => setAlertFilterBreakouts(v => !v)}
            style={{
              padding: '0.4rem 0.9rem',
              borderRadius: '6px',
              border: alertFilterBreakouts ? '1px solid #fcd34d' : '1px solid var(--border)',
              background: alertFilterBreakouts ? 'rgba(252,211,77,0.12)' : 'transparent',
              color: alertFilterBreakouts ? '#fcd34d' : 'var(--text-secondary)',
              cursor: 'pointer',
              fontWeight: alertFilterBreakouts ? 600 : 400,
              fontSize: '0.8rem'
            }}
            title="Show only stocks that have crossed their 20-day resistance ceiling"
          >
            🚀 Breakouts{breakoutCount > 0 ? ` (${breakoutCount})` : ''}
          </button>
          <button
            onClick={() => setAlertFilterSuperFlips(v => !v)}
            style={{
              padding: '0.4rem 0.9rem',
              borderRadius: '6px',
              border: alertFilterSuperFlips ? '1px solid #14F195' : '1px solid var(--border)',
              background: alertFilterSuperFlips ? 'rgba(20,241,149,0.12)' : 'transparent',
              color: alertFilterSuperFlips ? '#14F195' : 'var(--text-secondary)',
              cursor: 'pointer',
              fontWeight: alertFilterSuperFlips ? 600 : 400,
              fontSize: '0.8rem'
            }}
            title="Super-Flip: SuperTrend(10,3) just flipped from red to green on the latest candle — the long-swing strategy's primary entry trigger"
          >
            ⚡ Super-Flips ({superFlipCount})
          </button>
          <button
            onClick={() => setAlertFilterEarly(v => !v)}
            style={{
              padding: '0.4rem 0.9rem',
              borderRadius: '6px',
              border: alertFilterEarly ? '1px solid #a855f7' : '1px solid var(--border)',
              background: alertFilterEarly ? 'rgba(168,85,247,0.12)' : 'transparent',
              color: alertFilterEarly ? '#a855f7' : 'var(--text-secondary)',
              cursor: 'pointer',
              fontWeight: alertFilterEarly ? 600 : 400,
              fontSize: '0.8rem'
            }}
            title="Early movers: stocks stirring before the full STRONG BUY chain fires. Any one of these trips it — ST just flipped BULL · bullish RSI divergence · fresh breakout · buy-side volume ≥1.2× on up-day."
          >
            ✨ Early ({earlyCount})
          </button>
          <input
            type="text"
            placeholder="Search symbol…"
            value={alertSearch}
            onChange={e => setAlertSearch(e.target.value)}
            style={{ padding: '0.4rem 0.8rem', borderRadius: '6px', border: '1px solid var(--border)', background: 'var(--bg-dark)', color: 'var(--text-primary)', width: '180px', fontSize: '0.85rem', outline: 'none', marginLeft: 'auto' }}
          />
        </div>

        {/* Column Headers */}
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(180px, 1fr) minmax(200px, 1.2fr) minmax(240px, 1.5fr) minmax(140px, 1fr) minmax(120px, 0.6fr)', gap: '1rem', padding: '0 1rem 0.5rem 1rem', fontSize: '0.65rem', color: 'var(--text-secondary)', letterSpacing: '1px', fontWeight: 700 }}>
          <div>SYMBOL / PRICE</div>
          <div>CORE TECHNICALS <span className="info-icon">ⓘ</span></div>
          <div style={{ textAlign: 'center' }}>MONEY FLOW <span className="info-icon">ⓘ</span></div>
          <div style={{ textAlign: 'center' }}>TRADE PLAN <span className="info-icon">ⓘ</span></div>
          <div
            onClick={() => setAlertSortDir(d => d === 'desc' ? 'asc' : 'desc')}
            style={{ textAlign: 'right', cursor: 'pointer' }}
            title="Click to flip sort direction"
          >
            MOMENTUM {alertSortDir === 'desc' ? '↓' : '↑'}
          </div>
        </div>

        {filtered.length === 0 ? (
          <div style={{ padding: '3rem', textAlign: 'center', color: 'var(--text-secondary)', fontFamily: "'JetBrains Mono', monospace" }}>
            NO SIGNALS MATCH QUERY
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {filtered.map(stock => (
              <AlertRow
                key={stock.symbol}
                stock={stock}
                showHoldingsFields={false}
                onOpenConviction={() => setConvictionStock(stock)}
                onOpenTradePlan={() => setTradePlanStock(stock)}
              />
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderHiddenLeaders = () => {
    if (!hiddenLeaders) {
      const total = loadableCount;
      const pct = total > 0 ? Math.round((histLoadedCount / total) * 100) : 0;
      return (
        <div className="glass-panel" style={{ padding: '2rem', textAlign: 'center' }}>
          <div className="loader" style={{ margin: '0 auto 1rem', width: '32px', height: '32px', borderWidth: '4px' }} />
          <p style={{ color: 'var(--text-primary)', fontWeight: 600, marginBottom: '0.25rem' }}>
            Detecting Hidden Leaders…
          </p>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.8rem', marginBottom: '0.75rem' }}>
            Resampling weekly candles to find stocks making Higher Highs while the sector makes Lower Highs.
          </p>
          <div style={{ maxWidth: '280px', margin: '0 auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.7rem', color: 'var(--text-secondary)', marginBottom: '0.25rem' }}>
              <span>{histLoadedCount}/{total} stocks loaded</span>
              <span>{pct}%</span>
            </div>
            <div style={{ height: '4px', background: 'rgba(255,255,255,0.06)', borderRadius: '2px', overflow: 'hidden' }}>
              <div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent)', transition: 'width 0.3s ease' }} />
            </div>
          </div>
        </div>
      );
    }

    if (!hiddenLeaders.active) return (
      <div className="glass-panel" style={{ padding: '1.5rem', textAlign: 'center' }}>
        <div style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>📈</div>
        <p style={{ color: '#22c55e', fontWeight: 600 }}>Sector is in an uptrend — no Lower High detected</p>
        <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>Hidden Leaders signal activates when the sector index makes a Lower High (recent 4-week high &lt; prior 4-week high).</p>
      </div>
    );

    const { leaders } = hiddenLeaders;

    if (leaders.length === 0) return (
      <div className="glass-panel" style={{ padding: '1.5rem', textAlign: 'center' }}>
        <div style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>🔍</div>
        <p style={{ color: '#eab308', fontWeight: 600 }}>Sector making a Lower High</p>
        <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>No individual stocks are making Higher Highs while outperforming the sector at this time.</p>
      </div>
    );

    return (
      <div className="glass-panel" style={{ padding: '1.5rem' }}>
        <h3 style={{ margin: '0 0 0.3rem 0', fontSize: '1rem' }}>Hidden Leaders ({leaders.length})</h3>
        <p style={{ margin: '0 0 1rem 0', color: 'var(--text-secondary)', fontSize: '0.8rem' }}>
          Sector is making Lower Highs — these stocks are making Higher Highs (relative strength divergence)
        </p>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.1)' }}>
                <th style={{ textAlign: 'left', padding: '0.5rem', color: 'var(--text-secondary)' }}>Name</th>
                <th style={{ textAlign: 'right', padding: '0.5rem', color: 'var(--text-secondary)' }}>1M Return</th>
                <th style={{ textAlign: 'right', padding: '0.5rem', color: 'var(--text-secondary)' }}>RS vs Sector</th>
                <th style={{ textAlign: 'right', padding: '0.5rem', color: 'var(--text-secondary)' }}>RS vs {market.benchmarkLabel}</th>
                <th style={{ padding: '0.5rem' }}></th>
              </tr>
            </thead>
            <tbody>
              {leaders.sort((a, b) => (b.rsVsSector ?? -99) - (a.rsVsSector ?? -99)).map((s, idx) => (
                <tr
                  key={s.key}
                  onClick={() => s.token && navigate(market.instrumentHref(s))}
                  style={{ cursor: 'pointer', borderBottom: idx !== leaders.length - 1 ? '1px solid rgba(255,255,255,0.04)' : 'none', transition: 'background 0.15s' }}
                  onMouseOver={e => e.currentTarget.style.background = 'rgba(255,255,255,0.02)'}
                  onMouseOut={e => e.currentTarget.style.background = 'transparent'}
                >
                  <td style={{ padding: '0.5rem', fontWeight: 600 }}>
                    <div>{s.name}</div>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-secondary)' }}>{s.symbol}</div>
                  </td>
                  <Cell value={s['1M']} />
                  <Cell value={s.rsVsSector} />
                  <Cell value={s.rsVsNifty} />
                  <td style={{ padding: '0.5rem' }}>
                    <span style={{ fontSize: '0.65rem', fontWeight: 800, padding: '0.2rem 0.5rem', borderRadius: '4px', background: '#10b98130', color: '#10b981', border: '1px solid #10b98150', letterSpacing: '0.5px' }}>
                      HIDDEN LEADER
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  // ─── Loading / error ──────────────────────────────────────────────
  if (loading) {
    return (
      <div style={{ padding: '3rem 2rem', textAlign: 'center' }}>
        <div className="loader" style={{ margin: '0 auto 1.5rem', width: '40px', height: '40px', borderWidth: '4px' }}></div>
        <p style={{ color: 'var(--text-primary)', fontWeight: 600, marginBottom: '0.4rem' }}>
          Loading {sectorName}…
        </p>
        <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', maxWidth: '480px', margin: '0 auto' }}>
          Fetching sector index quote, 3-year price history, and constituent list. Once the basics land we'll progressively load each stock's history (3-year candles, ~1.5 s per stock to respect the API rate limit).
        </p>
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ padding: '2rem', textAlign: 'center' }}>
        <p style={{ color: '#ef4444' }}>Error: {error}</p>
        <button onClick={() => navigate(market.indicesRoute)} style={{ marginTop: '1rem', padding: '0.5rem 1rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '6px', cursor: 'pointer' }}>
          ← Back to Indices
        </button>
      </div>
    );
  }

  const tabStyle = (tab) => ({
    padding: '0.5rem 1.25rem',
    borderRadius: '6px 6px 0 0',
    border: '1px solid',
    borderBottom: activeTab === tab ? 'none' : '1px solid var(--border)',
    background: activeTab === tab ? 'rgba(255,255,255,0.05)' : 'transparent',
    color: activeTab === tab ? 'var(--text-primary)' : 'var(--text-secondary)',
    cursor: 'pointer',
    fontWeight: 600,
    fontSize: '0.85rem',
    borderColor: activeTab === tab ? 'var(--border)' : 'transparent',
    borderBottomColor: activeTab === tab ? 'transparent' : 'var(--border)',
    transition: 'all 0.15s',
  });

  return (
    <div style={{ padding: '1.5rem', maxWidth: '1400px', margin: '0 auto' }}>
      {/* Breadcrumb */}
      <div style={{ marginBottom: '1rem', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
        <Link to={market.indicesRoute} style={{ color: 'var(--accent)', textDecoration: 'none' }}>Indices Performance</Link>
        <span style={{ margin: '0 0.5rem' }}>›</span>
        <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{sectorName}</span>
      </div>

      {/* Header card */}
      <div className="glass-panel" style={{ padding: '1rem 1.25rem', marginBottom: '1rem', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '1.25rem' }}>
        {/* Name + price */}
        <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.75rem', minWidth: 0 }}>
          <h1 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 700, letterSpacing: '0.02em' }}>{sectorName}</h1>
          {sectorQuote && (
            <>
              <span style={{ fontSize: '1.25rem', fontWeight: 700 }}>
                {market.currency}{sectorQuote.price.toLocaleString(market.locale, { maximumFractionDigits: 2 })}
              </span>
              <span style={{ fontSize: '0.85rem', fontWeight: 600, color: pctColor(sectorQuote.change1D) }}>
                {fmtPct(sectorQuote.change1D)}
              </span>
            </>
          )}
        </div>

        {/* Returns inline */}
        {sectorReturns && (
          <div style={{ display: 'flex', gap: '0.9rem', alignItems: 'baseline' }}>
            {['1W','1M','3M','6M','1Y'].map(k => (
              <div key={k} style={{ display: 'flex', alignItems: 'baseline', gap: '0.3rem' }}>
                <span style={{ fontSize: '0.65rem', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>{k}</span>
                <span style={{ fontSize: '0.8rem', fontWeight: 600, color: pctColor(sectorReturns[k]) }}>
                  {fmtPct(sectorReturns[k])}
                </span>
              </div>
            ))}
          </div>
        )}

        {/* Stats — pushed right */}
        <div style={{ display: 'flex', gap: '1.25rem', alignItems: 'center', marginLeft: 'auto' }}>
          {inheritedScore != null && (() => {
            const c = inheritedScore >= 60 ? '#22c55e' : inheritedScore >= 40 ? '#eab308' : '#ef4444';
            return (
              <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.4rem' }}>
                <span style={{ fontSize: '0.65rem', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Momentum</span>
                <span style={{ fontSize: '0.9rem', fontWeight: 700, color: c }}>{inheritedScore}</span>
              </div>
            );
          })()}
          {inheritedQuadrant && (
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.4rem' }}>
              <span style={{ fontSize: '0.65rem', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>RRG</span>
              {quadrantBadge(inheritedQuadrant)}
            </div>
          )}
          {sectorRsi14 != null && (
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.4rem' }}>
              <span style={{ fontSize: '0.65rem', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>RSI</span>
              <span style={{ fontSize: '0.9rem', fontWeight: 700, color: sectorRsi14 >= 70 ? '#ef4444' : sectorRsi14 <= 30 ? '#22c55e' : 'var(--text-primary)' }}>
                {sectorRsi14}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Tabs */}
      <div style={{ display: 'flex', gap: '0', marginBottom: '-1px', borderBottom: '1px solid var(--border)' }}>
        {[
          { id: 'overview', label: 'Overview' },
          { id: 'rrg', label: 'RRG' },
          { id: 'stocks', label: `Stocks (${constituents.length})` },
          { id: 'leaders', label: hiddenLeaders?.active ? `Hidden Leaders (${hiddenLeaders.leaders.length})` : 'Hidden Leaders' },
          // Technical Alerts is backed by an India-only endpoint; markets
          // without one hide the tab rather than offering a dead panel.
          ...(market.hasAlertsTab ? [{ id: 'alerts', label: 'Technical Alerts' }] : []),
        ].map(t => (
          <button
            key={t.id}
            onClick={() => {
              setActiveTab(t.id);
              if (!loadedTabs.has(t.id)) {
                setLoadedTabs(prev => {
                  const next = new Set(prev);
                  next.add(t.id);
                  return next;
                });
              }
            }}
            style={tabStyle(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Tab content */}
      {(constituentsError || stockError) && (
        <div role="alert" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem', marginTop: '1rem', padding: '0.8rem 1rem', border: '1px solid rgba(234,179,8,0.25)', borderRadius: '10px', background: 'rgba(234,179,8,0.06)', color: '#eab308', fontSize: '0.85rem' }}>
          <span>{constituentsError || stockError}</span>
          <button type="button" onClick={() => setLoadAttempt(attempt => attempt + 1)} style={{ flexShrink: 0, padding: '0.4rem 0.8rem', borderRadius: '6px', border: '1px solid var(--border)', background: 'var(--bg-panel)', color: 'var(--text-primary)', cursor: 'pointer' }}>Retry</button>
        </div>
      )}
      <div style={{ paddingTop: '1rem' }}>
        {activeTab === 'overview' && renderOverview()}
        {activeTab === 'rrg' && (
          <RRGChart
            rrg={rrg}
            rrgLoading={rrgLoading}
            rrgBenchmark={rrgBenchmark}
            setRrgBenchmark={() => {}}
            rrgTailLength={rrgTailLength}
            setRrgTailLength={setRrgTailLength}
            rrgHidden={rrgHidden}
            setRrgHidden={setRrgHidden}
            rrgAnimating={rrgAnimating}
            setRrgAnimating={setRrgAnimating}
            rrgAnimFrame={rrgAnimFrame}
            setRrgAnimFrame={setRrgAnimFrame}
            rrgScrubEnd={rrgScrubEnd}
            setRrgScrubEnd={setRrgScrubEnd}
            rrgAnimRef={rrgAnimRef}
            rrgTooltip={rrgTooltip}
            setRrgTooltip={setRrgTooltip}
            rrgSvgRef={rrgSvgRef}
            rrgContainerRef={rrgContainerRef}
            navigate={navigate}
            benchmarkReadOnly={true}
            {...market.rrgExtraProps(rrgUniverse)}
          />
        )}
        {activeTab === 'stocks' && renderStocks()}
        {activeTab === 'leaders' && renderHiddenLeaders()}
        {market.hasAlertsTab && activeTab === 'alerts' && renderAlerts()}
      </div>

      <ConvictionModal stock={convictionStock} onClose={() => setConvictionStock(null)} />
      <TradePlanModal stock={tradePlanStock} onClose={() => setTradePlanStock(null)} />
    </div>
  );
}
