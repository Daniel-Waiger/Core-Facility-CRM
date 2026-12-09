/* commands-grants.test.js — the Grants and Service Entries commands (js/commands-grants.js).
 *
 * Each test states a rule an outside caller must not be able to get around. Tests named "(ruling …)"
 * pin behaviour the facility owner decided deliberately differs from the old dialog.
 *
 * The dialogs that call these commands are proven in test/browser/commands-grants.spec.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { freshCommands } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { REPO } = require('./helpers/load-module');

let Commands; let DB; let ids;
// Grants and service entries are the facility's side: every command needs Admin Mode (owner's ruling A1), so the wrapper turns it on; a test that checks the refusal passes { admin: false }.
const run = (name, input, ctx) => Commands.run(name, input, Object.assign({ admin: true }, ctx));
const grant = (id) => DB.row('SELECT * FROM grants WHERE id=?', [id]);
const entry = (id) => DB.row('SELECT * FROM service_entries WHERE id=?', [id]);
const count = (sql, params) => DB.row(`SELECT COUNT(*) AS c FROM ${sql}`, params || []).c;
const grantUsers = (id) => DB.rows('SELECT person_id FROM grant_users WHERE grant_id=? ORDER BY person_id', [id]).map((r) => r.person_id);
const NOON = new Date(2026, 5, 15, 12, 0, 0); // local 2026-06-15

// Everything the dialogs share: the shipped fixture plus the rows that differ in exactly one way.
function seedWorld() {
  ids = seedFixture(DB); // alice (not staff), sam (staff, rate 90), Scope A, Prep B, Live, Old (archived)
  DB.run("INSERT INTO people (name, type, is_staff, rate) VALUES ('Tess','Facility Staff',1,120)");                                   // 3 staff, active, different rate from Sam
  DB.run("INSERT INTO people (name, type, is_staff, rate, is_retired, retired_at) VALUES ('Rita','Facility Staff',1,70,1,'2026-01-01')"); // 4 staff, retired
  DB.run("INSERT INTO people (name, type, is_staff, rate) VALUES ('Ned','PhD',0,0)");                                                // 5 not staff, active
  DB.run("INSERT INTO people (name, type, is_staff, rate, is_retired, retired_at) VALUES ('Dov','PhD',0,0,1,'2026-01-01')");        // 6 not staff, retired
  DB.run("INSERT INTO grants (name, number, note) VALUES ('NIH R01','R01-1','first')");                                               // 1 active
  DB.run("INSERT INTO grants (name, number, is_retired, retired_at) VALUES ('Old Grant','R01-0',1,'2026-01-01')");                    // 2 retired
  DB.run("INSERT INTO instruments (name, status, cost, cost_unit, is_retired, retired_at) VALUES ('Old Scope','Available',50,'time',1,'2026-01-01')"); // 3 retired
  Object.assign(ids, { tess: 3, rita: 4, ned: 5, dov: 6, grant: 1, retiredGrant: 2, retiredScope: 3 });
}

function addEntry(o) {
  const e = Object.assign({ project_id: null, grant_id: null, person_id: null, instrument_id: null, date: '2026-03-05', description: 'Prep', qty: 2, unit: 'hour', rate: 50, total_cost: 100, is_cancelled: 0, billing_retained: 0 }, o);
  DB.run(`INSERT INTO service_entries (project_id, grant_id, person_id, instrument_id, date, description, qty, unit, rate, total_cost, is_cancelled, cancelled_at, billing_retained)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  [e.project_id, e.grant_id, e.person_id, e.instrument_id, e.date, e.description, e.qty, e.unit, e.rate, e.total_cost, e.is_cancelled, e.is_cancelled ? '2026-03-06 10:00:00' : '', e.billing_retained]);
  return DB.row('SELECT last_insert_rowid() AS id').id;
}

const FULL = ['project_id', 'grant_id', 'person_id', 'instrument_id', 'date', 'description', 'qty', 'unit', 'rate', 'total_cost', 'is_cancelled', 'billing_retained'];
const cols = (row, names) => names.map((n) => row[n]);

// One database for the whole file, emptied before each test. Booting a fresh in-memory database per
// test (as the smaller test files do) runs the asm.js engine out of memory at this file's size.
const WIPE = ['change_log', 'vocab', 'service_entries', 'grant_users', 'grants', 'meetings', 'project_instruments', 'project_people', 'projects', 'instruments', 'people'];
function resetWorld() {
  WIPE.forEach((t) => DB.run(`DELETE FROM ${t}`));
  DB.run('DELETE FROM sqlite_sequence');
  seedWorld();
}

before(async () => {
  const app = await freshCommands();
  Commands = app.Commands;
  DB = app.DB;
});

beforeEach(() => resetWorld());

/* ================================================================================================
   Grants
   ================================================================================================ */

describe('grants.create', () => {
  test('stores the grant trimmed, with its allowed users, and returns the new id', () => {
    const res = run('grants.create', { name: '  CAR-T R01 ', number: ' NIH 123 ', note: ' for imaging ', userIds: [ids.alice, ids.sam] });
    assert.equal(res.ok, true);
    assert.equal(res.message, 'Grant added');
    assert.equal(res.id, 3);
    const g = grant(res.id);
    assert.deepEqual([g.name, g.number, g.note, g.is_retired, g.retired_at], ['CAR-T R01', 'NIH 123', 'for imaging', 0, '']);
    assert.deepEqual(grantUsers(res.id), [ids.alice, ids.sam]);
  });

  test('a name alone is enough; number and note default to blank and the list to empty', () => {
    const res = run('grants.create', { name: 'Solo' });
    const g = grant(res.id);
    assert.deepEqual([g.number, g.note], ['', '']);
    assert.deepEqual(grantUsers(res.id), []);
  });

  test('a blank name is refused with the dialog\'s own wording, and nothing is stored', () => {
    const before = count('grants');
    const res = run('grants.create', { name: '   ' });
    assert.deepEqual(res.errors, [{ code: 'required', message: 'Grant name required', field: 'name' }]);
    assert.equal(count('grants'), before);
  });

  test('an allowed user must exist', () => {
    const res = run('grants.create', { name: 'G', userIds: [ids.alice, 999] });
    assert.equal(res.errors[0].code, 'not-found');
    assert.equal(res.errors[0].field, 'userIds[1]');
    assert.equal(count('grants'), 2, 'no grant and no half-written list');
  });

  test('a retired person cannot be newly listed as an allowed user, an active one can', () => {
    const res = run('grants.create', { name: 'G', userIds: [ids.dov] });
    assert.equal(res.errors[0].code, 'retired');
    assert.equal(res.errors[0].message, 'Dov is retired and cannot be assigned to new work');
    assert.equal(run('grants.create', { name: 'G', userIds: [ids.ned] }).ok, true, 'Ned is active — the same fixture without the retirement');
  });

  test('allowed users need not be facility staff — the form\'s picker never asked', () => {
    const res = run('grants.create', { name: 'G', userIds: [ids.alice, ids.ned] });
    assert.equal(res.ok, true);
    assert.deepEqual(grantUsers(res.id), [ids.alice, ids.ned]);
  });

  test('the same person twice in the list is refused', () => {
    assert.equal(run('grants.create', { name: 'G', userIds: [ids.alice, ids.alice] }).errors[0].code, 'duplicate');
  });

  test('(ruling G17) name, number and note are single-line boxes: line breaks are removed, and a name of nothing but line breaks is blank', () => {
    const res = run('grants.create', { name: '  CAR-T\nR01\r\n ', number: 'NIH\n123', note: 'for\r\nimaging' });
    const g = grant(res.id);
    assert.deepEqual([g.name, g.number, g.note], ['CAR-TR01', 'NIH123', 'forimaging']);
    assert.equal(run('grants.create', { name: '\n\r\n' }).errors[0].message, 'Grant name required');
  });

  test('a refused allowed-users list is reported before the duplicate-name question, so nobody is asked about something that would fail', () => {
    const res = run('grants.create', { name: 'NIH R01', userIds: [999] });
    assert.equal(res.confirm, undefined);
    assert.equal(res.errors[0].code, 'not-found');
    assert.equal(run('grants.create', { name: 'NIH R01', userIds: [ids.dov] }).errors[0].code, 'retired');
  });

  test('(ruling G9) a grant with the name of an existing one asks first; confirmed, the second is added', () => {
    const res = run('grants.create', { name: ' nih r01 ' });
    assert.equal(res.confirm.code, 'duplicate-name');
    assert.equal(res.confirm.message, 'There is already a grant named "NIH R01". Continue anyway?');
    assert.equal(count('grants'), 2);
    assert.equal(run('grants.create', { name: 'nih r01' }, { confirmed: ['duplicate-name'] }).ok, true);
    assert.equal(count('grants'), 3);
  });

  test('a dry run stores nothing', () => {
    const res = run('grants.create', { name: 'Ghost', userIds: [ids.alice] }, { dryRun: true });
    assert.equal(res.dryRun, true);
    assert.equal(count('grants'), 2);
    assert.equal(count('grant_users'), 0);
  });
});

describe('grants.update', () => {
  test('changes only the fields that were sent, and leaves the allowed users alone when no list is sent', () => {
    DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (1, ?)', [ids.alice]);
    const res = run('grants.update', { id: ids.grant, note: 'second' });
    assert.equal(res.message, 'Grant updated');
    const g = grant(ids.grant);
    assert.deepEqual([g.name, g.number, g.note], ['NIH R01', 'R01-1', 'second']);
    assert.deepEqual(grantUsers(ids.grant), [ids.alice]);
  });

  test('sending only the name leaves the number, the note and the allowed users as they were', () => {
    DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (1, ?)', [ids.alice]);
    run('grants.update', { id: ids.grant, name: 'Renamed' });
    const g = grant(ids.grant);
    assert.deepEqual([g.name, g.number, g.note], ['Renamed', 'R01-1', 'first']);
    assert.deepEqual(grantUsers(ids.grant), [ids.alice]);
  });

  test('a list of allowed users replaces the whole list, and an empty list clears it', () => {
    DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (1, ?), (1, ?)', [ids.alice, ids.sam]);
    run('grants.update', { id: ids.grant, userIds: [ids.sam, ids.ned] });
    assert.deepEqual(grantUsers(ids.grant), [ids.sam, ids.ned]);
    run('grants.update', { id: ids.grant, userIds: [] });
    assert.deepEqual(grantUsers(ids.grant), []);
  });

  test('a retired person already on the list survives an edit that resends the list, but cannot be newly added', () => {
    DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (1, ?)', [ids.dov]);
    assert.equal(run('grants.update', { id: ids.grant, userIds: [ids.dov, ids.ned] }).ok, true);
    assert.deepEqual(grantUsers(ids.grant), [ids.ned, ids.dov]);
    // Rita... is staff but retired; Dov is already there. A different retired person is new and refused.
    const refused = run('grants.update', { id: ids.grant, userIds: [ids.dov, ids.rita] });
    assert.equal(refused.errors[0].code, 'retired');
    assert.deepEqual(grantUsers(ids.grant), [ids.ned, ids.dov], 'a refused edit changes nothing');
  });

  test('leaving a retired person out of the list removes them, as clicking their x does', () => {
    DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (1, ?), (1, ?)', [ids.dov, ids.ned]);
    run('grants.update', { id: ids.grant, userIds: [ids.ned] });
    assert.deepEqual(grantUsers(ids.grant), [ids.ned]);
  });

  test('an unknown grant is refused, and a blank name is refused with the dialog\'s wording', () => {
    assert.equal(run('grants.update', { id: 999, note: 'x' }).errors[0].code, 'not-found');
    assert.deepEqual(run('grants.update', { id: ids.grant, name: ' ' }).errors, [{ code: 'required', message: 'Grant name required', field: 'name' }]);
    assert.equal(grant(ids.grant).name, 'NIH R01');
  });

  test('(ruling G17) name, number and note lose their line breaks on edit too; a stored value is not rewritten when it is not sent', () => {
    run('grants.update', { id: ids.grant, name: 'Re\nnamed', number: 'R\r\n2', note: 'a\nb' });
    const g = grant(ids.grant);
    assert.deepEqual([g.name, g.number, g.note], ['Renamed', 'R2', 'ab']);
    assert.equal(run('grants.update', { id: ids.grant, name: '\n' }).errors[0].message, 'Grant name required');
  });

  test('(ruling G9) whether a name changed is judged the way names are compared everywhere: accents and invisible direction marks are not a rename', () => {
    DB.run("INSERT INTO grants (name) VALUES ('Émilie Grant'), ('Émilie Grant')"); // two namesakes, ids 3 and 4
    // Same name written with a decomposed accent, then with a right-to-left mark in front: neither is a rename.
    assert.equal(run('grants.update', { id: 3, name: 'E\u0301milie Grant' }).ok, true);
    assert.equal(run('grants.update', { id: 3, name: '\u200fÉmilie Grant' }).ok, true);
    assert.equal(run('grants.update', { id: 3, name: 'Another' }).ok, true);
    assert.equal(run('grants.update', { id: 3, name: 'émilie grant' }).confirm.code, 'duplicate-name', 'a genuine rename onto a namesake still asks');
  });

  test('a retired grant can still be edited', () => {
    assert.equal(run('grants.update', { id: ids.retiredGrant, note: 'archival' }).ok, true);
    assert.equal(grant(ids.retiredGrant).note, 'archival');
    assert.equal(grant(ids.retiredGrant).is_retired, 1);
  });

  test('(ruling G9) renaming onto another grant\'s name asks first; any other edit, or a change of case, never asks', () => {
    assert.equal(run('grants.update', { id: ids.retiredGrant, name: 'nih r01' }).confirm.code, 'duplicate-name');
    assert.equal(grant(ids.retiredGrant).name, 'Old Grant');
    DB.run("INSERT INTO grants (name) VALUES ('Old Grant')"); // a namesake of Old Grant already exists
    assert.equal(run('grants.update', { id: ids.retiredGrant, note: 'x' }).ok, true);
    assert.equal(run('grants.update', { id: ids.retiredGrant, name: ' OLD GRANT ' }).ok, true, 'a change of case or spacing is not a rename onto someone else');
    assert.equal(run('grants.update', { id: ids.retiredGrant, name: 'nih r01' }, { confirmed: ['duplicate-name'] }).ok, true);
  });

  test('a dry run changes nothing', () => {
    run('grants.update', { id: ids.grant, name: 'Renamed', userIds: [ids.alice] }, { dryRun: true });
    assert.equal(grant(ids.grant).name, 'NIH R01');
    assert.deepEqual(grantUsers(ids.grant), []);
  });
});

describe('grants.retire: a grant that is billed anywhere is retired, never deleted', () => {
  beforeEach(() => {
    DB.run('UPDATE projects SET grant_id=1 WHERE id=1');
    DB.run("INSERT INTO meetings (title, date, grant_id) VALUES ('B1','2026-03-05',1), ('B2','2026-03-06',1)");
    addEntry({ grant_id: 1 });
  });

  test('it first asks, saying where the grant is billed — as a neutral confirmation', () => {
    const res = run('grants.retire', { id: ids.grant });
    assert.equal(res.confirm.code, 'retire');
    assert.equal(res.confirm.title, 'Retire Grant');
    assert.equal(res.confirm.confirmText, 'Retire');
    assert.equal(res.confirm.danger, undefined);
    assert.equal(res.confirm.message,
      '"NIH R01" is billed on 1 project, billed on 2 bookings, billed on 1 service entry. Those records are history and are kept exactly as they are — retiring only labels it "(Retired)" and stops it being offered for new work. Nothing is deleted, and you can restore it at any time.');
    assert.equal(grant(ids.grant).is_retired, 0);
  });

  test('several service entries are worded in the plural', () => {
    addEntry({ grant_id: 1 });
    assert.match(run('grants.retire', { id: ids.grant }).confirm.message, /billed on 2 service entries\. /);
  });

  test('confirmed, it sets the flag and touches no record that points at the grant', () => {
    const res = run('grants.retire', { id: ids.grant }, { confirmed: ['retire'] });
    assert.equal(res.message, 'NIH R01 retired');
    assert.equal(res.data.outcome, 'retired');
    const g = grant(ids.grant);
    assert.equal(g.is_retired, 1);
    assert.notEqual(g.retired_at, '');
    assert.equal(count('meetings WHERE grant_id=1'), 2);
    assert.equal(count('service_entries WHERE grant_id=1'), 1);
    assert.equal(DB.row('SELECT grant_id FROM projects WHERE id=1').grant_id, 1);
  });

  test('a "delete" confirmation cannot be used to delete a grant that has history', () => {
    const res = run('grants.retire', { id: ids.grant }, { confirmed: ['delete'] });
    assert.equal(res.confirm.code, 'retire');
    assert.ok(grant(ids.grant), 'the grant must still exist');
  });

  test('an already retired grant is refused rather than re-stamped', () => {
    run('grants.retire', { id: ids.grant }, { confirmed: ['retire'] });
    const stamp = grant(ids.grant).retired_at;
    const res = run('grants.retire', { id: ids.grant }, { confirmed: ['retire', 'delete'] });
    assert.deepEqual(res.errors.map((e) => e.code), ['already-retired']);
    assert.equal(grant(ids.grant).retired_at, stamp);
  });

  test('an unknown grant is refused', () => {
    assert.equal(run('grants.retire', { id: 999 }).errors[0].code, 'not-found');
  });
});

describe('grants.retire: any ONE kind of reference is enough to retire instead of delete (ruling G7)', () => {
  // A fresh grant (id 3) with exactly one reference of exactly one kind.
  const refKinds = {
    'a project': { make: () => DB.run('UPDATE projects SET grant_id=3 WHERE id=1'), says: /is billed on 1 project\. Those records/ },
    'a booking': { make: () => DB.run("INSERT INTO meetings (title, date, grant_id) VALUES ('B','2026-03-05',3)"), says: /is billed on 1 booking\. Those records/ },
    'a service entry': { make: () => addEntry({ grant_id: 3 }), says: /is billed on 1 service entry\. Those records/ }
  };
  for (const [kind, { make, says }] of Object.entries(refKinds)) {
    test(`a grant referenced only by ${kind} asks to RETIRE, and a "delete" confirmation does not delete it`, () => {
      DB.run("INSERT INTO grants (name) VALUES ('Only one')");
      make();
      const ask = run('grants.retire', { id: 3 });
      assert.equal(ask.confirm.code, 'retire');
      assert.match(ask.confirm.message, says);
      const sneaky = run('grants.retire', { id: 3 }, { confirmed: ['delete'] });
      assert.equal(sneaky.confirm.code, 'retire', 'the delete code must not get past');
      assert.ok(grant(3), 'the grant still exists');
      assert.equal(grant(3).is_retired, 0);
      const done = run('grants.retire', { id: 3 }, { confirmed: ['retire'] });
      assert.equal(done.data.outcome, 'retired');
      assert.equal(grant(3).is_retired, 1);
    });
  }

  test('the same grant with no reference at all is the one that asks to delete', () => {
    DB.run("INSERT INTO grants (name) VALUES ('Unused')");
    assert.equal(run('grants.retire', { id: 3 }).confirm.code, 'delete');
  });
});

describe('grants.retire: a grant nothing refers to is deleted', () => {
  let typo;
  beforeEach(() => {
    DB.run("INSERT INTO grants (name) VALUES ('Typo')");
    typo = DB.row('SELECT last_insert_rowid() AS id').id;
    DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (?, ?)', [typo, ids.alice]);
  });

  test('it first asks, as a danger confirmation', () => {
    const res = run('grants.retire', { id: typo });
    assert.deepEqual(
      [res.confirm.code, res.confirm.title, res.confirm.confirmText, res.confirm.danger],
      ['delete', 'Delete Grant', 'Delete', true]
    );
    assert.equal(res.confirm.message, '"Typo" isn\'t referenced by any project or booking, so there\'s no history to keep. Deleting it also removes its 1 allowed user. Delete permanently?');
    assert.ok(grant(typo));
  });

  test('a "retire" confirmation does not authorise the delete', () => {
    const res = run('grants.retire', { id: typo }, { confirmed: ['retire'] });
    assert.equal(res.confirm.code, 'delete');
    assert.ok(grant(typo));
  });

  test('confirmed, it removes the grant and its allowed users', () => {
    const res = run('grants.retire', { id: typo }, { confirmed: ['delete'] });
    assert.equal(res.message, 'Grant deleted');
    assert.equal(res.data.outcome, 'deleted');
    assert.equal(grant(typo), null);
    assert.equal(count('grant_users WHERE grant_id=?', [typo]), 0);
    assert.ok(grant(ids.grant), 'other grants are untouched');
  });

  // With nothing referencing the grant the three "set to NULL" statements have no rows to find, so
  // the only way to see that they run is to make the reference count lie for one call.
  test('the delete also clears any soft link that still points at the grant (explicit cleanup, not relying on a cascade)', () => {
    DB.run('UPDATE projects SET grant_id=? WHERE id=1', [typo]);
    DB.run("INSERT INTO meetings (title, date, grant_id) VALUES ('B','2026-03-05',?)", [typo]);
    const e = addEntry({ grant_id: typo });
    const real = DB.countGrantRefs;
    DB.countGrantRefs = () => ({ projects: 0, bookings: 0, entries: 0, total: 0 });
    DB.run('PRAGMA foreign_keys = OFF'); // so a cascade cannot do the work: the command's own deletes must
    try { assert.equal(run('grants.retire', { id: typo }, { confirmed: ['delete'] }).data.outcome, 'deleted'); } finally { DB.countGrantRefs = real; DB.run('PRAGMA foreign_keys = ON'); }
    assert.equal(count('grant_users WHERE grant_id=?', [typo]), 0, 'the allowed users are deleted explicitly');
    assert.equal(DB.row('SELECT grant_id FROM projects WHERE id=1').grant_id, null);
    assert.equal(DB.row('SELECT grant_id FROM meetings WHERE title=?', ['B']).grant_id, null);
    assert.equal(entry(e).grant_id, null);
  });

  test('(ruling G12) the delete is all-or-nothing — the old dialog ran it outside a transaction', () => {
    const realRun = DB.run;
    DB.run = (sql, p) => { if (/^DELETE FROM grants/.test(sql)) throw new Error('disk full'); return realRun(sql, p); };
    try { assert.throws(() => run('grants.retire', { id: typo }, { confirmed: ['delete'] }), /disk full/); } finally { DB.run = realRun; }
    assert.ok(grant(typo));
    assert.equal(count('grant_users WHERE grant_id=?', [typo]), 1, 'the allowed users deleted before the failure came back');
  });

  test('a dry run of the confirmed delete removes nothing', () => {
    const res = run('grants.retire', { id: typo }, { confirmed: ['delete'], dryRun: true });
    assert.equal(res.dryRun, true);
    assert.equal(res.data.outcome, 'deleted');
    assert.ok(grant(typo));
    assert.equal(count('grant_users WHERE grant_id=?', [typo]), 1);
  });
});

describe('grants.restore', () => {
  test('clears the flag and the timestamp', () => {
    const res = run('grants.restore', { id: ids.retiredGrant });
    assert.equal(res.message, 'Old Grant restored');
    assert.deepEqual([grant(ids.retiredGrant).is_retired, grant(ids.retiredGrant).retired_at], [0, '']);
  });

  test('(ruling G6) a grant that is not retired is refused, and an unknown one', () => {
    assert.equal(run('grants.restore', { id: ids.grant }).errors[0].code, 'not-retired');
    assert.equal(run('grants.restore', { id: 999 }).errors[0].code, 'not-found');
  });
});

/* ================================================================================================
   Service entries
   ================================================================================================ */

describe('serviceEntries.create', () => {
  test('stores every field, works out the total, and returns the new id', () => {
    const res = run('serviceEntries.create', {
      description: '  Image analysis ', date: '2026-04-02', staffId: ids.tess, projectId: ids.liveProject, grantId: ids.grant,
      instrumentId: ids.scopeA, qty: 3, unit: 'sample', rate: 12.5
    });
    assert.equal(res.ok, true);
    assert.equal(res.message, 'Service entry saved');
    assert.equal(res.data.total, 37.5);
    assert.deepEqual(cols(entry(res.id), FULL),
      [ids.liveProject, ids.grant, ids.tess, ids.scopeA, '2026-04-02', 'Image analysis', 3, 'sample', 12.5, 37.5, 0, 0]);
    assert.equal(entry(res.id).cancelled_at, '');
  });

  test('description alone is enough: today, no staff/project/grant/instrument, quantity 1, unit hour, rate 0', () => {
    const e = entry(run('serviceEntries.create', { description: 'Bare' }, { now: NOON }).id);
    assert.deepEqual(cols(e, FULL), [null, null, null, null, '2026-06-15', 'Bare', 1, 'hour', 0, 0, 0, 0]);
  });

  test('(ruling S1) the total is never accepted as input', () => {
    for (const field of ['total', 'totalCost', 'total_cost']) {
      const res = run('serviceEntries.create', { description: 'x', qty: 2, rate: 10, [field]: 1 });
      assert.equal(res.errors[0].code, 'unknown-field', field);
    }
  });

  test('(ruling S1) the total is quantity times rate, rounded to the cent like every other saved cost', () => {
    assert.equal(entry(run('serviceEntries.create', { description: 'x', qty: 2, rate: 10.005 }).id).total_cost, 20.01);
    assert.equal(entry(run('serviceEntries.create', { description: 'x', qty: 1, rate: 1.005 }).id).total_cost, 1, '1.005 is stored as 1.00, as the old dialog did');
    assert.equal(entry(run('serviceEntries.create', { description: 'x', qty: 2.5, rate: 4 }).id).total_cost, 10);
    assert.equal(entry(run('serviceEntries.create', { description: 'x', qty: 0, rate: 99 }).id).total_cost, 0);
  });

  test('(ruling S1) with a staff member and no rate, the rate is that person\'s own — Sam and Tess differ only in it', () => {
    const sam = entry(run('serviceEntries.create', { description: 'x', staffId: ids.sam, qty: 2 }).id);
    const tess = entry(run('serviceEntries.create', { description: 'x', staffId: ids.tess, qty: 2 }).id);
    assert.deepEqual([sam.rate, sam.total_cost], [90, 180]);
    assert.deepEqual([tess.rate, tess.total_cost], [120, 240]);
  });

  test('(ruling S1) a rate that is sent wins over the staff member\'s, even a rate of 0; no staff and no rate is 0', () => {
    assert.equal(entry(run('serviceEntries.create', { description: 'x', staffId: ids.sam, rate: 10 }).id).rate, 10);
    const free = entry(run('serviceEntries.create', { description: 'x', staffId: ids.sam, rate: 0 }).id);
    assert.deepEqual([free.rate, free.total_cost], [0, 0]);
    assert.equal(entry(run('serviceEntries.create', { description: 'x', staffId: null }).id).rate, 0);
  });

  test('(ruling G17) the description is a single-line box: line breaks are removed, and one of nothing but line breaks is blank', () => {
    assert.equal(entry(run('serviceEntries.create', { description: '  Image\nanalysis\r\n ' }).id).description, 'Imageanalysis');
    assert.equal(run('serviceEntries.create', { description: '\n\r\n' }).errors[0].message, 'Description required');
  });

  test('a staff member whose stored rate is negative (old data) gives a rate of 0 rather than a refusal on a field the caller never sent', () => {
    DB.run('UPDATE people SET rate=-5 WHERE id=?', [ids.sam]);
    const res = run('serviceEntries.create', { description: 'x', staffId: ids.sam, qty: 2 });
    assert.equal(res.ok, true);
    assert.deepEqual(cols(entry(res.id), ['person_id', 'rate', 'total_cost']), [ids.sam, 0, 0]);
    assert.equal(run('serviceEntries.create', { description: 'x', staffId: ids.sam, rate: -1 }).errors[0].code, 'negative', 'a negative rate that IS sent is still refused');
  });

  test('a blank description is refused with the dialog\'s wording', () => {
    assert.deepEqual(run('serviceEntries.create', { description: '  ' }).errors, [{ code: 'required', message: 'Description required', field: 'description' }]);
    assert.equal(count('service_entries'), 0);
  });

  test('a negative quantity or rate is refused, quantity first as in the dialog', () => {
    assert.deepEqual(run('serviceEntries.create', { description: 'x', qty: -1 }).errors, [{ code: 'negative', message: 'Quantity cannot be negative', field: 'qty' }]);
    assert.deepEqual(run('serviceEntries.create', { description: 'x', rate: -1 }).errors, [{ code: 'negative', message: 'Rate cannot be negative', field: 'rate' }]);
    assert.equal(run('serviceEntries.create', { description: 'x', qty: -2, rate: -3 }).errors[0].field, 'qty');
  });

  test('a quantity and rate whose product is too large to store are refused, not stored as nothing', () => {
    assert.equal(run('serviceEntries.create', { description: 'x', qty: 1e308, rate: 10 }).errors[0].code, 'too-large');
    assert.equal(count('service_entries'), 0);
  });

  test('a date that is not a real calendar day is refused; a blank one means today', () => {
    assert.equal(run('serviceEntries.create', { description: 'x', date: '2026-02-30' }).errors[0].code, 'invalid-date');
    assert.equal(run('serviceEntries.create', { description: 'x', date: 'not-a-date' }).errors[0].code, 'invalid-date');
    assert.equal(entry(run('serviceEntries.create', { description: 'x', date: '' }, { now: NOON }).id).date, '2026-06-15');
  });

  test('the unit must be on the Service Entry Unit list the form offers; "Other" is the add-a-term button, not a unit', () => {
    const bad = run('serviceEntries.create', { description: 'x', unit: 'parsec' });
    assert.equal(bad.errors[0].code, 'invalid-value');
    assert.equal(bad.errors[0].field, 'unit');
    assert.match(bad.errors[0].message, /hour, sample, unit, day, other/);
    assert.equal(run('serviceEntries.create', { description: 'x', unit: 'Other' }).errors[0].code, 'invalid-value');
    assert.equal(entry(run('serviceEntries.create', { description: 'x', unit: 'other' }).id).unit, 'other', 'the built-in lowercase "other" is a real unit');
    DB.addVocab('SERVICE_UNIT', 'plate');
    assert.equal(entry(run('serviceEntries.create', { description: 'x', unit: 'plate' }).id).unit, 'plate');
    assert.equal(entry(run('serviceEntries.create', { description: 'x', unit: '' }).id).unit, 'hour');
  });

  test('(ruling S1) the performing staff member must exist, be facility staff, and not be retired — Tess, Ned and Rita differ in one way each', () => {
    assert.equal(run('serviceEntries.create', { description: 'x', staffId: ids.tess }).ok, true);
    const notStaff = run('serviceEntries.create', { description: 'x', staffId: ids.ned });
    assert.deepEqual([notStaff.errors[0].code, notStaff.errors[0].message, notStaff.errors[0].field], ['not-staff', 'Ned is not facility staff', 'staffId']);
    const retired = run('serviceEntries.create', { description: 'x', staffId: ids.rita });
    assert.deepEqual([retired.errors[0].code, retired.errors[0].message], ['retired', 'Rita is retired and cannot be assigned to new work']);
    assert.equal(run('serviceEntries.create', { description: 'x', staffId: 999 }).errors[0].code, 'not-found');
    assert.equal(count('service_entries'), 1);
  });

  test('(ruling G1) the instrument and the grant must exist and not be retired — nothing in the database checks them', () => {
    assert.equal(run('serviceEntries.create', { description: 'x', instrumentId: ids.retiredScope }).errors[0].code, 'retired');
    assert.equal(run('serviceEntries.create', { description: 'x', instrumentId: 999 }).errors[0].code, 'not-found');
    assert.equal(run('serviceEntries.create', { description: 'x', grantId: ids.retiredGrant }).errors[0].code, 'retired');
    assert.equal(run('serviceEntries.create', { description: 'x', grantId: 999 }).errors[0].code, 'not-found');
    assert.equal(run('serviceEntries.create', { description: 'x', instrumentId: ids.prepB, grantId: ids.grant }).ok, true, 'the same fixtures with active records');
  });

  test('(ruling G8) a project that does not exist is refused; an archived one asks first, a live one does not', () => {
    assert.equal(run('serviceEntries.create', { description: 'x', projectId: 999 }).errors[0].code, 'not-found');
    assert.equal(run('serviceEntries.create', { description: 'x', projectId: ids.liveProject }).ok, true);
    const ask = run('serviceEntries.create', { description: 'x', projectId: ids.archivedProject });
    assert.equal(ask.confirm.code, 'archived-project');
    assert.equal(ask.confirm.message, '"Old" is archived. Add this to it anyway?');
    assert.equal(count('service_entries'), 1);
    const done = run('serviceEntries.create', { description: 'x', projectId: ids.archivedProject }, { confirmed: ['archived-project'] });
    assert.equal(entry(done.id).project_id, ids.archivedProject);
  });

  test('a refusal is reported before the archived-project question, so a person is never asked about something that would fail', () => {
    const res = run('serviceEntries.create', { description: 'x', projectId: ids.archivedProject, qty: -1 });
    assert.equal(res.errors[0].code, 'negative');
  });

  test('a dry run stores nothing', () => {
    const res = run('serviceEntries.create', { description: 'x', qty: 2, rate: 5 }, { dryRun: true });
    assert.equal(res.dryRun, true);
    assert.equal(res.data.total, 10);
    assert.equal(count('service_entries'), 0);
  });
});

describe('serviceEntries.update', () => {
  let e; // staff Sam, Live project, grant 1, Scope A, 2 x 50 = 100
  beforeEach(() => {
    e = addEntry({ project_id: ids.liveProject, grant_id: ids.grant, person_id: ids.sam, instrument_id: ids.scopeA });
  });

  test('changes only the fields that were sent', () => {
    const before = entry(e);
    const res = run('serviceEntries.update', { id: e, description: 'Renamed' });
    assert.equal(res.message, 'Service entry updated');
    assert.deepEqual(cols(entry(e), FULL), cols(before, FULL).map((v, i) => (FULL[i] === 'description' ? 'Renamed' : v)));
  });

  test('(ruling G17) editing the description removes line breaks, and a description of nothing but line breaks is refused', () => {
    run('serviceEntries.update', { id: e, description: 'Re\nnamed\r\n' });
    assert.equal(entry(e).description, 'Renamed');
    assert.equal(run('serviceEntries.update', { id: e, description: '\n' }).errors[0].message, 'Description required');
  });

  test('a refusal is reported before the archived-project question on an edit too', () => {
    const res = run('serviceEntries.update', { id: e, projectId: ids.archivedProject, qty: -1 });
    assert.equal(res.confirm, undefined);
    assert.equal(res.errors[0].code, 'negative');
    assert.equal(run('serviceEntries.update', { id: e, projectId: ids.archivedProject, unit: 'parsec' }).errors[0].code, 'invalid-value');
    assert.equal(run('serviceEntries.update', { id: e, projectId: ids.archivedProject, staffId: ids.rita }).errors[0].code, 'retired');
    assert.equal(entry(e).project_id, ids.liveProject);
  });

  test('(ruling S1) sending the quantity re-prices at the stored rate; sending the rate, at the stored quantity', () => {
    run('serviceEntries.update', { id: e, qty: 3 });
    assert.deepEqual(cols(entry(e), ['qty', 'rate', 'total_cost']), [3, 50, 150]);
    run('serviceEntries.update', { id: e, rate: 10 });
    assert.deepEqual(cols(entry(e), ['qty', 'rate', 'total_cost']), [3, 10, 30]);
    const res = run('serviceEntries.update', { id: e, qty: 4, rate: 2.5 });
    assert.deepEqual(cols(entry(e), ['qty', 'rate', 'total_cost']), [4, 2.5, 10]);
    assert.equal(res.data.total, 10);
  });

  test('(ruling S4, owner; now covered by A1) lowering a live entry\'s charge needs Admin Mode, as does every edit of a service entry', () => {
    // e is 2 x 50 = 100.
    const noAdmin = { admin: false };
    const lower = run('serviceEntries.update', { id: e, qty: 1 }, noAdmin);
    assert.deepEqual(lower.errors, [{ code: 'admin-required', message: 'Only Admin Mode can edit a service entry' }]);
    assert.equal(run('serviceEntries.update', { id: e, qty: 0 }, noAdmin).errors[0].code, 'admin-required', 'the zero-then-cancel route');
    assert.equal(run('serviceEntries.update', { id: e, rate: 49.99 }, noAdmin).errors[0].code, 'admin-required');
    assert.equal(run('serviceEntries.update', { id: e, qty: 5 }, noAdmin).errors[0].code, 'admin-required', 'raising it is refused too: the whole edit needs Admin Mode');
    assert.equal(run('serviceEntries.update', { id: e, description: 'x' }, noAdmin).errors[0].code, 'admin-required', 'and so is an edit that touches no money');
    assert.deepEqual(cols(entry(e), ['qty', 'rate', 'total_cost']), [2, 50, 100], 'nothing was written');
    assert.equal(run('serviceEntries.update', { id: e, qty: 4, rate: 25 }).ok, true, 'same total, different figures');
    assert.equal(run('serviceEntries.update', { id: e, qty: 5 }).ok, true, 'a higher total');
    assert.equal(run('serviceEntries.update', { id: e, qty: 1 }).ok, true, 'Admin Mode may lower it');
    assert.equal(entry(e).total_cost, 25);
  });

  test('(behaviour change) editing something other than quantity or rate does not move the total, even on a legacy row whose total disagrees with qty x rate', () => {
    const legacy = addEntry({ qty: 1, rate: 1, total_cost: 100 });
    const normal = addEntry({ qty: 1, rate: 1, total_cost: 1 });
    run('serviceEntries.update', { id: legacy, description: 'touched' });
    run('serviceEntries.update', { id: normal, description: 'touched' });
    assert.equal(entry(legacy).total_cost, 100, 'the old dialog rewrote this to 1 on any save');
    assert.equal(entry(normal).total_cost, 1);
  });

  test('(behaviour change) a legacy total survives quantity and rate being sent back UNCHANGED — which is what the Edit dialog does — and is recomputed once one of them really changes', () => {
    const legacy = addEntry({ qty: 1, rate: 1, total_cost: 100 });
    run('serviceEntries.update', { id: legacy, description: 'touched', qty: 1, rate: 1 });
    assert.equal(entry(legacy).total_cost, 100, 'the dialog resent both figures as stored: the total must not move');
    run('serviceEntries.update', { id: legacy, qty: 2 }); // 2 x 1 is below the stored 100: a lowering, which Admin Mode may do
    assert.equal(entry(legacy).total_cost, 2);
  });

  test('a negative quantity or rate is refused, and the unit is checked against the list or the stored value', () => {
    assert.equal(run('serviceEntries.update', { id: e, qty: -1 }).errors[0].message, 'Quantity cannot be negative');
    assert.equal(run('serviceEntries.update', { id: e, rate: -1 }).errors[0].message, 'Rate cannot be negative');
    assert.equal(run('serviceEntries.update', { id: e, unit: 'parsec' }).errors[0].code, 'invalid-value');
    assert.equal(entry(e).rate, 50);
    DB.run("UPDATE service_entries SET unit='fortnight' WHERE id=?", [e]);
    assert.equal(run('serviceEntries.update', { id: e, unit: 'fortnight' }).ok, true, 'a unit that predates the list survives');
    assert.equal(run('serviceEntries.update', { id: e, description: 'again' }).ok, true);
    assert.equal(entry(e).unit, 'fortnight');
    assert.equal(run('serviceEntries.update', { id: e, unit: '' }).ok, true);
    assert.equal(entry(e).unit, 'hour');
  });

  test('an unknown entry and a blank description are refused', () => {
    assert.equal(run('serviceEntries.update', { id: 999, description: 'x' }).errors[0].code, 'not-found');
    assert.equal(run('serviceEntries.update', { id: e, description: ' ' }).errors[0].message, 'Description required');
    assert.equal(entry(e).description, 'Prep');
  });

  test('a blank date means today; an omitted date is left alone; a malformed one is refused', () => {
    run('serviceEntries.update', { id: e, description: 'x' });
    assert.equal(entry(e).date, '2026-03-05');
    run('serviceEntries.update', { id: e, date: '' }, { now: NOON });
    assert.equal(entry(e).date, '2026-06-15');
    assert.equal(run('serviceEntries.update', { id: e, date: '2026-13-01' }).errors[0].code, 'invalid-date');
  });

  test('a retired staff member already on the entry survives an edit (resent or not); a different retired one is refused', () => {
    const withRita = addEntry({ person_id: ids.rita });
    assert.equal(run('serviceEntries.update', { id: withRita, description: 'x' }).ok, true);
    assert.equal(run('serviceEntries.update', { id: withRita, staffId: ids.rita, qty: 5 }).ok, true);
    assert.equal(entry(withRita).person_id, ids.rita);
    assert.equal(run('serviceEntries.update', { id: e, staffId: ids.rita }).errors[0].code, 'retired');
    assert.equal(entry(e).person_id, ids.sam);
  });

  test('someone who has since stopped being facility staff stays on the entry, but cannot be newly picked', () => {
    DB.run('UPDATE people SET is_staff=0 WHERE id=?', [ids.sam]);
    assert.equal(run('serviceEntries.update', { id: e, staffId: ids.sam, description: 'x' }).ok, true);
    assert.equal(run('serviceEntries.update', { id: e, staffId: ids.ned }).errors[0].code, 'not-staff');
    assert.equal(run('serviceEntries.update', { id: e, staffId: ids.tess }).ok, true);
    assert.equal(entry(e).person_id, ids.tess);
  });

  test('changing the staff member does not change the rate; null clears the staff member', () => {
    run('serviceEntries.update', { id: e, staffId: ids.tess });
    assert.deepEqual(cols(entry(e), ['person_id', 'rate', 'total_cost']), [ids.tess, 50, 100]);
    run('serviceEntries.update', { id: e, staffId: null });
    assert.equal(entry(e).person_id, null);
  });

  test('a retired instrument or grant already on the entry survives; a different retired one is refused', () => {
    const old = addEntry({ instrument_id: ids.retiredScope, grant_id: ids.retiredGrant });
    assert.equal(run('serviceEntries.update', { id: old, instrumentId: ids.retiredScope, grantId: ids.retiredGrant, description: 'x' }).ok, true);
    assert.deepEqual(cols(entry(old), ['instrument_id', 'grant_id']), [ids.retiredScope, ids.retiredGrant]);
    assert.equal(run('serviceEntries.update', { id: e, instrumentId: ids.retiredScope }).errors[0].code, 'retired');
    assert.equal(run('serviceEntries.update', { id: e, grantId: ids.retiredGrant }).errors[0].code, 'retired');
    assert.equal(run('serviceEntries.update', { id: e, instrumentId: 999 }).errors[0].code, 'not-found');
    assert.equal(run('serviceEntries.update', { id: e, grantId: 999 }).errors[0].code, 'not-found');
    run('serviceEntries.update', { id: e, instrumentId: null, grantId: null });
    assert.deepEqual(cols(entry(e), ['instrument_id', 'grant_id']), [null, null]);
  });

  test('(ruling G8) moving an entry onto an archived project asks; one already on it is not asked; null clears the project', () => {
    const ask = run('serviceEntries.update', { id: e, projectId: ids.archivedProject });
    assert.equal(ask.confirm.code, 'archived-project');
    assert.equal(entry(e).project_id, ids.liveProject);
    run('serviceEntries.update', { id: e, projectId: ids.archivedProject }, { confirmed: ['archived-project'] });
    assert.equal(entry(e).project_id, ids.archivedProject);
    assert.equal(run('serviceEntries.update', { id: e, projectId: ids.archivedProject, description: 'edited in place' }).ok, true, 'already on it');
    assert.equal(run('serviceEntries.update', { id: e, projectId: ids.liveProject }).ok, true, 'moving off it');
    assert.equal(run('serviceEntries.update', { id: e, projectId: 999 }).errors[0].code, 'not-found');
    run('serviceEntries.update', { id: e, projectId: null });
    assert.equal(entry(e).project_id, null);
  });

  test('an edit never touches whether the entry is cancelled', () => {
    run('serviceEntries.cancel', { id: e }, { confirmed: ['cancel'] });
    const before = entry(e);
    run('serviceEntries.update', { id: e, description: 'x', date: '2026-03-09' });
    assert.deepEqual(cols(entry(e), ['is_cancelled', 'cancelled_at', 'billing_retained']), cols(before, ['is_cancelled', 'cancelled_at', 'billing_retained']));
  });

  test('(ruling S3) a cancelled entry cannot have its quantity or rate changed until it is reinstated', () => {
    const cancelled = addEntry({ is_cancelled: 1, billing_retained: 1 });
    const active = addEntry({}); // same figures, not cancelled
    const msg = 'This service entry is cancelled. Reinstate it to change its quantity or rate.';
    assert.deepEqual(run('serviceEntries.update', { id: cancelled, qty: 9 }).errors, [{ code: 'cancelled-locked', message: msg, field: 'qty' }]);
    assert.deepEqual(run('serviceEntries.update', { id: cancelled, rate: 9 }).errors, [{ code: 'cancelled-locked', message: msg, field: 'rate' }]);
    assert.equal(run('serviceEntries.update', { id: active, qty: 9 }).ok, true, 'the identical edit on an active entry is fine');
    assert.deepEqual(cols(entry(cancelled), ['qty', 'rate', 'total_cost']), [2, 50, 100]);
    run('serviceEntries.reinstate', { id: cancelled });
    assert.equal(run('serviceEntries.update', { id: cancelled, qty: 9 }).ok, true);
    assert.equal(entry(cancelled).total_cost, 450);
  });

  test('(ruling S3) the lock is exact: a resent figure that differs by a tenth of a unit or by 0.0001 is still a change', () => {
    const cancelled = addEntry({ is_cancelled: 1, billing_retained: 1 }); // qty 2, rate 50
    for (const qty of [2.4, 2.0001, 1.9999]) assert.equal(run('serviceEntries.update', { id: cancelled, qty }).errors[0].code, 'cancelled-locked', `qty ${qty}`);
    for (const rate of [50.4, 50.0001, 49.9999]) assert.equal(run('serviceEntries.update', { id: cancelled, rate }).errors[0].code, 'cancelled-locked', `rate ${rate}`);
    assert.deepEqual(cols(entry(cancelled), ['qty', 'rate', 'total_cost']), [2, 50, 100]);
    assert.equal(run('serviceEntries.update', { id: cancelled, qty: 2, rate: 50 }).ok, true, 'the exact stored figures are not a change');
  });

  test('(ruling S3) everything except quantity and rate stays editable on a cancelled entry, and resending the stored figures is not a change', () => {
    const cancelled = addEntry({ is_cancelled: 1, billing_retained: 1, qty: 1, rate: 1, total_cost: 100 });
    const res = run('serviceEntries.update', {
      id: cancelled, description: 'Corrected', date: '2026-03-20', staffId: ids.tess, projectId: ids.liveProject,
      grantId: ids.grant, instrumentId: ids.prepB, unit: 'day', qty: 1, rate: 1
    });
    assert.equal(res.ok, true);
    assert.deepEqual(cols(entry(cancelled), FULL),
      [ids.liveProject, ids.grant, ids.tess, ids.prepB, '2026-03-20', 'Corrected', 1, 'day', 1, 100, 1, 1]);
    // The charge a cancelled entry keeps is not recalculated behind its back, even resent.
  });
});

describe('serviceEntries.cancel', () => {
  let paid; let free;
  beforeEach(() => {
    paid = addEntry({ description: 'Paid work', qty: 2, rate: 50, total_cost: 100 });
    free = addEntry({ description: 'Free work', qty: 0, rate: 50, total_cost: 0 });
  });
  const state = (id) => cols(entry(id), ['is_cancelled', 'billing_retained']);

  test('(ruling S2; now covered by A1) without Admin Mode a service entry cannot be cancelled at all, whatever `billing` says, and nothing is written', () => {
    for (const input of [{ id: paid }, { id: paid, billing: 'keep' }, { id: paid, billing: 'waive' }, { id: free }]) {
      const res = run('serviceEntries.cancel', input, { admin: false, confirmed: ['cancel'] });
      assert.deepEqual(res.errors, [{ code: 'admin-required', message: 'Only Admin Mode can cancel a service entry' }]);
    }
    assert.deepEqual(state(paid), [0, 0]);
    assert.equal(entry(paid).cancelled_at, '');
    assert.deepEqual(state(free), [0, 0]);
  });

  test('(ruling S2) an entry with a charge asks which to do — keep or waive', () => {
    const res = run('serviceEntries.cancel', { id: paid }, { admin: true });
    assert.equal(res.choice.field, 'billing');
    assert.equal(res.choice.title, 'Cancel Service Entry');
    assert.equal(res.choice.message, '"Paid work" stays on the record either way — does its $100.00 charge still count toward Project Costs?');
    assert.deepEqual(res.choice.options.map((o) => o.value), ['keep', 'waive']);
    assert.deepEqual(state(paid), [0, 0]);
  });

  test('(ruling S2) "waive" drops the charge and "keep" holds it', () => {
    const waived = run('serviceEntries.cancel', { id: paid, billing: 'waive' }, { admin: true });
    assert.equal(waived.message, 'Service entry cancelled');
    assert.equal(waived.data.billingRetained, false);
    assert.deepEqual(state(paid), [1, 0]);
    const other = addEntry({ description: 'Other', total_cost: 40 });
    const kept = run('serviceEntries.cancel', { id: other, billing: 'keep' }, { admin: true });
    assert.equal(kept.message, 'Service entry cancelled — charge kept');
    assert.deepEqual(state(other), [1, 1]);
  });

  test('a billing value that is neither keep nor waive is refused', () => {
    assert.equal(run('serviceEntries.cancel', { id: paid, billing: 'half' }, { admin: true }).errors[0].code, 'invalid-value');
  });

  test('an entry with no charge needs only a plain confirmation, and keeps nothing', () => {
    const row = addEntry({ description: 'Nothing due', qty: 0, total_cost: 0 });
    const res = run('serviceEntries.cancel', { id: row });
    assert.equal(res.confirm.code, 'cancel');
    assert.equal(res.confirm.message, 'Cancel "Nothing due"? It stays on the record; there\'s no charge to reconcile.');
    const done = run('serviceEntries.cancel', { id: row }, { confirmed: ['cancel'] });
    assert.equal(done.message, 'Service entry cancelled');
    assert.equal(done.data.billingRetained, false);
    assert.deepEqual(state(row), [1, 0]);
  });

  test('(ruling S2) whether there is a charge is the STORED total, not quantity times rate: an old row of 2 x 50 with a total of 0 gets the no-charge confirmation', () => {
    const legacy = addEntry({ description: 'Old row', qty: 2, rate: 50, total_cost: 0 });
    const res = run('serviceEntries.cancel', { id: legacy });
    assert.equal(res.confirm.message, 'Cancel "Old row"? It stays on the record; there\'s no charge to reconcile.');
    assert.equal(run('serviceEntries.cancel', { id: legacy }, { admin: true }).confirm.code, 'cancel', 'no keep-or-waive choice even in Admin Mode');
    // And the other way round: nothing to multiply, but a stored charge.
    const charged = addEntry({ description: 'Odd row', qty: 0, rate: 0, total_cost: 80 });
    assert.match(run('serviceEntries.cancel', { id: charged }).choice.message, /\$80\.00 charge/);
  });

  test('billing on an entry with no charge is ignored: in Admin Mode, "keep" still needs only the plain confirmation and keeps nothing', () => {
    for (const actor of ['ui', 'ai']) {
      const row = addEntry({ description: 'No charge', qty: 0, total_cost: 0 });
      const ask = run('serviceEntries.cancel', { id: row, billing: 'keep' }, { actor, confirmed: ['admin-decision'] });
      assert.equal(ask.confirm.code, 'cancel');
      assert.equal(ask.confirm.message, 'Cancel "No charge"? It stays on the record; there\'s no charge to reconcile.');
      const done = run('serviceEntries.cancel', { id: row, billing: 'keep' }, { actor, confirmed: ['admin-decision', 'cancel'] });
      assert.equal(done.data.billingRetained, false);
      assert.deepEqual(state(row), [1, 0]);
    }
  });

  test('an outside caller that fills in `billing` itself is put to a person by the core before anything is written', () => {
    const ask = run('serviceEntries.cancel', { id: paid, billing: 'waive' }, { actor: 'ai', confirmed: ['admin-decision'] });
    // One question, not two: the choice's own question already says what the assistant chose.
    assert.equal(ask.confirm.code, 'choice-billing-waive');
    assert.match(ask.confirm.message, /The assistant chose: Cancel & Waive Charge/);
    assert.deepEqual(state(paid), [0, 0]);
    assert.equal(run('serviceEntries.cancel', { id: paid, billing: 'waive' }, { actor: 'ai', confirmed: ['admin-decision', 'choice-billing-waive'] }).data.billingRetained, false);
    assert.deepEqual(state(paid), [1, 0]);
  });

  test('(ruling G6) cancelling a cancelled entry is refused, not turned into a reinstate', () => {
    run('serviceEntries.cancel', { id: paid, billing: 'keep' });
    const stamp = entry(paid).cancelled_at;
    const res = run('serviceEntries.cancel', { id: paid }, { confirmed: ['cancel'] });
    assert.deepEqual([res.errors[0].code, res.errors[0].message], ['already-cancelled', '"Paid work" is already cancelled. To change whether its charge is kept, reinstate it and cancel it again.']);
    assert.deepEqual(state(paid), [1, 1]);
    assert.equal(entry(paid).cancelled_at, stamp);
  });

  test('an unknown entry is refused', () => {
    assert.equal(run('serviceEntries.cancel', { id: 999 }).errors[0].code, 'not-found');
  });

  test('a dry run cancels nothing', () => {
    const res = run('serviceEntries.cancel', { id: paid, billing: 'keep' }, { dryRun: true });
    assert.equal(res.dryRun, true);
    assert.equal(res.data.billingRetained, true);
    assert.deepEqual(state(paid), [0, 0]);
  });

  test('the Project Costs rule, read through Reports: a waived charge stops counting, a kept one still does', () => {
    new Function(fs.readFileSync(path.join(REPO, 'js', 'reports.js'), 'utf8'))(); // binds to this file's database
    const Reports = globalThis.Reports;
    const waived = addEntry({ project_id: ids.liveProject, description: 'Waived', total_cost: 50 });
    const kept = addEntry({ project_id: ids.liveProject, description: 'Kept', total_cost: 50 });
    const plain = addEntry({ project_id: ids.liveProject, description: 'Plain', total_cost: 25 });
    run('serviceEntries.cancel', { id: waived, billing: 'waive' }, { admin: true });
    run('serviceEntries.cancel', { id: kept, billing: 'keep' });
    const { rows, totalRevenue } = Reports.computeServiceEntryRows('2026-03-01', '2026-03-31');
    const byId = (id) => rows.find((r) => r.id === id);
    assert.deepEqual([byId(waived).moneyCounts, byId(waived).countedCost], [false, 0]);
    assert.deepEqual([byId(kept).moneyCounts, byId(kept).countedCost], [true, 50]);
    assert.deepEqual([byId(plain).moneyCounts, byId(plain).countedCost], [true, 25]);
    const others = 100; // "Paid work" from this group's beforeEach is not on a project but is in the range
    assert.equal(totalRevenue, others + 75, 'two entries of 50 differ only in how they were cancelled');
    const live = Reports.computeProjectRows('2026-03-01', '2026-03-31').projects.find((p) => p.key === String(ids.liveProject));
    assert.equal(live.cost, 75, 'the project row counts the kept and plain entries and not the waived one');
  });
});

describe('serviceEntries.reinstate', () => {
  test('clears the cancelled state, the stamp and the kept-charge flag', () => {
    const e = addEntry({ is_cancelled: 1, billing_retained: 1 });
    const res = run('serviceEntries.reinstate', { id: e });
    assert.equal(res.message, 'Service entry reinstated');
    assert.deepEqual(cols(entry(e), ['is_cancelled', 'cancelled_at', 'billing_retained']), [0, '', 0]);
  });

  test('(ruling G6) an entry that is not cancelled is refused, and an unknown one', () => {
    const e = addEntry({});
    const res = run('serviceEntries.reinstate', { id: e });
    assert.deepEqual([res.errors[0].code, res.errors[0].message], ['not-cancelled', '"Prep" is not cancelled']);
    assert.equal(run('serviceEntries.reinstate', { id: 999 }).errors[0].code, 'not-found');
  });

  test('a dry run reinstates nothing', () => {
    const e = addEntry({ is_cancelled: 1, billing_retained: 1 });
    run('serviceEntries.reinstate', { id: e }, { dryRun: true });
    assert.deepEqual(cols(entry(e), ['is_cancelled', 'billing_retained']), [1, 1]);
  });
});

/* ================================================================================================
   Issue #72: staff time in hours is billed like a booking's staff line (any part of an hour is a whole hour)
   ================================================================================================ */

describe('(issue #72) service entries bill staff hours like bookings', () => {
  const hours = (id) => cols(entry(id), ['qty', 'billed_hours', 'exact_hours', 'total_cost']);
  const staffHour = (qty, more) => run('serviceEntries.create', Object.assign({ description: 'Staff time', staffId: ids.sam, unit: 'hour', qty, rate: 100 }, more));

  test('the acceptance figures: 0.4 h -> 100 (worked 0.4, billed 1); 2.0 h -> 200; 1.1 h -> 200', () => {
    const a = staffHour(0.4);
    assert.deepEqual(a.data, { total: 100, workedHours: 0.4, billedHours: 1, exactHours: false });
    assert.deepEqual(hours(a.id), [0.4, 1, 0, 100], 'the typed quantity is stored as the hours worked, the billed hours beside it');
    const b = staffHour(2.0);
    assert.deepEqual([b.data.total, b.data.workedHours, b.data.billedHours], [200, 2, 2]);
    const c = staffHour(1.1);
    assert.deepEqual([c.data.total, c.data.workedHours, c.data.billedHours], [200, 1.1, 2]);
    assert.deepEqual(hours(c.id), [1.1, 2, 0, 200]);
  });

  test('it is the booking rule itself (UI.billableStaffHours): no staff time is 0, and a whole hour stays itself', () => {
    assert.deepEqual([staffHour(0).data.total, staffHour(0).data.billedHours], [0, 0]);
    assert.equal(staffHour(3).data.total, 300);
    assert.equal(staffHour(3.01).data.total, 400);
    assert.equal(staffHour(0.01).data.total, 100);
  });

  test('rounding is per entry: eight entries of 0.55 h bill 8 hours, not the 5 hours their sum (4.4) would', () => {
    const totals = [];
    for (let i = 0; i < 8; i++) totals.push(staffHour(0.55).data.total);
    assert.deepEqual(totals, [100, 100, 100, 100, 100, 100, 100, 100]);
    assert.equal(DB.row('SELECT SUM(billed_hours) AS h, SUM(qty) AS q FROM service_entries').h, 8);
  });

  test('a unit that is not hour, and an entry with no staff member, keep quantity x rate and store no billed hours', () => {
    const sample = run('serviceEntries.create', { description: 'x', staffId: ids.sam, unit: 'sample', qty: 0.4, rate: 100 });
    assert.deepEqual(sample.data, { total: 40, workedHours: null, billedHours: null, exactHours: false });
    assert.deepEqual(hours(sample.id), [0.4, null, 0, 40]);
    const nobody = run('serviceEntries.create', { description: 'x', unit: 'hour', qty: 0.4, rate: 100 });
    assert.deepEqual(nobody.data, { total: 40, workedHours: null, billedHours: null, exactHours: false });
    assert.deepEqual(hours(nobody.id), [0.4, null, 0, 40]);
  });

  test('a blank unit means hour, so a staff entry with no unit is billed by the rule too', () => {
    const res = run('serviceEntries.create', { description: 'x', staffId: ids.sam, qty: 0.4, rate: 100 });
    assert.deepEqual([entry(res.id).unit, res.data.total, res.data.billedHours], ['hour', 100, 1]);
  });

  test('the opt-out: exactHours bills the hours as worked, and is stored on the entry; it needs Admin Mode like every service-entry change', () => {
    const res = staffHour(0.4, { exactHours: true });
    assert.deepEqual(res.data, { total: 40, workedHours: 0.4, billedHours: 0.4, exactHours: true });
    assert.deepEqual(hours(res.id), [0.4, 0.4, 1, 40]);
    const refused = run('serviceEntries.create', { description: 'x', staffId: ids.sam, qty: 0.4, rate: 100, exactHours: true }, { admin: false });
    assert.equal(refused.errors[0].code, 'admin-required');
    assert.equal(run('serviceEntries.create', { description: 'x', staffId: ids.sam, exactHours: 'yes' }).errors[0].code, 'invalid-type');
  });

  test('a dry run reports both figures and stores nothing', () => {
    const res = staffHour(0.4, {});
    const n = count('service_entries');
    const dry = run('serviceEntries.create', { description: 'x', staffId: ids.sam, unit: 'hour', qty: 1.1, rate: 100 }, { dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.data, { total: 200, workedHours: 1.1, billedHours: 2, exactHours: false });
    assert.equal(count('service_entries'), n);
    const dryEdit = run('serviceEntries.update', { id: res.id, qty: 2.5 }, { dryRun: true });
    assert.deepEqual(dryEdit.data, { total: 300, workedHours: 2.5, billedHours: 3, exactHours: false });
    assert.deepEqual(hours(res.id), [0.4, 1, 0, 100]);
  });

  test('an edit bills again only when the quantity, the rate or the hour rule\'s mode changes', () => {
    const e = staffHour(0.4).id;
    assert.deepEqual(run('serviceEntries.update', { id: e, description: 'renamed', qty: 0.4, rate: 100, unit: 'hour', staffId: ids.sam, exactHours: false }).data,
      { total: 100, workedHours: 0.4, billedHours: 1, exactHours: false });
    run('serviceEntries.update', { id: e, qty: 1.1 });
    assert.deepEqual(hours(e), [1.1, 2, 0, 200]);
    run('serviceEntries.update', { id: e, rate: 50 });
    assert.deepEqual(hours(e), [1.1, 2, 0, 100]);
    run('serviceEntries.update', { id: e, exactHours: true });
    assert.deepEqual(hours(e), [1.1, 1.1, 1, 55]);
    run('serviceEntries.update', { id: e, exactHours: false });
    assert.deepEqual(hours(e), [1.1, 2, 0, 100]);
    run('serviceEntries.update', { id: e, unit: 'sample' });
    assert.deepEqual(hours(e), [1.1, null, 0, 55], 'the unit moved off hour: quantity x rate');
    run('serviceEntries.update', { id: e, unit: 'hour' });
    assert.deepEqual(hours(e), [1.1, 2, 0, 100]);
  });

  test('(DEFAULT) removing the staff member bills the entry as quantity x rate; adding one bills it by the rule', () => {
    const e = staffHour(0.4).id;
    const res = run('serviceEntries.update', { id: e, staffId: null });
    assert.deepEqual(res.data, { total: 40, workedHours: null, billedHours: null, exactHours: false });
    assert.deepEqual(hours(e), [0.4, null, 0, 40]);
    run('serviceEntries.update', { id: e, staffId: ids.tess });
    assert.deepEqual(hours(e), [0.4, 1, 0, 100], 'the rate stays the stored one when the staff member changes');
  });

  test('one staff member for another, and one unit that is not hour for another, do not bill an entry again', () => {
    const legacy = addEntry({ person_id: ids.sam, qty: 0.4, rate: 100, total_cost: 40 }); // saved before the rule
    run('serviceEntries.update', { id: legacy, staffId: ids.tess });
    assert.deepEqual(hours(legacy), [0.4, null, 0, 40]);
    const sample = addEntry({ qty: 2, unit: 'sample', rate: 1, total_cost: 99 });
    run('serviceEntries.update', { id: sample, unit: 'day' });
    assert.deepEqual(hours(sample), [2, null, 0, 99]);
  });

  test('existing entries keep their saved totals: an entry saved before the rule is untouched by an edit of anything else', () => {
    const legacy = addEntry({ person_id: ids.sam, qty: 0.4, rate: 100, total_cost: 40 });
    const res = run('serviceEntries.update', { id: legacy, description: 'touched', date: '2026-03-09', qty: 0.4, rate: 100, unit: 'hour', staffId: ids.sam, exactHours: false });
    assert.deepEqual(res.data, { total: 40, workedHours: 0.4, billedHours: null, exactHours: false });
    assert.deepEqual(hours(legacy), [0.4, null, 0, 40]);
  });

  test('(ruling S3) a cancelled entry cannot have its exact hours switched; another staff member is allowed and its saved figures do not move', () => {
    const e = staffHour(0.4).id;
    run('serviceEntries.cancel', { id: e, billing: 'keep' }, { confirmed: ['billing'] });
    assert.equal(entry(e).is_cancelled, 1);
    const msg = 'This service entry is cancelled. Reinstate it to change whether its hours are billed exactly as worked.';
    assert.deepEqual(run('serviceEntries.update', { id: e, exactHours: true }).errors, [{ code: 'cancelled-locked', message: msg, field: 'exactHours' }]);
    assert.equal(run('serviceEntries.update', { id: e, qty: 0.5 }).errors[0].code, 'cancelled-locked');
    assert.deepEqual(hours(e), [0.4, 1, 0, 100]);
    const swapped = run('serviceEntries.update', { id: e, staffId: ids.tess, qty: 0.4, rate: 100, unit: 'hour', exactHours: false, description: 'kept' });
    assert.equal(swapped.ok, true, 'another staff member, and every figure sent back as stored, are allowed');
    assert.equal(swapped.data.total, 100);
    assert.deepEqual([entry(e).person_id, ...hours(e)], [ids.tess, 0.4, 1, 0, 100], 'the cancelled entry\'s money does not move');
    run('serviceEntries.reinstate', { id: e });
    assert.equal(run('serviceEntries.update', { id: e, exactHours: true }).ok, true);
    assert.deepEqual(hours(e), [0.4, 0.4, 1, 40]);
  });

  test('(S5 DEFAULT, review) a cancelled entry cannot switch the hour rule on or off: staff added or removed on hours, the unit to or from hour with staff', () => {
    const staffMsg = 'This service entry is cancelled. Reinstate it to add or remove its staff member: on staff time in hours that changes how it is billed.';
    const unitMsg = 'This service entry is cancelled. Reinstate it to change its unit to or from hour: with a staff member that changes how it is billed.';
    const cancel = (id) => run('serviceEntries.cancel', { id, billing: 'keep' }, { confirmed: ['billing'] });
    const snap = (id) => cols(entry(id), ['person_id', 'unit', 'qty', 'rate', 'billed_hours', 'exact_hours', 'total_cost']);

    const a = staffHour(0.4).id; cancel(a);
    const aBefore = snap(a); const logs = count('change_log');
    assert.deepEqual(run('serviceEntries.update', { id: a, unit: 'sample' }).errors, [{ code: 'cancelled-locked', message: unitMsg, field: 'unit' }]);
    assert.deepEqual(run('serviceEntries.update', { id: a, staffId: null }).errors, [{ code: 'cancelled-locked', message: staffMsg, field: 'staffId' }]);
    assert.deepEqual(run('serviceEntries.price', { id: a, unit: 'sample' }).errors, [{ code: 'cancelled-locked', message: unitMsg, field: 'unit' }], 'the preview refuses what Save refuses');
    assert.deepEqual(run('serviceEntries.price', { id: a, staffId: null }).errors[0].field, 'staffId');
    assert.deepEqual(snap(a), aBefore, 'nothing is written');
    assert.equal(count('change_log'), logs);

    // Staff added to a cancelled entry in hours that had none, and the unit moved to hour on one with staff.
    const b = run('serviceEntries.create', { description: 'nobody', unit: 'hour', qty: 0.4, rate: 100 }).id; cancel(b);
    assert.deepEqual(run('serviceEntries.update', { id: b, staffId: ids.sam }).errors, [{ code: 'cancelled-locked', message: staffMsg, field: 'staffId' }]);
    const c = run('serviceEntries.create', { description: 'samples', staffId: ids.sam, unit: 'sample', qty: 0.4, rate: 100 }).id; cancel(c);
    assert.deepEqual(run('serviceEntries.update', { id: c, unit: 'hour' }).errors, [{ code: 'cancelled-locked', message: unitMsg, field: 'unit' }]);

    // What does not switch the rule stays open: one non-hour unit for another, the staff member of a non-hour entry removed, unit
    // to or from hour with no staff member.
    assert.equal(run('serviceEntries.update', { id: c, unit: 'day' }).ok, true);
    assert.equal(run('serviceEntries.update', { id: c, staffId: null }).ok, true);
    assert.equal(run('serviceEntries.update', { id: c, unit: 'hour' }).ok, true, 'no staff member now, so hour does not switch the rule');
    assert.deepEqual(snap(c), [null, 'hour', 0.4, 100, null, 0, 40], 'its money did not move');

    // Reinstating unlocks it, and the entry is then billed by the rule it ends up under (the review's case: never the wrong one).
    run('serviceEntries.reinstate', { id: a });
    assert.equal(run('serviceEntries.update', { id: a, unit: 'sample' }).ok, true);
    assert.deepEqual(snap(a), [ids.sam, 'sample', 0.4, 100, null, 0, 40]);
    run('serviceEntries.reinstate', { id: b });
    run('serviceEntries.update', { id: b, staffId: ids.sam });
    assert.deepEqual(hours(b), [0.4, 1, 0, 100]);
  });

  test('(review) a cancelled entry cannot leave the rule switched while its money is frozen: after reinstating it is billed by the rule its staff and unit say', () => {
    const e = staffHour(0.4).id;
    run('serviceEntries.cancel', { id: e, billing: 'keep' }, { confirmed: ['billing'] });
    run('serviceEntries.update', { id: e, unit: 'sample' });   // refused now
    run('serviceEntries.reinstate', { id: e });
    run('serviceEntries.update', { id: e, description: 'after reinstating', qty: 0.4, rate: 100, unit: entry(e).unit, staffId: ids.sam });
    const r = entry(e);
    assert.deepEqual([r.unit, r.billed_hours, r.total_cost], ['hour', 1, 100], 'staff time in hours, billed 1 hour');
  });

  test('serviceEntries.price answers what a save would store, without storing anything', () => {
    const n = count('service_entries');
    const q = run('serviceEntries.price', { staffId: ids.sam, qty: 0.4, unit: 'hour', rate: 100 }, { admin: false });
    assert.deepEqual(q.data, { total: 100, workedHours: 0.4, billedHours: 1, exactHours: false, kept: false });
    assert.equal(run('serviceEntries.price', { staffId: ids.sam, qty: 2 }, { admin: false }).data.total, 180, 'the rate left out is the staff member\'s own');
    assert.equal(count('service_entries'), n);
    const e = staffHour(0.4).id;
    const legacy = addEntry({ person_id: ids.sam, qty: 0.4, rate: 100, total_cost: 40 });
    assert.deepEqual(run('serviceEntries.price', { id: legacy, staffId: ids.sam, qty: 0.4, rate: 100, unit: 'hour', exactHours: false }).data,
      { total: 40, workedHours: 0.4, billedHours: null, exactHours: false, kept: true });
    assert.deepEqual(run('serviceEntries.price', { id: legacy, qty: 0.5 }).data, { total: 100, workedHours: 0.5, billedHours: 1, exactHours: false, kept: false });
    assert.deepEqual(run('serviceEntries.price', { id: e, exactHours: true }).data, { total: 40, workedHours: 0.4, billedHours: 0.4, exactHours: true, kept: false });
    assert.equal(run('serviceEntries.price', { qty: -1 }).errors[0].code, 'negative');
    assert.equal(run('serviceEntries.price', { id: 999 }).errors[0].code, 'not-found');
    run('serviceEntries.cancel', { id: e, billing: 'keep' }, { confirmed: ['billing'] });
    assert.equal(run('serviceEntries.price', { id: e, exactHours: true }).errors[0].code, 'cancelled-locked', 'the quote refuses what the save would');
    assert.deepEqual(run('serviceEntries.price', { id: e, staffId: ids.tess }).data, { total: 100, workedHours: 0.4, billedHours: 1, exactHours: false, kept: true },
      'and a cancelled entry keeps its saved total and billed hours');
    assert.equal(run('serviceEntries.price', { id: e, description: 'x' }).errors[0].code, 'unknown-field', 'it takes only what decides the price');
  });

  test('(review) serviceEntries.price checks the unit against the list exactly as create and update do', () => {
    for (const unit of ['Other', 'zzz']) {
      const create = run('serviceEntries.create', { description: 'x', staffId: ids.sam, unit, qty: 1, rate: 1 });
      const price = run('serviceEntries.price', { staffId: ids.sam, unit, qty: 1, rate: 1 });
      assert.equal(create.errors[0].code, 'invalid-value');
      assert.deepEqual(price.errors, create.errors, unit + ': the preview refuses with the very refusal Save gives');
    }
    const e = staffHour(0.4).id;
    const update = run('serviceEntries.update', { id: e, unit: 'zzz' });
    assert.equal(update.errors[0].code, 'invalid-value');
    assert.deepEqual(run('serviceEntries.price', { id: e, unit: 'zzz' }).errors, update.errors);
    // A unit the entry already holds is allowed though no longer on the list, and a stored blank sent back blank stays blank.
    const custom = addEntry({ person_id: ids.sam, qty: 2, unit: 'Hours', rate: 10, total_cost: 20 });
    assert.equal(run('serviceEntries.price', { id: custom, unit: 'Hours', qty: 3 }).data.total, 30, '"Hours" is not hour (S5): quantity x rate');
    const blank = addEntry({ person_id: ids.sam, qty: 0.4, unit: '', rate: 100, total_cost: 40 });
    assert.deepEqual(run('serviceEntries.price', { id: blank, unit: '' }).data, { total: 40, workedHours: 0.4, billedHours: null, exactHours: false, kept: true });
    assert.equal(run('serviceEntries.update', { id: blank, unit: '' }).ok, true);
    assert.equal(entry(blank).unit, '');
  });

  test('(review) serviceEntries.list gives billedHours and exactHours as a JSON number (or null) and a boolean', () => {
    const a = staffHour(0.4).id;
    const b = staffHour(1.1, { exactHours: true }).id;
    const c = run('serviceEntries.create', { description: 'samples', unit: 'sample', qty: 2, rate: 5 }).id;
    const items = run('serviceEntries.list', {}).data.items;
    const pick = (id) => { const x = items.find((i) => i.id === id); return [x.total, x.qty, x.rate, x.billedHours, x.exactHours]; };
    assert.deepEqual(pick(a), [100, 0.4, 100, 1, false]);
    assert.deepEqual(pick(b), [110, 1.1, 100, 1.1, true]);
    assert.deepEqual(pick(c), [10, 2, 5, null, false]);
  });

  test('(D1) for the assistant the figures are JSON numbers, kept while contact details are hidden', async () => {
    const res = await Commands.runExternal('serviceEntries.create', { description: 'x', staffId: ids.sam, unit: 'hour', qty: 0.4, rate: 100 }, { dryRun: true }, { admin: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.data, { total: 100, workedHours: 0.4, billedHours: 1, exactHours: false });
    const q = await Commands.runExternal('serviceEntries.price', { staffId: ids.sam, unit: 'hour', qty: 1.1, rate: 100 }, {}, { admin: false });
    assert.deepEqual(q.data, { total: 200, workedHours: 1.1, billedHours: 2, exactHours: false, kept: false });
    assert.equal(q.message, 'Price Service Entry: here is the answer.');
  });
});

describe('every Grants and Service Entries change is logged; a refusal or a question is not', () => {
  test('one line per change, naming the actor, the command and the entity', () => {
    const asked = { actor: 'ai', confirmed: ['admin-decision'] };   // an outside caller's use of Admin Mode is put to a person
    const g = run('grants.create', { name: 'Logged' }, asked);
    run('grants.create', { name: '' }, asked);
    run('grants.retire', { id: g.id });                                  // stops at the confirmation
    const e = run('serviceEntries.create', { description: 'Logged work', qty: 1, rate: 10 }, asked);
    run('serviceEntries.cancel', { id: e.id, billing: 'keep' });
    assert.deepEqual(
      DB.rows('SELECT actor, command, entity, entity_id, summary FROM change_log ORDER BY id'),
      [
        { actor: 'ai', command: 'grants.create', entity: 'grants', entity_id: g.id, summary: 'Grant added' },
        { actor: 'ai', command: 'serviceEntries.create', entity: 'service_entries', entity_id: e.id, summary: 'Service entry saved' },
        { actor: 'ui', command: 'serviceEntries.cancel', entity: 'service_entries', entity_id: e.id, summary: 'Service entry cancelled — charge kept' }
      ]
    );
  });
});

describe('the tool list an AI is shown', () => {
  test('all eight write commands exist, destructive ones are marked, and no description uses developer words', () => {
    const mine = ['grants.create', 'grants.restore', 'grants.retire', 'grants.update',
      'serviceEntries.cancel', 'serviceEntries.create', 'serviceEntries.reinstate', 'serviceEntries.update'];
    // Other files (the lookups) add commands under the same domains; only these eight are asserted here.
    const list = Commands.list().filter((c) => mine.includes(c.name));
    assert.deepEqual(list.map((c) => c.name).sort(), mine.slice().sort());
    assert.deepEqual(list.filter((c) => c.destructive).map((c) => c.name).sort(), ['grants.retire', 'serviceEntries.cancel'].sort());
    list.forEach((c) => assert.doesNotMatch(c.title + ' ' + c.description, /schema|join table|transaction|foreign key/i, c.name));
    const update = list.find((c) => c.name === 'grants.update');
    assert.match(update.inputSchema.properties.userIds.description, /restrict/);
    assert.match(update.inputSchema.properties.userIds.description, /COMPLETE list/);
  });
});
