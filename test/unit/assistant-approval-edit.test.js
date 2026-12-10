/* assistant-approval-edit.test.js \u2014 Skip and Edit in the assistant's approval dialog (1.19.0).
 *
 * The logic that can be tested without a page: which fields Edit turns into boxes (`editSpec`), how the edited request is built from the boxes
 * (`buildEdited`), the person's dry run (`Commands.previewAsPerson`: no write, the person's rules, the person's Admin Mode, every question walked),
 * and the source rules that keep "no change without a click" true (the person's run goes through the app's own path, the assistant's answers are fixed
 * sentences). The dialog itself is proved by test/browser/assistant-approval-edit.spec.js.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, REPO } = require('./helpers/load-module');

const bridgeSrc = fs.readFileSync(path.join(REPO, 'js', 'bridge.js'), 'utf8');
let Bridge; let DB; let Commands;

before(async () => {
  globalThis.__CFT_TEST_HOOKS__ = true;
  const commandFiles = fs.readdirSync(path.join(REPO, 'js')).filter((f) => /^commands-.+\.js$/.test(f)).sort().map((f) => f.replace(/\.js$/, ''));
  const app = loadApp(['consts', 'db', 'ui', 'commands', ...commandFiles, 'bridge']);
  globalThis.initSqlJs = require(path.join(REPO, 'libs', 'sql-asm.js'));
  await app.DB.boot();
  DB = app.DB; Bridge = globalThis.Bridge; Commands = globalThis.Commands;
});

const def = (name) => Commands.list().find((c) => c.name === name);
const person = (input, ctx) => Commands.run('people.create', input, Object.assign({ actor: 'ui', admin: true }, ctx || {}));
const count = (table) => DB.row('SELECT COUNT(*) AS n FROM ' + table).n;

describe('which fields Edit turns into boxes', () => {
  test('a project edit: text, a choice from the lists, a date, and the id stays read-only', () => {
    const spec = Bridge.editSpec(def('projects.update'), { id: 1, title: 'Cell Atlas', status: 'Active', priority: 'High', startDate: '2027-01-05', endDate: null, flags: ['Urgent'], notes: 'x', piId: 3 });
    const by = Object.fromEntries(spec.fields.map((f) => [f.key, f]));
    assert.equal(by.title.kind, 'text');
    assert.equal(by.status.kind, 'select');
    assert.ok(by.status.options.includes('Active'), 'the values of the list lists.get gives for project status');
    assert.equal(by.priority.kind, 'select');
    assert.equal(by.startDate.kind, 'date');
    assert.equal(by.endDate.kind, 'date');
    assert.equal(by.endDate.nullable, true);
    assert.equal(by.notes.kind, 'area');
    assert.deepEqual(spec.fixed.sort(), ['flags', 'id', 'piId']);
  });

  test('numbers, yes/no and times are boxes of their own kind; a date that is not a day is a plain box so it can be read whole', () => {
    const inst = Bridge.editSpec(def('instruments.update'), { id: 1, cost: 12.5, minDurationMins: 30, supervisorIds: [1] });
    assert.deepEqual(inst.fields.map((f) => [f.key, f.kind]), [['cost', 'number'], ['minDurationMins', 'number']]);
    const person = Bridge.editSpec(def('people.update'), { id: 1, isStaff: true, rate: 20 });
    assert.deepEqual(person.fields.map((f) => [f.key, f.kind]), [['isStaff', 'bool'], ['rate', 'number']]);
    const booking = Bridge.editSpec(def('bookings.update'), { id: 1, date: '2027-02-30', start: '09:30', end: '9:7', title: 't' });
    const by = Object.fromEntries(booking.fields.map((f) => [f.key, f.kind]));
    assert.deepEqual(by, { date: 'text', start: 'time', end: 'text', title: 'text' });
  });

  test('a booking\'s note is rich text and stays read-only; so do lists, objects and every id', () => {
    const spec = Bridge.editSpec(def('bookings.create'), { title: 'x', date: '2027-03-01', note: '<b>hi</b>', attendeeIds: [1], projectId: 2, instruments: [{ id: 1 }], tags: ['a'] });
    assert.deepEqual(spec.fields.map((f) => f.key), ['title', 'date']);
    assert.deepEqual(spec.fixed.sort(), ['attendeeIds', 'instruments', 'note', 'projectId', 'tags']);
  });

  test('a request with nothing to edit has no Edit button, and a choice field offers the command\'s own words', () => {
    assert.equal(Bridge.editSpec(def('bookings.reinstate'), { id: 1 }), null);
    assert.equal(Bridge.editSpec(def('people.retire'), { id: 1 }), null);
    const cancel = Bridge.editSpec(def('bookings.cancel'), { id: 1, billing: 'keep' });
    assert.deepEqual(cancel.fields.map((f) => [f.key, f.kind, f.options]), [['billing', 'select', ['keep', 'waive']]]);
  });

  test('a list or object the request carries that holds a hidden character takes Edit away (it would be saved as the person\'s own text)', () => {
    const clean = Bridge.editSpec(def('projects.create'), { title: 'T', flags: ['Urgent'] });
    assert.ok(clean);
    assert.equal(Bridge.editSpec(def('projects.create'), { title: 'T', flags: ['Ur\u202Egent'] }), null);
    assert.equal(Bridge.editSpec(def('projects.create'), { title: 'T', newPi: { name: 'A\u200Fb' } }), null);
    // a hidden character in a BOX is fine: the box shows it as _ and the person's rule decides what is stored
    assert.ok(Bridge.editSpec(def('projects.create'), { title: 'T\u200F', flags: [] }));
  });
});

describe('the edited request is built from the boxes, never from the request', () => {
  const spec = () => Bridge.editSpec(def('projects.update'), { id: 4, title: 'Old', startDate: '2027-01-05', endDate: '2027-02-01', flags: ['Urgent'], status: 'Active' });

  test('every box replaces its field; what is not a box is carried as it was', () => {
    const s = spec();
    const values = s.fields.map((f) => ({ title: 'New title', startDate: '', endDate: '2027-03-01', status: 'On Hold' }[f.key]));
    const out = Bridge.buildEdited(s, { id: 4, title: 'Old', startDate: '2027-01-05', endDate: '2027-02-01', flags: ['Urgent'], status: 'Active' }, values);
    assert.deepEqual(out, { id: 4, title: 'New title', startDate: null, endDate: '2027-03-01', flags: ['Urgent'], status: 'On Hold' });
  });

  test('a box that is missing sends an empty text, and the request\'s own value never fills a box', () => {
    const s = spec();
    const out = Bridge.buildEdited(s, { id: 4, title: 'ASSISTANT TEXT', startDate: 'x', endDate: 'y', flags: [], status: 'Active' }, []);
    assert.equal(out.title, '');
    assert.equal(out.startDate, null);
    assert.ok(!JSON.stringify(out).includes('ASSISTANT TEXT'));
  });

  test('numbers: a blank number leaves the field out, a number is a number, yes/no is true or false', () => {
    const s = Bridge.editSpec(def('people.update'), { id: 1, isStaff: false, rate: 10 });
    assert.deepEqual(Bridge.buildEdited(s, { id: 1, isStaff: false, rate: 10 }, [true, '15.5']), { id: 1, isStaff: true, rate: 15.5 });
    assert.deepEqual(Bridge.buildEdited(s, { id: 1, isStaff: false, rate: 10 }, [false, '']), { id: 1, isStaff: false });
  });
});

describe('Commands.previewAsPerson: the person\'s dry run', () => {
  test('it writes nothing, not even a change-history line or a flag', () => {
    const before = [count('people'), count('change_log'), count('security_flags')];
    const dry = Commands.previewAsPerson('people.create', { name: 'Dana Levi', email: 'dana@lab.org' }, { admin: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.deepEqual([count('people'), count('change_log'), count('security_flags')], before);
  });

  test('the person\'s own Admin Mode decides: refused without it, allowed with it, and no "Admin Mode Decision" question (that is for the assistant)', () => {
    const no = Commands.previewAsPerson('people.create', { name: 'Dana Levi', email: 'dana@lab.org' }, { admin: false });
    assert.equal(no.ok, false);
    assert.equal(no.errors[0].code, 'admin-required');
    const yes = Commands.previewAsPerson('people.create', { name: 'Dana Levi', email: 'dana@lab.org' }, { admin: true, inspect: () => ({ fields: {} }) });
    assert.equal(yes.ok, true);
    assert.equal(yes.wouldAsk, undefined);
    assert.equal(yes.needsAdmin, true, 'the dialog says "This change needs Admin Mode." and is a danger dialog, as for the assistant');
    const open = Commands.previewAsPerson('lists.get', { name: 'priority' }, { admin: false });
    assert.equal(open.ok, true);
  });

  test('it walks through the questions a command asks and returns them, as a dry run of the assistant does', () => {
    assert.equal(person({ name: 'Dana Levi', email: 'dana@lab.org' }).ok, true);
    const dry = Commands.previewAsPerson('people.create', { name: 'Dana Levi', email: 'someone@else.org' }, { admin: true });
    assert.equal(dry.ok, true, JSON.stringify(dry));
    assert.deepEqual(dry.wouldAsk.map((q) => q.code), ['duplicate-name']);
    assert.equal(count('people'), 1);
  });

  test('a refusal is the command\'s own, in the person\'s words, and a request nobody can read is refused', () => {
    const dry = Commands.previewAsPerson('people.create', { name: '', email: 'x@y.org' }, { admin: true });
    assert.equal(dry.ok, false);
    assert.equal(dry.errors[0].code, 'required');
    assert.match(dry.errors[0].message, /name/i);
    const odd = Commands.previewAsPerson('people.create', { name: 5n }, { admin: true });
    assert.equal(odd.ok, false);
  });

  test('the person\'s hidden-character rule: a direction mark a person types is kept and not flagged, the same text from the assistant is', async () => {
    const text = 'Noa\u200F Cohen';
    const mine = Commands.previewAsPerson('people.create', { name: text, email: 'mark@lab.org' }, { admin: true });
    assert.equal(mine.ok, true);
    assert.equal(mine.hiddenCharacters, undefined, 'not flagged for a person');
    const theirs = await Commands.runExternal('people.create', { name: text, email: 'mark2@lab.org' }, { dryRun: true }, { admin: true, contacts: true });
    assert.ok(theirs.hiddenCharacters, 'flagged for the assistant');
    // and a real run as the person stores the mark and writes no security flag
    const flagsBefore = count('security_flags');
    assert.equal(person({ name: text, email: 'mark3@lab.org' }).ok, true);
    assert.equal(DB.row('SELECT name FROM people WHERE email = ?', ['mark3@lab.org']).name, text);
    assert.equal(count('security_flags'), flagsBefore);
  });

  test('the dialog\'s readers are handed to it (and only the app can hand them: a ctx given to run() cannot)', () => {
    let seen = null;
    const dry = Commands.previewAsPerson('people.create', { name: 'Reader Test', email: 'reader@lab.org' }, { admin: true, inspect: (res) => { seen = res; return { fields: {}, marker: 1 }; } });
    assert.equal(dry.ok, true);
    assert.ok(seen && seen.ok === true, 'inspect was given the result inside the dry run');
    assert.equal(dry.after.marker, 1, 'and its answer is the result\'s `after`');
    assert.ok(!('after' in JSON.parse(JSON.stringify(dry))), '`after` is in no copy of the answer');
    let leaked = false;
    Commands.run('people.create', { name: 'Not A Dry Run', email: 'real@lab.org' }, { actor: 'ui', admin: true, inspect: () => { leaked = true; return {}; } });
    assert.equal(leaked, false);
  });

  test('every readers-and-accounting step the dialog needs works on an edited request (hooksFor on the person\'s dry run)', () => {
    const edited = { name: 'Accounting Test', email: 'acct@lab.org' };
    const trusted = Bridge.hooksFor(def('people.create'), edited);
    trusted.admin = true;
    const dry = Commands.previewAsPerson('people.create', edited, trusted);
    assert.equal(dry.ok, true);
    assert.ok(dry.after && dry.after.fields && dry.after.fields.name, 'Will Be is read from the state the command left');
    assert.ok(dry.after.changes && Array.isArray(dry.after.changes.groups), 'Also Changes is accounted for');
    assert.equal(count('people'), DB.row('SELECT COUNT(*) AS n FROM people').n);
    assert.equal(DB.row('SELECT COUNT(*) AS n FROM people WHERE email = ?', ['acct@lab.org']).n, 0);
  });
});

describe('what the source guarantees', () => {
  test('the answers the assistant gets for Skip and for an edit are fixed sentences with no number in them', () => {
    const { SKIP_SENTENCE, EDITED_SENTENCE, EDIT_NOT_SAVED_SENTENCE } = Bridge.EDIT;
    for (const s of [SKIP_SENTENCE, EDITED_SENTENCE, EDIT_NOT_SAVED_SENTENCE]) {
      assert.ok(/^[A-Z].*[.]$/.test(s), s);
      assert.ok(!/\d/.test(s), 'no digit inside a text: ' + s);
      assert.ok(!/schema|boolean|join table|transaction|foreign key/i.test(s), s);
    }
    assert.match(SKIP_SENTENCE, /not relevant/);
    assert.match(SKIP_SENTENCE, /Do not ask for it again/);
    assert.match(EDITED_SENTENCE, /edited this request and saved it themselves/);
    assert.match(bridgeSrc, /const skipped = \(name\) => failure\(name, 'skipped', SKIP_SENTENCE\);/);
    assert.match(bridgeSrc, /if \(Number\.isInteger\(id\)\) out\.id = id;/);
    assert.match(bridgeSrc, /const out = \{ ok: true, command: commandLabel\(name\), message: EDITED_SENTENCE \};/);
  });

  test('Skip is counted for nothing: no strike, no flag, and it never turns the connection off', () => {
    const start = bridgeSrc.indexOf('async function execute(');
    const exec = bridgeSrc.slice(start, bridgeSrc.indexOf('const CHANGED_NOTICE'));
    const skipLine = exec.split('\n').find((l) => /yes === SKIP/.test(l));
    assert.match(skipLine, /return skipped\(name\);/);
    // the dialog's Skip button does what Deny does and nothing else (no turn-off, no counter)
    const ask = bridgeSrc.slice(bridgeSrc.indexOf('function askPerson('), bridgeSrc.indexOf('async function askConfirmation'));
    assert.match(ask, /skip\.onclick = \(\) => \{ UI\(\)\.closeDim\(dim\); refuse\(SKIP\); \};/);
    assert.ok(!/KEY_FLAGGED|KEY_SUSPENDED|denyAndTurnOff\(state\.session\)[^\n]*SKIP/.test(ask.slice(ask.indexOf('skip.onclick'), ask.indexOf('skip.onclick') + 200)));
  });

  test('an edited request is saved only through the app\'s own command path, after the person said yes, and never through runExternal; countHidden never sees it', () => {
    const run = bridgeSrc.slice(bridgeSrc.indexOf('async function runEdited('), bridgeSrc.indexOf('// "N more requests waiting"'));
    assert.match(run, /app\.runCommand\(def\.name, edited, \{\}\)/);
    assert.ok(!/runExternal|countHidden|recordExternalFlag/.test(run));
    const exec = bridgeSrc.slice(bridgeSrc.indexOf('async function execute('), bridgeSrc.indexOf('const CHANGED_NOTICE'));
    const at = exec.indexOf('return runEdited(state, def, picked);');
    for (const gate of ['if (!yes || state.cancelled) return declined(name);', 'if (state.edit) {', 'if (!again.ok)', 'if (htmlOf(again, picked, true, \'\') !== shown)']) {
      const i = exec.indexOf(gate);
      assert.ok(i > 0 && i < at, 'the edited run comes after: ' + gate);
    }
    assert.equal((bridgeSrc.match(/runEdited\(/g) || []).length, 2, 'defined once, called once');
    assert.ok(!/Commands\.run\(/.test(bridgeSrc.replace(/Commands\.run\('lists\.get'[^\n]*\n/, '')), 'the bridge never runs a command as a person itself: lists.get only (a lookup)');
    // the person's Admin Mode, not the assistant's grant
    assert.match(bridgeSrc, /trusted\.admin = adminModeOn\(\);/);
  });

  test('previewAsPerson is reached from one place in the bridge, with the dialog\'s readers; the real run of an edit is not a preview', () => {
    const lines = bridgeSrc.split('\n').filter((l) => /previewAsPerson/.test(l) && !/^\s*(\/\/|\*)/.test(l));
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(bridgeSrc, /function previewEdited\(def, edited\) \{\n\s+const trusted = hooksFor\(def, edited\);/);
  });

  test('every value that reaches the page from a box or a request is escaped, and no request text is a selector or a data-act', () => {
    const form = bridgeSrc.slice(bridgeSrc.indexOf('function editFieldHtml('), bridgeSrc.indexOf('const readForm'));
    assert.match(form, /value="\$\{esc\(typed\)\}"/);
    assert.match(form, /<textarea[^>]*>\\n\$\{esc\(typed\)\}<\/textarea>/);
    assert.match(form, /<option value="\$\{esc\(o\)\}"/);
    assert.ok(!/data-act="\$\{/.test(form), 'no data-act is built from anything');
    // the boxes are found by their position, never by a key from a request
    assert.match(bridgeSrc, /querySelector\('\[data-ar-field="' \+ i \+ '"\]'\)/);
  });
});
