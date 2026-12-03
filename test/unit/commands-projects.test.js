/* commands-projects.test.js — the Projects and Milestones commands (js/commands-projects.js).
 *
 * Each test states a rule an outside caller must not be able to get around. The dialogs in app.js
 * call these same commands, so a rule proven here holds for a person clicking Save and for an AI
 * sending JSON alike.
 *
 * Tests named "ruling Xn: ..." pin behaviour that deliberately differs from the dialog as it was
 * (docs/plans/1.14.0-command-layer/rulings.md). The dialogs' half — that they hand these commands
 * the right fields — is test/browser/commands-projects.spec.js.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { freshCommands, withAdmin } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');

let Commands; let DB; let CONST; let ids;
// Creating, archiving, restoring and duplicating a project need Admin Mode (owner's ruling A1); editing one does not.
// withAdmin() turns it on for the first group only, so the open commands run exactly as a person without Admin Mode would.
const run = (name, input, ctx) => Commands.run(name, input, withAdmin(name, ctx));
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
      const res = run('projects.create', { title: 'X', newPi: { lastName: 'Cohen', email: 'pi@x.org' } });
      assert.deepEqual(DB.row('SELECT name, type FROM people WHERE id=?', [res.data.personId]), { name: 'Cohen', type: 'PI' });
    });

    test('newPi: no name at all is refused, a position not on the list is refused', () => {
      assert.deepEqual(run('projects.create', { title: 'X', newPi: { organization: 'Lab', email: 'pi@x.org' } }).errors, [{ code: 'required', message: 'Name required', field: 'newPi.firstName' }]);
      assert.equal(run('projects.create', { title: 'X', newPi: { firstName: 'A', type: 'Wizard', email: 'pi@x.org' } }).errors[0].field, 'type');
    assert.equal(count("people WHERE name='A'"), 0);
    });

    test('piId and newPi together are refused: the caller must say which one is the PI', () => {
      const res = run('projects.create', { title: 'X', piId: ids.alice, newPi: { firstName: 'Zed', email: 'pi@x.org' } });
      assert.equal(res.errors[0].code, 'pi-conflict');
      assert.equal(count("people WHERE name='Zed'"), 0);
    });

    test('a refused create leaves no stray person behind', () => {
      const people = count('people');
      assert.equal(run('projects.create', { title: 'X', grantId: 888, newPi: { firstName: 'Zed', email: 'pi@x.org' } }).ok, false);
      assert.equal(run('projects.create', { title: 'X', endDate: '2020-01-01', startDate: '2021-01-01', newPi: { firstName: 'Zed', email: 'pi@x.org' } }).ok, false);
      assert.equal(count('people'), people);
    });

    test('ruling G9: a project with the same title asks first, ignoring case and spaces; confirmed, it is created', () => {
      const res = run('projects.create', { title: '  live ' });
      assert.equal(res.confirm.code, 'duplicate-name');
      assert.equal(res.confirm.message, 'There is already a project named "Live". Continue anyway?');
      assert.equal(count("projects WHERE LOWER(title)='live'"), 1);
      assert.equal(run('projects.create', { title: 'live' }, { confirmed: ['duplicate-name'] }).ok, true);
      assert.equal(count("projects WHERE LOWER(title)='live'"), 2);
    });

    test('ruling G9: a new PI who shares a name with someone asks first (the People rule, applied here); confirmed, both are created', () => {
      const res = run('projects.create', { title: 'Fresh', newPi: { firstName: 'alice', email: 'pi@x.org' } });
      assert.equal(res.confirm.code, 'duplicate-name');
      assert.equal(res.confirm.message, 'There is already a person named "Alice" (Bio Lab). Continue anyway?');
      assert.equal(count("projects WHERE title='Fresh'"), 0);
      assert.equal(count("people WHERE LOWER(name)='alice'"), 1);
      assert.equal(run('projects.create', { title: 'Fresh', newPi: { firstName: 'alice', email: 'pi@x.org' } }, { confirmed: ['duplicate-name'] }).ok, true);
      assert.equal(count("people WHERE LOWER(name)='alice'"), 2);
    });

    test('a dry run stores nothing — no project, no person, no team row, no log line', () => {
      const before = [count('projects'), count('people'), count('project_people'), count('change_log')];
      const res = run('projects.create', { title: 'Ghost', newPi: { firstName: 'Zed', email: 'pi@x.org' } }, { dryRun: true });
      assert.equal(res.dryRun, true);
      assert.equal(res.id, undefined, "a dry run withholds the id: nothing holds it");
      assert.deepEqual([count('projects'), count('people'), count('project_people'), count('change_log')], before);
    });
  });

  /* =========================================================================================== */
  test('a new PI typed into New Project is logged on their own line, and blanked from the log if they are later deleted', () => {
      const made = run('projects.create', { title: 'With New PI', newPi: { firstName: 'Zed', lastName: 'Private', email: 'zed.secret@private.org' } });
      assert.equal(made.ok, true, JSON.stringify(made));
      const personId = made.data.person.id;
      const log = () => DB.rows('SELECT command, entity, entity_id, input FROM change_log ORDER BY id');
      const lines = log().filter((r) => r.input.includes('zed.secret@private.org'));
      assert.deepEqual(lines.map((r) => [r.command, r.entity, r.entity_id]), [['people.create', 'people', personId]], 'typed once, under the person');
      assert.equal(JSON.parse(log().find((r) => r.command === 'projects.create').input).piId, personId, 'the project line records who the PI became');
      run('projects.update', { id: made.id, piId: null });
      assert.equal(run('people.retire', { id: personId }, { confirmed: ['delete'] }).data.outcome, 'deleted');
      assert.equal(log().some((r) => r.input.includes('zed.secret@private.org')), false, 'nothing typed about them survives in the log');
  });

  describe('projects.update', () => {
    let pid; let sam;
    beforeEach(() => {
      sam = ids.sam;
      pid = addProject({ title: 'Edit Me', code: 'E-1', status: 'Active', priority: 'High', pi: ids.alice, start: '2026-02-01', end: '2026-08-01', flags: 'Blocked', tags: 't', notes: 'n', modality: 'SEM', funding: 'NIH', sample: 'Cells' });
    });

    test('values the Edit Project form cannot show are accepted back unchanged: an odd priority, a blank priority, an unknown flag, a grant that no longer exists, a status of Other', () => {
      // Sent exactly as the dialog sends them when only the tags were edited.
      const resend = (id, extra) => { const p = proj(id); return run('projects.update', Object.assign({ id, title: p.title, code: p.code, status: p.status, priority: p.priority, piId: p.pi_id, modality: p.modality, funding: p.funding, sample: p.sample, grantId: p.grant_id, flags: (p.flags || '').split(',').filter(Boolean), tags: 'only-tags', notes: p.notes }, extra)); };
      const odd = addProject({ title: 'Odd', code: 'ODD-1', priority: 'Urgent', status: 'Other', flags: 'Blocked,Legacy-flag', grant: 9999 });
      assert.equal(resend(odd).ok, true);
      let p = proj(odd);
      assert.deepEqual([p.priority, p.status, p.flags, p.grant_id, p.tags], ['Urgent', 'Other', 'Blocked,Legacy-flag', 9999, 'only-tags']);
      const blank = addProject({ title: 'Blank', code: 'BLK-1' });
      DB.run("UPDATE projects SET priority='' WHERE id=?", [blank]); // the fixture helper turns a blank into Medium
      assert.equal(resend(blank).ok, true);
      assert.equal(proj(blank).priority, '');
      // The allowance is for the stored value only: nothing new off the list is accepted.
      assert.equal(resend(odd, { priority: 'Critical' }).errors[0].field, 'priority');
      assert.equal(resend(odd, { status: 'Elsewhere' }).errors[0].field, 'status');
      assert.equal(resend(odd, { flags: ['Another-legacy'] }).errors[0].field, 'flags[0]');
      assert.equal(resend(odd, { grantId: 8888 }).errors[0].field, 'grantId');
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
      assert.deepEqual([res.confirm.code, res.confirm.title, res.confirm.confirmText], ['duplicate-project', 'Duplicate Project', 'Duplicate']);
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
      const res = run('projects.removeMember', { projectId: ids.liveProject, personId: ids.sam }, { confirmed: ['remove'] });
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
    assert.equal(run('projects.removeMember', { projectId: ids.liveProject, personId: ids.alice }, { confirmed: ['remove'] }).ok, true, 'the old PI is an ordinary member now');
    });

    test('someone not on the team is refused rather than reported as removed', () => {
      const lone = addPerson('Lone');
      assert.deepEqual(run('projects.removeMember', { projectId: ids.liveProject, personId: lone }).errors, [{ code: 'not-member', message: "Lone is not on this project's team", field: 'personId' }]);
      assert.equal(run('projects.removeMember', { projectId: 999, personId: ids.sam }).errors[0].code, 'not-found');
      assert.equal(run('projects.removeMember', { projectId: ids.liveProject, personId: 999 }).errors[0].code, 'not-found');
    });

    test('a retired member can be removed, and an archived project is not asked', () => {
      retire('people', ids.sam);
      assert.equal(run('projects.removeMember', { projectId: ids.liveProject, personId: ids.sam }, { confirmed: ['remove'] }).ok, true);
      assert.equal(run('projects.removeMember', { projectId: ids.archivedProject, personId: ids.alice }).errors[0].code, 'is-pi');
    });

    test('a dry run removes nothing, and without the yes it reports the question it would ask', () => {
      const asked = run('projects.removeMember', { projectId: ids.liveProject, personId: ids.sam }, { dryRun: true });
      assert.equal(asked.ok, false);
      assert.equal(asked.confirm.code, 'remove');
      run('projects.removeMember', { projectId: ids.liveProject, personId: ids.sam }, { confirmed: ['remove'], dryRun: true });
      assert.equal(count('project_people WHERE project_id=?', [ids.liveProject]), 2);
    });

    test('it first asks, as a danger confirmation naming the person; unconfirmed, nothing is removed', () => {
      const res = run('projects.removeMember', { projectId: ids.liveProject, personId: ids.sam });
      assert.deepEqual([res.ok, res.confirm.code, res.confirm.title, res.confirm.confirmText, res.confirm.danger],
        [false, 'remove', 'Remove Team Member', 'Remove', true]);
      assert.equal(res.confirm.message, "Remove Sam from this project's team? Their milestones and bookings are not affected.");
      assert.deepEqual(team(ids.liveProject).map((t) => t.person_id), [ids.alice, ids.sam]);
      // A different code does not answer it; the right one does, and removes exactly this person.
      assert.equal(run('projects.removeMember', { projectId: ids.liveProject, personId: ids.sam }, { confirmed: ['delete'] }).confirm.code, 'remove');
      assert.equal(run('projects.removeMember', { projectId: ids.liveProject, personId: ids.sam }, { confirmed: ['remove'] }).ok, true);
      assert.deepEqual(team(ids.liveProject).map((t) => t.person_id), [ids.alice]);
    });

    test('a refusal comes before the question: the PI and a non-member are told no, not asked', () => {
      assert.equal(run('projects.removeMember', { projectId: ids.liveProject, personId: ids.alice }).errors[0].code, 'is-pi');
      assert.equal(run('projects.removeMember', { projectId: ids.liveProject, personId: addPerson('Lone') }).errors[0].code, 'not-member');
    });

    test('an outside caller is asked too: the person is put the same question; a no, or nobody to ask, removes nothing; a dry run reports it', async () => {
      const input = { projectId: ids.liveProject, personId: ids.sam };
      const asked = [];
      const declined = await Commands.runExternal('projects.removeMember', input, {}, { approve: async (c) => { asked.push(c); return false; } });
      assert.equal(declined.errors[0].code, 'declined');
      assert.deepEqual(asked.map((c) => [c.title, c.danger]), [['Remove Team Member', true]]);
      assert.equal((await Commands.runExternal('projects.removeMember', input, {}, {})).errors[0].code, 'approval-unavailable');
      const dry = await Commands.runExternal('projects.removeMember', input, { dryRun: true }, {});
      assert.deepEqual(dry.wouldAsk.map((c) => c.code), ['remove']);
      assert.deepEqual(team(ids.liveProject).map((t) => t.person_id), [ids.alice, ids.sam]);
      assert.equal((await Commands.runExternal('projects.removeMember', input, {}, { approve: async () => true })).ok, true);
      assert.deepEqual(team(ids.liveProject).map((t) => t.person_id), [ids.alice]);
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
      const res = run('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: ids.scopeA }, { confirmed: ['remove'] });
      assert.equal(res.message, 'Instrument unassigned');
      assert.deepEqual(insts(ids.liveProject), []);
      assert.deepEqual(msInsts(m), [ids.scopeA]);
      assert.deepEqual(run('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: ids.prepB }).errors, [{ code: 'not-linked', message: 'Prep B is not assigned to this project', field: 'instrumentId' }]);
      assert.equal(run('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: 999 }).errors[0].code, 'not-found');
    });

    test('a retired instrument can be unassigned, and a dry run changes nothing', () => {
      retire('instruments', ids.scopeA);
      run('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: ids.scopeA }, { confirmed: ['remove'], dryRun: true });
      assert.deepEqual(insts(ids.liveProject), [ids.scopeA]);
      assert.equal(run('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: ids.scopeA }, { confirmed: ['remove'] }).ok, true);
    });

    test('it first asks, as a danger confirmation naming the instrument; unconfirmed, nothing is removed, and a dry run reports the question', () => {
      const res = run('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: ids.scopeA });
      assert.deepEqual([res.ok, res.confirm.code, res.confirm.title, res.confirm.confirmText, res.confirm.danger],
        [false, 'remove', 'Remove Instrument', 'Remove', true]);
      assert.equal(res.confirm.message, 'Remove Scope A from this project? Milestones that mention it and past bookings are not affected.');
      assert.deepEqual(insts(ids.liveProject), [ids.scopeA]);
      assert.equal(run('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: ids.scopeA }, { dryRun: true }).confirm.code, 'remove');
      assert.deepEqual(insts(ids.liveProject), [ids.scopeA]);
    });

    test('an outside caller is asked too: a no removes nothing, a dry run reports the question, a yes removes it', async () => {
      const input = { projectId: ids.liveProject, instrumentId: ids.scopeA };
      const asked = [];
      const declined = await Commands.runExternal('projects.removeInstrument', input, {}, { approve: async (c) => { asked.push(c); return false; } });
      assert.equal(declined.errors[0].code, 'declined');
      assert.deepEqual(asked.map((c) => [c.title, c.danger]), [['Remove Instrument', true]]);
      const dry = await Commands.runExternal('projects.removeInstrument', input, { dryRun: true }, {});
      assert.deepEqual(dry.wouldAsk.map((c) => c.code), ['remove']);
      assert.deepEqual(insts(ids.liveProject), [ids.scopeA]);
      assert.equal((await Commands.runExternal('projects.removeInstrument', input, {}, { approve: async () => true })).ok, true);
      assert.deepEqual(insts(ids.liveProject), []);
    });

    test('a refusal comes before the question: an instrument that is not linked is told no, not asked', () => {
      assert.equal(run('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: ids.prepB }).errors[0].code, 'not-linked');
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

    test('a stored status outside pending / in-progress / done, or blank, is accepted back unchanged; nothing else off the list is', () => {
      const odd = addMilestone(ids.liveProject, 'Odd Status', { status: 'blocked' });
      const blank = addMilestone(ids.liveProject, 'Blank Status', { status: '' });
      assert.equal(run('milestones.update', { id: odd, name: 'Odd Status', status: 'blocked', note: 'n' }).ok, true);
      assert.equal(run('milestones.update', { id: blank, name: 'Blank Status', status: '', note: 'n' }).ok, true);
      assert.deepEqual([ms(odd).status, ms(blank).status], ['blocked', '']);
      assert.equal(run('milestones.update', { id: odd, status: 'stalled' }).errors[0].field, 'status');
      assert.equal(run('milestones.setStatus', { id: odd, status: 'blocked' }).ok, true, 'the stored value is accepted by the status command too');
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
      const asked = { actor: 'ai', confirmed: ['admin-decision'] };   // an outside caller's use of Admin Mode is put to a person
      const made = run('projects.create', { title: 'Logged' }, asked);
      run('projects.create', { title: '' }, asked);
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
      const res = run('projects.create', { title: 'Live', newPi: { firstName: 'Zed', type: 'Wizard', email: 'pi@x.org' } });
      assert.equal(res.confirm, undefined);
      assert.equal(res.errors[0].field, 'type');
      assert.equal(count("people WHERE name='Zed'"), 0);
    });

    test('a blank new PI name is refused before the namesake title question', () => {
      const res = run('projects.create', { title: 'Live', newPi: { organization: 'Lab', email: 'pi@x.org' } });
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
      const input = { title: 'Live', newPi: { firstName: 'Alice', email: 'pi@x.org' } };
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
      assert.equal(run('projects.create', { title: 'Brand New', newPi: { firstName: 'Alice', email: 'pi@x.org' } }, { confirmed: ['duplicate-name'] }).ok, true);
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
      // …but re-casing one onto the other's exact spelling is refused in words, not by a raw database error.
      assert.deepEqual(run('projects.update', { id: a, code: 'P-2X' }).errors, [{ code: 'duplicate-code', message: 'The code "P-2X" is already used by another project', field: 'code' }]);
      assert.equal(run('projects.update', { id: a, code: 'P-2x' }).ok, true, 'a re-casing nobody else holds is fine');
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
