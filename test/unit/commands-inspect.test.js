/* commands-inspect.test.js — `trusted.inspect`, the approval dialog's way to read what a change WOULD leave behind (review of 1.16.0, fourth round).
 *
 * The dialog's "Will Be" used to be built from what the assistant typed, while the command normalises, resolves or ignores some of it. So the core
 * lets the app hand `runExternal` a read-only function that is run INSIDE a dry run, after the command ran and before its changes are rolled back; what
 * it returns is `Commands.forPerson(dry).after`, the person's copy, and never the assistant's. The guarantees, each with a test:
 *   - it runs only for a dry run, only when the APP supplied it (never from a request, an input, or a person's own run), and never for a lookup;
 *   - it is not called for a refused command, nor for a run that stopped to ask a question (only the run that completes);
 *   - it sees the records as the command left them, and anything it writes is rolled back with the preview;
 *   - an exception in it changes nothing about the result, and then there is no `after`;
 *   - it is handed a copy of the result, so it cannot alter the answer;
 *   - `after` is in no copy, spread or JSON text the assistant gets, with contact details hidden or shown.
 * and its second half, `trusted.settle` (fifth review): called once, synchronously, right after the dry run's rollback with what `inspect` returned, so
 * that the records can be read as they WERE; under the same rules (dry run only, the app's own, never without `inspect`, a throw leaves no `after`).
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => {
  const app = shared.reset();
  Commands = app.Commands; DB = app.DB;
  seedFixture(DB);
});

function dump() {
  const tables = DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
  return tables.map((t) => t + '=' + JSON.stringify(DB.rows(`SELECT * FROM ${t}`))).join('\n');
}
const ext = (name, input, request, trusted) => Commands.runExternal(name, input, request || {}, trusted);
const NEW = { name: 'Zed Zeta', email: 'zed@inspect-example.org', orcid: 'https://orcid.org/0000-0002-1825-0097' };

describe('what inspect sees, and what it cannot do', () => {
  test('it reads the records the dry run left behind, with the id the command made, and they are gone again afterwards', async () => {
    const seen = [];
    const before = dump();
    const dry = await ext('people.create', NEW, { dryRun: true }, {
      admin: true,
      inspect: (res) => { seen.push(res); return DB.row('SELECT name, orcid FROM people WHERE id = ?', [res.id]); }
    });
    assert.equal(dry.ok, true, JSON.stringify(dry));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].ok, true);
    assert.equal(seen[0].command, 'people.create');
    assert.ok(Number.isInteger(seen[0].id), 'it is handed the id the command made, which the dry run itself withholds');
    assert.equal('id' in dry, false, 'the answer still carries none');
    assert.deepEqual(Commands.forPerson(dry).after, { name: 'Zed Zeta', orcid: '0000-0002-1825-0097' }, 'the stored form, not the typed one');
    assert.equal(dump(), before, 'and the dry run left nothing behind');
  });

  test('it runs for a dry run only: a real run and a lookup never call it', async () => {
    let calls = 0;
    const inspect = () => { calls += 1; return { x: 1 }; };
    const real = await ext('people.create', NEW, {}, { admin: true, inspect, approve: async () => true });
    assert.equal(real.ok, true, JSON.stringify(real));
    assert.equal(calls, 0, 'a real run');
    assert.equal(Commands.forPerson(real).after, undefined);
    const look = await ext('people.find', { query: 'Zed' }, { dryRun: true }, { inspect });
    assert.equal(look.ok, true);
    assert.equal(calls, 0, 'a lookup, even asked as a dry run');
    const asked = await ext('people.find', { query: 'Zed' }, {}, { inspect });
    assert.equal(asked.ok, true);
    assert.equal(calls, 0);
  });

  test('it is the app\'s alone: nothing in a request, an input or a person\'s own run can supply one', async () => {
    let calls = 0;
    const inspect = () => { calls += 1; return { x: 1 }; };
    // in the request (which may say only dryRun) and in the input (a function is not data: the private copy of the input drops it)
    const viaRequest = await ext('people.create', NEW, { dryRun: true, inspect }, { admin: true });
    assert.equal(viaRequest.ok, true);
    const viaInput = await ext('people.create', Object.assign({ inspect }, NEW), { dryRun: true }, { admin: true });
    assert.equal(viaInput.ok, true);
    assert.equal(Commands.forPerson(viaInput).after, undefined);
    // a string or any non-function from the app is not a reader
    for (const bad of ['SELECT 1', 7, {}, null, true]) {
      const r = await ext('people.create', NEW, { dryRun: true }, { admin: true, inspect: bad });
      assert.equal(r.ok, true);
      assert.equal(Commands.forPerson(r).after, undefined);
    }
    // a person's own run (Commands.run) takes no such function, in ctx or anywhere else
    const own = Commands.run('people.create', NEW, { actor: 'ui', admin: true, dryRun: true, inspect });
    assert.equal(own.ok, true);
    const ai = Commands.run('people.create', NEW, { actor: 'ai', admin: true, dryRun: true, inspect });
    assert.ok(ai && typeof ai.ok === 'boolean');
    assert.equal(ai.after, undefined);
    assert.equal(calls, 0);
    assert.equal(Commands.forPerson(viaRequest).after, undefined);
  });

  test('it is not called for a refused command, nor for a run that stopped to ask: only the run that completes', async () => {
    let calls = 0;
    const inspect = () => { calls += 1; return 'seen'; };
    const refused = await ext('people.create', { name: '' }, { dryRun: true }, { admin: true, inspect });
    assert.equal(refused.ok, false);
    assert.equal(calls, 0, 'refused');
    const noAdmin = await ext('people.create', NEW, { dryRun: true }, { admin: false, inspect });
    assert.equal(noAdmin.ok, false);
    assert.equal(calls, 0, 'refused for lack of Admin Mode');
    // A namesake is a question. The dry run answers it as would-ask, and inspects the one run that then completes.
    DB.run("INSERT INTO people (name, type, organization, email, is_staff, rate) VALUES ('Zed Zeta','PI','X','other@inspect-example.org',0,0)");
    const asked = await ext('people.create', NEW, { dryRun: true }, { admin: true, inspect });
    assert.equal(asked.ok, true, JSON.stringify(asked));
    assert.ok(Array.isArray(asked.wouldAsk) && asked.wouldAsk.length >= 1, 'the question is reported');
    assert.equal(calls, 1, 'once, for the run that completed');
    assert.equal(Commands.forPerson(asked).after, 'seen');
  });

  test('anything it writes is rolled back with the preview, and the result is the same as without it', async () => {
    const plain = await ext('people.create', NEW, { dryRun: true }, { admin: true });
    const before = dump();
    const writing = await ext('people.create', NEW, { dryRun: true }, {
      admin: true,
      inspect: () => {
        DB.run("INSERT INTO people (name, type, organization, is_staff, rate) VALUES ('Planted','PI','X',0,0)");
        DB.run("UPDATE people SET name = 'Vandalised' WHERE id = 1");
        DB.run("INSERT INTO app_config (key, value) VALUES ('planted', '1')");
        return DB.row("SELECT COUNT(*) AS c FROM people WHERE name = 'Planted'");
      }
    });
    assert.equal(dump(), before, 'every write was rolled back');
    assert.deepEqual(Commands.forPerson(writing).after, { c: 1 }, 'it did see its own write while the preview was open');
    assert.equal(JSON.stringify(writing), JSON.stringify(plain), 'and the answer is exactly the one a run without it gives');
    // after the preview a real run is unaffected too
    const real = await ext('people.create', NEW, {}, { admin: true, approve: async () => true });
    assert.equal(real.ok, true, JSON.stringify(real));
    assert.equal(DB.row("SELECT COUNT(*) AS c FROM people WHERE name = 'Planted'").c, 0);
  });

  test('an exception in it changes nothing about the result, and then there is no `after`', async () => {
    const plain = await ext('people.create', NEW, { dryRun: true }, { admin: true });
    const before = dump();
    const broken = await ext('people.create', NEW, { dryRun: true }, { admin: true, inspect: () => { throw new Error('boom'); } });
    assert.equal(broken.ok, true, JSON.stringify(broken));
    assert.equal(JSON.stringify(broken), JSON.stringify(plain));
    assert.equal(Commands.forPerson(broken).after, undefined);
    assert.equal(dump(), before);
    const bad = await ext('people.create', NEW, { dryRun: true }, { admin: true, inspect: () => { DB.run('INSERT INTO no_such_table VALUES (1)'); } });
    assert.equal(bad.ok, true);
    assert.equal(Commands.forPerson(bad).after, undefined, 'a failed read is not an empty one');
    assert.equal(dump(), before);
    // and the next dry run is a normal one (the preview did not stay open)
    const next = await ext('people.create', NEW, { dryRun: true }, { admin: true, inspect: () => 7 });
    assert.equal(Commands.forPerson(next).after, 7);
  });

  test('it is handed a copy of the result: changing it changes nothing in the answer', async () => {
    const plain = await ext('people.create', NEW, { dryRun: true }, { admin: true });
    const meddling = await ext('people.create', NEW, { dryRun: true }, {
      admin: true,
      inspect: (res) => { res.ok = false; res.message = 'tampered'; res.data = { forged: true }; res.id = 999; delete res.command; return 'done'; }
    });
    assert.equal(JSON.stringify(meddling), JSON.stringify(plain));
    assert.equal(Commands.forPerson(meddling).after, 'done');
  });
});

describe('`after` is the person\'s: it is in no copy the assistant gets', () => {
  // What the reader returns holds a contact detail and a marker word, so a leak is easy to see.
  const SECRET = 'zed@inspect-example.org';
  const inspect = () => ({ email: SECRET, marker: 'AFTER-ONLY-TEXT-7731' });
  const clean = (res) => {
    assert.equal(JSON.stringify(res).includes(SECRET), false, 'the stored detail is not in the answer');
    assert.equal(JSON.stringify(res).includes('AFTER-ONLY-TEXT-7731'), false);
    assert.equal(Object.keys(res).includes('after'), false, 'not a key');
    assert.equal(JSON.stringify(Object.assign({}, res)).includes('after'), false, 'not in a copy');
    assert.equal(JSON.stringify({ ...res }).includes('AFTER-ONLY'), false, 'not in a spread');
    assert.equal(JSON.stringify(JSON.parse(JSON.stringify(res))).includes('AFTER-ONLY'), false, 'not after a round trip');
    assert.equal(Object.getOwnPropertyNames(res).includes('after') ? Object.getOwnPropertyDescriptor(res, 'after').enumerable : false, false, 'if it is there at all, it is not enumerable');
  };

  test('with contact details hidden (the default): the assistant\'s copy is constructed and never holds it; the person\'s copy does', async () => {
    const dry = await ext('people.create', NEW, { dryRun: true }, { admin: true, inspect });
    assert.equal(dry.ok, true, JSON.stringify(dry));
    clean(dry);
    assert.equal('after' in dry, false, 'the constructed copy has no such property at all');
    assert.deepEqual(Commands.forPerson(dry).after, { email: SECRET, marker: 'AFTER-ONLY-TEXT-7731' });
  });

  test('with contact details shown: it is still not enumerable, so it is in no JSON text, spread or copy', async () => {
    const dry = await ext('people.create', NEW, { dryRun: true }, { admin: true, contacts: true, inspect });
    assert.equal(dry.ok, true, JSON.stringify(dry));
    clean(dry);
    assert.deepEqual(Commands.forPerson(dry).after, { email: SECRET, marker: 'AFTER-ONLY-TEXT-7731' });
  });

  test('a dry run that was refused, and one that asked a question, carry none either', async () => {
    const refused = await ext('people.create', { name: '' }, { dryRun: true }, { admin: true, inspect });
    clean(refused);
    DB.run("INSERT INTO people (name, type, organization, email, is_staff, rate) VALUES ('Zed Zeta','PI','X','other@inspect-example.org',0,0)");
    for (const contacts of [false, true]) {
      const asked = await ext('people.create', NEW, { dryRun: true }, { admin: true, contacts, inspect });
      assert.ok(asked.wouldAsk && asked.wouldAsk.length, JSON.stringify(asked));
      clean(asked);
    }
  });
});

describe('trusted.settle: the second half, called right after the rollback (fifth review)', () => {
  test('it is called once, after the rollback, with what inspect returned; the database is then as it was, and what it returns is `after`', async () => {
    const before = dump();
    const order = [];
    let seenByInspect; let seenBySettle; let handed;
    const dry = await ext('people.create', NEW, { dryRun: true }, {
      admin: true,
      inspect: (res) => { order.push('inspect'); seenByInspect = DB.row('SELECT COUNT(*) AS n FROM people').n; return { token: res.id }; },
      settle: (partial) => { order.push('settle'); handed = partial; seenBySettle = DB.row('SELECT COUNT(*) AS n FROM people').n; return Object.assign({}, partial, { settled: true }); }
    });
    assert.equal(dry.ok, true, JSON.stringify(dry));
    assert.deepEqual(order, ['inspect', 'settle']);
    assert.equal(seenByInspect, seenBySettle + 1, 'inspect sees the new person, settle sees the records as they were');
    assert.equal(handed.token > 0, true);
    assert.equal(Commands.forPerson(dry).after.settled, true);
    assert.equal(dump(), before);
    assert.equal(JSON.stringify(dry).includes('settled'), false, 'and it is not in the assistant\'s copy');
  });

  test('never without inspect, never for a real run or a lookup, never from a request or an input; a refused run calls neither', async () => {
    let calls = 0;
    const settle = () => { calls += 1; return 'x'; };
    await ext('people.create', NEW, { dryRun: true }, { admin: true, settle });
    assert.equal(calls, 0, 'settle alone is not called: it settles what inspect returned');
    await ext('people.create', NEW, {}, { admin: true, settle, inspect: () => 1, approve: async () => true });
    assert.equal(calls, 0, 'a real run');
    await ext('people.find', { query: 'Zed' }, { dryRun: true }, { settle, inspect: () => 1 });
    assert.equal(calls, 0, 'a lookup');
    await ext('people.create', NEW, { dryRun: true, settle }, { admin: true, inspect: () => 1 });
    await ext('people.create', Object.assign({ settle }, NEW), { dryRun: true }, { admin: true, inspect: () => 1 });
    assert.equal(calls, 0, 'a request or an input cannot supply it');
    const own = Commands.run('people.create', { name: 'Own Person', email: 'own@inspect-example.org' }, { actor: 'ui', admin: true, dryRun: true, settle, inspect: () => 1 });
    assert.equal(own.ok, true, JSON.stringify(own));
    assert.equal(calls, 0, 'a person\'s own run');
    const refused = await ext('people.create', { name: '' }, { dryRun: true }, { admin: true, settle, inspect: () => 1 });
    assert.equal(refused.ok, false);
    assert.equal(calls, 0, 'a refused command');
    const bad = await ext('people.create', NEW, { dryRun: true }, { admin: true, settle: 'SELECT 1', inspect: () => 'kept' });
    assert.equal(Commands.forPerson(bad).after, 'kept', 'not a function: ignored, and inspect\'s answer stands');
  });

  test('a throw in settle leaves the answer as it was and drops `after`; a settle that returns nothing is no `after`', async () => {
    const plain = await ext('people.create', NEW, { dryRun: true }, { admin: true });
    const thrown = await ext('people.create', NEW, { dryRun: true }, { admin: true, inspect: () => ({ a: 1 }), settle: () => { throw new Error('boom'); } });
    assert.deepEqual(JSON.parse(JSON.stringify(thrown)), JSON.parse(JSON.stringify(plain)));
    assert.equal(Commands.forPerson(thrown).after, undefined);
    const empty = await ext('people.create', NEW, { dryRun: true }, { admin: true, inspect: () => ({ a: 1 }), settle: () => undefined });
    assert.equal(empty.ok, true);
    assert.equal(Commands.forPerson(empty).after, undefined);
  });
});
