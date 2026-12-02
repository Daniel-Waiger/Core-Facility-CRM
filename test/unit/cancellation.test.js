/* cancellation.test.js — cancelling a booking: whether it has started, and cancelBooking()'s
 * retained/waived decision table, run for real (see helpers/app-harness.js).
 *
 * The rules live in bookings.cancel (js/commands-bookings.js); cancelBooking() in js/app.js is the
 * dialog half — it calls the command through runCommand, which asks the command's confirmation
 * with UI.confirmModal and answers its keep-or-waive `choice` with chooseCancelBilling. So:
 *   - "has the booking started?" is asked of the command directly, at a fixed instant (ctx.now),
 *     and read back from which sentence its confirmation uses;
 *   - the decision table drives the REAL cancelBooking(), with the harness's confirmModal
 *     stand-in clicking Yes or No, and asserts what was written;
 *   - the Admin Mode branch (a started booking with a charge) drives the real chooseCancelBilling
 *     through a stand-in UI.openModal whose buttons the test presses, as a person would.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { freshApp } = require('./helpers/app-harness');
const { seedFixture } = require('./helpers/sqlite');

// 2026-06-15 10:00 local time.
const NOW = new Date(2026, 5, 15, 10, 0, 0);

/* A booking with an attendee and a cost, inserted directly (so a blank or NULL date — which no
   dialog can save — can be tested too). */
function makeBookableMeeting(app, { date, startTime, totalCost }) {
  if (!app.fixture) app.fixture = seedFixture(app.DB);
  const { alice, liveProject } = app.fixture;
  app.DB.run(
    "INSERT INTO meetings (project_id, title, date, start_time, end_time, attendees, total_cost) VALUES (?, 'Session', ?, ?, '23:59', 'Alice', ?)",
    [liveProject, date, startTime, totalCost]
  );
  const id = app.DB.row('SELECT last_insert_rowid() as id').id;
  // A real meeting_people row, not just the denormalized attendees string — countBookingRefs
  // (CLAUDE.md: "the database is relational, but display strings are denormalized alongside
  // it") looks at the join table, so without this the booking has zero refs and is deleted
  // outright instead of cancelled (see the dedicated test for that path below).
  app.DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?,?)', [id, alice]);
  return id;
}

// moved from app.js bookingHasStarted: bookings.cancel's confirmation says which it decided.
function hasStarted(app, date, startTime) {
  const id = makeBookableMeeting(app, { date, startTime, totalCost: 100 });
  const res = globalThis.Commands.run('bookings.cancel', { id }, { now: NOW });
  assert.ok(res.confirm, JSON.stringify(res));
  if (/Its start time has passed/.test(res.confirm.message)) return true;
  if (/It hasn't started yet/.test(res.confirm.message)) return false;
  throw new Error('unexpected confirmation: ' + res.confirm.message);
}

describe('has the booking started? (bookings.cancel, moved from app.js bookingHasStarted)', () => {
  test('a future date has not started', async () => {
    const app = await freshApp();
    assert.equal(hasStarted(app, '2026-06-20', '09:00'), false);
  });

  test('a past date has started', async () => {
    const app = await freshApp();
    assert.equal(hasStarted(app, '2000-01-01', '09:00'), true);
  });

  test('today: started once the start time has passed, not before', async () => {
    const app = await freshApp();
    assert.equal(hasStarted(app, '2026-06-15', '09:59'), true);
    assert.equal(hasStarted(app, '2026-06-15', '10:01'), false);
  });

  test('a blank date is treated as not started (there is no time to compare against)', async () => {
    const app = await freshApp();
    assert.equal(hasStarted(app, '', '09:00'), false);
    assert.equal(hasStarted(app, null, '09:00'), false);
  });

  test('a blank start time defaults to 00:00 on the given date', async () => {
    const app = await freshApp();
    assert.equal(hasStarted(app, '2000-01-01', ''), true, 'a past date with no time defaults to 00:00, which is also past');
    assert.equal(hasStarted(app, '2026-06-20', ''), false, 'a future date with no time defaults to 00:00 on that future day, still not started');
    assert.equal(hasStarted(app, '2026-06-15', ''), true, 'today with no time is 00:00 today, already past');
  });
});

describe('cancelBooking: the retained/waived decision table (non-admin branches)', () => {
  test('BEFORE the start time, with the default Settings rules: charge is dropped (retained=0)', async () => {
    const app = await freshApp({ confirm: true }); // simulates clicking "Cancel Booking" in the confirm dialog
    const id = makeBookableMeeting(app, { date: app.UI.todayPlusDays(5), startTime: '09:00', totalCost: 100 });

    await app.internals.cancelBooking(id);

    const m = app.DB.row('SELECT is_cancelled, billing_retained FROM meetings WHERE id=?', [id]);
    assert.equal(m.is_cancelled, 1);
    assert.equal(m.billing_retained, 0, 'cancelling before the start time means nothing was held, so the charge is dropped');
  });

  test('AFTER the start time, with the default Settings rules: charge stands (retained=1)', async () => {
    const app = await freshApp({ confirm: true });
    const id = makeBookableMeeting(app, { date: '2000-01-01', startTime: '09:00', totalCost: 100 });

    await app.internals.cancelBooking(id);

    const m = app.DB.row('SELECT is_cancelled, billing_retained FROM meetings WHERE id=?', [id]);
    assert.equal(m.is_cancelled, 1);
    assert.equal(m.billing_retained, 1, 'cancelling after the start time means the slot was held, so the charge stands');
  });

  test('a zero-cost booking is never "retained" even after its start time (nothing to keep)', async () => {
    const app = await freshApp({ confirm: true });
    const id = makeBookableMeeting(app, { date: '2000-01-01', startTime: '09:00', totalCost: 0 });

    await app.internals.cancelBooking(id);

    const m = app.DB.row('SELECT is_cancelled, billing_retained FROM meetings WHERE id=?', [id]);
    assert.equal(m.is_cancelled, 1);
    assert.equal(m.billing_retained, 0);
  });

  test('declining the confirm dialog ("Keep Booking") leaves the booking untouched', async () => {
    const app = await freshApp({ confirm: false }); // simulates clicking "Keep Booking" / dismissing
    const id = makeBookableMeeting(app, { date: '2000-01-01', startTime: '09:00', totalCost: 100 });

    await app.internals.cancelBooking(id);

    const m = app.DB.row('SELECT is_cancelled, billing_retained FROM meetings WHERE id=?', [id]);
    assert.equal(m.is_cancelled, 0, 'declining the confirmation must not cancel the booking');
    assert.equal(m.billing_retained, 0);
  });

  test('Settings → Cancellation Billing Rules: cancel_before_start_charge=1 keeps the charge even before start', async () => {
    const app = await freshApp({ confirm: true });
    app.DB.run("INSERT OR REPLACE INTO app_config (key, value) VALUES ('cancel_before_start_charge', '1')");
    const id = makeBookableMeeting(app, { date: app.UI.todayPlusDays(5), startTime: '09:00', totalCost: 100 });

    await app.internals.cancelBooking(id);

    const m = app.DB.row('SELECT billing_retained FROM meetings WHERE id=?', [id]);
    assert.equal(m.billing_retained, 1, 'a facility that configures "charge even before start" must have that honored, not just the hard-coded default');
  });

  test('Settings → Cancellation Billing Rules: cancel_after_start_charge=0 drops the charge even after start', async () => {
    const app = await freshApp({ confirm: true });
    app.DB.run("INSERT OR REPLACE INTO app_config (key, value) VALUES ('cancel_after_start_charge', '0')");
    const id = makeBookableMeeting(app, { date: '2000-01-01', startTime: '09:00', totalCost: 100 });

    await app.internals.cancelBooking(id);

    const m = app.DB.row('SELECT billing_retained FROM meetings WHERE id=?', [id]);
    assert.equal(m.billing_retained, 0, 'a facility that configures "drop the charge even after start" must have that honored');
  });

  test('a booking with no attendees/lines/cost is deleted outright rather than cancelled (countBookingRefs.any === false)', async () => {
    const app = await freshApp({ confirm: true });
    const { liveProject } = seedFixture(app.DB);
    app.DB.run("INSERT INTO meetings (project_id, title, date) VALUES (?, 'Just a note', '2026-01-05')", [liveProject]);
    const id = app.DB.row('SELECT last_insert_rowid() as id').id;

    await app.internals.cancelBooking(id);

    assert.equal(app.DB.row('SELECT COUNT(*) c FROM meetings WHERE id=?', [id]).c, 0, 'an empty note-only booking must be hard-deleted, not cancelled');
  });

  // G6 (rulings.md): cancel is no longer a toggle. At 8f71ff7 a second cancel REINSTATED the
  // booking and erased its keep/waive decision; now it is refused and nothing changes.
  test('cancelling an already-cancelled booking is refused and changes nothing (G6 — it used to reinstate it)', async () => {
    const app = await freshApp({ confirm: true });
    const id = makeBookableMeeting(app, { date: '2000-01-01', startTime: '09:00', totalCost: 100 });
    app.DB.setBookingCancelled(id, true, true);
    const toasts = [];
    app.UI.toast = (msg) => toasts.push(msg);

    const res = await app.internals.cancelBooking(id);

    assert.equal(res, null);
    const m = app.DB.row('SELECT is_cancelled, billing_retained FROM meetings WHERE id=?', [id]);
    assert.deepEqual([m.is_cancelled, m.billing_retained], [1, 1], 'still cancelled, and the kept charge is not erased');
    assert.deepEqual(toasts, ['"Session" is already cancelled. To change whether its charge is kept, reinstate it and cancel it again.']);
  });
});

describe('cancelBooking in Admin Mode: a started booking with a charge asks keep or waive (chooseCancelBilling)', () => {
  // The three-button dialog wires its buttons by hand; this stand-in for UI.openModal records the
  // dialog's HTML and hands back the buttons, so the test can press one like a person would.
  function pressInChoice(app, which) {
    const seen = { html: '' };
    const buttons = {};
    app.UI.openModal = (html) => {
      seen.html = html;
      return {
        closest: () => null,
        querySelector: (sel) => { const k = sel.match(/data-act="(\w+)"/)[1]; return (buttons[k] = buttons[k] || {}); }
      };
    };
    return { seen, press: () => buttons[which].onclick() };
  }

  async function cancelAsAdmin(which) {
    const app = await freshApp({ confirm: true, store: { 'admin-mode': '1' } });
    const id = makeBookableMeeting(app, { date: '2000-01-01', startTime: '09:00', totalCost: 100 });
    const { seen, press } = pressInChoice(app, which);
    const pending = app.internals.cancelBooking(id);
    press();
    const res = await pending;
    return { app, id, seen, res };
  }

  test('"Cancel & Keep Charge" cancels and keeps the charge', async () => {
    const { app, id, seen, res } = await cancelAsAdmin('keep');
    assert.equal(res.message, 'Booking cancelled — charge kept');
    assert.deepEqual(Object.values(app.DB.row('SELECT is_cancelled, billing_retained FROM meetings WHERE id=?', [id])), [1, 1]);
    // The command's question, escaped once, with its two labels and the red "Keep Booking".
    assert.match(seen.html, /&quot;Session&quot; has already passed its start time, so the facility held that slot\. .*does its \$100\.00 charge still count toward Project Costs\?/);
    assert.match(seen.html, /class="btn btn-danger" data-act="cancel">Keep Booking</);
    assert.match(seen.html, /data-act="waive">Cancel &amp; Waive Charge</);
    assert.match(seen.html, /data-act="keep">Cancel &amp; Keep Charge</);
  });

  test('"Cancel & Waive Charge" cancels and drops the charge', async () => {
    const { app, id, res } = await cancelAsAdmin('waive');
    assert.equal(res.message, 'Booking cancelled');
    assert.deepEqual(Object.values(app.DB.row('SELECT is_cancelled, billing_retained FROM meetings WHERE id=?', [id])), [1, 0]);
  });

  test('"Keep Booking" backs out: nothing is cancelled', async () => {
    const { app, id, res } = await cancelAsAdmin('cancel');
    assert.equal(res, null);
    assert.deepEqual(Object.values(app.DB.row('SELECT is_cancelled, billing_retained FROM meetings WHERE id=?', [id])), [0, 0]);
  });
});
