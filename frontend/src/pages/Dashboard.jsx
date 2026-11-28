import { userPreferences } from '../lib/userSession'
import { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import VixWidget from '../components/VixWidget'
import { fmtDate } from '../lib/formatDate'
import MacroWidget from '../components/MacroWidget'
import RiskRegimePanel from '../components/RiskRegimePanel'
import IndiaMoneyFlowPanel from '../components/IndiaMoneyFlowPanel'
import EyeIcon from '../components/EyeIcon'
import TradingDayStrip from '../components/TradingDayStrip'
import useTradingDayHistory from '../hooks/useTradingDayHistory'

function Dashboard() {
  const navigate = useNavigate();
  const [data, setData] = useState({
    profile: null,
    holdings: null,
    mfHoldings: null,
    margins: null,
    indices: null,
    fiiDii: null,
    usMarkets: null
  });
  const tradingHistory = useTradingDayHistory(data.indices, data.usMarkets?.indices);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  // Privacy toggle — hide invested amounts and P&L (persisted across sessions).
  const [hideAmounts, setHideAmounts] = useState(() => userPreferences.getItem('hideAmounts') === '1');
  const [xraySummary, setXraySummary] = useState(null); // holdings needing attention (score ≥3)
  const [briefingTop, setBriefingTop] = useState(null); // top items from today's briefing

  useEffect(() => {
    let on = true;
    fetch('/api/briefing')
      .then(r => (r.ok ? r.json() : null))
      .then(j => {
        if (!on || !j || j.error || j.quiet) return;
        const items = [...(j.holdings || []), ...(j.picks || []), ...(j.market || [])].slice(0, 3);
        if (items.length) setBriefingTop(items);
      })
      .catch(() => { });
    return () => { on = false };
  }, []);

  useEffect(() => {
    let on = true;
    fetch('/api/portfolio/xray')
      .then(r => (r.ok ? r.json() : null))
      .then(j => {
        if (!on || !j || j.error) return;
        const serious = (j.holdings || []).filter(h => h.score >= 3);
        if (serious.length) setXraySummary(serious.slice(0, 3));
      })
      .catch(() => { });
    return () => { on = false };
  }, []);
  const toggleHideAmounts = () => setHideAmounts(prev => {
    const next = !prev;
    userPreferences.setItem('hideAmounts', next ? '1' : '0');
    return next;
  });

  const fetchData = async (signal) => {
    try {
      setLoading(true);
      setError(null);

      const [profileRes, holdingsRes, mfRes, marginsRes, quotesRes, fiiDiiRes, usRes] = await Promise.all([
        fetch('/api/profile', { signal }),
        fetch('/api/holdings', { signal }),
        fetch('/api/mf-holdings', { signal }),
        fetch('/api/margins', { signal }),
        fetch('/api/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ instruments: ["NSE:NIFTY 50", "BSE:SENSEX", "NSE:NIFTY 100", "NSE:NIFTY MIDCAP 150", "NSE:NIFTY SMLCAP 250"] }),
          signal
        }),
        fetch('/api/fiidii', { signal }).catch(() => null),
        // US markets (Alpaca) — best-effort; a 503 (no keys) leaves us null and the section hides itself.
        fetch('/api/us/overview', { signal }).catch(() => null)
      ]);
      const profileData = await profileRes.json();
      const holdingsData = await holdingsRes.json();
      const mfData = await mfRes.json();
      const marginsData = await marginsRes.json();
      const quotesData = await quotesRes.json();
      const fiiDiiData = fiiDiiRes ? await fiiDiiRes.json() : null;
      const usData = usRes && usRes.ok ? await usRes.json().catch(() => null) : null;

      let p = null, h = null, m = null, cash = null, idx = null, fd = null;
      const us = usData?.indices ? usData : null;

      if (profileData?.content?.[0]?.text) {
        try { p = JSON.parse(profileData.content[0].text); } catch { /* malformed payload: keep the default */ }
      }
      if (holdingsData?.content?.[0]?.text) {
        try {
          const parsed = JSON.parse(holdingsData.content[0].text);
          h = parsed.data || parsed;
        } catch { /* malformed payload: keep the default */ }
      }
      if (mfData?.content?.[0]?.text) {
        try {
          const parsed = JSON.parse(mfData.content[0].text);
          m = parsed.data || parsed;
        } catch { /* malformed payload: keep the default */ }
      }
      if (marginsData?.content?.[0]?.text) {
        try {
          const parsed = JSON.parse(marginsData.content[0].text);
          cash = parsed.data || parsed;
        } catch { /* malformed payload: keep the default */ }
      }
      if (quotesData?.content?.[0]?.text) {
        try {
          idx = JSON.parse(quotesData.content[0].text);
        } catch { /* malformed payload: keep the default */ }
      }
      if (Array.isArray(fiiDiiData)) {
        fd = fiiDiiData;
      }

      setData({ profile: p, holdings: h, mfHoldings: m, margins: cash, indices: idx, fiiDii: fd, usMarkets: us });

    } catch (err) {
      if (err.name === 'AbortError') return;
      console.error(err)
      setError(err.message || 'Failed to aggregate dashboard data');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    fetchData(controller.signal);
    return () => controller.abort();
  }, [])

  if (loading) return (
    <div className="dashboard-layout" style={{ justifyContent: 'center', alignItems: 'center', minHeight: '60vh' }}>
      <div className="loader" style={{ width: '48px', height: '48px', borderWidth: '4px' }}></div>
      <p style={{ marginTop: '1rem', color: 'var(--text-secondary)', letterSpacing: '0.05em' }}>SYNCING PORTFOLIO</p>
    </div>
  );
  if (error) return (
    <div className="dashboard-layout">
      <div className="glass-panel" style={{ textAlign: 'center', padding: '4rem 2rem', maxWidth: '500px', margin: '4rem auto' }}>
        <div style={{ fontSize: '3rem', marginBottom: '1rem' }}>⚠️</div>
        <p className="negative" style={{ fontSize: '1.2rem', marginBottom: '1.5rem' }}>{error}</p>
        <button 
          onClick={() => { const c = new AbortController(); fetchData(c.signal); }} 
          style={{ padding: '0.75rem 2rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '30px', cursor: 'pointer', fontWeight: 600, transition: 'all 0.2s', boxShadow: '0 4px 14px rgba(56, 189, 248, 0.4)' }}
        >
          Retry Connection
        </button>
      </div>
    </div>
  );

  // Aggregating Stocks
  // Use h.quantity (Kite's canonical held qty). t1_quantity + realised_quantity can be 0
  // for stocks in certain settlement states (e.g. ZENTEC: qty=117 but both sub-fields=0),
  // causing them to be silently excluded from Invested/Value totals.
  const stocks = Array.isArray(data.holdings) ? data.holdings : [];
  const totalStockInv = stocks.reduce((sum, h) => sum + (h.average_price * (h.quantity || 0)), 0);
  const totalStockVal = stocks.reduce((sum, h) => sum + (h.last_price * (h.quantity || 0)), 0);
  const stockPl = stocks.reduce((sum, h) => sum + (h.pnl !== undefined ? h.pnl : ((h.last_price - h.average_price) * (h.quantity || 0))), 0);
  const stockPlPct = totalStockInv ? ((stockPl / totalStockInv) * 100).toFixed(2) : 0;

  // Calculate Top Movers
  let topWinners = [];
  let topLosers = [];
  if (stocks.length > 0) {
    const movers = stocks.map(item => {
      const pChg = item.day_change !== undefined ? item.day_change : (item.last_price - (item.close_price || item.last_price));
      const pChgPct = item.day_change_percentage !== undefined ? item.day_change_percentage : (item.close_price ? ((pChg / item.close_price) * 100) : 0);
      return { ...item, pChg, pChgPct };
    }).sort((a, b) => b.pChgPct - a.pChgPct);

    topWinners = movers.filter(m => m.pChgPct > 0).slice(0, 3);
    topLosers = movers.filter(m => m.pChgPct < 0).sort((a, b) => a.pChgPct - b.pChgPct).slice(0, 3); // Bug fix: avoiding .reverse() mutation
  }

  // Aggregating MFs
  const mfs = Array.isArray(data.mfHoldings) ? data.mfHoldings : [];
  const totalMfInv = mfs.reduce((sum, m) => sum + (m.average_price * m.quantity), 0);
  const totalMfVal = mfs.reduce((sum, m) => sum + (m.last_price * m.quantity), 0);
  const mfPl = totalMfVal - totalMfInv;
  const mfPlPct = totalMfInv ? ((mfPl / totalMfInv) * 100).toFixed(2) : 0;

  // Overall Total
  const totalInv = totalStockInv + totalMfInv;
  const totalVal = totalStockVal + totalMfVal;
  const totalPl = totalVal - totalInv;
  const totalPlPct = totalInv ? ((totalPl / totalInv) * 100).toFixed(2) : 0;

  // Cash / Margins
  const marginsObj = data.margins || {};
  const availableMargin = marginsObj?.equity?.available?.live_balance || marginsObj?.equity?.net || 0;
  const openingBalance = marginsObj?.equity?.available?.opening_balance || 0;

  const fmt = (num) => num.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  // When privacy mode is on, replace a displayed monetary/return token with dots.
  const priv = (display) => (hideAmounts ? '••••••' : display);

  return (
    <div className="dashboard-layout">
      {/* Header */}
      <header className="header" style={{ borderBottom: '1px solid rgba(255,255,255,0.05)', paddingBottom: '1.5rem', marginBottom: '2rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h1 style={{ fontSize: '2.5rem', margin: '0 0 0.5rem 0', background: 'linear-gradient(to right, #fff, #94a3b8)', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent' }}>Dashboard</h1>
          <p style={{ margin: 0, fontSize: '1.1rem', color: 'var(--text-secondary)' }}>Welcome back, <strong style={{ color: 'var(--text-primary)' }}>{data.profile?.user_name || "Trader"}</strong></p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
          <button
            onClick={toggleHideAmounts}
            title={hideAmounts ? 'Show amounts' : 'Hide amounts'}
            className="glass-panel"
            style={{ padding: '0.6rem 1.1rem', display: 'flex', alignItems: 'center', gap: '0.5rem', borderRadius: '30px', border: 'none', cursor: 'pointer', color: 'var(--text-secondary)', fontSize: '0.85rem', fontWeight: 600, boxShadow: '0 4px 15px rgba(0,0,0,0.1)' }}
          >
            <EyeIcon off={hideAmounts} />
            {hideAmounts ? 'Show' : 'Hide'}
          </button>
          <div className="glass-panel" style={{ padding: '0.6rem 1.25rem', display: 'flex', alignItems: 'center', gap: '0.75rem', borderRadius: '30px', boxShadow: '0 4px 15px rgba(0,0,0,0.1)' }}>
            <div style={{ width: '8px', height: '8px', borderRadius: '50%', background: 'var(--success)', boxShadow: '0 0 10px var(--success)' }}></div>
            <span style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>User ID:</span>
            <strong style={{ letterSpacing: '0.05em' }}>{data.profile?.user_id}</strong>
          </div>
        </div>
      </header>

      {/* Portfolio X-Ray banner — only when a holding scores ≥3 (multiple warnings stacked) */}
      {xraySummary && (
        <div onClick={() => navigate('/portfolio')} style={{
          display: 'flex', alignItems: 'baseline', gap: '0.6rem', flexWrap: 'wrap', cursor: 'pointer',
          padding: '0.7rem 1.1rem', marginBottom: '1.5rem', borderRadius: '10px',
          border: '1px solid rgba(251,191,36,0.4)', fontSize: '0.88rem',
        }}>
          <span style={{ fontWeight: 700, color: '#fbbf24' }}>⚠ Holdings need attention:</span>
          <span style={{ color: 'var(--text-secondary)' }}>
            {xraySummary.map(h => `${h.symbol} — ${h.badges.map(b => b.label).join(', ')}`).join(' · ')}
          </span>
          <span style={{ marginLeft: 'auto', color: 'var(--accent)', fontSize: '0.8rem', fontWeight: 600 }}>Portfolio X-Ray →</span>
        </div>
      )}

      {/* Morning briefing teaser — top 3 items, deterministic composer */}
      {briefingTop && (
        <div onClick={() => navigate('/briefing')} className="glass-panel" style={{ padding: '0.9rem 1.2rem', marginBottom: '1.5rem', cursor: 'pointer' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.7rem', marginBottom: '0.5rem' }}>
            <span style={{ fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--accent)' }}>Morning Briefing</span>
            <span style={{ marginLeft: 'auto', color: 'var(--accent)', fontSize: '0.78rem', fontWeight: 600 }}>full briefing →</span>
          </div>
          {briefingTop.map((it, i) => (
            <div key={i} style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', lineHeight: 1.6, display: 'flex', gap: '0.5rem', alignItems: 'baseline' }}>
              <span style={{ flexShrink: 0, width: '6px', height: '6px', borderRadius: '50%', background: it.tone === 'warn' ? '#fbbf24' : it.tone === 'alert' ? '#f87171' : it.tone === 'good' ? '#34d399' : 'var(--text-secondary)' }} />
              <span>{it.text}</span>
            </div>
          ))}
        </div>
      )}

      {/* Risk-on / risk-off — is money flowing toward risk or safety? India
          first (this is an Indian dashboard, and the NIFTY cards follow),
          then the US. */}
      <IndiaMoneyFlowPanel />
      <RiskRegimePanel />

      {/* Major Indices */}
      {data.indices && (
        <section style={{ display: 'flex', gap: '1rem', marginBottom: '2.5rem', flexWrap: 'wrap' }}>
          {Object.entries(data.indices).map(([symbol, quote]) => {
            const name = symbol.split(':')[1];
            // Provide a fallback if net_change wasn't explicitly available
            const change = quote.net_change !== undefined ? quote.net_change : (quote.last_price - (quote.ohlc?.close || quote.last_price));
            const changePct = quote.ohlc?.close ? parseFloat(((change / quote.ohlc.close) * 100).toFixed(2)) : 0;
            const isPositive = change >= 0;
            // Open the index's instrument page. The page degrades gracefully on
            // a missing token (falls back to 0), so guard with `?? 0`.
            const openIndex = () => navigate(`/instrument/${quote.instrument_token ?? 0}?symbol=${encodeURIComponent(name)}`);
            return (
              <div
                key={symbol}
                className="glass-panel stat-card"
                onClick={openIndex}
                role="link"
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openIndex(); } }}
                title={`View ${name}`}
                style={{ flex: '1', minWidth: '220px', padding: '1.25rem', background: 'linear-gradient(145deg, rgba(30,41,59,0.8) 0%, rgba(15,23,42,0.9) 100%)', cursor: 'pointer', outline: 'none' }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.5rem' }}>
                  <span className="label" style={{ margin: 0 }}>{name}</span>
                  <div style={{ padding: '0.2rem 0.5rem', borderRadius: '4px', background: isPositive ? 'rgba(16, 185, 129, 0.1)' : 'rgba(239, 68, 68, 0.1)', color: isPositive ? 'var(--success)' : 'var(--danger)', fontSize: '0.75rem', fontWeight: 600 }}>
                    {isPositive ? '▲' : '▼'} {changePct.toFixed(2)}%
                  </div>
                </div>
                <span className="value" style={{ fontSize: '1.75rem' }}>{fmt(quote.last_price)}</span>
                <span className={`label ${isPositive ? 'positive' : 'negative'}`} style={{ marginTop: '0.25rem', marginBottom: 0, textTransform: 'none' }}>
                  {isPositive ? '+' : ''}{change.toFixed(2)} pts
                </span>
                <TradingDayStrip
                  candles={tradingHistory[`india:${quote.instrument_token}`]}
                  loading={Boolean(quote.instrument_token) && tradingHistory[`india:${quote.instrument_token}`] === undefined}
                />
              </div>
            );
          })}
        </section>
      )}

      {/* US Markets (Alpaca) — hidden entirely when keys aren't configured */}
      {data.usMarkets?.indices?.length > 0 && (
        <section style={{ marginBottom: '2.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' }}>
            <h2 style={{ margin: 0, fontSize: '1.5rem', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--text-primary)' }}>
              <span style={{ color: 'var(--accent)' }}>★</span> US Markets
            </h2>
            <span
              onClick={() => navigate('/us')}
              role="link"
              tabIndex={0}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); navigate('/us'); } }}
              style={{ cursor: 'pointer', fontSize: '0.8rem', color: 'var(--accent)', fontWeight: 600 }}
            >
              View all →
            </span>
          </div>
          <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
            {data.usMarkets.indices.map((item) => {
              const q = item.quote || {};
              const isPositive = (q.changePct ?? 0) >= 0;
              const open = () => navigate(`/us/${item.symbol}`);
              return (
                <div
                  key={item.symbol}
                  className="glass-panel stat-card"
                  onClick={open}
                  role="link"
                  tabIndex={0}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } }}
                  title={`View ${item.label}`}
                  style={{ flex: '1', minWidth: '200px', padding: '1.25rem', background: 'linear-gradient(145deg, rgba(30,41,59,0.8) 0%, rgba(15,23,42,0.9) 100%)', cursor: 'pointer', outline: 'none' }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.5rem' }}>
                    <span className="label" style={{ margin: 0 }}>{item.label}</span>
                    <div style={{ padding: '0.2rem 0.5rem', borderRadius: '4px', background: isPositive ? 'rgba(16, 185, 129, 0.1)' : 'rgba(239, 68, 68, 0.1)', color: isPositive ? 'var(--success)' : 'var(--danger)', fontSize: '0.75rem', fontWeight: 600 }}>
                      {isPositive ? '▲' : '▼'} {q.changePct != null ? q.changePct.toFixed(2) : '0.00'}%
                    </div>
                  </div>
                  <span className="value" style={{ fontSize: '1.75rem' }}>{q.last != null ? `$${q.last.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—'}</span>
                  <span className={`label ${isPositive ? 'positive' : 'negative'}`} style={{ marginTop: '0.25rem', marginBottom: 0, textTransform: 'none' }}>
                    {item.symbol} · {isPositive ? '+' : ''}{q.change != null ? `$${q.change.toFixed(2)}` : '$0.00'}
                  </span>
                  <TradingDayStrip
                    candles={tradingHistory[`us:${item.symbol}`]}
                    loading={tradingHistory[`us:${item.symbol}`] === undefined}
                  />
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Net Worth / Grand Totals */}
      <section style={{ marginBottom: '2.5rem' }}>
        <h2 style={{ marginBottom: '1.5rem', fontSize: '1.5rem', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--text-primary)' }}>
          <span style={{ color: 'var(--accent)' }}>✦</span> Net Portfolio
        </h2>
        <div className="grid">
          <div className="glass-panel stat-card" style={{ padding: '1.5rem', borderLeft: '4px solid var(--text-secondary)' }}>
            <span className="label">Total Invested</span>
            <span className="value">{priv(`₹${fmt(totalInv)}`)}</span>
          </div>
          <div className="glass-panel stat-card" style={{ padding: '1.5rem', borderLeft: '4px solid var(--accent)' }}>
            <span className="label">Total Current Value</span>
            <span className="value" style={{ color: 'var(--accent)' }}>{priv(`₹${fmt(totalVal)}`)}</span>
          </div>
          <div className="glass-panel stat-card" style={{ padding: '1.5rem', borderLeft: `4px solid ${totalPl >= 0 ? 'var(--success)' : 'var(--danger)'}` }}>
            <span className="label">Total P&L</span>
            <span className={`value ${totalPl >= 0 ? 'positive' : 'negative'}`}>
              {priv(`${totalPl >= 0 ? '+' : ''}₹${fmt(totalPl)}`)}
            </span>
            <span className={`label ${totalPl >= 0 ? 'positive' : 'negative'}`} style={{ marginTop: '0.25rem', marginBottom: 0, textTransform: 'none' }}>
              {priv(`${totalPl >= 0 ? '▲' : '▼'} ${totalPlPct}% Overall Return`)}
            </span>
          </div>
        </div>
      </section>

      {/* Detailed Breakdown */}
      <section className="grid" style={{ marginBottom: '2rem', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))' }}>

        {/* India VIX Fear Gauge */}
        <VixWidget />

        {/* Stocks Card */}
        <div className="glass-panel" style={{ display: 'flex', flexDirection: 'column', gap: '1rem', padding: '1.5rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 style={{ margin: 0, fontSize: '1.2rem' }}>Equities</h3>
            <span style={{ background: 'rgba(56, 189, 248, 0.1)', color: 'var(--accent)', padding: '0.3rem 0.8rem', borderRadius: '20px', fontSize: '0.75rem', fontWeight: 600, letterSpacing: '0.05em' }}>{stocks.length} ASSETS</span>
          </div>
          <hr style={{ borderColor: 'rgba(255,255,255,0.05)', margin: '0' }} />
          <div className="stat-card" style={{ marginTop: '0.5rem' }}>
            <span className="label">Current Value</span>
            <span className="value" style={{ fontSize: '1.75rem' }}>{priv(`₹${fmt(totalStockVal)}`)}</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'rgba(0,0,0,0.2)', padding: '1rem', borderRadius: '8px', marginTop: 'auto' }}>
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              <span style={{ color: 'var(--text-secondary)', fontSize: '0.75rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Invested</span>
              <span style={{ fontWeight: 500 }}>{priv(`₹${fmt(totalStockInv)}`)}</span>
            </div>
            <div style={{ textAlign: 'right' }}>
              <span style={{ color: 'var(--text-secondary)', fontSize: '0.75rem', textTransform: 'uppercase', letterSpacing: '0.05em', display: 'block' }}>P&L</span>
              <strong className={stockPl >= 0 ? 'positive' : 'negative'} style={{ fontSize: '0.95rem' }}>
                {priv(`${stockPl >= 0 ? '▲' : '▼'} ₹${fmt(Math.abs(stockPl))} (${stockPlPct}%)`)}
              </strong>
            </div>
          </div>
        </div>

        {/* Mutual Funds Card */}
        <div className="glass-panel" style={{ display: 'flex', flexDirection: 'column', gap: '1rem', padding: '1.5rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 style={{ margin: 0, fontSize: '1.2rem' }}>Mutual Funds</h3>
            <span style={{ background: 'rgba(162, 155, 254, 0.1)', color: '#a29bfe', padding: '0.3rem 0.8rem', borderRadius: '20px', fontSize: '0.75rem', fontWeight: 600, letterSpacing: '0.05em' }}>{mfs.length} ASSETS</span>
          </div>
          <hr style={{ borderColor: 'rgba(255,255,255,0.05)', margin: '0' }} />
          <div className="stat-card" style={{ marginTop: '0.5rem' }}>
            <span className="label">Current Value</span>
            <span className="value" style={{ fontSize: '1.75rem' }}>{priv(`₹${fmt(totalMfVal)}`)}</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'rgba(0,0,0,0.2)', padding: '1rem', borderRadius: '8px', marginTop: 'auto' }}>
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              <span style={{ color: 'var(--text-secondary)', fontSize: '0.75rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Invested</span>
              <span style={{ fontWeight: 500 }}>{priv(`₹${fmt(totalMfInv)}`)}</span>
            </div>
            <div style={{ textAlign: 'right' }}>
              <span style={{ color: 'var(--text-secondary)', fontSize: '0.75rem', textTransform: 'uppercase', letterSpacing: '0.05em', display: 'block' }}>P&L</span>
              <strong className={mfPl >= 0 ? 'positive' : 'negative'} style={{ fontSize: '0.95rem' }}>
                {priv(`${mfPl >= 0 ? '▲' : '▼'} ₹${fmt(Math.abs(mfPl))} (${mfPlPct}%)`)}
              </strong>
            </div>
          </div>
        </div>

        {/* Cash Margins Card */}
        <div className="glass-panel" style={{ display: 'flex', flexDirection: 'column', gap: '1rem', padding: '1.5rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 style={{ margin: 0, fontSize: '1.2rem' }}>Cash & Margins</h3>
            <span style={{ background: 'rgba(16, 185, 129, 0.1)', color: 'var(--success)', padding: '0.3rem 0.8rem', borderRadius: '20px', fontSize: '0.75rem', fontWeight: 600, letterSpacing: '0.05em' }}>LIVE</span>
          </div>
          <hr style={{ borderColor: 'rgba(255,255,255,0.05)', margin: '0' }} />
          <div className="stat-card" style={{ marginTop: '0.5rem' }}>
            <span className="label">Available Margin</span>
            <span className="value" style={{ fontSize: '1.75rem', color: 'var(--accent)' }}>{priv(`₹${fmt(availableMargin)}`)}</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'rgba(0,0,0,0.2)', padding: '1rem', borderRadius: '8px', marginTop: 'auto' }}>
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              <span style={{ color: 'var(--text-secondary)', fontSize: '0.75rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Opening</span>
              <span style={{ fontWeight: 500 }}>{priv(`₹${fmt(openingBalance)}`)}</span>
            </div>
            <div style={{ textAlign: 'right' }}>
              <span style={{ color: 'var(--text-secondary)', fontSize: '0.75rem', textTransform: 'uppercase', letterSpacing: '0.05em', display: 'block' }}>Utilised</span>
              <span style={{ fontWeight: 500, color: 'var(--danger)' }}>{priv(`₹${fmt(marginsObj?.equity?.utilised?.debits || 0)}`)}</span>
            </div>
          </div>
        </div>

        {/* Today's Movers Card */}
        <div className="glass-panel" style={{ display: 'flex', flexDirection: 'column', gap: '1rem', padding: '1.5rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 style={{ margin: 0, fontSize: '1.2rem' }}>Today's Movers</h3>
            <span style={{ background: 'rgba(243, 156, 18, 0.1)', color: '#f39c12', padding: '0.3rem 0.8rem', borderRadius: '20px', fontSize: '0.75rem', fontWeight: 600, letterSpacing: '0.05em' }}>TOP 3 EQUITY</span>
          </div>
          <hr style={{ borderColor: 'rgba(255,255,255,0.05)', margin: '0' }} />

          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', marginTop: '0.5rem', flex: 1 }}>
            {/* Winners */}
            <div style={{ background: 'rgba(16, 185, 129, 0.05)', padding: '0.8rem', borderRadius: '8px', border: '1px solid rgba(16, 185, 129, 0.1)' }}>
              <div style={{ fontSize: '0.7rem', textTransform: 'uppercase', color: 'var(--success)', fontWeight: 700, letterSpacing: '0.05em', marginBottom: '0.6rem' }}>Top Winners</div>
              {topWinners.length > 0 ? topWinners.map((gainer, idx) => (
                <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: idx !== topWinners.length - 1 ? '0.4rem' : '0' }}>
                  <strong style={{ fontSize: '0.9rem' }}>{gainer.tradingsymbol}</strong>
                  <span className="positive" style={{ fontSize: '0.9rem', fontWeight: 600 }}>+{gainer.pChgPct.toFixed(2)}%</span>
                </div>
              )) : (
                <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', fontStyle: 'italic' }}>No gainers today</div>
              )}
            </div>

            {/* Losers */}
            <div style={{ background: 'rgba(239, 68, 68, 0.05)', padding: '0.8rem', borderRadius: '8px', border: '1px solid rgba(239, 68, 68, 0.1)', marginTop: 'auto' }}>
              <div style={{ fontSize: '0.7rem', textTransform: 'uppercase', color: 'var(--danger)', fontWeight: 700, letterSpacing: '0.05em', marginBottom: '0.6rem' }}>Top Losers</div>
              {topLosers.length > 0 ? topLosers.map((loser, idx) => (
                <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: idx !== topLosers.length - 1 ? '0.4rem' : '0' }}>
                  <strong style={{ fontSize: '0.9rem' }}>{loser.tradingsymbol}</strong>
                  <span className="negative" style={{ fontSize: '0.9rem', fontWeight: 600 }}>{loser.pChgPct.toFixed(2)}%</span>
                </div>
              )) : (
                <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', fontStyle: 'italic' }}>No losers today</div>
              )}
            </div>
          </div>
        </div>

        {/* FII/DII Card */}
        <div className="glass-panel" style={{ display: 'flex', flexDirection: 'column', gap: '1rem', padding: '1.5rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 style={{ margin: 0, fontSize: '1.2rem' }}>Institutional Activity</h3>
            <span style={{ background: 'rgba(236, 72, 153, 0.1)', color: '#ec4899', padding: '0.3rem 0.8rem', borderRadius: '20px', fontSize: '0.75rem', fontWeight: 600, letterSpacing: '0.05em' }}>FII / DII</span>
          </div>
          <hr style={{ borderColor: 'rgba(255,255,255,0.05)', margin: '0' }} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', marginTop: '0.5rem', flex: 1 }}>
            {data.fiiDii && data.fiiDii.length > 0 ? (
              data.fiiDii.slice(0, 1).map((day, idx) => {
                const isFIIPos = day.fii_net >= 0;
                const isDIIPos = day.dii_net >= 0;
                const totalNet = day.fii_net + day.dii_net;
                const isTotalPos = totalNet >= 0;
                return (
                  <div key={idx} style={{ background: 'rgba(0,0,0,0.2)', padding: '0.8rem', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.05)' }}>
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.5rem', fontWeight: 600 }}>{fmtDate(day.trade_date)}</div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.2rem' }}>
                      <span style={{ fontSize: '0.85rem' }}>FII Net:</span>
                      <span className={isFIIPos ? 'positive' : 'negative'} style={{ fontSize: '0.85rem', fontWeight: 600 }}>{isFIIPos ? '+' : ''}₹{fmt(day.fii_net)} Cr</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.4rem' }}>
                      <span style={{ fontSize: '0.85rem' }}>DII Net:</span>
                      <span className={isDIIPos ? 'positive' : 'negative'} style={{ fontSize: '0.85rem', fontWeight: 600 }}>{isDIIPos ? '+' : ''}₹{fmt(day.dii_net)} Cr</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid rgba(255,255,255,0.05)', paddingTop: '0.4rem' }}>
                      <span style={{ fontSize: '0.85rem', color: 'var(--text-primary)', fontWeight: 500 }}>Net Flow:</span>
                      <span className={isTotalPos ? 'positive' : 'negative'} style={{ fontSize: '0.85rem', fontWeight: 700 }}>{isTotalPos ? '+' : ''}₹{fmt(totalNet)} Cr</span>
                    </div>
                  </div>
                );
              })
            ) : (
               <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', fontStyle: 'italic' }}>No data available. Restart backend server to sync.</div>
            )}
          </div>
        </div>

        <MacroWidget />

      </section>
    </div>
  )
}

export default Dashboard
