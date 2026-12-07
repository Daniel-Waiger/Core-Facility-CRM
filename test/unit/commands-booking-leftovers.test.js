/* commands-booking-leftovers.test.js — three "stored shape" leftovers of the booking dialog (1.16.1, W-D).
 *
 *  D1  a lab stored with a stray space ("BioLab ") can be moved to the properly listed lab ("BioLab") by a person: the Edit
 *      dialog sends the stored text untouched until the person picks another lab, so only an exact echo keeps the stored lab.
 *  D2  the live clash check (bookings.conflicts) of an edit that has not moved the slot reports no clash, as Save does; a booking
 *      that already overlaps another one says so in a separate, neutral note.
 *  D3  a time stored without its leading zero ("9:00") is the same time as "09:00": an unrelated edit changes nothing about it.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands, withAdmin } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

const NOW = new Date(2026, 5, 15, 10, 0, 0);
let Commands; let DB; let ids; let shared;
const run = (name, input, ctx) => Commands.run(name, input, Object.assign({ now: NOW, actor: 'ui', admin: false }, withAdmin(name, ctx)));
const ok = (name, input, ctx) => { const r = run(name, input, ctx); assert.equal(r.ok, true, `${name} ${JSON.stringify(input)} → ${JSON.stringify(r)}`); return r; };
const row = (id) => DB.row('SELECT * FROM meetings WHERE id=?', [id]);
const insert = (sql, params) => { DB.run(sql, params || []); return DB.row('SELECT last_insert_rowid() AS id').id; };
const NOTE = 'This booking already overlaps another one. It was saved that way.';

before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => {
  const app = shared.reset();
  Commands = app.Commands; DB = app.DB;
  ids = seedFixture(DB);
});

describe('D1: moving a booking from "BioLab " to the listed "BioLab"', () => {
  let id;
  beforeEach(() => {
    insert("INSERT INTO people (name, organization, type) VALUES ('Bio One', 'BioLab', 'Internal')");
    DB.setGroupDiscount('BioLab', 20);
    DB.setGroupDiscount('BioLab ', 5);
    id = ok('bookings.create', { title: 'Old', date: '2027-03-01', start: '10:00', end: '12:00', instruments: [{ id: ids.scopeA }], groupOrg: 'BioLab' }).id;
    DB.run("UPDATE meetings SET group_org='BioLab ', group_discount_pct=5, total_cost=380 WHERE id=?", [id]);
  });
  const lab = () => { const m = row(id); return [m.group_org, m.group_discount_pct, m.total_cost]; };

  test('the exact echo (what the Edit dialog sends while the lab box still shows what it opened with) keeps lab, discount and total', () => {
    const r = ok('bookings.update', { id, title: 'Renamed', groupOrg: 'BioLab ' });
    assert.equal(r.data.repriced, false);
    assert.deepEqual(lab(), ['BioLab ', 5, 380]);
  });

  test('picking the listed lab moves the booking: it is re-priced at that lab\'s discount', () => {
    const r = ok('bookings.update', { id, groupOrg: 'BioLab' });
    assert.equal(r.data.repriced, true);
    const [org, pct, total] = lab();
    assert.equal(org, 'BioLab');
    assert.equal(pct, 20);
    assert.notEqual(total, 380);
  });

  test('bookings.price shows the move before Save: the new discount, no frozen total', () => {
    const q = ok('bookings.price', { id, groupOrg: 'BioLab' });
    assert.equal(q.data.frozen, false);
    assert.equal(q.data.groupPct, 20);
    assert.equal(ok('bookings.price', { id, groupOrg: 'BioLab ' }).data.frozen, true);
  });

  test('the assistant is still refused with the explicit sentence', async () => {
    const b = await Commands.runExternal('bookings.update', { id, groupOrg: 'BioLab' }, {}, { admin: false, approve: async () => true });
    assert.equal(b.ok, false);
    assert.equal(b.errors[0].code, 'invalid-value');
    assert.deepEqual(lab(), ['BioLab ', 5, 380]);
  });
});

describe('D2: the live clash check agrees with Save about a slot that has not moved', () => {
  let a; let b;
  beforeEach(() => {
    a = ok('bookings.create', { title: 'A', date: '2027-03-01', start: '10:00', end: '12:00', instruments: [{ id: ids.scopeA }] }).id;
    b = ok('bookings.create', { title: 'B', date: '2027-03-01', start: '13:00', end: '14:00', instruments: [{ id: ids.scopeA }] }).id;
    DB.run("UPDATE meetings SET start_time='11:00', end_time='12:30' WHERE id=?", [b]); // two old bookings saved overlapping
  });
  const check = (extra) => ok('bookings.conflicts', Object.assign({ date: '2027-03-01', start: '11:00', end: '12:30', instrumentIds: [ids.scopeA], excludeId: b }, extra)).data;

  test('unmoved: no clash, and a neutral note that it already overlaps (Save lets the title change)', () => {
    const d = check();
    assert.deepEqual(d.conflicts, []);
    assert.equal(d.existingOverlap, NOTE);
    ok('bookings.update', { id: b, title: 'B renamed', date: '2027-03-01', start: '11:00', end: '12:30', instruments: [{ id: ids.scopeA }] });
  });
  test('moved (a time or the instrument list): the clash is reported and Save refuses it, with no note', () => {
    for (const extra of [{ start: '11:30' }, { end: '12:00' }, { instrumentIds: [ids.scopeA, ids.prepB] }]) {
      const d = check(extra);
      assert.equal(d.conflicts.length > 0, true, JSON.stringify(extra));
      assert.equal(d.existingOverlap, undefined);
    }
    assert.equal(run('bookings.update', { id: b, start: '11:30' }).errors[0].code, 'conflict');
  });
  test('a booking that overlaps nothing carries no note, and a new booking (no excludeId) still reports its clash', () => {
    assert.equal(ok('bookings.conflicts', { date: '2027-03-01', start: '10:00', end: '12:00', instrumentIds: [ids.scopeA], excludeId: a }).data.existingOverlap, NOTE, 'A overlaps B just the same');
    DB.run("UPDATE meetings SET start_time='13:00', end_time='14:00' WHERE id=?", [b]);
    assert.equal(ok('bookings.conflicts', { date: '2027-03-01', start: '10:00', end: '12:00', instrumentIds: [ids.scopeA], excludeId: a }).data.existingOverlap, undefined);
    assert.equal(ok('bookings.conflicts', { date: '2027-03-01', start: '13:00', end: '14:00', instrumentIds: [ids.scopeA] }).data.conflicts.length, 1);
  });
});

describe('D3: a stored time without its leading zero is the same time as the padded one', () => {
  let id; let other;
  beforeEach(() => {
    id = ok('bookings.create', { title: 'Old', date: '2027-03-01', start: '09:00', end: '10:30', instruments: [{ id: ids.scopeA }], staff: [{ id: ids.sam, start: '09:00', end: '10:00' }] }).id;
    DB.run("UPDATE meetings SET start_time='9:00' WHERE id=?", [id]);
    DB.run("UPDATE meeting_staff SET start_time='9:00' WHERE meeting_id=?", [id]);
    other = ok('bookings.create', { title: 'Other', date: '2027-03-01', start: '13:00', end: '14:00', instruments: [{ id: ids.scopeA }] }).id;
    DB.run("UPDATE meetings SET start_time='10:00', end_time='12:00' WHERE id=?", [other]); // overlaps the booking, as two old bookings saved that way
  });
  const sendBack = (extra) => Object.assign({ id, title: 'Renamed', start: '09:00', end: '10:30', instruments: [{ id: ids.scopeA }], staff: [{ id: ids.sam, start: '09:00', end: '10:00' }] }, extra);

  test('an unrelated edit leaves the stored times, the price and the clash check alone', () => {
    const before = row(id);
    const r = ok('bookings.update', sendBack());
    assert.equal(r.data.repriced, false);
    const after = row(id);
    assert.equal(after.start_time, '9:00');
    assert.equal(after.end_time, '10:30');
    assert.equal(after.total_cost, before.total_cost);
    assert.equal(DB.row('SELECT start_time FROM meeting_staff WHERE meeting_id=?', [id]).start_time, '9:00');
    assert.equal(after.title, 'Renamed');
  });
  test('bookings.price says the saved total is kept, and bookings.conflicts reports no clash', () => {
    assert.equal(ok('bookings.price', sendBack()).data.frozen, true);
    assert.deepEqual(ok('bookings.conflicts', { date: '2027-03-01', start: '09:00', end: '10:30', instrumentIds: [ids.scopeA], staffIds: [ids.sam], excludeId: id }).data.conflicts, []);
  });
  test('a time the person really changes is stored padded, and then the clash check runs', () => {
    const r = run('bookings.update', sendBack({ end: '11:00' })); assert.equal(r.ok, false, JSON.stringify(r)); assert.equal(r.errors[0].code, 'conflict');
    DB.run('UPDATE meetings SET is_cancelled=1 WHERE id=?', [other]);
    ok('bookings.update', sendBack({ start: '08:00', end: '09:45', staff: [{ id: ids.sam, start: '08:30', end: '09:30' }] }));
    assert.equal(row(id).start_time, '08:00');
    assert.equal(row(id).end_time, '09:45');
  });
});
