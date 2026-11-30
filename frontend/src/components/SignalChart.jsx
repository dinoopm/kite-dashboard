import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { createChart } from 'lightweight-charts';
import { hasTradedVolume } from '../lib/volume';
import { volumeStats, confirmedAt, THRUST_MULT, AVG_PERIOD, CONFIRM_WINDOW } from '../lib/volumeThrust';
import { wantsIndexVolume, alignIndexVolume, indexVolumeStats, indexVolumeUrl, INDEX_VOLUME_POLL_MS, INDEX_VOLUME_MAX_POLLS } from '../lib/indexVolume';
import SignalScore from './SignalScore';
import PriceMeasurementOverlay from './PriceMeasurementOverlay';
import { createPriceMeasurement } from '../lib/priceMeasurement';
import { fetchWithAbort } from '../hooks/useFetchWithAbort';
import { generateSignals, DROP_LOOKBACK } from '../lib/signalEngine';

// ─── MA-crossover + RSI signal chart (TradingView Lightweight Charts) ─────────
// Candlestick price with Fast/Slow SMA overlays and algorithmic Buy/Sell markers.
// The math lives in ../lib/signalEngine; this file is the rendering layer only.

const BG = '#131722';        // institutional charcoal/navy
const GRID = '#1e2230';
const FAST_COLOR = '#38bdf8'; // bright blue
const SLOW_COLOR = '#f59e0b'; // orange
const BUY_COLOR = '#22c55e';
const SELL_COLOR = '#ef4444';
const BB_COLOR = '#a78bfa';   // violet — distinct from the SMA blue/orange
const DEADCAT_COLOR = '#fbbf24'; // amber — flagged/ignored buy
// The standalone bounce rule shares the dead cat's amber but at half strength,
// and sits above the bar rather than below it. Same family, plainly not the
// same marker: one is a crossover the guard vetoed, the other is a bounce day
// with no crossover anywhere near it, and they are scored separately.
const BOUNCE_COLOR = 'rgba(251,191,36,0.6)';
// Grey, and deliberately the dimmest marker on the chart: a near-miss is a
// cross the rule REJECTED. It has to be visible enough to explain the gap where
// a marker isn't, and quiet enough that it is never mistaken for a call.
const NEARMISS_COLOR = '#64748b';
const SQUEEZE_COLOR = '#ec4899'; // magenta — BB-width squeeze highlight
const RSI_COLOR = '#22d3ee';     // cyan — RSI oscillator (bottom sub-band)
// Volume bars take the candle colours at half opacity rather than a colour of
// their own: they describe the same up/down day the candle above them does, and
// a third hue here would compete with the signal markers for attention.
const VOLUME_COLOR = '#26a69a';
// Lime marks a bar that clears the volume-thrust bar. Bright on the day the
// signal FIRES, dim while the same run continues — the recorder writes one
// emission per run, so drawing every heavy day alike would suggest several
// times more evidence than exists.
const THRUST_COLOR = '#a3e635';
const THRUST_DIM = 'rgba(163,230,53,0.35)';
const INDEX_VOLUME_NOTE = 'Shares traded across the index’s constituents each session, from NSE’s daily index-close file (Kite reports no volume for an index). Lime bars use the stock volume-thrust rule (2× the 20-day average on an up close), scored separately for indices from NSE’s archive — the badge in the legend is that record, counted by session because overlapping indices fire on the same days. A bar is judged only once its whole 20-day baseline has loaded. The ✓ on buys stays off here.';
const BB_PERIOD = 20;
const BB_MULT = 2;
const SQUEEZE_LOOKBACK = 30;     // "lowest in the last 30 days" window
const SQUEEZE_TOL = 1.05;        // within 5% of the 30-day low counts as squeezed

// Bollinger Bands: SMA(period) ± mult × population std-dev, over `closes`.
// Returns arrays aligned to `closes` (null during the warmup window).
function bollinger(closes, period = BB_PERIOD, mult = BB_MULT) {
  const upper = new Array(closes.length).fill(null);
  const middle = new Array(closes.length).fill(null);
  const lower = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += closes[j];
    const m = sum / period;
    let v = 0;
    for (let j = i - period + 1; j <= i; j++) v += (closes[j] - m) ** 2;
    const sd = Math.sqrt(v / period);
    middle[i] = m; upper[i] = m + mult * sd; lower[i] = m - mult * sd;
  }
  return { upper, middle, lower };
}

const barTimeStr = (b) => {
  const d = b.dateObj || new Date(b.date);
  return `${d.getFullYear()}-${(d.getMonth()+1).toString().padStart(2,'0')}-${d.getDate().toString().padStart(2,'0')}`;
};

const barTime = (b) => {
  const d = b.dateObj || new Date(b.date);
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
  };
};

// View = how much recent history to ZOOM to. Full 5Y is loaded up front so the
// Slow SMA stays warm even on a 1-month view; these only pan/zoom the time axis.
const VIEW_DAYS = { '1M': 30, '3M': 90, '6M': 180, '1Y': 365, '2Y': 730, '3Y': 1095, '4Y': 1460, '5Y': null };

// The periods the backend registry scores. The sliders can move off them, and
// when they do the markers stop being the rule anything has a record for.
const SCORED_FAST = 10;
const SCORED_SLOW = 50;

// `market` is the market this chart is SHOWING. signal_emissions is built from
// nse_bhavcopy and scored against NIFTY, so off 'IN' the badges below say so
// rather than lending Indian numbers to a US symbol.
function SignalChart({ token, symbol, fetchUrl, market = 'IN' }) {
  const [view, setView] = useState('1Y');
  const [bars, setBars] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Reactive controls
  const [fastPeriod, setFastPeriod] = useState(10);
  const [slowPeriod, setSlowPeriod] = useState(50);
  const [strict, setStrict] = useState(false);
  const [showBB, setShowBB] = useState(false);
  const [showRSI, setShowRSI] = useState(true);
  const [showVolume, setShowVolume] = useState(true);
  const [hoverRsi, setHoverRsi] = useState(null); // RSI under the crosshair
  const [hoverRvol, setHoverRvol] = useState(null); // relative volume under the crosshair
  const [indexVol, setIndexVol] = useState(null);   // NSE index volume payload, indices only

  const [measurement, setMeasurement] = useState({ active: false, start: null });
  const measurementRef = useRef(null);
  const containerRef = useRef(null);
  const chartRef = useRef(null);
  const candleRef = useRef(null);
  const fastRef = useRef(null);
  const slowRef = useRef(null);
  const bbUpperRef = useRef(null);
  const bbMiddleRef = useRef(null);
  const bbLowerRef = useRef(null);
  const bbUpperSqRef = useRef(null);
  const bbLowerSqRef = useRef(null);
  const volumeRef = useRef(null);
  const rsiArrRef = useRef([]); // latest RSI series, read by the crosshair handler
  const volRatioArrRef = useRef([]); // latest relative-volume series, same reason
  const rsiContainerRef = useRef(null); // separate RSI sub-pane (own 0–100 axis)
  const rsiChartRef = useRef(null);
  const tooltipRef = useRef(null);
  const signalByTimeRef = useRef(new Map()); // time -> signal, read by the crosshair handler

  // Fetch a deep OHLCV history ONCE (5Y) so the moving averages are warm at any
  // zoom level. The view buttons only change the visible range, not the data.
  useEffect(() => {
    if (!token || token === '0') { setLoading(false); setError('Live token required for the candlestick chart.'); return; }
    const controller = new AbortController();
    setLoading(true); setError(null);
    (async () => {
      try {
        const res = await fetchWithAbort(fetchUrl || `/api/historical/${token}?tf=5Y`, { signal: controller.signal });
        const json = await res.json();
        if (json?.content?.[0]?.text) {
          const parsed = JSON.parse(json.content[0].text);
          if (Array.isArray(parsed)) {
            // lightweight-charts setData() throws on out-of-order or duplicate
            // timestamps — which silently leaves an empty chart with no axis. So
            // drop unparseable dates, sort ascending, and collapse same-day dupes.
            const mapped = parsed
              .filter(c => c.open != null && c.close != null)
              .map(c => ({ dateObj: new Date(c.date), open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume }))
              .filter(b => !Number.isNaN(b.dateObj.getTime()))
              .sort((a, b) => a.dateObj - b.dateObj);
            const clean = [];
            for (const b of mapped) {
              const prev = clean[clean.length - 1];
              if (prev && barTimeStr(prev) === barTimeStr(b)) {
                clean[clean.length - 1] = b; // same day — keep the later candle
              } else clean.push(b);
            }
            if (clean.length === 0) setError('No price data for this instrument.');
            else setBars(clean);
          } else setError('Unexpected data format.');
        } else setError(json?.error || 'No data.');
      } catch (e) {
        if (e.name !== 'AbortError') setError('Failed to load price data.');
      } finally {
        setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [token, fetchUrl]);

  // Recompute the engine output whenever bars or the control params change.
  const engine = useMemo(
    () => (bars.length ? generateSignals(bars, fastPeriod, slowPeriod) : { fast: [], slow: [], mid: [], rsi: [], signals: [], nearMisses: [], deadCatBounces: [] }),
    [bars, fastPeriod, slowPeriod]
  );

  // Relative volume and the thrust markers. The maths lives in ../lib/volumeThrust
  // and mirrors the `volume_thrust` detector in backend/signals/registry.js, so
  // the bars highlighted here are exactly the ones the scorecard has rows for.
  const volume = useMemo(() => volumeStats(bars), [bars]);

  // An index's candles carry no volume (Kite reports 0), so its volume comes
  // from NSE's daily index-close archive instead — see backend/indexVolume.js.
  // It is kept OUT of `bars`: everything that reads bars[i].volume — the ✓ on
  // buys and the volume_thrust badge — stays empty on an index, because those
  // records are measured on stocks' own volume. The lime bars and the relative
  // volume readout come from `indexThrust` instead: the same rule, registered
  // and scored separately as `index_volume_thrust` (backend/signals/
  // indexThrust.js), so an index's heavy days carry their own record rather
  // than borrowing the stocks'.
  useEffect(() => {
    if (!wantsIndexVolume({ bars, market, symbol })) { setIndexVol(null); return undefined; }
    const controller = new AbortController();
    let timer = null, polls = 0;
    const load = async () => {
      try {
        const res = await fetchWithAbort(indexVolumeUrl(symbol), { signal: controller.signal });
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
        setIndexVol(json);
        // Older years are fetched in the background; ask again while they
        // are — but not while NSE is refusing requests, when nothing moves.
        if (json.pending > 0 && !json.blockedUntil && ++polls < INDEX_VOLUME_MAX_POLLS) timer = setTimeout(load, INDEX_VOLUME_POLL_MS);
      } catch (e) {
        if (e.name !== 'AbortError') setIndexVol(prev => prev || { failed: true, series: [], pending: 0 });
      }
    };
    load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [bars, market, symbol]);
  const indexVolume = useMemo(() => (indexVol ? alignIndexVolume(bars, indexVol.series, barTimeStr) : []), [bars, indexVol]);
  const tradedVolume = hasTradedVolume(bars);
  const hasIndexVolume = !tradedVolume && indexVolume.some(v => v > 0);
  const volumeAvailable = tradedVolume || hasIndexVolume;
  const indexThrust = useMemo(() => (hasIndexVolume ? indexVolumeStats(bars, indexVolume) : null), [bars, indexVolume, hasIndexVolume]);
  // Whichever volume the pane is drawing: the readout and the crosshair read it.
  const rvolStats = indexThrust || volume;

  // Volume confirmation for each Buy: a thrust on the cross bar or within the
  // CONFIRM_WINDOW sessions before it — the question `ma_cross_volume` asks, so
  // the marker and the badge beside it describe one rule.
  //
  // Confirmation is ATTACHED to the buys, never used to drop them. The dead-cat
  // guard set that precedent in this chart: a signal the engine distrusts is
  // drawn differently and counted apart, not hidden. Hiding it would make the
  // filter unfalsifiable on screen — the firings it would discard are exactly
  // the ones that decide whether it is worth having.
  const confirmation = useMemo(() => {
    const map = new Map();
    for (const sig of engine.signals) {
      if (sig.type !== 'buy' || sig.deadCat) continue;
      const at = confirmedAt(volume, sig.index);
      map.set(sig.index, {
        confirmed: at >= 0,
        barsAgo: at >= 0 ? sig.index - at : null,
        ratio: at >= 0 ? volume.ratio[at] : volume.ratio[sig.index],
      });
    }
    return map;
  }, [engine, volume]);

  // Bollinger Bands recompute only when the price series changes (fixed 20, 2).
  const bb = useMemo(
    () => (bars.length ? bollinger(bars.map(b => b.close)) : { upper: [], middle: [], lower: [] }),
    [bars]
  );

  // Bollinger Bandwidth = (Upper − Lower) ÷ Middle × 100. A "squeeze" is when
  // bandwidth sits at (or within 5% of) its lowest level over the last 30 bars —
  // statistically a precursor to a volatility breakout. `mask[i]` flags squeezed
  // bars so the chart can recolor those band segments.
  const squeeze = useMemo(() => {
    const n = bars.length;
    const bbw = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      if (bb.middle[i] != null && bb.middle[i] !== 0) bbw[i] = ((bb.upper[i] - bb.lower[i]) / bb.middle[i]) * 100;
    }
    const mask = new Array(n).fill(false);
    for (let i = 0; i < n; i++) {
      if (bbw[i] == null) continue;
      let mn = Infinity;
      for (let j = Math.max(0, i - SQUEEZE_LOOKBACK + 1); j <= i; j++) if (bbw[j] != null) mn = Math.min(mn, bbw[j]);
      if (mn !== Infinity && bbw[i] <= mn * SQUEEZE_TOL) mask[i] = true;
    }
    let current = null, isSqueezeNow = false;
    for (let i = n - 1; i >= 0; i--) { if (bbw[i] != null) { current = bbw[i]; isSqueezeNow = mask[i]; break; } }
    return { bbw, mask, current, isSqueezeNow };
  }, [bb, bars]);

  // Only the signals inside the zoomed window. The chart loads 5Y so the SMAs
  // stay warm, but markers (and the counts) must be scoped to what's on screen —
  // otherwise old low-price signals from years ago render clamped at the bottom
  // edge and the tally won't match the view.
  const clipToView = useCallback((list) => {
    if (bars.length === 0) return [];
    const days = VIEW_DAYS[view];
    if (!days) return list;
    const lastTime = (bars[bars.length - 1].dateObj || new Date(bars[bars.length - 1].date)).getTime();
    const fromT = lastTime - days * 86400000;
    return list.filter(s => (s.bar.dateObj || new Date(s.bar.date)).getTime() >= fromT);
  }, [view, bars]);

  const visibleSignals = useMemo(() => clipToView(engine.signals), [engine, clipToView]);
  // Crosses the RSI gate rejected. Same clipping as the signals so the tally
  // and the markers describe the same window.
  const visibleNearMisses = useMemo(() => clipToView(engine.nearMisses || []), [engine, clipToView]);
  // Bounce days from the standalone dead-cat rule. Clipped the same way, and
  // independent of the SMA sliders — the rule uses neither moving average — so
  // unlike the cross markers these stay scored whatever the sliders say.
  const visibleBounces = useMemo(() => clipToView(engine.deadCatBounces || []), [engine, clipToView]);

  // Create the chart once per bars set (timeframe change). Sets candle data,
  // resize observer, and the crosshair tooltip handler.
  useEffect(() => {
    if (!containerRef.current || bars.length === 0) return;

    const el = containerRef.current;
    const chart = createChart(el, {
      width: el.clientWidth,
      height: el.clientHeight,
      layout: { background: { color: BG }, textColor: '#c3cce0', fontSize: 12 },
      grid: { vertLines: { color: GRID }, horzLines: { color: GRID } },
      crosshair: { mode: 0 },
      // Leave head-room top & bottom so aboveBar / belowBar markers (the S/B
      // arrows) always have space to render and never clip at the chart edge.
      // Pin the axis width so this plot area matches the RSI pane's exactly —
      // otherwise the wider price labels (4-digit) make this plot narrower than
      // the RSI plot (0–100), drifting the two timelines apart toward the right.
      rightPriceScale: { borderColor: GRID, scaleMargins: { top: 0.12, bottom: 0.18 }, minimumWidth: 72 },
      timeScale: { borderColor: GRID, rightOffset: 6 },
    });
    const candle = chart.addCandlestickSeries({
      upColor: '#26a69a', downColor: '#ef5350', borderVisible: false,
      wickUpColor: '#26a69a', wickDownColor: '#ef5350',
    });
    // setData throws on bad time ordering — surface a clear error rather than
    // leaving a silent empty chart (no candles, no x-axis).
    try {
      candle.setData(bars.map(b => ({ time: barTime(b), open: b.open, high: b.high, low: b.low, close: b.close })));
    } catch {
      chart.remove();
      setError('Could not render price data for this instrument.');
      return;
    }

    // Bollinger band lines (added first so the SMAs + markers draw on top).
    // Middle band is the SMA(20) basis — dashed to distinguish it from the
    // crossover SMAs. Data is pushed (or cleared) by the toggle effect below.
    const bandOpts = { color: BB_COLOR, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
    const bbUpper = chart.addLineSeries(bandOpts);
    const bbLower = chart.addLineSeries(bandOpts);
    const bbMiddle = chart.addLineSeries({ ...bandOpts, lineStyle: 2 /* dashed */, color: 'rgba(167,139,250,0.6)' });
    // Squeeze overlay: same band coordinates, drawn thicker in magenta but only
    // on bars where bandwidth is at its 30-day low — so the band "lights up"
    // exactly where volatility is compressed.
    const sqOpts = { color: SQUEEZE_COLOR, lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
    const bbUpperSq = chart.addLineSeries(sqOpts);
    const bbLowerSq = chart.addLineSeries(sqOpts);

    const fast = chart.addLineSeries({ color: FAST_COLOR, lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
    const slow = chart.addLineSeries({ color: SLOW_COLOR, lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });

    // Volume shares the candle pane as an overlay rather than taking a pane of
    // its own, because the question it answers here is "did this signal come on
    // conviction?" — which is read against the bar directly above it. An empty
    // priceScaleId gives it a private scale, so volume in millions never
    // rescales the price axis; the scale margins pin it to the bottom ~15%.
    const volume = chart.addHistogramSeries({
      priceFormat: { type: 'volume' },
      priceScaleId: '',
      lastValueVisible: false,
      priceLineVisible: false,
    });
    volume.priceScale().applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });

    // RSI is rendered in a SEPARATE synced pane below (own 0–100 axis), so its
    // crosshair shows RSI values — not the price scale. See the showRSI effect.

    chart.timeScale().fitContent();

    // Crosshair tooltip — show the signal explanation when hovering its bar.
    chart.subscribeCrosshairMove((param) => {
      // Live RSI readout follows the crosshair. Primary source: param.logical
      // (the bar index under the cursor) → RSI array, which is robust and
      // scale-independent. Fallback: the series data at the crosshair time.
      // Done first, before the signal-tooltip early-returns, so it updates
      // everywhere on the chart.
      let rsiVal = null;
      const arr = rsiArrRef.current;
      if (param.logical != null && arr) {
        const idx = Math.round(param.logical);
        if (idx >= 0 && idx < arr.length) rsiVal = arr[idx];
      }
      setHoverRsi(param.point && rsiVal != null ? rsiVal : null);

      // Same trick for relative volume, so the control-panel readout follows
      // the cursor rather than only reporting the last bar.
      let rvolVal = null;
      const varr = volRatioArrRef.current;
      if (param.logical != null && varr) {
        const idx = Math.round(param.logical);
        if (idx >= 0 && idx < varr.length) rvolVal = varr[idx];
      }
      setHoverRvol(param.point && rvolVal != null ? rvolVal : null);

      const tip = tooltipRef.current;
      if (!tip) return;
      if (measurementRef.current?.isActive()) { tip.style.display = 'none'; return; }
      const sig = param.time != null ? signalByTimeRef.current.get(param.time) : null;
      if (!sig || !param.point) { tip.style.display = 'none'; return; }
      if (sig.type === 'buy' && sig.deadCat) {
        tip.innerHTML = `<strong style="color:${DEADCAT_COLOR}">Dead Cat Bounce — buy ignored</strong><br/>`
          + `Golden cross fired below the ${BB_PERIOD}-bar middle band (₹${sig.mid.toFixed(1)}) after a sharp drop.<br/>`
          + `Likely a failed bounce in a downtrend.`;
        tip.style.display = 'block';
        const cwd = containerRef.current.clientWidth;
        tip.style.left = `${Math.min(Math.max(param.point.x + 14, 8), cwd - 190)}px`;
        tip.style.top = `${Math.max(param.point.y - 10, 8)}px`;
        return;
      }
      // A bounce day names the two facts that made it one, because "dc" on a
      // green candle is otherwise indistinguishable from the chart disagreeing
      // with the day's move for no stated reason.
      if (sig.type === 'dead-cat-bounce') {
        tip.innerHTML = `<strong style="color:${DEADCAT_COLOR}">Dead-cat bounce — first up day</strong><br/>`
          + `An up day while still ${sig.dropPct.toFixed(1)}% below the ${DROP_LOOKBACK}-bar peak,<br/>`
          + `and under the ${BB_PERIOD}-bar mean (${sig.mid.toFixed(1)}).<br/>`
          + `A bearish read: the rule claims this rally fades.`;
        tip.style.display = 'block';
        const cwb = containerRef.current.clientWidth;
        tip.style.left = `${Math.min(Math.max(param.point.x + 14, 8), cwb - 190)}px`;
        tip.style.top = `${Math.max(param.point.y - 10, 8)}px`;
        return;
      }
      // The whole reason near-misses are drawn: name the gate that rejected it
      // and the exact figure that failed, so a crossing with no buy on it stops
      // being indistinguishable from no crossing at all.
      if (sig.type === 'near-miss') {
        tip.innerHTML = `<strong style="color:${NEARMISS_COLOR}">Golden cross — no buy</strong><br/>`
          + `Fast MA (${sig.fastPeriod}) crossed above Slow MA (${sig.slowPeriod}), but<br/>`
          + `RSI was ${sig.rsi.toFixed(1)} — the rule needs it above 50 on the same bar.`;
        tip.style.display = 'block';
        const cwn = containerRef.current.clientWidth;
        tip.style.left = `${Math.min(Math.max(param.point.x + 14, 8), cwn - 190)}px`;
        tip.style.top = `${Math.max(param.point.y - 10, 8)}px`;
        return;
      }
      const verb = sig.type === 'buy' ? 'Buy' : 'Sell';
      const dir = sig.type === 'buy' ? 'crossed above' : 'crossed below';
      // The unconfirmed case is spelled out rather than left blank: an absent
      // line reads as "nothing to report", and the absence of volume behind a
      // cross IS the report.
      const volLine = !sig.vol ? ''
        : sig.vol.confirmed
          ? `<br/><span style="color:${THRUST_COLOR}">✓ Volume ${sig.vol.ratio?.toFixed(2)}× the ${AVG_PERIOD}d average${sig.vol.barsAgo ? `, ${sig.vol.barsAgo} session${sig.vol.barsAgo > 1 ? 's' : ''} earlier` : ' on the cross bar'}</span>`
          : `<br/><span style="opacity:0.75">No volume thrust in the ${CONFIRM_WINDOW} sessions before this cross${sig.vol.ratio != null ? ` (${sig.vol.ratio.toFixed(2)}× on the day)` : ''}</span>`;
      tip.innerHTML = `<strong style="color:${sig.type === 'buy' ? BUY_COLOR : SELL_COLOR}">${verb} Signal Triggered</strong><br/>`
        + `Fast MA (${sig.fastPeriod}) ${dir} Slow MA (${sig.slowPeriod})<br/>`
        + `RSI at ${sig.rsi.toFixed(1)}`
        + volLine;
      tip.style.display = 'block';
      const cw = containerRef.current.clientWidth;
      const left = Math.min(Math.max(param.point.x + 14, 8), cw - 190);
      tip.style.left = `${left}px`;
      tip.style.top = `${Math.max(param.point.y - 10, 8)}px`;
    });

    chartRef.current = chart;
    candleRef.current = candle;
    fastRef.current = fast;
    slowRef.current = slow;
    bbUpperRef.current = bbUpper;
    bbMiddleRef.current = bbMiddle;
    bbLowerRef.current = bbLower;
    bbUpperSqRef.current = bbUpperSq;
    bbLowerSqRef.current = bbLowerSq;
    volumeRef.current = volume;
    const measure = createPriceMeasurement(chart, candle, el, setMeasurement);
    measurementRef.current = measure;

    // Keep the chart sized to its container (explicit, so the time axis always
    // gets its full height and the date labels aren't clipped at the bottom).
    const ro = new ResizeObserver(() => {
      if (containerRef.current) chart.applyOptions({ width: containerRef.current.clientWidth, height: containerRef.current.clientHeight });
    });
    ro.observe(el);

    return () => { ro.disconnect(); measure.dispose(); measurementRef.current = null; chart.remove(); chartRef.current = null; };
  }, [bars]);

  // Push the SMA overlay lines whenever the engine recomputes (e.g. slider drag).
  useEffect(() => {
    if (!fastRef.current || bars.length === 0) return;
    const toLine = (arr) => bars.map((b, i) => (arr[i] == null ? null : { time: barTime(b), value: arr[i] })).filter(Boolean);
    fastRef.current.setData(toLine(engine.fast));
    slowRef.current.setData(toLine(engine.slow));
  }, [engine, bars]);

  // Push (or clear) the Bollinger band lines on toggle / recompute.
  useEffect(() => {
    if (!bbUpperRef.current || bars.length === 0) return;
    const toLine = (arr) => bars.map((b, i) => (arr[i] == null ? null : { time: barTime(b), value: arr[i] })).filter(Boolean);
    // Gapped: a value only on squeezed bars, whitespace ({time}) elsewhere so the
    // magenta overlay draws disconnected segments exactly over the squeeze runs.
    const toGapped = (arr) => bars.map((b, i) => (squeeze.mask[i] && arr[i] != null ? { time: barTime(b), value: arr[i] } : { time: barTime(b) }));
    if (showBB) {
      bbUpperRef.current.setData(toLine(bb.upper));
      bbMiddleRef.current.setData(toLine(bb.middle));
      bbLowerRef.current.setData(toLine(bb.lower));
      bbUpperSqRef.current.setData(toGapped(bb.upper));
      bbLowerSqRef.current.setData(toGapped(bb.lower));
    } else {
      bbUpperRef.current.setData([]);
      bbMiddleRef.current.setData([]);
      bbLowerRef.current.setData([]);
      bbUpperSqRef.current.setData([]);
      bbLowerSqRef.current.setData([]);
    }
  }, [bb, squeeze, showBB, bars]);

  useEffect(() => { volRatioArrRef.current = rvolStats.ratio; }, [rvolStats]);

  // Push (or clear) the volume histogram on toggle / reload.
  //
  // Bars are coloured by the day's own direction (close vs open), matching the
  // candles above them, so a heavy red bar reads as heavy selling at a glance —
  // EXCEPT where the bar clears the volume-thrust threshold, which takes lime.
  //
  // The two comparisons deliberately differ: the teal/red split is close vs
  // OPEN, matching the candle body drawn above it, while a thrust is close vs
  // the PREVIOUS close, because that is what the recorded signal means by "an
  // up day". Aligning them by changing the detector would silently redefine a
  // signal that already has rows in signal_emissions.
  // An index has no traded volume — Kite reports 0 on every bar of NIFTY 50 —
  // and hasTradedVolume keeps the series empty there rather than drawing a flat
  // line along the axis, which would read as "nothing traded". Where NSE's
  // index volume has arrived it is drawn instead, coloured the same way from
  // `indexThrust`, and a day the archive lacks is a gap rather than a zero.
  useEffect(() => {
    if (!volumeRef.current) return;
    if (showVolume && hasIndexVolume && indexThrust) {
      volumeRef.current.setData(bars.map((b, i) => (indexVolume[i] > 0
        ? {
          time: barTime(b),
          value: indexVolume[i],
          color: indexThrust.thrust[i] ? THRUST_COLOR
            : indexThrust.elevated[i] ? THRUST_DIM
            : b.close >= b.open ? 'rgba(38,166,154,0.5)' : 'rgba(239,83,80,0.5)',
        }
        : { time: barTime(b) })));
      return;
    }
    if (!showVolume || !hasTradedVolume(bars)) {
      volumeRef.current.setData([]);
      return;
    }
    volumeRef.current.setData(bars.map((b, i) => ({
      time: barTime(b),
      value: b.volume,
      color: volume.thrust[i] ? THRUST_COLOR
        : volume.elevated[i] ? THRUST_DIM
        : b.close >= b.open ? 'rgba(38,166,154,0.5)' : 'rgba(239,83,80,0.5)',
    })));
  }, [bars, showVolume, volume, hasIndexVolume, indexVolume, indexThrust]);

  // RSI sub-band: push the oscillator and split the price scale so the bottom
  // ~22% is reserved for it; when off, give the candles the full height back.
  // Keep the crosshair handler's RSI source fresh for the control-panel readout.
  useEffect(() => { rsiArrRef.current = engine.rsi; }, [engine]);

  // RSI sub-pane: a SEPARATE lightweight-charts instance below the price chart,
  // with its own 0–100 axis, time-synced to the main chart. This is what makes
  // hovering the RSI show RSI values (not the price scale). Built/torn down on
  // the showRSI toggle (and rebuilt when the price chart rebuilds on `bars`).
  useEffect(() => {
    if (!showRSI || !rsiContainerRef.current || !chartRef.current || bars.length === 0) return;
    const main = chartRef.current;
    const el = rsiContainerRef.current;
    const rsiChart = createChart(el, {
      width: el.clientWidth, height: el.clientHeight,
      layout: { background: { color: BG }, textColor: '#c3cce0', fontSize: 12 },
      grid: { vertLines: { color: GRID }, horzLines: { color: GRID } },
      crosshair: { mode: 0 },
      // 0–100 axis pinned via autoscaleInfoProvider below; show RSI labels right.
      rightPriceScale: { borderColor: GRID, scaleMargins: { top: 0.12, bottom: 0.12 }, minimumWidth: 72 }, // match the price pane's axis width so the plots align
      timeScale: { borderColor: GRID, visible: false, rightOffset: 6 }, // dates live on the price chart above
    });
    const s = rsiChart.addLineSeries({
      color: RSI_COLOR, lineWidth: 1.5, priceLineVisible: false, lastValueVisible: true,
      autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }),
    });
    // Keep EVERY bar — whitespace ({time} only) during the RSI warmup — so the
    // RSI chart's time axis is identical to the price chart's. The two panes sync
    // by logical index, which only aligns to the same dates when both series span
    // the same bars; dropping the warmup here would shift RSI ~14 bars sideways.
    s.setData(bars.map((b, i) => (engine.rsi[i] == null ? { time: barTime(b) } : { time: barTime(b), value: engine.rsi[i] })));
    s.createPriceLine({ price: 50, color: 'rgba(148,163,184,0.6)', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '50' });
    s.createPriceLine({ price: 70, color: 'rgba(239,68,68,0.4)', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '70' });
    s.createPriceLine({ price: 30, color: 'rgba(16,185,129,0.4)', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '30' });
    rsiChartRef.current = rsiChart;

    // Two-way time-axis sync (pan/zoom together), guarded against feedback loops.
    let syncing = false;
    const onMain = (r) => { if (syncing || !r) return; syncing = true; try { rsiChart.timeScale().setVisibleLogicalRange(r); } finally { syncing = false; } };
    const onRsi = (r) => { if (syncing || !r) return; syncing = true; try { main.timeScale().setVisibleLogicalRange(r); } finally { syncing = false; } };
    main.timeScale().subscribeVisibleLogicalRangeChange(onMain);
    rsiChart.timeScale().subscribeVisibleLogicalRangeChange(onRsi);
    const lr = main.timeScale().getVisibleLogicalRange();
    if (lr) rsiChart.timeScale().setVisibleLogicalRange(lr);

    const ro = new ResizeObserver(() => { if (rsiContainerRef.current) rsiChart.applyOptions({ width: rsiContainerRef.current.clientWidth, height: rsiContainerRef.current.clientHeight }); });
    ro.observe(el);

    return () => {
      ro.disconnect();
      main.timeScale().unsubscribeVisibleLogicalRangeChange(onMain);
      rsiChart.timeScale().unsubscribeVisibleLogicalRangeChange(onRsi);
      rsiChart.remove();
      rsiChartRef.current = null;
    };
  }, [showRSI, bars, engine]);

  // Push the Buy/Sell markers (scoped to the visible window). Hot path on slider
  // drag and view change — only setMarkers, no chart rebuild.
  useEffect(() => {
    if (!candleRef.current || bars.length === 0) return;
    const map = new Map();
    // Rejected crosses first so a near-miss and a real signal on the same bar
    // (impossible today, but the sort below is by time either way) cannot let
    // the near-miss overwrite the signal in the tooltip map.
    const nearMissMarkers = visibleNearMisses.map((s) => {
      const time = barTime(s.bar);
      if (!map.has(time)) map.set(time, { ...s, vol: null });
      return { time, position: 'belowBar', color: NEARMISS_COLOR, shape: 'circle', text: '✕' };
    });
    // Bounce days go ABOVE the bar, so a bar that is both a bounce day and a
    // vetoed cross carries both marks instead of one hiding the other. The
    // tooltip is claimed only if nothing else wants the bar: a crossover is the
    // rarer and more specific event, so it wins the hover.
    const bounceMarkers = visibleBounces.map((s) => {
      const time = barTime(s.bar);
      if (!map.has(time)) map.set(time, { ...s, vol: null });
      return { time, position: 'aboveBar', color: BOUNCE_COLOR, shape: 'circle', text: 'dc' };
    });
    const markers = visibleSignals.map((s) => {
      const time = barTime(s.bar);
      map.set(time, { ...s, vol: confirmation.get(s.index) || null });
      // Dead-cat-bounce buys are flagged, not acted on: amber circle below the
      // bar instead of a green buy arrow.
      if (s.type === 'buy' && s.deadCat) {
        return { time, position: 'belowBar', color: DEADCAT_COLOR, shape: 'circle', text: 'DC' };
      }
      const buy = s.type === 'buy';
      // A buy with volume behind it gets a tick — one more fact on the same
      // marker, not a different shape and not a hidden sibling.
      const tick = buy && confirmation.get(s.index)?.confirmed ? '✓' : '';
      return {
        time,
        position: buy ? 'belowBar' : 'aboveBar',
        color: buy ? BUY_COLOR : SELL_COLOR,
        shape: buy ? 'arrowUp' : 'arrowDown',
        text: strict ? (buy ? `Long${tick}` : 'Short') : (buy ? `B${tick}` : 'S'),
      };
    });
    signalByTimeRef.current = map;
    // lightweight-charts requires markers in ascending time order and renders
    // nothing at all if they are not, so the two lists are merged and sorted
    // rather than concatenated.
    const key = (m) => m.time.year * 10000 + m.time.month * 100 + m.time.day;
    candleRef.current.setMarkers([...markers, ...nearMissMarkers, ...bounceMarkers].sort((a, b) => key(a) - key(b)));
  }, [visibleSignals, visibleNearMisses, visibleBounces, strict, bars, confirmation]);

  // Zoom the time axis to the chosen view (runs after chart creation since both
  // depend on `bars`, and on its own when the view button changes).
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || bars.length === 0) return;
    const ts = chart.timeScale();
    const days = VIEW_DAYS[view];
    if (!days) { ts.fitContent(); return; }
    
    const lastObj = bars[bars.length - 1].dateObj || new Date(bars[bars.length - 1].date);
    const targetTime = lastObj.getTime() - days * 86400000;
    
    // Find the closest valid bar >= targetTime
    let fromBar = bars[0];
    for (let i = 0; i < bars.length; i++) {
      if ((bars[i].dateObj || new Date(bars[i].date)).getTime() >= targetTime) {
        fromBar = bars[i];
        break;
      }
    }
    
    const to = barTime(bars[bars.length - 1]);
    const from = barTime(fromBar);
    
    try {
      ts.setVisibleRange({ from, to });
    } catch {
      ts.fitContent(); // Fallback if setVisibleRange fails (e.g. invalid TimeRange)
    }
  }, [view, bars]);

  // Dead-cat buys are excluded from the actionable buy tally and counted apart.
  const buyCount = visibleSignals.filter(s => s.type === 'buy' && !s.deadCat).length;
  const sellCount = visibleSignals.filter(s => s.type === 'sell').length;
  const deadCatCount = visibleSignals.filter(s => s.type === 'buy' && s.deadCat).length;
  const nearMissCount = visibleNearMisses.length;
  const bounceCount = visibleBounces.length;
  // RSI readout — the crosshair value when hovering, else the latest bar.
  // >70 overbought (red), <30 oversold (green).
  let latestRsi = null;
  for (let i = engine.rsi.length - 1; i >= 0; i--) { if (engine.rsi[i] != null) { latestRsi = engine.rsi[i]; break; } }
  const displayRsi = hoverRsi != null ? hoverRsi : latestRsi;
  const rsiReadoutColor = displayRsi == null ? 'var(--text-secondary)' : displayRsi >= 70 ? '#ef4444' : displayRsi <= 30 ? '#10b981' : 'var(--text-secondary)';
  const confirmedBuys = visibleSignals.filter(s => s.type === 'buy' && !s.deadCat && confirmation.get(s.index)?.confirmed).length;
  // Relative volume — the crosshair value when hovering, else the last bar with
  // a warm baseline. Coloured only once it clears the threshold, so "1.4×" does
  // not read as a signal.
  let latestRvol = null;
  for (let i = rvolStats.ratio.length - 1; i >= 0; i--) { if (rvolStats.ratio[i] != null) { latestRvol = rvolStats.ratio[i]; break; } }
  const displayRvol = hoverRvol != null ? hoverRvol : latestRvol;
  const rvolReadoutColor = displayRvol != null && displayRvol >= THRUST_MULT ? THRUST_COLOR : 'var(--text-secondary)';
  const atScoredSettings = fastPeriod === SCORED_FAST && slowPeriod === SCORED_SLOW;
  const sliderStyle = { accentColor: FAST_COLOR, cursor: 'pointer', width: '150px' };
  const capStyle = { fontSize: '0.72rem', color: 'var(--text-secondary)' };

  return (
    <section className="glass-panel" style={{ marginTop: '1rem', padding: '1.25rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem', flexWrap: 'wrap', gap: '0.5rem' }}>
        <div>
          <h2 style={{ margin: 0 }}>Signal Engine</h2>
          <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
            MA crossover + RSI momentum · {symbol}
          </span>
        </div>
        <div style={{ display: 'flex', gap: '0.4rem' }}>
          {['1M', '3M', '6M', '1Y', '2Y', '3Y', '4Y', '5Y'].map(t => (
            <button key={t} onClick={() => setView(t)} title="Zoom the view (5Y of history is always loaded so the SMAs stay accurate)" style={{
              padding: '0.3rem 0.7rem', borderRadius: '4px', fontSize: '0.75rem', cursor: 'pointer',
              border: `1px solid ${view === t ? 'var(--accent)' : 'var(--border)'}`,
              background: view === t ? 'rgba(56,189,248,0.12)' : 'transparent',
              color: view === t ? 'var(--accent)' : 'var(--text-secondary)', fontWeight: view === t ? 700 : 400,
            }}>{t}</button>
          ))}
        </div>
      </div>

      {/* Control panel */}
      <div className="glass-panel" style={{ display: 'flex', gap: '1.75rem', alignItems: 'center', flexWrap: 'wrap', padding: '0.85rem 1.1rem', marginBottom: '0.75rem' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
          <span style={capStyle}><span style={{ color: FAST_COLOR }}>━</span> Fast SMA: <strong style={{ color: 'var(--accent)' }}>{fastPeriod}</strong></span>
          <input type="range" min="5" max="50" step="1" value={fastPeriod} onChange={e => setFastPeriod(Math.min(+e.target.value, slowPeriod - 1))} style={sliderStyle} />
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
          <span style={capStyle}><span style={{ color: SLOW_COLOR }}>━</span> Slow SMA: <strong style={{ color: 'var(--accent)' }}>{slowPeriod}</strong></span>
          <input type="range" min="20" max="200" step="1" value={slowPeriod} onChange={e => setSlowPeriod(Math.max(+e.target.value, fastPeriod + 1))} style={{ ...sliderStyle, accentColor: SLOW_COLOR }} />
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
          <input type="checkbox" checked={strict} onChange={e => setStrict(e.target.checked)} style={{ accentColor: FAST_COLOR, cursor: 'pointer', width: '15px', height: '15px' }} />
          Strict Compliance Mode <span style={{ opacity: 0.7 }}>(B/S → Long/Short)</span>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
          <input type="checkbox" checked={showBB} onChange={e => setShowBB(e.target.checked)} style={{ accentColor: BB_COLOR, cursor: 'pointer', width: '15px', height: '15px' }} />
          <span style={{ color: BB_COLOR }}>━</span> Bollinger Bands <span style={{ opacity: 0.7 }}>({BB_PERIOD}, {BB_MULT})</span>
        </label>
        <label
          data-testid="volume-toggle"
          title={tradedVolume ? undefined : hasIndexVolume ? INDEX_VOLUME_NOTE : 'This instrument reports no traded volume — indices are calculated, not traded.'}
          style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: volumeAvailable ? 'pointer' : 'not-allowed', fontSize: '0.78rem', color: 'var(--text-secondary)', opacity: volumeAvailable ? 1 : 0.5 }}>
          <input type="checkbox" checked={showVolume && volumeAvailable} disabled={!volumeAvailable} onChange={e => setShowVolume(e.target.checked)} style={{ accentColor: VOLUME_COLOR, cursor: volumeAvailable ? 'pointer' : 'not-allowed', width: '15px', height: '15px' }} />
          <span style={{ color: VOLUME_COLOR }}>▮</span> Volume
          {hasIndexVolume && <span style={{ opacity: 0.8, cursor: 'help' }}>&nbsp;(NSE index — constituents&rsquo; shares{indexVol?.pending > 0 && !indexVol?.blockedUntil ? ', loading older years…' : ''})</span>}
          {!volumeAvailable && (
            <span style={{ opacity: 0.8 }} title={indexVol?.blockedUntil ? 'NSE’s archive is refusing requests for now; fetching resumes on its own later.' : undefined}>
              &nbsp;({indexVol?.blockedUntil && indexVol?.pending > 0 ? 'NSE archive busy — try later' : indexVol?.pending > 0 ? 'loading NSE index volume…' : 'none — index'})
            </span>
          )}
          {showVolume && volumeAvailable && displayRvol != null && (
            <strong style={{ color: rvolReadoutColor }} title={`Volume against its trailing ${AVG_PERIOD}-session average. ${THRUST_MULT}× or more on a close above the previous close is a volume thrust — the lime bars.${hasIndexVolume ? ' On an index it is scored separately — see the badge in the legend.' : ''}`}>
              &nbsp;{displayRvol.toFixed(2)}×
            </strong>
          )}
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
          <input type="checkbox" checked={showRSI} onChange={e => setShowRSI(e.target.checked)} style={{ accentColor: RSI_COLOR, cursor: 'pointer', width: '15px', height: '15px' }} />
          <span style={{ color: RSI_COLOR }}>━</span> RSI (14)
          {showRSI && displayRsi != null && <strong style={{ color: rsiReadoutColor }}>&nbsp;{displayRsi.toFixed(1)}</strong>}
        </label>
        {showBB && squeeze.current != null && (
          <span
            title={`Bollinger Bandwidth = (Upper − Lower) ÷ Middle. A ${SQUEEZE_LOOKBACK}-bar low (squeeze) marks compressed volatility. It says nothing about direction, and a squeeze has not been followed by outperformance in this app\u2019s data — its record is on the Track Record page as \u201cBollinger squeeze begins\u201d.`}
            style={{
              fontSize: '0.76rem', fontWeight: 700, padding: '0.25rem 0.65rem', borderRadius: '6px', whiteSpace: 'nowrap',
              color: squeeze.isSqueezeNow ? '#0f172a' : 'var(--text-secondary)',
              background: squeeze.isSqueezeNow ? SQUEEZE_COLOR : 'transparent',
              border: `1px solid ${squeeze.isSqueezeNow ? SQUEEZE_COLOR : 'var(--border)'}`,
            }}
          >
            Bandwidth: {squeeze.current.toFixed(1)}%{squeeze.isSqueezeNow ? ` · ⚠ Squeeze (${SQUEEZE_LOOKBACK}-day low) — breakout likely` : ''}
          </span>
        )}
        <span style={{ marginLeft: 'auto', fontSize: '0.78rem', fontWeight: 700, display: 'flex', gap: '0.75rem' }}>
          <span style={{ color: BUY_COLOR }}>
            ▲ {buyCount} buy
            {hasTradedVolume(bars) && buyCount > 0 && (
              <span style={{ color: THRUST_COLOR, fontWeight: 600 }} title={`${confirmedBuys} of ${buyCount} had a volume thrust on the cross bar or within the previous ${CONFIRM_WINDOW} sessions.`}>
                {' '}({confirmedBuys}✓)
              </span>
            )}
          </span>
          <span style={{ color: SELL_COLOR }}>▼ {sellCount} sell</span>
          {deadCatCount > 0 && <span style={{ color: DEADCAT_COLOR }} title="Golden-cross buys ignored as likely dead-cat bounces (below the 20-bar middle band after a sharp drop)">⊘ {deadCatCount} dead-cat</span>}
          {bounceCount > 0 && <span style={{ color: BOUNCE_COLOR }} title={`Bounce days from the standalone dead-cat rule: the first up day while price is still 10% or more below its ${DROP_LOOKBACK}-bar peak and under the ${BB_PERIOD}-bar mean. No crossover involved, so this is counted and scored apart from the vetoed crosses.`}>⌃ {bounceCount} bounce-day</span>}
          {nearMissCount > 0 && <span style={{ color: NEARMISS_COLOR }} title="Golden crosses that did not become buys because RSI was at or below 50 on the crossing bar. Shown so a crossing with no marker on it is legible as a rejection rather than an oversight.">✕ {nearMissCount} no momentum</span>}
        </span>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem', marginBottom: '0.75rem', fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
        <button type="button" aria-pressed={measurement.active} disabled={loading || !!error || bars.length === 0} onClick={() => measurementRef.current?.toggle()} title="Measure the price and percentage change between two chart points" style={{ padding: '0.4rem 0.75rem', borderRadius: '5px', border: `1px solid ${measurement.active ? FAST_COLOR : 'var(--border)'}`, background: measurement.active ? 'rgba(56,189,248,0.15)' : 'transparent', color: measurement.active ? FAST_COLOR : 'var(--text-primary)', cursor: 'pointer', fontSize: '0.78rem' }}>
          📏 Measure price
        </button>
        {(measurement.active || measurement.start) && <button type="button" onClick={() => measurementRef.current?.clear()} style={{ border: 'none', background: 'transparent', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: '0.75rem' }}>Clear measurement</button>}
        <span role="status">{measurement.active ? (measurement.start ? 'Click the end point · Esc to cancel' : 'Click the start point · Esc to cancel') : measurement.end ? 'Drag either end to adjust · Measure price to start again · Esc to clear' : 'Select two points to measure price and % change'}</span>
      </div>

      {/* What the Buy markers are actually worth — the two halves side by side,
          because "volume-confirmed looks better" is only a claim until the
          unconfirmed half is on screen next to it. */}
      <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '0.7rem', fontSize: '0.72rem', color: 'var(--text-secondary)' }}>
        {atScoredSettings ? (
          <>
            <span>Golden-cross buys:</span>
            <SignalScore signal="ma_cross_up" label="all" market={market} />
            <SignalScore signal="ma_cross_volume" label="✓ volume-confirmed" market={market} />
            <SignalScore signal="ma_cross_quiet" label="✗ no volume behind it" market={market} />
            {hasTradedVolume(bars) && <SignalScore signal="volume_thrust" label="▮ volume thrust" market={market} />}
          </>
        ) : (
          <span>
            Markers are a custom {fastPeriod}/{slowPeriod} variant — the scored rule is {SCORED_FAST}/{SCORED_SLOW},
            so no track record applies to what is drawn here.
          </span>
        )}
      </div>

      {/* The dead cat's own record. Two badges, never one: the vetoed crosses
          and the standalone bounce days are different bars answering different
          questions, and a single number over both would describe neither. The
          bounce badge is outside the atScoredSettings gate because that rule
          reads no moving average the sliders can change. */}
      <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '0.7rem', fontSize: '0.72rem', color: 'var(--text-secondary)' }}>
        <span>Dead cat (bearish — a warning, so lagging the index is the claim holding):</span>
        <SignalScore signal="dead_cat_bounce" label="⌃ bounce day" market={market} />
        {atScoredSettings && <SignalScore signal="dead_cat_cross" label="⊘ vetoed cross" market={market} />}
      </div>

      {/* Price chart */}
      <div style={{ position: 'relative', height: '480px' }}>
        {loading ? (
          <div className="loader" style={{ position: 'absolute', top: '50%', left: '50%' }}></div>
        ) : error ? (
          <p className="negative" style={{ padding: '2rem', textAlign: 'center' }}>{error}</p>
        ) : (
          <>
            <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
            <PriceMeasurementOverlay measurement={measurement} />
            <div
              ref={tooltipRef}
              style={{
                display: 'none', position: 'absolute', zIndex: 5, pointerEvents: 'none',
                background: 'rgba(15,23,42,0.96)', border: '1px solid var(--border)', borderRadius: '6px',
                padding: '0.5rem 0.7rem', fontSize: '0.72rem', color: '#cbd5e1', lineHeight: 1.5,
                width: '180px', boxShadow: '0 6px 20px rgba(0,0,0,0.5)',
              }}
            />
          </>
        )}
      </div>

      {/* RSI sub-pane (own 0–100 axis, time-synced to the price chart above) */}
      {showRSI && !loading && !error && (
        <div style={{ height: '130px', marginTop: '2px' }}>
          <div ref={rsiContainerRef} style={{ width: '100%', height: '100%' }} />
        </div>
      )}
      <div style={{ marginTop: '0.6rem', fontSize: '0.72rem', color: 'var(--text-secondary)', display: 'flex', gap: '1.25rem', flexWrap: 'wrap' }}>
        <span><span style={{ color: BUY_COLOR }}>▲ B</span> = Buy (golden cross, RSI &gt; 50)</span>
        <span><span style={{ color: SELL_COLOR }}>▼ S</span> = Sell (death cross, RSI &lt; 50)</span>
        <span><span style={{ color: DEADCAT_COLOR }}>● DC</span> = Dead-cat bounce (buy ignored: below {BB_PERIOD}-bar mid after sharp drop)</span>
        <span><span style={{ color: BOUNCE_COLOR }}>● dc</span> = Bounce day, no crossover (first up day still ≥10% under the {DROP_LOOKBACK}-bar peak and below the {BB_PERIOD}-bar mid)</span>
        <span><span style={{ color: NEARMISS_COLOR }}>● ✕</span> = Golden cross, no buy (RSI ≤ 50 on the crossing bar)</span>
        <span><span style={{ color: FAST_COLOR }}>━</span> Fast SMA · <span style={{ color: SLOW_COLOR }}>━</span> Slow SMA</span>
        {showBB && <span><span style={{ color: BB_COLOR }}>━</span> Bollinger ({BB_PERIOD}, {BB_MULT})</span>}
        {showBB && <span><span style={{ color: SQUEEZE_COLOR }}>━</span> Squeeze ({SQUEEZE_LOOKBACK}-day bandwidth low)</span>}
        {showRSI && <span><span style={{ color: RSI_COLOR }}>━</span> RSI (14) · 50 = Buy/Sell threshold, 30/70 guides</span>}
        {showVolume && (hasTradedVolume(bars) || hasIndexVolume) && (
          <span data-testid="thrust-legend">
            <span style={{ color: THRUST_COLOR }}>▮</span> Volume thrust (≥{THRUST_MULT}× the {AVG_PERIOD}d average, closing above the previous close — not the open, so a red candle that gapped up can still be lime) ·
            <span style={{ color: THRUST_DIM }}> ▮</span> dim = meets the bar but not a fresh call — counted once, not daily
            {hasIndexVolume && <>{' '}<SignalScore signal="index_volume_thrust" label="on an index" market={market} /></>}
          </span>
        )}
        <span style={{ fontStyle: 'italic', opacity: 0.8 }}>Hover a marker for the trigger detail</span>
      </div>
    </section>
  );
}

export default SignalChart;
