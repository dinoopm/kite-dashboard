// Small graphics for the Technical Indicators section of the instrument page.
//
// They show where a value sits — price inside its Bollinger band, the last
// month of MACD histogram — using only numbers /api/indicators already sends.
// No verdicts: the Bullish / Bearish words beside them are unvalidated, so
// every mark here is drawn in neutral ink except the histogram, where the sign
// IS the value and the figure next to it is already green or red.
//
// Geometry lives in lib/indicatorGraphics.js (tested); this file only places
// plain HTML at those percentages, so text stays crisp at any card width.
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { bandStripLayout, histogramLayout, zeroStripLayout } from '../lib/indicatorGraphics';
import { fmtDate } from '../lib/formatDate';

const INK = 'var(--text-primary)';
const MUTED = 'var(--text-secondary)';

// Centre a label on its mark, except near an edge, where it hangs inward
// instead of spilling out of the card.
const anchor = (pct) => (pct < 12 ? 'translateX(0)' : pct > 88 ? 'translateX(-100%)' : 'translateX(-50%)');

const at = (pct) => ({ position: 'absolute', left: `${pct}%` });
const tickStyle = (pct, top, height, width = 1, color = MUTED) => ({
  ...at(pct), top, height, width, background: color, transform: `translateX(-${width / 2}px)`, borderRadius: width > 1 ? 1 : 0,
});
const textStyle = (pct, top, { color = MUTED, size = '0.62rem', weight = 500, upper = true } = {}) => ({
  ...at(pct), top, transform: anchor(pct), color, fontSize: size, fontWeight: weight, whiteSpace: 'nowrap', lineHeight: 1,
  letterSpacing: upper ? '0.05em' : 0, textTransform: upper ? 'uppercase' : 'none',
});
const segmentStyle = (from, to) => ({
  ...at(Math.min(from, to)), width: `${Math.abs(to - from)}%`, top: 18, height: 9,
  background: MUTED, opacity: 0.22, borderRadius: 4,
});
const track = { position: 'absolute', left: 0, right: 0, top: 22, height: 1, background: 'var(--border)' };
const strip = { position: 'relative', height: 46, margin: '0.25rem 0 0.1rem' };

const money = (currency, v) => `${currency}${v.toFixed(2)}`;

/** Price on a strip against the band: lower and upper as the band's ends, middle as a tick. */
export function BandStrip({ lower, middle, upper, price, currency = '₹' }) {
  const l = bandStripLayout({ lower, middle, upper, price });
  if (!l) return null;
  const desc = `Price ${money(currency, price)} against the Bollinger band: lower ${money(currency, lower)}, middle ${money(currency, middle)}, upper ${money(currency, upper)}`;
  // Room for three bottom labels only while the band is wide enough on the
  // strip; when price runs far outside it, the band shrinks and MIDDLE goes.
  const showMiddleLabel = l.middle - l.lower >= 14 && l.upper - l.middle >= 14;
  return (
    <div role="img" aria-label={desc} title={desc} style={strip}>
      <div style={track} />
      <div style={segmentStyle(l.lower, l.upper)} />
      <div style={tickStyle(l.lower, 15, 15)} />
      <div style={tickStyle(l.middle, 17, 11)} />
      <div style={tickStyle(l.upper, 15, 15)} />
      <div style={tickStyle(l.price, 12, 21, 2, INK)} />
      <span style={textStyle(l.price, 0, { color: INK, size: '0.72rem', weight: 600, upper: false })}>{money(currency, price)}</span>
      <span style={textStyle(l.lower, 34)}>Lower</span>
      {showMiddleLabel && <span style={textStyle(l.middle, 34)}>Middle</span>}
      <span style={textStyle(l.upper, 34)}>Upper</span>
    </div>
  );
}

/** The last few weeks of MACD histogram around a zero line; the newest bar is the figure beside it. */
export function MacdHistogram({ values, dates = [] }) {
  const h = histogramLayout(values);
  if (!h) return null;
  const lastIdx = h.bars.reduce((acc, b, i) => (b ? i : acc), -1);
  const day = (i) => (dates[i] ? fmtDate(dates[i]) : null);
  const first = day(0);
  const last = day(values.length - 1);
  const n = values.length;
  const desc = `MACD histogram, last ${n} sessions${first && last ? `, ${first} to ${last}` : ''}`;
  return (
    <div style={{ margin: '0.25rem 0 0.1rem' }}>
      <div role="img" aria-label={desc} style={{ position: 'relative', height: 44, display: 'flex', gap: 2 }}>
        <div style={{ position: 'absolute', left: 0, right: 0, top: `${h.zero}%`, height: 1, background: MUTED, opacity: 0.45 }} />
        {h.bars.map((b, i) => (
          <div key={i} title={b ? `${day(i) ?? `Bar ${i + 1}`}: ${b.value.toFixed(2)}` : `${day(i) ?? `Bar ${i + 1}`}: no value yet`}
            style={{ position: 'relative', flex: '1 1 0', height: '100%' }}>
            {b && (
              <div style={{
                position: 'absolute', left: 0, right: 0, top: `${b.top}%`, height: `${b.height}%`, minHeight: 1,
                background: b.sign < 0 ? 'var(--danger)' : 'var(--success)',
                opacity: i === lastIdx ? 1 : 0.45,
                borderRadius: b.sign < 0 ? '0 0 2px 2px' : '2px 2px 0 0',
              }} />
            )}
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem 0.75rem', justifyContent: 'space-between', marginTop: '0.35rem', fontSize: '0.62rem', color: MUTED, letterSpacing: '0.05em', textTransform: 'uppercase' }}>
        <span>Histogram · last {n} sessions</span>
        {last && <span style={{ textTransform: 'none', letterSpacing: 0 }}>to {last}</span>}
      </div>
    </div>
  );
}

/**
 * Fallback when the response has no MACD series (a backend that has not been
 * reloaded since the series was added): the latest MACD and signal values on
 * one strip centred on zero. The shaded gap between them is the histogram.
 */
export function MacdZeroStrip({ macd, signal }) {
  const z = zeroStripLayout({ macd, signal });
  if (!z) return null;
  const desc = `MACD ${macd.toFixed(2)} and signal ${signal.toFixed(2)} against zero`;
  return (
    <div role="img" aria-label={desc} title={desc} style={strip}>
      <div style={track} />
      <div style={segmentStyle(z.macd, z.signal)} />
      <div style={tickStyle(z.zero, 13, 19)} />
      <div style={tickStyle(z.signal, 15, 15, 2)} />
      <div style={tickStyle(z.macd, 12, 21, 2, INK)} />
      <span style={textStyle(z.macd, 0, { color: INK, size: '0.66rem', weight: 600 })}>MACD</span>
      <span style={textStyle(z.signal, 34)}>Signal</span>
      {Math.abs(z.signal - z.zero) >= 10 && <span style={textStyle(z.zero, 34, { upper: false })}>0</span>}
    </div>
  );
}

/**
 * One card for an indicator that is really three numbers (MACD, Bollinger):
 * the graphic once, then the numbers beneath it in the order the graphic reads.
 * Each cell keeps the value and status text the old separate cards showed.
 */
export function IndicatorGroupCard({ title, cells, children, explain, explainTitle }) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef(null);
  // Stable, so the modal's effect (focus + Escape listener) runs once per
  // opening rather than on every re-render of the page behind it.
  const close = useCallback(() => { setOpen(false); buttonRef.current?.focus(); }, []);
  return (
    <div className="glass-panel stat-card" style={{ padding: '1rem', gap: '0.6rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <span className="label" style={{ fontSize: '0.85rem', marginBottom: 0 }}>{title}</span>
        {explain && (
          <button ref={buttonRef} type="button" onClick={() => setOpen(true)} aria-haspopup="dialog"
            style={{
              background: 'transparent', border: '1px solid var(--border)', borderRadius: 999, cursor: 'pointer',
              color: MUTED, fontSize: '0.72rem', padding: '0.2rem 0.65rem', whiteSpace: 'nowrap',
            }}>
            Explain
          </button>
        )}
      </div>
      {open && <ExplainModal title={explainTitle || title} explanation={explain} onClose={close} />}
      {children}
      {/* 6.5rem fits the longest status text ("Bearish (Overbought)" breaks
          onto two lines, and "(OVERBOUGHT)" alone is ~100px). Below three of
          those, a phone-width card wraps to two rows rather than letting it
          spill out of its cell. */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(6.5rem, 1fr))', gap: '0.75rem' }}>
        {cells.map((c) => (
          <div key={c.title} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            <span className="label" style={{ fontSize: '0.72rem', marginBottom: '0.2rem' }}>{c.title}</span>
            <span className={`value ${c.valueClass || ''}`} style={{ fontSize: '1.25rem' }}>{c.value}</span>
            <span className={`label ${c.status.color}`} style={{ fontSize: '0.75rem', marginTop: '0.25rem' }}>{c.status.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// A paragraph that opens with a card's own label ("LINE says ...") gets that
// label in bold, so each status word's rule is easy to find.
function Paragraph({ text, boldLead }) {
  const m = boldLead ? /^([A-Z]{3,})\b(.*)$/s.exec(text) : null;
  return (
    <p style={{ margin: '0 0 0.7rem', lineHeight: 1.6, fontSize: '0.9rem', color: INK, opacity: 0.92 }}>
      {m ? <><strong style={{ letterSpacing: '0.04em' }}>{m[1]}</strong>{m[2]}</> : text}
    </p>
  );
}

const SECTIONS = [
  ['now', 'Right now'],
  ['what', 'What you are looking at'],
  ['words', 'About the Bullish / Bearish words'],
];

/**
 * Plain-English explanation of one group card, from lib/indicatorExplain.js.
 * "Right now" comes first because it is what the reader opened it for; the
 * general description and the caveats about the words follow.
 */
export function ExplainModal({ title, explanation, onClose }) {
  const closeRef = useRef(null);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Portal to <body>: a .glass-panel ancestor would otherwise become the
  // containing block for the fixed backdrop (same reason as ConvictionModal).
  return createPortal(
    <div className="conv-modal-backdrop" onClick={onClose}>
      <div className="conv-modal" role="dialog" aria-modal="true" aria-labelledby="indicator-explain-title"
        onClick={(e) => e.stopPropagation()} style={{ width: '100%', maxWidth: 580 }}>
        <div className="conv-modal-header">
          <div id="indicator-explain-title" style={{ fontSize: '1.05rem', fontWeight: 700, color: INK }}>{title}</div>
          <button ref={closeRef} type="button" className="conv-modal-close" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="conv-modal-body" style={{ paddingTop: '1.1rem' }}>
          {SECTIONS.map(([key, heading]) => explanation[key]?.length > 0 && (
            <section key={key} style={{ marginBottom: '0.9rem' }}>
              <h3 style={{ margin: '0 0 0.55rem', fontSize: '0.7rem', fontWeight: 600, color: MUTED, letterSpacing: '0.08em', textTransform: 'uppercase' }}>
                {heading}
              </h3>
              {explanation[key].map((t, i) => <Paragraph key={i} text={t} boldLead={key === 'words'} />)}
            </section>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}
