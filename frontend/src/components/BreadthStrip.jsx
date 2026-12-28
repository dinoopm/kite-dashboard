import { useState } from 'react';
import { Link } from 'react-router-dom';
import './BreadthStrip.css';
import { fmtDate as fmtDisplayDate } from '../lib/formatDate';
import { orderByCross, sessionCalendar, SESSION_CLOCK, FRESH_SESSIONS, PATH_SESSIONS, SLOPE_SESSIONS } from '../lib/ma50Cross';

// Market-regime strip: S&P 500 internals (from /api/us/breadth) + sector
// breadth chips computed from rows already loaded for the table.
//
// Two pages use it. US Indices passes internals and sector-ETF rows; India
// Indices passes only its sector-index rows, so it gets the two chips and
// their lists and no internals cards. What differs between the two is below;
// the arithmetic does not — both read one 50-day average off daily closes
// (ma50Cross.js), each on its own market's session clock.
const MARKETS = {
  US: {
    clock: SESSION_CLOCK.US, members: 'sector ETFs', member: 'fund', showId: true,
    href: (r) => `/us/sector/${encodeURIComponent(r.id)}`, helpKey: 'us-breadth-help-open-v1',
  },
  // An Indian row's id is its Kite key ("NSE:NIFTY BANK"), which only repeats
  // the name beside it, so it is not shown.
  IN: {
    clock: SESSION_CLOCK.IN, members: 'sector indices', member: 'index', showId: false,
    href: (r) => `/sector/${encodeURIComponent(r.id)}`, helpKey: 'in-breadth-help-open-v1',
  },
};
const breadthColor = (pct) => pct >= 70 ? '#22c55e' : pct < 40 ? '#ef4444' : '#f5c344';

// Plain-language verdicts so the strip reads without knowing the thresholds.
const verdict50 = (pct) =>
  pct >= 70 ? 'Strong rally — most stocks rising'
  : pct < 40 ? 'Weak — most stocks falling'
  : 'Healthy but selective';
const verdict200 = (pct) =>
  pct >= 60 ? 'Bull market intact'
  : pct < 40 ? 'Bear territory'
  : 'Transition zone';

const TIP_50 = 'How many index members trade above their own 50-day average price (short-term pulse). Above 70% = broad rally. 40–70% = mixed, be picky. Below 40% = most stocks weak. Nasdaq 100 row shows whether tech/growth joins the move.';
const TIP_200 = 'How many members trade above their 200-day average (big-picture regime). Above 60% = bull market intact. Below 40% = bear territory. Verdict follows the S&P row.';
const TIP_DIVERGENCE = 'S&P and Nasdaq 100 short-term breadth differ by 15+ points — one side of the market is not confirming the other. Narrow tech = fragile growth rally; broad tech with weak S&P = growth leading a turn.';
const tipSectors = (m) => `How many of the ${m.members} in this table are above their 50-day average. Broad participation = healthy rally; only a few = narrow, fragile market. Click to list them, newest 50DMA cross first.`;
const tipAdv = (m) => `How many ${m.members} are up today. If the index is up but most sectors are red, a few big names are carrying the move. Click to list them.`;

// ─── 50DMA column cells ──────────────────────────────────────────────────────
// Each is a plain function of one row's `cross` view (lib/ma50Cross.js).

const sessionsText = (n) => (n === 0 ? 'latest session' : n === 1 ? '1 session ago' : `${n} sessions ago`);

// A filled dot for a close across the line within the last FRESH_SESSIONS
// sessions; a hollow amber one when the live price is across but no close has
// put it there yet. Nothing for the rest — a marker on every row marks nothing.
// Drawn as CSS circles: the hollow glyph (U+25CC) rendered too faint to see.
const DOT = { display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%', boxSizing: 'border-box' };
function crossMarker(v, sideColor) {
  if (v?.pending) return <span title="Live price is across its 50DMA, but no daily close has confirmed it yet." style={{ ...DOT, border: '1.5px solid #f5c344' }} />;
  if (v?.fresh) return <span title={`Closed across its 50DMA within the last ${FRESH_SESSIONS} sessions.`} style={{ ...DOT, background: sideColor }} />;
  return <span />;
}

function crossWhen(v, side) {
  const dim = { color: 'var(--text-secondary)' };
  if (!v) return <span style={dim}>{'\u2014'}</span>;
  const word = side === 'above' ? 'above' : 'below';
  const open = v.openBar ? ` Today's session (${fmtDisplayDate(v.openBar)}) is still trading, so its bar is not counted yet.` : '';
  if (v.pending) {
    const since = v.crossDate ? ` (closes ${v.closeSide} since ${fmtDisplayDate(v.crossDate)})` : '';
    return (
      <span style={{ color: '#f5c344' }} title={`Live price is ${word} its 50DMA, but the last finished close (${fmtDisplayDate(v.asOf)}) was ${v.closeSide}${since}. It becomes a cross only if a session closes ${word}.${open}`}>
        crossing now · no close yet
      </span>
    );
  }
  if (v.sessionsAgo == null) {
    return (
      <span style={dim} title={`Every close with a 50DMA on file (${v.atLeast + 1} sessions) has been ${word} it, so the cross is older than the data.${open}`}>
        {word} all {v.atLeast + 1} sessions on file
      </span>
    );
  }
  return (
    <span title={`First close ${word} its 50DMA: ${fmtDisplayDate(v.crossDate)}. ${v.sessionsAgo} trading session${v.sessionsAgo === 1 ? '' : 's'} since (sessions, not calendar days). Last finished close ${fmtDisplayDate(v.asOf)}.${open}`}>
      <span style={{ color: v.fresh ? 'var(--text-primary)' : 'var(--text-secondary)', fontWeight: v.fresh ? 600 : 400 }}>{sessionsText(v.sessionsAgo)}</span>
      <span style={{ ...dim, opacity: 0.75 }}> · {fmtDisplayDate(v.crossDate)}</span>
    </span>
  );
}

// Distance from the 50DMA over the last PATH_SESSIONS closes, zero = the
// average (dashed). One small line shows the cross itself, the distance and
// its recent direction without three more numbers per row.
function DistSpark({ path, color }) {
  if (!Array.isArray(path) || path.length < 2) return <span style={{ width: 44 }} />;
  const W = 44, H = 14, pad = 1.5;
  const lo = Math.min(0, ...path), hi = Math.max(0, ...path);
  const span = hi - lo || 1;
  const x = (i) => pad + (i / (path.length - 1)) * (W - 2 * pad);
  const y = (v) => pad + (1 - (v - lo) / span) * (H - 2 * pad);
  const pts = path.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ display: 'block', flex: 'none' }} aria-hidden="true">
      <line x1={0} x2={W} y1={y(0)} y2={y(0)} stroke="var(--text-secondary)" strokeOpacity={0.5} strokeWidth={0.75} strokeDasharray="2 2" />
      <polyline points={pts} fill="none" stroke={color} strokeWidth={1.2} strokeLinejoin="round" />
      <circle cx={x(path.length - 1)} cy={y(path[path.length - 1])} r={1.6} fill={color} />
    </svg>
  );
}

function distCell(v) {
  if (!v || !Number.isFinite(v.distPct)) return <span style={{ color: 'var(--text-secondary)' }}>{'\u2014'}</span>;
  const color = v.distPct > 0 ? '#22c55e' : '#ef4444';
  return (
    <span style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}
      title={`${v.distPct > 0 ? '+' : ''}${v.distPct.toFixed(2)}% from its 50DMA at the live price. The line is that distance at each of the last ${v.distPath?.length ?? 0} closes; dashed = the average.`}>
      {/* Two decimals near the line: "+0.0%" would hide which side it is on. */}
      <span style={{ minWidth: '3.1rem', textAlign: 'right', color }}>{v.distPct > 0 ? '+' : ''}{v.distPct.toFixed(Math.abs(v.distPct) < 0.1 ? 2 : 1)}%</span>
      <DistSpark path={v.distPath} color={color} />
    </span>
  );
}

const SLOPE_GLYPH = { rising: ['\u2197', '#22c55e'], falling: ['\u2198', '#ef4444'], flat: ['\u2192', 'var(--text-secondary)'] };
function slopeCell(v) {
  const g = v?.slope && SLOPE_GLYPH[v.slope];
  if (!g) return <span />;
  return (
    <span style={{ color: g[1], textAlign: 'center' }}
      title={`50DMA ${v.slope}: ${v.slopePct > 0 ? '+' : ''}${v.slopePct.toFixed(2)}% over the last ${SLOPE_SESSIONS} sessions.`}>{g[0]}</span>
  );
}

function BreadthStrip({ breadth = null, ndxBreadth = null, rows, market = 'US' }) {
  const m = MARKETS[market] || MARKETS.US;
  // Which chip's member list is expanded. A count ("6 of 28 up") is only
  // actionable once you can see WHICH six — six defensives is a different tape
  // from six semis, and the chip alone cannot tell you.
  const [openChip, setOpenChip] = useState(null);
  const [helpOpen, setHelpOpen] = useState(() => {
    try { return localStorage.getItem(m.helpKey) !== 'closed'; } catch { return true; }
  });
  const toggleHelp = () => {
    setHelpOpen(o => {
      try { localStorage.setItem(m.helpKey, o ? 'closed' : 'open'); } catch { /* non-fatal */ }
      return !o;
    });
  };

  const sectorRows = rows.filter(r => r.category === 'sector' && r.aboveSma50 !== null);
  const above = sectorRows.filter(r => r.aboveSma50).length;
  const advRows = rows.filter(r => r.category === 'sector' && r['1D'] !== null);
  const adv = advRows.filter(r => r['1D'] > 0).length;
  // Sorted so the extremes of each side read first — leadership at the top of
  // the up list, the worst of the damage at the top of the down list.
  const upToday = advRows.filter(r => r['1D'] > 0).sort((a, b) => b['1D'] - a['1D']);
  const downToday = advRows.filter(r => r['1D'] <= 0).sort((a, b) => a['1D'] - b['1D']);
  // Each 50DMA column reads newest cross first, so the funds that just turned
  // are at the top instead of lost among ones that turned months ago. Sessions
  // are counted on the calendar all sector rows share (see ma50Cross.js).
  const calendar = sessionCalendar(sectorRows, { clock: m.clock });
  const aboveRows = orderByCross(sectorRows.filter(r => r.aboveSma50), { calendar, clock: m.clock });
  const belowRows = orderByCross(sectorRows.filter(r => !r.aboveSma50), { calendar, clock: m.clock });
  if (!breadth && sectorRows.length === 0) return null;

  // Paired card: S&P row (primary, drives the verdict) + Nasdaq 100 row when
  // its fetch succeeded. Both percentages carry their own zone color.
  const stat = (label, sp, ndx, key, verdictFn, tip) => (
    <div title={tip} style={{ padding: '0.6rem 1rem', background: 'var(--card-bg, rgba(255,255,255,0.03))', border: '1px solid var(--border)', borderRadius: '8px', minWidth: '190px', cursor: 'help' }}>
      <div style={{ fontSize: '0.68rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{label} ⓘ</div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem' }}>
        <span style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', minWidth: '68px' }}>S&P 500</span>
        <span style={{ fontSize: '1.25rem', fontWeight: 700, color: breadthColor(sp[key]) }}>{sp[key].toFixed(1)}%</span>
        <span style={{ fontSize: '0.68rem', color: 'var(--text-secondary)' }}>{sp[key === 'pctAbove50' ? 'above50' : 'above200']} of {sp.total}</span>
      </div>
      {ndx && (
        <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem' }}>
          <span style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', minWidth: '68px' }}>Nasdaq 100</span>
          <span style={{ fontSize: '1.05rem', fontWeight: 700, color: breadthColor(ndx[key]) }}>{ndx[key].toFixed(1)}%</span>
          <span style={{ fontSize: '0.68rem', color: 'var(--text-secondary)' }}>{ndx[key === 'pctAbove50' ? 'above50' : 'above200']} of {ndx.total}</span>
        </div>
      )}
      <div style={{ fontSize: '0.72rem', color: breadthColor(sp[key]) }}>{verdictFn(sp[key])}</div>
    </div>
  );

  const chip = (text, good, tip, id) => (
    <span
      title={tip}
      onClick={id ? () => setOpenChip(o => (o === id ? null : id)) : undefined}
      style={{ padding: '0.25rem 0.6rem', borderRadius: '999px', fontSize: '0.75rem', fontWeight: 600, border: '1px solid var(--border)', color: good ? '#22c55e' : '#ef4444', background: good ? 'rgba(34,197,94,0.08)' : 'rgba(239,68,68,0.08)', cursor: id ? 'pointer' : 'help', userSelect: 'none' }}
    >{text}{id ? (openChip === id ? ' \u25b4' : ' \u25be') : ''}</span>
  );

  // A real <Link>, not an onClick handler: the row already names a page, and
  // an anchor is what lets it be middle-clicked, opened in a new tab, or
  // reached by keyboard — the table below navigates the same way, to the same
  // route.
  const nameLink = (r) => (
    <Link
      to={m.href(r)}
      style={{ color: 'var(--text-primary)', textDecoration: 'none', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
      onMouseEnter={e => { e.currentTarget.style.textDecoration = 'underline'; }}
      onMouseLeave={e => { e.currentTarget.style.textDecoration = 'none'; }}
      title={m.showId ? `Open ${r.name} (${r.id})` : `Open ${r.name}`}
    >{r.name}{m.showId && <> <span style={{ color: 'var(--text-secondary)' }}>{r.id}</span></>}</Link>
  );
  // Flat is neither side: painting a 0.00% red would invent a down day.
  const todayCell = (r) => (
    <span style={{ fontWeight: 600, textAlign: 'right', color: r['1D'] == null || r['1D'] === 0 ? 'var(--text-secondary)' : r['1D'] > 0 ? '#22c55e' : '#ef4444' }}>
      {r['1D'] == null ? '\u2014' : `${r['1D'] > 0 ? '+' : ''}${r['1D'].toFixed(2)}%`}
    </span>
  );

  // One side of a chip's count, named. Each row carries its own today's move,
  // colored by that move's own sign rather than by which list it sits in — a
  // sector can be above its 50-day average and still red today, and hiding that
  // would make the list agree with the chip more than the data does.
  const nameList = (label, list) => (
    <div style={{ minWidth: '200px', flex: '1 1 200px' }}>
      <div style={{ fontSize: '0.68rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.3rem' }}>{label} ({list.length})</div>
      {list.length === 0
        ? <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>none</div>
        : list.map(r => (
          <div key={r.id} className="breadth-row" style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', fontSize: '0.75rem', padding: '0.12rem 0.4rem', margin: '0 -0.4rem' }}>
            {nameLink(r)}
            {todayCell(r)}
          </div>
        ))}
    </div>
  );

  // A 50DMA column: newest cross first, each row saying when it crossed (date
  // and trading sessions since), how far it now sits from the average with the
  // last few weeks of that distance drawn as a line, and which way the average
  // itself is moving. All of it describes closes already printed; none of it
  // is scored as a forecast, so nothing here is labelled as one.
  const crossList = (label, list, side) => {
    const sideColor = side === 'above' ? '#22c55e' : '#ef4444';
    const fresh = list.filter(r => r.cross?.fresh).length;
    const pending = list.filter(r => r.cross?.pending).length;
    const grid = { display: 'grid', gridTemplateColumns: '0.8rem minmax(8rem, 1fr) 11.5rem 7.2rem 2rem 3.6rem', alignItems: 'center', columnGap: '0.6rem' };
    const caption = { fontSize: '0.62rem', color: 'var(--text-secondary)', opacity: 0.8 };
    return (
      // The min width is the grid's own (tracks + gaps), so a narrow window
      // stacks the two columns instead of drawing one over the other.
      <div style={{ minWidth: '36.5rem', flex: '1 1 36.5rem' }}>
        <div style={{ fontSize: '0.68rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.15rem' }}>
          {label} ({list.length})
          {fresh > 0 && <span style={{ textTransform: 'none', letterSpacing: 0, color: sideColor }}> · {fresh} crossed in the last {FRESH_SESSIONS} sessions</span>}
          {pending > 0 && <span style={{ textTransform: 'none', letterSpacing: 0, color: '#f5c344' }}> · {pending} crossing now</span>}
        </div>
        {list.length === 0
          ? <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>none</div>
          : (
            <>
              <div style={{ ...grid, marginBottom: '0.1rem' }}>
                <span />
                <span style={caption}>newest cross first</span>
                <span style={caption}>{side === 'above' ? 'crossed above' : 'fell below'}</span>
                <span style={caption} title={`Distance from the 50DMA now; the line is that distance at each of the last ${PATH_SESSIONS} closes (dashed = the average).`}>vs 50DMA</span>
                <span style={{ ...caption, textAlign: 'center' }} title={`Direction of the 50-day average itself over the last ${SLOPE_SESSIONS} sessions.`}>slope</span>
                <span style={{ ...caption, textAlign: 'right' }}>today</span>
              </div>
              {list.map(r => (
                <div key={r.id} className="breadth-row" style={{ ...grid, fontSize: '0.75rem', padding: '0.12rem 0.4rem', margin: '0 -0.4rem' }}>
                  {crossMarker(r.cross, sideColor)}
                  {nameLink(r)}
                  {crossWhen(r.cross, side)}
                  {distCell(r.cross)}
                  {slopeCell(r.cross)}
                  {todayCell(r)}
                </div>
              ))}
            </>
          )}
      </div>
    );
  };

  const sectorPct = sectorRows.length ? above / sectorRows.length : 0;
  const sectorWord = sectorPct >= 0.7 ? 'broad participation' : sectorPct >= 0.4 ? 'mixed participation' : 'narrow — few sectors lead';
  const advWord = advRows.length ? (adv >= advRows.length / 2 ? 'most sectors up today' : 'most sectors down today') : '';

  return (
    <div style={{ margin: '0.8rem 0' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.8rem', flexWrap: 'wrap' }}>
        {breadth && stat('Above 50DMA — short-term', breadth, ndxBreadth, 'pctAbove50', verdict50, TIP_50)}
        {breadth && stat('Above 200DMA — big picture', breadth, ndxBreadth, 'pctAbove200', verdict200, TIP_200)}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
          {sectorRows.length > 0 && chip(`Sectors above 50DMA: ${above}/${sectorRows.length} — ${sectorWord}`, above >= sectorRows.length / 2, tipSectors(m), 'sectors')}
          {advRows.length > 0 && chip(`Advancing today: ${adv}/${advRows.length} — ${advWord}`, adv >= advRows.length / 2, tipAdv(m), 'adv')}
          {breadth && ndxBreadth && Math.abs(breadth.pctAbove50 - ndxBreadth.pctAbove50) >= 15 && (
            <span title={TIP_DIVERGENCE} style={{ padding: '0.25rem 0.6rem', borderRadius: '999px', fontSize: '0.75rem', fontWeight: 600, border: '1px solid var(--border)', color: '#f5c344', background: 'rgba(245,195,68,0.08)', cursor: 'help' }}>
              {breadth.pctAbove50 > ndxBreadth.pctAbove50
                ? 'S&P broad but tech narrow — growth rally is thin'
                : 'Tech broader than S&P — growth is leading'}
            </span>
          )}
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.3rem' }}>
          <button onClick={toggleHelp} style={{ background: 'transparent', border: '1px solid var(--border)', borderRadius: '6px', color: 'var(--text-secondary)', fontSize: '0.7rem', padding: '0.2rem 0.55rem', cursor: 'pointer' }}>
            ⓘ How to read this {helpOpen ? '▴' : '▾'}
          </button>
          {breadth && <span style={{ fontSize: '0.68rem', color: 'var(--text-secondary)' }}>internals as of {fmtDisplayDate(breadth.asOf)}</span>}
        </div>
      </div>
      {openChip && (
        <div style={{ marginTop: '0.6rem', padding: '0.7rem 1rem', border: '1px solid var(--border)', borderRadius: '8px', background: 'var(--card-bg, rgba(255,255,255,0.03))', display: 'flex', flexWrap: 'wrap', gap: '1.5rem' }}>
          {openChip === 'adv' ? (
            <>
              {nameList('Up today', upToday)}
              {nameList('Down today', downToday)}
            </>
          ) : (
            <>
              {crossList('Above 50DMA', aboveRows, 'above')}
              {crossList('Below 50DMA', belowRows, 'below')}
            </>
          )}
        </div>
      )}
      {helpOpen && (
        <div style={{ marginTop: '0.6rem', padding: '0.7rem 1rem', border: '1px solid var(--border)', borderRadius: '8px', background: 'var(--card-bg, rgba(255,255,255,0.03))', fontSize: '0.78rem', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
          {breadth && <div><strong style={{ color: 'var(--text-primary)' }}>Breadth</strong> counts how many stocks join the move — the index can be carried by a few giants. Green ≥70% = broad rally · amber 40–70% = selective market · red &lt;40% = broad weakness.</div>}
          {breadth && <div><strong style={{ color: 'var(--text-primary)' }}>Watch for divergence:</strong> index at highs while breadth falls = narrow, fragile rally. Index falling while breadth rises = bottom may be forming.</div>}
          {!breadth && <div><strong style={{ color: 'var(--text-primary)' }}>Sector breadth</strong> counts how many of the {m.members} below join the move — the headline index can be carried by a few heavy sectors. Half or more above the 50DMA or up today shows green, fewer shows red.</div>}
          <div><strong style={{ color: 'var(--text-primary)' }}>50DMA lists</strong> (click the sectors chip) put the newest cross first: when each {m.member} last closed across its 50-day average, counted in trading sessions. filled dot = within the last {FRESH_SESSIONS} sessions · amber ring = live price is across but no close has confirmed it. The small line is the distance from the average over {PATH_SESSIONS} closes; ↗/↘ is the average's own direction over {SLOPE_SESSIONS} sessions. These describe what has already happened — whether a recent cross predicts anything has not been tested here.</div>
          <div><strong style={{ color: 'var(--text-primary)' }}>ADX column</strong> measures trend <em>strength</em>, not direction: ≥25 = real trend (green up / red down) · 20–25 = building · &lt;20 = chop, breakouts unreliable. A sector pausing after a big run drops to low ADX — resting, not broken.</div>
        </div>
      )}
    </div>
  );
}


export default BreadthStrip;
