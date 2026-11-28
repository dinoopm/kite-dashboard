// ─── Scoring every signal the app publishes ──────────────────────────────────
//
// Reads signal_emissions and reports, per signal, what actually happened next.
// The point is coverage: a dashboard where one signal is validated and twelve
// are not is a dashboard where the user cannot tell which is which. Every entry
// in the registry appears in this output — including the ones that fired zero
// times and the ones that cannot be scored yet, each with the reason attached.
//
// Signals are scored separately by `source`, never pooled:
//
//   recorded      the row was written the day it fired, before the outcome
//                 existed. The only true out-of-sample evidence here.
//   reconstructed recomputed from stored OHLC. Bhavcopy is not revised and the
//                 detectors are causal, so this is faithful — but it was
//                 assembled after the fact, and pooling it with recorded rows
//                 would launder the weaker evidence into the stronger.

const { scoreSignal, summarise, distinguishable, DEFAULT_COST_MODEL } = require('../signalScoring');
const { normalizeEmission } = require('./audit');
const { createClient } = require('../auth/database');
const { PRICE_RULE_VERSION } = require('./ruleVersions');
const { fetchAllKeyset, buildMarketContext } = require('./marketSeries');
const { ALL_SIGNALS, PRICE_SIGNALS, BLOCKED_SIGNALS, signalMeta } = require('./registry');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

const currentRuleVersions = Object.fromEntries(PRICE_SIGNALS.map(signal => [signal.name, PRICE_RULE_VERSION]));

const HORIZONS = [5, 10, 22];
// Below this, `summarise` refuses to call a direction. Reported anyway, so an
// under-sampled signal is visibly under-sampled instead of merely absent.
const MIN_N = 20;

// Reading signal_emissions.
//
// Paged by primary key, not by offset in date order — see fetchAllKeyset for
// why the old query stopped returning at all. And the four fields taken from
// `meta` are no longer extracted per row: a versioned row's meta is ~30 KB
// (it carries the full input snapshot), so pulling four paths out of a
// thousand of them is a statement timeout on its own. Those fields are a
// property of the signal NAME, not of the row — the name is
// `<signal>@<ruleVersion>`, and the cost model is part of what the rule
// version fingerprints — so they are read once per name, from its first and
// last row. If the two ever disagree, that name alone is read row by row, in
// pages small enough to finish. Nothing is assumed that is not checked.
//
// The rows are then put back into the order the rest of this file was written
// against (date, signal, symbol): firstFired / lastFired below read the first
// and last date of each group.
const EMISSION_KEY = ['signal', 'snap_date', 'symbol'];
const META_COLS = 'canonicalSignal:meta->>signal,ruleVersion:meta->>ruleVersion,costModel:meta->costModel,inputSnapshot:meta->>inputSnapshot';
const META_FIELDS = ['canonicalSignal', 'ruleVersion', 'costModel', 'inputSnapshot'];
const byDateSignalSymbol = (a, b) =>
  (a.snap_date < b.snap_date ? -1 : a.snap_date > b.snap_date ? 1 : 0)
  || (a.signal < b.signal ? -1 : a.signal > b.signal ? 1 : 0)
  || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0);
const pick = (row) => Object.fromEntries(META_FIELDS.map(f => [f, row?.[f] ?? null]));

async function sampleMeta(name, ascending) {
  const { data, error } = await supabase.from('signal_emissions').select(META_COLS).eq('signal', name)
    .order('snap_date', { ascending }).order('symbol', { ascending }).limit(1);
  if (error) throw new Error(`signal_emissions: ${error.message}`);
  return data?.[0] || null;
}
const exactMeta = (name) => fetchAllKeyset('signal_emissions', `signal,snap_date,symbol,${META_COLS}`, EMISSION_KEY,
  (q) => q.eq('signal', name), { page: 200 });

/**
 * Attach the meta-derived fields to light rows. `sample` and `exact` are
 * injectable so the agreement rule can be tested without a database.
 */
async function attachMeta(rows, { sample = sampleMeta, exact = exactMeta, concurrency = 6 } = {}) {
  const names = [...new Set(rows.map(r => r.signal))];
  const shared = new Map();   // name → fields every row of it shares
  const perRow = new Map();   // name → Map(key → fields), only where rows differ
  let next = 0;
  const worker = async () => {
    while (next < names.length) {
      const name = names[next++];
      const [first, last] = await Promise.all([sample(name, true), sample(name, false)]);
      if (JSON.stringify(pick(first)) === JSON.stringify(pick(last))) { shared.set(name, pick(first)); continue; }
      const each = await exact(name);
      perRow.set(name, new Map(each.map(r => [`${r.snap_date}|${r.symbol}`, pick(r)])));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, names.length) }, worker));
  return rows.map(r => ({ ...r, ...(shared.get(r.signal) || perRow.get(r.signal)?.get(`${r.snap_date}|${r.symbol}`) || pick(null)) }));
}

async function fetchEmissions() {
  const light = await fetchAllKeyset('signal_emissions', 'signal,snap_date,symbol,source',
    EMISSION_KEY, (q) => q.not('signal', 'like', 'technical_alert/%'));
  const rows = await attachMeta(light.filter(row => !row.signal.startsWith('technical_alert/')));
  return rows.sort(byDateSignalSymbol).map(normalizeEmission);
}

const pct = (x) => (x == null ? null : +x.toFixed(2));
const rate = (x) => (x == null ? null : +(x * 100).toFixed(1));

function present(stats) {
  return Object.entries(stats).map(([horizon, s]) => ({
    horizon,
    n: s.n,
    unresolved: s.unresolved,
    hitRatePct: rate(s.hitRate),
    medianPct: pct(s.medianPct),
    meanPct: pct(s.meanPct),
    nExcess: s.nExcess,
    medianExcessPct: pct(s.medianExcessPct),
    meanExcessPct: pct(s.meanExcessPct),
    hitRateExcessPct: rate(s.hitRateExcess),
    // Not rounded: headline() compares pValue with NOISE_ALPHA, and rounding
    // first could carry a 0.0504 across the line.
    windows: s.windows || null,
    nNet: s.nNet,
    medianNetPct: pct(s.medianNetPct),
    meanNetPct: pct(s.meanNetPct),
    hitRateNetPct: rate(s.hitRateNet),
    outcomesAfterCosts: s.outcomesAfterCosts,
    nAdverse: s.nAdverse,
    adverseUnresolved: s.adverseUnresolved,
    medianMaxAdversePct: pct(s.medianMaxAdversePct),
    worstMaxAdversePct: pct(s.worstMaxAdversePct),
    underSampled: s.n < MIN_N,
    verdict: summarise(s, { minN: MIN_N }),
  }));
}

// How often a fair coin would do it, in words a badge tooltip can carry.
const chance = (p) => (p < 0.001 ? 'less than 0.1%' : `${+(p * 100).toFixed(p < 0.1 ? 1 : 0)}%`);

/**
 * The independent-window evidence behind a headline, as a sentence. Shown on
 * BOTH sides of the noise line, so a coloured badge carries the same count a
 * grey one does and the reader can see how close it came.
 */
function windowEvidence(w, { n, benchmarkLabel, sessions }) {
  if (!w) return `How independent these ${n} firings are was not measured, so no direction is claimed for them.`;
  return `Firings a few sessions apart share most of a ${sessions}-session path, and many symbols firing on one day are close to one observation, so the ${n} firings are grouped into independent ${sessions}-session windows: ${w.n} of them. ${w.beat} beat ${benchmarkLabel} and ${w.lagged} lagged${w.flat ? ` (${w.flat} level)` : ''}; a fair coin, tossed once per window, splits at least that unevenly ${chance(w.pValue)} of the time.`;
}

/**
 * The headline a UI can put next to the signal itself.
 *
 * Deliberately blunt and deliberately conservative: it reports the middle
 * horizon only, refuses to speak below MIN_N, and leads with excess over the
 * index rather than raw return, because raw return mostly measures the market
 * and would flatter every signal in a rising one.
 *
 * Past MIN_N, a median is only given a colour when it stands apart from noise
 * (signalScoring.distinguishable: a sign test over independent windows, not
 * firings). Otherwise the state is `noise` — grey, number still shown — for
 * bullish and bearish signals alike. +0.08% on 330 firings that fall in
 * seventeen windows is not a finding, and green would say it was.
 */
function headline(rows, { source, blockedReason, direction = 'bullish', benchmarkLabel = 'NIFTY' } = {}) {
  if (blockedReason) return { state: 'unscoreable', text: 'Cannot be scored yet', detail: blockedReason };
  const mid = rows.find(r => r.horizon === '10d') || rows[0];
  if (!mid || !mid.n) return { state: 'no-data', text: 'No resolved firings yet', detail: 'Nothing has fired long enough ago to have an outcome.' };
  if (mid.underSampled) return { state: 'thin', text: `n=${mid.n} — too few to judge`, detail: `Needs ${MIN_N}+ resolved firings before a direction means anything.` };
  const edge = mid.medianExcessPct;
  if (edge == null) return { state: 'no-benchmark', text: `median ${mid.medianPct}% (no benchmark)`, detail: 'Index unavailable, so this is raw return and mostly reflects the market.' };
  const sessions = parseInt(mid.horizon, 10) || 10;
  const measured = `Median ${edge > 0 ? 'beat' : edge < 0 ? 'lagged' : 'matched'} the index${edge ? ` by ${Math.abs(edge)}%` : ''} over ${sessions} sessions across ${mid.n} resolved firings${source === 'reconstructed' ? ', reconstructed from stored prices' : ''}.`;
  const signed = `${edge > 0 ? '+' : ''}${edge}%`;
  const sign = `${signed} vs ${benchmarkLabel} over ${sessions}d (n=${mid.n})`;
  const evidence = windowEvidence(mid.windows, { n: mid.n, benchmarkLabel, sessions });

  // The noise line, before direction: a warning is held to it exactly as a
  // buy is, so a warning that "did not hold" by 0.05% is not called refuted.
  if (!distinguishable(mid.windows, edge)) {
    const few = mid.windows && mid.windows.n < 6
      ? ` With ${mid.windows.n} independent window${mid.windows.n === 1 ? '' : 's'}, even every one agreeing would be something a coin does often.`
      : '';
    const reading = direction === 'bearish'
      ? 'This signal claims weakness, and the data cannot tell that claim apart from no claim at all: it neither held nor was refuted.'
      : `The ${signed} cannot be told apart from no edge at all.`;
    return {
      state: 'noise',
      text: `${sign} — within noise`,
      detail: `${measured}\n\n${evidence}${few}\n\n${reading}`,
    };
  }

  // A bearish signal is a warning, so the arithmetic that VINDICATES it is the
  // opposite of the arithmetic that vindicates a buy. Reusing the bullish
  // states here would paint a warning that correctly called weakness in the
  // colour this app uses for "beat the index" — the single most misreadable
  // thing a badge could do — so warnings get their own two states and never
  // borrow the green one.
  if (direction === 'bearish') {
    const held = edge < 0;
    return {
      state: held ? 'held' : 'refuted',
      text: `${sign} — warning ${held ? 'held' : 'did not hold'}`,
      detail: `${measured}\n\n${evidence}\n\nThis signal claims weakness, so lagging the index is the claim HOLDING and beating it is the claim being refuted. ${held ? 'It held over this sample.' : 'It did not hold: the flagged bars went on to beat the index, which is evidence against acting on the warning.'}`,
    };
  }

  return {
    state: edge > 0 ? 'positive' : 'negative',
    text: sign,
    detail: `${measured}\n\n${evidence}`,
  };
}

/** Score every signal in the registry. */
async function runSignalScorecard({ fetchRows = fetchEmissions, context = buildMarketContext } = {}) {
  // A market-wide US severity observation must never be scored against NIFTY.
  // Blocked entries remain visibly unvalidated in the registry output below.
  const all = (await fetchRows()).filter(row => {
    const meta = signalMeta(row.signal);
    return meta?.market !== 'US' && !meta?.blockedReason;
  });

  // Group by (signal, source) — the split is the point, so it happens before
  // anything is measured rather than being a filter applied afterwards.
  const groups = new Map();
  for (const e of all) {
    const key = `${e.signal}|${e.source || 'reconstructed'}|${e.ruleVersion}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }

  const signals = [];
  const blocked = BLOCKED_SIGNALS.map(s => ({
    signal: s.name, label: s.label, source: s.source,
    // For the Track Record page, which lists every claim with what it is and
    // which market it speaks about. Additive: the badges read only `headline`.
    description: s.description || null, market: s.market || 'IN',
    firings: 0, symbols: 0, horizons: [],
    headline: headline([], { blockedReason: s.blockedReason }),
  }));

  if (!groups.size) {
    return {
      params: { horizons: HORIZONS, minN: MIN_N },
      currentRuleVersions,
      signals: [...blocked],
      calendarGaps: [],
      caveats: ['signal_emissions is empty — run `node signals/backfill.js` after creating the table (see migrate_signal_emissions.js).'],
      generatedAt: new Date().toISOString(),
    };
  }

  const since = all.reduce((min, e) => (e.date < min ? e.date : min), all[0].date);
  const symbols = [...new Set(all.map(e => e.symbol))];
  const ctx = await context(symbols, since);
  const opts = { horizons: HORIZONS, benchmark: ctx.benchmark, costModel: DEFAULT_COST_MODEL };

  for (const [key, emissions] of groups) {
    const [name, source, ruleVersion] = key.split('|');
    const meta = signalMeta(name);
    const rows = present(scoreSignal(emissions, ctx.seriesBySymbol, opts));
    const dates = [...new Set(emissions.map(e => e.date))];
    signals.push({
      signal: name,
      label: meta?.label || name,
      description: meta?.description || null,
      source,
      ruleVersion,
      currentRules: currentRuleVersions[name] ? ruleVersion === currentRuleVersions[name] : null,
      inputSnapshots: emissions.filter(e => e.inputsRecorded || e.inputs).length,
      firings: emissions.length,
      symbols: new Set(emissions.map(e => e.symbol)).size,
      firstFired: dates[0],
      lastFired: dates[dates.length - 1],
      direction: meta?.direction || 'bullish',
      horizons: rows,
      headline: headline(rows, { source, direction: meta?.direction }),
    });
  }

  // Registry entries that have never fired still belong in the output — a
  // signal shipping in the UI with no emissions is a recording bug, and
  // omitting it would hide exactly that.
  const seen = new Set(signals.map(s => s.signal));
  const neverFired = ALL_SIGNALS
    // market:'US' entries are recorded and scored by their own endpoint (see
    // registry); listing them here as "never recorded" would be false.
    .filter(s => !seen.has(s.name) && !s.blockedReason && s.market !== 'US')
    .map(s => ({
      signal: s.name, label: s.label, source: s.source, direction: s.direction || 'bullish',
      description: s.description || null,
      firings: 0, symbols: 0, horizons: [],
      // "Check the recorder" is the right default — a signal shipping in the UI
      // with no emissions is usually a recording bug. It is the WRONG message
      // for a signal already measured to be unreachable, where the empty row is
      // the finding rather than a fault, so such an entry carries its own note.
      headline: {
        state: 'no-data',
        text: s.neverFiredNote ? 'Never fires' : 'Never recorded',
        detail: s.neverFiredNote || 'This signal is in the registry but nothing has been written for it — check the recorder.',
      },
    }));

  signals.sort((a, b) => b.firings - a.firings);

  return {
    params: { horizons: HORIZONS, minN: MIN_N, benchmark: ctx.benchmarkSymbol, costModel: DEFAULT_COST_MODEL },
    currentRuleVersions,
    period: { first: since, calendarSessions: ctx.calendar.length },
    calendarGaps: ctx.calendarGaps,
    signals: [...signals, ...neverFired, ...blocked],
    caveats: [
      ...(ctx.calendarGaps.length
        ? [`nse_bhavcopy is missing ${ctx.calendarGaps.length} session(s) the index traded (${ctx.calendarGaps.join(', ')}). Horizons use the merged calendar so spacing stays right; firings entering or exiting on those dates are unresolved.`]
        : []),
      'Excess is over NIFTY 50. Raw return is shown too, but in a rising market it flatters every signal.',
      'Firings overlap: many symbols fire on the same day for the same market-wide reason, and firings days apart share most of a 10-session path, so n overstates how much independent evidence there is. Badges therefore group firings into independent 10-session windows and sign-test the median on those; a result a fair coin would produce more than 5% of the time shows as "within noise", in grey, with its number still shown.',
      'Entry at the firing day close. Net long-holding returns assume 10 bps fees and 5 bps slippage per side, illustratively; these are not actual broker charges. Adverse moves use subsequent daily lows. Missing lows are unresolved.',
      'Rule versions and recorded/reconstructed sources are measured separately. Legacy rows have unknown rule versions and inputs. A floor of ₹1 crore median daily turnover applies to price detectors.',
      '`reconstructed` signals were recomputed from stored OHLC after the fact — faithful, since bhavcopy is not revised and the detectors are causal, but weaker evidence than `recorded`.',
      'Recent firings have not had time to resolve at the longer horizons; they are counted as unresolved, never as flat.',
    ],
    generatedAt: new Date().toISOString(),
  };
}

module.exports = { runSignalScorecard, headline, present, attachMeta, fetchEmissions, HORIZONS, MIN_N };
