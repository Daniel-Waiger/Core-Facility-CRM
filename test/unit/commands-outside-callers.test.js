/* commands-outside-callers.test.js — the commands read the same way to a caller that never sees a
 * dialog (the later AI connector).
 *
 * Three things an outside caller must be able to rely on, across every domain:
 *   - `null` for an optional date or time means "none" — exactly what '' means — wherever such a
 *     field exists;
 *   - every cancel, delete, reinstate and restore says what happened in `data.outcome`;
 *   - names are compared with Commands.fold (accents and invisible marks handled), never with a
 *     second, weaker comparison of a command's own;
 *   plus the descriptions an assistant chooses a tool by: "Required." only where it is true.
 *
 * Booted once and wiped between tests (every database boot keeps its heap for the process).
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands, withAdmin } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

const NOW = new Date(2026, 5, 15, 10, 0, 0);
let Commands; let DB; let ids; let shared;
// The facility's side needs Admin Mode (owner's ruling A1): withAdmin() turns it on for those commands only.
const run = (name, input, ctx) => Commands.run(name, input, Object.assign({ now: NOW }, withAdmin(name, ctx)));
const ok = (name, input, ctx) => { const r = run(name, input, ctx); assert.equal(r.ok, true, `${name} ${JSON.stringify(input)} → ${JSON.stringify(r)}`); return r; };
const row = (table, id) => DB.row(`SELECT * FROM ${table} WHERE id=?`, [id]);
const strip = (r) => { const o = Object.assign({}, r); delete o.created_at; delete o.updated_at; return o; };

before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => {
  const app = shared.reset();
  Commands = app.Commands; DB = app.DB;
  ids = seedFixture(DB); // alice 1, sam 2 (staff), Scope A 1, Prep B 2, Live 1, Old 2 (archived)
  ids.grant = ok('grants.create', { name: 'NIH' }).id;
});

describe('null for an optional date or time means none, exactly as a blank does', () => {
  test('serviceEntries: the date, on create (today) and on update (today)', () => {
    const a = ok('serviceEntries.create', { description: 'A', date: null }).id;
    const b = ok('serviceEntries.create', { description: 'B', date: '' }).id;
    assert.equal(row('service_entries', a).date, '2026-06-15');
    assert.equal(row('service_entries', a).date, row('service_entries', b).date);
    DB.run("UPDATE service_entries SET date='2026-01-01' WHERE id IN (?,?)", [a, b]);
    ok('serviceEntries.update', { id: a, date: null });
    ok('serviceEntries.update', { id: b, date: '' });
    assert.deepEqual([row('service_entries', a).date, row('service_entries', b).date], ['2026-06-15', '2026-06-15']);
  });

  test('outputs: the date', () => {
    const a = ok('outputs.create', { projectId: ids.liveProject, type: 'publication', title: 'A', date: null }).id;
    const b = ok('outputs.create', { projectId: ids.liveProject, type: 'publication', title: 'B', date: '' }).id;
    assert.deepEqual([row('project_outputs', a).date, row('project_outputs', b).date], ['', '']);
    DB.run("UPDATE project_outputs SET date='2025-01-01'");
    ok('outputs.update', { id: a, date: null });
    ok('outputs.update', { id: b, date: '' });
    assert.deepEqual([row('project_outputs', a).date, row('project_outputs', b).date], ['', '']);
  });

  test('bookings: start, end, a staff window, "repeat until" and the conflict check\'s date and times', () => {
    const a = ok('bookings.create', { title: 'A', date: '2026-07-01', start: null, end: null }).id;
    const b = ok('bookings.create', { title: 'B', date: '2026-07-01', start: '', end: '' }).id;
    assert.deepEqual([row('meetings', a).start_time, row('meetings', a).end_time], ['', '']);
    assert.deepEqual(strip(row('meetings', a)), Object.assign(strip(row('meetings', b)), { id: a, title: 'A' }));
    // null clears a stored time on an edit
    const c = ok('bookings.create', { title: 'C', date: '2026-07-01', start: '09:00', end: '10:00' }).id;
    ok('bookings.update', { id: c, start: null, end: null });
    assert.deepEqual([row('meetings', c).start_time, row('meetings', c).end_time], ['', '']);
    // a staff window of null / null bills the whole booking
    const d = ok('bookings.create', { title: 'D', date: '2026-07-02', start: '09:00', end: '11:00', staff: [{ id: ids.sam, start: null, end: null }] }).id;
    assert.deepEqual(DB.rows('SELECT start_time, end_time FROM meeting_staff WHERE meeting_id=?', [d]), [{ start_time: '', end_time: '' }]);
    // a null "repeat until" is no repeat; the conflict check takes null as none
    const e = ok('bookings.create', { title: 'E', date: '2026-07-03', repeatUntil: null, repeatWeeks: 2 });
    assert.equal(e.data.ids.length, 1);
    const free = ok('bookings.conflicts', { date: null, start: null, end: null, repeatUntil: null });
    assert.deepEqual([free.data.timesGiven, free.data.conflicts], [false, []]);
    assert.deepEqual(run('bookings.price', { title: 'x', date: '2026-07-01', start: null, end: null }).data.problems, []);
  });

  test('projects, milestones and training already accepted it: still do, and agree with the others', () => {
    const p = ok('projects.create', { title: 'P', startDate: null, endDate: null });
    assert.deepEqual([row('projects', p.id).start_date, row('projects', p.id).end_date], [null, null]);
    ok('projects.update', { id: p.id, startDate: '2026-01-01', endDate: '2026-02-01' });
    ok('projects.update', { id: p.id, startDate: null, endDate: null });
    assert.deepEqual([row('projects', p.id).start_date, row('projects', p.id).end_date], [null, null]);
    const m = ok('milestones.create', { projectId: p.id, name: 'M', dueDate: null }).id;
    assert.equal(row('milestones', m).due_date, null);
    ok('milestones.update', { id: m, dueDate: '2026-03-01' });
    ok('milestones.update', { id: m, dueDate: null });
    assert.equal(row('milestones', m).due_date, null);
    const t = ok('training.create', { personId: ids.alice, instrumentId: ids.scopeA, expiresOn: null }).id;
    assert.equal(row('person_instrument_training', t).expires_on, '');
    ok('training.update', { id: t, expiresOn: '2027-01-01' });
    ok('training.update', { id: t, expiresOn: null });
    assert.equal(row('person_instrument_training', t).expires_on, '');
  });

  test('the list filters take it too, as no limit', () => {
    ok('serviceEntries.create', { description: 'A', date: '2026-02-01' });
    const r = ok('serviceEntries.list', { from: null, to: null });
    assert.equal(r.data.total, 1);
  });

  test('a required date is still required: null is not a day', () => {
    assert.equal(run('bookings.create', { title: 'x', date: null }).errors[0].code, 'invalid-type');
    assert.equal(run('bookings.create', { title: 'x', date: '' }).errors[0].message, 'Date is required');
  });
});

describe('every cancel, delete, reinstate and restore says what happened in data.outcome', () => {
  test('bookings.cancel: cancelled, or deleted for an empty note; bookings.reinstate: reinstated', () => {
    const rich = ok('bookings.create', { title: 'R', date: '2026-07-01', start: '09:00', end: '10:00', instruments: [{ id: ids.scopeA }] }).id;
    assert.equal(ok('bookings.cancel', { id: rich }, { confirmed: ['cancel'] }).data.outcome, 'cancelled');
    assert.equal(ok('bookings.reinstate', { id: rich }).data.outcome, 'reinstated');
    const note = ok('bookings.create', { title: 'N', date: '2026-07-02' }).id;
    assert.equal(ok('bookings.cancel', { id: note }, { confirmed: ['delete'] }).data.outcome, 'deleted');
  });

  test('serviceEntries.cancel: cancelled (charged, or not) and keeps billingRetained; serviceEntries.reinstate: reinstated', () => {
    const charged = ok('serviceEntries.create', { description: 'A', qty: 2, rate: 5 }).id;
    const free = ok('serviceEntries.create', { description: 'B', qty: 0, rate: 5 }).id;
    const c = ok('serviceEntries.cancel', { id: charged, billing: 'keep' });
    assert.deepEqual([c.data.outcome, c.data.billingRetained], ['cancelled', true]);
    assert.equal(ok('serviceEntries.cancel', { id: free }, { confirmed: ['cancel'] }).data.outcome, 'cancelled');
    assert.equal(ok('serviceEntries.reinstate', { id: charged }).data.outcome, 'reinstated');
  });

  test('milestones, training records, custom fields and outputs: deleted (milestones keep their projectId)', () => {
    const m = ok('milestones.create', { projectId: ids.liveProject, name: 'M' }).id;
    const md = ok('milestones.delete', { id: m }, { confirmed: ['delete'] });
    assert.deepEqual([md.data.outcome, md.data.projectId], ['deleted', ids.liveProject]);
    const t = ok('training.create', { personId: ids.alice, instrumentId: ids.scopeA }).id;
    assert.equal(ok('training.delete', { id: t }, { confirmed: ['delete'] }).data.outcome, 'deleted');
    const f = ok('customFields.create', { projectId: ids.liveProject, key: 'k', value: 'v' }).id;
    assert.equal(ok('customFields.delete', { id: f }, { confirmed: ['delete'] }).data.outcome, 'deleted');
    const o = ok('outputs.create', { projectId: ids.liveProject, type: 'publication', title: 'T' }).id;
    assert.equal(ok('outputs.delete', { id: o }, { confirmed: ['delete'] }).data.outcome, 'deleted');
  });

  test('every restore says restored', () => {
    const person = ok('people.create', { name: 'Zed', email: 'zed@x.org' }).id;
    DB.run('UPDATE people SET is_retired=1 WHERE id=?', [person]);
    assert.equal(ok('people.restore', { id: person }).data.outcome, 'restored');
    DB.run('UPDATE instruments SET is_retired=1 WHERE id=?', [ids.scopeA]);
    assert.equal(ok('instruments.restore', { id: ids.scopeA }).data.outcome, 'restored');
    DB.run('UPDATE grants SET is_retired=1 WHERE id=?', [ids.grant]);
    assert.equal(ok('grants.restore', { id: ids.grant }).data.outcome, 'restored');
    DB.run('UPDATE projects SET is_archived=1 WHERE id=?', [ids.liveProject]);
    assert.equal(ok('projects.restore', { id: ids.liveProject }).data.outcome, 'restored');
  });

  test('the retire-or-delete commands still say retired / archived / deleted', () => {
    assert.equal(ok('people.retire', { id: ids.sam }, { confirmed: ['delete'] }).data.outcome, 'deleted');
    assert.equal(ok('people.retire', { id: ids.alice }, { confirmed: ['retire'] }).data.outcome, 'retired');
    assert.equal(ok('projects.archive', { id: ids.liveProject }, { confirmed: ['archive'] }).data.outcome, 'archived');
  });
});

describe('a custom field\'s name is compared with Commands.fold', () => {
  test('re-sending a field\'s own name spelled with a combining accent does not start a namesake question', () => {
    const composed = 'Émilie ID'; const decomposed = 'Émilie ID';
    assert.notEqual(composed, decomposed);
    const a = ok('customFields.create', { projectId: ids.liveProject, key: composed, value: '1' }).id;
    // an older namesake that already exists (planted below the question)
    DB.run('INSERT INTO kv (project_id, key, value) VALUES (?,?,?)', [ids.liveProject, decomposed, '2']);
    assert.equal(run('customFields.update', { id: a, key: decomposed, value: '3' }).ok, true, 'the fold of the name is unchanged: no question');
    assert.equal(row('kv', a).key, decomposed);
    // a rename that really changes the name onto an existing one still asks
    const b = ok('customFields.create', { projectId: ids.liveProject, key: 'Other', value: '4' }).id;
    assert.equal(run('customFields.update', { id: b, key: 'émilie id' }).confirm.code, 'duplicate-name');
  });
});

describe('descriptions: "Required." only where the command requires it; the plain facts an assistant needs', () => {
  const walk = (schema, path, out) => {
    Object.keys(schema.properties || {}).forEach((k) => {
      const p = schema.properties[k];
      if (/\bRequired\./.test(p.description || '')) out.push({ path: `${path}${k}`, required: (schema.required || []).includes(k) });
      if (p.items) walk(p.items, `${path}${k}[].`, out);
    });
  };
  test('no property says "Required." unless the command\'s schema requires it', () => {
    const wrong = [];
    Commands.list().forEach((c) => {
      const found = [];
      walk(c.inputSchema, '', found);
      found.filter((f) => !f.required).forEach((f) => wrong.push(`${c.name}.${f.path}`));
    });
    assert.deepEqual(wrong, []);
  });
  test('training.create names the instrument as required (the command refuses without it)', () => {
    const d = Commands.list().find((c) => c.name === 'training.create');
    assert.match(d.description, /instrumentId\) are required|instrument \(instrumentId\)/);
    assert.match(d.inputSchema.properties.instrumentId.description, /Required when adding/);
    assert.equal(run('training.create', { personId: ids.alice }).errors[0].message, 'Choose an instrument');
  });
  test('people.update says it asks about a namesake and about shared contact details; people.retire says what happens to a trainer', () => {
    const upd = Commands.list().find((c) => c.name === 'people.update').description;
    assert.match(upd, /same name/);
    assert.match(upd, /same identifier under a different name/);
    assert.match(upd, /email, mobile, workId, orcid, otherId/);
    const ret = Commands.list().find((c) => c.name === 'people.retire').description;
    assert.match(ret, /only ever trained others/);
    assert.match(ret, /removed as the trainer/);
  });
  test('people.retire does what that sentence says: a trainer with no other history is deleted, the record they trained stays, minus the trainer', () => {
    const t = ok('training.create', { personId: ids.alice, instrumentId: ids.scopeA, trainerId: ids.sam }).id;
    assert.equal(ok('people.retire', { id: ids.sam }, { confirmed: ['delete'] }).data.outcome, 'deleted');
    assert.equal(row('person_instrument_training', t).trainer_id, null);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM people WHERE id=?', [ids.sam]).c, 0);
  });
  test('instruments.schedule does not say "row(s)", and no description does', () => {
    Commands.list().forEach((c) => assert.doesNotMatch(c.description, /\brows?\b|row\(s\)/i, c.name));
  });
  test('the people lookup says "2 people", never "2 persons"; a service-entry lookup says "entries"', () => {
    ok('people.create', { name: 'P1', email: 'p1@x.org' });
    assert.equal(run('people.find', {}).message.split(' ')[1], 'people', 'three people on file');
    assert.equal(run('people.find', { query: 'P1' }).message, '1 person');
    ok('serviceEntries.create', { description: 'A' }); ok('serviceEntries.create', { description: 'B' });
    assert.equal(run('serviceEntries.list', {}).message, '2 service entries');
  });
});
