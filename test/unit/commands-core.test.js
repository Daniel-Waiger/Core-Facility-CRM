/* commands-core.test.js — the contract every command relies on (js/commands.js).
 *
 * These define throwaway commands rather than using a real one, so a failure here is a fault in
 * the core — the registry, the input checker, run() — and not in any one domain's rules.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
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

let shared;
before(async () => { shared = await sharedCommands(); });
beforeEach(() => {
  app = shared.reset();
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

  test('a domain may be camelCase (as in serviceEntries.cancel), but must start lowercase and have a verb', () => {
    const def = (name) => defineNote({ name });
    def('testThings.cancel');
    assert.throws(() => def('TestThings.cancel'), /domain\.verb/);
    assert.throws(() => def('testThings'), /domain\.verb/);
    assert.throws(() => def('test-things.cancel'), /domain\.verb/);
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
    // No id in the answer: the row it belonged to is gone, and the next real insert gets that number.
    assert.deepEqual(dry, { ok: true, command: 'test.addPerson', message: 'Registered Dana', dryRun: true });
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

  test('one yes answers one question: a second question under the same code is asked in its turn', () => {
    defineNote({
      run(input, h) {
        h.confirm('same', { title: 'First', message: 'first question' });
        h.call('test.inner', {});
        DB.run("INSERT INTO people (name, type) VALUES (?, 'PI')", [input.name]);
        return { message: 'ok' };
      }
    });
    Commands.define({
      name: 'test.inner', title: 'T', description: 'D', input: { type: 'object', properties: {} },
      run(input, h) { h.confirm('same', { title: 'Second', message: 'second question' }); return {}; }
    });
    assert.equal(Commands.run('test.addPerson', { name: 'A' }).confirm.title, 'First');
    assert.equal(Commands.run('test.addPerson', { name: 'A' }, { confirmed: ['same'] }).confirm.title, 'Second');
    assert.equal(count('people'), 0);
    assert.equal(Commands.run('test.addPerson', { name: 'A' }, { confirmed: ['same', 'same'] }).ok, true);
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
    assert.deepEqual(res.confirm, { code: 'duplicate-name', title: 'Duplicate Name', message: 'There is already a person named "Alice". Continue anyway?', confirmText: 'Continue' });
    assert.equal(Commands.run('test.probe', { value: 'Alice', id: ids.alice }).data, 'ok');
    assert.equal(Commands.run('test.probe', { value: 'Alice' }, { confirmed: ['duplicate-name'] }).data, 'ok');
  });

  test('distinctName sees through accents\' case and a pasted direction mark, which SQL LOWER() does not', () => {
    DB.run("INSERT INTO people (name, type) VALUES ('Émilie Durand', 'PhD'), ('דנה לוי', 'PhD')");
    probe((input, h) => { h.distinctName('people', 'name', input.value, { label: 'person' }); return 'ok'; });
    assert.equal(Commands.run('test.probe', { value: 'émilie durand' }).confirm.code, 'duplicate-name');
    assert.equal(Commands.run('test.probe', { value: 'ÉMILIE DURAND' }).confirm.code, 'duplicate-name');
    assert.equal(Commands.run('test.probe', { value: '\u202bדנה לוי' }).confirm.code, 'duplicate-name');
    assert.equal(Commands.fold('Da\u00adna\u200b'), 'dana', 'a soft hyphen or zero-width space an older record may hold is not part of the name');
    assert.equal(Commands.run('test.probe', { value: 'Emilie Durand' }).data, 'ok', 'a different spelling is a different name');
  });

  test('labs: everyone\'s lab plus the facility\'s own list, without the "Other" button', () => {
    DB.addVocab('ORG', 'Vocab Only Lab');
    DB.run("INSERT INTO group_discounts (org, percent) VALUES ('Discount Only Lab', 10)");
    assert.deepEqual(Commands.knownLabs(), ['Bio Lab', 'Core', 'Vocab Only Lab']);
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

describe('review fixes: the core cannot be talked round', () => {
  test('a read-only command that tries to write changes nothing', () => {
    Commands.define({
      name: 'test.sneaky', title: 'Sneaky', description: 'Claims to be a lookup.', readOnly: true,
      input: { type: 'object', properties: {} },
      run() { DB.run("INSERT INTO people (name, type) VALUES ('Ghost', 'PI')"); return { data: count('people'), message: '' }; }
    });
    const res = Commands.run('test.sneaky', {});
    assert.equal(res.data, 1, 'the handler saw its own write');
    assert.equal(count('people'), 0, 'and it was rolled back');
    assert.equal(count('change_log'), 0);
  });

  test('a dry run does not ask for an autosave', () => {
    defineNote();
    let saving = 0;
    globalThis.App = { onSaving() { saving++; } };
    try {
      Commands.run('test.addPerson', { name: 'Dana' }, { dryRun: true });
      assert.equal(saving, 0, 'a dry run must not mark the database as changed');
      Commands.run('test.addPerson', { name: 'Dana' });
      assert.ok(saving > 0, 'a real run does');
    } finally { delete globalThis.App; }
  });

  test('the schema an AI is shown cannot be loosened through list() or by the file that defined it', () => {
    const input = { type: 'object', properties: { name: { type: 'string' }, rate: { type: 'number' } }, required: ['name'] };
    Commands.define({ name: 'test.frozen', title: 'T', description: 'D', input, run: () => ({ message: '' }) });
    input.properties.rate.type = 'string';                                  // the definer changes its own object afterwards
    const shown = Commands.list().find((c) => c.name === 'test.frozen').inputSchema;
    delete shown.additionalProperties;                                      // a caller edits what list() gave it
    shown.properties.rate.type = 'string';
    assert.equal(Commands.run('test.frozen', { name: 'A', rate: '5' }).errors[0].code, 'invalid-type');
    assert.equal(Commands.run('test.frozen', { name: 'A', bogus: 1 }).errors[0].code, 'unknown-field');
  });

  test('a handler cannot alter the caller\'s input, and input that is not plain data is refused', () => {
    defineNote({ run(input) { input.name = 'changed'; return { message: '' }; } });
    const sent = { name: 'Dana' };
    Commands.run('test.addPerson', sent);
    assert.equal(sent.name, 'Dana');
    const circular = { name: 'Dana' }; circular.self = circular;
    assert.equal(Commands.run('test.addPerson', circular).errors[0].code, 'invalid-input');
  });

  test('a schema may only promise what is enforced: an unknown keyword or format is refused at define()', () => {
    const def = (props) => Commands.define({ name: 'test.schema' + Math.random().toString(36).slice(2, 8).replace(/[0-9]/g, 'x'), title: 'T', description: 'D', input: { type: 'object', properties: props }, run: () => ({ message: '' }) });
    assert.throws(() => def({ a: { type: 'string', pattern: '^a$' } }), /"pattern", which is not enforced/);
    assert.throws(() => def({ a: { type: 'string', format: 'email' } }), /only "date" and "time"/);
    assert.throws(() => def({ a: { description: 'no type' } }), /has no type/);
    assert.throws(() => def({ a: { type: 'array', items: { type: 'object', properties: { b: { type: 'text' } } } } }), /unknown type "text"/);
    assert.throws(() => Commands.define({ name: 'test.req', title: 'T', description: 'D', input: { type: 'object', properties: {}, required: ['ghost'] }, run: () => ({ message: '' }) }), /requires "ghost"/);
  });

  test('a misspelled key inside a nested object is refused like one at the top level', () => {
    Commands.define({
      name: 'test.nested', title: 'T', description: 'D', readOnly: true,
      input: { type: 'object', properties: { staff: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'object', properties: { id: { type: 'integer' }, start: { type: 'string', format: 'time' } }, required: ['id'] } } } },
      run: () => ({ message: '' })
    });
    assert.equal(Commands.run('test.nested', { staff: [{ id: 1, start: '09:00' }] }).ok, true);
    assert.deepEqual(Commands.run('test.nested', { staff: [{ id: 1, strat: '09:00' }] }).errors.map((e) => [e.code, e.field]), [['unknown-field', 'staff[0].strat']]);
    assert.equal(Commands.run('test.nested', { staff: [] }).errors[0].code, 'too-few');
    assert.equal(Commands.run('test.nested', { staff: [{ id: 1 }, { id: 2 }, { id: 3 }] }).errors[0].code, 'too-many');
  });

  test('h.line removes line breaks a single-line box could never hold; h.clean keeps them', () => {
    let seen;
    Commands.define({ name: 'test.line', title: 'T', description: 'D', readOnly: true, input: { type: 'object', properties: { v: { type: 'string' } } }, run(input, h) { seen = [h.line(input.v), h.clean(input.v)]; return { message: '' }; } });
    Commands.run('test.line', { v: '  https://x.org/a\r\nb ' });
    assert.deepEqual(seen, ['https://x.org/ab', 'https://x.org/a\r\nb']);
  });

  test('an integer field refuses a fraction', () => {
    defineNote();
    assert.equal(Commands.run('test.addPerson', { name: 'A', ids: [1.5] }).errors[0].code, 'invalid-type');
  });

  test('year 0000 is not a year, and February is right for a year below 100', () => {
    assert.equal(Commands.isCalendarDay('0000-01-01'), false);
    assert.equal(Commands.isCalendarDay('0004-02-29'), true);
    assert.equal(Commands.isCalendarDay('0005-02-29'), false);
    assert.equal(Commands.isCalendarDay('2100-02-29'), false);
    assert.equal(Commands.isCalendarDay('2000-02-29'), true);
  });

  test('a stored value with a trailing space stays editable and is not altered by the save', () => {
    let out;
    Commands.define({
      name: 'test.oneOf', title: 'T', description: 'D', readOnly: true,
      input: { type: 'object', properties: { value: { type: 'string' } } },
      run(input, h) { out = h.oneOf(h.clean(input.value), ['PhD'], { field: 'type', label: 'Position / Role', current: 'Visiting ' }); return { message: '' }; }
    });
    assert.equal(Commands.run('test.oneOf', { value: 'Visiting ' }).ok, true);
    assert.equal(out, 'Visiting ');
  });

  test('h.call runs another command as a step of this one: same transaction, its rules apply, each step logged', () => {
    defineNote();
    Commands.define({
      name: 'test.pair', title: 'T', description: 'D',
      input: { type: 'object', properties: { first: { type: 'string' }, second: { type: 'string' } } },
      run(input, h) {
        const a = h.call('test.addPerson', { name: input.first });
        h.call('test.addPerson', { name: input.second });
        return { id: a.id, entity: 'people', message: 'pair' };
      }
    });
    assert.equal(Commands.run('test.pair', { first: 'A', second: '' }).errors[0].code, 'required');
    assert.equal(count('people'), 0, 'the first insert was undone when the second step refused');
    assert.equal(Commands.run('test.pair', { first: 'A', second: 'B' }).ok, true);
    assert.equal(count('people'), 2);
    // Each step is logged under the record it made, then the outer command.
    assert.deepEqual(DB.rows('SELECT command, entity_id FROM change_log ORDER BY id'),
      [{ command: 'test.addPerson', entity_id: 1 }, { command: 'test.addPerson', entity_id: 2 }, { command: 'test.pair', entity_id: 1 }]);
  });
});

describe('change_log stays small and forgets what was deleted', () => {
  test('every successful write is logged, even a repeat of the same input — the same input can be a different change', () => {
    defineNote();
    let counter = 0;
    Commands.define({
      name: 'test.next', title: 'T', description: 'D',
      input: { type: 'object', properties: { id: { type: 'integer' }, code: { type: 'string' } } },
      // Like a blank project code that is regenerated, or a discount re-applied after the lab's
      // rate moved: the input is identical, the result is not.
      run(input) { counter += 1; DB.run('UPDATE people SET note=? WHERE id=?', ['gen-' + counter, input.id]); return { id: input.id, entity: 'people', message: 'Person updated' }; }
    });
    const id = Commands.run('test.addPerson', { name: 'Dana' }).id;
    Commands.run('test.next', { id, code: '' });
    Commands.run('test.next', { id, code: '' });
    assert.equal(DB.row('SELECT note FROM people WHERE id=?', [id]).note, 'gen-2');
    assert.equal(DB.rows("SELECT id FROM change_log WHERE command='test.next'").length, 2, 'both changes are on record');
  });

  test('a long input is cut', () => {
    defineNote();
    Commands.run('test.addPerson', { name: 'x'.repeat(10000) });
    assert.ok(DB.row('SELECT LENGTH(input) AS n FROM change_log').n <= 4001);
  });

  test('only the newest 2000 lines are kept', () => {
    defineNote();
    DB.transaction(() => {
      for (let i = 0; i < 2005; i++) DB.run("INSERT INTO change_log (at, actor, command) VALUES ('t', 'ui', 'old')");
    });
    Commands.run('test.addPerson', { name: 'Dana' });
    assert.equal(count('change_log'), 2000);
    assert.equal(DB.row('SELECT command FROM change_log ORDER BY id DESC LIMIT 1').command, 'test.addPerson');
  });

  test('a person created as a step of another command is blanked from the log when deleted, wherever they were typed', () => {
    defineNote();
    Commands.define({
      name: 'test.projectWithPerson', title: 'T', description: 'D',
      input: { type: 'object', properties: { title: { type: 'string' }, newPerson: { type: 'object', properties: { name: { type: 'string' } } } } },
      run(input, h) {
        const made = h.call('test.addPerson', { name: input.newPerson.name });
        DB.run("INSERT INTO projects (title, code, status, pi_id) VALUES (?, 'T-1', 'Active', ?)", [input.title, made.id]);
        // What was typed about the person is recorded once, on the person's own line.
        return { id: h.lastId(), entity: 'projects', message: 'made', logInput: { title: input.title, personId: made.id } };
      }
    });
    Commands.define({
      name: 'test.remove', title: 'T', description: 'D', destructive: true,
      input: { type: 'object', properties: { id: { type: 'integer' } } },
      run(input) { DB.run('DELETE FROM people WHERE id=?', [input.id]); return { id: input.id, entity: 'people', message: 'gone', data: { outcome: 'deleted' } }; }
    });
    Commands.run('test.projectWithPerson', { title: 'P', newPerson: { name: 'secret.person@private.org' } });
    DB.run('UPDATE projects SET pi_id=NULL');
    Commands.run('test.remove', { id: 1 });
    const all = DB.rows('SELECT input FROM change_log').map((r) => r.input).join(' | ');
    assert.equal(all.includes('secret.person@private.org'), false, all);
  });

  test('deleting a record blanks what was typed into it in earlier lines, and keeps the lines', () => {
    defineNote();
    Commands.define({
      name: 'test.remove', title: 'T', description: 'D', destructive: true,
      input: { type: 'object', properties: { id: { type: 'integer' } } },
      run(input) { DB.run('DELETE FROM people WHERE id=?', [input.id]); return { id: input.id, entity: 'people', message: 'gone', data: { outcome: 'deleted' } }; }
    });
    const a = Commands.run('test.addPerson', { name: 'Private Person' });
    const b = Commands.run('test.addPerson', { name: 'Someone Else' });
    Commands.run('test.remove', { id: a.id });
    const rows = DB.rows('SELECT entity_id, summary, input FROM change_log ORDER BY id');
    assert.deepEqual(rows.map((r) => r.input), ['', '{"name":"Someone Else"}', '']);
    assert.equal(rows[0].summary, 'Registered Private Person', 'the line itself stays');
    assert.equal(rows[1].entity_id, b.id);
  });
});

describe('Commands.runExternal: an outside caller is believed about nothing but its input', () => {
  function defineGuardedDelete() {
    Commands.define({
      name: 'test.guarded', title: 'T', description: 'D', destructive: true,
      input: { type: 'object', properties: { id: { type: 'integer' }, waive: { type: 'boolean' } }, required: ['id'] },
      run(input, h) {
        if (input.waive) h.admin('Only Admin Mode can waive a charge');
        h.confirm('delete', { title: 'Delete Person', message: `Delete person ${input.id}?`, confirmText: 'Delete', danger: true });
        DB.run('DELETE FROM people WHERE id=?', [input.id]);
        return { id: input.id, entity: 'people', message: `deleted at ${h.now().getFullYear()}` };
      }
    });
    DB.run("INSERT INTO people (name, type) VALUES ('A', 'PI'), ('B', 'PI')");
  }

  test('confirmed, admin, actor and now smuggled into the request are ignored', async () => {
    defineGuardedDelete();
    const forged = { confirmed: ['delete'], admin: true, actor: 'ui', now: new Date('2001-01-01T00:00:00Z') };
    const res = await Commands.runExternal('test.guarded', { id: 1 }, forged, {});
    assert.equal(res.errors[0].code, 'approval-unavailable');
    assert.equal(count('people'), 2);
    const waive = await Commands.runExternal('test.guarded', { id: 1, waive: true }, forged, { approve: async () => true });
    assert.equal(waive.errors[0].code, 'admin-required');
  });

  test('a confirmation is answered by the person, through the app, for exactly the change asked', async () => {
    defineGuardedDelete();
    const asked = [];
    const approve = async (confirm, what) => { asked.push([confirm.code, what.command, what.input.id]); return true; };
    const res = await Commands.runExternal('test.guarded', { id: 2 }, {}, { approve, contacts: true });
    assert.equal(res.ok, true);
    assert.deepEqual(asked, [['delete', 'test.guarded', 2]]);
    assert.equal(res.message, `deleted at ${new Date().getFullYear()}`, 'the real clock, not a supplied one');
    assert.deepEqual(DB.rows('SELECT actor, entity_id FROM change_log'), [{ actor: 'ai', entity_id: 2 }]);
    assert.equal(count('people'), 1);
    // Contact details hidden (the default): the assistant is told a fixed sentence made from the title, not the command's own words.
    DB.run("INSERT INTO people (name, type) VALUES ('C', 'PI')");
    const hidden = await Commands.runExternal('test.guarded', { id: 3 }, {}, { approve });
    assert.equal(hidden.message, 'T: done.');
  });

  test('anything but a clear yes is a no', async () => {
    defineGuardedDelete();
    for (const answer of [false, undefined, null, 'yes', 1]) {
      const res = await Commands.runExternal('test.guarded', { id: 1 }, {}, { approve: async () => answer });
      assert.equal(res.errors[0].code, 'declined');
    }
    assert.equal(count('people'), 2);
  });

  test('Admin Mode comes from the app, never from the caller', async () => {
    defineGuardedDelete();
    const res = await Commands.runExternal('test.guarded', { id: 1, waive: true }, {}, { admin: true, approve: async () => true });
    assert.equal(res.ok, true);
  });

  test('a choice the outside caller fills in itself is put to a person before anything is written', async () => {
    Commands.define({
      name: 'test.billing', title: 'T', description: 'D',
      input: { type: 'object', properties: { billing: { type: 'string' } } },
      run(input, h) {
        const billing = h.choice('billing', { title: 'Cancel Entry', message: 'Keep the charge or waive it?', options: [{ value: 'keep', label: 'Keep Charge' }, { value: 'waive', label: 'Waive Charge' }] });
        DB.run("INSERT INTO people (name, type, note) VALUES ('x', 'PI', ?)", [billing]);
        return { message: billing };
      }
    });
    // In the app the person pressed the button: no second question.
    assert.equal(Commands.run('test.billing', { billing: 'waive' }, { admin: true }).ok, true);
    // From outside, even with Admin Mode on in the app, a person is asked — and told what was chosen.
    const asked = [];
    const no = await Commands.runExternal('test.billing', { billing: 'waive' }, {}, { admin: true, approve: async (c) => { asked.push(c); return false; } });
    assert.equal(no.errors[0].code, 'declined');
    assert.equal(asked[0].message, 'Keep the charge or waive it? The assistant chose: Waive Charge.');
    assert.equal(asked[0].confirmText, 'Waive Charge');
    assert.equal(count('people'), 1, 'only the in-app run wrote');
    const yes = await Commands.runExternal('test.billing', { billing: 'waive' }, {}, { admin: true, approve: async () => true });
    assert.equal(yes.ok, true);
    // With the field left out, the choice itself goes back to the caller.
    const open = await Commands.runExternal('test.billing', {}, {}, { admin: true, approve: async () => true });
    assert.deepEqual(open.choice.options.map((x) => x.value), ['keep', 'waive']);
  });

  test('a yes is bound to the question that was read: if the record changes meanwhile, the person is asked again', async () => {
    Commands.define({
      name: 'test.waive', title: 'T', description: 'D', destructive: true,
      input: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
      run(input, h) {
        const p = h.need('people', input.id, 'Person');
        h.confirm('waive', { title: 'Waive Charge', message: `Waive the $${p.rate} charge?`, confirmText: 'Waive' });
        DB.run("UPDATE people SET note='waived ' || rate WHERE id=?", [input.id]);
        return { id: input.id, entity: 'people', message: 'waived' };
      }
    });
    DB.run("INSERT INTO people (name, type, rate) VALUES ('A', 'PI', 100)");
    const asked = [];
    const approve = async (confirm) => {
      asked.push(confirm.message);
      // While the person is reading "$100", something else raises the charge.
      if (asked.length === 1) DB.run('UPDATE people SET rate=700 WHERE id=1');
      return true;
    };
    const res = await Commands.runExternal('test.waive', { id: 1 }, {}, { approve });
    assert.equal(res.ok, true);
    assert.deepEqual(asked, ['Waive the $100 charge?', 'Waive the $700 charge?'], 'the changed question was put again');
    assert.equal(DB.row('SELECT note FROM people WHERE id=1').note, 'waived 700.0', 'what ran is what was last agreed to');
  });

  test('the caller cannot swap the target while the person is deciding, and the approver cannot alter what runs', async () => {
    defineGuardedDelete();
    const sent = { id: 2 };
    const approve = async (confirm, what) => {
      sent.id = 1;                 // the caller mutates its own object mid-question
      what.input.id = 1;           // …and so does a careless (or hostile) approver
      confirm.code = 'something';
      return true;
    };
    const res = await Commands.runExternal('test.guarded', sent, {}, { approve });
    assert.equal(res.ok, true);
    assert.deepEqual(DB.rows('SELECT id FROM people').map((r) => r.id), [1], 'person 2 — the one asked about — was deleted, not person 1');
  });

  test('a dry run asks nobody, writes nothing, and reports every confirmation the real run would need', async () => {
    defineGuardedDelete();
    let asked = 0;
    const res = await Commands.runExternal('test.guarded', { id: 1 }, { dryRun: true }, { approve: async () => { asked++; return true; } });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.deepEqual(res.wouldAsk.map((c) => c.code), ['delete']);
    assert.equal(asked, 0);
    assert.equal(count('people'), 2);
    assert.equal(count('change_log'), 0);
  });
});

describe('size limits for an outside caller', () => {
  function defineEcho() {
    Commands.define({
      name: 'test.echo', title: 'T', description: 'D',
      input: { type: 'object', properties: { note: { type: 'string' }, list: { type: 'array', items: { type: 'object', additionalProperties: true } } } },
      run(input) { return { message: 'ok' }; }
    });
  }
  const long = 'x'.repeat(20001);

  test('refuses a string over 20,000 characters and a list over 500 items, at any depth, naming the field', async () => {
    defineEcho();
    let r = await Commands.runExternal('test.echo', { note: long }, {}, {});
    assert.deepEqual([r.ok, r.errors[0].code, r.errors[0].field], [false, 'too-large', 'note']);
    r = await Commands.runExternal('test.echo', { list: [{ deep: { text: long } }] }, {}, {});
    assert.equal(r.errors[0].code, 'too-large');
    // The keys under `list` are text the caller made up, so the field stops at the last name the command has (owner's ruling D1).
    assert.equal(r.errors[0].field, 'list[0]');
    r = await Commands.runExternal('test.echo', { list: [{ deep: { text: long } }] }, {}, { contacts: true });
    assert.equal(r.errors[0].field, 'list[0].deep.text', 'with contact details allowed the path is whole');
    r = await Commands.runExternal('test.echo', { list: new Array(501).fill({}) }, {}, {});
    assert.deepEqual([r.errors[0].code, r.errors[0].field], ['too-large', 'list']);
  });

  test('the limits themselves are accepted', async () => {
    defineEcho();
    const r = await Commands.runExternal('test.echo', { note: 'x'.repeat(20000), list: new Array(500).fill({}) }, {}, {});
    assert.equal(r.ok, true);
  });

  test('a person in the app is not limited', () => {
    defineEcho();
    assert.equal(Commands.run('test.echo', { note: long, list: new Array(600).fill({}) }, { actor: 'ui' }).ok, true);
  });
});

describe('an assistant\'s Admin Mode billing choice is one question', () => {
  function defineWaive() {
    Commands.define({
      name: 'test.waive', title: 'T', description: 'D',
      input: { type: 'object', properties: { billing: { type: 'string', enum: ['keep', 'waive'] }, discount: { type: 'number' } } },
      run(input, h) {
        if (input.billing === 'waive') h.admin('Only Admin Mode can waive', { coveredByChoice: 'billing' });
        if (input.discount) h.admin('Only Admin Mode can discount');
        h.choice('billing', { title: 'Waive', message: 'Waive the charge?', options: [{ value: 'keep', label: 'Keep' }, { value: 'waive', label: 'Waive' }] });
        return { message: 'done' };
      }
    });
  }

  test('asks the choice question only, and still refuses without Admin Mode', async () => {
    defineWaive();
    const asked = [];
    const approve = async (c) => { asked.push(c.code); return true; };
    const r = await Commands.runExternal('test.waive', { billing: 'waive' }, {}, { admin: true, approve });
    assert.equal(r.ok, true);
    assert.deepEqual(asked, ['choice-billing-waive']);
    const no = await Commands.runExternal('test.waive', { billing: 'waive' }, {}, { admin: false, approve });
    assert.equal(no.errors[0].code, 'admin-required');
  });

  test('a decision with no choice behind it still asks admin-decision', async () => {
    defineWaive();
    const asked = [];
    const r = await Commands.runExternal('test.waive', { billing: 'keep', discount: 10 }, {}, { admin: true, approve: async (c) => { asked.push(c.code); return true; } });
    assert.equal(r.ok, true);
    assert.deepEqual(asked, ['admin-decision', 'choice-billing-keep']);
  });
});
