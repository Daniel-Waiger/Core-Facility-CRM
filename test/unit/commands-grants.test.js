/* commands-grants.test.js — the Grants and Service Entries commands (js/commands-grants.js).
 *
 * Each test states a rule an outside caller must not be able to get around. Tests named "(ruling …)"
 * pin behaviour the facility owner decided deliberately differs from the old dialog.
 *
 * The last section drives the real save functions in js/app.js (gSave, seSave, …) with a fake dialog
 * and the commands with the same input, and requires identical rows. That section needs the old
 * functions to still be in app.js; once the dialogs call the commands it skips itself.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { freshCommands } = require('./helpers/commands');
const { freshApp } = require('./helpers/app-harness');
const { seedFixture } = require('./helpers/sqlite');
const { REPO } = require('./helpers/load-module');

let Commands; let DB; let ids;
const run = (name, input, ctx) => Commands.run(name, input, ctx);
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
    assert.equal(res.confirm.message, 'There is already a grant named "nih r01". Continue anyway?');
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
    assert.equal(res.confirm.message, '"Typo" isn\'t referenced by any project or booking, so there\'s no history to keep. Delete permanently?');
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

  test('(behaviour change) editing something other than quantity or rate does not move the total, even on a legacy row whose total disagrees with qty x rate', () => {
    const legacy = addEntry({ qty: 1, rate: 1, total_cost: 100 });
    const normal = addEntry({ qty: 1, rate: 1, total_cost: 1 });
    run('serviceEntries.update', { id: legacy, description: 'touched' });
    run('serviceEntries.update', { id: normal, description: 'touched' });
    assert.equal(entry(legacy).total_cost, 100, 'the old dialog rewrote this to 1 on any save');
    assert.equal(entry(normal).total_cost, 1);
  });

  test('(behaviour change) the legacy total IS recomputed as soon as quantity or rate is sent', () => {
    const legacy = addEntry({ qty: 1, rate: 1, total_cost: 100 });
    run('serviceEntries.update', { id: legacy, qty: 1 });
    assert.equal(entry(legacy).total_cost, 1);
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

  test('(ruling S2) without Admin Mode an entry with a charge asks once, saying the charge is kept and only Admin Mode can waive it', () => {
    const res = run('serviceEntries.cancel', { id: paid });
    assert.equal(res.confirm.code, 'cancel');
    assert.equal(res.confirm.title, 'Cancel Service Entry');
    assert.equal(res.confirm.confirmText, 'Cancel Entry');
    assert.equal(res.confirm.cancelText, 'Keep Entry');
    assert.equal(res.confirm.message, 'Cancel "Paid work"? It stays on the record, and its $100.00 charge still counts toward Project Costs. Only Admin Mode can waive it.');
    assert.deepEqual(state(paid), [0, 0]);
  });

  test('(ruling S2) confirmed without Admin Mode, the charge is kept and the entry is stamped cancelled', () => {
    const res = run('serviceEntries.cancel', { id: paid }, { confirmed: ['cancel'] });
    assert.equal(res.message, 'Service entry cancelled — charge kept');
    assert.equal(res.data.billingRetained, true);
    assert.deepEqual(state(paid), [1, 1]);
    assert.notEqual(entry(paid).cancelled_at, '');
    assert.deepEqual(state(free), [0, 0], 'the other entry is untouched');
  });

  test('(ruling S2) billing "keep" without Admin Mode is the same as leaving it out', () => {
    assert.equal(run('serviceEntries.cancel', { id: paid, billing: 'keep' }).confirm.code, 'cancel');
    assert.equal(run('serviceEntries.cancel', { id: paid, billing: 'keep' }, { confirmed: ['cancel'] }).data.billingRetained, true);
  });

  test('(ruling S2) billing "waive" without Admin Mode is refused, and nothing is written', () => {
    const res = run('serviceEntries.cancel', { id: paid, billing: 'waive' }, { confirmed: ['cancel'] });
    assert.deepEqual(res.errors.map((e) => e.code), ['admin-required']);
    assert.deepEqual(state(paid), [0, 0]);
    assert.equal(entry(paid).cancelled_at, '');
  });

  test('(ruling S2) in Admin Mode, an entry with a charge asks which to do — keep or waive', () => {
    const res = run('serviceEntries.cancel', { id: paid }, { admin: true });
    assert.equal(res.choice.field, 'billing');
    assert.equal(res.choice.title, 'Cancel Service Entry');
    assert.equal(res.choice.message, '"Paid work" stays on the record either way — does its $100.00 charge still count toward Project Costs?');
    assert.deepEqual(res.choice.options.map((o) => o.value), ['keep', 'waive']);
    assert.deepEqual(state(paid), [0, 0]);
  });

  test('(ruling S2) in Admin Mode, "waive" drops the charge and "keep" holds it', () => {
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

  test('an entry with no charge needs only a plain confirmation, with or without Admin Mode, and keeps nothing', () => {
    for (const admin of [false, true]) {
      const row = addEntry({ description: 'Nothing due', qty: 0, total_cost: 0 });
      const res = run('serviceEntries.cancel', { id: row }, { admin });
      assert.equal(res.confirm.code, 'cancel');
      assert.equal(res.confirm.message, 'Cancel "Nothing due"? It stays on the record; there\'s no charge to reconcile.');
      const done = run('serviceEntries.cancel', { id: row }, { admin, confirmed: ['cancel'] });
      assert.equal(done.message, 'Service entry cancelled');
      assert.equal(done.data.billingRetained, false);
      assert.deepEqual(state(row), [1, 0]);
    }
  });

  test('(ruling S2) whether there is a charge is the STORED total, not quantity times rate: an old row of 2 x 50 with a total of 0 gets the no-charge confirmation', () => {
    const legacy = addEntry({ description: 'Old row', qty: 2, rate: 50, total_cost: 0 });
    const res = run('serviceEntries.cancel', { id: legacy });
    assert.equal(res.confirm.message, 'Cancel "Old row"? It stays on the record; there\'s no charge to reconcile.');
    assert.equal(run('serviceEntries.cancel', { id: legacy }, { admin: true }).confirm.code, 'cancel', 'no keep-or-waive choice even in Admin Mode');
    // And the other way round: nothing to multiply, but a stored charge.
    const charged = addEntry({ description: 'Odd row', qty: 0, rate: 0, total_cost: 80 });
    assert.match(run('serviceEntries.cancel', { id: charged }).confirm.message, /\$80\.00 charge still counts/);
  });

  test('billing on an entry with no charge is ignored: in Admin Mode, "keep" still needs only the plain confirmation and keeps nothing', () => {
    for (const actor of ['ui', 'ai']) {
      const row = addEntry({ description: 'No charge', qty: 0, total_cost: 0 });
      const ask = run('serviceEntries.cancel', { id: row, billing: 'keep' }, { admin: true, actor });
      assert.equal(ask.confirm.code, 'cancel');
      assert.equal(ask.confirm.message, 'Cancel "No charge"? It stays on the record; there\'s no charge to reconcile.');
      const done = run('serviceEntries.cancel', { id: row, billing: 'keep' }, { admin: true, actor, confirmed: ['cancel'] });
      assert.equal(done.data.billingRetained, false);
      assert.deepEqual(state(row), [1, 0]);
    }
  });

  test('an outside caller that fills in `billing` itself is put to a person by the core before anything is written', () => {
    const ask = run('serviceEntries.cancel', { id: paid, billing: 'waive' }, { admin: true, actor: 'ai' });
    assert.equal(ask.confirm.code, 'choice-billing-waive');
    assert.deepEqual(state(paid), [0, 0]);
    assert.equal(run('serviceEntries.cancel', { id: paid, billing: 'waive' }, { admin: true, actor: 'ai', confirmed: ['choice-billing-waive'] }).data.billingRetained, false);
    assert.deepEqual(state(paid), [1, 0]);
  });

  test('(ruling G6) cancelling a cancelled entry is refused, not turned into a reinstate', () => {
    run('serviceEntries.cancel', { id: paid }, { confirmed: ['cancel'] });
    const stamp = entry(paid).cancelled_at;
    const res = run('serviceEntries.cancel', { id: paid }, { confirmed: ['cancel'], admin: true, });
    assert.deepEqual([res.errors[0].code, res.errors[0].message], ['already-cancelled', '"Paid work" is already cancelled']);
    assert.deepEqual(state(paid), [1, 1]);
    assert.equal(entry(paid).cancelled_at, stamp);
  });

  test('an unknown entry is refused', () => {
    assert.equal(run('serviceEntries.cancel', { id: 999 }).errors[0].code, 'not-found');
  });

  test('a dry run cancels nothing', () => {
    const res = run('serviceEntries.cancel', { id: paid }, { confirmed: ['cancel'], dryRun: true });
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
    run('serviceEntries.cancel', { id: kept }, { confirmed: ['cancel'] });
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

describe('every Grants and Service Entries change is logged; a refusal or a question is not', () => {
  test('one line per change, naming the actor, the command and the entity', () => {
    const g = run('grants.create', { name: 'Logged' }, { actor: 'ai' });
    run('grants.create', { name: '' }, { actor: 'ai' });
    run('grants.retire', { id: g.id });                                  // stops at the confirmation
    const e = run('serviceEntries.create', { description: 'Logged work', qty: 1, rate: 10 }, { actor: 'ai' });
    run('serviceEntries.cancel', { id: e.id }, { confirmed: ['cancel'] });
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

/* ================================================================================================
   Parity: the old dialog save functions in js/app.js and these commands must leave the same rows.
   ================================================================================================ */

// app.js keeps gSave, seSave, … private; read the file as text and add an object exposing them just
// before its closing `})(window);`, the same technique helpers/app-harness.js uses for its own list.
const APP_SRC = fs.readFileSync(path.join(REPO, 'js', 'app.js'), 'utf8');
const OLD_SAVERS_PRESENT = /INSERT INTO grants \(name, number, note\)/.test(APP_SRC) && /INSERT INTO service_entries \(project_id/.test(APP_SRC);
const skip = OLD_SAVERS_PRESENT ? false : 'the dialogs in app.js no longer hold their own save logic';

function loadOldSavers() {
  const src = APP_SRC;
  const marker = '\n})(window);';
  const idx = src.lastIndexOf(marker);
  const expose = `
  global.__GRANTS_SAVERS__ = { gSave: gSave, gEditSave: gEditSave, retireGrant: retireGrant, restoreGrant: restoreGrant,
    seSave: seSave, seEditSave: seEditSave, cancelServiceEntry: cancelServiceEntry, reinstateServiceEntry: reinstateServiceEntry };
`;
  new Function(src.slice(0, idx) + expose + src.slice(idx))();
  return globalThis.__GRANTS_SAVERS__;
}

// A hand-built stand-in for the open dialog, covering only what these savers read.
function fakeDialog(fields, tokens) {
  return {
    querySelector(sel) {
      const m = /^#([\w-]+)$/.exec(sel);
      if (m && m[1] in fields) return { value: String(fields[m[1]]), classList: { add() {}, remove() {} } };
      return null;
    },
    querySelectorAll(sel) {
      const m = /^\.token-picker\[data-kind="([\w-]+)"\] \.token-list \.token$/.exec(sel);
      return m ? ((tokens || {})[m[1]] || []).map((id) => ({ dataset: { id: String(id) } })) : [];
    },
    closest() { return {}; }
  };
}

describe('parity with the old dialog save functions', () => {
  let app; let old;

  // The real app, booted once for the whole group; the top-level beforeEach empties its database.
  before(async () => {
    app = await freshApp();
    DB = app.DB; Commands = globalThis.Commands;
    old = OLD_SAVERS_PRESENT ? loadOldSavers() : null;
    app.UI.closeDim = () => {};
  });

  // Everything the old function and the command both write, minus timestamps (kept as "set or not").
  function snapshot() {
    const stamp = (v) => (v ? '<set>' : v);
    return {
      grants: DB.rows('SELECT id, name, number, note, is_retired, retired_at FROM grants ORDER BY id').map((r) => Object.assign(r, { retired_at: stamp(r.retired_at) })),
      grant_users: DB.rows('SELECT grant_id, person_id FROM grant_users ORDER BY grant_id, person_id'),
      service_entries: DB.rows(`SELECT id, project_id, grant_id, person_id, instrument_id, date, description, qty, unit, rate, total_cost, is_cancelled, cancelled_at, billing_retained
                               FROM service_entries ORDER BY id`).map((r) => Object.assign(r, { cancelled_at: stamp(r.cancelled_at) })),
      meetings: DB.rows('SELECT id, grant_id FROM meetings ORDER BY id'),
      projects: DB.rows('SELECT id, grant_id FROM projects ORDER BY id')
    };
  }

  // Runs `viaOld` on a fresh world, snapshots, rebuilds the same world, runs `viaCommand`, snapshots.
  async function bothWays(setup, viaOld, viaCommand) {
    setup && setup();
    await viaOld();
    const a = snapshot();
    resetWorld();
    setup && setup();
    await viaCommand();
    return [a, snapshot()];
  }

  const same = async (setup, viaOld, viaCommand, why) => {
    const [a, b] = await bothWays(setup, viaOld, viaCommand);
    assert.deepEqual(b, a, why);
    return a;
  };

  test('gSave and grants.create store the same grant and allowed users', { skip }, async () => {
    const snap = await same(null,
      () => { app.UI.topModal = () => fakeDialog({ 'g-name': '  CAR-T R01 ', 'g-number': ' N1 ', 'g-note': ' hi ' }, { 'grant-users': [ids.alice, ids.sam, ids.ned] }); old.gSave(); },
      () => { assert.equal(run('grants.create', { name: '  CAR-T R01 ', number: ' N1 ', note: ' hi ', userIds: [ids.alice, ids.sam, ids.ned] }).ok, true); });
    assert.equal(snap.grants.length, 3);
    assert.equal(snap.grant_users.length, 3);
  });

  test('gSave and grants.create agree on a bare name', { skip }, async () => {
    await same(null,
      () => { app.UI.topModal = () => fakeDialog({ 'g-name': 'Solo', 'g-number': '', 'g-note': '' }, {}); old.gSave(); },
      () => { run('grants.create', { name: 'Solo' }); });
  });

  test('gEditSave and grants.update store the same grant, replacing the allowed users the same way', { skip }, async () => {
    const setup = () => DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (1, ?), (1, ?)', [ids.alice, ids.dov]);
    const snap = await same(setup,
      () => { app.UI.topModal = () => fakeDialog({ 'ge-name': ' Renamed ', 'ge-number': '', 'ge-note': 'n' }, { 'grant-users': [ids.dov, ids.sam] }); old.gEditSave(ids.grant); },
      () => { assert.equal(run('grants.update', { id: ids.grant, name: ' Renamed ', number: '', note: 'n', userIds: [ids.dov, ids.sam] }).ok, true); });
    assert.deepEqual(snap.grant_users.map((r) => r.person_id), [ids.sam, ids.dov]);
  });

  test('retireGrant and grants.retire agree on the retire branch', { skip }, async () => {
    const setup = () => { DB.run("INSERT INTO meetings (title, date, grant_id) VALUES ('B','2026-03-05',1)"); addEntry({ grant_id: 1 }); DB.run('UPDATE projects SET grant_id=1 WHERE id=1'); };
    const snap = await same(setup,
      async () => { app.setConfirm(true); await old.retireGrant(ids.grant); },
      () => { assert.equal(run('grants.retire', { id: ids.grant }, { confirmed: ['retire'] }).ok, true); });
    assert.equal(snap.grants[0].is_retired, 1);
  });

  test('retireGrant and grants.retire agree on the delete branch, allowed users included', { skip }, async () => {
    const setup = () => { DB.run("INSERT INTO grants (name) VALUES ('Typo')"); DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (3, ?)', [ids.alice]); };
    const snap = await same(setup,
      async () => { app.setConfirm(true); await old.retireGrant(3); },
      () => { assert.equal(run('grants.retire', { id: 3 }, { confirmed: ['delete'] }).data.outcome, 'deleted'); });
    assert.equal(snap.grants.length, 2);
  });

  test('restoreGrant and grants.restore agree', { skip }, async () => {
    await same(null, () => old.restoreGrant(ids.retiredGrant), () => { run('grants.restore', { id: ids.retiredGrant }); });
  });

  const SE_FORM = (p, o) => Object.assign({
    [`${p}-desc`]: 'Image analysis', [`${p}-date`]: '2026-04-02', [`${p}-staff`]: ids.tess, [`${p}-project`]: ids.liveProject,
    [`${p}-grant`]: ids.grant, [`${p}-inst`]: ids.scopeA, [`${p}-qty`]: '3', [`${p}-unit`]: 'sample', [`${p}-rate`]: '12.5'
  }, o);

  test('seSave and serviceEntries.create store the same entry', { skip }, async () => {
    const snap = await same(null,
      () => { app.UI.topModal = () => fakeDialog(SE_FORM('se')); old.seSave(); },
      () => { run('serviceEntries.create', { description: 'Image analysis', date: '2026-04-02', staffId: ids.tess, projectId: ids.liveProject, grantId: ids.grant, instrumentId: ids.scopeA, qty: 3, unit: 'sample', rate: 12.5 }); });
    assert.equal(snap.service_entries[0].total_cost, 37.5);
  });

  test('seSave and serviceEntries.create agree on the rounding of the total', { skip }, async () => {
    const snap = await same(null,
      () => { app.UI.topModal = () => fakeDialog(SE_FORM('se', { 'se-qty': '2', 'se-rate': '10.005', 'se-staff': '', 'se-project': '', 'se-grant': '', 'se-inst': '' })); old.seSave(); },
      () => { run('serviceEntries.create', { description: 'Image analysis', date: '2026-04-02', qty: 2, unit: 'sample', rate: 10.005 }); });
    assert.equal(snap.service_entries[0].total_cost, 20.01);
  });

  test('seSave with the rate the form prefilled and serviceEntries.create with no rate agree — the staff member\'s own', { skip }, async () => {
    const snap = await same(null,
      () => { app.UI.topModal = () => fakeDialog(SE_FORM('se', { 'se-staff': ids.sam, 'se-rate': '90', 'se-qty': '1.5' })); old.seSave(); },
      () => { run('serviceEntries.create', { description: 'Image analysis', date: '2026-04-02', staffId: ids.sam, projectId: ids.liveProject, grantId: ids.grant, instrumentId: ids.scopeA, qty: 1.5, unit: 'sample' }); });
    assert.deepEqual([snap.service_entries[0].rate, snap.service_entries[0].total_cost], [90, 135]);
  });

  test('seSave and serviceEntries.create agree when the form is left at its defaults', { skip }, async () => {
    const defaults = { 'se-date': '', 'se-staff': '', 'se-project': '', 'se-grant': '', 'se-inst': '', 'se-qty': '1', 'se-unit': 'hour', 'se-rate': '0' };
    await same(null,
      () => { app.UI.topModal = () => fakeDialog(SE_FORM('se', Object.assign({ 'se-desc': 'Bare' }, defaults))); old.seSave(); },
      () => { run('serviceEntries.create', { description: 'Bare' }); });
  });

  test('seEditSave and serviceEntries.update store the same entry when every field is sent', { skip }, async () => {
    const setup = () => addEntry({ project_id: 1, grant_id: 1, person_id: ids.sam, instrument_id: 1 });
    const snap = await same(setup,
      () => { app.UI.topModal = () => fakeDialog(SE_FORM('see', { 'see-desc': 'Edited', 'see-qty': '4', 'see-rate': '2.5', 'see-staff': ids.tess, 'see-project': '', 'see-inst': ids.prepB })); old.seEditSave(1); },
      () => { run('serviceEntries.update', { id: 1, description: 'Edited', date: '2026-04-02', staffId: ids.tess, projectId: null, grantId: ids.grant, instrumentId: ids.prepB, qty: 4, unit: 'sample', rate: 2.5 }); });
    assert.deepEqual([snap.service_entries[0].total_cost, snap.service_entries[0].project_id], [10, null]);
  });

  test('seEditSave and serviceEntries.update agree on a legacy row once quantity and rate are sent', { skip }, async () => {
    const setup = () => addEntry({ qty: 1, rate: 1, total_cost: 100 });
    const snap = await same(setup,
      () => { app.UI.topModal = () => fakeDialog(SE_FORM('see', { 'see-staff': '', 'see-project': '', 'see-grant': '', 'see-inst': '', 'see-qty': '1', 'see-rate': '1', 'see-unit': 'hour' })); old.seEditSave(1); },
      () => { run('serviceEntries.update', { id: 1, description: 'Image analysis', date: '2026-04-02', staffId: null, projectId: null, grantId: null, instrumentId: null, qty: 1, unit: 'hour', rate: 1 }); });
    assert.equal(snap.service_entries[0].total_cost, 1);
  });

  test('(behaviour change) on a legacy row an edit of the description alone moves the total in the old dialog and not in the command', { skip }, async () => {
    const setup = () => addEntry({ qty: 1, rate: 1, total_cost: 100, project_id: null });
    setup();
    app.UI.topModal = () => fakeDialog({ 'see-desc': 'Touched', 'see-date': '2026-03-05', 'see-staff': '', 'see-project': '', 'see-grant': '', 'see-inst': '', 'see-qty': '1', 'see-unit': 'hour', 'see-rate': '1' });
    old.seEditSave(1);
    assert.equal(entry(1).total_cost, 1, 'the old dialog re-priced a row it was only asked to rename');
    resetWorld(); setup();
    run('serviceEntries.update', { id: 1, description: 'Touched' });
    assert.equal(entry(1).total_cost, 100);
  });

  // The old dialog toggles through a small promise-based chooser; click the wanted button on it.
  function oldCancel(id, choice) {
    let buttons;
    app.UI.openModal = () => {
      buttons = {};
      return { closest: () => ({}), querySelector: (sel) => { const m = /data-act="(\w+)"/.exec(sel); return m ? (buttons[m[1]] = buttons[m[1]] || {}) : null; } };
    };
    app.UI.confirmModal = () => Promise.resolve(true);
    const p = old.cancelServiceEntry(id);
    if (choice) buttons[choice].onclick();
    return p;
  }

  test('cancelServiceEntry choosing "Keep" and serviceEntries.cancel confirmed without Admin Mode keep the charge identically', { skip }, async () => {
    const snap = await same(() => addEntry({ total_cost: 100 }), () => oldCancel(1, 'keep'), () => { run('serviceEntries.cancel', { id: 1 }, { confirmed: ['cancel'] }); });
    assert.deepEqual([snap.service_entries[0].is_cancelled, snap.service_entries[0].billing_retained], [1, 1]);
  });

  test('cancelServiceEntry choosing "Waive" and serviceEntries.cancel in Admin Mode waive identically', { skip }, async () => {
    const snap = await same(() => addEntry({ total_cost: 100 }), () => oldCancel(1, 'waive'), () => { run('serviceEntries.cancel', { id: 1, billing: 'waive' }, { admin: true }); });
    assert.deepEqual([snap.service_entries[0].is_cancelled, snap.service_entries[0].billing_retained], [1, 0]);
  });

  test('cancelServiceEntry and serviceEntries.cancel agree on an entry with no charge', { skip }, async () => {
    const snap = await same(() => addEntry({ qty: 0, total_cost: 0 }), () => oldCancel(1, null), () => { run('serviceEntries.cancel', { id: 1 }, { confirmed: ['cancel'] }); });
    assert.deepEqual([snap.service_entries[0].is_cancelled, snap.service_entries[0].billing_retained], [1, 0]);
  });

  test('reinstateServiceEntry and serviceEntries.reinstate agree', { skip }, async () => {
    const snap = await same(() => addEntry({ is_cancelled: 1, billing_retained: 1 }), () => old.reinstateServiceEntry(1), () => { run('serviceEntries.reinstate', { id: 1 }); });
    assert.deepEqual([snap.service_entries[0].is_cancelled, snap.service_entries[0].billing_retained], [0, 0]);
  });

  test('(ruling S2) what the old dialog let anyone do — waive without Admin Mode — the command refuses', { skip }, async () => {
    addEntry({ total_cost: 100 });
    await oldCancel(1, 'waive');
    assert.deepEqual(cols(entry(1), ['is_cancelled', 'billing_retained']), [1, 0], 'the old dialog waived for anyone');
    resetWorld(); addEntry({ total_cost: 100 });
    assert.equal(run('serviceEntries.cancel', { id: 1, billing: 'waive' }, { confirmed: ['cancel'] }).errors[0].code, 'admin-required');
    assert.deepEqual(cols(entry(1), ['is_cancelled', 'billing_retained']), [0, 0]);
  });

  test('(ruling G6) what the old dialog did on an already cancelled entry — reinstated it — the command refuses', { skip }, async () => {
    addEntry({ is_cancelled: 1, billing_retained: 1 });
    await oldCancel(1, null);
    assert.equal(entry(1).is_cancelled, 0, 'the old dialog turned cancel into reinstate');
    resetWorld(); addEntry({ is_cancelled: 1, billing_retained: 1 });
    assert.equal(run('serviceEntries.cancel', { id: 1 }).errors[0].code, 'already-cancelled');
    assert.equal(entry(1).is_cancelled, 1);
  });
});
