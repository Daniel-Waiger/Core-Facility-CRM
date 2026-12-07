/* commands-lab-edge-spaces.test.js — two labs that differ only by whitespace at an edge can both be chosen (1.16.1, third review, finding 7).
 *
 * With two labs on the list, "BioLab" (20 percent) and "BioLab" + a no-break space (7 percent), the single-line box trims the second to "BioLab":
 * a person who picked it in Edit Booking got "Booking updated" with the lab unchanged, a new booking for it was stored as "BioLab" at 20 percent,
 * and a person registered with it joined "BioLab". The text as it ARRIVED (before the trim) now says which lab was meant when it is exactly a lab
 * on the list (ruling B19). The assistant sends values without spaces around them, so for it two labs that differ only by edge whitespace are a
 * choice it cannot make: refused. An untouched save keeps the stored lab byte for byte.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands, withAdmin } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

const NOW = new Date(2026, 5, 15, 10, 0, 0);
const NB = ' ';
const A = 'BioLab'; const B = 'BioLab' + NB;
let Commands; let DB; let ids; let shared;
const run = (name, input, ctx) => Commands.run(name, input, Object.assign({ now: NOW, actor: 'ui', admin: false }, withAdmin(name, ctx)));
const ok = (name, input, ctx) => { const r = run(name, input, ctx); assert.equal(r.ok, true, `${name} ${JSON.stringify(input)} → ${JSON.stringify(r)}`); return r; };
const external = (name, input) => Commands.runExternal(name, input, { dryRun: true }, { admin: true, approve: async () => true });
const lab = (id) => { const m = DB.row('SELECT group_org, group_discount_pct, total_cost FROM meetings WHERE id=?', [id]); return [m.group_org, m.group_discount_pct]; };
const hex = (s) => Array.from(String(s)).map((c) => (c.codePointAt(0) > 0x7E ? 'U+' + c.codePointAt(0).toString(16).toUpperCase() : c)).join('');

before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => {
  const app = shared.reset();
  Commands = app.Commands; DB = app.DB; day = 0;
  ids = seedFixture(DB);
  DB.run("INSERT INTO people (name, organization, type) VALUES ('Bio One', ?, 'Internal'), ('Bio Two', ?, 'Internal')", [A, B]);
  DB.setGroupDiscount(A, 20);
  DB.setGroupDiscount(B, 7);
});
let day = 0;
const make = (labText) => ok('bookings.create', { title: 'Session', date: `2027-04-${String(10 + (day++)).padStart(2, '0')}`, start: '10:00', end: '12:00', instruments: [{ id: ids.scopeA }], groupOrg: labText }).id;

describe('a person at the app chooses between "BioLab" and "BioLab" + a no-break space', () => {
  test('the two labs are both on the list, apart', () => {
    assert.deepEqual(Commands.knownLabs().filter((l) => l.startsWith(A)).map(hex), ['BioLab', 'BioLabU+A0']);
  });

  test('bookings.create with the second stores the second, at its own discount', () => {
    const id = make(B);
    assert.deepEqual(lab(id), [B, 7]);
    const plain = make(A);
    assert.deepEqual(lab(plain), [A, 20]);
  });

  test('bookings.update moves a booking from the first to the second (it used to answer "done" and change nothing), and back', () => {
    const id = make(A);
    const total = DB.row('SELECT total_cost FROM meetings WHERE id=?', [id]).total_cost;
    const r = ok('bookings.update', { id, groupOrg: B });
    assert.equal(r.data.repriced, true);
    assert.deepEqual(lab(id), [B, 7]);
    assert.notEqual(DB.row('SELECT total_cost FROM meetings WHERE id=?', [id]).total_cost, total);
    ok('bookings.update', { id, groupOrg: A });
    assert.deepEqual(lab(id), [A, 20]);
    assert.equal(DB.row('SELECT total_cost FROM meetings WHERE id=?', [id]).total_cost, total);
  });

  test('an untouched save (the exact echo of the stored text) keeps the stored lab byte for byte, whichever of the two it is', () => {
    for (const held of [A, B]) {
      const id = make(held);
      const before = DB.row('SELECT group_org, group_discount_pct, total_cost FROM meetings WHERE id=?', [id]);
      const r = ok('bookings.update', { id, title: 'Renamed', groupOrg: held });
      assert.equal(r.data.repriced, false);
      assert.deepEqual(DB.row('SELECT group_org, group_discount_pct, total_cost FROM meetings WHERE id=?', [id]), before);
    }
  });

  test('bookings.price quotes the lab that was chosen, the one a save then stores', () => {
    const q1 = ok('bookings.price', { title: 'q', date: '2027-03-01', start: '10:00', end: '12:00', instruments: [{ id: ids.scopeA }], groupOrg: B });
    const q2 = ok('bookings.price', { title: 'q', date: '2027-03-01', start: '10:00', end: '12:00', instruments: [{ id: ids.scopeA }], groupOrg: A });
    assert.equal(q1.data.groupPct, 7);
    assert.equal(q2.data.groupPct, 20);
    assert.equal(hex(q1.data.groupOrg), 'BioLabU+A0');
  });

  test('a lab that is not on the list is still refused, with or without edge spaces', () => {
    const r = run('bookings.create', { title: 'x', date: '2027-03-01', groupOrg: 'Nowhere' + NB });
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].code, 'invalid-value');
  });

  test('people.create and people.update: the Lab / Group is the lab that was picked', () => {
    const r = ok('people.create', { name: 'New Member', email: 'new.member@lab-example.org', organization: B });
    assert.equal(hex(DB.row('SELECT organization FROM people WHERE id=?', [r.id]).organization), 'BioLabU+A0');
    const plain = ok('people.create', { name: 'Plain Member', email: 'plain.member@lab-example.org', organization: A });
    assert.equal(DB.row('SELECT organization FROM people WHERE id=?', [plain.id]).organization, A);
    // an edit of something else echoes the Lab / Group back and leaves it exactly as stored
    const edit = ok('people.update', { id: r.id, note: 'edited', organization: B });
    assert.equal(edit.ok, true);
    assert.equal(hex(DB.row('SELECT organization FROM people WHERE id=?', [r.id]).organization), 'BioLabU+A0');
    // a name that is not a lab on record is trimmed, as ever
    const fresh = ok('people.create', { name: 'Fresh Member', email: 'fresh.member@lab-example.org', organization: ' New Lab' + NB });
    assert.equal(DB.row('SELECT organization FROM people WHERE id=?', [fresh.id]).organization, 'New Lab');
  });
});

describe('the assistant: two labs that differ only by edge spaces are a choice it cannot make', () => {
  test('bookings.create with either spelling is refused, with one fixed sentence; the plain lab alone is fine', async () => {
    const r = await external('bookings.create', { title: 'x', date: '2027-03-01', groupOrg: B });
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].code, 'invalid-value');
    assert.equal(r.errors[0].field, 'groupOrg');
    const plain = await external('bookings.create', { title: 'x', date: '2027-03-01', groupOrg: A });
    assert.equal(plain.ok, true, JSON.stringify(plain));
  });

  test('bookings.update: the booking\'s own lab can be left out, and the two-labs choice is refused', async () => {
    const id = make(A);
    const r = await external('bookings.update', { id, groupOrg: B });
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].code, 'invalid-value');
    const keep = await external('bookings.update', { id, title: 'Renamed' });
    assert.equal(keep.ok, true, JSON.stringify(keep));
  });

  test('people.create trims the Lab / Group as it always did (the assistant never gets the second spelling)', async () => {
    const r = await Commands.runExternal('people.create', { name: 'Assist Member', email: 'assist.member@lab-example.org', organization: B }, {}, { admin: true, approve: async () => true });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(DB.row('SELECT organization FROM people WHERE id=?', [r.id]).organization, A);
  });
});
