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
const { scoreIndexThrust } = require('./indexThrust');
const { noteOutcome } = require('../healthLog');
const { loadUniverseBaseline } = require('./universeBaseline');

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
    // The zero-skill line (signals/universeBaseline): the typical liquid
    // stock's excess on each firing's own date, and the median per-firing
    // difference from it. Null when the scorer was given no baseline.
    baselineMedianExcessPct: pct(s.baseline?.medianPct),
    vsBaselinePct: pct(s.baseline?.medianDiffPct),
    baselineN: s.baseline ? s.baseline.n : null,
    baselineMissing: s.baseline ? s.baseline.missing : null,
    // Unrounded for the same reason as `windows`.
    baselineWindows: s.baseline?.windows || null,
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
function headline(rows, { source, blockedReason, direction = 'bullish', benchmarkLabel = 'NIFTY', baseline = null } = {}) {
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
  if (mid.baselineN != null) return againstBaseline(mid, { direction, benchmarkLabel, baseline, sessions, measured, signed });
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

/**
 * The headline when a same-dates baseline was measured (see headline above
 * for the rest of the rules, which all still apply).
 *
 * The number on the badge stays excess over NIFTY 50; the COLOUR answers a
 * different question — did the firings beat the typical liquid stock on
 * their own dates? — the way indexThrust's badge colours against "any
 * session". With eight months of bhavcopy and regimes swinging from +3% to
 * −5% a fortnight, "vs NIFTY 50" mostly records when a signal fired; a pick
 * with no skill at all scores the baseline, not zero. So the noise line and
 * the direction are both read off the per-firing DIFFERENCE from the
 * baseline, on its own independent windows: −4.5% vs NIFTY 50 beside a
 * typical stock at −4.9% is a signal that did what any stock did, and it
 * stays grey however far it lagged NIFTY 50.
 */
function againstBaseline(mid, { direction, benchmarkLabel, baseline, sessions, measured, signed }) {
  const fmt = (x) => `${x > 0 ? '+' : ''}${x}%`;
  const base = mid.baselineMedianExcessPct;
  const diff = mid.vsBaselinePct;
  const floor = baseline?.floorLacs ? `₹${+(baseline.floorLacs / 100).toFixed(2)} crore` : 'the detectors\' turnover floor';
  const core = `${signed} vs ${benchmarkLabel} over ${sessions}d; typical stock same dates ${base == null ? '–' : fmt(base)} (n=${mid.n})`;
  const missing = mid.baselineMissing
    ? ` ${mid.baselineMissing} resolved firing${mid.baselineMissing === 1 ? ' falls on a date' : 's fall on dates'} the baseline has not reached yet, and ${mid.baselineMissing === 1 ? 'is' : 'are'} left out of this comparison.`
    : '';
  if (mid.baselineN < MIN_N) {
    return {
      state: 'thin',
      text: `${signed} vs ${benchmarkLabel} over ${sessions}d (n=${mid.n}) — same-dates baseline for only ${mid.baselineN}`,
      detail: `${measured}\n\nOnly ${mid.baselineN} of these firings can be compared with the typical stock on their own dates; ${MIN_N}+ are needed before a direction means anything.${missing}`,
    };
  }
  const zeroSkill = `On the same dates the typical liquid stock — the median of every NSE EQ stock with at least ${floor} median daily turnover — did ${fmt(base)} against ${benchmarkLabel} over the same ${sessions} sessions. A pick with no skill at all scores that, not zero, so that is the line this signal has to clear. Firing by firing, against the typical stock on its own date, the median difference was ${fmt(diff)}.${missing}`;
  const evidence = windowEvidence(mid.baselineWindows, { n: mid.baselineN, benchmarkLabel: 'the typical stock', sessions });
  const lead = `${measured}\n\n${zeroSkill}\n\n${evidence}`;

  if (!distinguishable(mid.baselineWindows, diff)) {
    const w = mid.baselineWindows;
    const few = w && w.n < 6
      ? ` With ${w.n} independent window${w.n === 1 ? '' : 's'}, even every one agreeing would be something a coin does often.`
      : '';
    const reading = direction === 'bearish'
      ? 'This signal claims weakness, and against the typical stock on the same dates the data cannot tell that claim apart from no claim at all: it neither held nor was refuted.'
      : `Against the typical stock on the same dates, the ${fmt(diff)} cannot be told apart from no edge at all${Math.abs(base ?? 0) > Math.abs(diff ?? 0) ? `; most of the ${signed} against ${benchmarkLabel} is what any stock did on those dates` : ''}.`;
    return { state: 'noise', text: `${core} — within noise`, detail: `${lead}${few}\n\n${reading}` };
  }

  if (direction === 'bearish') {
    const held = diff < 0;
    return {
      state: held ? 'held' : 'refuted',
      text: `${core} — warning ${held ? 'held' : 'did not hold'}`,
      detail: `${lead}\n\nThis signal claims weakness, so lagging the typical stock on the same dates is the claim HOLDING and beating it is the claim being refuted. ${held ? 'It held over this sample.' : 'It did not hold: the flagged stocks went on to beat the typical stock, which is evidence against acting on the warning.'}`,
    };
  }
  return {
    state: diff > 0 ? 'positive' : 'negative',
    text: core,
    detail: `${lead}\n\nThe colour is this difference, not the ${signed} against ${benchmarkLabel}: ${diff > 0 ? 'the firings beat what a pick with no skill would have done on the same dates' : 'the firings did worse than a pick with no skill would have on the same dates'}.`,
  };
}

/**
 * The lime bars on an index chart, as one entry. It does not come from
 * signal_emissions: signals/indexThrust.js measures it on NSE's index archive.
 *
 * The headline is counted by SESSION, not by firing. The indices the app
 * charts overlap — NIFTY 100, 200 and 500 largely hold the same stocks — so
 * one heavy market day fires a dozen of them, and counting each would be one
 * fact counted a dozen times, with an n that looks like evidence. The
 * per-firing figures stay in `perFiring` for anyone who wants them, and the
 * detail quotes the 10-session one beside the session figure.
 */
//
// Its own line on /status (scorecard-index-thrust): a failure here would
// otherwise show only as a grey badge on an index chart, which is exactly the
// kind of quiet failure that check exists to surface.
function indexThrustEntry(score = scoreIndexThrust, { note = noteOutcome } = {}) {
  const meta = signalMeta('index_volume_thrust');
  const base = {
    signal: 'index_volume_thrust', label: meta?.label || 'Volume thrust on an NSE index', description: meta?.description || null,
    source: 'reconstructed', market: 'IN', direction: 'bullish', firings: 0, symbols: 0, horizons: [],
  };
  let r;
  try { r = score({ horizons: HORIZONS }); } catch (e) {
    note('scorecard-index-thrust', { ok: false, error: e.message });
    return { ...base, headline: { state: 'no-data', text: 'Could not be scored', detail: `The NSE index archive could not be read: ${e.message}` } };
  }
  // Still filling is not a failure: the archive arrives in the background.
  if (!r.available) {
    note('scorecard-index-thrust', { ok: true, detail: 'index history still loading' });
    return { ...base, ruleVersion: r.ruleVersion, headline: { state: 'no-data', text: 'Index history loading', detail: r.reason } };
  }
  note('scorecard-index-thrust', { ok: true, detail: `${r.firings.length} firings on ${r.sessionsFired} sessions` });

  const rows = Object.entries(r.pooled).map(([horizon, p]) => ({
    horizon,
    baselineMedianExcessPct: pct(r.baseline?.[horizon]?.medianExcessPct),
    baselineHitRateExcessPct: rate(r.baseline?.[horizon]?.hitRateExcess),
    n: p.sessions,
    unresolved: p.unresolved,
    hitRatePct: rate(p.hitRate),
    medianPct: pct(p.medianPct),
    meanPct: pct(p.meanPct),
    nExcess: p.nExcess,
    medianExcessPct: pct(p.medianExcessPct),
    meanExcessPct: pct(p.meanExcessPct),
    hitRateExcessPct: rate(p.hitRateExcess),
    windows: p.windows || null,
    vsSession: p.vsSession ? { n: p.vsSession.n, medianDiffPct: pct(p.vsSession.medianDiffPct), windows: p.vsSession.windows || null } : null,
    underSampled: p.sessions < MIN_N,
    verdict: summarise({ n: p.sessions, medianPct: p.medianPct, medianExcessPct: p.medianExcessPct }, { minN: MIN_N }),
  }));
  const perFiring = present(r.stats);
  let h = headline(rows, { source: 'reconstructed', benchmarkLabel: 'NIFTY 50' });
  const mid = rows.find(x => x.horizon === '10d');
  const pf = perFiring.find(x => x.horizon === '10d');
  // The colour answers "better than an ordinary day?", not "above NIFTY 50?":
  // these indices sat above NIFTY 50 on most windows regardless, so a thrust
  // that merely matched that would otherwise show green. Both numbers are in
  // the text, so the comparison is on the badge itself. Held to the same
  // noise line as every other badge, on the paired per-session difference
  // and its independent windows (indexThrust.pooledBySession): over 2021-26
  // that difference is a few hundredths of a percent either way.
  const anyDay = mid?.baselineMedianExcessPct;
  const vs = mid?.vsSession;
  const judged = h.state === 'positive' || h.state === 'negative' || h.state === 'noise';
  const fmt = (x) => `${x > 0 ? '+' : ''}${x}%`;
  let real = null;
  if (judged && anyDay != null && vs?.n) {
    real = distinguishable(vs.windows, vs.medianDiffPct);
    h = {
      ...h,
      state: real ? (vs.medianDiffPct > 0 ? 'positive' : 'negative') : 'noise',
      text: `${fmt(mid.medianExcessPct)} vs NIFTY 50 over 10d; any session ${fmt(anyDay)} (n=${mid.n})${real ? '' : ' — within noise'}`,
    };
  }
  const lead = real != null
    ? [
      `After a thrust, the median excess over NIFTY 50 across the next 10 sessions was ${fmt(mid.medianExcessPct)}, over ${mid.n} sessions with one (${mid.hitRateExcessPct}% of them beat it).`,
      `On every session, thrust or not, these indices beat NIFTY 50 by a median ${fmt(anyDay)} (${mid.baselineHitRateExcessPct}% of sessions). Session by session, against the same indices from that same day, a thrust session's median difference was ${fmt(vs.medianDiffPct)}.`,
      vs.windows
        ? `Thrust sessions a few days apart share most of a 10-session path, so the ${vs.n} are grouped into independent 10-session windows: ${vs.windows.n} of them. In ${vs.windows.beat} the thrust beat an ordinary session and in ${vs.windows.lagged} it lagged${vs.windows.flat ? ` (${vs.windows.flat} level)` : ''}; a fair coin, tossed once per window, splits at least that unevenly ${chance(vs.windows.pValue)} of the time.`
        : 'How independent these sessions are was not measured, so no direction is claimed for them.',
      real
        ? `So a thrust ${vs.medianDiffPct > 0 ? 'added to' : 'did worse than'} what holding these indices did anyway.`
        : `That cannot be told apart from no difference: a thrust did not change what holding these indices did anyway.`,
    ].join(' ')
    : h.state === 'thin'
      ? `Only ${mid.n} sessions with a thrust have resolved at 10 sessions; ${MIN_N}+ are needed before a direction means anything.`
      : h.detail;
  const detail = [
    lead,
    `Counted by session: on a day several indices thrust together, their average is one observation. ${r.firings.length} firings across ${r.indicesWithData} charted indices fell on ${r.sessionsFired} sessions, ${r.firstFired} to ${r.lastFired}.`,
    pf?.nExcess ? `Counting every index separately instead: median 10-session excess ${pf.medianExcessPct}% over ${pf.nExcess} firings.` : null,
    `Reconstructed from NSE's index archive (${r.period.first} to ${r.period.last}, ${r.period.sessions} sessions), which is not revised, by the detector the stock signal uses. Nothing is recorded live yet.`,
    r.holes ? `${r.holes} day(s) of the archive could not be used and scoring starts after the last of them.` : null,
  ].filter(Boolean).join('\n\n');

  return {
    ...base,
    ruleVersion: r.ruleVersion,
    firings: r.firings.length,
    symbols: r.indicesWithData,
    sessions: r.sessionsFired,
    firstFired: r.firstFired,
    lastFired: r.lastFired,
    horizons: rows,
    perFiring,
    universe: r.universe,
    period: r.period,
    headline: { ...h, detail },
  };
}

/** Score every signal in the registry. */
async function runSignalScorecard({ fetchRows = fetchEmissions, context = buildMarketContext, indexThrust = indexThrustEntry, baseline = loadUniverseBaseline } = {}) {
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

  // Measured from the NSE archive on disk, not from signal_emissions, so it is
  // there whether or not the table has rows.
  const indexEntry = indexThrust();

  if (!groups.size) {
    return {
      params: { horizons: HORIZONS, minN: MIN_N },
      currentRuleVersions,
      signals: [indexEntry, ...blocked],
      calendarGaps: [],
      caveats: ['signal_emissions is empty — run `node signals/backfill.js` after creating the table (see migrate_signal_emissions.js).'],
      generatedAt: new Date().toISOString(),
    };
  }

  const since = all.reduce((min, e) => (e.date < min ? e.date : min), all[0].date);
  const symbols = [...new Set(all.map(e => e.symbol))];
  const ctx = await context(symbols, since);
  // The same-dates zero-skill line, written by the universeBaseline daily job.
  // Absent (job not run yet), every badge falls back to the NIFTY 50 window
  // test alone, and a caveat below says so.
  let base = null;
  try { base = baseline(); } catch { base = null; }
  const opts = { horizons: HORIZONS, benchmark: ctx.benchmark, costModel: DEFAULT_COST_MODEL, baselineByDate: base?.series || null };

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
      headline: headline(rows, { source, direction: meta?.direction, benchmarkLabel: 'NIFTY 50', baseline: base }),
    });
  }

  signals.push(indexEntry);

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
    params: {
      horizons: HORIZONS, minN: MIN_N, benchmark: ctx.benchmarkSymbol, costModel: DEFAULT_COST_MODEL,
      baseline: base ? { label: base.label, diffLabel: base.diffLabel, floorLacs: base.floorLacs, through: base.bhavLast, generatedAt: base.generatedAt } : null,
    },
    currentRuleVersions,
    period: { first: since, calendarSessions: ctx.calendar.length },
    calendarGaps: ctx.calendarGaps,
    signals: [...signals, ...neverFired, ...blocked],
    caveats: [
      ...(ctx.calendarGaps.length
        ? [`nse_bhavcopy is missing ${ctx.calendarGaps.length} session(s) the index traded (${ctx.calendarGaps.join(', ')}). Horizons use the merged calendar so spacing stays right; firings entering or exiting on those dates are unresolved.`]
        : []),
      'Excess is over NIFTY 50. Raw return is shown too, but in a rising market it flatters every signal.',
      base
        ? `Each firing is also compared with the typical liquid stock on its own date — the median excess over NIFTY 50 of every NSE EQ stock with at least ₹${+(base.floorLacs / 100).toFixed(2)} crore median daily turnover, over the same window. A pick with no skill scores that, not zero, and over a history this short (bhavcopy from 2026-04-02) "vs NIFTY 50" swings with the regime: the typical stock beat NIFTY 50 by about 3% over ten sessions in April and lagged it by about 5% in October. So the badge number is still excess over NIFTY 50, but its colour and its noise test are on the per-firing difference from the typical stock. Baseline built through ${base.bhavLast}.`
        : 'The same-dates baseline (the typical liquid stock on each firing\'s own dates) is not available — the universe-baseline daily job has not written backend/data/universe-baseline/series.json yet — so badges are coloured on excess over NIFTY 50 alone, which over this short history mostly measures when a signal fired.',
      'Firings overlap: many symbols fire on the same day for the same market-wide reason, and firings days apart share most of a 10-session path, so n overstates how much independent evidence there is. Badges therefore group firings into independent 10-session windows and sign-test the median on those; a result a fair coin would produce more than 5% of the time shows as "within noise", in grey, with its number still shown.',
      'index_volume_thrust is measured on NSE\'s index archive rather than signal_emissions, and its headline counts sessions, not firings, because the charted indices overlap.',
      'Entry at the firing day close. Net long-holding returns assume 10 bps fees and 5 bps slippage per side, illustratively; these are not actual broker charges. Adverse moves use subsequent daily lows. Missing lows are unresolved.',
      'Rule versions and recorded/reconstructed sources are measured separately. Legacy rows have unknown rule versions and inputs. A floor of ₹1 crore median daily turnover applies to price detectors.',
      '`reconstructed` signals were recomputed from stored OHLC after the fact — faithful, since bhavcopy is not revised and the detectors are causal, but weaker evidence than `recorded`.',
      'Recent firings have not had time to resolve at the longer horizons; they are counted as unresolved, never as flat.',
    ],
    generatedAt: new Date().toISOString(),
  };
}

module.exports = { runSignalScorecard, indexThrustEntry, headline, present, attachMeta, fetchEmissions, HORIZONS, MIN_N };
