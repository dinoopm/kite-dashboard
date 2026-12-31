const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const H = require('./marketHolidays');

// IST is UTC+05:30, so 10:00 IST is 04:30Z.
const ist = (date, hhmm = '10:00') => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.parse(`${date}T00:00:00Z`) + ((h * 60 + m) - 330) * 60000);
};

// Shaped like NSE's holiday-master; dates and names made up (2027 is not
// published at the time of writing). 25 Jan is a Monday, 26 Jan a Tuesday,
// 25-26 Mar a Thursday and Friday, 30 Oct a Saturday.
const LIST = [
  { date: '2027-01-26', name: 'Republic Day' },
  { date: '2027-03-25', name: 'Holiday A' },
  { date: '2027-03-26', name: 'Holiday B' },
  { date: '2027-10-30', name: 'Saturday holiday' },
];

describe('parseNseHolidays', () => {
  test('reads the CM rows into sorted ISO dates, ignoring other segments and unreadable rows', () => {
    const payload = {
      FO: [{ tradingDate: '01-Jan-2027', description: 'not equities' }],
      CM: [
        { Sr_no: 2, tradingDate: '25-Mar-2027', weekDay: 'Thursday', description: 'Holiday A ' },
        { Sr_no: 1, tradingDate: '26-Jan-2027', weekDay: 'Tuesday', description: 'Republic Day' },
        { Sr_no: 3, tradingDate: 'soon', description: 'no date' },
        { Sr_no: 4, tradingDate: '26-Jan-2027', description: 'Republic Day' },
      ],
    };
    assert.deepEqual(H.parseNseHolidays(payload), [
      { date: '2027-01-26', name: 'Republic Day' },
      { date: '2027-03-25', name: 'Holiday A' },
    ]);
  });

  test('throws when the shape has changed, rather than returning no holidays', () => {
    assert.throws(() => H.parseNseHolidays({ FO: [] }), /no CM \(equity\) section; keys were: FO/);
    assert.throws(() => H.parseNseHolidays(null), /no CM/);
    assert.throws(() => H.parseNseHolidays({ CM: [{ date_of_holiday: '2027-01-26' }] }), /none with a readable date/);
  });
});

describe('holidayNotice', () => {
  test('on the holiday itself, all day, naming the day trading resumes', () => {
    assert.deepEqual(H.holidayNotice(LIST, ist('2027-01-26', '10:00')),
      { kind: 'today', date: '2027-01-26', name: 'Republic Day', nextSession: '2027-01-27' });
    assert.equal(H.holidayNotice(LIST, ist('2027-01-26', '23:50')).kind, 'today');
  });

  test('the day before, from IST midnight to IST midnight', () => {
    assert.deepEqual(H.holidayNotice(LIST, ist('2027-01-25', '20:00')),
      { kind: 'upcoming', date: '2027-01-26', name: 'Republic Day', nextSession: '2027-01-27', daysAway: 1 });
    // 23:59 IST on the 25th is still "upcoming"; 00:30 IST on the 26th, which
    // is 19:00Z on the 25th, is already "today".
    assert.equal(H.holidayNotice(LIST, ist('2027-01-25', '23:59')).kind, 'upcoming');
    assert.equal(H.holidayNotice(LIST, new Date('2027-01-25T19:00:00Z')).kind, 'today');
    assert.equal(H.holidayNotice(LIST, ist('2027-01-24', '12:00')), null, 'two days ahead: nothing yet');
  });

  test('a Monday holiday shows from Friday, through the weekend', () => {
    const mon = [{ date: '2027-01-25', name: 'Monday holiday' }];
    for (const [day, daysAway] of [['2027-01-22', 3], ['2027-01-23', 2], ['2027-01-24', 1]]) {
      assert.deepEqual(H.holidayNotice(mon, ist(day, '12:00')),
        { kind: 'upcoming', date: '2027-01-25', name: 'Monday holiday', nextSession: '2027-01-26', daysAway }, day);
    }
  });

  test('back-to-back holidays name the day trading actually resumes', () => {
    assert.deepEqual(H.holidayNotice(LIST, ist('2027-03-24', '18:00')),
      { kind: 'upcoming', date: '2027-03-25', name: 'Holiday A', nextSession: '2027-03-29', daysAway: 1 });
    assert.deepEqual(H.holidayNotice(LIST, ist('2027-03-25', '10:00')),
      { kind: 'today', date: '2027-03-25', name: 'Holiday A', nextSession: '2027-03-29' });
    assert.equal(H.holidayNotice(LIST, ist('2027-03-26', '10:00')).nextSession, '2027-03-29');
  });

  test('a holiday on a weekend changes nothing', () => {
    assert.equal(H.holidayNotice(LIST, ist('2027-10-29', '12:00')), null, 'Friday: the next session is Monday');
    assert.equal(H.holidayNotice(LIST, ist('2027-10-30', '12:00')), null, 'the Saturday itself');
  });

  test('no list, no notice', () => {
    assert.equal(H.holidayNotice([], ist('2027-01-26')), null);
    assert.equal(H.holidayNotice(null, ist('2027-01-26')), null);
  });
});

describe('runHolidaySync', () => {
  const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'holidays-')), 'nse.json');
  const payload = { CM: [{ tradingDate: '26-Jan-2027', description: 'Republic Day' }, { tradingDate: '25-Mar-2027', description: 'Holiday A' }] };
  const now = new Date('2027-01-10T06:00:00Z');
  const hoursLater = (h) => new Date(now.getTime() + h * 3600 * 1000);
  const fail = async () => { throw new Error('Request failed with status code 403'); };

  test('fetches and stores when nothing is stored, then skips until a refresh is due', async () => {
    const file = tmp();
    assert.deepEqual(await H.runHolidaySync({ now, file, fetchPayload: async () => payload }), { synced: 2, through: '2027-03-25' });
    const stored = H.readStored(file);
    assert.equal(stored.fetchedAt, now.toISOString());
    assert.equal(stored.holidays.length, 2);
    let calls = 0;
    const counting = async () => { calls++; return payload; };
    assert.match((await H.runHolidaySync({ now: hoursLater(19), file, fetchPayload: counting })).skipped, /^fetched 0\.8 day/);
    assert.equal(calls, 0, 'no request while the list is fresh');
    assert.equal((await H.runHolidaySync({ now: hoursLater(H.REFRESH_HOURS), file, fetchPayload: counting })).synced, 2);
    assert.equal(calls, 1);
  });

  test('a failed refresh keeps a recent list and says so, without going red', async () => {
    const file = tmp();
    await H.runHolidaySync({ now, file, fetchPayload: async () => payload });
    const r = await H.runHolidaySync({ now: hoursLater(48), file, fetchPayload: fail });
    assert.match(r.skipped, /refresh failed \(Request failed with status code 403\); still showing the list fetched 2 day/);
    assert.equal(H.readStored(file).fetchedAt, now.toISOString(), 'the stored list is untouched');
  });

  test('a failed refresh throws once the list is past the stale limit, or when there is none', async () => {
    const file = tmp();
    await H.runHolidaySync({ now, file, fetchPayload: async () => payload });
    await assert.rejects(H.runHolidaySync({ now: hoursLater(H.STALE_FAIL_DAYS * 24), file, fetchPayload: fail }), /403 — the stored list is 7 days old, past the 7-day limit/);
    await assert.rejects(H.runHolidaySync({ now, file: tmp(), fetchPayload: fail }), /no holiday list stored yet/);
  });

  test('a payload in a new shape is a failure, not an empty list', async () => {
    const file = tmp();
    await assert.rejects(H.runHolidaySync({ now, file, fetchPayload: async () => ({ data: [] }) }), /no CM/);
    assert.equal(H.readStored(file), null, 'nothing written');
  });
});

describe('holidayStatus', () => {
  test('says when no list has been fetched yet', () => {
    const r = H.holidayStatus({ file: path.join(os.tmpdir(), 'holidays-none', 'missing.json') });
    assert.equal(r.notice, null);
    assert.match(r.error, /No holiday list fetched yet/);
  });

  test('the notice plus the next holidays from today', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'holidays-')), 'nse.json');
    fs.writeFileSync(file, JSON.stringify({ fetchedAt: '2027-01-20T00:00:00Z', holidays: LIST }));
    const r = H.holidayStatus({ file, now: ist('2027-01-25', '20:00') });
    assert.equal(r.notice.kind, 'upcoming');
    assert.deepEqual(r.upcoming.map(h => h.date), ['2027-01-26', '2027-03-25', '2027-03-26', '2027-10-30']);
    assert.equal(r.fetchedAt, '2027-01-20T00:00:00Z');
  });
});
