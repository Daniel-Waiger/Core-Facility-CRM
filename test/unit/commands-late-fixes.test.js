/* commands-late-fixes.test.js — rules pinned after the last review of 1.14.0.
 *
 * The round before it taught the edit commands to judge what CHANGED rather than what was sent, so
 * that records an older version stored in a now-refused shape stay editable. Each of those gates
 * switches a rule off under a condition; these tests pin the conditions the review found too wide.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');

let shared; let Commands; let DB; let ids;
const NOW = new Date(2026, 5, 15, 10, 0, 0); // 15 June 2026, 10:00 local
// Service entries are the facility's side and need Admin Mode (owner's ruling A1); bookings do not, and their tests here pass nothing.
const run = (name, input, ctx) => Commands.run(name, input, Object.assign({ now: NOW }, ctx || {}));
const meeting = (id) => DB.row('SELECT * FROM meetings WHERE id=?', [id]);

before(async () => { shared = await sharedCommands(); });
beforeEach(() => {
  const app = shared.reset();
  Commands = app.Commands; DB = app.DB;
  ids = seedFixture(DB); // alice (Bio Lab), sam (staff, Core, 90/h), scopeA (200/h), prepB (15 per sample)
});

describe('an old booking in a shape the rules now refuse', () => {
  function withStaffWindowOutside() {
    const id = run('bookings.create', { title: 'Old', date: '2026-07-01', start: '10:00', end: '12:00', staff: [{ id: ids.sam }] }).id;
    DB.run("UPDATE meeting_staff SET start_time='06:00', end_time='18:00' WHERE meeting_id=?", [id]); // as 1.13.0 could leave it
    return id;
  }

  test('can have its title edited, price untouched', () => {
    const id = withStaffWindowOutside();
    const total = meeting(id).total_cost;
    assert.equal(run('bookings.update', { id, title: 'Renamed' }).ok, true);
    assert.deepEqual([meeting(id).title, meeting(id).total_cost], ['Renamed', total]);
  });

  test('cannot be RE-PRICED in that shape by changing only the lab — that would bill twelve staff hours on a two-hour booking', () => {
    const id = withStaffWindowOutside();
    const total = meeting(id).total_cost;
    const res = run('bookings.update', { id, groupOrg: 'Core' });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.match(res.errors[0].message, /billing window must lie inside the booking/);
    assert.equal(meeting(id).total_cost, total, 'nothing was re-priced');
    // …and the live quote says so before Save, as the save does.
    const quote = run('bookings.price', { id, groupOrg: 'Core' });
    assert.equal(quote.data.problems.length > 0, true, 'the dialog shows the problem under the breakdown');
  });

  test('a stored negative amount is not priced again when something else re-prices the booking', () => {
    const id = run('bookings.create', { title: 'Old', date: '2026-07-01', start: '10:00', end: '12:00', instruments: [{ id: ids.prepB, amount: 2 }] }).id;
    DB.run('UPDATE meeting_instruments SET amount=-5 WHERE meeting_id=?', [id]);
    assert.equal(run('bookings.update', { id, title: 'Renamed' }).ok, true, 'a title edit is still fine');
    const res = run('bookings.update', { id, groupOrg: 'Core' });
    assert.deepEqual([res.errors[0].code, res.errors[0].message], ['negative', 'Amount for Prep B cannot be negative']);
    // Sending the amount back within a rounding hair of the stored one does not slip it through either.
    assert.equal(run('bookings.update', { id, groupOrg: 'Core', instruments: [{ id: ids.prepB, amount: -5.004 }] }).errors[0].code, 'negative');
    assert.equal(DB.row('SELECT amount FROM meeting_instruments WHERE meeting_id=?', [id]).amount, -5);
  });
});

describe('a booking whose stored day is written with slashes has still started', () => {
  // Read as "never started", it would lose its charge on cancellation and escape the Admin Mode rules.
  function slashDated() {
    DB.run("INSERT INTO meetings (title, date, start_time, end_time, total_cost) VALUES ('Slash', '2026/06/01', '09:00', '10:00', 100)");
    const id = DB.row('SELECT MAX(id) AS id FROM meetings').id;
    DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?,?)', [id, ids.alice]);
    return id;
  }

  test('cancelling it without Admin Mode keeps the charge', () => {
    const id = slashDated();
    const res = run('bookings.cancel', { id }, { confirmed: ['cancel'] });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.billingRetained, true);
    assert.deepEqual([meeting(id).is_cancelled, meeting(id).billing_retained], [1, 1]);
  });

  test('the edit dialog is told it has started, so the Admin Mode hint shows', () => {
    const id = slashDated();
    assert.equal(run('bookings.price', { id }).data.started, true);
  });

  test('a day that has not come, written the same way, has not started', () => {
    DB.run("INSERT INTO meetings (title, date, start_time, end_time, total_cost) VALUES ('Later', '2026/7/1', '09:00', '10:00', 100)");
    const id = DB.row('SELECT MAX(id) AS id FROM meetings').id;
    assert.equal(run('bookings.price', { id }).data.started, false);
  });
});

describe('an old service entry with no quantity or rate recorded', () => {
  test('keeps them blank through an edit of its description, live or cancelled', () => {
    DB.run("INSERT INTO service_entries (description, date, qty, rate, total_cost, unit) VALUES ('Legacy', '2026-06-01', NULL, NULL, 50, 'hour')");
    const id = DB.row('SELECT MAX(id) AS id FROM service_entries').id;
    const row = () => DB.row('SELECT description, qty, rate, total_cost FROM service_entries WHERE id=?', [id]);
    // The Edit dialog shows a blank figure as 0 and sends that back.
    assert.equal(run('serviceEntries.update', { id, description: 'Touched', qty: 0, rate: 0 }, { admin: true }).ok, true);
    assert.deepEqual(row(), { description: 'Touched', qty: null, rate: null, total_cost: 50 });
    DB.run('UPDATE service_entries SET is_cancelled=1, billing_retained=1 WHERE id=?', [id]);
    assert.equal(run('serviceEntries.update', { id, description: 'Touched again', qty: 0, rate: 0 }, { admin: true }).ok, true);
    assert.deepEqual(row(), { description: 'Touched again', qty: null, rate: null, total_cost: 50 });
  });
});

describe('from the pull-request review', () => {
  test('the quote refuses a stored negative amount exactly where the save does', () => {
    const id = run('bookings.create', { title: 'Old', date: '2026-07-01', start: '10:00', end: '12:00', instruments: [{ id: ids.prepB, amount: 2 }] }).id;
    DB.run('UPDATE meeting_instruments SET amount=-5 WHERE meeting_id=?', [id]);
    assert.equal(run('bookings.price', { id }).ok, true, 'an untouched quote is still given');
    assert.equal(run('bookings.price', { id, groupOrg: 'Core' }).errors[0].code, 'negative');
  });

  test('a stored day that cannot be read counts as started, so the charge is kept and the booking cannot be moved forward', () => {
    for (const day of ['01/06/2026', '26-06-01', '2026-06-01T09:00', 'last week']) {
      DB.run("INSERT INTO meetings (title, date, start_time, end_time, total_cost) VALUES ('Odd', ?, '09:00', '10:00', 100)", [day]);
      const id = DB.row('SELECT MAX(id) AS id FROM meetings').id;
      DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?,?)', [id, ids.alice]);
      assert.equal(run('bookings.update', { id, date: '2026-12-01' }).errors[0].code, 'admin-required', day);
      assert.equal(run('bookings.cancel', { id }, { confirmed: ['cancel'] }).data.billingRetained, true, day);
    }
  });

  test('with Admin Mode on, an assistant\'s billing decision is still put to a person', async () => {
    const id = run('bookings.create', { title: 'Paid', date: '2026-07-01', start: '10:00', end: '12:00', instruments: [{ id: ids.scopeA }] }).id;
    const total = meeting(id).total_cost;
    const unattended = await Commands.runExternal('bookings.update', { id, manualDiscountPct: 100 }, {}, { admin: true });
    assert.equal(unattended.errors[0].code, 'approval-unavailable');
    assert.equal(meeting(id).total_cost, total);
    const asked = [];
    const res = await Commands.runExternal('bookings.update', { id, manualDiscountPct: 100 }, {}, { admin: true, approve: async (c) => { asked.push(c.title); return true; } });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(asked.length >= 1 && asked.every((t) => t === 'Admin Mode Decision'), JSON.stringify(asked));
    // In the app, Admin Mode alone is enough, as before.
    assert.equal(run('bookings.update', { id, manualDiscountPct: 50 }, { admin: true }).ok, true);
  });
});
