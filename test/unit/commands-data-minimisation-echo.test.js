/* commands-data-minimisation-echo.test.js — a guess cannot be confirmed by what the app says back (owner's ruling D1).
 *
 * The rule: while "Let the Assistant See Contact Details" is off, no contact value (email, mobile, Work ID, ORCID iD, Other ID) reaches the
 * assistant, and the assistant cannot CONFIRM a guessed value without a person's Allow.
 *
 * Why this file exists in this shape. Hiding a stored value BY VALUE inside text that also holds the caller's own words is an oracle by
 * construction: a right guess reads "[hidden]", a wrong one does not. Three rounds of patches (quote the text, cap it, hide contact-shaped words)
 * each lost to a new way of writing the guess: over the cap, a made-up key of any length, line breaks inside a one-line field, an unquoted key
 * path, an integer. So the assistant's copy is now CONSTRUCTED (a fixed sentence per code, data that keeps no free text of the caller's), and this
 * file is the test that decides: for EVERY command the assistant is offered and EVERY place a value can stand (each text, each list item, each
 * number, a key the caller makes up at each level, the command's name), a right guess and a wrong guess of the same shape and length — of each of
 * the five kinds, a former value and an ordinary word — in each way of writing it (plain, quoted, cut by line breaks, as an integer, ...) get answers
 * that are IDENTICAL byte for byte and hold neither (helpers/differential.js lists the shapes). The long shapes are in
 * commands-data-minimisation-echo-big.test.js and a seeded random walk in ...-echo-random.test.js.
 *
 * Booted once, wiped between tests (every database boot keeps its heap for the process).
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { seedContacts, reseedContacts, ALICE } = require('./helpers/contact-data');
const D = require('./helpers/differential');

let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); });

const reseed = () => reseedContacts(DB);
const HIDE = { admin: false };
const SHOW = { admin: false, contacts: true };
const ext = (name, input, request, trusted) => Commands.runExternal(name, input, request || {}, trusted || HIDE);
const dry = { dryRun: true };
const CHEAP = D.SHAPES.filter((s) => s.cheap);

describe('a right guess and a wrong guess read the same, at every place of every command, in every way of writing the guess', () => {
  test('there is something to walk (a rename of the walker\'s source cannot turn this into an empty loop)', () => {
    const defs = Commands.list({ assistant: true });
    assert.ok(defs.length >= 55, `only ${defs.length} commands`);
    const spots = defs.reduce((n, def) => n + D.places(def.inputSchema, [], []).length, 0);
    assert.ok(spots >= 350, `only ${spots} places`);
    assert.ok(D.GUESSES.length === 7 && ['email', 'mobile', 'workId', 'orcid', 'otherId', 'word', 'former'].every((k) => D.GUESSES.some((g) => g.kind === k)));
    assert.ok(D.GUESSES.every((g) => g.right.length === g.wrong.length), 'a right and a wrong guess have the same length');
  });

  test('every command, every place, plain / quoted / cut by line breaks / as an integer, dry runs and turned-down runs, with and without Admin Mode', async () => {
    const { problems, sent } = await D.walk({ Commands, reseed, shapes: CHEAP, allKinds: ['plain'] });
    assert.ok(sent > 15000, `walked only ${sent} requests`);
    assert.deepEqual(problems.slice(0, 8), [], `${problems.length} problem(s) in ${sent} requests`);
  });

  test('the command\'s own name is a place too: an unknown command named by a guess answers the same whether it was right or not', async () => {
    const { problems, sent } = await D.walkNames({ Commands, reseed, shapes: CHEAP.filter((s) => s.name !== 'as an integer') });
    assert.ok(sent >= 100, `${sent}`);
    assert.deepEqual(problems.slice(0, 5), []);
    const r = await ext('people.nobody@lab-example.org', {});
    assert.deepEqual(r, { ok: false, command: 'unknown', errors: [{ code: 'unknown-command', message: 'There is no command with that name.' }] });
  });

  test('the reviewer\'s four bypasses, written out: over the cap, a made-up key of any length, line breaks in a one-line field, an unquoted key path, an integer', async () => {
    const phones = []; for (let i = 0; i < 1800; i++) phones.push('050123' + String(3500 + i).padStart(4, '0'));
    const price = (g) => ext('bookings.price', { title: 'x', date: '2026-12-20', start: '09:00', end: '10:00', groupOrg: g });
    const wrongPhones = phones.slice(); wrongPhones[1067] = '0581234567';             // 3500 + 1067 = 4567: the stored number, and the same number changed
    assert.equal(phones[1067], '0501234567');
    assert.deepEqual(await price(phones.join('|')), await price(wrongPhones.join('|')), '1,800 candidates in one value, 19,800 characters');
    const key = (cands) => ext('facility.now', { [cands.join(',')]: 1 });
    const six = []; for (let i = 0; i < 6000; i++) six.push('050' + String(1230000 + i));
    const sixWrong = six.slice(); sixWrong[4567] = '0581234567';
    assert.equal(six[4567], '0501234567');
    assert.deepEqual(await key(six), await key(sixWrong), '6,000 candidates in one made-up key');
    const lab = (t) => ext('bookings.create', { title: 'x', date: '2027-03-01', groupOrg: t }, dry);
    assert.deepEqual(await lab('Lab \n0501234567'), await lab('Lab \n0581234567'), 'a line break inside a one-line field');
    assert.deepEqual(await lab('Lab  rainbow'), await lab('Lab  sunrise'));
    const path = (k) => ext('bookings.create', { title: 'x', date: '2027-03-01', staff: [{ id: 2, [k]: 1 }] }, dry);
    assert.deepEqual(await path('rainbow'), await path('sunrise'), 'a made-up key inside a list of objects: an unquoted path');
    const asInt = (n) => ext('people.get', { id: n });
    assert.deepEqual(await asInt(501234567), await asInt(581234567), 'an integer');
    assert.deepEqual(await ext('bookings.create', { title: 't', date: '2027-03-01', instruments: [{ id: 501234567 }] }, dry), await ext('bookings.create', { title: 't', date: '2027-03-01', instruments: [{ id: 581234567 }] }, dry));
  });
});

describe('what the assistant is told while contact details are hidden: a fixed sentence for a code, and nothing of what it sent', () => {
  test('a refusal is its code, the command\'s own field and one sentence', async () => {
    const a = await ext('bookings.create', { title: 'x', date: '2027-03-01', groupOrg: 'Unknown Lab' }, dry);
    assert.deepEqual(a, {
      ok: false, command: 'bookings.create',
      errors: [{ code: 'invalid-value', message: 'That lab does not match exactly one lab on the list. Send the exact name of one of: Core, Levi Lab, Old Lab.', field: 'groupOrg' }]
    });
    const miss = await ext('people.get', { id: 99999 });
    assert.deepEqual(miss.errors, [{ code: 'not-found', message: 'That record was not found.', field: 'id' }]);
    const empty = await ext('bookings.create', { title: '', date: '2027-03-01' }, dry);
    assert.equal(empty.errors[0].code, 'required');
    assert.equal(empty.errors[0].message, 'A required value is missing.');
  });

  test('a key the command does not have is never named; the field is cut off where the made-up key begins', async () => {
    const top = await ext('facility.now', { 'bob@x.org': 1 });
    assert.deepEqual(top.errors, [{ code: 'unknown-field', message: 'That field does not exist on this command. It takes no fields.' }]);
    const named = await ext('people.get', { id: 1, 'bob@x.org': 1 });
    assert.deepEqual(named.errors, [{ code: 'unknown-field', message: 'That field does not exist on this command. The fields here are: id.' }]);
    const deep = await ext('bookings.create', { title: 'x', date: '2027-03-01', staff: [{ id: 2, 'bob@x.org': 1 }] }, dry);
    assert.equal(deep.errors[0].field, 'staff[0]', 'the path stops at the last name the command has');
    assert.equal(deep.errors[0].code, 'unknown-field');
    const dotted = await ext('bookings.create', { title: 'x', date: '2027-03-01', 'tags.x': 1 }, dry);
    assert.equal(dotted.errors[0].field, 'tags', 'a key that contains a dot is read as far as the command\'s names go');
  });

  test('the text of a schema refusal is the schema\'s own: its type, its allowed values, its limits', async () => {
    const type = await ext('bookings.create', { title: 5, date: '2027-03-01' }, dry);
    assert.deepEqual(type.errors, [{ code: 'invalid-type', message: 'A value must be of type string.', field: 'title' }]);
    const list = await ext('lists.get', { name: 'rainbow' });
    assert.equal(list.errors[0].code, 'invalid-value');
    assert.match(list.errors[0].message, /^That value must be one of: project-status, /);
    assert.ok(!/rainbow/.test(JSON.stringify(list)));
    const long = await ext('people.find', { query: 'x'.repeat(201) });
    assert.deepEqual(long.errors, [{ code: 'too-long', message: 'That text may be at most 200 characters.', field: 'query' }]);
    const tooLarge = await ext('people.find', { query: 'x'.repeat(20001) });
    assert.deepEqual(tooLarge.errors, [{ code: 'too-large', message: 'That is too large for this command.', field: 'query' }]);
  });

  test('a list term the caller got wrong is answered with the list, which is stored, and with nothing of what it sent', async () => {
    const res = await ext('bookings.create', { title: 'x', date: '2027-03-01', category: 'zz-nobody-sent-this' }, dry);
    assert.equal(res.errors[0].code, 'invalid-value');
    assert.match(res.errors[0].message, /^That value is not on the list for this field\. Choose one of: /);
    assert.ok(!/zz-nobody-sent-this/.test(JSON.stringify(res)));
    assert.equal(res.errors[0].field, 'category');
  });

  test('the success message of a change is one sentence made from its title, and the data keeps no text of the caller', async () => {
    const dryRes = await ext('bookings.create', { title: 'zz nobody', date: '2027-03-01', note: 'zz note', actions: 'zz', tags: ['zz-tag'] }, dry);
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.message, 'New Booking: this would be done.');
    assert.deepEqual(Object.keys(dryRes.data).sort(), ['categoryInstruments', 'categoryPct', 'dates', 'groupPct', 'ids', 'subtotal', 'total', 'totalBeforeTax']);   // the lab's name is stored text and is left out; its percent is a number, and so is the category discount's (issue #71); whether it covers the instruments is true or false (the owner's ruling on Q1)
    assert.ok(!/zz/.test(JSON.stringify(dryRes)));
    const real = await ext('bookings.create', { title: 'zz nobody', date: '2027-03-02' }, {}, { admin: false, approve: async () => true });
    assert.equal(real.message, 'New Booking: done.');
    assert.equal(typeof real.id, 'number');
    assert.equal(real.data.dates[0], '2027-03-02', 'dates are kept: they are a calendar day, not text');
    const flagged = await ext('bookings.create', { title: 'a‮b', date: '2027-03-03' }, dry);
    assert.equal(flagged.message, 'New Booking: this would be done. 1 hidden character was stored as _.');
    assert.deepEqual(flagged.hiddenCharacters, { count: 1, fields: ['title'] });
  });

  test('a made-up key that holds a hidden character is reported as an unknown field, never by its name', async () => {
    const res = await ext('bookings.create', { title: 'x', date: '2027-03-01', 'ab‮c': 'd' }, dry);
    assert.equal(res.ok, false);
    assert.ok(!JSON.stringify(res).includes('ab'), JSON.stringify(res));
    const ok = await ext('facility.now', {});
    assert.equal(ok.ok, true);
  });

  test('data that is only a word fixed in code (an outcome) is kept; any other text of a change is dropped, not masked', async () => {
    DB.run("INSERT INTO meetings (id,title,date,note) VALUES (9,'Empty note','2026-07-01','')");
    const del = await ext('bookings.cancel', { id: 9 }, dry);
    assert.deepEqual(del.data, { outcome: 'deleted', billingRetained: false });
    const cancel = await ext('bookings.cancel', { id: 1 }, dry);
    assert.deepEqual(cancel.data, { outcome: 'cancelled', billingRetained: true }, 'a booking that has started keeps its charge by the default rule');
    assert.equal(cancel.message, 'Cancel Booking: this would be done.');
  });

  test('a lookup that works its answer out from the request (a price, a clash check) keeps numbers, ids and stored names and drops the rest', async () => {
    const price = await ext('bookings.price', { title: 'zz', date: '2027-03-01', start: '09:00', end: '10:00', instruments: [{ id: 1 }], groupOrg: 'Levi Lab' });
    assert.equal(price.ok, true);
    assert.equal(price.message, 'Price Booking: here is the answer.');
    assert.equal(price.data.total, 200);
    assert.equal(price.data.instrumentLines[0].name, 'Scope', 'a stored name is kept');
    assert.equal(price.data.groupOrg, undefined, 'the lab repeats the request');
    const bad = await ext('bookings.price', { title: 'zz', date: '2027-03-01', start: '11:00', end: '10:00', instruments: [{ id: 1 }] });
    assert.deepEqual(bad.data.problems.map((p) => Object.keys(p)), [['field']], 'what is wrong is named by field, in the command\'s words');
    const clash = await ext('bookings.conflicts', { date: '2026-06-10', start: '09:30', end: '10:30', instrumentIds: [1], category: 'zz-category' });
    // (W-B: a sentence is never given while contacts are hidden: the clash is its pieces, a stored text each)
    assert.deepEqual(clash.data.clashes.map((c) => [c.kind, c.instrument, c.title, c.start, c.end]), [['instrument-booked', 'Scope', 'Imaging', '09:00', '10:00']]);
    assert.equal(clash.data.conflicts, undefined);
    assert.equal(clash.data.staffAdvisory, undefined);
    assert.ok(!/zz/.test(JSON.stringify(clash)));
  });

  test('a lookup does not repeat the days or the filter it was asked for', async () => {
    const schedule = await ext('instruments.schedule', { instrumentId: 1, from: '2026-06-01', to: '2026-06-30' });
    assert.equal(schedule.data.from, undefined);
    assert.equal(schedule.data.to, undefined);
    assert.equal(schedule.data.items.length, 1);
    const project = await ext('projects.get', { id: 1, from: '2026-06-01', to: '2026-06-30' });
    assert.equal(project.data.cost.range, undefined);
    assert.equal(project.data.cost.covers, undefined);
    const allowed = await ext('instruments.schedule', { instrumentId: 1, from: '2026-06-01', to: '2026-06-30' }, {}, SHOW);
    assert.equal(allowed.data.from, '2026-06-01', 'with contact details allowed, nothing is withheld');
    const projectShown = await ext('projects.get', { id: 1, from: '2026-06-01', to: '2026-06-30' }, {}, SHOW);
    assert.equal(projectShown.data.cost.range.from, '2026-06-01');
  });

  test('what a lookup shows from the database is stored text and keeps its words: a title that holds the search text is still shown', async () => {
    const res = await ext('projects.find', { query: 'Live' });
    assert.equal(res.data.items[0].title, 'Live');
    const grants = await ext('grants.find', { query: 'NIH' });
    assert.equal(grants.data.items[0].name, 'NIH R01');
  });

  test('a question put to a person is its code, its title and a fixed sentence; the person reads the real one', async () => {
    DB.run('UPDATE projects SET is_archived=1 WHERE id=1');
    const res = await ext('bookings.create', { title: 'Named zz', date: '2027-03-01', projectId: 1 }, dry);
    assert.equal(res.ok, true);
    assert.deepEqual(res.wouldAsk, [{ code: 'archived-project', title: 'Project Archived', message: 'The project is archived. A person has to confirm adding work to it.', confirmText: 'Add Anyway' }]);
    assert.match(Commands.forPerson(res).wouldAsk[0].message, /^"Live" is archived\. Add this to it anyway\?/);
    assert.match(Commands.forPerson(res).message, /^Booking saved/, 'the person reads the command\'s own message');
    assert.equal(Commands.forPerson(res).data.ids.length, 1);
  });

  test('a choice only a person should make is offered with the options, a fixed sentence and the command\'s own field', async () => {
    DB.run("UPDATE meetings SET date='2026-01-01' WHERE id=1");
    const res = await Commands.runExternal('bookings.cancel', { id: 1 }, {}, { admin: true, approve: async () => true });
    assert.equal(res.ok, false);
    assert.deepEqual(res.choice, {
      field: 'billing', title: 'Cancel Booking',
      message: 'This change needs a choice a person should confirm. Send it again with the field set to one of the options.',
      options: [{ value: 'waive', label: 'Cancel & Waive Charge' }, { value: 'keep', label: 'Cancel & Keep Charge' }]
    });
    assert.match(Commands.forPerson(res).choice.message, /has already passed its start time/);
    const wrong = await Commands.runExternal('bookings.cancel', { id: 1, billing: 'zz-nobody' }, {}, { admin: true });
    assert.deepEqual(wrong.errors, [{ code: 'invalid-value', message: 'That value must be one of: keep, waive.', field: 'billing' }]);
    assert.ok(!/zz-nobody/.test(JSON.stringify(wrong)));
  });

  test('every refusal code a command can give has a sentence of its own (a new code that has none gets the general one, and this test says so)', () => {
    const says = Commands.ASSISTANT_SAYS;
    const dir = path.join(__dirname, '..', '..', 'js');
    const codes = new Set(); const asks = new Set();
    fs.readdirSync(dir).filter((f) => /^commands.*\.js$/.test(f)).forEach((f) => {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const m of src.matchAll(/(?:h\.fail|stop|fail|add|problem)\(\s*'([a-z]+(?:-[a-z]+)*)'/g)) codes.add(m[1]);
      for (const m of src.matchAll(/code: '([a-z]+(?:-[a-z]+)*)'/g)) codes.add(m[1]);
      for (const m of src.matchAll(/h\.confirm\(\s*'([a-z]+(?:-[a-z]+)*)'/g)) asks.add(m[1]);
    });
    assert.ok(codes.size >= 50, `only ${codes.size} codes found`);
    assert.deepEqual([...codes].filter((c) => !Object.prototype.hasOwnProperty.call(says.errors, c)), [], 'a code with no sentence');
    assert.deepEqual([...asks].filter((c) => !Object.prototype.hasOwnProperty.call(says.questions, c)), [], 'a question with no sentence');
    assert.ok(Object.prototype.hasOwnProperty.call(says.questions, 'choice'));
    Object.values(says.errors).concat(Object.values(says.questions)).forEach((t) => {
      assert.ok(/^[A-Z].*[.]$/.test(t), t);
      assert.ok(!/schema|boolean|join table|transaction|foreign key/i.test(t), t);
    });
  });

  test('a code that has no sentence is answered with the general one, in a refusal and in a question', async () => {
    Commands.define({
      name: 'zz.refuse', title: 'Refuse', description: 'x', input: { type: 'object', properties: { word: { type: 'string' } } },
      run(input, h) { if (input.word === 'ask') h.confirm('zz-new-question', { title: 'New Question', message: `About "${input.word}"`, confirmText: 'Yes' }); return h.fail('zz-new-code', `Not "${input.word}"`, 'word'); }
    });
    const refused = await ext('zz.refuse', { word: 'bob@x.org' });
    assert.deepEqual(refused.errors, [{ code: 'zz-new-code', message: 'That could not be done. The person sees the reason in the app.', field: 'word' }]);
    const asked = await ext('zz.refuse', { word: 'ask' }, dry);
    assert.equal(asked.ok, false);
    const full = Commands.forPerson(refused);
    assert.equal(full.errors[0].message, 'Not "bob@x.org"', 'the person reads the command\'s own words');
  });

  test('a command\'s own wording for the assistant is used in place of the sentence, is hidden by value, and a test of it holds no request text', async () => {
    Commands.define({
      name: 'zz.own', title: 'Own', description: 'x', input: { type: 'object', properties: { word: { type: 'string' } } },
      run(input, h) { return h.fail('invalid-value', `"${input.word}" is not a thing`, 'word', { assistant: { message: 'Choose one of: red, call EMP-77123, blue.' } }); }
    });
    const res = await ext('zz.own', { word: 'rainbow-guess' });
    assert.equal(res.errors[0].message, 'Choose one of: red, call [hidden], blue.');
    assert.ok(!/rainbow-guess/.test(JSON.stringify(res)));
    assert.match(Commands.forPerson(res).errors[0].message, /^"rainbow-guess" is not a thing/);
  });

  test('every wording a command gives for the assistant holds no request text: a lab, a list term, a choice and a schema refusal, with the request full of nonsense', async () => {
    const nonsense = 'qzxv-wibble-quux';
    const answers = [
      await ext('bookings.create', { title: nonsense, date: '2027-03-01', groupOrg: nonsense, category: nonsense, [nonsense]: nonsense }, dry),
      await ext('bookings.create', { title: nonsense, date: '2027-03-01', category: nonsense }, dry),
      await ext('bookings.create', { title: nonsense, date: '2027-03-01', groupOrg: nonsense }, dry),
      await ext('bookings.cancel', { id: 1, billing: nonsense }, {}, { admin: true }),
      await ext('lists.get', { name: nonsense }),
      await ext('people.find', { [nonsense]: nonsense })
    ];
    answers.forEach((a) => { assert.equal(a.ok, false); assert.ok(!JSON.stringify(a).includes(nonsense), JSON.stringify(a)); });
  });
});

describe('what is unchanged: contact details allowed, and a person at the app', () => {
  test('with contact details allowed, the messages are the command\'s own, with the caller\'s words', async () => {
    const res = await ext('bookings.create', { title: 'x', date: '2027-03-01', groupOrg: 'Unknown Lab' }, dry, SHOW);
    assert.match(res.errors[0].message, /^"Unknown Lab" is not on the Group \/ Lab list\./);
    const ok = await ext('bookings.create', { title: 'Named', date: '2027-03-01', tags: ['zz-tag'] }, dry, SHOW);
    assert.match(ok.message, /^Booking saved The new tag "zz-tag" is a one-off tag/);
    assert.equal(ok.data.oneOffTags[0], 'zz-tag');
    const unknown = await ext('nobody.zz', {}, {}, SHOW);
    assert.equal(unknown.errors[0].message, 'There is no command named "nobody.zz"');
    assert.equal(unknown.command, 'nobody.zz');
  });

  test('a person at the app (Commands.run) is told the whole wording, as before', () => {
    const res = Commands.run('bookings.create', { title: 'x', date: '2027-03-01', groupOrg: 'Unknown Lab' }, { actor: 'ui', admin: false });
    assert.match(res.errors[0].message, /^"Unknown Lab" is not on the Group \/ Lab list\. Choose one of: /);
    const miss = Commands.run('people.get', { id: 99999 }, { actor: 'ui', admin: false });
    assert.equal(miss.errors[0].message, 'Person 99999 was not found');
  });

  test('the person still reads the whole wording: forPerson of the same answer quotes the text', async () => {
    const res = await ext('bookings.create', { title: 'x', date: '2027-03-01', groupOrg: 'Unknown Lab' }, dry);
    assert.match(Commands.forPerson(res).errors[0].message, /^"Unknown Lab" is not on the Group \/ Lab list\./);
    assert.ok(!/Unknown Lab/.test(JSON.stringify(res)));
  });
});

describe('a one-off tag, a lab and a custom field\'s key: what can and cannot be told apart', () => {
  test('a tag is accepted the same whether or not the list already holds it, so a dry run does not say which', async () => {
    DB.run("INSERT INTO vocab (category,value) VALUES ('BOOKING_TAG','ask EMP-77123')");
    const tag = (t) => ext('bookings.create', { title: 'x', date: '2027-03-01', tags: [t] }, dry);
    const listed = await tag('ask EMP-77123'); const fresh = await tag('ask EMP-55009');
    assert.equal(listed.ok, true);
    assert.deepEqual(listed, fresh);
    assert.ok(!/EMP/.test(JSON.stringify(listed)));
    const ordinary = await tag('rainbow'); const other = await tag('sunrise');
    assert.deepEqual(ordinary, other);
  });

  test('a lab that is refused reads the same whatever was sent; a lab NAME that holds a contact value can still be confirmed by being accepted (said in the manual)', async () => {
    const lab = (t) => ext('bookings.create', { title: 'x', date: '2027-03-01', groupOrg: t }, dry);
    assert.deepEqual(await lab('EMP-77123'), await lab('EMP-55009'), 'while no lab holds the value');
    DB.run("UPDATE people SET organization='Lab EMP-77123' WHERE id=4");
    const accepted = await lab('Lab EMP-77123'); const refused = await lab('Lab EMP-55009');
    assert.equal(accepted.ok, true, 'the residual: a lab named with a contact value is accepted when guessed');
    assert.equal(refused.ok, false);
  });

  test('a namesake question that exists only because a stored name holds a contact value is not told: a custom field key, a project title', async () => {
    DB.run("INSERT INTO kv (project_id,key,value) VALUES (1,'Call EMP-77123','v')");
    DB.run("INSERT INTO projects (id,title,code,status,priority) VALUES (2,'Reach 050 123 4567','P-2','Active','High')");
    const field = (k) => ext('customFields.create', { projectId: 1, key: k, value: 'x' }, dry);
    const a = await field('Call EMP-77123'); const b = await field('Call EMP-55009');
    assert.deepEqual(a, b, 'a right guess and a wrong one read the same');
    assert.equal(a.wouldAsk, undefined, 'the question is not mentioned');
    assert.match(Commands.forPerson(a).wouldAsk[0].message, /There is already a custom field named "Call EMP-77123"/, 'the person reads it');
    // A namesake whose name holds nothing private is told (as the fixed sentence), so the rule leaves the ordinary question alone.
    DB.run("INSERT INTO kv (project_id,key,value) VALUES (1,'Stain','v')");
    const plain = await field('Stain');
    assert.deepEqual(plain.wouldAsk.map((q) => q.code), ['duplicate-name']);
    assert.equal(plain.wouldAsk[0].message, 'Another record has the same name. A person has to confirm.');
  });

  test('a made-up key, a wrong id and an unknown command are refused in the same words whatever they were', async () => {
    const pairs = [
      [() => ext('facility.now', { '050-123 4567': 1 }), () => ext('facility.now', { '058-765 0000': 1 })],
      [() => ext('people.get', { id: 501234567 }), () => ext('people.get', { id: 581234567 })],
      [() => ext('changes.list', { command: ALICE.email }), () => ext('changes.list', { command: 'bob.nobody@lab-example.org' })]
    ];
    for (const [a, b] of pairs) assert.deepEqual(await a(), await b());
  });

  test('a search for the marker finds nothing: "[hidden]" matches no field that shows it', async () => {
    DB.run("UPDATE instruments SET location='Room 1, ask 050 123 4567' WHERE id=1");
    DB.run("UPDATE people SET organization='alice.levi@lab-example.org' WHERE id=4");
    const find = async (name, input) => (await ext(name, input)).data.total;
    assert.equal(await find('instruments.find', { query: '[hidden]' }), 0);
    assert.equal(await find('instruments.find', { query: 'ask [hidden]' }), 0);
    assert.equal(await find('people.find', { query: '[hidden]' }), 0);
    assert.equal(await find('people.find', { organization: '[hidden]' }), 0);
    assert.equal(await find('instruments.find', { query: 'Room 1' }), 1);
    assert.equal((await ext('instruments.find', { query: 'Room 1' })).data.items[0].location, 'Room 1, ask [hidden]', 'it is still shown as it reads');
  });
});
