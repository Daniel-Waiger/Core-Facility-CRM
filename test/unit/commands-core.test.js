/* commands-core.test.js — the contract every command relies on (js/commands.js).
 *
 * These define throwaway commands rather than using a real one, so a failure here is a fault in
 * the core — the registry, the input checker, run() — and not in any one domain's rules.
 */
'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { freshCommands } = require('./helpers/commands');
const { readSource } = require('./helpers/load-module');

let app; let Commands; let DB;

function defineNote(extra = {}) {
  Commands.define(Object.assign({
    name: 'test.addPerson',
    title: 'Add Test Person',
    description: 'Inserts one person.',
    input: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1 },
        rate: { type: 'number', minimum: 0 },
        day: { type: 'string', format: 'date' },
        at: { type: 'string', format: 'time' },
        ids: { type: 'array', items: { type: 'integer' }, uniqueItems: true },
        billing: { type: 'string' }
      },
      required: ['name']
    },
    run(input, h) {
      DB.run("INSERT INTO people (name, type) VALUES (?, 'PI')", [input.name]);
      return { id: h.lastId(), entity: 'people', message: `Registered ${input.name}` };
    }
  }, extra));
}

const count = (table) => DB.row(`SELECT COUNT(*) AS c FROM ${table}`).c;

beforeEach(async () => {
  app = await freshCommands();
  Commands = app.Commands;
  DB = app.DB;
});

describe('Commands.define', () => {
  test('refuses a second command with the same name', () => {
    defineNote();
    assert.throws(() => defineNote(), /already defined/);
  });

  test('refuses a command with no description — an AI caller is shown nothing else', () => {
    assert.throws(() => defineNote({ description: '' }), /title and a description/);
  });

  test('a domain may be camelCase (serviceEntries.cancel), but must start lowercase and have a verb', () => {
    const def = (name) => defineNote({ name });
    def('serviceEntries.cancel');
    def('customFields.create');
    assert.throws(() => def('ServiceEntries.cancel'), /domain\.verb/);
    assert.throws(() => def('serviceEntries'), /domain\.verb/);
    assert.throws(() => def('service-entries.cancel'), /domain\.verb/);
  });

  test('list() describes a command without exposing its handler', () => {
    defineNote();
    const entry = Commands.list().find((c) => c.name === 'test.addPerson');
    assert.equal(entry.title, 'Add Test Person');
    assert.equal(entry.readOnly, false);
    assert.equal(entry.inputSchema.additionalProperties, false);
    assert.equal(entry.run, undefined);
  });
});

describe('Commands.run: input is checked before the handler runs', () => {
  beforeEach(() => defineNote());

  test('an unknown command is refused, not thrown', () => {
    const res = Commands.run('test.nope', {});
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'unknown-command');
  });

  test('a missing required field is refused and nothing is written', () => {
    const res = Commands.run('test.addPerson', {});
    assert.deepEqual(res.errors.map((e) => [e.code, e.field]), [['required', 'name']]);
    assert.equal(count('people'), 0);
  });

  test('a whitespace-only required string counts as missing', () => {
    const res = Commands.run('test.addPerson', { name: '   ' });
    assert.equal(res.errors[0].code, 'required');
  });

  test('a misspelled field is refused rather than silently ignored', () => {
    const res = Commands.run('test.addPerson', { name: 'A', nmae: 'B' });
    assert.deepEqual(res.errors.map((e) => [e.code, e.field]), [['unknown-field', 'nmae']]);
    assert.equal(count('people'), 0);
  });

  test('a number sent as text is refused — the form coerces, a command does not', () => {
    const res = Commands.run('test.addPerson', { name: 'A', rate: '90' });
    assert.equal(res.errors[0].code, 'invalid-type');
  });

  test('a negative number is refused where the schema sets a minimum', () => {
    const res = Commands.run('test.addPerson', { name: 'A', rate: -1 });
    assert.equal(res.errors[0].code, 'too-small');
  });

  test('NaN and Infinity are not numbers', () => {
    assert.equal(Commands.run('test.addPerson', { name: 'A', rate: NaN }).errors[0].code, 'invalid-type');
    assert.equal(Commands.run('test.addPerson', { name: 'A', rate: Infinity }).errors[0].code, 'invalid-type');
  });

  test('a date must be a real calendar day, not just the right shape', () => {
    assert.equal(Commands.run('test.addPerson', { name: 'A', day: '2026-02-30' }).errors[0].code, 'invalid-date');
    assert.equal(Commands.run('test.addPerson', { name: 'A', day: '2026-13-01' }).errors[0].code, 'invalid-date');
    assert.equal(Commands.run('test.addPerson', { name: 'A', day: '2026-03-05T00:00:00Z' }).errors[0].code, 'invalid-date');
    assert.equal(Commands.run('test.addPerson', { name: 'A', day: '2028-02-29' }).ok, true); // leap year
    assert.equal(Commands.run('test.addPerson', { name: 'B', day: '2027-02-29' }).errors[0].code, 'invalid-date');
  });

  test('a time must be HH:MM on a 24-hour clock', () => {
    assert.equal(Commands.run('test.addPerson', { name: 'A', at: '24:00' }).errors[0].code, 'invalid-time');
    assert.equal(Commands.run('test.addPerson', { name: 'A', at: '9:00' }).errors[0].code, 'invalid-time');
    assert.equal(Commands.run('test.addPerson', { name: 'A', at: '09:30' }).ok, true);
  });

  test('a repeated id in a list is refused', () => {
    const res = Commands.run('test.addPerson', { name: 'A', ids: [1, 2, 1] });
    assert.equal(res.errors[0].code, 'duplicate');
  });
});

describe('Commands.run: a successful command', () => {
  test('returns its id and message, and writes one change_log row describing it', () => {
    defineNote();
    const at = new Date('2026-03-05T10:00:00Z');
    const res = Commands.run('test.addPerson', { name: 'Dana' }, { actor: 'ai', now: at });
    assert.deepEqual(res, { ok: true, command: 'test.addPerson', message: 'Registered Dana', id: 1 });
    const log = DB.rows('SELECT at, actor, command, entity, entity_id, summary, input FROM change_log');
    assert.deepEqual(log, [{
      at: '2026-03-05T10:00:00.000Z', actor: 'ai', command: 'test.addPerson',
      entity: 'people', entity_id: 1, summary: 'Registered Dana', input: '{"name":"Dana"}'
    }]);
  });

  test('an actor that is not exactly "ai" is recorded as "ui"', () => {
    defineNote();
    Commands.run('test.addPerson', { name: 'Dana' }, { actor: 'admin' });
    assert.equal(DB.row('SELECT actor FROM change_log').actor, 'ui');
  });

  test('a read-only command writes no change_log row', () => {
    Commands.define({
      name: 'test.count', title: 'Count', description: 'Counts people.', readOnly: true,
      input: { type: 'object', properties: {} },
      run: () => ({ data: { people: count('people') }, message: '' })
    });
    const res = Commands.run('test.count', {});
    assert.deepEqual(res.data, { people: 0 });
    assert.equal(count('change_log'), 0);
  });
});

describe('Commands.run: a command is all-or-nothing', () => {
  test('h.fail after a write undoes the write and logs nothing', () => {
    defineNote({
      run(input, h) {
        DB.run("INSERT INTO people (name, type) VALUES (?, 'PI')", [input.name]);
        h.fail('nope', 'Not allowed', 'name');
      }
    });
    const res = Commands.run('test.addPerson', { name: 'Dana' });
    assert.deepEqual(res, { ok: false, command: 'test.addPerson', errors: [{ code: 'nope', message: 'Not allowed', field: 'name' }] });
    assert.equal(count('people'), 0);
    assert.equal(count('change_log'), 0);
  });

  test('a thrown Error undoes the writes and reaches the caller unchanged', () => {
    defineNote({
      run(input) {
        DB.run("INSERT INTO people (name, type) VALUES (?, 'PI')", [input.name]);
        throw new Error('disk on fire');
      }
    });
    assert.throws(() => Commands.run('test.addPerson', { name: 'Dana' }), /disk on fire/);
    assert.equal(count('people'), 0);
    // and the database is usable again afterwards — the transaction was closed, not left open
    DB.transaction(() => DB.run("INSERT INTO people (name, type) VALUES ('After', 'PI')"));
    assert.equal(count('people'), 1);
  });

  test('a dry run reports what would happen, then leaves no row, no log line and no used id', () => {
    defineNote();
    const dry = Commands.run('test.addPerson', { name: 'Dana' }, { dryRun: true });
    assert.deepEqual(dry, { ok: true, command: 'test.addPerson', message: 'Registered Dana', id: 1, dryRun: true });
    assert.equal(count('people'), 0);
    assert.equal(count('change_log'), 0);
    const real = Commands.run('test.addPerson', { name: 'Dana' });
    assert.equal(real.id, 1, 'the dry run must not have consumed id 1');
    assert.equal(real.dryRun, undefined);
  });

  test('a dry run still reports a refusal', () => {
    defineNote({ run(input, h) { h.fail('nope', 'Not allowed'); } });
    const res = Commands.run('test.addPerson', { name: 'Dana' }, { dryRun: true });
    assert.equal(res.ok, false);
    assert.equal(res.dryRun, undefined);
  });
});

describe('Commands.run: confirmations and choices', () => {
  function defineGuarded() {
    defineNote({
      destructive: true,
      run(input, h) {
        h.confirm('sure', { title: 'Add Person', message: `Add ${input.name}?`, confirmText: 'Add', danger: true });
        const billing = h.choice('billing', { title: 'Billing', message: 'Keep or waive?', options: [{ value: 'keep', label: 'Keep' }, { value: 'waive', label: 'Waive' }] });
        DB.run("INSERT INTO people (name, type, note) VALUES (?, 'PI', ?)", [input.name, billing]);
        return { id: h.lastId(), entity: 'people', message: 'ok' };
      }
    });
  }

  test('an unconfirmed command stops with the confirmation and writes nothing', () => {
    defineGuarded();
    const res = Commands.run('test.addPerson', { name: 'Dana' });
    assert.deepEqual(res, {
      ok: false, command: 'test.addPerson',
      confirm: { code: 'sure', title: 'Add Person', message: 'Add Dana?', confirmText: 'Add', danger: true }
    });
    assert.equal(count('people'), 0);
  });

  test('confirming a different code does not let it through', () => {
    defineGuarded();
    const res = Commands.run('test.addPerson', { name: 'Dana' }, { confirmed: ['something-else'] });
    assert.equal(res.confirm.code, 'sure');
  });

  test('a dry run does not bypass a confirmation', () => {
    defineGuarded();
    const res = Commands.run('test.addPerson', { name: 'Dana' }, { dryRun: true });
    assert.equal(res.confirm.code, 'sure');
  });

  test('once confirmed, a missing choice stops with its options', () => {
    defineGuarded();
    const res = Commands.run('test.addPerson', { name: 'Dana' }, { confirmed: ['sure'] });
    assert.equal(res.choice.field, 'billing');
    assert.deepEqual(res.choice.options.map((o) => o.value), ['keep', 'waive']);
    assert.equal(count('people'), 0);
  });

  test('a choice outside the offered options is refused', () => {
    defineGuarded();
    const res = Commands.run('test.addPerson', { name: 'Dana', billing: 'free' }, { confirmed: ['sure'] });
    assert.equal(res.errors[0].code, 'invalid-value');
    assert.equal(count('people'), 0);
  });

  test('confirmed and chosen, it runs', () => {
    defineGuarded();
    const res = Commands.run('test.addPerson', { name: 'Dana', billing: 'waive' }, { confirmed: ['sure'] });
    assert.equal(res.ok, true);
    assert.equal(DB.row('SELECT note FROM people WHERE id=?', [res.id]).note, 'waive');
  });
});

describe('Commands.run: context', () => {
  test('admin is true only when the caller passes exactly true', () => {
    const seen = [];
    defineNote({ run(input, h) { seen.push(h.ctx.admin); return { message: '' }; } });
    Commands.run('test.addPerson', { name: 'A' }, { admin: 1 });
    Commands.run('test.addPerson', { name: 'A' }, { admin: 'true' });
    Commands.run('test.addPerson', { name: 'A' }, { admin: true });
    Commands.run('test.addPerson', { name: 'A' });
    assert.deepEqual(seen, [false, false, true, false]);
  });

  test('h.today() is the local calendar day of the injected now, not the UTC one', () => {
    let today;
    defineNote({ run(input, h) { today = h.today(); return { message: '' }; } });
    // 22:30 UTC on 4 March is already 5 March in Jerusalem (UTC+2) — the issue #14 shape.
    Commands.run('test.addPerson', { name: 'A' }, { now: new Date('2026-03-04T22:30:00Z') });
    assert.equal(today, app.UI.ymd(new Date('2026-03-04T22:30:00Z')));
    if (process.env.TZ === 'Asia/Jerusalem') assert.equal(today, '2026-03-05');
  });
});

describe('the command layer never touches the page', () => {
  test('no js/commands*.js file mentions document, a dialog, a toast or a refresh', () => {
    const fs = require('fs');
    const { JS_DIR } = require('./helpers/load-module');
    const files = fs.readdirSync(JS_DIR).filter((f) => /^commands.*\.js$/.test(f));
    assert.ok(files.includes('commands.js'));
    const banned = /\bdocument\.|\bUI\.(toast|openModal|confirmModal|topModal|closeDim)\b|\brefresh\(\)|\bquerySelector/;
    const offenders = [];
    files.forEach((f) => {
      // Strip comments first: the header of commands.js explains this very rule in prose.
      const code = readSource(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      code.split('\n').forEach((line, i) => { if (banned.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim()}`); });
    });
    assert.deepEqual(offenders, []);
  });
});

describe('shared rule helpers', () => {
  const { seedFixture } = require('./helpers/sqlite');
  let ids;

  // One throwaway command whose handler is whatever the test passes in.
  function probe(fn) {
    Commands.define({
      name: 'test.probe', title: 'Probe', description: 'Runs a helper.',
      input: { type: 'object', properties: { ids: { type: 'array', items: { type: 'integer' } }, id: { type: ['integer', 'null'] }, value: { type: 'string' } } },
      run(input, h) { return { data: fn(input, h), message: '' }; }
    });
  }

  beforeEach(() => { ids = seedFixture(DB); });

  test('assignable: a new id must exist', () => {
    probe((input, h) => h.assignable('people', input.ids, { field: 'attendeeIds', label: 'Person' }));
    const res = Commands.run('test.probe', { ids: [ids.alice, 999] });
    assert.deepEqual(res.errors, [{ code: 'not-found', message: 'Person 999 was not found', field: 'attendeeIds[1]' }]);
  });

  test('assignable: a retired person cannot be newly assigned', () => {
    DB.setRetired('people', ids.alice, true);
    probe((input, h) => h.assignable('people', input.ids, { field: 'attendeeIds', label: 'Person' }));
    const res = Commands.run('test.probe', { ids: [ids.alice] });
    assert.deepEqual(res.errors, [{ code: 'retired', message: 'Alice is retired and cannot be assigned to new work', field: 'attendeeIds[0]' }]);
  });

  test('assignable: a retired person already on the record stays', () => {
    DB.setRetired('people', ids.alice, true);
    probe((input, h) => h.assignable('people', input.ids, { field: 'attendeeIds', label: 'Person', current: [ids.alice] }).map((r) => r.name));
    assert.deepEqual(Commands.run('test.probe', { ids: [ids.alice, ids.sam] }).data, ['Alice', 'Sam']);
  });

  test('assignable with staff: someone who is not facility staff cannot be newly assigned as staff', () => {
    probe((input, h) => h.assignable('people', input.ids, { field: 'staffIds', label: 'Person', staff: true, current: [] }));
    assert.equal(Commands.run('test.probe', { ids: [ids.sam] }).ok, true);
    const res = Commands.run('test.probe', { ids: [ids.alice] });
    assert.deepEqual(res.errors, [{ code: 'not-staff', message: 'Alice is not facility staff', field: 'staffIds[0]' }]);
  });

  test('assignableOne: null is "none"; the current holder is kept even when retired', () => {
    DB.setRetired('people', ids.alice, true);
    probe((input, h) => { const r = h.assignableOne('people', input.id, { field: 'piId', label: 'Person', current: ids.alice }); return r ? r.name : null; });
    assert.equal(Commands.run('test.probe', { id: null }).data, null);
    assert.equal(Commands.run('test.probe', { id: ids.alice }).data, 'Alice');
    Commands.define({
      name: 'test.probeNew', title: 'Probe', description: 'Runs a helper.',
      input: { type: 'object', properties: { id: { type: 'integer' } } },
      run(input, h) { h.assignableOne('people', input.id, { field: 'piId', label: 'Person', current: ids.sam }); return { message: '' }; }
    });
    assert.deepEqual(Commands.run('test.probeNew', { id: ids.alice }).errors[0], { code: 'retired', message: 'Alice is retired and cannot be assigned to new work', field: 'piId' });
  });

  test('project: new work on an archived project asks first; an active project does not', () => {
    probe((input, h) => h.project(input.id).title);
    assert.equal(Commands.run('test.probe', { id: ids.liveProject }).data, 'Live');
    const res = Commands.run('test.probe', { id: ids.archivedProject });
    assert.deepEqual(res.confirm, { code: 'archived-project', title: 'Project Archived', message: '"Old" is archived. Add this to it anyway?', confirmText: 'Add Anyway' });
    assert.equal(Commands.run('test.probe', { id: ids.archivedProject }, { confirmed: ['archived-project'] }).data, 'Old');
  });

  test('project: a record already on an archived project can be edited without being asked again', () => {
    probe((input, h) => h.project(input.id, { current: ids.archivedProject }).title);
    assert.equal(Commands.run('test.probe', { id: ids.archivedProject }).data, 'Old');
  });

  test('project: an unknown project is refused', () => {
    probe((input, h) => h.project(input.id));
    assert.deepEqual(Commands.run('test.probe', { id: 999 }).errors[0], { code: 'not-found', message: 'Project 999 was not found', field: 'projectId' });
  });

  test('distinctName: a namesake asks first, ignoring case and spaces; the record itself does not count', () => {
    probe((input, h) => { h.distinctName('people', 'name', input.value, { label: 'person', exceptId: input.id }); return 'ok'; });
    assert.equal(Commands.run('test.probe', { value: 'Brand New' }).data, 'ok');
    const res = Commands.run('test.probe', { value: '  aLiCe ' });
    assert.deepEqual(res.confirm, { code: 'duplicate-name', title: 'Duplicate Name', message: 'There is already a person named "aLiCe". Continue anyway?', confirmText: 'Continue' });
    assert.equal(Commands.run('test.probe', { value: 'Alice', id: ids.alice }).data, 'ok');
    assert.equal(Commands.run('test.probe', { value: 'Alice' }, { confirmed: ['duplicate-name'] }).data, 'ok');
  });

  test('admin: refused unless Admin Mode is on', () => {
    probe((input, h) => { h.admin('Only Admin Mode can waive a charge'); return 'ok'; });
    assert.deepEqual(Commands.run('test.probe', {}).errors, [{ code: 'admin-required', message: 'Only Admin Mode can waive a charge' }]);
    assert.equal(Commands.run('test.probe', {}, { admin: true }).data, 'ok');
  });

  test('oneOf: a fixed list, with the stored value allowed and blank optionally refused', () => {
    probe((input, h) => h.oneOf(input.value, ['time', 'sample'], { field: 'costUnit', label: 'Cost Unit', current: 'legacy', allowBlank: false }));
    assert.equal(Commands.run('test.probe', { value: 'sample' }).data, 'sample');
    assert.equal(Commands.run('test.probe', { value: 'legacy' }).data, 'legacy');
    assert.equal(Commands.run('test.probe', { value: 'each' }).errors[0].code, 'invalid-value');
    assert.equal(Commands.run('test.probe', { value: '' }).errors[0].code, 'required');
  });
});
