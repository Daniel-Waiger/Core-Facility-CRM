/* assistant-readers.test.js — the approval dialog's readers (js/bridge.js: readState, coverageOf).
 *
 * The dialog's "Will Be" is READ from the records a dry run left behind, by fixed readers; a field with no reader is shown as typed, with a note.
 * This is the guard that keeps that list honest: a command that gains a field must either get a reader (a column or list in EDITS, or an entry in
 * COMMAND_FIELDS), or be named in IDENTITY (it only says which record). Otherwise this fails. (There is no "shown as typed" list any more: the
 * repeat fields of bookings.create are read from the bookings the repeat made.)
 * The browser spec (test/browser/assistant-admin-requests.spec.js) proves the dialog through the real bridge.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, REPO } = require('./helpers/load-module');

const TOOLS = JSON.parse(fs.readFileSync(path.join(REPO, 'connector', 'tools.json'), 'utf8'));
const CHANGES = TOOLS.filter((t) => !t.readOnly);

let Bridge; let DB; let Commands;
before(async () => {
  globalThis.__CFT_TEST_HOOKS__ = true;       // exposes the readers, exactly as the browser harness does
  const commandFiles = fs.readdirSync(path.join(REPO, 'js')).filter((f) => /^commands-.+\.js$/.test(f)).sort().map((f) => f.replace(/\.js$/, ''));
  const app = loadApp(['consts', 'db', 'ui', 'commands', ...commandFiles, 'bridge']);
  globalThis.initSqlJs = require(path.join(REPO, 'libs', 'sql-asm.js'));
  await app.DB.boot();
  DB = app.DB; Bridge = globalThis.Bridge; Commands = globalThis.Commands;
});

describe('every field of every change has a reader, or only names the record it acts on', () => {
  test('no property of any change the assistant is offered is left without one', () => {
    assert.ok(CHANGES.length >= 40);
    assert.equal(typeof Bridge.coverageOf, 'function', 'the test hook exposes it');
    const none = [];
    for (const t of CHANGES) {
      for (const key of Object.keys(t.inputSchema.properties || {})) {
        if (key === 'dryRun') continue;
        if (Bridge.coverageOf(t.name.replace('_', '.'), key) === 'none') none.push(`${t.name}.${key}`);
      }
    }
    assert.deepEqual(none, [], 'these fields would be shown from what was typed with no note: give them a reader in EDITS / COMMAND_FIELDS in js/bridge.js, or name them in IDENTITY');
  });

  test('the live command list agrees with tools.json (so the guard looks at every change)', () => {
    const live = Commands.list({ assistant: true }).filter((c) => !c.readOnly).map((c) => c.name).sort();
    assert.deepEqual(CHANGES.map((t) => t.name).sort(), live);
  });

  test('nothing is shown as typed: every field is read back or only names the record it acts on', () => {
    const typed = []; const identity = [];
    for (const c of Commands.list({ assistant: true }).filter((x) => !x.readOnly)) {
      for (const key of Object.keys(c.inputSchema.properties || {})) {
        const how = Bridge.coverageOf(c.name, key);
        if (how === 'typed') typed.push(`${c.name}.${key}`);
        if (how === 'identity') identity.push(`${c.name}.${key}`);
      }
    }
    assert.deepEqual(typed.sort(), [], 'no field is left to be shown as typed');
    assert.equal(Bridge.coverageOf('bookings.create', 'repeatWeeks'), 'read');
    assert.equal(Bridge.coverageOf('bookings.create', 'repeatUntil'), 'read');
    // identity: only the fields that say which record (or pair of records) a command acts on
    // (categories.update.category names the category whose billing it changes, by its name, as lists.add.name names the list: issue #71)
    identity.forEach((n) => assert.match(n, /\.(id|projectId|personId|instrumentId)$|^lists\.add\.name$|^categories\.update\.category$/, n));
    assert.ok(identity.includes('projects.addMember.personId') && identity.includes('bookings.cancel.id'));
  });

  test('a made-up field and a field of another command are not covered', () => {
    assert.equal(Bridge.coverageOf('people.update', 'bogus'), 'none');
    assert.equal(Bridge.coverageOf('bookings.cancel', 'billing'), 'read');
    assert.equal(Bridge.coverageOf('people.retire', 'billing'), 'none');
    assert.equal(Bridge.coverageOf('projects.addMember', 'role'), 'read');
  });
});

describe('the readers only read', () => {
  test('js/bridge.js holds no statement that writes, outside its comments', () => {
    const src = fs.readFileSync(path.join(REPO, 'js', 'bridge.js'), 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, '$1');
    assert.ok(!/\bDB\.(run|transaction|exec|setConfig|addVocab)\b/.test(src), 'no write through DB');
    // every SQL string the bridge holds begins with SELECT
    const sql = [...src.matchAll(/(['"`])((?:SELECT|INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|PRAGMA)\b[^'"`]*)\1/g)].map((m) => m[2]);
    assert.ok(sql.length > 20);
    sql.forEach((s) => assert.match(s, /^SELECT\b/, s));
  });

  test('readState on a stored record gives the stored form of what was typed, never the typed text', () => {
    DB.run("INSERT INTO people (name, type, organization, orcid, is_staff, rate) VALUES ('Zed Zeta','PI','Lab','0000-0002-1825-0097',0,0)");
    const id = DB.row('SELECT last_insert_rowid() AS id').id;
    const typed = { id, orcid: 'https://orcid.org/0000-0002-1825-0097', name: 'Zed Zeta', isStaff: false, rate: 0 };
    const state = Bridge.readState({ name: 'people.update' }, typed, id, null);
    assert.equal(state.fields.orcid.text, '0000-0002-1825-0097');
    assert.equal(state.fields.orcid.differs, true, 'the typed address is not what is stored');
    assert.equal(state.fields.name.differs, false);
    assert.equal(state.fields.isStaff.text, 'No');
    assert.equal(state.fields.rate.text, '0');
    assert.equal(state.totals, null);
    // a record that is not there reads as such, and says so for every field it would have read
    const gone = Bridge.readState({ name: 'people.update' }, { id: 9999, name: 'x' }, 9999, null);
    assert.equal(gone.fields.name.text, '(record not found)');
  });
});
