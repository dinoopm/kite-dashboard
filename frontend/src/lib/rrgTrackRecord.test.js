import { test } from 'node:test'
import assert from 'node:assert/strict'
import { entryFor, rrgSignalName } from './rrgTrackRecord.js'

const h = (state, text) => ({ state, text, detail: `${text} detail` })
const row = (signal, source, headline, extra = {}) => ({ signal, source, headline, firings: 0, ...extra })

// Shaped like GET /api/rrg/scorecard: the sector pool, then the theme pool.
const card = {
  signals: [
    row('us_rrg_enter_leading', 'reconstructed', h('thin', 'no clear edge (+0.07%, n=194)'), { firings: 198 }),
    row('us_rrg_enter_leading', 'recorded', h('no-data', 'No resolved entries yet'), { firings: 2 }),
    row('us_rrg_theme_enter_leading', 'reconstructed', h('thin', 'n=3 — too few to judge'), { firings: 3, group: 'theme' }),
    row('us_rrg_theme_enter_leading', 'recorded', h('no-data', 'No resolved entries yet'), { group: 'theme' }),
  ],
}

test('names match the backend scorer', () => {
  assert.equal(rrgSignalName('Leading'), 'us_rrg_enter_leading')
  assert.equal(rrgSignalName('Improving', 'theme'), 'us_rrg_theme_enter_improving')
})

// A theme badge that read the sector row would show ~200 entries of evidence
// for a fund that has three.
test('each badge reads its own pool, never the other', () => {
  const sector = entryFor(card, 'Leading')
  const theme = entryFor(card, 'Leading', 'theme')
  assert.equal(sector.signal, 'us_rrg_enter_leading')
  assert.equal(sector.firings, 198)
  assert.equal(theme.signal, 'us_rrg_theme_enter_leading')
  assert.equal(theme.firings, 3)
  assert.match(theme.headline.text, /too few to judge/)
  assert.match(theme.headline.detail, /Recorded live so far: 0 entries/)
})

test('a pool with no rows for that quadrant shows nothing rather than borrowing', () => {
  assert.equal(entryFor(card, 'Lagging', 'theme'), null)
  assert.equal(entryFor({ signals: card.signals.filter(s => !s.group) }, 'Leading', 'theme'), null)
})

test('recorded evidence is shown once it can speak, with the reconstruction in the tooltip', () => {
  const speaking = { signals: [
    row('us_rrg_theme_enter_leading', 'reconstructed', h('thin', 'n=3 — too few to judge')),
    row('us_rrg_theme_enter_leading', 'recorded', h('positive', '+1.2% (n=40)'), { firings: 40 }),
  ] }
  const e = entryFor(speaking, 'Leading', 'theme')
  assert.equal(e.source, 'recorded')
  assert.match(e.headline.detail, /Reconstructed history: n=3 — too few to judge/)
})
