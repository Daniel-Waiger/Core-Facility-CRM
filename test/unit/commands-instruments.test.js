/* commands-instruments.test.js — the Instruments and instrument-training commands
 * (js/commands-instruments.js).
 *
 * Each test states a rule an outside caller must not be able to get around. The dialogs in app.js
 * call these same commands, so a rule proven here holds for a person clicking Save and for an AI
 * sending JSON alike. The last section is the parity check: for every input the OLD dialog code
 * (iSave, iEditSave, retireInstrument, trainingSave, removeTraining, driven with a fake dialog)
 * accepts, the stored rows must match the command's, column for column.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { freshCommands, commandModules } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { installDomStubs } = require('./helpers/stub-dom');
const { sourcePath, REPO } = require('./helpers/load-module');

/* One database per file, emptied between tests: every sql.js database is a fresh asm.js heap that
   is never handed back inside one process, and this file runs well over a hundred cases. */
function resetDb(db) {
  db.run('PRAGMA foreign_keys = OFF');
  db.rows("SELECT name FROM sqlite_master WHERE type='table'").forEach((t) => {
    if (!['sqlite_sequence', 'app_config', 'category_policies'].includes(t.name)) db.run(`DELETE FROM ${t.name}`);
  });
  db.run('DELETE FROM sqlite_sequence');
  db.run('PRAGMA foreign_keys = ON');
}

let Commands; let DB; let ids;
const run = (name, input, ctx) => Commands.run(name, input, ctx);
const ADMIN = { admin: true };
const inst = (id) => DB.row('SELECT * FROM instruments WHERE id=?', [id]);
const count = (sql, params) => DB.row(`SELECT COUNT(*) AS c FROM ${sql}`, params || []).c;
const supervisors = (id) => DB.rows('SELECT person_id FROM instrument_staff WHERE instrument_id=? ORDER BY person_id', [id]).map((r) => r.person_id);
const tierRates = (id) => DB.rows('SELECT tier_id, cost FROM instrument_tier_rates WHERE instrument_id=? ORDER BY tier_id', [id]);
const trainingRow = (id) => DB.row('SELECT * FROM person_instrument_training WHERE id=?', [id]);

/* On top of seedFixture (alice 1 non-staff PI, sam 2 staff, scopeA 1, prepB 2):
     tess  staff, active          rita  staff, RETIRED      — differ only in retirement
     nate  not staff, active                                 — differs from tess only in the staff flag
     tiers: Academic (active) and Industry (retired)         — differ only in retirement           */
function seed(db) {
  const base = seedFixture(db);
  db.run("INSERT INTO people (name, type, organization, is_staff, rate, is_retired) VALUES ('Tess','Facility Staff','Core',1,80,0)");
  db.run("INSERT INTO people (name, type, organization, is_staff, rate, is_retired) VALUES ('Rita','Facility Staff','Core',1,80,1)");
  db.run("INSERT INTO people (name, type, organization, is_staff, rate, is_retired) VALUES ('Nate','Facility Staff','Core',0,80,0)");
  db.run("INSERT INTO pricing_tiers (name, overhead_pct, is_retired) VALUES ('Academic', 0, 0)");
  db.run("INSERT INTO pricing_tiers (name, overhead_pct, is_retired) VALUES ('Industry', 0, 1)");
  return Object.assign(base, { tess: 3, rita: 4, nate: 5, academic: 1, industry: 2 });
}

let mainApp;
before(async () => { mainApp = await freshCommands(); });
const useMain = () => {
  Object.assign(globalThis, { DB: mainApp.DB, UI: mainApp.UI, Commands: mainApp.Commands });
  Commands = mainApp.Commands; DB = mainApp.DB;
};


beforeEach(() => {
  useMain();
  resetDb(DB);
  ids = seed(DB);
});

/* ============================== instruments.create ============================== */

describe('instruments.create', () => {
  const FULL = {
    name: '  Zeiss LSM 980 ', kind: 'Confocal', status: 'Maintenance', location: ' Room 204 ', note: ' 405/488 nm ',
    cost: 120.5, costUnit: 'weight', minDurationMins: 30, maxDurationMins: 240, minGapMins: 15, minNoticeHours: 2.5,
    supervisorIds: [2, 3]
  };

  test('stores every column trimmed, the supervisors, and returns the new id', () => {
    const res = run('instruments.create', FULL);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.message, 'Instrument added');
    const r = inst(res.id);
    assert.deepEqual(
      [r.name, r.kind, r.status, r.location, r.note, r.cost, r.cost_unit, r.min_duration_mins, r.max_duration_mins, r.min_gap_mins, r.min_notice_hours, r.is_retired, r.retired_at],
      ['Zeiss LSM 980', 'Confocal', 'Maintenance', 'Room 204', '405/488 nm', 120.5, 'weight', 30, 240, 15, 2.5, 0, '']
    );
    assert.deepEqual(supervisors(res.id), [ids.sam, ids.tess]);
    assert.equal(count('instrument_tier_rates WHERE instrument_id=?', [res.id]), 0);
  });

  test('a name alone is enough: Available, billed per time, cost 0, no constraints', () => {
    const r = inst(run('instruments.create', { name: 'Solo' }).id);
    assert.deepEqual(
      [r.kind, r.status, r.location, r.note, r.cost, r.cost_unit, r.min_duration_mins, r.max_duration_mins, r.min_gap_mins, r.min_notice_hours],
      ['', 'Available', '', '', 0, 'time', 0, 0, 0, 0]
    );
  });

  test('every booking constraint is stored in its own column (the conflict check reads these)', () => {
    const r = inst(run('instruments.create', { name: 'C', minDurationMins: 1, maxDurationMins: 2, minGapMins: 3, minNoticeHours: 4 }).id);
    assert.deepEqual([r.min_duration_mins, r.max_duration_mins, r.min_gap_mins, r.min_notice_hours], [1, 2, 3, 4]);
  });

  test('a blank name is refused with the dialog\'s own wording, and nothing is stored', () => {
    const before = count('instruments');
    const res = run('instruments.create', { name: '   ' });
    assert.deepEqual(res.errors, [{ code: 'required', message: 'Instrument name required', field: 'name' }]);
    assert.equal(count('instruments'), before);
  });

  for (const [field, label] of [['cost', 'Cost'], ['minDurationMins', 'Min Duration'], ['maxDurationMins', 'Max Duration'], ['minGapMins', 'Min Gap'], ['minNoticeHours', 'Min Notice']]) {
    test(`a negative ${label} is refused with the dialog's wording`, () => {
      const res = run('instruments.create', { name: 'X', [field]: -1 });
      assert.deepEqual(res.errors, [{ code: 'negative', message: `${label} cannot be negative`, field }]);
      assert.equal(count("instruments WHERE name='X'"), 0);
    });
  }

  test('when several numbers are negative the first in the dialog\'s order is named', () => {
    const res = run('instruments.create', { name: 'X', minNoticeHours: -1, minDurationMins: -1, cost: -1 });
    assert.equal(res.errors[0].message, 'Cost cannot be negative');
  });

  test('minutes are whole numbers (the form\'s step is 1)', () => {
    assert.deepEqual(run('instruments.create', { name: 'X', minDurationMins: 1.5 }).errors,
      [{ code: 'not-whole', message: 'Min Duration must be a whole number of minutes', field: 'minDurationMins' }]);
    assert.equal(run('instruments.create', { name: 'X', maxDurationMins: 90.5 }).errors[0].message, 'Max Duration must be a whole number of minutes');
    assert.equal(run('instruments.create', { name: 'X', minGapMins: 0.5 }).errors[0].message, 'Min Gap must be a whole number of minutes');
  });

  test('ruling G17: name, location and configuration notes are one-line boxes — line breaks are removed', () => {
    const r = inst(run('instruments.create', { name: ' Zeiss\nLSM \r\n', location: 'Room\r\n2', note: 'a\nb' }).id);
    assert.deepEqual([r.name, r.location, r.note], ['ZeissLSM', 'Room2', 'ab']);
  });

  test('a name that is nothing but line breaks is a blank name', () => {
    assert.equal(run('instruments.create', { name: '\n\r\n' }).errors[0].message, 'Instrument name required');
  });

  test('a maximum duration shorter than the minimum is refused (it would make every booking fail)', () => {
    const refused = run('instruments.create', { name: 'X', minDurationMins: 60, maxDurationMins: 30 });
    assert.deepEqual(refused.errors, [{ code: 'max-below-min', message: 'Maximum duration cannot be shorter than the minimum duration', field: 'maxDurationMins' }]);
    assert.equal(count("instruments WHERE name='X'"), 0);
    assert.equal(run('instruments.create', { name: 'Equal', minDurationMins: 60, maxDurationMins: 60 }).ok, true, 'equal is fine');
    assert.equal(run('instruments.create', { name: 'NoMax', minDurationMins: 60, maxDurationMins: 0 }).ok, true, '0 means no maximum');
    assert.equal(run('instruments.create', { name: 'NoMin', minDurationMins: 0, maxDurationMins: 30 }).ok, true, '0 means no minimum');
  });

  test('tier rates are not accepted on create — as today, they are set on an existing instrument', () => {
    assert.equal(run('instruments.create', { name: 'X', tierRates: [] }, ADMIN).errors[0].code, 'unknown-field');
  });

  test('a status that is not one of the form\'s four is refused', () => {
    const res = run('instruments.create', { name: 'X', status: 'Exploded' });
    assert.equal(res.errors[0].code, 'invalid-value');
    assert.equal(res.errors[0].field, 'status');
    assert.match(res.errors[0].message, /Available, In-use, Maintenance, Down/);
  });

  test('a blank status is refused rather than stored', () => {
    assert.equal(run('instruments.create', { name: 'X', status: '' }).errors[0].code, 'required');
  });

  test('cost unit must come from the Billed per list — an unknown one would silently bill per amount', () => {
    const res = run('instruments.create', { name: 'X', costUnit: 'weird' });
    assert.equal(res.errors[0].code, 'invalid-value');
    assert.equal(res.errors[0].field, 'costUnit');
    assert.match(res.errors[0].message, /time, unit, weight, other/);
  });

  test('a blank cost unit means time, as in the dialog', () => {
    assert.equal(inst(run('instruments.create', { name: 'X', costUnit: '' }).id).cost_unit, 'time');
  });

  test('"Other" is the form\'s add-a-term button, not a cost unit or modality that can be stored', () => {
    assert.equal(run('instruments.create', { name: 'X', costUnit: 'Other' }).errors[0].code, 'invalid-value');
    assert.equal(run('instruments.create', { name: 'X', kind: 'Other' }).errors[0].code, 'invalid-value');
  });

  test('a cost unit and a modality the facility added to its own lists are accepted', () => {
    DB.addVocab('UNIT', 'slide');
    DB.addVocab('MODALITY', 'Cryo-EM');
    const r = inst(run('instruments.create', { name: 'X', costUnit: 'slide', kind: 'Cryo-EM' }).id);
    assert.deepEqual([r.cost_unit, r.kind], ['slide', 'Cryo-EM']);
  });

  test('a modality that is not on the list is refused; blank is allowed', () => {
    assert.equal(run('instruments.create', { name: 'X', kind: 'NoSuchModality' }).errors[0].field, 'kind');
    assert.equal(run('instruments.create', { name: 'Y', kind: '' }).ok, true);
  });

  test('ruling I2: a supervisor must be facility staff — a non-staff person is refused, an otherwise identical staff member is not', () => {
    const refused = run('instruments.create', { name: 'X', supervisorIds: [ids.nate] });
    assert.deepEqual(refused.errors, [{ code: 'not-staff', message: 'Nate is not facility staff', field: 'supervisorIds[0]' }]);
    assert.equal(count("instruments WHERE name='X'"), 0);
    assert.equal(run('instruments.create', { name: 'X', supervisorIds: [ids.tess] }).ok, true);
  });

  test('ruling I2: a retired supervisor is refused on a new instrument, an otherwise identical active one is not', () => {
    const refused = run('instruments.create', { name: 'X', supervisorIds: [ids.rita] });
    assert.deepEqual(refused.errors, [{ code: 'retired', message: 'Rita is retired and cannot be assigned to new work', field: 'supervisorIds[0]' }]);
    assert.equal(run('instruments.create', { name: 'X', supervisorIds: [ids.tess] }).ok, true);
  });

  test('a supervisor id that does not exist is refused', () => {
    assert.equal(run('instruments.create', { name: 'X', supervisorIds: [999] }).errors[0].code, 'not-found');
  });

  test('the same supervisor twice is refused', () => {
    assert.equal(run('instruments.create', { name: 'X', supervisorIds: [ids.sam, ids.sam] }).errors[0].code, 'duplicate');
  });

  test('ruling G9: a namesake asks first; confirmed, the second instrument is added', () => {
    const res = run('instruments.create', { name: ' scope a ' });
    assert.equal(res.confirm.code, 'duplicate-name');
    assert.equal(res.confirm.message, 'There is already an instrument named "scope a". Continue anyway?');
    assert.equal(count("instruments WHERE LOWER(name)='scope a'"), 1);
    assert.equal(run('instruments.create', { name: 'scope a' }, { confirmed: ['duplicate-name'] }).ok, true);
    assert.equal(count("instruments WHERE LOWER(name)='scope a'"), 2);
  });

  test('a dry run checks everything and stores nothing', () => {
    const res = run('instruments.create', FULL, { dryRun: true });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(count('instruments'), 2);
    assert.equal(count('instrument_staff'), 0);
  });
});

/* ============================== instruments.update ============================== */

describe('instruments.update', () => {
  test('changes only the fields that were sent', () => {
    DB.run("UPDATE instruments SET kind='SEM', location='Room 1', note='n', min_duration_mins=10, max_duration_mins=60, min_gap_mins=5, min_notice_hours=1.5 WHERE id=?", [ids.scopeA]);
    const before = inst(ids.scopeA);
    const res = run('instruments.update', { id: ids.scopeA, location: 'Room 2' });
    assert.equal(res.message, 'Instrument updated');
    const after = inst(ids.scopeA);
    assert.equal(after.location, 'Room 2');
    for (const col of ['name', 'kind', 'status', 'note', 'cost', 'cost_unit', 'min_duration_mins', 'max_duration_mins', 'min_gap_mins', 'min_notice_hours', 'is_retired']) {
      assert.equal(after[col], before[col], col);
    }
  });

  test('every booking constraint can be changed on its own', () => {
    run('instruments.update', { id: ids.prepB, minDurationMins: 11, maxDurationMins: 22, minGapMins: 33, minNoticeHours: 4.5 });
    const r = inst(ids.prepB);
    assert.deepEqual([r.min_duration_mins, r.max_duration_mins, r.min_gap_mins, r.min_notice_hours], [11, 22, 33, 4.5]);
  });

  test('an unknown id is refused', () => {
    assert.equal(run('instruments.update', { id: 999, location: 'x' }).errors[0].code, 'not-found');
  });

  test('ruling G17: name, location and notes lose line breaks on edit too', () => {
    run('instruments.update', { id: ids.scopeA, name: 'Scope\nA2', location: 'R\r\n1', note: 'x\ny' });
    const r = inst(ids.scopeA);
    assert.deepEqual([r.name, r.location, r.note], ['ScopeA2', 'R1', 'xy']);
  });

  test('an instrument stored with no status can still be edited: it is stored as Available, as the dialog always did', () => {
    DB.run('UPDATE instruments SET status=NULL WHERE id=?', [ids.scopeA]);
    assert.equal(run('instruments.update', { id: ids.scopeA, location: 'Room 3' }).ok, true);
    assert.equal(inst(ids.scopeA).status, 'Available');
    DB.run("UPDATE instruments SET status='' WHERE id=?", [ids.prepB]);
    assert.equal(run('instruments.update', { id: ids.prepB, location: 'Room 3' }).ok, true);
    assert.equal(inst(ids.prepB).status, 'Available');
  });

  test('an instrument stored with a blank or missing cost unit keeps billing by time when another field is edited', () => {
    DB.run('UPDATE instruments SET cost_unit=NULL WHERE id=?', [ids.scopeA]);
    DB.run("UPDATE instruments SET cost_unit='' WHERE id=?", [ids.prepB]);
    run('instruments.update', { id: ids.scopeA, location: 'Room 3' });
    run('instruments.update', { id: ids.prepB, location: 'Room 3' });
    assert.equal(inst(ids.scopeA).cost_unit, 'time');
    assert.equal(inst(ids.prepB).cost_unit, 'time');
  });

  test('a fraction of a minute already stored may be sent back, a new one is refused', () => {
    DB.run('UPDATE instruments SET min_duration_mins=1.5, min_gap_mins=2.5 WHERE id=?', [ids.scopeA]);
    assert.equal(run('instruments.update', { id: ids.scopeA, minDurationMins: 1.5, minGapMins: 2.5, location: 'x' }).ok, true);
    assert.equal(inst(ids.scopeA).min_duration_mins, 1.5);
    assert.equal(run('instruments.update', { id: ids.scopeA, minDurationMins: 1.75 }).errors[0].code, 'not-whole');
    assert.equal(run('instruments.update', { id: ids.prepB, minDurationMins: 1.5 }).errors[0].code, 'not-whole', 'an otherwise identical instrument with no stored fraction');
  });

  test('a maximum below the minimum is refused when either is sent, whichever side is stored', () => {
    DB.run('UPDATE instruments SET min_duration_mins=60, max_duration_mins=120 WHERE id=?', [ids.scopeA]);
    assert.equal(run('instruments.update', { id: ids.scopeA, maxDurationMins: 30 }).errors[0].code, 'max-below-min');
    assert.equal(run('instruments.update', { id: ids.scopeA, minDurationMins: 180 }).errors[0].field, 'maxDurationMins');
    assert.equal(inst(ids.scopeA).max_duration_mins, 120);
    assert.equal(run('instruments.update', { id: ids.scopeA, minDurationMins: 90, maxDurationMins: 90 }).ok, true);
  });

  test('a legacy instrument whose maximum is already below its minimum can still have other fields edited', () => {
    DB.run('UPDATE instruments SET min_duration_mins=60, max_duration_mins=30 WHERE id=?', [ids.scopeA]);
    assert.equal(run('instruments.update', { id: ids.scopeA, location: 'Room 3' }).ok, true);
    assert.equal(run('instruments.update', { id: ids.scopeA, cost: 5 }).ok, true);
    assert.equal(run('instruments.update', { id: ids.scopeA, maxDurationMins: 20 }).errors[0].code, 'max-below-min');
  });

  test('clearing the name is refused', () => {
    assert.equal(run('instruments.update', { id: ids.scopeA, name: ' ' }).errors[0].message, 'Instrument name required');
    assert.equal(inst(ids.scopeA).name, 'Scope A');
  });

  test('a negative number is refused and nothing is written', () => {
    const res = run('instruments.update', { id: ids.scopeA, location: 'Room 9', cost: -5 });
    assert.equal(res.errors[0].message, 'Cost cannot be negative');
    assert.equal(inst(ids.scopeA).location, '');
  });

  test('ruling I1: a legacy status survives an edit of another field instead of being rewritten to Available', () => {
    DB.run("UPDATE instruments SET status='Decommissioned' WHERE id=?", [ids.scopeA]);
    assert.equal(run('instruments.update', { id: ids.scopeA, location: 'Room 3' }).ok, true);
    assert.equal(inst(ids.scopeA).status, 'Decommissioned');
    assert.equal(run('instruments.update', { id: ids.scopeA, status: 'Decommissioned' }).ok, true, 'sending the stored value back is fine');
    assert.equal(run('instruments.update', { id: ids.prepB, status: 'Decommissioned' }).errors[0].code, 'invalid-value', 'but it cannot be newly chosen on another instrument');
  });

  test('ruling I1: a legacy cost unit and a legacy modality survive an edit, but cannot be newly chosen', () => {
    DB.run("UPDATE instruments SET cost_unit='slide', kind='Old Technique' WHERE id=?", [ids.scopeA]);
    assert.equal(run('instruments.update', { id: ids.scopeA, location: 'Room 3' }).ok, true);
    const r = inst(ids.scopeA);
    assert.deepEqual([r.cost_unit, r.kind], ['slide', 'Old Technique']);
    assert.equal(run('instruments.update', { id: ids.prepB, costUnit: 'slide' }).errors[0].field, 'costUnit');
    assert.equal(run('instruments.update', { id: ids.prepB, kind: 'Old Technique' }).errors[0].field, 'kind');
  });

  test('ruling I1: a status outside the list is refused when newly sent; a listed one is accepted', () => {
    assert.equal(run('instruments.update', { id: ids.scopeA, status: 'Exploded' }).errors[0].code, 'invalid-value');
    assert.equal(run('instruments.update', { id: ids.scopeA, status: 'Down' }).ok, true);
    assert.equal(inst(ids.scopeA).status, 'Down');
  });

  test('a blank cost unit becomes time', () => {
    run('instruments.update', { id: ids.prepB, costUnit: '' });
    assert.equal(inst(ids.prepB).cost_unit, 'time');
  });

  test('ruling G9: renaming onto another instrument\'s name asks first; any other edit, or a change of case only, never asks', () => {
    assert.equal(run('instruments.update', { id: ids.scopeA, name: 'PREP b' }).confirm.code, 'duplicate-name');
    assert.equal(inst(ids.scopeA).name, 'Scope A');
    DB.run("INSERT INTO instruments (name) VALUES ('Scope A')"); // a namesake of Scope A already exists
    assert.equal(run('instruments.update', { id: ids.scopeA, location: 'x' }).ok, true);
    assert.equal(run('instruments.update', { id: ids.scopeA, name: ' scope a ' }).ok, true);
    assert.equal(run('instruments.update', { id: ids.scopeA, name: 'PREP b' }, { confirmed: ['duplicate-name'] }).ok, true);
  });

  test('a list of supervisors replaces the whole list; an omitted list leaves it alone', () => {
    DB.run('INSERT INTO instrument_staff VALUES (?,?)', [ids.scopeA, ids.sam]);
    run('instruments.update', { id: ids.scopeA, location: 'x' });
    assert.deepEqual(supervisors(ids.scopeA), [ids.sam], 'omitted = unchanged');
    run('instruments.update', { id: ids.scopeA, supervisorIds: [ids.tess] });
    assert.deepEqual(supervisors(ids.scopeA), [ids.tess], 'sam was left out, so sam is removed');
    run('instruments.update', { id: ids.scopeA, supervisorIds: [] });
    assert.deepEqual(supervisors(ids.scopeA), [], 'an empty list removes everyone');
  });

  test('ruling I2: an already-assigned retired supervisor may stay; a new retired one is refused (an otherwise identical active one is not)', () => {
    DB.run('INSERT INTO instrument_staff VALUES (?,?)', [ids.scopeA, ids.rita]);
    assert.equal(run('instruments.update', { id: ids.scopeA, supervisorIds: [ids.rita, ids.tess] }).ok, true);
    assert.deepEqual(supervisors(ids.scopeA), [ids.tess, ids.rita].sort((a, b) => a - b));
    const refused = run('instruments.update', { id: ids.prepB, supervisorIds: [ids.rita] });
    assert.equal(refused.errors[0].code, 'retired');
    assert.deepEqual(supervisors(ids.prepB), []);
  });

  test('ruling I2: someone who is no longer staff may stay on an instrument they already supervise, but cannot be newly added to another', () => {
    DB.run('INSERT INTO instrument_staff VALUES (?,?)', [ids.scopeA, ids.nate]);
    assert.equal(run('instruments.update', { id: ids.scopeA, supervisorIds: [ids.nate] }).ok, true);
    assert.equal(run('instruments.update', { id: ids.prepB, supervisorIds: [ids.nate] }).errors[0].code, 'not-staff');
  });

  test('a refused supervisor list leaves the instrument\'s other fields unchanged too (one all-or-nothing save)', () => {
    const res = run('instruments.update', { id: ids.scopeA, location: 'Room 9', supervisorIds: [ids.nate] });
    assert.equal(res.ok, false);
    assert.equal(inst(ids.scopeA).location, '');
  });

  test('editing a retired instrument is allowed and does not un-retire it', () => {
    DB.setRetired('instruments', ids.scopeA, true);
    assert.equal(run('instruments.update', { id: ids.scopeA, location: 'Storage' }).ok, true);
    assert.equal(inst(ids.scopeA).is_retired, 1);
  });

  test('a dry run stores nothing', () => {
    const res = run('instruments.update', { id: ids.scopeA, location: 'Room 9', supervisorIds: [ids.tess] }, { dryRun: true });
    assert.equal(res.dryRun, true);
    assert.equal(inst(ids.scopeA).location, '');
    assert.deepEqual(supervisors(ids.scopeA), []);
  });
});

describe('instruments.update: per-tier rate overrides', () => {
  beforeEach(() => {
    DB.run('INSERT INTO instrument_tier_rates VALUES (?,?,?)', [ids.scopeA, ids.academic, 50]);
    DB.run('INSERT INTO instrument_tier_rates VALUES (?,?,?)', [ids.scopeA, ids.industry, 70]);
  });

  test('ruling I3: setting a rate needs Admin Mode, and without it nothing at all is written', () => {
    const res = run('instruments.update', { id: ids.scopeA, location: 'Room 9', tierRates: [{ tierId: ids.academic, rate: 10 }] });
    assert.equal(res.errors[0].code, 'admin-required');
    assert.deepEqual(tierRates(ids.scopeA), [{ tier_id: 1, cost: 50 }, { tier_id: 2, cost: 70 }]);
    assert.equal(inst(ids.scopeA).location, '');
  });

  test('ruling I3: with Admin Mode a rate is stored (an upsert)', () => {
    assert.equal(run('instruments.update', { id: ids.scopeA, tierRates: [{ tierId: ids.academic, rate: 10.5 }] }, ADMIN).ok, true);
    assert.deepEqual(tierRates(ids.scopeA), [{ tier_id: 1, cost: 10.5 }, { tier_id: 2, cost: 70 }]);
  });

  test('ruling I3: only the tiers that are sent change', () => {
    run('instruments.update', { id: ids.scopeA, tierRates: [{ tierId: ids.industry, rate: 71 }] }, ADMIN);
    assert.deepEqual(tierRates(ids.scopeA), [{ tier_id: 1, cost: 50 }, { tier_id: 2, cost: 71 }]);
  });

  test('ruling I3: a rate of null removes that tier\'s override and leaves the others', () => {
    run('instruments.update', { id: ids.scopeA, tierRates: [{ tierId: ids.academic, rate: null }] }, ADMIN);
    assert.deepEqual(tierRates(ids.scopeA), [{ tier_id: 2, cost: 70 }]);
  });

  test('ruling I3: 0 is a real override (free), not a removal', () => {
    run('instruments.update', { id: ids.scopeA, tierRates: [{ tierId: ids.academic, rate: 0 }] }, ADMIN);
    assert.deepEqual(tierRates(ids.scopeA)[0], { tier_id: 1, cost: 0 });
  });

  test('ruling I3: removing an override (rate null) needs Admin Mode too', () => {
    const res = run('instruments.update', { id: ids.scopeA, tierRates: [{ tierId: ids.academic, rate: null }] });
    assert.equal(res.errors[0].code, 'admin-required');
    assert.deepEqual(tierRates(ids.scopeA), [{ tier_id: 1, cost: 50 }, { tier_id: 2, cost: 70 }]);
  });

  test('ruling I3: the tier must exist', () => {
    const res = run('instruments.update', { id: ids.scopeA, tierRates: [{ tierId: 77, rate: 5 }] }, ADMIN);
    assert.deepEqual(res.errors, [{ code: 'not-found', message: 'Pricing tier 77 was not found', field: 'tierRates[0].tierId' }]);
    assert.equal(count('instrument_tier_rates WHERE tier_id=77'), 0);
  });

  test('ruling I3: a negative rate is refused with the dialog\'s wording, and nothing is written', () => {
    const res = run('instruments.update', { id: ids.scopeA, location: 'Room 9', tierRates: [{ tierId: ids.industry, rate: 3 }, { tierId: ids.academic, rate: -1 }] }, ADMIN);
    assert.deepEqual(res.errors, [{ code: 'negative', message: 'Tier Rate cannot be negative', field: 'tierRates[1].rate' }]);
    assert.deepEqual(tierRates(ids.scopeA), [{ tier_id: 1, cost: 50 }, { tier_id: 2, cost: 70 }]);
    assert.equal(inst(ids.scopeA).location, '');
  });

  test('a retired tier\'s existing override can be removed with null', () => {
    assert.equal(run('instruments.update', { id: ids.scopeA, tierRates: [{ tierId: ids.industry, rate: null }] }, ADMIN).ok, true);
    assert.deepEqual(tierRates(ids.scopeA), [{ tier_id: 1, cost: 50 }]);
  });

  test('removing an override a retired tier never had is a harmless no-op, not a refusal', () => {
    assert.equal(run('instruments.update', { id: ids.prepB, tierRates: [{ tierId: ids.industry, rate: null }] }, ADMIN).ok, true);
    assert.deepEqual(tierRates(ids.prepB), []);
  });

  test('a retired tier can keep, change or lose an override it already has, but cannot be given a new one', () => {
    assert.equal(run('instruments.update', { id: ids.scopeA, tierRates: [{ tierId: ids.industry, rate: 75 }] }, ADMIN).ok, true);
    assert.equal(tierRates(ids.scopeA)[1].cost, 75);
    const refused = run('instruments.update', { id: ids.prepB, tierRates: [{ tierId: ids.industry, rate: 75 }] }, ADMIN);
    assert.equal(refused.errors[0].code, 'retired');
    assert.equal(run('instruments.update', { id: ids.prepB, tierRates: [{ tierId: ids.academic, rate: 75 }] }, ADMIN).ok, true, 'the active tier is fine');
  });

  test('the same tier twice in one request is refused', () => {
    const res = run('instruments.update', { id: ids.scopeA, tierRates: [{ tierId: ids.academic, rate: 1 }, { tierId: ids.academic, rate: 2 }] }, ADMIN);
    assert.equal(res.errors[0].code, 'duplicate');
  });

  test('an empty tierRates list changes nothing and needs no Admin Mode', () => {
    assert.equal(run('instruments.update', { id: ids.scopeA, location: 'x', tierRates: [] }).ok, true);
    assert.equal(tierRates(ids.scopeA).length, 2);
  });

  test('a request without tierRates leaves every override untouched', () => {
    run('instruments.update', { id: ids.scopeA, cost: 300 }, ADMIN);
    assert.equal(tierRates(ids.scopeA).length, 2);
  });
});

/* ============================== instruments.retire / restore ============================== */

describe('instruments.retire: an instrument with history is retired, never deleted', () => {
  test('it first asks, saying where the instrument appears (the dialog\'s own text)', () => {
    const res = run('instruments.retire', { id: ids.scopeA });
    assert.equal(res.confirm.code, 'retire');
    assert.equal(res.confirm.title, 'Retire Instrument');
    assert.equal(res.confirm.confirmText, 'Retire');
    assert.equal(res.confirm.danger, undefined);
    assert.equal(res.confirm.message,
      '"Scope A" is assigned to 2 projects. Those records are history and are kept exactly as they are, billing line items included — retiring only labels it "(Retired)" and stops it being offered for new bookings. Nothing is deleted, and you can restore it at any time.');
    assert.equal(inst(ids.scopeA).is_retired, 0);
  });

  describe('one reference of any kind is enough to retire instead of delete', () => {
    const makers = {
      'a project link': (db, i) => db.run('INSERT INTO project_instruments (project_id, instrument_id) VALUES (1, ?)', [i]),
      'a milestone': (db, i) => { db.run("INSERT INTO milestones (project_id, name) VALUES (1, 'ms')"); db.run('INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (1, ?)', [i]); },
      'a booking': (db, i) => { db.run("INSERT INTO meetings (title, date) VALUES ('M', '2026-03-05')"); db.run('INSERT INTO meeting_instruments (meeting_id, instrument_id) VALUES (1, ?)', [i]); },
      'a service entry': (db, i) => db.run("INSERT INTO service_entries (description, instrument_id) VALUES ('s', ?)", [i]),
      'a training record': (db, i) => db.run('INSERT INTO person_instrument_training (person_id, instrument_id) VALUES (?, ?)', [ids.alice, i])
    };
    for (const [label, make] of Object.entries(makers)) {
      test(`${label} alone`, () => {
        DB.run("INSERT INTO instruments (name) VALUES ('Lone')");
        const lone = DB.row('SELECT last_insert_rowid() AS id').id;
        const bare = run('instruments.retire', { id: lone });
        assert.equal(bare.confirm.code, 'delete', 'with nothing referring to it, the same instrument would be deleted');
        make(DB, lone);
        const res = run('instruments.retire', { id: lone }, { confirmed: ['delete'] });
        assert.equal(res.confirm.code, 'retire', 'a delete confirmation does not delete it');
        assert.ok(inst(lone));
        assert.equal(run('instruments.retire', { id: lone }, { confirmed: ['retire'] }).data.outcome, 'retired');
        assert.equal(inst(lone).is_retired, 1);
      });
    }
  });

  test('the message lists every kind of use, singular and plural', () => {
    DB.run("INSERT INTO meetings (title, date) VALUES ('M', '2026-03-05')");
    DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id) VALUES (1, ?)', [ids.prepB]);
    DB.run("INSERT INTO service_entries (description, instrument_id) VALUES ('s', ?)", [ids.prepB]);
    DB.run("INSERT INTO service_entries (description, instrument_id) VALUES ('t', ?)", [ids.prepB]);
    DB.run("INSERT INTO person_instrument_training (person_id, instrument_id) VALUES (?,?)", [ids.alice, ids.prepB]);
    DB.run("INSERT INTO milestones (project_id, name) VALUES (1, 'ms')");
    DB.run('INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (1, ?)', [ids.prepB]);
    const res = run('instruments.retire', { id: ids.prepB });
    assert.match(res.confirm.message, /^"Prep B" is used by 1 milestone, booked on 1 booking, attributed on 2 service entries, on 1 training record\. /);
  });

  test('confirmed, it sets the flag and touches no link', () => {
    DB.run('INSERT INTO instrument_staff VALUES (?,?)', [ids.scopeA, ids.sam]);
    DB.run('INSERT INTO instrument_tier_rates VALUES (?,?,?)', [ids.scopeA, ids.academic, 5]);
    const res = run('instruments.retire', { id: ids.scopeA }, { confirmed: ['retire'] });
    assert.equal(res.message, 'Scope A retired');
    assert.equal(res.data.outcome, 'retired');
    const r = inst(ids.scopeA);
    assert.equal(r.is_retired, 1);
    assert.notEqual(r.retired_at, '');
    assert.equal(count('project_instruments WHERE instrument_id=?', [ids.scopeA]), 2);
    assert.deepEqual(supervisors(ids.scopeA), [ids.sam]);
    assert.equal(tierRates(ids.scopeA).length, 1);
  });

  test('a "delete" confirmation cannot be used to delete an instrument that has history', () => {
    const res = run('instruments.retire', { id: ids.scopeA }, { confirmed: ['delete'] });
    assert.equal(res.confirm.code, 'retire');
    assert.ok(inst(ids.scopeA), 'Scope A must still exist');
  });

  test('ruling G6: retiring a retired instrument is refused rather than re-stamped', () => {
    run('instruments.retire', { id: ids.scopeA }, { confirmed: ['retire'] });
    const stamp = inst(ids.scopeA).retired_at;
    const res = run('instruments.retire', { id: ids.scopeA }, { confirmed: ['retire', 'delete'] });
    assert.equal(res.errors[0].code, 'already-retired');
    assert.equal(inst(ids.scopeA).retired_at, stamp);
  });

  test('an unknown id is refused', () => {
    assert.equal(run('instruments.retire', { id: 999 }).errors[0].code, 'not-found');
  });
});

describe('instruments.retire: an instrument nothing refers to is deleted', () => {
  let lone;
  beforeEach(() => {
    DB.run("INSERT INTO instruments (name) VALUES ('Lone')");
    lone = DB.row('SELECT last_insert_rowid() AS id').id;
    DB.run('INSERT INTO instrument_staff VALUES (?,?)', [lone, ids.sam]);
    DB.run('INSERT INTO instrument_tier_rates VALUES (?,?,?)', [lone, ids.academic, 9]);
  });

  test('it first asks, as a danger confirmation, with the dialog\'s own text', () => {
    const res = run('instruments.retire', { id: lone });
    assert.deepEqual([res.confirm.code, res.confirm.title, res.confirm.confirmText, res.confirm.danger], ['delete', 'Delete Instrument', 'Delete', true]);
    assert.equal(res.confirm.message, '"Lone" isn\'t assigned to any project, milestone, booking or training record, so there\'s no history to keep. Delete permanently?');
    assert.ok(inst(lone));
  });

  test('a "retire" confirmation does not authorise the delete', () => {
    assert.equal(run('instruments.retire', { id: lone }, { confirmed: ['retire'] }).confirm.code, 'delete');
    assert.ok(inst(lone));
  });

  test('confirmed, it removes the instrument, its supervisors and its tier rates', () => {
    const res = run('instruments.retire', { id: lone }, { confirmed: ['delete'] });
    assert.equal(res.message, 'Instrument deleted');
    assert.equal(res.data.outcome, 'deleted');
    assert.equal(inst(lone), null);
    assert.equal(count('instrument_staff WHERE instrument_id=?', [lone]), 0);
    assert.equal(count('instrument_tier_rates WHERE instrument_id=?', [lone]), 0);
  });

  test('the delete cleans up explicitly — it does not depend on the database cascading', () => {
    DB.run('PRAGMA foreign_keys = OFF');
    run('instruments.retire', { id: lone }, { confirmed: ['delete'] });
    const orphans = count('instrument_staff WHERE instrument_id=?', [lone]) + count('instrument_tier_rates WHERE instrument_id=?', [lone]);
    DB.run('PRAGMA foreign_keys = ON');
    assert.equal(orphans, 0);
  });

  test('a dry run of the confirmed delete removes nothing', () => {
    const res = run('instruments.retire', { id: lone }, { confirmed: ['delete'], dryRun: true });
    assert.equal(res.dryRun, true);
    assert.equal(res.data.outcome, 'deleted');
    assert.ok(inst(lone));
    assert.equal(count('instrument_staff WHERE instrument_id=?', [lone]), 1);
  });
});

describe('instruments.restore', () => {
  test('clears the flag and the timestamp', () => {
    run('instruments.retire', { id: ids.scopeA }, { confirmed: ['retire'] });
    const res = run('instruments.restore', { id: ids.scopeA });
    assert.equal(res.message, 'Scope A restored');
    assert.deepEqual([inst(ids.scopeA).is_retired, inst(ids.scopeA).retired_at], [0, '']);
  });

  test('ruling G6: an instrument that is not retired is refused', () => {
    assert.equal(run('instruments.restore', { id: ids.scopeA }).errors[0].code, 'not-retired');
  });

  test('an unknown id is refused', () => {
    assert.equal(run('instruments.restore', { id: 999 }).errors[0].code, 'not-found');
  });
});

/* ============================== training ============================== */

describe('training.create', () => {
  const FULL = { personId: 1, instrumentId: 1, level: 'Super User', trainedOn: '2026-03-01', trainerId: 2, expiresOn: '2027-03-01', note: ' signed off ' };

  test('stores every column and returns the new id', () => {
    const res = run('training.create', FULL);
    assert.equal(res.ok, true);
    assert.equal(res.message, 'Training record saved');
    const t = trainingRow(res.id);
    assert.deepEqual(
      [t.person_id, t.instrument_id, t.level, t.trained_on, t.trainer_id, t.expires_on, t.note],
      [1, 1, 'Super User', '2026-03-01', 2, '2027-03-01', 'signed off']
    );
  });

  test('a person and an instrument are enough: Regular, trained today, no trainer, no expiry', () => {
    const res = run('training.create', { personId: ids.alice, instrumentId: ids.scopeA }, { now: new Date(2026, 5, 15, 12, 0) });
    const t = trainingRow(res.id);
    assert.deepEqual([t.level, t.trained_on, t.trainer_id, t.expires_on, t.note], ['Regular', '2026-06-15', null, '', '']);
  });

  test('a null trainer and a null expiry mean none', () => {
    const t = trainingRow(run('training.create', { personId: 1, instrumentId: 1, trainerId: null, expiresOn: null }).id);
    assert.deepEqual([t.trainer_id, t.expires_on], [null, '']);
  });

  test('the default training day is the LOCAL calendar day, not the UTC one', () => {
    // 00:30 local on 15 March is still 14 March in UTC at any UTC+ offset.
    const res = run('training.create', { personId: ids.alice, instrumentId: ids.scopeA }, { now: new Date(2026, 2, 15, 0, 30) });
    assert.equal(trainingRow(res.id).trained_on, '2026-03-15');
  });

  test('ruling G17: the training note is a one-line box — line breaks are removed', () => {
    assert.equal(trainingRow(run('training.create', { personId: 1, instrumentId: 1, note: ' a\nb\r\n ' }).id).note, 'ab');
  });

  test('no instrument is refused with the dialog\'s wording', () => {
    assert.deepEqual(run('training.create', { personId: 1 }).errors, [{ code: 'required', message: 'Choose an instrument', field: 'instrumentId' }]);
    assert.equal(run('training.create', { personId: 1, instrumentId: 0 }).errors[0].message, 'Choose an instrument');
  });

  test('a blank training date is refused with the dialog\'s wording', () => {
    assert.deepEqual(run('training.create', { personId: 1, instrumentId: 1, trainedOn: '' }).errors, [{ code: 'required', message: 'Training date required', field: 'trainedOn' }]);
  });

  test('a date that is not a real calendar day is refused', () => {
    assert.equal(run('training.create', { personId: 1, instrumentId: 1, trainedOn: '2026-02-30' }).errors[0].code, 'invalid-date');
    assert.equal(run('training.create', { personId: 1, instrumentId: 1, trainedOn: '2026-01-01', expiresOn: 'soon' }).errors[0].code, 'invalid-date');
  });

  test('ruling P4: an expiry before the training date is refused, on the same day or later is not', () => {
    const refused = run('training.create', { personId: 1, instrumentId: 1, trainedOn: '2026-03-01', expiresOn: '2026-02-28' });
    assert.deepEqual(refused.errors, [{ code: 'expiry-before-training', message: 'Expiry cannot be before the training date', field: 'expiresOn' }]);
    assert.equal(count('person_instrument_training'), 0);
    assert.equal(run('training.create', { personId: 1, instrumentId: 1, trainedOn: '2026-03-01', expiresOn: '2026-03-01' }).ok, true);
  });

  test('ruling P5: the trainer cannot be the person being trained (the form leaves them out of the list)', () => {
    const refused = run('training.create', { personId: ids.sam, instrumentId: 1, trainerId: ids.sam });
    assert.equal(refused.errors[0].code, 'self-trainer');
    assert.equal(refused.errors[0].field, 'trainerId');
    assert.equal(count('person_instrument_training'), 0);
    assert.equal(run('training.create', { personId: ids.sam, instrumentId: 1, trainerId: ids.tess }).ok, true, 'someone else as trainer is fine');
  });

  test('ruling P5: a retired trainer is refused when new, an otherwise identical active one is not', () => {
    const refused = run('training.create', { personId: 1, instrumentId: 1, trainerId: ids.rita });
    assert.deepEqual(refused.errors, [{ code: 'retired', message: 'Rita is retired and cannot be assigned to new work', field: 'trainerId' }]);
    assert.equal(run('training.create', { personId: 1, instrumentId: 1, trainerId: ids.tess }).ok, true);
  });

  test('ruling P5: a retired instrument is refused, an otherwise identical active one is not', () => {
    DB.setRetired('instruments', ids.prepB, true);
    const refused = run('training.create', { personId: 1, instrumentId: ids.prepB });
    assert.equal(refused.errors[0].code, 'retired');
    assert.equal(refused.errors[0].field, 'instrumentId');
    assert.equal(run('training.create', { personId: 1, instrumentId: ids.scopeA }).ok, true);
  });

  test('ruling P5: a retired person cannot be newly trained, an otherwise identical active one can', () => {
    const refused = run('training.create', { personId: ids.rita, instrumentId: 1 });
    assert.equal(refused.errors[0].code, 'retired');
    assert.equal(refused.errors[0].field, 'personId');
    assert.equal(run('training.create', { personId: ids.tess, instrumentId: 1 }).ok, true);
  });

  test('a person, an instrument or a trainer that does not exist is refused', () => {
    assert.equal(run('training.create', { personId: 999, instrumentId: 1 }).errors[0].code, 'not-found');
    assert.equal(run('training.create', { personId: 1, instrumentId: 999 }).errors[0].code, 'not-found');
    assert.equal(run('training.create', { personId: 1, instrumentId: 1, trainerId: 999 }).errors[0].code, 'not-found');
  });

  test('a level that is not Regular or Super User is refused', () => {
    const res = run('training.create', { personId: 1, instrumentId: 1, level: 'Super Duper' });
    assert.equal(res.errors[0].code, 'invalid-value');
    assert.match(res.errors[0].message, /Regular, Super User/);
    assert.equal(run('training.create', { personId: 1, instrumentId: 1, level: '' }).errors[0].code, 'required');
  });

  test('a second record for the same person and instrument is allowed (retraining, a higher level)', () => {
    run('training.create', { personId: 1, instrumentId: 1 });
    assert.equal(run('training.create', { personId: 1, instrumentId: 1, level: 'Super User' }).ok, true);
    assert.equal(count('person_instrument_training WHERE person_id=1 AND instrument_id=1'), 2);
  });

  test('a dry run stores nothing', () => {
    assert.equal(run('training.create', FULL, { dryRun: true }).dryRun, true);
    assert.equal(count('person_instrument_training'), 0);
  });
});

describe('training.update', () => {
  let tid;
  beforeEach(() => {
    tid = run('training.create', { personId: ids.alice, instrumentId: ids.scopeA, level: 'Regular', trainedOn: '2026-03-01', trainerId: ids.sam, expiresOn: '2027-03-01', note: 'first' }).id;
  });

  test('changes only the fields that were sent, and never the trainee', () => {
    const res = run('training.update', { id: tid, level: 'Super User' });
    assert.equal(res.message, 'Training record saved');
    const t = trainingRow(tid);
    assert.deepEqual(
      [t.person_id, t.instrument_id, t.level, t.trained_on, t.trainer_id, t.expires_on, t.note],
      [ids.alice, ids.scopeA, 'Super User', '2026-03-01', ids.sam, '2027-03-01', 'first']
    );
  });

  test('the trainee cannot be changed through an edit', () => {
    assert.equal(run('training.update', { id: tid, personId: ids.sam }).errors[0].code, 'unknown-field');
  });

  test('null clears the trainer, a blank clears the expiry', () => {
    run('training.update', { id: tid, trainerId: null, expiresOn: '' });
    const t = trainingRow(tid);
    assert.deepEqual([t.trainer_id, t.expires_on], [null, '']);
  });

  test('an unknown id is refused instead of reporting success', () => {
    assert.equal(run('training.update', { id: 999, note: 'x' }).errors[0].code, 'not-found');
  });

  test('ruling P4: moving the training date past the stored expiry is refused (the whole record is checked, not just what was sent)', () => {
    const res = run('training.update', { id: tid, trainedOn: '2027-06-01' });
    assert.equal(res.errors[0].code, 'expiry-before-training');
    assert.equal(trainingRow(tid).trained_on, '2026-03-01');
  });

  test('ruling P4: an expiry before the stored training date is refused, on the expiry field', () => {
    const res = run('training.update', { id: tid, expiresOn: '2026-02-01' });
    assert.equal(res.errors[0].code, 'expiry-before-training');
    assert.equal(res.errors[0].field, 'expiresOn');
  });

  test('ruling P4: when only the training date is sent, the error names the training date', () => {
    assert.equal(run('training.update', { id: tid, trainedOn: '2027-06-01' }).errors[0].field, 'trainedOn');
    assert.equal(run('training.update', { id: tid, trainedOn: '2027-06-01', expiresOn: '2027-01-01' }).errors[0].field, 'expiresOn', 'both sent: the expiry is the one that is wrong');
  });

  test('ruling G17: the training note loses line breaks on edit too', () => {
    run('training.update', { id: tid, note: 'x\ny' });
    assert.equal(trainingRow(tid).note, 'xy');
  });

  test('a legacy record whose trainer is the trainee can still have its note edited, but the trainee cannot be newly chosen', () => {
    DB.run('UPDATE person_instrument_training SET trainer_id=? WHERE id=?', [ids.alice, tid]);
    assert.equal(run('training.update', { id: tid, note: 'edited' }).ok, true);
    assert.equal(trainingRow(tid).trainer_id, ids.alice);
    assert.equal(run('training.update', { id: tid, trainerId: ids.alice, level: 'Super User' }).ok, true, 'the dialog sends the stored trainer back');
    DB.run('UPDATE person_instrument_training SET trainer_id=? WHERE id=?', [ids.sam, tid]);
    assert.equal(run('training.update', { id: tid, trainerId: ids.alice }).errors[0].code, 'self-trainer');
  });

  test('ruling P5: the trainee cannot be made their own trainer', () => {
    assert.equal(run('training.update', { id: tid, trainerId: ids.alice }).errors[0].code, 'self-trainer');
    assert.equal(trainingRow(tid).trainer_id, ids.sam);
  });

  test('a retired trainer already on the record may stay, a new retired one is refused', () => {
    DB.run('UPDATE person_instrument_training SET trainer_id=? WHERE id=?', [ids.rita, tid]);
    assert.equal(run('training.update', { id: tid, note: 'edited' }).ok, true, 'an untouched retired trainer is kept');
    assert.equal(run('training.update', { id: tid, trainerId: ids.rita, level: 'Super User' }).ok, true, 'sending the same retired trainer back is fine');
    assert.equal(trainingRow(tid).trainer_id, ids.rita);
    DB.run('UPDATE person_instrument_training SET trainer_id=? WHERE id=?', [ids.sam, tid]);
    assert.equal(run('training.update', { id: tid, trainerId: ids.rita }).errors[0].code, 'retired');
  });

  test('a retired instrument already on the record may stay, a new retired one is refused', () => {
    DB.setRetired('instruments', ids.scopeA, true);
    DB.setRetired('instruments', ids.prepB, true);
    assert.equal(run('training.update', { id: tid, note: 'edited' }).ok, true);
    assert.equal(run('training.update', { id: tid, instrumentId: ids.scopeA }).ok, true);
    assert.equal(run('training.update', { id: tid, instrumentId: ids.prepB }).errors[0].code, 'retired');
    assert.equal(trainingRow(tid).instrument_id, ids.scopeA);
  });

  test('a retired trainee\'s existing record can still be edited', () => {
    DB.setRetired('people', ids.alice, true);
    assert.equal(run('training.update', { id: tid, note: 'edited' }).ok, true);
  });

  test('a legacy level survives an edit of another field', () => {
    DB.run("UPDATE person_instrument_training SET level='Expert' WHERE id=?", [tid]);
    assert.equal(run('training.update', { id: tid, note: 'x' }).ok, true);
    assert.equal(trainingRow(tid).level, 'Expert');
    assert.equal(run('training.update', { id: tid, level: 'Wizard' }).errors[0].code, 'invalid-value');
  });

  test('a blank instrument id is refused with the dialog\'s wording', () => {
    assert.equal(run('training.update', { id: tid, instrumentId: 0 }).errors[0].message, 'Choose an instrument');
  });

  test('a dry run stores nothing', () => {
    run('training.update', { id: tid, note: 'changed' }, { dryRun: true });
    assert.equal(trainingRow(tid).note, 'first');
  });
});

describe('training.delete', () => {
  let tid;
  beforeEach(() => { tid = run('training.create', { personId: ids.alice, instrumentId: ids.scopeA, level: 'Super User' }).id; });

  test('it first asks, as a danger confirmation, with the dialog\'s own text', () => {
    const res = run('training.delete', { id: tid });
    assert.deepEqual([res.confirm.code, res.confirm.title, res.confirm.confirmText, res.confirm.danger], ['delete', 'Remove Training Record', 'Remove', true]);
    assert.equal(res.confirm.message, 'Remove the Super User training record on "Scope A"? This cannot be undone.');
    assert.ok(trainingRow(tid));
  });

  test('confirmed, it removes just that record', () => {
    const other = run('training.create', { personId: ids.alice, instrumentId: ids.scopeA }).id;
    const res = run('training.delete', { id: tid }, { confirmed: ['delete'] });
    assert.equal(res.message, 'Training record removed');
    assert.equal(trainingRow(tid), null);
    assert.ok(trainingRow(other));
  });

  test('an unknown id is refused instead of reporting success', () => {
    assert.equal(run('training.delete', { id: 999 }, { confirmed: ['delete'] }).errors[0].code, 'not-found');
  });

  test('a dry run of the confirmed delete removes nothing', () => {
    assert.equal(run('training.delete', { id: tid }, { confirmed: ['delete'], dryRun: true }).dryRun, true);
    assert.ok(trainingRow(tid));
  });
});

describe('every instrument and training change is logged; a refusal is not', () => {
  test('one line per change, naming the actor and the command', () => {
    const made = run('instruments.create', { name: 'Logged' }, { actor: 'ai' });
    run('instruments.create', { name: '' }, { actor: 'ai' });
    run('instruments.retire', { id: ids.scopeA });                       // stops at the confirmation
    run('instruments.retire', { id: ids.scopeA }, { confirmed: ['retire'] });
    const t = run('training.create', { personId: ids.alice, instrumentId: ids.prepB });
    assert.deepEqual(
      DB.rows('SELECT actor, command, entity, entity_id, summary FROM change_log ORDER BY id'),
      [
        { actor: 'ai', command: 'instruments.create', entity: 'instruments', entity_id: made.id, summary: 'Instrument added' },
        { actor: 'ui', command: 'instruments.retire', entity: 'instruments', entity_id: ids.scopeA, summary: 'Scope A retired' },
        { actor: 'ui', command: 'training.create', entity: 'person_instrument_training', entity_id: t.id, summary: 'Training record saved' }
      ]
    );
  });
});

/* ============================== parity with the old dialog code ==============================
 *
 * A private loader, same technique as helpers/app-harness.js: read js/app.js as text, add one line
 * exposing the private functions just before the closing `})(window);`, evaluate. Then drive the
 * functions with a hand-built fake dialog. (The helper exposes retireInstrument and removeTraining
 * but not iSave / iEditSave / trainingSave, and may not be edited, so this file does its own.)
 *
 * Each case runs the OLD function on a freshly seeded database and snapshots the four tables these
 * operations touch, then runs the COMMAND on another freshly seeded database and snapshots the
 * same tables. Timestamps (created_at, retired_at) are not compared.
 */

const OLD_NAMES = ['iSave', 'iEditSave', 'retireInstrument', 'restoreInstrument', 'trainingSave', 'removeTraining'];

async function bootOld() {
  const stubs = installDomStubs({ search: '', store: {} });
  const sink = () => ({ innerHTML: '', textContent: '', className: '', style: {}, appendChild() {}, remove() {}, setAttribute() {}, removeAttribute() {}, querySelector: () => sink(), querySelectorAll: () => [] });
  const byId = {};
  stubs.document.getElementById = (id) => (byId[id] = byId[id] || sink());
  globalThis.initSqlJs = require(path.join(REPO, 'libs', 'sql-asm.js'));
  for (const n of ['consts', 'db', 'ui', 'commands', ...commandModules(), 'views', 'reports', 'exports']) {
    new Function(fs.readFileSync(sourcePath(n), 'utf8'))();
  }
  let src = fs.readFileSync(sourcePath('app'), 'utf8');
  const marker = '\n})(window);';
  const idx = src.lastIndexOf(marker);
  assert.ok(idx > -1, 'could not find the closing of app.js\'s IIFE');
  src = src.slice(0, idx) + `\n  global.__B3_OLD__ = { ${OLD_NAMES.map((n) => `${n}: typeof ${n} === 'function' ? ${n} : undefined`).join(', ')} };\n` + src.slice(idx);
  new Function(src)();
  await globalThis.DB.boot();
  const UI = globalThis.UI;
  const log = { toasts: [] };
  UI.toast = (m, kind) => log.toasts.push({ message: m, kind: kind || '' });
  UI.closeDim = () => {};
  UI.confirmModal = () => Promise.resolve(true);   // "the person clicked through"
  const dialog = { current: null };
  UI.topModal = () => dialog.current;
  return { DB: globalThis.DB, old: globalThis.__B3_OLD__, log, dialog, getElementById: stubs.document.getElementById };
}

// A stand-in for an open dialog: only what the old save functions read.
function fakeDialog(fields, { tokens = {}, tierInputs = [] } = {}) {
  const el = (id) => (id in fields ? { value: fields[id], classList: { add() {}, remove() {} } } : null);
  return {
    querySelector(sel) { const m = sel.match(/^#([\w-]+)$/); return m ? el(m[1]) : null; },
    querySelectorAll(sel) {
      if (sel === '.tier-rate-input') return tierInputs.map((t) => ({ value: t.value, dataset: { tierId: String(t.tierId) } }));
      const m = sel.match(/^\.token-picker\[data-kind="([\w-]+)"\] \.token-list \.token$/);
      return m ? (tokens[m[1]] || []).map((id) => ({ dataset: { id: String(id) } })) : [];
    },
    closest() { return {}; }
  };
}

function snapshot(db) {
  const strip = (rows) => rows.map((r) => { const o = Object.assign({}, r); delete o.created_at; delete o.retired_at; return o; });
  const sorted = (rows) => strip(rows).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    instruments: sorted(db.rows('SELECT * FROM instruments')),
    instrument_staff: sorted(db.rows('SELECT * FROM instrument_staff')),
    instrument_tier_rates: sorted(db.rows('SELECT * FROM instrument_tier_rates')),
    person_instrument_training: sorted(db.rows('SELECT * FROM person_instrument_training'))
  };
}

// Run `oldFn(oldApp)` on one database and `newFn()` on another; both start from `prepare(db)`.
// Returns both snapshots, the old toasts, and the command's result.
let oldApp; let newApp; let parityBoot;
// The old dialog code and the commands each get their own database, booted one after another
// (never concurrently — each boot rewrites the globals), and only when a parity group actually
// runs: a file whose old save logic is gone must not boot — or fail — anything.
function bootParity() {
  parityBoot = parityBoot || (async () => {
    oldApp = await bootOld();
    newApp = await freshCommands();
    globalThis.document.getElementById = oldApp.getElementById; // refresh() in the old code needs somewhere to write
  })();
  return parityBoot;
}

/* Ruling G18: these groups compare a command with the OLD save logic still in js/app.js. Once a
   dialog has been rewired to call the command, that logic is gone and the comparison would be a
   command with itself, so the group skips itself, saying why. */
const APP_SRC = fs.readFileSync(sourcePath('app'), 'utf8');
function funcSource(name) {
  const m = new RegExp(`\\n  (?:async )?function ${name}\\(`).exec(APP_SRC);
  if (!m) return null;
  const rest = APP_SRC.slice(m.index + 1);
  const next = rest.slice(10).search(/\n  (?:async )?function /);
  return next < 0 ? rest : rest.slice(0, next + 10);
}
// `checks` is [[functionName, text only the old write logic contains], ...]. false = run the group.
function skipWhenRewired(checks) {
  for (const [fn, needle] of checks) {
    const src = funcSource(fn);
    if (!src || !src.includes(needle)) {
      return `parity skipped: js/app.js no longer carries the old ${fn} save logic (the dialog now calls the command), so there is nothing left to compare the command with`;
    }
  }
  return false;
}

async function bothWays(prepare, oldFn, newFn) {
  const o = oldApp;
  resetDb(o.DB);
  const oldIds = seed(o.DB);
  if (prepare) prepare(o.DB, oldIds);
  const seeded = snapshot(o.DB);
  o.log.toasts.length = 0;
  await oldFn(o, oldIds);
  const oldSnap = snapshot(o.DB);
  const oldToasts = o.log.toasts.slice();

  Object.assign(globalThis, { DB: newApp.DB, UI: newApp.UI, Commands: newApp.Commands });
  Commands = newApp.Commands; DB = newApp.DB;
  resetDb(DB);
  const newIds = seed(DB);
  if (prepare) prepare(DB, newIds);
  const res = newFn(newIds);
  return { seeded, oldSnap, oldToasts, newSnap: snapshot(DB), res };
}

function assertSame(r, label) {
  for (const table of Object.keys(r.oldSnap)) {
    assert.deepEqual(r.newSnap[table], r.oldSnap[table], `${label}: ${table} differs between the old dialog code and the command`);
  }
}
function assertAccepted(r, toast) {
  assert.equal(r.res.ok, true, JSON.stringify(r.res));
  assert.equal(r.oldToasts.length, 1);
  assert.deepEqual(r.oldToasts[0], { message: toast, kind: '' });
  assert.equal(r.res.message, toast, 'the toast the dialog showed is the message the command returns');
}
function assertRefused(r) {
  assert.equal(r.res.ok, false);
  assert.deepEqual(r.oldSnap, r.seeded, 'the old code wrote nothing');
  assert.deepEqual(r.newSnap, r.seeded, 'the command wrote nothing');
  assert.equal(r.oldToasts.length, 1);
  assert.equal(r.oldToasts[0].kind, 'error');
  assert.equal(r.res.errors[0].message, r.oldToasts[0].message, 'same refusal wording');
}

const addFields = (o) => Object.assign({
  'i-name': 'New Scope', 'i-kind': '', 'i-status': 'Available', 'i-location': '', 'i-note': '', 'i-cost': '', 'i-cost-unit': 'time',
  'i-min-duration': '', 'i-max-duration': '', 'i-min-gap': '', 'i-min-notice': ''
}, o);
const editFields = (o) => Object.assign({
  'ie-name': 'Scope A', 'ie-kind': '', 'ie-status': 'Available', 'ie-location': '', 'ie-note': '', 'ie-cost': '200', 'ie-cost-unit': 'time',
  'ie-min-duration': '0', 'ie-max-duration': '0', 'ie-min-gap': '0', 'ie-min-notice': '0'
}, o);

describe('parity: instruments.create does what iSave did', { skip: skipWhenRewired([['iSave', 'INSERT INTO instruments']]) }, () => {
  before(bootParity);
  const cases = [
    ['every field, two supervisors',
      { 'i-name': ' Zeiss LSM 980 ', 'i-kind': 'Confocal', 'i-status': 'Maintenance', 'i-location': ' Room 204 ', 'i-note': ' 405/488 ', 'i-cost': '120.5', 'i-cost-unit': 'unit', 'i-min-duration': '30', 'i-max-duration': '240', 'i-min-gap': '15', 'i-min-notice': '2.5' }, [2, 3],
      { name: ' Zeiss LSM 980 ', kind: 'Confocal', status: 'Maintenance', location: ' Room 204 ', note: ' 405/488 ', cost: 120.5, costUnit: 'unit', minDurationMins: 30, maxDurationMins: 240, minGapMins: 15, minNoticeHours: 2.5, supervisorIds: [2, 3] }],
    ['a name alone (blank numbers, blank unit)', { 'i-name': 'Plain', 'i-cost-unit': '' }, [], { name: 'Plain', costUnit: '' }],
    ['zero cost and zero constraints', { 'i-name': 'Zeros', 'i-cost': '0', 'i-min-duration': '0' }, [], { name: 'Zeros', cost: 0, minDurationMins: 0 }],
    ['per-weight billing', { 'i-name': 'Balance', 'i-cost': '3', 'i-cost-unit': 'weight', 'i-status': 'Down' }, [ids_sam()], { name: 'Balance', cost: 3, costUnit: 'weight', status: 'Down', supervisorIds: [2] }]
  ];
  for (const [label, dialog, tokens, input] of cases) {
    test(label, async () => {
      const r = await bothWays(null,
        async (o) => { o.dialog.current = fakeDialog(addFields(dialog), { tokens: { supervisor: tokens } }); o.old.iSave(); },
        () => run('instruments.create', input));
      assertAccepted(r, 'Instrument added');
      assert.equal(r.newSnap.instruments.length, r.seeded.instruments.length + 1);
      assertSame(r, label);
    });
  }

  for (const [label, dialog, input] of [
    ['a blank name', { 'i-name': '  ' }, { name: '  ' }],
    ['a negative cost', { 'i-cost': '-5' }, { name: 'New Scope', cost: -5 }],
    ['a negative min duration', { 'i-min-duration': '-1' }, { name: 'New Scope', minDurationMins: -1 }],
    ['a negative max duration', { 'i-max-duration': '-1' }, { name: 'New Scope', maxDurationMins: -1 }],
    ['a negative min gap', { 'i-min-gap': '-1' }, { name: 'New Scope', minGapMins: -1 }],
    ['a negative min notice', { 'i-min-notice': '-1' }, { name: 'New Scope', minNoticeHours: -1 }]
  ]) {
    test(`both refuse ${label}, with the same words`, async () => {
      const r = await bothWays(null,
        async (o) => { o.dialog.current = fakeDialog(addFields(dialog)); o.old.iSave(); },
        () => run('instruments.create', input));
      assertRefused(r);
    });
  }
});

function ids_sam() { return 2; }

describe('parity: instruments.update does what iEditSave did', { skip: skipWhenRewired([['iEditSave', 'UPDATE instruments SET']]) }, () => {
  before(bootParity);
  // Scope A starts with supervisors sam (2) and RETIRED rita (4), a tier override on each tier.
  const prepare = (db) => {
    db.run('INSERT INTO instrument_staff VALUES (1, 2)');
    db.run('INSERT INTO instrument_staff VALUES (1, 4)');
    db.run('INSERT INTO instrument_tier_rates VALUES (1, 1, 50)');
    db.run('INSERT INTO instrument_tier_rates VALUES (1, 2, 70)');
  };
  const cases = [
    ['every field changed, supervisors replaced',
      { 'ie-name': 'Scope A2', 'ie-kind': 'SEM', 'ie-status': 'In-use', 'ie-location': ' R1 ', 'ie-note': ' n ', 'ie-cost': '99.5', 'ie-cost-unit': 'unit', 'ie-min-duration': '5', 'ie-max-duration': '50', 'ie-min-gap': '10', 'ie-min-notice': '1.5' }, [3], [], null,
      { name: 'Scope A2', kind: 'SEM', status: 'In-use', location: ' R1 ', note: ' n ', cost: 99.5, costUnit: 'unit', minDurationMins: 5, maxDurationMins: 50, minGapMins: 10, minNoticeHours: 1.5, supervisorIds: [3] }],
    ['nothing changed, the retired supervisor kept (the picker re-sends them)', {}, [2, 4], [], null, { supervisorIds: [2, 4] }],
    ['a blank unit becomes time', { 'ie-cost-unit': '' }, [2, 4], [], null, { costUnit: '', supervisorIds: [2, 4] }],
    ['all supervisors removed', {}, [], [], null, { supervisorIds: [] }],
    ['Admin Mode: one tier changed, one removed, supervisors kept', {}, [2, 4], [{ tierId: 1, value: '12.5' }, { tierId: 2, value: '' }], true,
      { supervisorIds: [2, 4], tierRates: [{ tierId: 1, rate: 12.5 }, { tierId: 2, rate: null }] }],
    ['Admin Mode: a 0 rate is a real override', {}, [2, 4], [{ tierId: 1, value: '0' }], true, { supervisorIds: [2, 4], tierRates: [{ tierId: 1, rate: 0 }] }],
    ['not in Admin Mode: no tier inputs in the dialog, overrides untouched', { 'ie-cost': '210' }, [2, 4], [], false, { cost: 210, supervisorIds: [2, 4] }]
  ];
  for (const [label, dialog, tokens, tierInputs, admin, input] of cases) {
    test(label, async () => {
      const r = await bothWays(prepare,
        async (o) => { o.dialog.current = fakeDialog(editFields(dialog), { tokens: { supervisor: tokens }, tierInputs }); o.old.iEditSave(1); },
        () => run('instruments.update', Object.assign({ id: 1 }, input), { admin: !!admin }));
      assertAccepted(r, 'Instrument updated');
      assertSame(r, label);
    });
  }

  for (const [label, dialog, tierInputs, input] of [
    ['a blank name', { 'ie-name': '' }, [], { name: '' }],
    ['a negative cost', { 'ie-cost': '-1' }, [], { cost: -1 }],
    ['a negative min notice', { 'ie-min-notice': '-2' }, [], { minNoticeHours: -2 }]
  ]) {
    test(`both refuse ${label}, with the same words`, async () => {
      const r = await bothWays(prepare,
        async (o) => { o.dialog.current = fakeDialog(editFields(dialog), { tokens: { supervisor: [2, 4] }, tierInputs }); o.old.iEditSave(1); },
        () => run('instruments.update', Object.assign({ id: 1 }, input)));
      assertRefused(r);
    });
  }

  test('both refuse a negative tier rate with the same words and write nothing', async () => {
    const r = await bothWays(prepare,
      async (o) => { o.dialog.current = fakeDialog(editFields({ 'ie-location': 'changed' }), { tokens: { supervisor: [2, 4] }, tierInputs: [{ tierId: 1, value: '-3' }] }); o.old.iEditSave(1); },
      () => run('instruments.update', { id: 1, location: 'changed', tierRates: [{ tierId: 1, rate: -3 }] }, ADMIN));
    assertRefused(r);
  });
});

describe('parity: instruments.retire and restore do what retireInstrument and restoreInstrument did', { skip: skipWhenRewired([['retireInstrument', 'DELETE FROM instruments'], ['restoreInstrument', "setRetired('instruments'"]]) }, () => {
  before(bootParity);
  test('an instrument with history is retired', async () => {
    const r = await bothWays(null,
      async (o) => { await o.old.retireInstrument(1); },
      () => run('instruments.retire', { id: 1 }, { confirmed: ['retire'] }));
    assert.equal(r.res.message, 'Scope A retired');
    assert.equal(r.oldToasts[0].message, 'Scope A retired');
    assert.equal(r.newSnap.instruments[0].is_retired, 1);
    assertSame(r, 'retire');
  });

  test('an unreferenced instrument is deleted with its supervisors and tier rates', async () => {
    const prepare = (db) => {
      db.run("INSERT INTO instruments (name) VALUES ('Lone')");
      db.run('INSERT INTO instrument_staff VALUES (3, 2)');
      db.run('INSERT INTO instrument_tier_rates VALUES (3, 1, 9)');
    };
    const r = await bothWays(prepare,
      async (o) => { await o.old.retireInstrument(3); },
      () => run('instruments.retire', { id: 3 }, { confirmed: ['delete'] }));
    assert.equal(r.oldToasts[0].message, 'Instrument deleted');
    assert.equal(r.res.message, 'Instrument deleted');
    assert.equal(r.newSnap.instruments.length, 2);
    assertSame(r, 'delete');
  });

  test('restore', async () => {
    const prepare = (db) => db.run('UPDATE instruments SET is_retired=1 WHERE id=1');
    const r = await bothWays(prepare,
      async (o) => { o.old.restoreInstrument(1); },
      () => run('instruments.restore', { id: 1 }));
    assert.equal(r.oldToasts[0].message, 'Scope A restored');
    assert.equal(r.res.message, 'Scope A restored');
    assertSame(r, 'restore');
  });
});

describe('parity: training.create and training.update do what trainingSave did', { skip: skipWhenRewired([['trainingSave', 'INSERT INTO person_instrument_training']]) }, () => {
  before(bootParity);
  const trFields = (o) => Object.assign({ 'tr-instrument': '1', 'tr-level': 'Regular', 'tr-trained-on': '2026-03-01', 'tr-expires-on': '', 'tr-trainer': '', 'tr-note': '' }, o);
  const prepare = (db) => db.run("INSERT INTO person_instrument_training (person_id, instrument_id, level, trained_on, trainer_id, expires_on, note) VALUES (1, 1, 'Regular', '2026-01-01', 2, '2027-01-01', 'first')");

  for (const [label, dialog, input] of [
    ['every field', { 'tr-instrument': '2', 'tr-level': 'Super User', 'tr-trained-on': '2026-03-01', 'tr-expires-on': '2027-03-01', 'tr-trainer': '2', 'tr-note': ' ok ' },
      { personId: 1, instrumentId: 2, level: 'Super User', trainedOn: '2026-03-01', expiresOn: '2027-03-01', trainerId: 2, note: ' ok ' }],
    ['instrument and date only', {}, { personId: 1, instrumentId: 1, trainedOn: '2026-03-01' }],
    ['expiry on the training day itself', { 'tr-expires-on': '2026-03-01' }, { personId: 1, instrumentId: 1, trainedOn: '2026-03-01', expiresOn: '2026-03-01' }]
  ]) {
    test(`create: ${label}`, async () => {
      const r = await bothWays(null,
        async (o) => { o.dialog.current = fakeDialog(trFields(dialog)); o.old.trainingSave('', input.personId); },
        () => run('training.create', input));
      assertAccepted(r, 'Training record saved');
      assertSame(r, label);
    });
  }

  for (const [label, dialog, input] of [
    ['no instrument chosen', { 'tr-instrument': '' }, { personId: 1, trainedOn: '2026-03-01' }],
    ['no training date', { 'tr-trained-on': '' }, { personId: 1, instrumentId: 1, trainedOn: '' }],
    ['expiry before the training date', { 'tr-expires-on': '2026-02-01' }, { personId: 1, instrumentId: 1, trainedOn: '2026-03-01', expiresOn: '2026-02-01' }]
  ]) {
    test(`create: both refuse ${label}, with the same words`, async () => {
      const r = await bothWays(null,
        async (o) => { o.dialog.current = fakeDialog(trFields(dialog)); o.old.trainingSave('', 1); },
        () => run('training.create', input));
      assertRefused(r);
    });
  }

  for (const [label, dialog, input] of [
    ['every field changed', { 'tr-instrument': '2', 'tr-level': 'Super User', 'tr-trained-on': '2026-05-01', 'tr-expires-on': '2028-05-01', 'tr-trainer': '3', 'tr-note': 'changed' },
      { instrumentId: 2, level: 'Super User', trainedOn: '2026-05-01', expiresOn: '2028-05-01', trainerId: 3, note: 'changed' }],
    ['trainer and expiry cleared', { 'tr-trained-on': '2026-01-01', 'tr-trainer': '', 'tr-expires-on': '', 'tr-note': 'first' }, { trainerId: null, expiresOn: '' }],
    ['only the note changed', { 'tr-trained-on': '2026-01-01', 'tr-trainer': '2', 'tr-expires-on': '2027-01-01', 'tr-note': 'edited' }, { note: 'edited' }]
  ]) {
    test(`update: ${label}`, async () => {
      const r = await bothWays(prepare,
        async (o) => { o.dialog.current = fakeDialog(trFields(dialog)); o.old.trainingSave(1, 1); },
        () => run('training.update', Object.assign({ id: 1 }, input)));
      assertAccepted(r, 'Training record saved');
      assertSame(r, label);
    });
  }

  test('update: both refuse an expiry before the training date (ruling P4 keeps what the dialog already did)', async () => {
    const r = await bothWays(prepare,
      async (o) => { o.dialog.current = fakeDialog(trFields({ 'tr-trained-on': '2027-06-01', 'tr-expires-on': '2027-01-01', 'tr-trainer': '2' })); o.old.trainingSave(1, 1); },
      () => run('training.update', { id: 1, trainedOn: '2027-06-01' }));
    assertRefused(r);
  });
});

describe('parity: training.delete does what removeTraining did', { skip: skipWhenRewired([['removeTraining', 'DELETE FROM person_instrument_training']]) }, () => {
  before(bootParity);
  test('the record is removed and the message matches', async () => {
    const prepare = (db) => {
      db.run("INSERT INTO person_instrument_training (person_id, instrument_id, level) VALUES (1, 1, 'Super User')");
      db.run("INSERT INTO person_instrument_training (person_id, instrument_id, level) VALUES (1, 2, 'Regular')");
    };
    const r = await bothWays(prepare,
      async (o) => { await o.old.removeTraining(1); },
      () => run('training.delete', { id: 1 }, { confirmed: ['delete'] }));
    assert.equal(r.oldToasts[0].message, 'Training record removed');
    assert.equal(r.res.message, 'Training record removed');
    assert.equal(r.newSnap.person_instrument_training.length, 1);
    assertSame(r, 'delete training');
  });
});
