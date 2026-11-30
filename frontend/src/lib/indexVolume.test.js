import { test } from 'node:test'
import assert from 'node:assert/strict'
import { wantsIndexVolume, alignIndexVolume, indexVolumeUrl, indexVolumeStats } from './indexVolume.js'
import { volumeStats } from './volumeThrust.js'

const bar = (date, volume = 0) => ({ date, open: 1, high: 1, low: 1, close: 1, volume })
const key = (b) => b.date

test('asked for only on an Indian chart whose candles carry no volume', () => {
  const index = [bar('2026-11-24'), bar('2026-11-25')]
  const stock = [bar('2026-11-24', 120), bar('2026-11-25', 90)]
  assert.equal(wantsIndexVolume({ bars: index, market: 'IN', symbol: 'NIFTY IT' }), true)
  assert.equal(wantsIndexVolume({ bars: stock, market: 'IN', symbol: 'INFY' }), false) // own volume is never replaced
  assert.equal(wantsIndexVolume({ bars: index, market: 'US', symbol: 'SPX' }), false)
  assert.equal(wantsIndexVolume({ bars: index, market: 'IN', symbol: '' }), false)
  assert.equal(wantsIndexVolume({ bars: [], market: 'IN', symbol: 'NIFTY IT' }), false)
})

// A missing day must be a gap. Shifting the next day's figure onto it would
// put one session's volume under another session's candle.
test('lined up by trading date; a day the archive lacks is a gap, never a neighbour', () => {
  const bars = [bar('2026-11-20'), bar('2026-11-23'), bar('2026-11-24'), bar('2026-11-25')]
  const series = [
    { date: '2026-11-20', volume: 300 },
    { date: '2026-11-23', volume: 0 }, // "-" or zero is not drawn as a bar
    { date: '2026-11-25', volume: 500 },
    { date: '2026-11-26', volume: 700 }, // no candle for it yet
  ]
  assert.deepEqual(alignIndexVolume(bars, series, key), [300, null, null, 500])
  assert.deepEqual(alignIndexVolume(bars, null, key), [null, null, null, null])
})

test('the symbol is encoded, spaces and all', () => {
  assert.equal(indexVolumeUrl('NIFTY OIL AND GAS'), '/api/index-volume?symbol=NIFTY%20OIL%20AND%20GAS')
})

// Closes rising one point a day, so every bar is an "up close" and only the
// volume decides whether a bar is lime.
const rising = (n) => Array.from({ length: n }, (_, i) => ({ close: 100 + i }))
const flat = (n, v = 100) => Array.from({ length: n }, () => v)

test('index thrust: with every volume known it is exactly the stock rule', () => {
  const vols = flat(60)
  vols[40] = 250 // 2.5x the baseline on an up close
  const bars = rising(60)
  const ix = indexVolumeStats(bars, vols)
  const st = volumeStats(bars.map((b, i) => ({ ...b, volume: vols[i] })))
  assert.deepEqual(ix.thrust, st.thrust)
  assert.deepEqual(ix.ratio, st.ratio)
  assert.deepEqual(ix.thrust.flatMap((t, i) => (t ? [i] : [])), [40])
})

// The older years arrive in the background, so the chart sees a run of nulls
// before the first delivered day. Read as zeros, those make the first real
// days look like huge multiples of a near-empty baseline.
test('index thrust: no lime at the loading frontier, only once a full baseline exists', () => {
  const vols = [...Array(30).fill(null), ...flat(40)]
  vols[45] = 250 // only 15 known days behind it: not judged
  vols[62] = 250 // 32 known days behind it: a real thrust
  const bars = rising(70)
  const naive = volumeStats(bars.map((b, i) => ({ ...b, volume: vols[i] ?? 0 })))
  assert.equal(naive.thrust[31], true, 'the zero-baseline artefact this guards against')
  const ix = indexVolumeStats(bars, vols)
  assert.deepEqual(ix.thrust.flatMap((t, i) => (t ? [i] : [])), [62])
  assert.equal(ix.ratio[45], null)
  assert.equal(ix.ratio[31], null)
})

test('index thrust: a missing day inside the series blanks the 20 bars that average over it', () => {
  const vols = flat(80)
  vols[40] = null
  vols[50] = 250 // its baseline spans the hole
  vols[70] = 250 // clear of it
  const ix = indexVolumeStats(rising(80), vols)
  assert.deepEqual(ix.thrust.flatMap((t, i) => (t ? [i] : [])), [70])
  assert.equal(ix.ratio[60], null) // 40 is inside 60's baseline (40..59) with the bar itself
  assert.notEqual(ix.ratio[61], null)
})
