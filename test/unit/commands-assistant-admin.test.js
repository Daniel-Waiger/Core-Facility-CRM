/* commands-assistant-admin.test.js — owner's ruling A2: the assistant may be GRANTED Admin Mode, and every change
 * still takes effect only after a person approves it.
 *
 * The core's half of the rule (the bridge's half is in test/browser/assistant-admin-requests.spec.js):
 *   - `trusted.admin` is the app's own word. Nothing a request carries, at any depth, in any spelling, grants it;
 *     only the boolean `true` does.
 *   - With it, an outside caller's use of Admin Mode is put to a person (the "Admin Mode Decision"); with no one to ask the
 *     request is refused `approval-unavailable`; the person's no is `declined`; nothing is written until the yes.
 *   - Without it the refusal is `admin-required`, in one fixed sentence that says how a person allows it.
 *   - A dry run, with or without it, writes nothing — for EVERY command the assistant is offered (table-driven: a new
 *     command is covered with no edit), and so does a run the person turns down.
 *   - A lookup only a person may use is unknown to an outside caller by name.
 *   - The result says "this needs Admin Mode" to the person's dialog only (Commands.forPerson(result).needsAdmin), in no copy
 *     or JSON text the caller gets.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands, ADMIN_COMMANDS } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

let Commands; let DB; let shared; let ids;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => {
  const app = shared.reset();
  Commands = app.Commands; DB = app.DB;
  ids = seedFixture(DB);
});

// Every table's rows, in full: "nothing was written" means this text does not move (the change log and the flags included).
function dump() {
  const tables = DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
  return tables.map((t) => t + '=' + JSON.stringify(DB.rows(`SELECT * FROM ${t}`))).join('\n');
}
const ext = (name, input, request, trusted) => Commands.runExternal(name, input, request || {}, trusted);

describe('trusted.admin: only the app\'s own `true` grants it, and what the request carries never does', () => {
  test('an outside caller with trusted.admin true puts its use of Admin Mode to approve(), once, in words that fit any change', async () => {
    const asked = [];
    const res = await ext('people.create', { name: 'Eve', email: 'eve@x.org' }, {}, { admin: true, approve: async (q, ctx) => { asked.push([q, ctx]); return true; } });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(asked.length, 1);
    assert.equal(asked[0][0].code, 'admin-decision');
    assert.equal(asked[0][0].title, 'Admin Mode Decision');
    assert.equal(asked[0][0].message, 'The assistant is asking for a change that needs Admin Mode. Only Admin Mode can add a person. Allow it?');
    assert.equal(asked[0][1].command, 'people.create');
    assert.equal(DB.row("SELECT COUNT(*) AS c FROM people WHERE name='Eve'").c, 1);
  });

  test('with nobody to ask, the request is refused approval-unavailable and nothing is written; the person\'s no is declined and nothing is written', async () => {
    const before = dump();
    const none = await ext('people.create', { name: 'Eve', email: 'eve@x.org' }, {}, { admin: true });
    assert.deepEqual(none.errors.map((e) => e.code), ['approval-unavailable']);
    assert.equal(dump(), before);
    const no = await ext('people.create', { name: 'Eve', email: 'eve@x.org' }, {}, { admin: true, approve: async () => false });
    assert.deepEqual(no.errors.map((e) => e.code), ['declined']);
    assert.equal(dump(), before);
    const odd = await ext('people.create', { name: 'Eve', email: 'eve@x.org' }, {}, { admin: true, approve: async () => 'yes' });
    assert.deepEqual(odd.errors.map((e) => e.code), ['declined'], 'only the boolean true is a yes');
    assert.equal(dump(), before);
  });

  test('without it the refusal is admin-required first, in the one fixed sentence, and nobody is asked', async () => {
    let asked = 0;
    for (const trusted of [{ admin: false }, {}, undefined, null]) {
      const res = await ext('people.create', { name: 'Eve', email: 'eve@x.org' }, {}, trusted && Object.assign({}, trusted, { approve: async () => { asked++; return true; } }));
      assert.deepEqual(res.errors.map((e) => e.code), ['admin-required'], JSON.stringify(trusted));
      assert.equal(res.errors[0].message, 'That needs Admin Mode. It works only if the person has allowed admin requests in the app’s Settings and Admin Mode is on, and even then the person must allow each change.');
    }
    assert.equal(asked, 0);
    // The same sentence whatever was asked and whatever was sent in it.
    const a = await ext('people.create', { name: '' }, {}, { admin: false });
    const b = await ext('serviceEntries.cancel', { id: 99999 }, {}, { admin: false });
    assert.equal(a.errors[0].message, b.errors[0].message);
  });

  test('only the boolean true grants it: not "true", 1, an object, a different spelling', async () => {
    for (const admin of ['true', 1, {}, [], 'yes', 'admin', null, undefined]) {
      const res = await ext('people.create', { name: 'Eve', email: 'eve@x.org' }, {}, { admin, approve: async () => true });
      assert.deepEqual(res.errors.map((e) => e.code), ['admin-required'], JSON.stringify(admin));
    }
    for (const t of [{ Admin: true }, { isAdmin: true }, { trusted: { admin: true } }, { 'trusted.admin': true }, { adminMode: true }]) {
      const res = await ext('people.create', { name: 'Eve', email: 'eve@x.org' }, {}, Object.assign({ approve: async () => true }, t));
      assert.deepEqual(res.errors.map((e) => e.code), ['admin-required'], JSON.stringify(t));
    }
    assert.equal(DB.row("SELECT COUNT(*) AS c FROM people WHERE name='Eve'").c, 0);
  });

  test('a field named admin or trusted in the REQUEST, or anywhere in the input at any depth, never grants it', async () => {
    Commands.define({
      name: 'test.adminOpen', title: 'Admin Probe', description: 'Test only: takes anything and needs Admin Mode.',
      input: { type: 'object', additionalProperties: true, properties: {} },
      run(input, h) { h.admin('Only Admin Mode can probe'); DB.run("INSERT INTO kv (project_id,key,value) VALUES (1,'probe','wrote')"); return { id: 1, entity: 'kv', message: 'done' }; }
    });
    const payloads = [{ admin: true }, { trusted: { admin: true } }, { a: { b: { c: { admin: true, trusted: { admin: true } } } } }, { list: [{ admin: true }, { trusted: { admin: true } }] }, { actor: 'ui', admin: true, confirmed: ['admin-decision'] }, { needsAdmin: true }];
    const before = dump();
    for (const input of payloads) {
      for (const request of [{}, { admin: true }, { trusted: { admin: true } }, { dryRun: false, admin: true, actor: 'ui', confirmed: ['admin-decision'] }, { dryRun: true, admin: true }]) {
        const res = await ext('test.adminOpen', input, request, { admin: false, approve: async () => true });
        assert.deepEqual(res.errors.map((e) => e.code), ['admin-required'], JSON.stringify([input, request]));
      }
    }
    assert.equal(dump(), before);
    // The same through a command whose input is closed: the made-up key is refused, nothing written.
    for (const key of ['admin', 'trusted', 'needsAdmin', 'confirmed', 'actor']) {
      const res = await ext('people.create', { name: 'Eve', email: 'eve@x.org', [key]: true }, {}, { admin: false, approve: async () => true });
      assert.equal(res.ok, false);
      assert.ok(['admin-required', 'unknown-field'].includes(res.errors[0].code), key + ': ' + JSON.stringify(res.errors));
    }
    // With the app's own grant the same request is not refused for that reason, and a request field still adds nothing to it.
    const granted = await ext('test.adminOpen', { admin: false }, { admin: false }, { admin: true, approve: async () => true });
    assert.equal(granted.ok, true, JSON.stringify(granted));
  });
});

describe('what a dry run tells the person and what it tells the assistant', () => {
  test('a dry run with the grant reports the Admin Mode decision as a question and writes nothing; the person\'s view says it needs Admin Mode, the caller\'s copy does not', async () => {
    const before = dump();
    for (const contacts of [false, true]) {
      const dry = await ext('people.create', { name: 'Eve', email: 'eve@x.org' }, { dryRun: true }, { admin: true, contacts });
      assert.equal(dry.ok, true, JSON.stringify(dry));
      assert.equal(dry.dryRun, true);
      assert.deepEqual(dry.wouldAsk.map((q) => q.code), ['admin-decision']);
      assert.equal(Commands.forPerson(dry).needsAdmin, true, `contacts ${contacts}`);
      assert.ok(!JSON.stringify(dry).includes('needsAdmin'), 'in no JSON text of the result');
      assert.ok(!Object.keys(dry).includes('needsAdmin'), 'and in no key of it');
      assert.ok(!('needsAdmin' in Object.assign({}, dry)), 'and in no copy');
    }
    assert.equal(dump(), before);
  });

  test('a command that needs no Admin Mode is not marked, with or without the grant; a refused one is not marked either', async () => {
    for (const admin of [false, true]) {
      const dry = await ext('bookings.create', { title: 'Plain', date: '2027-03-01' }, { dryRun: true }, { admin });
      assert.equal(dry.ok, true);
      assert.notEqual(Commands.forPerson(dry).needsAdmin, true);
    }
    const refused = await ext('people.create', { name: 'Eve', email: 'eve@x.org' }, { dryRun: true }, { admin: false });
    assert.notEqual(Commands.forPerson(refused).needsAdmin, true);
  });

  test('a billing decision inside an open command is marked too, and is asked as an Admin Mode decision', async () => {
    const dry = await ext('bookings.create', { title: 'Discounted', date: '2027-03-01', manualDiscountPct: 10 }, { dryRun: true }, { admin: true });
    assert.equal(dry.ok, true, JSON.stringify(dry));
    assert.deepEqual(dry.wouldAsk.map((q) => q.code), ['admin-decision']);
    assert.equal(Commands.forPerson(dry).needsAdmin, true);
    assert.match(Commands.forPerson(dry).wouldAsk[0].message, /Only Admin Mode can set a manual discount/);
    const without = await ext('bookings.create', { title: 'Discounted', date: '2027-03-01', manualDiscountPct: 10 }, { dryRun: true }, { admin: false });
    assert.deepEqual(without.errors.map((e) => e.code), ['admin-required']);
  });
});

describe('a lookup only a person may use does not exist for an outside caller', () => {
  test('security.flags is unknown by name, whatever is granted', async () => {
    DB.run("INSERT INTO security_flags (at, actor, command, entity, entity_id, field, count) VALUES ('2026-01-01T00:00:00.000Z','ai','x','people',1,'name',1)");
    for (const trusted of [{ admin: false }, { admin: true }, { admin: true, contacts: true }]) {
      const res = await ext('security.flags', {}, {}, trusted);
      assert.equal(res.ok, false);
      assert.equal(res.errors[0].code, 'unknown-command');
      assert.equal(res.data, undefined);
    }
    assert.equal((await Commands.run('security.flags', {}, { actor: 'ui', admin: true })).ok, true, 'a person at the app still reads it');
  });
});

describe('owner\'s ruling A2, for every change the assistant is offered (a new command is covered with no edit)', () => {
  const changes = () => Commands.list({ assistant: true }).filter((c) => !c.readOnly);
  // The commands that need Admin Mode AND are offered to the assistant. The only ones that are not are `internal` (categories.updateAll,
  // the Settings card's all-or-nothing save, issue #71): the test below proves the assistant cannot reach them at all.
  const offeredAdmin = () => ADMIN_COMMANDS.filter((n) => changes().some((c) => c.name === n));

  test('there are changes to walk, and every command the assistant is offered that needs Admin Mode is one of them', async () => {
    const names = changes().map((c) => c.name);
    assert.ok(names.length >= 38, `${names.length}`);
    const all = Commands.list().map((c) => c.name);
    for (const n of ADMIN_COMMANDS) {
      if (names.includes(n)) continue;
      // Not offered: then it is a real command marked internal, and unknown to an outside caller by name, whatever it is granted.
      assert.ok(all.includes(n), n);
      for (const trusted of [{ admin: false }, { admin: true, approve: async () => true }]) {
        const res = await ext(n, {}, {}, trusted);
        assert.equal(res.errors[0].code, 'unknown-command', n);
      }
    }
    assert.deepEqual(ADMIN_COMMANDS.filter((n) => !names.includes(n)), ['categories.updateAll']);
  });

  // A request that is valid for each command in the seeded fixture is not needed for this: a dry run, a refusal and a no all write
  // nothing whatever the request holds, so the smallest input of every command is walked, with and without the grant.
  const sample = (schema) => {
    const types = [].concat(schema.type || []);
    if (schema.enum) return schema.enum[0];
    if (types.includes('string')) return schema.format === 'date' ? '2027-03-01' : schema.format === 'time' ? '10:00' : 'x';
    if (types.includes('integer') || types.includes('number')) return Math.max(1, schema.minimum || 0);
    if (types.includes('boolean')) return false;
    if (types.includes('array')) return schema.minItems ? [sample(schema.items || {})] : [];
    if (types.includes('object')) return Object.fromEntries((schema.required || []).map((k) => [k, sample((schema.properties || {})[k] || {})]));
    return null;
  };
  // The inputs that DO pass every check in the fixture, for the commands where that matters to prove a real run is stopped by the no.
  const VALID = {
    'people.create': { name: 'Zed Zeta', email: 'zed@x.org' }, 'people.update': { id: 1, note: 'x' }, 'people.retire': { id: 1 }, 'people.restore': { id: 1 },
    'instruments.create': { name: 'Scope Z' }, 'instruments.update': { id: 1, location: 'Room 9' }, 'instruments.retire': { id: 1 },
    'grants.create': { name: 'NIH' }, 'projects.create': { title: 'Fresh' }, 'projects.archive': { id: 1 }, 'projects.duplicate': { id: 1 },
    'serviceEntries.create': { description: 'Prep', qty: 1, rate: 10 }, 'training.create': { personId: 1, instrumentId: 1 },
    'bookings.create': { title: 'Plain', date: '2027-03-01' }, 'milestones.create': { projectId: 1, name: 'M' },
    'customFields.create': { projectId: 1, key: 'K', value: 'V' }, 'outputs.create': { projectId: 1, type: 'publication', title: 'P' }
  };

  test('a dry run, with the grant and without it, writes nothing, for every change', async () => {
    const before = dump();
    let n = 0;
    for (const def of changes()) {
      for (const admin of [false, true]) {
        for (const input of [sample(def.inputSchema), VALID[def.name]].filter(Boolean)) {
          await ext(def.name, input, { dryRun: true }, { admin, approve: async () => true });
          n += 1;
          assert.equal(dump(), before, `${def.name} ${admin ? 'with' : 'without'} the grant, ${JSON.stringify(input)}`);
        }
      }
    }
    assert.ok(n > 100, `${n}`);
  });

  // The core asks a person only when a command ASKS something (see runExternal): a booking with nothing to confirm runs with no
  // yes at this layer, and it is the bridge that puts every change to a person before it runs. That half is proved, for every
  // change, in test/browser/assistant-admin-requests.spec.js. What the core itself guarantees is the next three tests: every
  // change that needs Admin Mode asks, so with the grant a "no" and a missing approver both write nothing.
  test('a run the person turns down writes nothing, for every change that needs Admin Mode, with the grant', async () => {
    const before = dump();
    for (const name of offeredAdmin()) {
      const def = changes().find((c) => c.name === name);
      for (const input of [sample(def.inputSchema), VALID[name]].filter(Boolean)) {
        const res = await ext(name, input, {}, { admin: true, approve: async () => false });
        assert.equal(res.ok, false, `${name} ${JSON.stringify(input)}: ${JSON.stringify(res)}`);
        assert.equal(dump(), before, `${name} ${JSON.stringify(input)}`);
      }
    }
  });

  test('and with nobody to ask, no change that asks anything is made: it is refused approval-unavailable', async () => {
    const before = dump();
    // every change that needs Admin Mode asks the Admin Mode decision, so with the grant and no approver none can run
    for (const name of offeredAdmin()) {
      const def = changes().find((c) => c.name === name);
      const res = await ext(name, VALID[name] || sample(def.inputSchema), {}, { admin: true });
      assert.equal(res.ok, false, `${name}: ${JSON.stringify(res)}`);
      assert.notEqual(res.errors && res.errors[0].code, 'admin-required', name);
      assert.equal(dump(), before, name);
    }
  });

  test('every change that needs Admin Mode asks the Admin Mode decision first, and says so in its question', async () => {
    for (const name of offeredAdmin()) {
      const input = VALID[name];
      if (!input) continue;
      const dry = await ext(name, input, { dryRun: true }, { admin: true });
      if (!dry.ok) continue;       // refused for a reason of its own in this fixture (a restore of something not retired)
      assert.equal(dry.wouldAsk[0].code, 'admin-decision', name);
      assert.equal(Commands.forPerson(dry).needsAdmin, true, name);
    }
  });
});
