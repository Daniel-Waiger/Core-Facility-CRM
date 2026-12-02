/* recurring.test.js — the dates a repeating booking creates, run for real through bookings.create
 * as a dry run (js/commands-bookings.js; moved from app.js computeRecurringDates). A dry run is
 * the real save, rolled back, so `data.dates` is exactly the set of days a "Repeat … until" save
 * writes.
 *
 * The dates are plain local 'YYYY-MM-DD' strings built from calendar parts and advanced with
 * whole days (never `new Date('YYYY-MM-DD')`, which parses as UTC — see CLAUDE.md's "Dates are
 * local calendar days"), so this file's own dates deliberately straddle a month boundary and a
 * real DST transition, run under TZ=Asia/Jerusalem (see test/README.md), to prove no UTC drift
 * sneaks in as CLAUDE.md's date rule requires.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { freshApp } = require('./helpers/app-harness');

// The occurrence dates of a repeat — or the refusal, when there is one.
function repeat(date, repeatWeeks, repeatUntil) {
  const input = { title: 'Weekly', date };
  if (repeatWeeks !== undefined) input.repeatWeeks = repeatWeeks;
  if (repeatUntil !== undefined) input.repeatUntil = repeatUntil;
  const res = globalThis.Commands.run('bookings.create', input, { actor: 'ui', dryRun: true });
  return res.ok ? res.data.dates : res.errors[0];
}

describe('repeating bookings: weekly / every-N-weeks (bookings.create, moved from app.js computeRecurringDates)', () => {
  test('weekly (every 1 week) from a start date through an "until" date', async () => {
    await freshApp();
    assert.deepEqual(repeat('2026-01-05', 1, '2026-01-26'), ['2026-01-05', '2026-01-12', '2026-01-19', '2026-01-26']);
  });

  test('every-N-weeks (e.g. every 2 weeks) skips the weeks in between', async () => {
    await freshApp();
    assert.deepEqual(repeat('2026-01-05', 2, '2026-02-02'), ['2026-01-05', '2026-01-19', '2026-02-02']);
  });

  test('no "until" means no repeat: just the start date; "every N weeks" left out means every week', async () => {
    await freshApp();
    assert.deepEqual(repeat('2026-01-05', 1, ''), ['2026-01-05']);
    assert.deepEqual(repeat('2026-01-05', undefined, undefined), ['2026-01-05']);
    assert.deepEqual(repeat('2026-01-05', undefined, '2026-01-12'), ['2026-01-05', '2026-01-12']);
  });

  test('an "until" before the booking date is refused with the dialog\'s words', async () => {
    await freshApp();
    assert.deepEqual(repeat('2026-01-05', 1, '2026-01-01'),
      { code: 'invalid-repeat', field: 'repeatUntil', message: '"Repeat until" date must be on or after the booking date' });
  });

  // B9: the dialog used to turn 0, a negative or a non-number into "every 1 week" silently; the
  // command refuses a value that is not a whole number of weeks, 1 or more.
  test('"every N weeks" must be a whole number of at least 1 (B9 — it used to be floored to 1 silently)', async () => {
    await freshApp();
    assert.equal(repeat('2026-01-05', 0, '2026-01-12').code, 'too-small');
    assert.equal(repeat('2026-01-05', -3, '2026-01-12').code, 'too-small');
    assert.equal(repeat('2026-01-05', 'not-a-number', '2026-01-12').code, 'invalid-type');
    assert.equal(repeat('2026-01-05', 1.5, '2026-01-12').code, 'invalid-type');
  });

  test('more than 52 occurrences is refused, and the refusal states the TRUE count (B9 — it always said 53)', async () => {
    await freshApp();
    // 2026-01-05 to 2030-01-01 weekly: 1457 days, so 208 further weeks + the first = 209.
    const refused = repeat('2026-01-05', 1, '2030-01-01');
    assert.deepEqual(refused, {
      code: 'too-many-occurrences', field: 'repeatUntil',
      message: 'That repeat schedule would create 209 bookings — the max is 52. Choose a shorter "until" date.'
    });
    // Exactly 52 is allowed; 53 is not.
    assert.equal(repeat('2026-01-01', 1, '2026-12-24').length, 52);
    assert.match(repeat('2026-01-01', 1, '2026-12-31').message, /would create 53 bookings/);
  });

  test('crosses a month boundary correctly (day arithmetic, not string arithmetic)', async () => {
    await freshApp();
    assert.deepEqual(repeat('2026-01-22', 1, '2026-02-12'), ['2026-01-22', '2026-01-29', '2026-02-05', '2026-02-12']);
  });

  test('crosses a year boundary correctly', async () => {
    await freshApp();
    assert.deepEqual(repeat('2025-12-18', 1, '2026-01-08'), ['2025-12-18', '2025-12-25', '2026-01-01', '2026-01-08']);
  });

  test('every produced date is a plain local YYYY-MM-DD string with no UTC drift across Israel\'s DST transitions', async () => {
    await freshApp();
    // Israel (Asia/Jerusalem, the timezone this whole suite is required to run under — see
    // test/README.md) moves clocks FORWARD in late March and BACK in late October. Both
    // transitions are exactly the kind of instant where a `new Date(...).toISOString()`-based
    // approach (CLAUDE.md's forbidden pattern) would silently shift a day at a UTC+ offset.
    const springForward = repeat('2026-03-13', 1, '2026-04-03');
    assert.deepEqual(springForward, ['2026-03-13', '2026-03-20', '2026-03-27', '2026-04-03'],
      'weekly dates straddling Israel\'s March DST transition must land on the intended calendar days with no drift');

    const fallBack = repeat('2026-10-16', 1, '2026-11-06');
    assert.deepEqual(fallBack, ['2026-10-16', '2026-10-23', '2026-10-30', '2026-11-06'],
      'weekly dates straddling Israel\'s October DST transition must land on the intended calendar days with no drift');

    // Every result must be a bare 'YYYY-MM-DD' string (no time-of-day, no 'Z', no offset).
    for (const d of [...springForward, ...fallBack]) {
      assert.match(d, /^\d{4}-\d{2}-\d{2}$/, `"${d}" is not a plain local calendar day string`);
    }
  });
});
