// ─── Plain-English explanations for the MACD and Bollinger cards ─────────────
//
// Deterministic sentences built from numbers the page already shows, for the
// "Explain" modal on the instrument page. No LLM, and no new claims: every
// sentence either says what a number IS or describes what already happened.
// Nothing here says what price will do next.
//
// The Bullish / Bearish words on those cards are textbook rules that this app
// has never scored (none of them is in signals/registry.js), so the modal
// explains the rule behind each word, calls out where two words are the same
// fact said twice, and says plainly that they are untested. It must never
// read as a stronger version of them.
//
// Each builder returns { what, now, words } — three lists of paragraphs —
// or null when the numbers it needs are missing.

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const num = (v) => v.toFixed(2);
const rupees = (v) => `₹${Math.abs(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const UNTESTED =
  'None of these words has been checked against what this stock did afterwards. They are the textbook ' +
  'reading of the indicator, not something this app has tested, and none of them appears on the Track ' +
  'Record page. Read them as a description of the last few weeks, not a forecast.';

/**
 * How many of the most recent bars share the newest bar's sign, and the index
 * where that run starts. Gaps (warm-up nulls) end the run.
 */
export function trailingRun(values) {
  if (!Array.isArray(values)) return null;
  let i = values.length - 1;
  while (i >= 0 && !finite(values[i])) i--;
  if (i < 0) return null;
  const sign = Math.sign(values[i]);
  if (sign === 0) return null;
  let start = i;
  while (start - 1 >= 0 && finite(values[start - 1]) && Math.sign(values[start - 1]) === sign) start--;
  const finiteCount = values.filter(finite).length;
  return { sign, length: i - start + 1, start, wholeWindow: i - start + 1 === finiteCount };
}

/**
 * @param {{macd:number, signal:number, histogram:number, series?:{histogram?:Array<number|null>, dates?:string[]}, fmtDate?:(d:string)=>string}} p
 */
export function explainMacd({ macd, signal, histogram, series, fmtDate = (d) => d } = {}) {
  if (![macd, signal, histogram].every(finite)) return null;

  const what = [
    'MACD compares two moving averages of the closing price: a fast one over 12 trading days (about two and a half weeks) and a slow one over 26 (about five weeks).',
    'The Line is the fast average minus the slow one, in rupees. The Signal is a 9-day average of the Line itself, a slower copy of it. The Histogram is the Line minus the Signal.',
  ];
  const n = Array.isArray(series?.histogram) ? series.histogram.length : 0;
  what.push(n > 0
    ? `The bars are the Histogram on each of the last ${n} trading days, oldest on the left. Green bars are above zero (Line above Signal), red bars below. The bright bar on the right is the newest one, the number shown under HISTOGRAM.`
    : 'The strip puts the Line (white marker) and the Signal (grey tick) on one scale centred on zero. The shaded gap between them is the Histogram.');

  const now = [];
  if (macd < 0) {
    now.push(`The Line is ${num(macd)}: the 12-day average price is ${rupees(macd)} below the 26-day average. On average, prices over the last couple of weeks have been lower than over the last five.`);
  } else if (macd > 0) {
    now.push(`The Line is ${num(macd)}: the 12-day average price is ${rupees(macd)} above the 26-day average. On average, prices over the last couple of weeks have been higher than over the last five.`);
  } else {
    now.push('The Line is 0: the 12-day and 26-day average prices are equal.');
  }

  const gap = `The Line is ${num(Math.abs(histogram))} ${histogram >= 0 ? 'above' : 'below'} its Signal (${num(signal)}), which is the Histogram.`;
  if (histogram === 0) {
    now.push(`The Line is sitting exactly on its Signal (${num(signal)}), so the Histogram is 0.`);
  } else if (macd < 0 && histogram > 0) {
    now.push(`${gap} The Line is higher than its own recent average, so the gap between the two price averages has been narrowing: the fast average is still below the slow one, but catching up.`);
  } else if (macd < 0 && histogram < 0) {
    now.push(`${gap} The Line is lower than its own recent average, so the fast average has been falling further behind the slow one.`);
  } else if (macd >= 0 && histogram > 0) {
    now.push(`${gap} The Line is higher than its own recent average, so the fast average has been pulling further ahead of the slow one.`);
  } else {
    now.push(`${gap} The Line is lower than its own recent average, so the fast average is still ahead of the slow one, but its lead has been shrinking.`);
  }

  const run = trailingRun(series?.histogram);
  if (run) {
    const side = run.sign > 0 ? 'above' : 'below';
    // Non-breaking hyphens so "2026-Nov-11" never wraps as "2026-" / "Nov-11".
    const since = series?.dates?.[run.start] ? ` (since ${fmtDate(series.dates[run.start]).replace(/-/g, '\u2011')})` : '';
    now.push(run.wholeWindow
      ? `The Histogram has been ${side} zero for all ${run.length} trading days shown.`
      : `The Histogram has been ${side} zero for the last ${run.length} trading day${run.length === 1 ? '' : 's'}${since}.`);
  }

  const words = [
    `LINE says Bullish when the Line is above the Signal and Bearish when it is below. It does not look at whether the Line is above zero.${macd < 0 && histogram > 0 ? ' That is why it says Bullish next to a negative number right now.' : ''}`,
    'HISTOGRAM says Bullish when the Histogram is above zero. The Histogram is above zero exactly when the Line is above the Signal, so it is the same fact as the LINE word, said twice. It does not count as a second confirmation.',
    'SIGNAL says Bullish when the Signal is above zero and Bearish when it is below. The Signal is a slow copy of the Line, so this word changes later than the other two.' +
      (Math.sign(signal) !== 0 && Math.sign(signal) !== Math.sign(histogram)
        ? ` Right now it disagrees with them: the Line has moved ${histogram > 0 ? 'up through' : 'down through'} its average, but the Signal is still ${signal < 0 ? 'below' : 'above'} zero.`
        : ''),
    UNTESTED,
  ];

  return { what, now, words };
}

/**
 * @param {{lower:number, middle:number, upper:number, price:number}} p
 */
export function explainBollinger({ lower, middle, upper, price } = {}) {
  if (![lower, middle, upper, price].every(finite) || !(upper > lower)) return null;

  const what = [
    'The Middle line is the average closing price of the last 20 trading days, about a month.',
    'The Upper and Lower lines sit two standard deviations above and below the Middle. A standard deviation measures how far prices have been swinging around that average. After a calm month the band is narrow. After a jumpy month it is wide.',
    'On the strip, the grey bar is the band from Lower to Upper, the small tick in it is the Middle, and the white marker is the latest price these numbers were calculated from.',
  ];

  const now = [];
  if (price > upper) {
    now.push(`The price, ${rupees(price)}, is ${rupees(price - upper)} above the Upper band (${rupees(upper)}). A close outside the band is a big move compared with how much this stock has swung over the last 20 days.`);
  } else if (price < lower) {
    now.push(`The price, ${rupees(price)}, is ${rupees(lower - price)} below the Lower band (${rupees(lower)}). A close outside the band is a big move compared with how much this stock has swung over the last 20 days.`);
  } else if (price >= middle) {
    now.push(`The price, ${rupees(price)}, is inside the band, in the upper half: ${rupees(price - middle)} above the Middle and ${rupees(upper - price)} below the Upper band.`);
  } else {
    now.push(`The price, ${rupees(price)}, is inside the band, in the lower half: ${rupees(middle - price)} below the Middle and ${rupees(price - lower)} above the Lower band.`);
  }
  const width = upper - lower;
  now.push(`The band is ${rupees(width)} wide, ${(100 * width / middle).toFixed(1)}% of the Middle. That measures how much the price has been moving lately, not its direction.`);

  const words = [
    'UPPER says Bearish (Overbought) when the price is above the Upper band, and Neutral otherwise. That is one textbook reading: a stretched price tends to slip back. The opposite reading is just as common: in a strong uptrend the price can ride along the Upper band for weeks.',
    'LOWER says Bullish (Oversold) when the price is below the Lower band, and Neutral otherwise. It is the same idea, mirrored, with the same caveat for downtrends.',
    'MIDDLE says Bullish when the price is above the Middle line and Bearish when it is below. The Middle line is the 20-day average, so this is the same word as the SMA 20 card above. It does not count as a separate confirmation.',
    UNTESTED,
  ];

  return { what, now, words };
}
