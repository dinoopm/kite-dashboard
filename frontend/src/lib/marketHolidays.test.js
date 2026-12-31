import { test } from 'node:test'
import assert from 'node:assert/strict'
import { holidayBannerText, shortDate } from './marketHolidays.js'

test('dates print as the IST calendar date, in one fixed format', () => {
  assert.equal(shortDate('2027-01-26'), 'Tue 26 Jan')
  assert.equal(shortDate('2027-03-29'), 'Mon 29 Mar')
  assert.equal(shortDate('nonsense'), 'nonsense')
})

test('on the holiday itself', () => {
  assert.equal(
    holidayBannerText({ kind: 'today', date: '2027-01-26', name: 'Republic Day', nextSession: '2027-01-27' }),
    'NSE is closed today for Republic Day. Trading resumes Wed 27 Jan.')
})

test('the day before says tomorrow; from Friday or the weekend it names the day', () => {
  assert.equal(
    holidayBannerText({ kind: 'upcoming', date: '2027-01-26', name: 'Republic Day', nextSession: '2027-01-27', daysAway: 1 }),
    'NSE is closed tomorrow, Tue 26 Jan, for Republic Day. Trading resumes Wed 27 Jan.')
  assert.equal(
    holidayBannerText({ kind: 'upcoming', date: '2027-01-25', name: 'Some Holiday', nextSession: '2027-01-26', daysAway: 3 }),
    'NSE is closed on Mon 25 Jan for Some Holiday. Trading resumes Tue 26 Jan.')
})

test('Diwali mentions the Muhurat session rather than calling the day simply closed', () => {
  assert.match(holidayBannerText({ kind: 'today', date: '2027-10-29', name: 'Diwali Laxmi Pujan*', nextSession: '2027-11-01' }),
    /closed today for Diwali Laxmi Pujan\*\. Trading resumes Mon 1 Nov\. NSE usually holds a short Muhurat trading session/)
})

test('nothing to say without a notice', () => {
  assert.equal(holidayBannerText(null), null)
  assert.equal(holidayBannerText({ kind: 'today' }), null)
})
