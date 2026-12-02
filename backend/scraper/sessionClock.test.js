const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { istNow, parseNseDate, livePageProblem, weekdaysBetween, nextSessionStarted } = require('./sessionClock');

// IST = UTC+05:30, so these read as the IST times in their comments.
const at = (utc) => new Date(utc);

describe('istNow', () => {
  test('crosses midnight at 18:30 UTC', () => {
    assert.deepEqual(istNow(at('2026-11-30T18:29:00Z')), { date: '2026-11-30', minutes: 23 * 60 + 59, weekday: 1 });
    assert.deepEqual(istNow(at('2026-11-30T18:30:00Z')), { date: '2026-12-01', minutes: 0, weekday: 2 });
  });
});

describe('parseNseDate', () => {
  test('reads the live-analysis timestamp with or without a time', () => {
    assert.equal(parseNseDate('01-Dec-2026 09:32:00'), '2026-12-01');
    assert.equal(parseNseDate('1-Dec-2026'), '2026-12-01');
    assert.equal(parseNseDate('27-NOV-2026 16:00'), '2026-11-27');
  });

  // The old volume_gainers fallback dated a missing timestamp from the run's
  // UTC clock. Anything unreadable must come back null so the write stops.
  test('refuses anything it cannot read', () => {
    for (const s of [undefined, null, '', '2026-12-01', 'Dec 1, 2026', '01-Foo-2026', 42]) {
      assert.equal(parseNseDate(s), null, String(s));
    }
  });
});

describe('livePageProblem', () => {
  // Run 46572863518: the 30 Nov slot, started 2026-12-01T04:02Z = 09:32 IST.
  // The pages held 1 Dec's first seventeen minutes, stamped 1 Dec.
  test('refuses the 2026-12-01 09:32 IST run', () => {
    const why = livePageProblem('2026-12-01', at('2026-12-01T04:02:31Z'));
    assert.match(why, /09:32 IST/);
    assert.match(why, /still in progress/);
  });

  test('refuses from the pre-open auction until the post-close session ends', () => {
    assert.ok(livePageProblem('2026-12-01', at('2026-12-01T03:30:00Z')), '09:00 pre-open');
    assert.ok(livePageProblem('2026-12-01', at('2026-12-01T10:05:00Z')), '15:35, closing price not yet final');
    assert.ok(livePageProblem('2026-12-01', at('2026-12-01T10:29:00Z')), '15:59');
    assert.equal(livePageProblem('2026-12-01', at('2026-12-01T10:30:00Z')), null, '16:00');
  });

  test('accepts the scheduled 19:00 run and the usual late ones', () => {
    assert.equal(livePageProblem('2026-11-27', at('2026-11-27T13:30:00Z')), null, '19:00 same day');
    assert.equal(livePageProblem('2026-11-27', at('2026-11-27T22:13:27Z')), null, '03:43 next morning');
    assert.equal(livePageProblem('2026-11-23', at('2026-11-24T01:07:02Z')), null, '06:37 next morning');
  });

  // On an exchange holiday the page keeps the last session's close all day.
  // A clock-only guard would throw that away; the page date says it is final.
  test('accepts an earlier session\'s table even during market hours', () => {
    assert.equal(livePageProblem('2026-11-23', at('2026-11-24T05:00:00Z')), null, '10:30 IST on the 24 Nov holiday');
  });

  test('refuses a missing date and a date from the future', () => {
    assert.match(livePageProblem(null, at('2026-12-01T13:30:00Z')), /no readable timestamp/);
    assert.match(livePageProblem('2026-12-02', at('2026-12-01T13:30:00Z')), /after today/);
  });
});

describe('weekdaysBetween', () => {
  test('skips weekends, excludes the start, includes the end', () => {
    assert.deepEqual(weekdaysBetween('2026-11-27', '2026-12-02'), ['2026-11-30', '2026-12-01', '2026-12-02']);
  });

  test('stops at max, oldest first', () => {
    assert.deepEqual(weekdaysBetween('2026-11-20', '2026-12-02', 3), ['2026-11-23', '2026-11-24', '2026-11-25']);
  });

  test('is empty when there is nothing after the start', () => {
    assert.deepEqual(weekdaysBetween('2026-12-02', '2026-12-02'), []);
    assert.deepEqual(weekdaysBetween('2026-11-27', '2026-11-29'), [], 'Friday to Sunday');
  });
});

describe('nextSessionStarted', () => {
  test('a Friday session is followed by Monday 09:00', () => {
    assert.equal(nextSessionStarted('2026-11-27', at('2026-11-28T12:00:00Z')), false, 'Saturday');
    assert.equal(nextSessionStarted('2026-11-27', at('2026-11-30T03:29:00Z')), false, 'Mon 08:59');
    assert.equal(nextSessionStarted('2026-11-27', at('2026-11-30T03:30:00Z')), true, 'Mon 09:00');
  });

  // The picks snapshot for 30 Nov would have been written by this run at
  // 09:33 IST on 1 Dec, after 1 Dec had opened.
  test('the 2026-12-01 late run was too late for 30 Nov', () => {
    assert.equal(nextSessionStarted('2026-11-30', at('2026-12-01T04:03:00Z')), true);
    assert.equal(nextSessionStarted('2026-11-30', at('2026-11-30T22:30:00Z')), false, '04:00 IST next morning');
  });
});
