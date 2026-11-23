const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  toIsoDate, parseHolidayMaster, istDateString, marketStatus, isWeekend, addDays,
} = require('./nseHolidays');

// A slice of the 2026 CM calendar. 2026-01-26 is a Monday, 2026-03-04 a
// Wednesday, 2026-12-25 a Friday.
const HOLIDAYS = [
  { date: '2026-01-26', description: 'Republic Day', weekDay: 'Monday' },
  { date: '2026-03-04', description: 'Holi', weekDay: 'Wednesday' },
  { date: '2026-12-25', description: 'Christmas', weekDay: 'Friday' },
];

describe('toIsoDate', () => {
  test('parses the format NSE actually sends', () => {
    assert.equal(toIsoDate('26-Jan-2026'), '2026-01-26');
  });

  test('pads a single-digit day', () => {
    assert.equal(toIsoDate('4-Mar-2026'), '2026-03-04');
  });

  test('is case-insensitive on the month', () => {
    assert.equal(toIsoDate('25-DEC-2026'), '2026-12-25');
  });

  // A mis-parsed date lands a holiday on the wrong day, which is worse than
  // dropping it, so anything unexpected has to come back null.
  test('returns null rather than guessing at an unknown shape', () => {
    for (const bad of ['2026-01-26', '26/01/2026', '26-Xxx-2026', '', null, undefined, 42]) {
      assert.equal(toIsoDate(bad), null, `${JSON.stringify(bad)} should not parse`);
    }
  });
});

describe('parseHolidayMaster', () => {
  const payload = {
    CM: [
      { tradingDate: '26-Jan-2026', weekDay: 'Monday', description: 'Republic Day' },
      { tradingDate: '04-Mar-2026', weekDay: 'Wednesday', description: 'Holi' },
    ],
    FO: [{ tradingDate: '01-Jan-2026', weekDay: 'Thursday', description: 'Derivatives only' }],
  };

  test('reads the CM segment and sorts it', () => {
    const { holidays } = parseHolidayMaster(payload);
    assert.deepEqual(holidays.map(h => h.date), ['2026-01-26', '2026-03-04']);
    assert.equal(holidays[0].description, 'Republic Day');
  });

  // Scoring the equity calendar off the commodity one would be invisible in the
  // UI, so a missing CM is an error, never a fallback to whatever is present.
  test('throws rather than falling back to another segment', () => {
    assert.throws(() => parseHolidayMaster({ FO: payload.FO }), /no "CM" segment/);
    assert.throws(() => parseHolidayMaster({ FO: payload.FO }), /available: FO/);
  });

  test('throws on a payload that is not an object', () => {
    assert.throws(() => parseHolidayMaster(null), /no "CM" segment/);
  });

  test('reports unparseable rows instead of dropping them silently', () => {
    const { holidays, skipped } = parseHolidayMaster({
      CM: [{ tradingDate: '26-Jan-2026', description: 'Republic Day' }, { tradingDate: 'soon' }],
    });
    assert.equal(holidays.length, 1);
    assert.deepEqual(skipped, ['soon']);
  });

  test('deduplicates a date repeated in the payload', () => {
    const { holidays } = parseHolidayMaster({
      CM: [
        { tradingDate: '26-Jan-2026', description: 'Republic Day' },
        { tradingDate: '26-Jan-2026', description: 'Republic Day' },
      ],
    });
    assert.equal(holidays.length, 1);
  });

  test('substitutes a label rather than an empty description', () => {
    const { holidays } = parseHolidayMaster({ CM: [{ tradingDate: '26-Jan-2026' }] });
    assert.equal(holidays[0].description, 'Trading holiday');
  });
});

describe('marketStatus', () => {
  test('a plain weekday inside a covered year is open', () => {
    const s = marketStatus('2026-01-27', HOLIDAYS); // Tuesday
    assert.equal(s.open, true);
    assert.equal(s.reason, 'open');
    assert.equal(s.holiday, null);
  });

  test('a listed holiday is closed and names itself', () => {
    const s = marketStatus('2026-01-26', HOLIDAYS);
    assert.equal(s.open, false);
    assert.equal(s.reason, 'holiday');
    assert.equal(s.holiday.description, 'Republic Day');
  });

  test('a weekend is closed as a weekend, not as a holiday', () => {
    const s = marketStatus('2026-01-24', HOLIDAYS); // Saturday
    assert.equal(s.open, false);
    assert.equal(s.reason, 'weekend');
    assert.equal(s.holiday, null);
  });

  // The rule that keeps a stale list from lying. Without it, every holiday of
  // an unpublished year reads as a normal trading day and nothing looks wrong.
  test('a year the list does not cover is unknown, not open', () => {
    const s = marketStatus('2027-01-26', HOLIDAYS);
    assert.equal(s.open, null, 'must not claim the market is open off a list that stops in 2026');
    assert.equal(s.reason, 'uncovered');
  });

  test('reports which years the list actually covers', () => {
    assert.deepEqual(marketStatus('2026-01-27', HOLIDAYS).coveredYears, ['2026']);
  });

  test('an empty list knows nothing and says so', () => {
    const s = marketStatus('2026-01-27', []);
    assert.equal(s.open, null);
    assert.equal(s.reason, 'uncovered');
    assert.equal(s.nextHoliday, null);
    assert.deepEqual(s.coveredYears, []);
  });

  describe('nextHoliday', () => {
    test('is the next one strictly after the date', () => {
      assert.equal(marketStatus('2026-01-27', HOLIDAYS).nextHoliday.date, '2026-03-04');
    });

    test('skips the holiday being stood on', () => {
      assert.equal(marketStatus('2026-01-26', HOLIDAYS).nextHoliday.date, '2026-03-04');
    });

    test('is null once the covered year has no more', () => {
      assert.equal(marketStatus('2026-12-28', HOLIDAYS).nextHoliday, null);
    });
  });

  describe('nextSession', () => {
    test('steps over a weekend', () => {
      assert.equal(marketStatus('2026-01-23', HOLIDAYS).nextSession, '2026-01-27',
        'Friday → Monday is Republic Day → Tuesday');
    });

    test('steps over a holiday', () => {
      assert.equal(marketStatus('2026-03-03', HOLIDAYS).nextSession, '2026-03-05');
    });

    test('is the next day when that day simply trades', () => {
      assert.equal(marketStatus('2026-03-05', HOLIDAYS).nextSession, '2026-03-06');
    });

    // Walking past the coverage edge would name a date that may well be a
    // holiday in the year nobody has published yet.
    test('stops at the coverage edge instead of guessing into the next year', () => {
      assert.equal(marketStatus('2026-12-31', HOLIDAYS).nextSession, null);
    });
  });
});

describe('isWeekend', () => {
  test('identifies Saturday and Sunday', () => {
    assert.equal(isWeekend('2026-01-24'), true);
    assert.equal(isWeekend('2026-01-25'), true);
  });

  test('does not flag weekdays', () => {
    for (const d of ['2026-01-26', '2026-01-27', '2026-01-28', '2026-01-29', '2026-01-30']) {
      assert.equal(isWeekend(d), false, `${d} is a weekday`);
    }
  });
});

describe('addDays', () => {
  test('crosses a month boundary', () => {
    assert.equal(addDays('2026-01-31', 1), '2026-02-01');
  });

  test('crosses a year boundary', () => {
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  });

  test('handles a leap day', () => {
    assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  });
});

describe('istDateString', () => {
  // The exchange's day, not the server's: at 20:00 UTC it is already tomorrow
  // in Mumbai, and a dashboard that disagrees with the exchange about what day
  // it is will call a holiday a trading day for five and a half hours.
  test('is already tomorrow late in the UTC evening', () => {
    assert.equal(istDateString(new Date('2026-01-25T19:00:00Z')), '2026-01-26');
  });

  test('is still today early in the UTC morning', () => {
    assert.equal(istDateString(new Date('2026-01-26T05:00:00Z')), '2026-01-26');
  });

  test('rolls over exactly at 18:30 UTC', () => {
    assert.equal(istDateString(new Date('2026-01-25T18:29:00Z')), '2026-01-25');
    assert.equal(istDateString(new Date('2026-01-25T18:30:00Z')), '2026-01-26');
  });
});
