import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { VIX_ZONES } from '../components/vixZones.js'
import { forwardReturnStudy } from './vixAnalytics.js'
import { hasAnyTrigger, ANY_TRIGGER_TITLE } from './alertTriggers.js'
import { sectorLabel } from './sectorLabel.js'

const require = createRequire(import.meta.url)
const { signalMeta } = require('../../../backend/signals/registry.js')

const ORDERS = /\b(buy|sell|short|hedg\w*|avoid|tighten|reduce|favou?r|opportunit\w*|greedy|exits?|conviction|trap|reliable|do not touch)\b/i
const quadrantOf = (r, m) => r >= 100 ? (m >= 100 ? 'Leading' : 'Weakening') : (m >= 100 ? 'Improving' : 'Lagging')
const pts = (...a) => a.map(([rsRatio, rsMomentum]) => ({ rsRatio, rsMomentum }))
const at = (series, score, dayChange = 0) => sectorLabel({ series, score, dayChange, quadrantOf, quadrant: quadrantOf(series.at(-1).rsRatio, series.at(-1).rsMomentum) })

test('VIX bands describe the level and give no orders', () => {
  for (const z of VIX_ZONES) assert.doesNotMatch(`${z.label} ${z.read}`, ORDERS)
  const page = readFileSync(new URL('../pages/VixIndex.jsx', import.meta.url), 'utf8')
  assert.doesNotMatch(page, /favou?red|buy |sell |premium-selling|VOL (CHEAP|RICH)/i)
})

test('every sector label is reachable and gives no orders', () => {
  const all = [
    at(pts([103, 101.5], [104, 103]), 95), at(pts([103, 103], [103, 101]), 70),
    at(pts([97, 100], [97, 101], [98, 102], [98, 103]), 70), at(pts([97, 97], [98, 98]), 40),
    at(pts([98, 99], [97, 98]), 40, 2), at(pts([102, 99], [101, 98]), 40, -1),
    at(pts([95, 95], [94, 94]), 10), at(pts([100, 100], [100, 100]), 50),
  ]
  assert.deepEqual(all.map(l => l.label), ['LEADING, STRONG', 'LEADING, SLOWING', 'IMPROVING, RISING', 'LAGGING, STEADIER', 'UP TODAY, LAGGING', 'WEAKENING', 'WEAK ON BOTH', '⚖️ NEUTRAL'])
  for (const l of all) assert.doesNotMatch(`${l.label} ${l.title} ${l.logicDesc}`, ORDERS)
})

test('no points or no score is neutral, not a call', () => {
  assert.equal(sectorLabel({ quadrantOf, score: 99 }).label, '⚖️ NEUTRAL')
  assert.equal(at(pts([104, 103]), null).label, '⚖️ NEUTRAL')
})

test('the any-trigger filter keeps its four conditions', () => {
  assert.equal(hasAnyTrigger({}), false)
  assert.equal(hasAnyTrigger({ volSurge: 1.2, volumeConfirmedSide: 'down' }), false)
  for (const s of [{ supertrend: { flippedToBull: true } }, { divergence: 'BUY SETUP' }, { isBreakout: true }, { volSurge: 1.2, volumeConfirmedSide: 'up' }]) assert.equal(hasAnyTrigger(s), true)
  assert.match(ANY_TRIGGER_TITLE, /not been measured/)
})

test('the VIX study shows what any day did, and counts separate stretches', () => {
  // VIX alternates between two bands while NIFTY rises steadily: the band
  // looks bullish until it is set beside every other day.
  const n = 100
  const vix = Array.from({ length: n }, (_, i) => (i % 2 ? 10 : 20))
  const nifty = Array.from({ length: n }, (_, i) => 100 * 1.001 ** i)
  const h = forwardReturnStudy(vix, nifty, 10, [10]).horizons[0]
  assert.equal(h.n, 45)
  assert.equal(h.windows, 9)
  assert.ok(h.median > 0)
  assert.ok(Math.abs(h.median - h.anyMedian) < 1e-9)
  assert.equal(h.anyHitRate, 100)
})

// Every badge on screen names a claim the registry can answer for.
test('every SignalScore and ScoredFilter names a registered signal', () => {
  const src = new URL('../', import.meta.url)
  const names = new Set()
  for (const f of readdirSync(src, { recursive: true }).filter(f => f.endsWith('.jsx'))) {
    for (const m of readFileSync(new URL(f, src), 'utf8').matchAll(/<(?:SignalScore|ScoredFilter)\s[^>]*?signal="([^"]+)"/g)) names.add(m[1])
  }
  assert.ok(names.size > 15)
  for (const n of names) assert.ok(signalMeta(n), `"${n}" is not in backend/signals/registry.js`)
  for (const n of ['alert_any_trigger', 'us_trend_position', 'sector_position_label']) assert.ok(names.has(n) && signalMeta(n).blockedReason, n)
})
