import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { indiaReadAtText, indiaTimingNote, indiaCellTitle, gapNote } from './indiaMoneyFlow.js'

const study = {
  period: { from: '2021-12-27', to: '2026-11-27' }, years: 4.8, riskOffEpisodes: 38, minEpisodes: 20,
  cagr: { NIFTY50: { hold: 9.9, outOnRiskOff: 5.6 }, SMALLCAP250: { hold: 13.6, outOnRiskOff: 10.3 } },
}

describe('indiaTimingNote', () => {
  test('quotes stepping out beside holding, with the span and why it is that short', () => {
    assert.deepEqual(indiaTimingNote(study), {
      lead: 'Not a buy/sell signal.',
      detail: 'Replayed over Dec 2021–Nov 2026 (4.8 years, as far back as the gilt index goes), stepping out of the NIFTY 50 on RISK-OFF returned 5.6% a year, against 9.9% for holding it with dividends; on the Smallcap 250, 10.3% against 13.6%.',
    })
  })
  test('below the floor of RISK-OFF stretches it refuses to quote a number', () => {
    const n = indiaTimingNote({ ...study, riskOffEpisodes: 7 })
    assert.equal(n.lead, 'Not a buy/sell signal.')
    assert.match(n.detail, /only 7 times — too few to judge/)
    assert.doesNotMatch(n.detail, /%/)
  })
  test('no study, no line', () => {
    assert.equal(indiaTimingNote(null), null)
    assert.equal(indiaTimingNote({ cagr: {} }), null)
  })
  test('without the episode count or its floor, no number is quoted', () => {
    assert.equal(indiaTimingNote({ ...study, minEpisodes: undefined }), null)
    assert.equal(indiaTimingNote({ ...study, riskOffEpisodes: undefined }), null)
  })
})

describe('indiaReadAtText', () => {
  test('names the close it reads, never "live"', () => {
    assert.equal(indiaReadAtText('2026-11-27', 0), 'As of the 27 Nov NSE close · updates after each close')
    assert.equal(indiaReadAtText('2026-11-27', 1), 'As of the 27 Nov NSE close · updates after each close')
  })
  test('says so when the archive is days behind', () => {
    assert.equal(indiaReadAtText('2026-11-23', 4), 'As of the 23 Nov NSE close · 4 weekdays with no newer NSE file')
  })
  test('no session, no line', () => assert.equal(indiaReadAtText(null, 0), null))
})

test('indiaCellTitle shows the three readings behind a cell', () => {
  assert.equal(indiaCellTitle({ date: '2026-11-27', label: 'NEUTRAL', stocksGilts1mo: 11.33, smallcap1mo: -7.27, rupee1mo: 2.93 }),
    '27 Nov · NEUTRAL\nNIFTY vs gilts +11.3pp · smallcaps vs NIFTY -7.3pp · rupee +2.9%')
})

test('gapNote names unfetched days and stays quiet when there are none', () => {
  assert.equal(gapNote([]), null)
  assert.equal(gapNote(null), null)
  assert.match(gapNote(['2026-10-05']), /^1 weekday in this span had no NSE archive file \(5 Oct\)/)
  assert.match(gapNote(['2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08']), /4 weekdays .*\(5 Oct, 6 Oct, 7 Oct, …\)/)
})
