/* commands-admin-gate.test.js — owner's ruling A1: Admin Mode is the permission level.
 *
 * Without Admin Mode a person can only make and change bookings, and work inside an existing
 * project (its details and status, milestones, team, instrument links, custom fields, research
 * outputs). Everything on the facility's side — people, instruments, training, grants, service
 * entries, creating / archiving / restoring / duplicating a project — is refused with the code
 * `admin-required`, and refused FIRST, before any other rule and before any question, so a person
 * without Admin Mode is told that and not asked to fix a field.
 *
 * The two lists below are the decision. A command that is in neither fails the completeness test:
 * whoever adds one has to say which side of the line it is on. (Read-only lookups are open by
 * definition: they write nothing.)
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands, ADMIN_COMMANDS } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { readSource } = require('./helpers/load-module');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

const NOW = new Date(2026, 5, 15, 10, 0, 0);

// Open to everyone. (Every read-only lookup is open too and is recognised by its `readOnly` flag.)
const OPEN_COMMANDS = [
  'bookings.create', 'bookings.update', 'bookings.cancel', 'bookings.reinstate',
  'projects.update', 'projects.setStatus', 'projects.addMember', 'projects.removeMember',
  'projects.addInstrument', 'projects.removeInstrument',
  'milestones.create', 'milestones.update', 'milestones.setStatus', 'milestones.delete',
  'customFields.create', 'customFields.update', 'customFields.delete',
  'outputs.create', 'outputs.update', 'outputs.delete'
];

// Read-only lookups are open by definition, except these: what they report is the facility's own
// to see (the security flags list who tried what). Refused first, like a gated command.
const ADMIN_LOOKUPS = ['security.flags'];

let shared; let app; let Commands; let DB; let ids;
const NO_ADMIN = { admin: false, now: NOW };
const ADMIN = { admin: true, now: NOW };
const run = (name, input, ctx) => Commands.run(name, input, ctx);

before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => {
  app = shared.reset();
  Commands = app.Commands; DB = app.DB;
  ids = seedFixture(DB);
});

// A count of every table's rows: "refused, nothing written" means this does not move.
function snapshot() {
  const tables = DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
  return tables.map((t) => `${t}=${DB.row(`SELECT COUNT(*) AS c FROM ${t}`).c}`).join(' ');
}

// For each gated command: `invalid` would be refused for some OTHER reason (an unknown record, a
// blank name) if Admin Mode were not checked first; `valid` is something that works with it.
const GATED = {
  'people.create':          { invalid: () => ({ name: '' }), valid: () => ({ name: 'Zed Zimmer', email: 'zed@x.org' }) },
  'people.update':          { invalid: () => ({ id: 999 }), valid: () => ({ id: ids.alice, note: 'x' }) },
  'people.retire':          { invalid: () => ({ id: 999 }), valid: () => ({ id: ids.alice }) },
  'people.restore':         { invalid: () => ({ id: 999 }), valid: () => ({ id: ids.alice }) },
  'instruments.create':     { invalid: () => ({ name: '' }), valid: () => ({ name: 'Scope Z' }) },
  'instruments.update':     { invalid: () => ({ id: 999 }), valid: () => ({ id: ids.scopeA, location: 'Room 1' }) },
  'instruments.retire':     { invalid: () => ({ id: 999 }), valid: () => ({ id: ids.scopeA }) },
  'instruments.restore':    { invalid: () => ({ id: 999 }), valid: () => ({ id: ids.scopeA }) },
  'training.create':        { invalid: () => ({ personId: 999 }), valid: () => ({ personId: ids.alice, instrumentId: ids.scopeA }) },
  'training.update':        { invalid: () => ({ id: 999 }), valid: () => ({ id: 1, note: 'x' }) },
  'training.delete':        { invalid: () => ({ id: 999 }), valid: () => ({ id: 1 }) },
  'grants.create':          { invalid: () => ({ name: '' }), valid: () => ({ name: 'NIH' }) },
  'grants.update':          { invalid: () => ({ id: 999 }), valid: () => ({ id: 1, note: 'x' }) },
  'grants.retire':          { invalid: () => ({ id: 999 }), valid: () => ({ id: 1 }) },
  'grants.restore':         { invalid: () => ({ id: 999 }), valid: () => ({ id: 1 }) },
  'serviceEntries.create':  { invalid: () => ({ description: '' }), valid: () => ({ description: 'Sample prep', qty: 1, rate: 10 }) },
  'serviceEntries.update':  { invalid: () => ({ id: 999 }), valid: () => ({ id: 1, description: 'Edited' }) },
  'serviceEntries.cancel':  { invalid: () => ({ id: 999 }), valid: () => ({ id: 1 }) },
  'serviceEntries.reinstate': { invalid: () => ({ id: 999 }), valid: () => ({ id: 1 }) },
  'projects.create':        { invalid: () => ({ title: '' }), valid: () => ({ title: 'Fresh project' }) },
  'projects.archive':       { invalid: () => ({ id: 999 }), valid: () => ({ id: ids.liveProject }) },
  'projects.restore':       { invalid: () => ({ id: 999 }), valid: () => ({ id: ids.archivedProject }) },
  'projects.duplicate':     { invalid: () => ({ id: 999 }), valid: () => ({ id: ids.liveProject }) },
  'lists.add':              { invalid: () => ({ name: 'modality', value: '' }), valid: () => ({ name: 'modality', value: 'Cryo-EM' }) },
  'categories.update':      { invalid: () => ({ category: 'no such category' }), valid: () => ({ category: 'consult', defaultDiscountPct: 100 }) },
  'categories.updateAll':   { invalid: () => ({ categories: [{ category: 'no such category' }] }), valid: () => ({ categories: [{ category: 'consult', defaultDiscountPct: 100 }] }) }
};

// What a grant, a training record and a service entry need to exist, so `valid` inputs are real.
function seedMore() {
  DB.run("INSERT INTO grants (name) VALUES ('Seed grant')");
  DB.run("INSERT INTO person_instrument_training (person_id, instrument_id, level, trained_on) VALUES (?,?,'Regular','2026-01-01')", [ids.alice, ids.scopeA]);
  DB.run("INSERT INTO service_entries (description, date, qty, rate, total_cost, unit) VALUES ('Seed entry','2026-03-01',1,10,10,'hour')");
}

describe('the two lists cover every command', () => {
  test('every command in Commands.list() is in exactly one list, or is a read-only lookup', () => {
    const gated = new Set(ADMIN_COMMANDS); const open = new Set(OPEN_COMMANDS);
    const both = ADMIN_COMMANDS.filter((n) => open.has(n));
    assert.deepEqual(both, [], 'a command is on both lists');
    const unplaced = Commands.list().filter((c) => !c.readOnly && !gated.has(c.name) && !open.has(c.name)).map((c) => c.name);
    assert.deepEqual(unplaced, [], 'these commands are in neither list: decide whether Admin Mode is required (ruling A1) and add each to ADMIN_COMMANDS (test/unit/helpers/commands.js) or OPEN_COMMANDS (this file)');
  });

  test('every name on a list is a real command, and a read-only lookup is on neither', () => {
    const real = new Map(Commands.list().map((c) => [c.name, c]));
    for (const n of [...ADMIN_COMMANDS, ...OPEN_COMMANDS]) {
      assert.ok(real.has(n), `${n} is listed but no command has that name`);
      assert.ok(!real.get(n).readOnly, `${n} is a read-only lookup: it is open by definition and belongs on neither list`);
    }
  });

  test('the table below has a case for every gated command', () => {
    assert.deepEqual(Object.keys(GATED).sort(), ADMIN_COMMANDS.slice().sort());
  });
});

describe('a lookup that needs Admin Mode (owner\'s ruling H1)', () => {
  for (const name of ADMIN_LOOKUPS) {
    test(`${name}: a real read-only lookup, refused first without Admin Mode, answers with it, says so in its description`, () => {
      const d = Commands.list().find((c) => c.name === name);
      assert.ok(d && d.readOnly, `${name} is a read-only lookup`);
      assert.match(d.description, / Needs Admin Mode\.$/);
      const refused = run(name, {}, NO_ADMIN);
      assert.deepEqual(refused.errors.map((e) => e.code), ['admin-required']);
      assert.match(refused.errors[0].message, /^Only Admin Mode can /);
      assert.equal(run(name, {}, ADMIN).ok, true);
      const src = readSource('commands-queries');
      const handler = src.slice(src.indexOf(`name: '${name}'`)).match(/\n    run\(input, h\) \{\n(.*)\n/);
      assert.ok(handler && /^      h\.admin\('Only Admin Mode can /.test(handler[1]), `${name}: h.admin must be the first statement of the handler`);
    });
  }
});

describe('the screen half of the gate (js/app.js)', () => {
  test('every data-act in ADMIN_ACTS is a real action the dispatcher handles, and is refused first', () => {
    const src = readSource('app');
    const start = src.indexOf('const ADMIN_ACTS = {');
    const keys = [...src.slice(start, src.indexOf('};', start)).matchAll(/'([a-z-]+)':/g)].map((m) => m[1]);
    assert.ok(keys.length > 40, 'the list was read');
    for (const k of keys) assert.ok(src.includes(`case '${k}'`), `ADMIN_ACTS names "${k}" but handleAct has no such case`);
    // The refusal also puts a check box that the click turned over back to what it was (the review of D1, S2), so it is a block.
    assert.match(src, /function handleAct\(act, el\) \{\n    if \(Object\.prototype\.hasOwnProperty\.call\(ADMIN_ACTS, act\) && !requireAdmin\(ADMIN_ACTS\[act\]\)\) \{\n(?:      \/\/.*\n)+      if \(el && el\.type === 'checkbox'\) el\.checked = !el\.checked;\n      return;\n    \}/, 'handleAct consults the list before anything else, and leaves no box showing a state it is not in');
  });
});

describe('every gated command is refused without Admin Mode', () => {
  for (const name of ADMIN_COMMANDS) {
    test(`${name}: admin-required, and before any other refusal`, () => {
      seedMore();
      const before = snapshot();
      const res = run(name, GATED[name].invalid(), NO_ADMIN);
      assert.equal(res.ok, false);
      assert.equal(res.confirm, undefined, 'a person without Admin Mode must not be asked anything');
      assert.deepEqual(res.errors.map((e) => e.code), ['admin-required'], JSON.stringify(res));
      assert.match(res.errors[0].message, /^Only Admin Mode can /);
      assert.equal(snapshot(), before, 'nothing was written');
    });

    test(`${name}: a valid request is refused too, writes nothing and logs nothing; with Admin Mode it is not refused for that reason`, () => {
      seedMore();
      const before = snapshot();
      const res = run(name, GATED[name].valid(), NO_ADMIN);
      assert.deepEqual(res.errors && res.errors.map((e) => e.code), ['admin-required'], JSON.stringify(res));
      assert.equal(snapshot(), before);
      const allowed = run(name, GATED[name].valid(), ADMIN);
      assert.ok(!(allowed.errors || []).some((e) => e.code === 'admin-required'), `${name} still refuses with Admin Mode on: ${JSON.stringify(allowed)}`);
    });

    test(`${name}: says "Needs Admin Mode." in its description, and the handler checks it first`, () => {
      const d = Commands.list().find((c) => c.name === name);
      assert.match(d.description, / Needs Admin Mode\.$/);
      const file = `commands-${name.startsWith('serviceEntries') ? 'grants' : name.startsWith('grants') ? 'grants' : name.startsWith('training') ? 'instruments' : name.split('.')[0]}`;
      const src = readSource(file);
      const at = src.indexOf(`name: '${name}'`);
      assert.ok(at >= 0, `${name} not found in js/${file}.js`);
      const handler = src.slice(at).match(/\n    run\(input, h\) \{\n(.*)\n/);
      assert.ok(handler && /^      h\.admin\('Only Admin Mode can /.test(handler[1]), `${name}: h.admin must be the first statement of the handler, found: ${handler && handler[1]}`);
    });
  }
});

describe('every open command still works without Admin Mode', () => {
  const ctx = Object.assign({ confirmed: ['cancel', 'delete', 'remove'] }, NO_ADMIN);
  const ok = (name, input) => {
    const res = run(name, input, ctx);
    assert.equal(res.ok, true, `${name} ${JSON.stringify(input)} → ${JSON.stringify(res)}`);
    return res;
  };

  test('bookings: create, edit, cancel, reinstate', () => {
    const id = ok('bookings.create', { title: 'Open booking', date: '2027-03-01', attendeeIds: [ids.alice] }).id;
    ok('bookings.update', { id, title: 'Open booking, edited' });
    assert.equal(ok('bookings.cancel', { id }).data.outcome, 'cancelled');
    assert.equal(ok('bookings.reinstate', { id }).data.outcome, 'reinstated');
  });

  test('work inside an existing project: details, status, team, instruments', () => {
    ok('projects.update', { id: ids.liveProject, title: 'Live, renamed' });
    ok('projects.setStatus', { id: ids.liveProject, status: 'Active' });
    ok('projects.addMember', { projectId: ids.liveProject, personId: ids.sam });
    ok('projects.removeMember', { projectId: ids.liveProject, personId: ids.sam });
    ok('projects.addInstrument', { projectId: ids.liveProject, instrumentId: ids.prepB });
    ok('projects.removeInstrument', { projectId: ids.liveProject, instrumentId: ids.prepB });
  });

  test('work inside an existing project: milestones, custom fields, research outputs', () => {
    const m = ok('milestones.create', { projectId: ids.liveProject, name: 'First data' }).id;
    ok('milestones.update', { id: m, name: 'First data set' });
    ok('milestones.setStatus', { id: m, status: 'done' });
    ok('milestones.delete', { id: m });
    const f = ok('customFields.create', { projectId: ids.liveProject, key: 'Grid', value: 'Quantifoil' }).id;
    ok('customFields.update', { id: f, key: 'Grid', value: 'C-flat' });
    ok('customFields.delete', { id: f });
    const o = ok('outputs.create', { projectId: ids.liveProject, type: 'publication', title: 'A paper' }).id;
    ok('outputs.update', { id: o, title: 'A better paper' });
    ok('outputs.delete', { id: o });
  });

  test('every read-only lookup answers without Admin Mode', () => {
    const lookups = Commands.list().filter((c) => c.readOnly);
    assert.ok(lookups.length >= 10, 'the lookups are there');
    assert.ok(lookups.some((c) => c.name === 'security.flags'), 'security.flags is the one lookup that needs Admin Mode (see ADMIN_LOOKUPS)');
    for (const c of ['people.find', 'instruments.find', 'projects.find', 'grants.find', 'lists.get', 'facility.now']) {
      const res = run(c, {}, NO_ADMIN);
      assert.equal(res.ok, true, `${c}: ${JSON.stringify(res)}`);
    }
  });

  test('a project with an inline new PI: creating it is refused as a project, not as a person', () => {
    const res = run('projects.create', { title: 'With a new PI', newPi: { firstName: 'Dr', lastName: 'New', email: 'pi@x.org' } }, NO_ADMIN);
    assert.deepEqual(res.errors, [{ code: 'admin-required', message: 'Only Admin Mode can create a project' }]);
    assert.equal(DB.row("SELECT COUNT(*) AS c FROM people WHERE name='Dr New'").c, 0);
    const done = run('projects.create', { title: 'With a new PI', newPi: { firstName: 'Dr', lastName: 'New', email: 'pi@x.org' } }, ADMIN);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(DB.row("SELECT COUNT(*) AS c FROM people WHERE name='Dr New'").c, 1);
  });
});

describe('an outside caller gets exactly a normal user\'s reach', () => {
  test('through runExternal with Admin Mode off, a gated command is refused and nobody is asked', async () => {
    let asked = 0;
    const res = await Commands.runExternal('people.create', { name: 'Eve', email: 'eve@x.org' }, {}, { admin: false, approve: async () => { asked++; return true; } });
    assert.deepEqual(res.errors.map((e) => e.code), ['admin-required']);
    assert.equal(asked, 0);
    assert.equal(DB.row("SELECT COUNT(*) AS c FROM people WHERE name='Eve'").c, 0);
  });

  test('if Admin Mode were on, an outside caller\'s use of it would still be put to a person, in words that fit any change', async () => {
    const asked = [];
    const res = await Commands.runExternal('people.create', { name: 'Eve', email: 'eve@x.org' }, {}, { admin: true, approve: async (c) => { asked.push(c); return true; } });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(asked.length, 1);
    assert.equal(asked[0].title, 'Admin Mode Decision');
    assert.equal(asked[0].message, 'The assistant is asking for a change that needs Admin Mode. Only Admin Mode can add a person. Allow it?');
  });

  test('a booking needs no Admin Mode, and an outside caller can still make one', async () => {
    const res = await Commands.runExternal('bookings.create', { title: 'Assistant booking', date: '2027-03-02' }, {}, { admin: false, approve: async () => true });
    assert.equal(res.ok, true, JSON.stringify(res));
  });
});
