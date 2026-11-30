const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { buildUsRotationScorecard } = require('./scorecard');
const { US_RRG_KEYS, US_RRG_THEME_KEYS, US_RRG_BENCHMARK } = require('./universe');

// Deterministic daily bars per symbol: each its own seeded walk around a
// benchmark drifting up, long enough for the 77-week warm-up and entries.
function walk(seed, drift, vol, nDays = 1100) {
  let s = seed; const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648 - 0.5; };
  const out = []; const d = new Date('2021-01-04T05:00:00Z'); let p = 100, v = 0;
  while (out.length < nDays) {
    if (d.getUTCDay() % 6 !== 0) { v = v * 0.97 + rnd() * vol; p *= 1 + drift + v; out.push({ date: d.toISOString(), close: p, low: p * 0.99, high: p * 1.01 }); }
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
const BARS = {
  [US_RRG_BENCHMARK]: walk(11, 0.0003, 0.004),
  XLK: walk(23, 0.0003, 0.012), XLE: walk(37, 0.0002, 0.012), SMH: walk(41, 0.0004, 0.012), ICLN: walk(53, 0.0002, 0.014),
  ROBO: walk(67, 0.0003, 0.012),
};
const fetchFrom = (bars) => async (symbols) => Object.fromEntries(symbols.filter(s => bars[s]).map(s => [s, bars[s]]));
const now = new Date('2030-01-01T00:00:00Z');
const noRecorded = async () => [];
const sectorRows = (card) => card.signals.filter(s => !s.group);

describe('the RRG scorecard with a theme pool', () => {
  test('the universe keeps themes out of the sector pool', () => {
    assert.ok(US_RRG_THEME_KEYS.includes('ROBO'));
    for (const k of US_RRG_THEME_KEYS) assert.ok(!US_RRG_KEYS.includes(k), `${k} would be pooled with the sectors`);
    assert.ok(!US_RRG_KEYS.includes(US_RRG_BENCHMARK) && !US_RRG_THEME_KEYS.includes(US_RRG_BENCHMARK));
  });

  // The promise made when the theme was added: the sector rows are exactly
  // what they would be if it did not exist.
  test('the sector half is identical with and without the theme in the feed', async () => {
    const withTheme = await buildUsRotationScorecard({ fetchBars: fetchFrom(BARS), recordedRows: noRecorded, now });
    const { ROBO, ...noTheme } = BARS; // eslint-disable-line no-unused-vars
    const without = await buildUsRotationScorecard({ fetchBars: fetchFrom(noTheme), recordedRows: noRecorded, now });
    assert.deepEqual(sectorRows(withTheme), sectorRows(without));
    assert.deepEqual(withTheme.coverage, without.coverage);
    assert.equal(withTheme.ruleVersion, without.ruleVersion);
    assert.equal(without.themes, null);
    assert.ok(sectorRows(withTheme).some(s => s.firings > 0));
  });

  test('the theme is scored as its own pool, labelled from the registry, and too thin to judge', async () => {
    const card = await buildUsRotationScorecard({ fetchBars: fetchFrom(BARS), recordedRows: noRecorded, now });
    assert.deepEqual(card.themes.keys, ['ROBO']);
    assert.equal(card.themes.coverage.sectors, 1);
    const theme = card.signals.filter(s => s.group === 'theme');
    assert.equal(theme.length, 8);
    for (const s of theme) {
      assert.match(s.signal, /^us_rrg_theme_enter_/);
      assert.match(s.label, /^RRG theme: entered /);
      assert.ok(s.description);
      // One fund cannot reach MIN_N entries per quadrant; the badge must say so.
      assert.ok(['thin', 'no-data'].includes(s.headline.state), `${s.signal}/${s.source} reads ${s.headline.state}`);
    }
    assert.ok(card.notes.some(n => /us_rrg_theme_enter_/.test(n)));
  });

  test('each pool reads back only its own recorded rows', async () => {
    const asked = [];
    const recordedRows = async ({ group } = {}) => {
      asked.push(group);
      return group === 'theme'
        ? [{ signal: 'us_rrg_theme_enter_leading', symbol: 'ROBO', date: '2023-06-02' }]
        : [{ signal: 'us_rrg_enter_leading', symbol: 'XLK', date: '2023-06-02' }];
    };
    const card = await buildUsRotationScorecard({ fetchBars: fetchFrom(BARS), recordedRows, now });
    assert.deepEqual(asked, [null, 'theme']);
    const rec = (name) => card.signals.find(s => s.signal === name && s.source === 'recorded');
    assert.equal(rec('us_rrg_enter_leading').firings, 1);
    assert.equal(rec('us_rrg_theme_enter_leading').firings, 1);
    assert.equal(rec('us_rrg_enter_leading').symbols, 1);
  });

  test('a theme read that fails is reported, and costs the sectors nothing', async () => {
    const recordedRows = async ({ group } = {}) => {
      if (group === 'theme') throw new Error('timeout');
      return [{ signal: 'us_rrg_enter_leading', symbol: 'XLK', date: '2023-06-02' }];
    };
    const card = await buildUsRotationScorecard({ fetchBars: fetchFrom(BARS), recordedRows, now });
    assert.match(card.recordedError, /theme: timeout/);
    assert.equal(card.signals.find(s => s.signal === 'us_rrg_enter_leading' && s.source === 'recorded').firings, 1);
  });
});

// Where the theme's registry entries live decides whether adding them forks
// the price detectors' rule version (CLAUDE.md, "rule versions"): below the
// BLOCKED_SIGNALS marker they are description, above it they are detector.
test('the theme entries sit below the line the price rule version hashes', () => {
  const { readFileSync } = require('fs');
  const { detectorSourceOf } = require('../signals/ruleVersions');
  const src = readFileSync(require.resolve('../signals/registry'), 'utf8');
  assert.ok(src.includes('us_rrg_theme_enter_'));
  assert.ok(!detectorSourceOf(src).includes('us_rrg_theme_enter_'));
  assert.ok(!detectorSourceOf(src).includes('us_rrg_enter_'));
});
