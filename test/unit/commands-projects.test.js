/* commands-projects.test.js — the Projects and Milestones commands (js/commands-projects.js).
 *
 * Each test states a rule an outside caller must not be able to get around. The dialogs in app.js
 * call these same commands, so a rule proven here holds for a person clicking Save and for an AI
 * sending JSON alike.
 *
 * Tests named "ruling Xn: ..." pin behaviour that deliberately differs from the dialog as it was
 * (docs/plans/1.14.0-command-layer/rulings.md). The last group runs the ORIGINAL app.js save
 * functions beside the commands and compares every row they leave behind.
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
const { installNoteSanitizerStubs, installFileReaderStub } = require('./helpers/app-harness');

let Commands; let DB; let CONST; let ids;
const run = (name, input, ctx) => Commands.run(name, input, ctx);
const count = (sql, params) => DB.row(`SELECT COUNT(*) AS c FROM ${sql}`, params || []).c;
const lastId = () => DB.row('SELECT last_insert_rowid() AS id').id;
const proj = (id) => DB.row('SELECT * FROM projects WHERE id=?', [id]);
const team = (pid) => DB.rows('SELECT person_id, role FROM project_people WHERE project_id=? ORDER BY person_id', [pid]);
const insts = (pid) => DB.rows('SELECT instrument_id FROM project_instruments WHERE project_id=? ORDER BY instrument_id', [pid]).map((r) => r.instrument_id);
const ms = (id) => DB.row('SELECT * FROM milestones WHERE id=?', [id]);
const owners = (mid) => DB.rows('SELECT person_id FROM milestone_owners WHERE milestone_id=? ORDER BY person_id', [mid]).map((r) => r.person_id);
const msInsts = (mid) => DB.rows('SELECT instrument_id FROM milestone_instruments WHERE milestone_id=? ORDER BY instrument_id', [mid]).map((r) => r.instrument_id);
const NOW = new Date(2026, 11, 5, 10, 0, 0); // 5 Dec 2026, local — project codes read the local month

function addPerson(name, o) {
  const x = o || {};
  DB.run('INSERT INTO people (name, type, organization, is_retired) VALUES (?,?,?,?)', [name, x.type || 'PhD', x.org || '', x.retired ? 1 : 0]);
  return lastId();
}
function addInstrument(name, o) {
  DB.run("INSERT INTO instruments (name, status, cost, cost_unit, is_retired) VALUES (?,?,?,?,?)", [name, 'Available', 10, 'time', (o || {}).retired ? 1 : 0]);
  return lastId();
}
function addGrant(name, o) {
  DB.run('INSERT INTO grants (name, is_retired) VALUES (?,?)', [name, (o || {}).retired ? 1 : 0]);
  return lastId();
}
// A project written straight to the tables, with the PI row the app itself would have made.
function addProject(o) {
  const x = Object.assign({ title: 'Proj', code: 'C-' + Math.random().toString(36).slice(2, 8), status: 'Active', archived: false, pi: null, piRole: 'Principal Investigator' }, o);
  DB.run('INSERT INTO projects (title, code, status, priority, is_archived, pi_id, grant_id, start_date, end_date, flags, tags, notes, modality, funding, sample) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [x.title, x.code, x.status, x.priority || 'Medium', x.archived ? 1 : 0, x.pi, x.grant == null ? null : x.grant, x.start || null, x.end || null, x.flags || '', x.tags || '', x.notes || '', x.modality || '', x.funding || '', x.sample || '']);
  const id = lastId();
  if (x.pi && x.piRole) DB.run('INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,?)', [id, x.pi, x.piRole]);
  return id;
}
function addMilestone(pid, name, o) {
  const x = Object.assign({ due: null, status: 'pending', note: '' }, o);
  DB.run('INSERT INTO milestones (project_id, name, due_date, status, note) VALUES (?,?,?,?,?)', [pid, name, x.due, x.status, x.note]);
  return lastId();
}
const retire = (table, id) => DB.setRetired(table, id, true);

// The in-memory database is asm.js and every boot claims a heap that is never handed back, so a
// file of this size cannot boot once per test. Boot once per group and wipe the data between tests
// (every table but the two the boot itself fills), so each test still starts from the same rows.
const boot = () => freshCommands();
function wipe() {
  DB.run('PRAGMA foreign_keys = OFF');
  for (const t of DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")) {
    if (t.name !== 'app_config' && t.name !== 'category_policies') DB.run(`DELETE FROM ${t.name}`);
  }
  DB.run('DELETE FROM sqlite_sequence');
  DB.run('PRAGMA foreign_keys = ON');
}

describe('the commands', () => {
  before(async () => {
    const app = await boot();
    Commands = app.Commands;
    DB = app.DB;
    CONST = app.CONST;
  });
  beforeEach(() => {
    wipe();
    ids = seedFixture(DB); // alice (1, PI), sam (2, staff); scopeA (1), prepB (2); project 1 live, project 2 archived
  });

  /* =========================================================================================== */
  describe('projects.create', () => {
    test('stores every field trimmed, generates the code, adds the PI to the team, and returns the id', () => {
      const grant = addGrant('R01');
      const res = run('projects.create', {
        title: '  Islet Imaging ', status: 'Active', priority: 'High', piId: ids.alice, grantId: grant, modality: 'Confocal', funding: 'NIH',
        sample: 'Tissue', flags: ['Needs-review', 'At-risk'], startDate: '2026-03-01', endDate: '2026-09-30', tags: ' live-cell, aim-1 ', notes: ' scope '
      }, { now: NOW });
      assert.equal(res.ok, true);
      assert.equal(res.message, 'Project created successfully');
      assert.equal(res.data.code, 'PRJ-2612-001');
      const p = proj(res.id);
      assert.deepEqual(
        [p.title, p.code, p.status, p.priority, p.pi_id, p.grant_id, p.modality, p.funding, p.sample, p.flags, p.start_date, p.end_date, p.tags, p.notes, p.is_archived],
        ['Islet Imaging', 'PRJ-2612-001', 'Active', 'High', ids.alice, grant, 'Confocal', 'NIH', 'Tissue', 'At-risk,Needs-review', '2026-03-01', '2026-09-30', 'live-cell, aim-1', 'scope', 0]
      );
      assert.deepEqual(team(res.id), [{ person_id: ids.alice, role: 'Principal Investigator' }]);
    });

    test('a title alone is enough: status Initiated, priority Medium, everything else blank, no PI, no team', () => {
      const res = run('projects.create', { title: 'Solo' }, { now: NOW });
      const p = proj(res.id);
      assert.deepEqual(
        [p.status, p.priority, p.pi_id, p.grant_id, p.modality, p.funding, p.sample, p.flags, p.start_date, p.end_date, p.tags, p.notes],
        ['Initiated', 'Medium', null, null, '', '', '', '', null, null, '', '']
      );
      assert.deepEqual(team(res.id), []);
    });

    test('a blank title is refused with the dialog\'s own wording, and nothing is stored', () => {
      const before = count('projects');
      const res = run('projects.create', { title: '   ' });
      assert.deepEqual(res.errors, [{ code: 'required', message: 'Project title is required', field: 'title' }]);
      assert.equal(count('projects'), before);
    });

    test('the code cannot be chosen: it is not a field of the New Project dialog', () => {
      assert.equal(run('projects.create', { title: 'X', code: 'MINE-1' }).errors[0].code, 'unknown-field');
    });

    test('the generated code is PRJ-YYMM-NNN: next free number of the local month, other months ignored', () => {
      addProject({ code: 'PRJ-2612-007' }); addProject({ code: 'PRJ-2612-099' }); addProject({ code: 'PRJ-2611-500' });
      assert.equal(run('projects.create', { title: 'A' }, { now: NOW }).data.code, 'PRJ-2612-100');
      assert.equal(run('projects.create', { title: 'B' }, { now: NOW }).data.code, 'PRJ-2612-101');
      assert.equal(run('projects.create', { title: 'C' }, { now: new Date(2027, 0, 1, 0, 5) }).data.code, 'PRJ-2701-001', 'local midnight on 1 January is January, whatever UTC says');
    });

    test('a status, priority, modality, funding or sample that is not on its list is refused', () => {
      const bad = (field, value) => run('projects.create', { title: 'X', [field]: value }).errors[0];
      assert.deepEqual([bad('status', 'Nonsense').code, bad('status', 'Nonsense').field], ['invalid-value', 'status']);
      assert.match(bad('status', 'Nonsense').message, /Active/);
      assert.equal(bad('priority', 'Urgent').field, 'priority');
      assert.equal(bad('priority', '').code, 'required', 'the Priority list has no blank choice');
      assert.equal(bad('modality', 'Other').code, 'invalid-value', '"Other" is the add-a-term button, not a value');
      assert.equal(bad('funding', 'Lottery').field, 'funding');
      assert.equal(bad('sample', 'Plasma').field, 'sample');
    });

    test('a term the facility added to its own list is accepted', () => {
      DB.addVocab('MODALITY', 'Expansion');
      assert.equal(run('projects.create', { title: 'X', modality: 'Expansion' }).ok, true);
    });

    test('a flag that is not one of the flag chips is refused; flags are stored in chip order without repeats', () => {
      assert.equal(run('projects.create', { title: 'X', flags: ['Doomed'] }).errors[0].field, 'flags[0]');
      assert.equal(run('projects.create', { title: 'X', flags: ['Blocked', 'Blocked'] }).errors[0].code, 'duplicate');
      assert.equal(proj(run('projects.create', { title: 'X', flags: ['Needs-review', 'Blocked'] }).id).flags, 'Blocked,Needs-review');
    });

    test('a grant must exist and not be retired', () => {
      assert.equal(run('projects.create', { title: 'X', grantId: 888 }).errors[0].code, 'not-found');
      const old = addGrant('Old', { retired: true });
      const res = run('projects.create', { title: 'X', grantId: old });
      assert.deepEqual([res.errors[0].code, res.errors[0].field], ['retired', 'grantId']);
      assert.equal(run('projects.create', { title: 'X', grantId: null }).ok, true);
    });

    test('a date must be a real calendar day', () => {
      assert.equal(run('projects.create', { title: 'X', startDate: '2026-13-45' }).errors[0].code, 'invalid-date');
      assert.equal(run('projects.create', { title: 'X', endDate: '2026-02-30' }).errors[0].code, 'invalid-date');
      const p = proj(run('projects.create', { title: 'X', startDate: '', endDate: null }).id);
      assert.deepEqual([p.start_date, p.end_date], [null, null]);
    });

    test('ruling P4: an end date before the start date is refused; the same day is fine', () => {
      const res = run('projects.create', { title: 'X', startDate: '2026-05-10', endDate: '2026-05-09' });
      assert.deepEqual(res.errors, [{ code: 'end-before-start', message: 'End date cannot be before the start date', field: 'endDate' }]);
      assert.equal(count("projects WHERE title='X'"), 0);
      assert.equal(run('projects.create', { title: 'X', startDate: '2026-05-10', endDate: '2026-05-10' }).ok, true);
      assert.equal(run('projects.create', { title: 'Y', endDate: '2026-01-01' }).ok, true, 'an end date alone has nothing to be before');
    });

    test('the PI must exist and must not be retired', () => {
      assert.deepEqual(run('projects.create', { title: 'X', piId: 999 }).errors, [{ code: 'not-found', message: 'Person 999 was not found', field: 'piId' }]);
      const gone = addPerson('Gone', { retired: true });
      const res = run('projects.create', { title: 'X', piId: gone });
      assert.deepEqual(res.errors, [{ code: 'retired', message: 'Gone is retired and cannot be assigned to new work', field: 'piId' }]);
      assert.equal(count("projects WHERE title='X'"), 0);
    });

    test('newPi registers the person (name, type, lab, email only), makes them PI, and reports their id', () => {
      const res = run('projects.create', { title: 'With New PI', newPi: { firstName: ' Elena ', lastName: 'Rostova', type: 'Postdoc', organization: ' Bio Lab ', email: ' e@x.org ' } }, { now: NOW });
      assert.equal(res.ok, true);
      const person = DB.row('SELECT * FROM people WHERE id=?', [res.data.personId]);
      assert.deepEqual(
        [person.name, person.type, person.organization, person.email, person.department, person.mobile, person.campus, person.note, person.is_staff, person.rate, person.is_retired],
        ['Elena Rostova', 'Postdoc', 'Bio Lab', 'e@x.org', '', '', '', '', 0, 0, 0]
      );
      assert.deepEqual(res.data.person, { id: person.id, name: 'Elena Rostova', type: 'Postdoc' });
      assert.equal(proj(res.id).pi_id, person.id);
      assert.deepEqual(team(res.id), [{ person_id: person.id, role: 'Principal Investigator' }]);
    });

    test('newPi: one name is enough, and the position defaults to PI as it does in the dialog', () => {
      const res = run('projects.create', { title: 'X', newPi: { lastName: 'Cohen' } });
      assert.deepEqual(DB.row('SELECT name, type FROM people WHERE id=?', [res.data.personId]), { name: 'Cohen', type: 'PI' });
    });

    test('newPi: no name at all is refused, a position not on the list is refused', () => {
      assert.deepEqual(run('projects.create', { title: 'X', newPi: { organization: 'Lab' } }).errors, [{ code: 'required', message: 'Name required', field: 'newPi.firstName' }]);
      assert.equal(run('projects.create', { title: 'X', newPi: { firstName: 'A', type: 'Wizard' } }).errors[0].field, 'type');
    assert.equal(count("people WHERE name='A'"), 0);
    });

    test('piId and newPi together are refused: the caller must say which one is the PI', () => {
      const res = run('projects.create', { title: 'X', piId: ids.alice, newPi: { firstName: 'Zed' } });
      assert.equal(res.errors[0].code, 'pi-conflict');
      assert.equal(count("people WHERE name='Zed'"), 0);
    });

    test('a refused create leaves no stray person behind', () => {
      const people = count('people');
      assert.equal(run('projects.create', { title: 'X', grantId: 888, newPi: { firstName: 'Zed' } }).ok, false);
      assert.equal(run('projects.create', { title: 'X', endDate: '2020-01-01', startDate: '2021-01-01', newPi: { firstName: 'Zed' } }).ok, false);
      assert.equal(count('people'), people);
    });

    test('ruling G9: a project with the same title asks first, ignoring case and spaces; confirmed, it is created', () => {
      const res = run('projects.create', { title: '  live ' });
      assert.equal(res.confirm.code, 'duplicate-name');
      assert.equal(res.confirm.message, 'There is already a project named "live". Continue anyway?');
      assert.equal(count("projects WHERE LOWER(title)='live'"), 1);
      assert.equal(run('projects.create', { title: 'live' }, { confirmed: ['duplicate-name'] }).ok, true);
      assert.equal(count("projects WHERE LOWER(title)='live'"), 2);
    });

    test('ruling G9: a new PI who shares a name with someone asks first (the People rule, applied here); confirmed, both are created', () => {
      const res = run('projects.create', { title: 'Fresh', newPi: { firstName: 'alice' } });
      assert.equal(res.confirm.code, 'duplicate-name');
      assert.equal(res.confirm.message, 'There is already a person named "alice". Continue anyway?');
      assert.equal(count("projects WHERE title='Fresh'"), 0);
      assert.equal(count("people WHERE LOWER(name)='alice'"), 1);
      assert.equal(run('projects.create', { title: 'Fresh', newPi: { firstName: 'alice' } }, { confirmed: ['duplicate-name'] }).ok, true);
      assert.equal(count("people WHERE LOWER(name)='alice'"), 2);
    });

    test('a dry run stores nothing — no project, no person, no team row, no log line', () => {
      const before = [count('projects'), count('people'), count('project_people'), count('change_log')];
      const res = run('projects.create', { title: 'Ghost', newPi: { firstName: 'Zed' } }, { dryRun: true });
      assert.equal(res.dryRun, true);
      assert.equal(res.id, undefined, "a dry run withholds the id: nothing holds it");
      assert.deepEqual([count('projects'), count('people'), count('project_people'), count('change_log')], before);
    });
  });

  /* =========================================================================================== */
  describe('projects.update', () => {
    let pid; let sam;
    beforeEach(() => {
      sam = ids.sam;
      pid = addProject({ title: 'Edit Me', code: 'E-1', status: 'Active', priority: 'High', pi: ids.alice, start: '2026-02-01', end: '2026-08-01', flags: 'Blocked', tags: 't', notes: 'n', modality: 'SEM', funding: 'NIH', sample: 'Cells' });
    });

    test('changes only the fields that were sent', () => {
      const before = proj(pid);
      const res = run('projects.update', { id: pid, notes: 'new notes', tags: 'x' });
      assert.equal(res.message, 'Project updated');
      const after = proj(pid);
      assert.deepEqual([after.notes, after.tags], ['new notes', 'x']);
      for (const col of ['title', 'code', 'status', 'priority', 'pi_id', 'grant_id', 'modality', 'funding', 'sample', 'flags', 'start_date', 'end_date', 'is_archived']) {
        assert.equal(after[col], before[col], col);
      }
    });

    test('every field can be changed in one call', () => {
      const grant = addGrant('G');
      run('projects.update', {
        id: pid, title: ' Renamed ', code: ' E-9 ', status: 'Completed', priority: 'Low', grantId: grant, modality: 'TEM', funding: 'DOE', sample: 'Tissue',
        flags: ['At-risk'], startDate: '2026-01-01', endDate: '2026-12-31', tags: ' a ', notes: ' b '
      });
      const p = proj(pid);
      assert.deepEqual(
        [p.title, p.code, p.status, p.priority, p.grant_id, p.modality, p.funding, p.sample, p.flags, p.start_date, p.end_date, p.tags, p.notes],
        ['Renamed', 'E-9', 'Completed', 'Low', grant, 'TEM', 'DOE', 'Tissue', 'At-risk', '2026-01-01', '2026-12-31', 'a', 'b']
      );
    });

    test('an unknown id is refused', () => {
      assert.deepEqual(run('projects.update', { id: 999, notes: 'x' }).errors, [{ code: 'not-found', message: 'Project 999 was not found', field: 'id' }]);
    });

    test('clearing the title is refused with the edit dialog\'s wording', () => {
      assert.deepEqual(run('projects.update', { id: pid, title: '  ' }).errors, [{ code: 'required', message: 'Title is required', field: 'title' }]);
      assert.equal(proj(pid).title, 'Edit Me');
    });

    test('a status, modality or flag that predates its list survives an edit of another field, but cannot be newly chosen', () => {
      DB.run("UPDATE projects SET status='Legacy', modality='Legacy', flags='Old-flag,Blocked', priority='Urgent' WHERE id=?", [pid]);
      assert.equal(run('projects.update', { id: pid, notes: 'a' }).ok, true);
      assert.deepEqual([proj(pid).status, proj(pid).modality, proj(pid).flags, proj(pid).priority], ['Legacy', 'Legacy', 'Old-flag,Blocked', 'Urgent']);
      assert.equal(run('projects.update', { id: pid, flags: ['Old-flag'] }).ok, true, 'a flag already on the project may be sent back');
      const other = addProject({ title: 'Other', code: 'O-1' });
      assert.equal(run('projects.update', { id: other, status: 'Legacy' }).errors[0].code, 'invalid-value');
      assert.equal(run('projects.update', { id: other, flags: ['Old-flag'] }).errors[0].code, 'invalid-value');
      assert.equal(run('projects.update', { id: other, priority: 'Urgent' }).errors[0].code, 'invalid-value');
    });

    test('flags: a list replaces them, [] clears them, and leaving it out changes nothing', () => {
      run('projects.update', { id: pid, flags: ['Needs-review', 'At-risk'] });
      assert.equal(proj(pid).flags, 'At-risk,Needs-review');
      run('projects.update', { id: pid, tags: 'z' });
      assert.equal(proj(pid).flags, 'At-risk,Needs-review');
      run('projects.update', { id: pid, flags: [] });
      assert.equal(proj(pid).flags, '');
    });

    test('ruling G9: a blank code generates a fresh one, as the edit dialog always did', () => {
      addProject({ code: 'PRJ-2612-041' });
      const res = run('projects.update', { id: pid, code: '   ' }, { now: NOW });
      assert.equal(res.ok, true);
      assert.equal(proj(pid).code, 'PRJ-2612-042');
    });

    test('ruling G9: a code another project already uses is refused, whatever its capitals; the project\'s own code is not a clash', () => {
      addProject({ code: 'P-2X' });
      const res = run('projects.update', { id: pid, code: 'p-2x' });
      assert.deepEqual(res.errors, [{ code: 'duplicate-code', message: 'The code "p-2x" is already used by another project', field: 'code' }]);
      assert.equal(proj(pid).code, 'E-1');
      assert.equal(run('projects.update', { id: pid, code: 'E-1' }).ok, true);
      assert.equal(run('projects.update', { id: pid, code: 'e-1' }).ok, true, 'recapitalising its own code is not a clash');
      assert.equal(proj(pid).code, 'e-1');
    });

    test('ruling G9: renaming onto another project\'s title asks first; any other edit, or a change of case on its own title, never asks', () => {
      const res = run('projects.update', { id: pid, title: ' live ' });
      assert.equal(res.confirm.code, 'duplicate-name');
      assert.equal(proj(pid).title, 'Edit Me');
      assert.equal(run('projects.update', { id: pid, title: 'live' }, { confirmed: ['duplicate-name'] }).ok, true);
      DB.run("UPDATE projects SET title='Live' WHERE id=?", [pid]); // now a namesake of project 1
      assert.equal(run('projects.update', { id: pid, notes: 'x' }).ok, true);
      assert.equal(run('projects.update', { id: pid, title: ' LIVE ' }).ok, true, 'a change of case or spacing is not a rename onto someone else');
    });

    test('ruling P4: an end date before the start date is refused, whichever of the two changes', () => {
      assert.equal(run('projects.update', { id: pid, endDate: '2026-01-31' }).errors[0].code, 'end-before-start');
      assert.equal(run('projects.update', { id: pid, startDate: '2026-09-01' }).errors[0].code, 'end-before-start');
      assert.equal(run('projects.update', { id: pid, startDate: '2026-09-01', endDate: '2026-09-02' }).ok, true);
      assert.equal(run('projects.update', { id: pid, endDate: null }).ok, true, 'clearing the end date is fine');
    });

    test('ruling P4: a project that already has an end before its start can still be edited, until its dates change', () => {
      DB.run("UPDATE projects SET start_date='2026-06-01', end_date='2026-01-01' WHERE id=?", [pid]);
      assert.equal(run('projects.update', { id: pid, notes: 'x', startDate: '2026-06-01', endDate: '2026-01-01' }).ok, true);
      assert.equal(run('projects.update', { id: pid, endDate: '2026-02-01' }).errors[0].code, 'end-before-start');
    });

    test('ruling P1: changing the PI removes the old PI\'s team entry and adds the new PI with the PI role', () => {
      run('projects.update', { id: pid, piId: sam });
      assert.equal(proj(pid).pi_id, sam);
      assert.deepEqual(team(pid), [{ person_id: sam, role: 'Principal Investigator' }]);
    });

    test('ruling P1: an old PI who also holds another role stays on the team; the new PI, already a member, becomes PI', () => {
      DB.run("UPDATE project_people SET role='Postdoc' WHERE project_id=? AND person_id=?", [pid, ids.alice]); // Alice's row no longer says PI
      DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Student')", [pid, sam]);
      run('projects.update', { id: pid, piId: sam });
      assert.deepEqual(team(pid), [{ person_id: ids.alice, role: 'Postdoc' }, { person_id: sam, role: 'Principal Investigator' }]);
    });

    test('ruling P1: clearing the PI (null) clears pi_id and the PI\'s team entry together', () => {
      run('projects.update', { id: pid, piId: null });
      assert.equal(proj(pid).pi_id, null);
      assert.deepEqual(team(pid), []);
    });

    test('ruling P1: an edit that does not mention piId leaves the PI and the team exactly as they are', () => {
      DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Student')", [pid, sam]);
      DB.run("UPDATE project_people SET role='Lead' WHERE project_id=? AND person_id=?", [pid, ids.alice]); // not what a sync would write
      run('projects.update', { id: pid, title: 'Still Here' });
      assert.equal(proj(pid).pi_id, ids.alice);
      assert.deepEqual(team(pid), [{ person_id: ids.alice, role: 'Lead' }, { person_id: sam, role: 'Student' }]);
    });

    test('a PI who has since retired stays when other fields are edited; a retired person cannot be newly made PI; a missing one is refused', () => {
      retire('people', ids.alice);
      assert.equal(run('projects.update', { id: pid, notes: 'x', piId: ids.alice }).ok, true);
      assert.equal(proj(pid).pi_id, ids.alice);
      retire('people', sam);
      assert.equal(run('projects.update', { id: pid, piId: sam }).errors[0].code, 'retired');
      assert.equal(run('projects.update', { id: pid, piId: 999 }).errors[0].code, 'not-found');
      assert.equal(proj(pid).pi_id, ids.alice);
    });

    test('the grant: cleared with null, a retired one cannot be newly chosen, a stale one already on the project does not block an edit', () => {
      const g = addGrant('G'); const old = addGrant('Old', { retired: true });
      run('projects.update', { id: pid, grantId: g });
      assert.equal(proj(pid).grant_id, g);
      assert.equal(run('projects.update', { id: pid, grantId: old }).errors[0].code, 'retired');
      DB.run('UPDATE projects SET grant_id=888 WHERE id=?', [pid]); // no link to the grants table, so an old project can hold one that is gone
      assert.equal(run('projects.update', { id: pid, notes: 'fine', grantId: 888 }).ok, true);
      assert.equal(run('projects.update', { id: pid, grantId: null }).ok, true);
      assert.equal(proj(pid).grant_id, null);
    });

    test('editing never changes whether a project is archived, and an archived project is edited without being asked', () => {
      const res = run('projects.update', { id: ids.archivedProject, notes: 'late fix' });
      assert.equal(res.ok, true);
      assert.deepEqual([proj(ids.archivedProject).is_archived, proj(ids.archivedProject).notes], [1, 'late fix']);
    });

    test('a dry run changes nothing, team included', () => {
      const before = [proj(pid), team(pid)];
      assert.equal(run('projects.update', { id: pid, title: 'Ghost', piId: sam }, { dryRun: true }).dryRun, true);
      assert.deepEqual([proj(pid), team(pid)], before);
    });
  });

  /* =========================================================================================== */
  describe('projects.setStatus', () => {
    test('sets the status and reports it', () => {
      const before = proj(ids.liveProject);
      const res = run('projects.setStatus', { id: ids.liveProject, status: 'On-hold' });
      assert.equal(res.message, 'Status updated to On-hold');
      const after = proj(ids.liveProject);
      assert.equal(after.status, 'On-hold');
      assert.deepEqual([after.title, after.code, after.priority, after.pi_id, after.is_archived], [before.title, before.code, before.priority, before.pi_id, before.is_archived]);
    });

    test('a status that is not on the list, or a blank one, is refused', () => {
      assert.equal(run('projects.setStatus', { id: ids.liveProject, status: 'Bogus' }).errors[0].code, 'invalid-value');
      assert.equal(run('projects.setStatus', { id: ids.liveProject, status: ' ' }).errors[0].code, 'required');
      assert.equal(proj(ids.liveProject).status, 'Active');
    });

    test('an unknown project is refused rather than reported as updated', () => {
      assert.deepEqual(run('projects.setStatus', { id: 999, status: 'Active' }).errors, [{ code: 'not-found', message: 'Project 999 was not found', field: 'id' }]);
    });

    test('the label "Archived" is only a label: it does not archive the project', () => {
      run('projects.setStatus', { id: ids.liveProject, status: 'Archived' });
      assert.deepEqual([proj(ids.liveProject).status, proj(ids.liveProject).is_archived], ['Archived', 0]);
    });

    test('a status the project already holds from before the list changed can be set again', () => {
      DB.run("UPDATE projects SET status='Legacy' WHERE id=?", [ids.liveProject]);
      assert.equal(run('projects.setStatus', { id: ids.liveProject, status: 'Legacy' }).ok, true);
      assert.equal(run('projects.setStatus', { id: ids.archivedProject, status: 'Legacy' }).errors[0].code, 'invalid-value');
    });

    test('an archived project changes status without being asked', () => {
      assert.equal(run('projects.setStatus', { id: ids.archivedProject, status: 'Paid' }).ok, true);
    });

    test('a dry run changes nothing', () => {
      run('projects.setStatus', { id: ids.liveProject, status: 'Paid' }, { dryRun: true });
      assert.equal(proj(ids.liveProject).status, 'Active');
    });
  });

  /* =========================================================================================== */
  describe('projects.archive: a project with history is archived, never deleted', () => {
    test('it first asks, saying what the project holds and what it carries in billing', () => {
      DB.run("INSERT INTO meetings (project_id, title, date, total_cost) VALUES (?, 'Session', '2026-03-05', 1250.5)", [ids.liveProject]);
      addMilestone(ids.liveProject, 'M1'); addMilestone(ids.liveProject, 'M2');
      DB.run("INSERT INTO kv (project_id, key, value) VALUES (?, 'k', 'v')", [ids.liveProject]);
      const res = run('projects.archive', { id: ids.liveProject });
      assert.deepEqual([res.confirm.code, res.confirm.title, res.confirm.confirmText, res.confirm.danger], ['archive', 'Archive Project', 'Archive', undefined]);
      assert.equal(res.confirm.message,
        '"Live" holds 1 team member, 1 assigned instrument, 2 milestones, 1 booking, 1 custom field. It carries $1,250.50 of billing (bookings and service entries), which stays on the record. ' +
        'Archiving keeps all of it exactly as it is and only takes the project out of the active registry — nothing is deleted, and you can restore it at any time.');
      assert.equal(proj(ids.liveProject).is_archived, 0);
    });

    test('confirmed, it sets the flag and the date, and touches no link', () => {
      const links = [team(ids.liveProject), insts(ids.liveProject)];
      const res = run('projects.archive', { id: ids.liveProject }, { confirmed: ['archive'] });
      assert.equal(res.message, 'Project archived');
      assert.equal(res.data.outcome, 'archived');
      const p = proj(ids.liveProject);
      assert.equal(p.is_archived, 1);
      assert.ok(p.archived_at);
      assert.deepEqual([team(ids.liveProject), insts(ids.liveProject)], links);
    });

    test('a "delete" confirmation cannot be used to delete a project that has history', () => {
      const res = run('projects.archive', { id: ids.liveProject }, { confirmed: ['delete'] });
      assert.equal(res.confirm.code, 'archive');
      assert.ok(proj(ids.liveProject));
      assert.equal(proj(ids.liveProject).is_archived, 0);
    });

    test('ruling G6: an already archived project is refused rather than re-stamped', () => {
      run('projects.archive', { id: ids.liveProject }, { confirmed: ['archive'] });
      DB.run("UPDATE projects SET archived_at='2020-01-01 00:00:00' WHERE id=?", [ids.liveProject]);
      const res = run('projects.archive', { id: ids.liveProject }, { confirmed: ['archive', 'delete'] });
      assert.deepEqual(res.errors, [{ code: 'already-archived', message: '"Live" is already archived', field: 'id' }]);
      assert.equal(proj(ids.liveProject).archived_at, '2020-01-01 00:00:00');
    });

    test('an unknown project is refused', () => {
      assert.equal(run('projects.archive', { id: 999 }).errors[0].code, 'not-found');
    });

    test('a dry run of the confirmed archive changes nothing', () => {
      const res = run('projects.archive', { id: ids.liveProject }, { confirmed: ['archive'], dryRun: true });
      assert.equal(res.dryRun, true);
      assert.equal(res.data.outcome, 'archived');
      assert.equal(proj(ids.liveProject).is_archived, 0);
    });
  });

  describe('projects.archive: a project nothing refers to is deleted', () => {
    let empty;
    beforeEach(() => { empty = addProject({ title: 'Typo', code: 'T-1' }); });

    test('it first asks, as a danger confirmation', () => {
      const res = run('projects.archive', { id: empty });
      assert.deepEqual([res.confirm.code, res.confirm.title, res.confirm.confirmText, res.confirm.danger], ['delete', 'Delete Project', 'Delete', true]);
      assert.equal(res.confirm.message, '"Typo" has no team, instruments, milestones, bookings, files or custom fields recorded against it, so there\'s no history to keep. Delete permanently?');
      assert.ok(proj(empty));
    });

    test('an "archive" confirmation does not authorise the delete', () => {
      const res = run('projects.archive', { id: empty }, { confirmed: ['archive'] });
      assert.equal(res.confirm.code, 'delete');
      assert.ok(proj(empty));
    });

    test('confirmed, it removes the project and reports the outcome', () => {
      const others = count('projects');
      const res = run('projects.archive', { id: empty }, { confirmed: ['delete'] });
      assert.equal(res.message, 'Project deleted');
      assert.deepEqual(res.data, { outcome: 'deleted', uploadPaths: [] });
      assert.equal(proj(empty), null);
      assert.equal(count('projects'), others - 1);
    });

    test('a dry run of the confirmed delete removes nothing', () => {
      const res = run('projects.archive', { id: empty }, { confirmed: ['delete'], dryRun: true });
      assert.equal(res.dryRun, true);
      assert.equal(res.data.outcome, 'deleted');
      assert.ok(proj(empty));
    });
  });

  /* =========================================================================================== */
  describe('projects.restore', () => {
    test('clears the flag and the date, and says whose project it was', () => {
      const res = run('projects.restore', { id: ids.archivedProject });
      assert.equal(res.message, 'Old restored');
      assert.deepEqual([proj(ids.archivedProject).is_archived, proj(ids.archivedProject).archived_at], [0, '']);
      assert.deepEqual(team(ids.archivedProject), [{ person_id: ids.alice, role: 'PI' }]);
    });

    test('ruling G6: a project that is not archived is refused', () => {
      assert.deepEqual(run('projects.restore', { id: ids.liveProject }).errors, [{ code: 'not-archived', message: '"Live" is not archived', field: 'id' }]);
    });

    test('an unknown project is refused', () => {
      assert.equal(run('projects.restore', { id: 999 }).errors[0].code, 'not-found');
    });
  });

  /* =========================================================================================== */
  describe('projects.duplicate', () => {
    let src;
    beforeEach(() => {
      src = addProject({ title: 'Template', code: 'TPL-1', status: 'Completed', priority: 'High', pi: ids.alice, start: '2026-01-01', end: '2026-06-01', flags: 'Blocked', tags: 'a,b', notes: 'nn', modality: 'SEM', funding: 'NIH', sample: 'Cells', grant: addGrant('R01') });
      DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Postdoc')", [src, ids.sam]);
      DB.run('INSERT INTO project_instruments (project_id, instrument_id) VALUES (?,?)', [src, ids.scopeA]);
      DB.run("INSERT INTO kv (project_id, key, value) VALUES (?, 'Grid', 'C-flat')", [src]);
      const m1 = addMilestone(src, 'Stain', { due: '2026-02-01', status: 'done', note: 'protocol' });
      const m2 = addMilestone(src, 'Image', { due: '2026-03-01', status: 'in-progress' });
      DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m1, ids.alice]);
      DB.run('INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (?,?)', [m2, ids.scopeA]);
    });
    const dup = (extra) => run('projects.duplicate', { id: src }, Object.assign({ confirmed: ['duplicate-project'], now: NOW }, extra));

    test('it first asks, with the dialog\'s sentence', () => {
      const res = run('projects.duplicate', { id: src });
      assert.deepEqual([res.confirm.code, res.confirm.title, res.confirm.confirmText], ['duplicate-project', 'Duplicate Project', 'Confirm']);
      assert.equal(res.confirm.message, 'Create a copy of "Template" as a new template? This copies the project details, team, assigned instruments, custom fields, and milestones (reset to pending, dates cleared). Bookings and files are not copied.');
      assert.equal(count("projects WHERE title='Template (Copy)'"), 0);
    });

    test('copies the details (status reset, dates cleared, grant left behind), team, instruments, custom fields and milestones', () => {
      const res = dup();
      assert.equal(res.message, 'Project duplicated');
      const p = proj(res.id);
      assert.deepEqual(
        [p.title, p.code, p.status, p.priority, p.pi_id, p.grant_id, p.modality, p.funding, p.sample, p.flags, p.start_date, p.end_date, p.tags, p.notes, p.is_archived],
        ['Template (Copy)', 'PRJ-2612-001', 'Initiated', 'High', ids.alice, null, 'SEM', 'NIH', 'Cells', 'Blocked', null, null, 'a,b', 'nn', 0]
      );
      assert.equal(res.data.code, 'PRJ-2612-001');
      assert.deepEqual(team(res.id), [{ person_id: ids.alice, role: 'Principal Investigator' }, { person_id: ids.sam, role: 'Postdoc' }]);
      assert.deepEqual(insts(res.id), [ids.scopeA]);
      assert.deepEqual(DB.rows('SELECT key, value FROM kv WHERE project_id=?', [res.id]), [{ key: 'Grid', value: 'C-flat' }]);
      const mss = DB.rows('SELECT id, name, due_date, status, note FROM milestones WHERE project_id=? ORDER BY id', [res.id]);
      assert.deepEqual(mss.map((m) => [m.name, m.due_date, m.status, m.note]), [['Stain', null, 'pending', 'protocol'], ['Image', null, 'pending', '']]);
      assert.deepEqual([owners(mss[0].id), msInsts(mss[0].id), owners(mss[1].id), msInsts(mss[1].id)], [[ids.alice], [], [], [ids.scopeA]]);
      assert.deepEqual(res.data.leftOut, { total: 0, people: 0, instruments: 0, milestoneOwners: 0, milestoneInstruments: 0, pi: 0 });
    });

    test('the source is left exactly as it was, and bookings are not copied', () => {
      DB.run("INSERT INTO meetings (project_id, title, date) VALUES (?, 'Session', '2026-03-05')", [src]);
      const before = [proj(src), team(src), insts(src), count('milestones WHERE project_id=?', [src])];
      const res = dup();
      assert.deepEqual([proj(src), team(src), insts(src), count('milestones WHERE project_id=?', [src])], before);
      assert.equal(count('meetings WHERE project_id=?', [res.id]), 0);
    });

    test('ruling P6: retired people, instruments and milestone owners are left out of the copy, and counted', () => {
      const gone = addPerson('Gone', { retired: true }); const goneInst = addInstrument('Gone Scope', { retired: true });
      DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Student')", [src, gone]);
      DB.run('INSERT INTO project_instruments (project_id, instrument_id) VALUES (?,?)', [src, goneInst]);
      const m = DB.row("SELECT id FROM milestones WHERE project_id=? AND name='Stain'", [src]).id;
      DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m, gone]);
      DB.run('INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (?,?)', [m, goneInst]);
      const res = dup();
      assert.deepEqual(team(res.id).map((t) => t.person_id), [ids.alice, ids.sam]);
      assert.deepEqual(insts(res.id), [ids.scopeA]);
      const copied = DB.row("SELECT id FROM milestones WHERE project_id=? AND name='Stain'", [res.id]).id;
      assert.deepEqual([owners(copied), msInsts(copied)], [[ids.alice], []]);
      assert.deepEqual(res.data.leftOut, { total: 4, people: 1, instruments: 1, milestoneOwners: 1, milestoneInstruments: 1, pi: 0 });
      assert.equal(res.message, 'Project duplicated (4 retired assignees left out)');
      assert.equal(count('project_people WHERE project_id=?', [src]), 3, 'the source keeps every one of them');
    });

    test('ruling P6: a retired PI is not carried into the live copy either — no PI, no PI team entry', () => {
      retire('people', ids.alice);
      const res = dup();
      assert.equal(proj(res.id).pi_id, null);
      assert.deepEqual(team(res.id), [{ person_id: ids.sam, role: 'Postdoc' }]);
      assert.deepEqual([res.data.leftOut.pi, res.data.leftOut.people, res.data.leftOut.milestoneOwners, res.data.leftOut.total], [1, 1, 1, 2]);
      assert.equal(res.message, 'Project duplicated (2 retired assignees left out)', 'Alice is the PI and on the team: one person, counted once; she also owns a milestone');
      assert.equal(proj(src).pi_id, ids.alice, 'the original keeps its PI');
    });

    test('ruling P6: a retired PI who has no team row (old data) is still one person left out', () => {
      const lone = addPerson('Lone PI');
      const bare = addProject({ title: 'Drifted', code: 'D-7', pi: lone, piRole: null });
      retire('people', lone);
      const res = run('projects.duplicate', { id: bare }, { confirmed: ['duplicate-project'], now: NOW });
      assert.deepEqual([res.data.leftOut.people, res.data.leftOut.pi, res.data.leftOut.total], [1, 1, 1]);
      assert.equal(res.message, 'Project duplicated (1 retired assignee left out)');
      assert.equal(proj(res.id).pi_id, null);
    });

    test('an archived project can be duplicated without being asked about archiving, and the copy is active', () => {
      DB.run('UPDATE projects SET is_archived=1 WHERE id=?', [src]);
      const res = dup();
      assert.equal(res.ok, true);
      assert.equal(proj(res.id).is_archived, 0);
    });

    test('ruling G9: a "(Copy)" that already exists asks first, and the duplicate confirmation does not answer it', () => {
      dup();
      const res = run('projects.duplicate', { id: src }, { confirmed: ['duplicate-project'], now: NOW });
      assert.equal(res.confirm.code, 'duplicate-name');
      assert.equal(res.confirm.message, 'There is already a project named "Template (Copy)". Continue anyway?');
      assert.equal(count("projects WHERE title='Template (Copy)'"), 1);
      assert.equal(run('projects.duplicate', { id: src }, { confirmed: ['duplicate-project', 'duplicate-name'], now: NOW }).data.code, 'PRJ-2612-002');
    });

    test('an unknown project is refused', () => {
      assert.equal(run('projects.duplicate', { id: 999 }, { confirmed: ['duplicate-project'] }).errors[0].code, 'not-found');
    });

    test('a dry run copies nothing', () => {
      const before = [count('projects'), count('project_people'), count('milestones')];
      assert.equal(dup({ dryRun: true }).dryRun, true);
      assert.deepEqual([count('projects'), count('project_people'), count('milestones')], before);
    });
  });

  /* =========================================================================================== */
  describe('projects.addMember', () => {
    test('adds the person with the role, and says so', () => {
      const res = run('projects.addMember', { projectId: ids.liveProject, personId: ids.sam, role: 'Technician' });
      assert.equal(res.message, 'Team member added');
      assert.deepEqual(team(ids.liveProject), [{ person_id: ids.alice, role: 'PI' }, { person_id: ids.sam, role: 'Technician' }]);
    });

    test('a blank role is stored as blank, as the dialog\'s placeholder choice always was', () => {
      run('projects.addMember', { projectId: ids.liveProject, personId: ids.sam });
      assert.equal(team(ids.liveProject)[1].role, '');
    });

    test('a role that is not on the Role list is refused', () => {
      const res = run('projects.addMember', { projectId: ids.liveProject, personId: ids.sam, role: 'Overlord' });
      assert.deepEqual([res.errors[0].code, res.errors[0].field], ['invalid-value', 'role']);
      assert.equal(run('projects.addMember', { projectId: ids.liveProject, personId: ids.sam, role: 'Other' }).errors[0].code, 'invalid-value');
    });

    test('ruling P1: someone already on the team is refused, and their role is not overwritten', () => {
      const res = run('projects.addMember', { projectId: ids.liveProject, personId: ids.alice, role: 'Student' });
      assert.deepEqual(res.errors, [{ code: 'already-member', message: "Alice is already on this project's team", field: 'personId' }]);
      assert.deepEqual(team(ids.liveProject), [{ person_id: ids.alice, role: 'PI' }]);
    });

    test('ruling P1: the role Principal Investigator cannot be given through the team', () => {
      const res = run('projects.addMember', { projectId: ids.liveProject, personId: ids.sam, role: 'Principal Investigator' });
      assert.equal(res.errors[0].code, 'pi-role');
      assert.equal(res.errors[0].field, 'role');
      assert.equal(count('project_people WHERE project_id=? AND person_id=?', [ids.liveProject, ids.sam]), 0);
      assert.equal(proj(ids.liveProject).pi_id, ids.alice);
    });

    test('ruling P1: the PI role is refused however a facility spelled it on its own Role list', () => {
      DB.addVocab('ROLE', 'principal investigator');
      assert.equal(run('projects.addMember', { projectId: ids.liveProject, personId: ids.sam, role: 'principal investigator' }).errors[0].code, 'pi-role');
    });

    test('a retired person cannot be added; an unknown person or project is refused', () => {
      const gone = addPerson('Gone', { retired: true });
      assert.deepEqual(run('projects.addMember', { projectId: ids.liveProject, personId: gone }).errors, [{ code: 'retired', message: 'Gone is retired and cannot be assigned to new work', field: 'personId' }]);
      assert.equal(run('projects.addMember', { projectId: ids.liveProject, personId: 999 }).errors[0].code, 'not-found');
      assert.deepEqual(run('projects.addMember', { projectId: 999, personId: ids.sam }).errors, [{ code: 'not-found', message: 'Project 999 was not found', field: 'projectId' }]);
    });

    test('ruling G8: adding to an archived project asks first; confirmed, it is added; a refusal comes before the question', () => {
      const res = run('projects.addMember', { projectId: ids.archivedProject, personId: ids.sam });
      assert.equal(res.confirm.code, 'archived-project');
      assert.equal(res.confirm.message, '"Old" is archived. Add this to it anyway?');
      assert.equal(count('project_people WHERE project_id=?', [ids.archivedProject]), 1);
      assert.equal(run('projects.addMember', { projectId: ids.archivedProject, personId: ids.sam }, { confirmed: ['archived-project'] }).ok, true);
      assert.equal(count('project_people WHERE project_id=?', [ids.archivedProject]), 2);
      assert.equal(run('projects.addMember', { projectId: ids.archivedProject, personId: ids.alice, role: 'Student' }).errors[0].code, 'already-member', 'refused outright, not asked first');
    });

    test('a dry run adds nothing', () => {
      assert.equal(run('projects.addMember', { projectId: ids.liveProject, personId: ids.sam }, { dryRun: true }).dryRun, true);
      assert.equal(count('project_people WHERE project_id=?', [ids.liveProject]), 1);
    });
  });

  describe('projects.removeMember', () => {
    beforeEach(() => { DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Technician')", [ids.liveProject, ids.sam]); });

    test('removes the team entry and nothing else, not even the person\'s milestones', () => {
      const m = addMilestone(ids.liveProject, 'M');
      DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m, ids.sam]);
      const res = run('projects.removeMember', { projectId: ids.liveProject, personId: ids.sam });
      assert.equal(res.message, 'Member removed');
      assert.deepEqual(team(ids.liveProject), [{ person_id: ids.alice, role: 'PI' }]);
      assert.deepEqual(owners(m), [ids.sam]);
      assert.ok(DB.row('SELECT 1 FROM people WHERE id=?', [ids.sam]));
    });

    test('ruling P1: the PI cannot be removed from the team; choose another PI first', () => {
      const res = run('projects.removeMember', { projectId: ids.liveProject, personId: ids.alice });
      assert.deepEqual(res.errors, [{ code: 'is-pi', message: 'Alice is the PI of this project. Choose another PI first.', field: 'personId' }]);
      assert.deepEqual(team(ids.liveProject).map((t) => t.person_id), [ids.alice, ids.sam]);
      run('projects.update', { id: ids.liveProject, piId: ids.sam });
      assert.equal(run('projects.removeMember', { projectId: ids.liveProject, personId: ids.sam }).errors[0].code, 'is-pi', 'the new PI is protected in turn');
    assert.equal(run('projects.removeMember', { projectId: ids.liveProject, personId: ids.alice }).ok, true, 'the old PI is an ordinary member now');
    });

    test('someone not on the team is refused rather than reported as removed', () => {
      const lone = addPerson('Lone');
      assert.deepEqual(run('projects.removeMember', { projectId: ids.liveProject, personId: lone }).errors, [{ code: 'not-member', message: "Lone is not on this project's team", field: 'personId' }]);
      assert.equal(run('projects.removeMember', { projectId: 999, personId: ids.sam }).errors[0].code, 'not-found');
      assert.equal(run('projects.removeMember', { projectId: ids.liveProject, personId: 999 }).errors[0].code, 'not-found');
    });

    test('a retired member can be removed, and an archived project is not asked', () => {
      retire('people', ids.sam);
      assert.equal(run('projects.removeMember', { projectId: ids.liveProject, personId: ids.sam }).ok, true);
      assert.equal(run('projects.removeMember', { projectId: ids.archivedProject, personId: ids.alice }).errors[0].code, 'is-pi');
    });

    test('a dry run removes nothing', () => {
      run('projects.removeMember', { projectId: ids.liveProject, personId: ids.sam }, { dryRun: true });
      assert.equal(count('project_people WHERE project_id=?', [ids.liveProject]), 2);
    });
  });

  /* =========================================================================================== */
  describe('projects.addInstrument / projects.removeInstrument', () => {
    test('addInstrument links the instrument', () => {
      const res = run('projects.addInstrument', { projectId: ids.liveProject, instrumentId: ids.prepB });
      assert.equal(res.message, 'Instrument assigned');
      assert.deepEqual(insts(ids.liveProject), [ids.scopeA, ids.prepB]);
    });

    test('an instrument that is already linked is refused rather than reported as assigned', () => {
      assert.deepEqual(run('projects.addInstrument', { projectId: ids.liveProject, instrumentId: ids.scopeA }).errors, [{ code: 'already-linked', message: 'Scope A is already assigned to this project', field: 'instrumentId' }]);
    });

    test('a retired instrument cannot be newly assigned; an unknown one or project is refused', () => {
      retire('instruments', ids.prepB);
      assert.deepEqual(run('projects.addInstrument', { projectId: ids.liveProject, instrumentId: ids.prepB }).errors, [{ code: 'retired', message: 'Prep B is retired and cannot be assigned to new work', field: 'instrumentId' }]);
      assert.equal(run('projects.addInstrument', { projectId: ids.liveProject, instrumentId: 999 }).errors[0].code, 'not-found');
      assert.equal(run('projects.addInstrument', { projectId: 999, instrumentId: ids.prepB }).errors[0].field, 'projectId');
    });

    test('ruling G8: assigning to an archived project asks first', () => {
      const res = run('projects.addInstrument', { projectId: ids.archivedProject, instrumentId: ids.prepB });
      assert.equal(res.confirm.code, 'archived-project');
      assert.deepEqual(insts(ids.archivedProject), [ids.scopeA]);
      assert.equal(run('projects.addInstrument', { projectId: ids.archivedProject, instrumentId: ids.prepB }, { confirmed: ['archived-project'] }).ok, true);
      assert.deepEqual(insts(ids.archivedProject), [ids.scopeA, ids.prepB]);
    });

    test('removeInstrument unlinks it, leaves milestones that mention it alone, and refuses one that is not linked', () => {
      const m = addMilestone(ids.liveProject, 'M');
      DB.run('INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (?,?)', [m, ids.scopeA]);
      const res = run('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: ids.scopeA });
      assert.equal(res.message, 'Instrument unassigned');
      assert.deepEqual(insts(ids.liveProject), []);
      assert.deepEqual(msInsts(m), [ids.scopeA]);
      assert.deepEqual(run('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: ids.prepB }).errors, [{ code: 'not-linked', message: 'Prep B is not assigned to this project', field: 'instrumentId' }]);
      assert.equal(run('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: 999 }).errors[0].code, 'not-found');
    });

    test('a retired instrument can be unassigned, and a dry run changes nothing', () => {
      retire('instruments', ids.scopeA);
      run('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: ids.scopeA }, { dryRun: true });
      assert.deepEqual(insts(ids.liveProject), [ids.scopeA]);
      assert.equal(run('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: ids.scopeA }).ok, true);
    });
  });

  /* =========================================================================================== */
  describe('milestones.create', () => {
    test('stores every field and both lists, and returns the new id', () => {
      const res = run('milestones.create', { projectId: ids.liveProject, name: '  Stain  ', dueDate: '2026-05-01', status: 'in-progress', note: ' protocol ', ownerIds: [ids.alice, ids.sam], instrumentIds: [ids.scopeA] });
      assert.equal(res.message, 'Milestone added');
      const m = ms(res.id);
      assert.deepEqual([m.project_id, m.name, m.due_date, m.status, m.note], [ids.liveProject, 'Stain', '2026-05-01', 'in-progress', 'protocol']);
      assert.deepEqual([owners(res.id), msInsts(res.id)], [[ids.alice, ids.sam], [ids.scopeA]]);
    });

    test('a title alone is enough: pending, no date, no note, no owners', () => {
      const res = run('milestones.create', { projectId: ids.liveProject, name: 'M' });
      const m = ms(res.id);
      assert.deepEqual([m.due_date, m.status, m.note, owners(res.id), msInsts(res.id)], [null, 'pending', '', [], []]);
    });

    test('a blank title is refused with the dialog\'s wording', () => {
      assert.deepEqual(run('milestones.create', { projectId: ids.liveProject, name: '  ' }).errors, [{ code: 'required', message: 'Milestone title required', field: 'name' }]);
      assert.equal(count('milestones'), 0);
    });

    test('a status that is not pending, in-progress or done is refused', () => {
      assert.equal(run('milestones.create', { projectId: ids.liveProject, name: 'M', status: 'weird' }).errors[0].code, 'invalid-value');
      assert.equal(run('milestones.create', { projectId: ids.liveProject, name: 'M', status: '' }).errors[0].code, 'required');
    });

    test('a due date must be a real calendar day, but may fall before the project starts (left as today on purpose)', () => {
      assert.equal(run('milestones.create', { projectId: ids.liveProject, name: 'M', dueDate: '2026-02-30' }).errors[0].code, 'invalid-date');
      DB.run("UPDATE projects SET start_date='2026-06-01' WHERE id=?", [ids.liveProject]);
      assert.equal(run('milestones.create', { projectId: ids.liveProject, name: 'M', dueDate: '2026-01-01' }).ok, true);
    });

    test('an owner or instrument that is retired, unknown, or repeated is refused; one outside the project\'s own team is fine', () => {
      const gone = addPerson('Gone', { retired: true }); const goneInst = addInstrument('Gone Scope', { retired: true });
      assert.deepEqual(run('milestones.create', { projectId: ids.liveProject, name: 'M', ownerIds: [gone] }).errors, [{ code: 'retired', message: 'Gone is retired and cannot be assigned to new work', field: 'ownerIds[0]' }]);
      assert.equal(run('milestones.create', { projectId: ids.liveProject, name: 'M', instrumentIds: [goneInst] }).errors[0].field, 'instrumentIds[0]');
      assert.equal(run('milestones.create', { projectId: ids.liveProject, name: 'M', ownerIds: [999] }).errors[0].code, 'not-found');
      assert.equal(run('milestones.create', { projectId: ids.liveProject, name: 'M', ownerIds: [ids.sam, ids.sam] }).errors[0].code, 'duplicate');
      assert.equal(count('milestones'), 0);
      const outsider = addPerson('Outsider');
      assert.equal(run('milestones.create', { projectId: ids.liveProject, name: 'M', ownerIds: [outsider] }).ok, true);
    });

    test('an unknown project is refused', () => {
      assert.deepEqual(run('milestones.create', { projectId: 999, name: 'M' }).errors, [{ code: 'not-found', message: 'Project 999 was not found', field: 'projectId' }]);
    });

    test('ruling G8: adding to an archived project asks first; confirmed, it is added', () => {
      const res = run('milestones.create', { projectId: ids.archivedProject, name: 'Late' });
      assert.equal(res.confirm.code, 'archived-project');
      assert.equal(count('milestones'), 0);
      assert.equal(run('milestones.create', { projectId: ids.archivedProject, name: 'Late' }, { confirmed: ['archived-project'] }).ok, true);
      assert.equal(count('milestones WHERE project_id=?', [ids.archivedProject]), 1);
    });

    test('a dry run stores nothing, lists included', () => {
      assert.equal(run('milestones.create', { projectId: ids.liveProject, name: 'M', ownerIds: [ids.alice] }, { dryRun: true }).dryRun, true);
      assert.deepEqual([count('milestones'), count('milestone_owners')], [0, 0]);
    });
  });

  describe('milestones.update', () => {
    let m; let gone; let goneInst;
    beforeEach(() => {
      gone = addPerson('Gone'); goneInst = addInstrument('Gone Scope');
      m = addMilestone(ids.liveProject, 'Stain', { due: '2026-05-01', status: 'pending', note: 'old note' });
      DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?), (?,?)', [m, ids.alice, m, gone]);
      DB.run('INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (?,?), (?,?)', [m, ids.scopeA, m, goneInst]);
      retire('people', gone); retire('instruments', goneInst);
    });

    test('changes only the fields that were sent, and leaves both lists alone when they are not sent', () => {
      const res = run('milestones.update', { id: m, note: 'new note', status: 'done' });
      assert.equal(res.message, 'Milestone updated');
      const row = ms(m);
      assert.deepEqual([row.name, row.due_date, row.status, row.note, row.project_id], ['Stain', '2026-05-01', 'done', 'new note', ids.liveProject]);
      assert.deepEqual([owners(m), msInsts(m)], [[ids.alice, gone].sort(), [ids.scopeA, goneInst].sort()]);
    });

    test('a field that is not sent keeps its stored value, the note and the due date included', () => {
      run('milestones.update', { id: m, status: 'done' });
      const row = ms(m);
      assert.deepEqual([row.name, row.due_date, row.note], ['Stain', '2026-05-01', 'old note']);
    });

    test('every field can be changed in one call; a due date can be cleared', () => {
      run('milestones.update', { id: m, name: ' New ', dueDate: null, status: 'in-progress', note: '', ownerIds: [ids.sam], instrumentIds: [ids.prepB] });
      const row = ms(m);
      assert.deepEqual([row.name, row.due_date, row.status, row.note, owners(m), msInsts(m)], ['New', null, 'in-progress', '', [ids.sam], [ids.prepB]]);
    });

    test('a list that is sent replaces the whole set; [] clears it', () => {
      run('milestones.update', { id: m, ownerIds: [ids.sam] });
      assert.deepEqual(owners(m), [ids.sam]);
      run('milestones.update', { id: m, ownerIds: [], instrumentIds: [] });
      assert.deepEqual([owners(m), msInsts(m)], [[], []]);
    });

    test('a retired owner or instrument already on the milestone is kept when sent back, and may be dropped by leaving them out', () => {
      assert.equal(run('milestones.update', { id: m, ownerIds: [ids.alice, gone], instrumentIds: [ids.scopeA, goneInst] }).ok, true);
      assert.deepEqual([owners(m), msInsts(m)], [[ids.alice, gone].sort(), [ids.scopeA, goneInst].sort()]);
      run('milestones.update', { id: m, ownerIds: [ids.alice], instrumentIds: [ids.scopeA] });
      assert.deepEqual([owners(m), msInsts(m)], [[ids.alice], [ids.scopeA]]);
    });

    test('a retired person or instrument who is NOT already on the milestone cannot be added', () => {
      const other = addPerson('Other', { retired: true }); const otherInst = addInstrument('Other Scope', { retired: true });
      assert.equal(run('milestones.update', { id: m, ownerIds: [ids.alice, other] }).errors[0].code, 'retired');
      assert.equal(run('milestones.update', { id: m, instrumentIds: [otherInst] }).errors[0].code, 'retired');
      assert.deepEqual(owners(m), [ids.alice, gone].sort(), 'nothing was written');
    });

    test('an unknown id is refused; a blank title is refused', () => {
      assert.deepEqual(run('milestones.update', { id: 999, note: 'x' }).errors, [{ code: 'not-found', message: 'Milestone 999 was not found', field: 'id' }]);
      assert.deepEqual(run('milestones.update', { id: m, name: ' ' }).errors, [{ code: 'required', message: 'Milestone title required', field: 'name' }]);
    });

    test('a status that predates the list survives an edit of another field, but cannot be newly chosen', () => {
      DB.run("UPDATE milestones SET status='weird' WHERE id=?", [m]);
      assert.equal(run('milestones.update', { id: m, note: 'x' }).ok, true);
      assert.equal(ms(m).status, 'weird');
      const other = addMilestone(ids.liveProject, 'Other');
      assert.equal(run('milestones.update', { id: other, status: 'weird' }).errors[0].code, 'invalid-value');
    });

    test('a milestone of an archived project is edited without being asked, and cannot be moved to another project', () => {
      const old = addMilestone(ids.archivedProject, 'Old M');
      assert.equal(run('milestones.update', { id: old, note: 'tidy', ownerIds: [ids.alice] }).ok, true);
      assert.equal(run('milestones.update', { id: old, projectId: ids.liveProject }).errors[0].code, 'unknown-field');
    });

    test('a dry run changes nothing', () => {
      run('milestones.update', { id: m, name: 'Ghost', ownerIds: [] }, { dryRun: true });
      assert.deepEqual([ms(m).name, owners(m)], ['Stain', [ids.alice, gone].sort()]);
    });
  });

  describe('milestones.setStatus', () => {
    let m;
    beforeEach(() => { m = addMilestone(ids.liveProject, 'M'); });

    test('sets each of the three statuses and reports the raw name, as the status picker always did', () => {
      for (const s of ['in-progress', 'done', 'pending']) {
        const res = run('milestones.setStatus', { id: m, status: s });
        assert.equal(res.message, `Milestone marked ${s}`);
        assert.equal(ms(m).status, s);
      }
    });

    test('another word, or a blank, is refused; an unknown milestone is refused', () => {
      assert.equal(run('milestones.setStatus', { id: m, status: 'weird' }).errors[0].code, 'invalid-value');
      assert.equal(run('milestones.setStatus', { id: m, status: '' }).errors[0].code, 'required');
      assert.equal(run('milestones.setStatus', { id: 999, status: 'done' }).errors[0].code, 'not-found');
      assert.equal(ms(m).status, 'pending');
    });

    test('it changes nothing but the status (and the edited-at stamp)', () => {
      DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m, ids.alice]);
      run('milestones.setStatus', { id: m, status: 'done' });
      const row = ms(m);
      assert.deepEqual([row.name, row.due_date, row.note, owners(m)], ['M', null, '', [ids.alice]]);
    });

    test('a milestone of an archived project is changed without being asked; a dry run changes nothing', () => {
      const old = addMilestone(ids.archivedProject, 'Old');
      assert.equal(run('milestones.setStatus', { id: old, status: 'done' }).ok, true);
      run('milestones.setStatus', { id: m, status: 'done' }, { dryRun: true });
      assert.equal(ms(m).status, 'pending');
    });
  });

  describe('milestones.delete', () => {
    let m;
    beforeEach(() => {
      m = addMilestone(ids.liveProject, 'Doomed');
      DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m, ids.alice]);
      DB.run('INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (?,?)', [m, ids.scopeA]);
    });

    test('it first asks, as a danger confirmation, with the dialog\'s sentence', () => {
      const res = run('milestones.delete', { id: m });
      assert.deepEqual([res.confirm.code, res.confirm.title, res.confirm.confirmText, res.confirm.danger], ['delete', 'Delete Milestone', 'Delete', true]);
      assert.equal(res.confirm.message, 'Delete milestone "Doomed"? This cannot be undone.');
      assert.ok(ms(m));
    });

    test('confirmed, it removes the milestone and both its lists, and nothing of another milestone', () => {
      const keep = addMilestone(ids.liveProject, 'Keep');
      DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [keep, ids.alice]);
      const res = run('milestones.delete', { id: m }, { confirmed: ['delete'] });
      assert.equal(res.message, 'Milestone removed');
      assert.deepEqual([ms(m), owners(m), msInsts(m)], [null, [], []]);
      assert.deepEqual([ms(keep).name, owners(keep)], ['Keep', [ids.alice]]);
    });

    test('both lists are removed by the command itself, not only by the database cascade', () => {
      DB.run('PRAGMA foreign_keys = OFF'); // as if a cascade had silently stopped firing (CLAUDE.md, "Cascading deletes")
      try {
        run('milestones.delete', { id: m }, { confirmed: ['delete'] });
        assert.deepEqual([owners(m), msInsts(m)], [[], []]);
      } finally { DB.run('PRAGMA foreign_keys = ON'); }
    });

    test('an unknown milestone is refused, and a dry run removes nothing', () => {
      assert.equal(run('milestones.delete', { id: 999 }).errors[0].code, 'not-found');
      assert.equal(run('milestones.delete', { id: m }, { confirmed: ['delete'], dryRun: true }).dryRun, true);
      assert.ok(ms(m));
      assert.deepEqual(owners(m), [ids.alice]);
    });
  });

  /* =========================================================================================== */
  describe('every Projects change is logged; a refusal is not', () => {
    test('one line per change, naming the actor, the command and the record', () => {
      const made = run('projects.create', { title: 'Logged' }, { actor: 'ai' });
      run('projects.create', { title: '' }, { actor: 'ai' });
      run('projects.archive', { id: ids.liveProject });                       // stops at the confirmation
      const m = run('milestones.create', { projectId: made.id, name: 'M' }, { actor: 'ai' });
      assert.deepEqual(
        DB.rows('SELECT actor, command, entity, entity_id, summary FROM change_log ORDER BY id'),
        [
          { actor: 'ai', command: 'projects.create', entity: 'projects', entity_id: made.id, summary: 'Project created successfully' },
          { actor: 'ai', command: 'milestones.create', entity: 'milestones', entity_id: m.id, summary: 'Milestone added' }
        ]
      );
    });

    test('every command of this domain is registered, with a closed input schema', () => {
      const names = ['projects.create', 'projects.update', 'projects.setStatus', 'projects.archive', 'projects.restore', 'projects.duplicate', 'projects.addMember', 'projects.removeMember',
        'projects.addInstrument', 'projects.removeInstrument', 'milestones.create', 'milestones.update', 'milestones.setStatus', 'milestones.delete'];
      const listed = Commands.list();
      for (const n of names) {
        const d = listed.find((c) => c.name === n);
        assert.ok(d, n);
        assert.equal(d.inputSchema.additionalProperties, false, n);
        assert.ok(!/schema|join table|transaction/i.test(d.title + ' ' + d.description), `${n}: no developer words in what an AI is shown`);
      }
    });
  });

  /* ---------------------------------------------------------------------------------------- *
   * Review fixes: single-line fields, refusals before questions, legacy data, one yes per question
   * ---------------------------------------------------------------------------------------- */

  describe('ruling G17: single-line fields lose line breaks; textareas keep them', () => {
    test('create: title and tags lose line breaks, the notes textarea keeps its own', () => {
      const p = proj(run('projects.create', { title: ' Is\r\nlet\n ', tags: 'a,\nb', notes: ' line one\nline two ' }).id);
      assert.deepEqual([p.title, p.tags, p.notes], ['Islet', 'a,b', 'line one\nline two']);
    });

    test('create: a pick-list value is stripped before it is checked against its list', () => {
      assert.equal(proj(run('projects.create', { title: 'X', modality: 'Confo\ncal', funding: 'N\r\nIH' }).id).modality, 'Confocal');
    });

    test('update: title, code and tags lose line breaks; notes keep them', () => {
      const pid = addProject({ title: 'E', code: 'E-1' });
      run('projects.update', { id: pid, title: 'Re\nnamed', code: 'E\r\n-9', tags: 'x\ny', notes: 'a\nb' });
      const p = proj(pid);
      assert.deepEqual([p.title, p.code, p.tags, p.notes], ['Renamed', 'E-9', 'xy', 'a\nb']);
    });

    test('a title that is only line breaks is blank', () => {
      assert.equal(run('projects.create', { title: '\n\r\n' }).errors[0].code, 'required');
    });

    test('newPi: first and last name, lab and email lose line breaks, and the result reports the stored name', () => {
      const res = run('projects.create', { title: 'X', newPi: { firstName: 'Ad\na', lastName: 'Love\r\nlace', organization: 'Bio\nLab', email: 'a@\nb.org' } });
      const stored = DB.row('SELECT name, type, organization, email FROM people WHERE id=?', [res.data.personId]);
      assert.deepEqual(stored, { name: 'Ada Lovelace', type: 'PI', organization: 'BioLab', email: 'a@b.org' });
      assert.deepEqual(res.data.person, { id: res.data.personId, name: stored.name, type: stored.type });
    });

    test('team role: a line break in a role is removed before it is matched against the Role list', () => {
      run('projects.addMember', { projectId: ids.liveProject, personId: ids.sam, role: 'Post\ndoc' });
      assert.equal(team(ids.liveProject)[1].role, 'Postdoc');
    });

    test('milestones: the title and the note (both single-line boxes in the dialog) lose line breaks', () => {
      const res = run('milestones.create', { projectId: ids.liveProject, name: 'Sta\nin', note: 'pro\r\ntocol' });
      assert.deepEqual([ms(res.id).name, ms(res.id).note], ['Stain', 'protocol']);
      run('milestones.update', { id: res.id, name: 'Re\nnamed', note: 'n\nn' });
      assert.deepEqual([ms(res.id).name, ms(res.id).note], ['Renamed', 'nn']);
    });

    test('a status typed with a line break is matched against its list without it', () => {
      assert.equal(run('projects.setStatus', { id: ids.liveProject, status: 'On-\nhold' }).message, 'Status updated to On-hold');
      const m = addMilestone(ids.liveProject, 'M');
      assert.equal(run('milestones.setStatus', { id: m, status: 'do\nne' }).message, 'Milestone marked done');
    });
  });

  describe('every refusal comes before any question', () => {
    test('a bad position for a new PI is refused, not asked about after a namesake title question', () => {
      const res = run('projects.create', { title: 'Live', newPi: { firstName: 'Zed', type: 'Wizard' } });
      assert.equal(res.confirm, undefined);
      assert.equal(res.errors[0].field, 'type');
      assert.equal(count("people WHERE name='Zed'"), 0);
    });

    test('a blank new PI name is refused before the namesake title question', () => {
      const res = run('projects.create', { title: 'Live', newPi: { organization: 'Lab' } });
      assert.equal(res.confirm, undefined);
      assert.equal(res.errors[0].code, 'required');
    });

    test('a bad status, grant or date is refused before the namesake title question', () => {
      for (const bad of [{ status: 'Nonsense' }, { grantId: 888 }, { startDate: '2026-05-02', endDate: '2026-05-01' }, { piId: 999 }]) {
        const res = run('projects.create', Object.assign({ title: 'Live' }, bad));
        assert.equal(res.confirm, undefined, JSON.stringify(bad));
        assert.ok(res.errors, JSON.stringify(bad));
      }
    });

    test('milestones.create makes every refusal before the archived-project question', () => {
      const gone = addPerson('Gone', { retired: true });
      const cases = [{ name: ' ' }, { name: 'M', status: 'weird' }, { name: 'M', ownerIds: [gone] }, { name: 'M', ownerIds: [999] }, { name: 'M', instrumentIds: [999] }];
      for (const c of cases) {
        const res = run('milestones.create', Object.assign({ projectId: ids.archivedProject }, c));
        assert.equal(res.confirm, undefined, JSON.stringify(c));
        assert.ok(res.errors, JSON.stringify(c));
      }
      assert.equal(run('milestones.create', { projectId: ids.archivedProject, name: 'Fine' }).confirm.code, 'archived-project');
    });
  });

  describe('one yes answers one question', () => {
    test('a namesake title AND a namesake new PI ask twice; one yes lets neither through', () => {
      const input = { title: 'Live', newPi: { firstName: 'Alice' } };
      const first = run('projects.create', input);
      assert.equal(first.confirm.code, 'duplicate-name');
      assert.match(first.confirm.message, /person named "Alice"/);
      const second = run('projects.create', input, { confirmed: ['duplicate-name'] });
      assert.equal(second.confirm.code, 'duplicate-name');
      assert.match(second.confirm.message, /project named "Live"/);
      assert.equal(count("projects WHERE title='Live'"), 1);
      assert.equal(count("people WHERE name='Alice'"), 1);
      assert.equal(run('projects.create', input, { confirmed: ['duplicate-name', 'duplicate-name'] }).ok, true);
      assert.deepEqual([count("projects WHERE title='Live'"), count("people WHERE name='Alice'")], [2, 2]);
    });

    test('a single yes covers a namesake PI when the title is new', () => {
      assert.equal(run('projects.create', { title: 'Brand New', newPi: { firstName: 'Alice' } }, { confirmed: ['duplicate-name'] }).ok, true);
    });
  });

  describe('ruling G9: the project code compares with Commands.fold, and only when it changes', () => {
    test('an accented capital counts as the same code: É-1 and é-1 clash', () => {
      addProject({ code: 'É-1' });
      const pid = addProject({ code: 'X-1' });
      assert.equal(run('projects.update', { id: pid, code: 'é-1' }).errors[0].code, 'duplicate-code');
    });

    test('two old projects that already share a code spelling both stay editable when the dialog sends their code back', () => {
      const a = addProject({ title: 'A', code: 'p-2x' });
      const b = addProject({ title: 'B', code: 'P-2X' });
      assert.equal(run('projects.update', { id: a, code: 'p-2x', notes: 'x' }).ok, true);
      assert.equal(run('projects.update', { id: b, code: 'P-2X', notes: 'x' }).ok, true);
      assert.equal(run('projects.update', { id: b, code: 'p-2X' }).ok, true, 'a recapitalisation of its own code is the same code');
      const c = addProject({ title: 'C', code: 'C-1' });
      assert.equal(run('projects.update', { id: c, code: 'P-2x' }).errors[0].code, 'duplicate-code');
    });
  });

  describe('projects.archive: ONE reference of any single kind makes it archive, never delete', () => {
    const kinds = {
      'a team row': (pid) => DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'')", [pid, ids.sam]),
      'an instrument link': (pid) => DB.run('INSERT INTO project_instruments (project_id, instrument_id) VALUES (?,?)', [pid, ids.scopeA]),
      'a milestone': (pid) => addMilestone(pid, 'M'),
      'a custom field': (pid) => DB.run("INSERT INTO kv (project_id, key, value) VALUES (?, 'k', 'v')", [pid]),
      'a booking': (pid) => DB.run("INSERT INTO meetings (project_id, title, date) VALUES (?, 'S', '2026-03-05')", [pid]),
      'a cancelled booking': (pid) => DB.run("INSERT INTO meetings (project_id, title, date, is_cancelled) VALUES (?, 'S', '2026-03-05', 1)", [pid]),
      'a service entry': (pid) => DB.run("INSERT INTO service_entries (project_id, description) VALUES (?, 'x')", [pid]),
      'a file': (pid) => DB.run("INSERT INTO files (project_id, name, kind) VALUES (?, 'a.pdf', 'upload')", [pid]),
      'an output': (pid) => DB.run("INSERT INTO project_outputs (project_id, type, title) VALUES (?, 'publication', 'Paper')", [pid])
    };
    for (const [label, add] of Object.entries(kinds)) {
      test(`${label} alone`, () => {
        const pid = addProject({ title: 'Bare', code: 'B-1', pi: null });
        assert.equal(run('projects.archive', { id: pid }).confirm.code, 'delete', 'with nothing at all it would be a delete');
        add(pid);
        assert.equal(run('projects.archive', { id: pid }).confirm.code, 'archive');
        assert.equal(run('projects.archive', { id: pid }, { confirmed: ['delete'] }).confirm.code, 'archive', 'a delete yes does not delete it');
        assert.ok(proj(pid));
        assert.equal(run('projects.archive', { id: pid }, { confirmed: ['archive'] }).data.outcome, 'archived');
        assert.ok(proj(pid));
      });
    }
  });

  describe('projects.archive: the delete branch removes every child row itself', () => {
    test('with the count faked to zero and foreign keys off, nothing is left pointing at the deleted project', () => {
      const empty = addProject({ title: 'Typo', code: 'T-9', pi: null });
      const other = addProject({ title: 'Bystander', code: 'T-8', pi: null });
      const seedAll = (pid) => {
        DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'')", [pid, ids.sam]);
        DB.run('INSERT INTO project_instruments (project_id, instrument_id) VALUES (?,?)', [pid, ids.scopeA]);
        const m = addMilestone(pid, 'M');
        DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m, ids.sam]);
        DB.run('INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (?,?)', [m, ids.scopeA]);
        DB.run("INSERT INTO kv (project_id, key, value) VALUES (?, 'k', 'v')", [pid]);
        DB.run("INSERT INTO files (project_id, name, kind, path) VALUES (?, 'a.pdf', 'upload', 'u/1')", [pid]);
        DB.run("INSERT INTO service_entries (project_id, description) VALUES (?, 'x')", [pid]);
        DB.run("INSERT INTO project_outputs (project_id, type, title) VALUES (?, 'publication', 'Paper')", [pid]);
        DB.run("INSERT INTO meetings (project_id, title, date) VALUES (?, 'S', '2026-03-05')", [pid]);
        return m;
      };
      const mine = seedAll(empty);
      seedAll(other);
      const real = DB.countProjectRefs;
      DB.countProjectRefs = () => Object.assign(real(empty), { total: 0 });
      DB.run('PRAGMA foreign_keys = OFF');
      try {
        const res = run('projects.archive', { id: empty }, { confirmed: ['delete'] });
        assert.equal(res.data.outcome, 'deleted');
        assert.deepEqual(res.data.uploadPaths, ['u/1']);
        for (const t of ['project_people', 'project_instruments', 'milestones', 'kv', 'files', 'service_entries', 'project_outputs', 'meetings']) {
          assert.equal(count(`${t} WHERE project_id=?`, [empty]), 0, t);
        }
        assert.deepEqual([owners(mine), msInsts(mine)], [[], []]);
        assert.equal(count('meetings'), 2, 'the booking itself is kept, only unlinked');
        assert.equal(DB.row("SELECT COUNT(*) AS c FROM meetings WHERE project_id IS NULL").c, 1);
        // the bystander is untouched
        for (const t of ['project_people', 'project_instruments', 'milestones', 'kv', 'files', 'service_entries', 'project_outputs', 'meetings']) {
          assert.equal(count(`${t} WHERE project_id=?`, [other]), 1, `bystander ${t}`);
        }
      } finally { DB.countProjectRefs = real; DB.run('PRAGMA foreign_keys = ON'); }
    });

    test('and it works with foreign keys ON, in an order the database accepts', () => {
      const empty = addProject({ title: 'Typo', code: 'T-9', pi: null });
      const real = DB.countProjectRefs;
      DB.countProjectRefs = () => Object.assign(real(empty), { total: 0 });
      try {
        const m = addMilestone(empty, 'M');
        DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m, ids.sam]);
        DB.run("INSERT INTO project_outputs (project_id, type, title) VALUES (?, 'publication', 'Paper')", [empty]);
        DB.run("INSERT INTO meetings (project_id, title, date) VALUES (?, 'S', '2026-03-05')", [empty]);
        assert.equal(run('projects.archive', { id: empty }, { confirmed: ['delete'] }).ok, true);
        assert.equal(proj(empty), null);
      } finally { DB.countProjectRefs = real; }
    });
  });

  describe('ruling P1 in old data: a PI named on the project but missing from the team', () => {
    test('adding that person writes the PI row (repairing the pair) and says so', () => {
      const pid = addProject({ title: 'Drifted', code: 'D-1', pi: ids.alice, piRole: null }); // pi_id set, no team row
      assert.deepEqual(team(pid), []);
      const res = run('projects.addMember', { projectId: pid, personId: ids.alice, role: 'Student' });
      assert.equal(res.message, "Alice is this project's PI, so they were added to the team as Principal Investigator");
      assert.deepEqual(team(pid), [{ person_id: ids.alice, role: 'Principal Investigator' }]);
      assert.equal(res.data.role, 'Principal Investigator');
    });

    test('the PI role itself is accepted for that person only; anyone else asking for it is still refused', () => {
      const pid = addProject({ title: 'Drifted', code: 'D-1', pi: ids.alice, piRole: null });
      assert.equal(run('projects.addMember', { projectId: pid, personId: ids.sam, role: 'Principal Investigator' }).errors[0].code, 'pi-role');
      assert.equal(run('projects.addMember', { projectId: pid, personId: ids.alice, role: 'Principal Investigator' }).ok, true);
    });
  });

  describe('the dialog words a missing choice itself, so the schema does not require it (G3)', () => {
    test('a missing person on addMember says "Please select a person"', () => {
      for (const input of [{ projectId: ids.liveProject }, { projectId: ids.liveProject, personId: 0 }]) {
        assert.deepEqual(run('projects.addMember', input).errors, [{ code: 'required', message: 'Please select a person', field: 'personId' }]);
      }
    });

    test('a missing title says what the dialog says, not the schema\'s generic words', () => {
      assert.deepEqual(run('projects.create', {}).errors, [{ code: 'required', message: 'Project title is required', field: 'title' }]);
      assert.deepEqual(run('milestones.create', { projectId: ids.liveProject }).errors, [{ code: 'required', message: 'Milestone title required', field: 'name' }]);
    });
  });

  describe('values that predate their list survive an edit of another field', () => {
    test('a stored funding or sample value stays allowed on edit, but cannot be newly chosen', () => {
      const pid = addProject({ title: 'Old', code: 'O-9', funding: 'Legacy Fund', sample: 'Legacy Sample' });
      assert.equal(run('projects.update', { id: pid, notes: 'x', funding: 'Legacy Fund', sample: 'Legacy Sample' }).ok, true);
      assert.equal(run('projects.update', { id: pid, notes: 'y' }).ok, true);
      assert.deepEqual([proj(pid).funding, proj(pid).sample], ['Legacy Fund', 'Legacy Sample']);
      const other = addProject({ title: 'New', code: 'N-9' });
      assert.equal(run('projects.update', { id: other, funding: 'Legacy Fund' }).errors[0].field, 'funding');
      assert.equal(run('projects.update', { id: other, sample: 'Legacy Sample' }).errors[0].field, 'sample');
    });

    test('a milestone cannot be given a blank status, and the status it already holds may be set again', () => {
      const m = addMilestone(ids.liveProject, 'M');
      assert.equal(run('milestones.update', { id: m, status: '' }).errors[0].code, 'required');
      assert.equal(ms(m).status, 'pending');
      DB.run("UPDATE milestones SET status='weird' WHERE id=?", [m]);
      assert.equal(run('milestones.setStatus', { id: m, status: 'weird' }).ok, true);
      const other = addMilestone(ids.liveProject, 'Other');
      assert.equal(run('milestones.setStatus', { id: other, status: 'weird' }).errors[0].code, 'invalid-value');
    });
  });

  describe('descriptions tell a caller what a call can do', () => {
    const desc = (n) => Commands.list().find((c) => c.name === n).description;
    test('projects.create mentions the namesake PI question; projects.update the role change; projects.archive what uploadPaths is for', () => {
      assert.match(desc('projects.create'), /same name as someone already registered/);
      assert.match(desc('projects.update'), /already on the team under another role has that role replaced by Principal Investigator/);
      assert.match(desc('projects.archive'), /data\.uploadPaths lists the stored names of any uploaded files/);
    });
  });
});

/* =========================================================================================== *
 * PARITY — the original save functions in app.js, run beside the commands.
 *
 * test/unit/helpers/app-harness.js exposes only archiveProject of these, and may not be edited, so
 * this file builds its own loader the same way: it reads js/app.js as text, adds one object literal
 * exposing the private functions just before the closing `})(window);`, and evaluates it. Each
 * parity test creates TWO projects (or milestones) that are identical in every way, drives the old
 * function on one with a fake dialog and the command on the other, and compares every row that
 * either touched — ignoring ids, codes (compared separately) and timestamps.
 *
 * Where a function has since been rewired to call the commands, running it beside them proves
 * nothing, so its test is skipped (and the skip says why) — the original is then gone.
 * =========================================================================================== */

const APP_SRC = fs.readFileSync(sourcePath('app'), 'utf8');
const FUNCS = ['ctx', 'generateProjectCode', 'npSave', 'epSave', 'setProjectStatus', 'archiveProject', 'restoreProject', 'duplicateProject', 'appPersonSave',
  'removeProjectPerson', 'appInstSave', 'removeProjectInstrument', 'msSave', 'msEditSave', 'openMilestoneStatusPicker', 'msDel'];

function functionSource(name) {
  const m = new RegExp(`\\n  (?:async )?function ${name}\\(`).exec(APP_SRC);
  if (!m) return null;
  const rest = APP_SRC.slice(m.index + 1);
  const end = rest.slice(10).search(/\n  (?:async )?function \w+\(|\n  \/\* -{5,}/);
  return end === -1 ? rest : rest.slice(0, end + 10);
}
// A function is "original" while it still writes the rows itself. Once it calls the command layer
// there is nothing left to compare the command with.
// "Original" means the old SQL is still in it — not that the new calls are absent, which would let a
// function rewired through some other wrapper (runCommand, runCommandLoop, …) pass for nothing.
const original = (name) => { const s = functionSource(name); return !!s && /DB\.(run|transaction|setProjectArchived)\(/.test(s); };
const parity = (label, fn) => {
  const fnName = label.split(' ')[0];
  test(`parity with ${label}`, { skip: original(fnName) ? false : `${fnName} in js/app.js already calls the commands` }, fn);
};

let legacy; // the booted old app: { I, toasts, confirms, setConfirm, use }

async function bootLegacy() {
  const stubs = installDomStubs({ search: '', store: {} });
  const sink = () => ({ innerHTML: '', textContent: '', className: '', style: {}, appendChild() {}, focus() {}, remove() {}, setAttribute() {}, removeAttribute() {}, querySelector: () => sink(), querySelectorAll: () => [] });
  const idEls = {};
  stubs.document.getElementById = (id) => (idEls[id] = idEls[id] || sink());
  installNoteSanitizerStubs();
  installFileReaderStub();
  globalThis.initSqlJs = require(path.join(REPO, 'libs', 'sql-asm.js'));
  const mods = ['commands', ...commandModules()];
  for (const n of ['consts', 'db', 'ui', ...mods, 'views', 'reports', 'exports']) new Function(fs.readFileSync(sourcePath(n), 'utf8'))();
  const marker = '\n})(window);';
  const idx = APP_SRC.lastIndexOf(marker);
  const have = FUNCS.filter((f) => f === 'ctx' || functionSource(f));
  new Function(APP_SRC.slice(0, idx) + `\n  global.__PROJ_INTERNALS__ = { ${have.join(', ')} };\n` + APP_SRC.slice(idx))();
  await globalThis.DB.boot();
  const toasts = []; const confirms = [];
  const UI = globalThis.UI;
  UI.confirmModal = (title, body, opts) => { confirms.push({ title, body, opts }); return Promise.resolve(true); };
  UI.toast = (m, k) => toasts.push({ kind: k || 'info', text: m });
  UI.closeDim = () => {};
  const use = (modal) => { UI.topModal = () => modal; };
  return { app: { Commands: globalThis.Commands, DB: globalThis.DB, CONST: globalThis.CONST, UI }, I: globalThis.__PROJ_INTERNALS__, toasts, confirms, use };
}

// A stand-in for an open dialog: only what the save functions read. `vals` maps element ids to
// text; `flags`, `owners`, `insts` are the chips switched on; `data` is the button's dataset.
function fakeDialog(vals, extra) {
  const e = extra || {};
  const el = (id) => ({ value: vals[id] === undefined ? '' : String(vals[id]), checked: false, classList: { add() {}, remove() {} } });
  return {
    querySelector(sel) {
      const m = sel.match(/^#([\w-]+)$/); if (m) return el(m[1]);
      const d = sel.match(/^\[data-act="([\w-]+)"\]$/); if (d) return { dataset: (e.data || {})[d[1]] || {} };
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-flag].on') return (e.flags || []).map((f) => ({ dataset: { flag: f } }));
      if (sel === '[data-owner].on') return (e.owners || []).map((o) => ({ dataset: { owner: String(o) } }));
      if (sel === '[data-inst].on') return (e.insts || []).map((o) => ({ dataset: { inst: String(o) } }));
      return [];
    },
    closest() { return {}; }
  };
}

// Everything a project is, minus what legitimately differs between two copies of it.
function snapProject(pid) {
  const p = DB.row('SELECT * FROM projects WHERE id=?', [pid]);
  if (!p) return null;
  for (const k of ['id', 'code', 'created_at', 'updated_at', 'archived_at']) delete p[k];
  return {
    project: p,
    team: DB.rows('SELECT person_id, role FROM project_people WHERE project_id=? ORDER BY person_id', [pid]),
    instruments: insts(pid),
    kv: DB.rows('SELECT key, value FROM kv WHERE project_id=? ORDER BY key', [pid]),
    files: count('files WHERE project_id=?', [pid]), entries: count('service_entries WHERE project_id=?', [pid]), outputs: count('project_outputs WHERE project_id=?', [pid]),
    milestones: DB.rows('SELECT id, name, due_date, status, note FROM milestones WHERE project_id=? ORDER BY id', [pid]).map((m) => ({
      name: m.name, due: m.due_date, status: m.status, note: m.note, owners: owners(m.id), instruments: msInsts(m.id)
    }))
  };
}
function snapMilestone(mid) {
  const m = ms(mid);
  if (!m) return null;
  return { name: m.name, due: m.due_date, status: m.status, note: m.note, owners: owners(mid), instruments: msInsts(mid) };
}
const snapPerson = (id) => { const p = DB.row('SELECT * FROM people WHERE id=?', [id]); if (p) { delete p.id; delete p.created_at; } return p; };
const lastToast = () => legacy.toasts[legacy.toasts.length - 1].text;
const NOW_REAL = () => new Date();

describe('parity with the original app.js save functions', () => {
  let I; let people; let grant;
  before(async () => {
    legacy = await bootLegacy();
    ({ Commands, DB, CONST } = legacy.app);
    I = legacy.I;
  });
  beforeEach(() => {
    wipe();
    legacy.toasts.length = 0; legacy.confirms.length = 0; I.ctx.project = null;
    ids = seedFixture(DB);
    people = { alice: ids.alice, sam: ids.sam };
    grant = addGrant('R01');
  });

  // Two projects identical in everything but code and id.
  function twins(o) {
    const base = Object.assign({ title: 'Twin', status: 'Active', priority: 'High', pi: people.alice, flags: 'Blocked', tags: 't', notes: 'n', modality: 'SEM', funding: 'NIH', sample: 'Cells', start: '2026-02-01', end: '2026-08-01' }, o);
    const a = addProject(Object.assign({ code: 'TWIN-A' }, base));
    const b = addProject(Object.assign({ code: 'TWIN-B' }, base));
    for (const x of [a, b]) {
      DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Postdoc')", [x, people.sam]);
      DB.run('INSERT INTO project_instruments (project_id, instrument_id) VALUES (?,?)', [x, ids.scopeA]);
    }
    return [a, b];
  }

  parity('npSave (a full project with a chosen PI)', () => {
    const expected = I.generateProjectCode();
    legacy.use(fakeDialog({
      'np-title': 'Full', 'np-pi': people.alice, 'np-status': 'Active', 'np-priority': 'High', 'np-modality': 'Confocal', 'np-funding': 'NIH', 'np-sample': 'Tissue',
      'np-grant': grant, 'np-start': '2026-03-01', 'np-end': '2026-09-01', 'np-tags': 'a, b', 'np-notes': 'scope'
    }, { flags: ['At-risk', 'Needs-review'] }));
    I.npSave();
    const old = DB.row("SELECT id, code FROM projects WHERE title='Full'");
    assert.equal(old.code, expected);
    assert.equal(lastToast(), 'Project created successfully');

    const next = I.generateProjectCode();
    const res = run('projects.create', {
      title: 'Full', piId: people.alice, status: 'Active', priority: 'High', modality: 'Confocal', funding: 'NIH', sample: 'Tissue', grantId: grant,
      startDate: '2026-03-01', endDate: '2026-09-01', tags: 'a, b', notes: 'scope', flags: ['At-risk', 'Needs-review']
    }, { confirmed: ['duplicate-name'], now: NOW_REAL() });
    assert.equal(res.data.code, next, 'the command generates the very code generateProjectCode would');
    assert.equal(res.message, lastToast());
    assert.deepEqual(snapProject(res.id), snapProject(old.id));
  });

  parity('npSave (a new person registered inline)', () => {
    legacy.use(fakeDialog({ 'np-title': 'Inline', 'np-status': 'Initiated', 'np-priority': 'Medium', 'np-p-first': 'Elena', 'np-p-last': 'Rostova', 'np-p-type': 'PI', 'np-p-org': 'Bio Lab', 'np-p-email': 'e@x.org' }));
    I.npSave();
    const old = DB.row("SELECT id, pi_id FROM projects WHERE title='Inline'");
    assert.match(legacy.toasts.map((t) => t.text).join('|'), /Registered Elena Rostova \(PI\)/);

    const res = run('projects.create', { title: 'Inline', newPi: { firstName: 'Elena', lastName: 'Rostova', type: 'PI', organization: 'Bio Lab', email: 'e@x.org' } }, { confirmed: ['duplicate-name', 'duplicate-name'], now: NOW_REAL() });
    assert.equal(res.ok, true);
    assert.deepEqual(snapPerson(res.data.personId), snapPerson(old.pi_id));
    assert.notEqual(res.data.personId, old.pi_id);
    assert.deepEqual(snapProject(res.id).team.map((t) => t.role), snapProject(old.id).team.map((t) => t.role));
    assert.equal(res.data.person.name, 'Elena Rostova');
  });

  parity('npSave (only a title, the dialog\'s defaults)', () => {
    legacy.use(fakeDialog({ 'np-title': 'Plain', 'np-status': 'Initiated', 'np-priority': 'Medium' }));
    I.npSave();
    const old = DB.row("SELECT id FROM projects WHERE title='Plain'").id;
    const res = run('projects.create', { title: 'Plain' }, { confirmed: ['duplicate-name'], now: NOW_REAL() });
    assert.deepEqual(snapProject(res.id), snapProject(old));
  });

  const EDIT_ALL = { 'ep-title': 'Renamed', 'ep-code': 'KEEP-IT', 'ep-status': 'Completed', 'ep-priority': 'Low', 'ep-modality': 'TEM', 'ep-funding': 'DOE', 'ep-sample': 'Tissue', 'ep-start': '2026-01-01', 'ep-end': '2026-12-31', 'ep-tags': 'x, y', 'ep-notes': 'edited' };
  const editInput = (extra) => Object.assign({ title: 'Renamed', code: 'KEEP-IT-B', status: 'Completed', priority: 'Low', modality: 'TEM', funding: 'DOE', sample: 'Tissue', flags: ['At-risk'], startDate: '2026-01-01', endDate: '2026-12-31', tags: 'x, y', notes: 'edited' }, extra);

  parity('epSave (every field, PI kept)', () => {
    const [a, b] = twins();
    legacy.use(fakeDialog(Object.assign({}, EDIT_ALL, { 'ep-pi': people.alice, 'ep-grant': grant, 'ep-code': 'KEEP-IT-A' }), { flags: ['At-risk'] }));
    I.epSave(String(a));
    assert.equal(lastToast(), 'Project updated');
    const res = run('projects.update', Object.assign({ id: b, piId: people.alice, grantId: grant }, editInput()), { confirmed: ['duplicate-name'] });
    assert.equal(res.message, 'Project updated');
    assert.deepEqual(snapProject(b), snapProject(a));
    assert.equal(proj(b).code.replace(/-B$/, ''), proj(a).code.replace(/-A$/, ''));
  });

  parity('epSave (PI changed to an existing member; the old PI\'s entry goes, the member becomes PI)', () => {
    const [a, b] = twins();
    legacy.use(fakeDialog(Object.assign({}, EDIT_ALL, { 'ep-pi': people.sam, 'ep-code': 'KEEP-IT-A' }), { flags: ['At-risk'] }));
    I.epSave(String(a));
    run('projects.update', Object.assign({ id: b, piId: people.sam }, editInput()), { confirmed: ['duplicate-name'] });
    assert.deepEqual(snapProject(b), snapProject(a));
    assert.deepEqual(team(b), [{ person_id: people.sam, role: 'Principal Investigator' }]);
  });

  parity('epSave (PI cleared)', () => {
    const [a, b] = twins();
    legacy.use(fakeDialog(Object.assign({}, EDIT_ALL, { 'ep-pi': '', 'ep-code': 'KEEP-IT-A' }), { flags: ['At-risk'] }));
    I.epSave(String(a));
    run('projects.update', Object.assign({ id: b, piId: null }, editInput()), { confirmed: ['duplicate-name'] });
    assert.deepEqual(snapProject(b), snapProject(a));
    assert.equal(proj(b).pi_id, null);
  });

  parity('epSave (a blank code is replaced by the next generated one)', () => {
    const [a, b] = twins();
    legacy.use(fakeDialog(Object.assign({}, EDIT_ALL, { 'ep-pi': people.alice, 'ep-code': '  ' }), { flags: ['At-risk'] }));
    I.epSave(String(a));
    const oldCode = proj(a).code;
    assert.match(oldCode, /^PRJ-\d{4}-001$/);
    const expected = I.generateProjectCode();
    run('projects.update', Object.assign({ id: b, piId: people.alice }, editInput({ code: '  ' })), { confirmed: ['duplicate-name'], now: NOW_REAL() });
    assert.equal(proj(b).code, expected);
    assert.equal(expected, oldCode.replace(/001$/, '002'));
    assert.deepEqual(snapProject(b), snapProject(a));
  });

  parity('setProjectStatus', () => {
    const [a, b] = twins();
    I.ctx.project = a;
    I.setProjectStatus('On-hold');
    const res = run('projects.setStatus', { id: b, status: 'On-hold' });
    assert.equal(res.message, lastToast());
    assert.deepEqual(snapProject(b), snapProject(a));
  });

  parity('archiveProject (a project with history: same question, same answer)', async () => {
    const [a, b] = twins();
    DB.run("INSERT INTO meetings (project_id, title, date, total_cost) VALUES (?, 'S', '2026-03-05', 80)", [a]);
    DB.run("INSERT INTO meetings (project_id, title, date, total_cost) VALUES (?, 'S', '2026-03-05', 80)", [b]);
    I.ctx.project = a;
    await I.archiveProject();
    const asked = legacy.confirms[0];
    const res = run('projects.archive', { id: b });
    assert.equal(res.confirm.title, asked.title);
    assert.equal(res.confirm.message, asked.body);
    assert.equal(res.confirm.confirmText, asked.opts.confirmText);
    assert.equal(!!res.confirm.danger, !!asked.opts.danger);
    const done = run('projects.archive', { id: b }, { confirmed: ['archive'] });
    assert.equal(done.message, lastToast());
    assert.deepEqual(snapProject(b), snapProject(a));
    assert.equal(proj(b).is_archived, 1);
  });

  parity('archiveProject (a project nothing refers to: same question, same deletion)', async () => {
    const a = addProject({ title: 'Typo', code: 'T-A' }); const b = addProject({ title: 'Typo', code: 'T-B' });
    I.ctx.project = a;
    await I.archiveProject();
    const asked = legacy.confirms[0];
    const res = run('projects.archive', { id: b });
    assert.deepEqual([res.confirm.title, res.confirm.message, res.confirm.confirmText, res.confirm.danger], [asked.title, asked.body, asked.opts.confirmText, asked.opts.danger]);
    const done = run('projects.archive', { id: b }, { confirmed: ['delete'] });
    assert.equal(done.message, lastToast());
    assert.deepEqual([proj(a), proj(b)], [null, null]);
  });

  parity('restoreProject', () => {
    const [a, b] = twins({ archived: true });
    I.restoreProject(String(a));
    const res = run('projects.restore', { id: b });
    assert.equal(res.message, lastToast());
    assert.deepEqual(snapProject(b), snapProject(a));
    assert.equal(proj(b).is_archived, 0);
  });

  parity('duplicateProject (a project whose assignees are all active)', async () => {
    const [src] = twins();
    const m1 = addMilestone(src, 'Stain', { due: '2026-02-01', status: 'done', note: 'protocol' });
    const m2 = addMilestone(src, 'Image', { due: '2026-03-01', status: 'in-progress' });
    DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m1, people.alice]);
    DB.run('INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (?,?)', [m2, ids.scopeA]);
    DB.run("INSERT INTO kv (project_id, key, value) VALUES (?, 'Grid', 'C-flat')", [src]);
    DB.run('UPDATE projects SET grant_id=? WHERE id=?', [grant, src]);

    await I.duplicateProject(String(src));
    const asked = legacy.confirms[0];
    const oldCopy = DB.row("SELECT id, code FROM projects WHERE title='Twin (Copy)'");
    const expected = I.generateProjectCode();

    const res = run('projects.duplicate', { id: src }, { now: NOW_REAL() });
    assert.equal(res.confirm.title, asked.title);
    assert.equal(res.confirm.message, asked.body);
    const done = run('projects.duplicate', { id: src }, { confirmed: ['duplicate-project', 'duplicate-name'], now: NOW_REAL() });
    assert.equal(done.data.code, expected);
    assert.equal(done.message, lastToast());
    assert.deepEqual(snapProject(done.id), snapProject(oldCopy.id));
    assert.equal(snapProject(done.id).milestones.length, 2);
  });

  parity('appPersonSave', () => {
    const [a, b] = twins();
    const lone = addPerson('Lone');
    legacy.use(fakeDialog({ 'app-person-id': lone, 'app-person-role': 'Student' }, { data: { 'app-person-save': { projectId: String(a) } } }));
    I.appPersonSave();
    const res = run('projects.addMember', { projectId: b, personId: lone, role: 'Student' });
    assert.equal(res.message, lastToast());
    assert.deepEqual(snapProject(b), snapProject(a));
  });

  parity('removeProjectPerson (a member who is not the PI)', () => {
    const [a, b] = twins();
    I.ctx.project = a;
    I.removeProjectPerson(String(people.sam));
    const res = run('projects.removeMember', { projectId: b, personId: people.sam });
    assert.equal(res.message, lastToast());
    assert.deepEqual(snapProject(b), snapProject(a));
  });

  parity('appInstSave', () => {
    const [a, b] = twins();
    legacy.use(fakeDialog({ 'app-inst-id': ids.prepB }, { data: { 'app-inst-save': { projectId: String(a) } } }));
    I.appInstSave();
    const res = run('projects.addInstrument', { projectId: b, instrumentId: ids.prepB });
    assert.equal(res.message, lastToast());
    assert.deepEqual(snapProject(b), snapProject(a));
  });

  parity('removeProjectInstrument', () => {
    const [a, b] = twins();
    I.ctx.project = a;
    I.removeProjectInstrument(String(ids.scopeA));
    const res = run('projects.removeInstrument', { projectId: b, instrumentId: ids.scopeA });
    assert.equal(res.message, lastToast());
    assert.deepEqual(snapProject(b), snapProject(a));
  });

  parity('msSave', () => {
    const [a, b] = twins();
    legacy.use(fakeDialog({ 'ms-name': 'Stain', 'ms-due': '2026-05-01', 'ms-status': 'in-progress', 'ms-note': 'protocol' }, { owners: [people.alice, people.sam], insts: [ids.scopeA], data: { 'ms-save': { projectId: String(a) } } }));
    I.msSave();
    const res = run('milestones.create', { projectId: b, name: 'Stain', dueDate: '2026-05-01', status: 'in-progress', note: 'protocol', ownerIds: [people.alice, people.sam], instrumentIds: [ids.scopeA] });
    assert.equal(res.message, lastToast());
    assert.deepEqual(snapProject(b), snapProject(a));
    assert.equal(snapProject(b).milestones.length, 1);
  });

  parity('msEditSave', () => {
    const [a, b] = twins();
    const ma = addMilestone(a, 'Stain', { due: '2026-05-01', status: 'pending', note: 'old' });
    const mb = addMilestone(b, 'Stain', { due: '2026-05-01', status: 'pending', note: 'old' });
    for (const m of [ma, mb]) {
      DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m, people.alice]);
      DB.run('INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (?,?)', [m, ids.scopeA]);
    }
    legacy.use(fakeDialog({ 'mse-name': 'Renamed', 'mse-due': '', 'mse-status': 'done', 'mse-note': 'new' }, { owners: [people.sam], insts: [ids.prepB] }));
    I.msEditSave(String(ma));
    const res = run('milestones.update', { id: mb, name: 'Renamed', dueDate: '', status: 'done', note: 'new', ownerIds: [people.sam], instrumentIds: [ids.prepB] });
    assert.equal(res.message, lastToast());
    assert.deepEqual(snapMilestone(mb), snapMilestone(ma));
    assert.deepEqual(snapMilestone(mb).owners, [people.sam]);
  });

  parity('msEditSave (a retired owner who stays ticked is kept by both)', () => {
    const [a, b] = twins();
    const gone = addPerson('Gone');
    const ma = addMilestone(a, 'M'); const mb = addMilestone(b, 'M');
    for (const m of [ma, mb]) DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m, gone]);
    retire('people', gone);
    legacy.use(fakeDialog({ 'mse-name': 'M', 'mse-status': 'pending' }, { owners: [gone] }));
    I.msEditSave(String(ma));
    run('milestones.update', { id: mb, ownerIds: [gone] });
    assert.deepEqual(snapMilestone(mb), snapMilestone(ma));
    assert.deepEqual(owners(mb), [gone]);
  });

  parity('openMilestoneStatusPicker (the write behind a status button)', () => {
    const [a, b] = twins();
    const ma = addMilestone(a, 'M'); const mb = addMilestone(b, 'M');
    let click;
    legacy.app.UI.openModal = (html, onMount) => {
      const buttons = CONST.MS_STATUS.map((s) => ({ dataset: { status: s }, onclick: null }));
      onMount({ querySelectorAll: (sel) => (sel === '.ms-status-choice' ? buttons : []) }, {});
      click = (status) => buttons.find((x) => x.dataset.status === status).onclick();
    };
    I.openMilestoneStatusPicker(String(ma));
    click('in-progress');
    const res = run('milestones.setStatus', { id: mb, status: 'in-progress' });
    assert.equal(res.message, lastToast());
    assert.deepEqual(snapMilestone(mb), snapMilestone(ma));
  });

  parity('msDel', async () => {
    const [a, b] = twins();
    const ma = addMilestone(a, 'Doomed'); const mb = addMilestone(b, 'Doomed');
    for (const m of [ma, mb]) {
      DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m, people.alice]);
      DB.run('INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (?,?)', [m, ids.scopeA]);
    }
    await I.msDel(String(ma));
    const asked = legacy.confirms[0];
    const res = run('milestones.delete', { id: mb });
    assert.deepEqual([res.confirm.title, res.confirm.message, res.confirm.confirmText, res.confirm.danger], [asked.title, asked.body, asked.opts.confirmText, asked.opts.danger]);
    const done = run('milestones.delete', { id: mb }, { confirmed: ['delete'] });
    assert.equal(done.message, lastToast());
    assert.deepEqual([snapMilestone(ma), snapMilestone(mb)], [null, null]);
    assert.deepEqual(snapProject(b), snapProject(a));
  });
});
