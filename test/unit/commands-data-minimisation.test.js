/* commands-data-minimisation.test.js — the assistant does not get people's contact details unless a
 * person with Admin Mode switched that on (owner's ruling D1).
 *
 * What an outside caller is handed (Commands.runExternal) is minimised in ONE place, the core:
 *   - by key: the five fields of a person (email, mobile, workId, orcid, otherId) read "[hidden]" when they
 *     hold something, wherever they appear;
 *   - by value: any stored email, mobile, Work ID, ORCID iD or Other ID inside ANY string (a message, a
 *     question, a note, a change summary) reads "[hidden]";
 *   - no oracle: a lookup does not match on them, and a question that exists only because one matched is
 *     not put in the result.
 * The person's own reading (the approval dialog) keeps the full text, through Commands.forPerson.
 *
 * The lookup part is TABLE-DRIVEN over Commands.list({ assistant: true }): a new lookup with no sample
 * input here fails the "every lookup has a sample" test, so it cannot ship unchecked. Every sample is
 * also required to SUCCEED, because a refused request trivially leaks nothing.
 *
 * Booted once, wiped between tests (every database boot keeps its heap for the process).
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sharedCommands, ADMIN_COMMANDS } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

const NOW = new Date(2026, 5, 15, 12, 0, 0);
let Commands; let DB; let shared;

before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });

/* ---------------- the dataset: every person has distinctive values in all five fields ---------------- */

const ALICE = { email: 'alice.levi@lab-example.org', mobile: '050-123 4567', workId: 'EMP-77123', orcid: '0000-0002-1825-0097', otherId: 'VISA-9981X' };
const BEN = { email: 'ben.carmel@core-example.org', mobile: '+972 52 765 4321', workId: 'EMP-88456', orcid: '0000-0003-4567-1239', otherId: 'BADGE 5550-77' };
const RINA = { email: 'rina.shalev@old-example.org', mobile: '0539998877', workId: 'EMP-00042', orcid: '', otherId: '' };

// Every form a value can be found in, so a leak in a different spelling is caught too.
const FORMS = [
  ...Object.values(ALICE), ...Object.values(BEN), ...Object.values(RINA),
  'ALICE.LEVI@LAB-EXAMPLE.ORG', 'visa-9981x', 'emp-77123',
  '0501234567', '972527654321', '527654321', '0539998877', '0000000218250097', '0000000345671239', '000000021825', '18250097',
  '+972 50 123 4567', '052.765.4321', '052-765-4321'
].filter(Boolean);

const person = (id, name, org, who, extra) => DB.run(
  'INSERT INTO people (id,name,type,organization,department,email,mobile,work_id,orcid,other_id,is_staff,rate,is_retired) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
  [id, name, (extra && extra.type) || 'PhD', org, 'Biology', who.email, who.mobile, who.workId, who.orcid, who.otherId, (extra && extra.staff) ? 1 : 0, (extra && extra.rate) || 0, (extra && extra.retired) ? 1 : 0]);

function seed() {
  person(1, 'Alice Levi', 'Levi Lab', ALICE, { type: 'PI' });
  person(2, 'Ben Carmel', 'Core', BEN, { type: 'Facility Staff', staff: true, rate: 90 });
  person(3, 'Rina Shalev', 'Old Lab', RINA, { retired: true });
  person(4, 'Eli Empty', 'Levi Lab', { email: '', mobile: '', workId: '', orcid: '', otherId: '' });
  DB.run("INSERT INTO instruments (id,name,kind,status,location,cost,cost_unit,note) VALUES (1,'Scope','Confocal','Available','Room 1',200,'time','Keys: call 050 123 4567')");
  DB.run("INSERT INTO grants (id,name,number,note) VALUES (1,'NIH R01','R01-1','Ask EMP-77123 for the invoice')");
  DB.run("INSERT INTO projects (id,title,code,status,priority,pi_id,grant_id,start_date,end_date,notes) VALUES (1,'Live','P-1','Active','High',1,1,'2026-01-01','2026-12-31',?)",
    ['Contact Alice at alice.levi@lab-example.org or +972 50 123 4567; ORCID https://orcid.org/0000000218250097; badge visa-9981x; Ben on 052.765.4321.']);
  DB.run("INSERT INTO project_people (project_id,person_id,role) VALUES (1,1,'Principal Investigator')");
  DB.run("INSERT INTO project_people (project_id,person_id,role) VALUES (1,2,'PhD')");
  DB.run("INSERT INTO project_instruments (project_id,instrument_id) VALUES (1,1)");
  DB.run("INSERT INTO kv (project_id,key,value) VALUES (1,'Contact','Ben: 052-765-4321 / EMP-88456')");
  DB.run("INSERT INTO project_outputs (project_id,type,title,authors,doi,acknowledges_facility) VALUES (1,'publication','A paper','A. Levi (0000-0002-1825-0097)','10.1/x',1)");
  DB.run("INSERT INTO milestones (id,project_id,name,due_date,status,note) VALUES (1,1,'Late','2026-06-01','pending','Rina rina.shalev@old-example.org')");
  DB.run('INSERT INTO milestone_owners (milestone_id,person_id) VALUES (1,2)');
  DB.run("INSERT INTO person_instrument_training (person_id,instrument_id,level,trained_on,expires_on,trainer_id,note) VALUES (1,1,'Regular','2026-01-01','',2,'Trained by Ben, EMP-88456')");
  DB.run("INSERT INTO meetings (id,project_id,title,date,start_time,end_time,total_cost,note,category,attendees) VALUES (1,1,'Imaging','2026-06-10','09:00','10:00',100,'Please write to ALICE.LEVI@LAB-EXAMPLE.ORG about the sample, staff badge BADGE 5550-77.','consult','Alice Levi')");
  DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (1,1,0,100)');
  DB.run('INSERT INTO meeting_people (meeting_id,person_id) VALUES (1,1)');
  DB.run("INSERT INTO meeting_staff (meeting_id,person_id,start_time,end_time,line_cost) VALUES (1,2,'','',90)");
  DB.run("INSERT INTO service_entries (id,project_id,person_id,instrument_id,grant_id,date,description,qty,unit,rate,total_cost) VALUES (1,1,2,1,1,'2026-06-10','Prep for EMP-00042',2,'hour',45,90)");
  DB.run("INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES (?,?,?,?,?,?,?)",
    ['2026-06-01T08:00:00.000Z', 'ui', 'people.create', 'people', 1, 'Registered Alice (alice.levi@lab-example.org, 050-123 4567)',
      JSON.stringify({ name: 'Alice Levi', email: ALICE.email, mobile: ALICE.mobile, workId: ALICE.workId, orcid: ALICE.orcid, otherId: ALICE.otherId, note: 'write to alice.levi@lab-example.org' })]);
  // An older row whose input was cut off (not JSON any more): the text is returned as it is stored.
  DB.run("INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES (?,?,?,?,?,?,?)",
    ['2026-06-02T08:00:00.000Z', 'ui', 'people.update', 'people', 2, 'Person updated', '{"email":"ben.carmel@core-example.org","note":"cut off…']);
}

beforeEach(() => {
  const app = shared.reset();
  Commands = app.Commands; DB = app.DB;
  seed();
});

/* ---------------- helpers ---------------- */

const HIDE = { admin: false };
const SHOW = { admin: false, contacts: true };
const ext = (name, input, request, trusted) => Commands.runExternal(name, input, request || {}, trusted || HIDE);
const leaks = (res) => {
  const text = JSON.stringify(res).toLowerCase();
  return FORMS.filter((v) => text.includes(String(v).toLowerCase()));
};
const lookups = () => Commands.list({ assistant: true }).filter((c) => c.readOnly).map((c) => c.name);

// A valid input for every lookup the assistant is offered. A lookup missing here fails the test below.
const SAMPLES = {
  'bookings.conflicts': { date: '2026-06-10', start: '09:00', end: '10:00' },
  'bookings.get': { id: 1 },
  'bookings.list': { from: '2026-06-01', to: '2026-06-30', includeCancelled: true },
  'categories.get': {},
  'bookings.price': { title: 'Price check', date: '2026-06-10', start: '09:00', end: '10:00', note: 'write to alice.levi@lab-example.org' },
  'changes.list': { includeInput: true },
  'facility.now': {},
  'grants.find': {},
  'instruments.find': {},
  'instruments.get': { id: 1 },
  'instruments.schedule': { instrumentId: 1, from: '2026-06-01', to: '2026-06-30' },
  'lists.get': { name: 'labs' },
  'people.find': {},
  'people.get': { id: 1 },
  'projects.find': {},
  'projects.get': { id: 1 },
  'serviceEntries.list': {},
  'serviceEntries.price': { id: 1, staffId: 2, qty: 0.4, unit: 'hour', rate: 100 }
};
// More than one call per lookup where the answer differs a lot.
const MORE = [
  ['people.find', { includeRetired: true }],
  ['people.find', { query: 'Alice' }],
  ['people.find', { organization: 'Levi Lab', includeRetired: true }],
  ['people.get', { id: 2 }], ['people.get', { id: 3 }], ['people.get', { id: 4 }],
  ['projects.get', { id: 1, from: '2026-01-01', to: '2026-12-31' }],
  ['changes.list', {}], ['changes.list', { actor: 'ui', includeInput: true }],
  ['lists.get', { name: 'person-position' }], ['lists.get', {}],
  ['categories.get', { category: 'consult' }]
];

/* ================================================================ every lookup */

describe('every lookup the assistant is offered', () => {
  test('has a sample here, so a new lookup cannot ship unchecked', () => {
    const missing = lookups().filter((n) => !SAMPLES[n]);
    assert.deepEqual(missing, [], 'add a valid sample input for each of these to SAMPLES');
    assert.deepEqual(Object.keys(SAMPLES).filter((n) => !lookups().includes(n)), [], 'and no sample for a command that is not a lookup');
  });

  const everyCall = () => Object.entries(SAMPLES).concat(MORE);

  test('hidden (the default): no stored contact detail, in any spelling, is in what comes back', async () => {
    for (const [name, input] of everyCall()) {
      const res = await ext(name, input);
      assert.equal(res.ok, true, `${name} ${JSON.stringify(input)} → ${JSON.stringify(res)}`);
      assert.deepEqual(leaks(res), [], `${name} ${JSON.stringify(input)} leaked`);
    }
  });

  test('with no trusted object at all, and with contacts that are not exactly true, it is hidden too', async () => {
    for (const trusted of [undefined, {}, { contacts: false }, { contacts: 'true' }, { contacts: 1 }, { contacts: {} }, { contacts: null }]) {
      for (const [name, input] of [['people.find', {}], ['people.get', { id: 1 }], ['projects.get', { id: 1 }], ['bookings.get', { id: 1 }]]) {
        const res = await Commands.runExternal(name, input, {}, trusted);
        assert.equal(res.ok, true);
        assert.deepEqual(leaks(res), [], `${name} with ${JSON.stringify(trusted)}`);
      }
    }
  });

  test('allowed (trusted.contacts === true): the same calls succeed and nothing is hidden; the person\'s values are there', async () => {
    for (const [name, input] of everyCall()) {
      const res = await ext(name, input, {}, SHOW);
      assert.equal(res.ok, true, `${name} ${JSON.stringify(input)} → ${JSON.stringify(res)}`);
      assert.ok(!JSON.stringify(res).includes('[hidden]'), `${name}: nothing is hidden when it is allowed`);
    }
    const found = JSON.stringify(await ext('people.find', {}, {}, SHOW));
    const got = JSON.stringify(await ext('people.get', { id: 1 }, {}, SHOW));
    Object.values(ALICE).forEach((v) => { assert.ok(found.includes(v), `people.find shows ${v}`); assert.ok(got.includes(v), `people.get shows ${v}`); });
    assert.ok(JSON.stringify(await ext('projects.get', { id: 1 }, {}, SHOW)).includes('Contact Alice at alice.levi@lab-example.org or +972 50 123 4567'), 'a note is whole when allowed');
    assert.ok(JSON.stringify(await ext('bookings.get', { id: 1 }, {}, SHOW)).includes('ALICE.LEVI@LAB-EXAMPLE.ORG'));
  });

  test('the same lookups run through run() (a person at the app) are never minimised', () => {
    const res = Commands.run('people.find', {}, { now: NOW });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.items.find((p) => p.name === 'Alice Levi').email, ALICE.email);
    assert.equal(Commands.forPerson(res), res, 'nothing to undo: it was never minimised');
    // Even a ctx that says contacts are hidden changes only what a lookup MATCHES, never what run() returns.
    const asked = Commands.run('people.get', { id: 1 }, { now: NOW, contactsHidden: false });
    assert.equal(asked.data.person.workId, ALICE.workId);
  });
});

/* ================================================================ by key */

describe('by key: the five fields of a person', () => {
  test('a field that holds something reads "[hidden]", an empty one stays empty, and the rest is untouched', async () => {
    const find = await ext('people.find', { includeRetired: true });
    const by = Object.fromEntries(find.data.items.map((p) => [p.name, p]));
    ['email', 'mobile', 'workId', 'orcid', 'otherId'].forEach((k) => assert.equal(by['Alice Levi'][k], '[hidden]', k));
    ['email', 'mobile', 'workId'].forEach((k) => assert.equal(by['Rina Shalev'][k], '[hidden]', k));
    ['orcid', 'otherId'].forEach((k) => assert.equal(by['Rina Shalev'][k], '', `${k}: Rina has none, and it stays empty so the assistant can tell`));
    ['email', 'mobile', 'workId', 'orcid', 'otherId'].forEach((k) => assert.equal(by['Eli Empty'][k], '', k));
    assert.equal(by['Ben Carmel'].rate, 90, 'a number that is not one of the five is not touched');
    assert.equal(by['Alice Levi'].organization, 'Levi Lab');
    assert.equal(by['Alice Levi'].id, 1);
    const get = await ext('people.get', { id: 1 });
    assert.equal(get.data.person.email, '[hidden]');
    assert.equal(get.data.person.name, 'Alice Levi');
  });

  test('any depth and any spelling of the key: snake_case, capitals, nested lists', () => {
    Commands.define({
      name: 'test.deep', title: 'Deep', description: 'A lookup that nests a person.', readOnly: true, input: { type: 'object', properties: {} },
      run: () => ({ message: 'deep', data: { a: [{ b: { Email: 'x@y.org', work_id: 'W-1', ORCID: '0000-0000-0000-0000', other_id: '', mobile: null, phone: '1' } }] } })
    });
    return ext('test.deep', {}).then((res) => {
      assert.deepEqual(res.data.a[0].b, { Email: '[hidden]', work_id: '[hidden]', ORCID: '[hidden]', other_id: '', mobile: null, phone: '[hidden]' });
    });
  });
});

/* ================================================================ by value */

describe('by value: stored contact details inside any string', () => {
  const getText = async (name, input, pick) => pick(await ext(name, input));

  test('a note that quotes an email, a phone number, an ORCID iD and an Other ID has each replaced and the rest kept', async () => {
    const notes = (await ext('projects.get', { id: 1 })).data.project.notes;
    assert.equal(notes, 'Contact Alice at [hidden] or [hidden]; ORCID https://orcid.org/[hidden]; badge [hidden]; Ben on [hidden].');
  });

  test('a booking note written by a person is scrubbed too (an email in capitals, a staff badge with a space)', async () => {
    const note = (await ext('bookings.get', { id: 1 })).data.note;
    assert.equal(note, 'Please write to [hidden] about the sample, staff badge [hidden].');
  });

  test('a custom field, a research output, a milestone, a training note, a service entry, a grant and an instrument note', async () => {
    const p = (await ext('projects.get', { id: 1 })).data;
    assert.equal(p.customFields.items[0].value, 'Ben: [hidden] / [hidden]');
    assert.equal(p.outputs.items[0].authors, 'A. Levi ([hidden])');
    assert.equal(p.milestones.items[0].note, 'Rina [hidden]');
    assert.equal((await ext('people.get', { id: 1 })).data.training[0].note, 'Trained by Ben, [hidden]');
    assert.equal((await ext('serviceEntries.list', {})).data.items[0].description, 'Prep for [hidden]');
    assert.equal((await ext('grants.find', {})).data.items[0].note, 'Ask [hidden] for the invoice');
    assert.equal((await ext('instruments.get', { id: 1 })).data.instrument.note, 'Keys: call [hidden]');
  });

  test('a mobile is found by its digits however it is written, with or without the 0 and with a country code', async () => {
    const mk = (note) => { DB.run('UPDATE projects SET notes=? WHERE id=1', [note]); return ext('projects.get', { id: 1 }).then((r) => r.data.project.notes); };
    assert.equal(await mk('a 0501234567 b'), 'a [hidden] b');
    assert.equal(await mk('a 050 123 4567 b'), 'a [hidden] b');
    assert.equal(await mk('a (050) 123-4567. b'), 'a [hidden]. b', 'its brackets go with it');
    assert.equal(await mk('a +972-50-123-4567 b'), 'a [hidden] b');
    assert.equal(await mk('a 1234567 b'), 'a 1234567 b', 'the tail of a stored number is not the number');
    assert.equal(await mk('a 00972501234567 b'), 'a [hidden] b');
    assert.equal(await mk('a 972 50 123 4567 b'), 'a [hidden] b');
    assert.equal(await mk('a 0501234568 b'), 'a 0501234568 b', 'a different number is not touched');
    assert.equal(await mk('call 0501234567 or 0539998877'), 'call [hidden] or [hidden]', 'two numbers in a row');
    assert.equal(await mk('0539998877 0501234567'), '[hidden] [hidden]', 'two numbers side by side');
  });

  test('an ORCID iD is found with dashes, without, with spaces, with its label and as an address, in either case', async () => {
    const mk = (note) => { DB.run('UPDATE projects SET notes=? WHERE id=1', [note]); return ext('projects.get', { id: 1 }).then((r) => r.data.project.notes); };
    for (const form of ['0000-0002-1825-0097', '0000000218250097', '0000 0002 1825 0097', 'https://orcid.org/0000-0002-1825-0097']) {
      assert.equal(await mk(`id ${form} end`), form.startsWith('https') ? 'id https://orcid.org/[hidden] end' : 'id [hidden] end', form);
    }
    assert.equal(await mk('ORCID: 0000-0002-1825-0097'), 'ORCID: [hidden]');
    assert.equal(await mk('id 0000-0002-1825-0098 end'), 'id 0000-0002-1825-0098 end', 'another ORCID iD is not touched');
  });

  test('an email or an ID is found in any case, and only standing on its own', async () => {
    const mk = (note) => { DB.run('UPDATE projects SET notes=? WHERE id=1', [note]); return ext('projects.get', { id: 1 }).then((r) => r.data.project.notes); };
    assert.equal(await mk('Alice.Levi@Lab-Example.org'), '[hidden]');
    assert.equal(await mk('mailto:alice.levi@lab-example.org?subject=x'), 'mailto:[hidden]?subject=x');
    assert.equal(await mk('<alice.levi@lab-example.org>'), '<[hidden]>');
    assert.equal(await mk('emp-77123'), '[hidden]');
    assert.equal(await mk('EMP-771234'), 'EMP-771234', 'inside a longer ID it is another ID');
    assert.equal(await mk('xEMP-77123'), 'xEMP-77123');
    assert.equal(await mk('ÉMP-77123'), 'ÉMP-77123');
    // A stored address followed by more text with no space ("...org.Thanks") must not leak, so an address that merely STARTS with it is hidden too.
    assert.equal(await mk('alice.levi@lab-example.org.uk'), '[hidden]', 'the whole run of address characters around the value goes');
  });

  test('a hidden character inside a stored value does not let it through', async () => {
    DB.run("UPDATE people SET email='alice​.levi@lab-example.org' WHERE id=1");
    DB.run('UPDATE projects SET notes=? WHERE id=1', ['write to alice.levi@lab-example.org']);
    assert.equal((await ext('projects.get', { id: 1 })).data.project.notes, 'write to [hidden]');
  });

  test('the people on record are read when the result is made: a person added a moment ago is hidden too, and a retired one', async () => {
    DB.run("INSERT INTO people (id,name,type,email) VALUES (9,'New Nora','PhD','nora.new@fresh-example.org')");
    DB.run('UPDATE projects SET notes=? WHERE id=1', ['nora.new@fresh-example.org and rina.shalev@old-example.org']);
    assert.equal((await ext('projects.get', { id: 1 })).data.project.notes, '[hidden] and [hidden]');
  });

  test('a value shorter than 4 characters is ignored, so a short ID cannot blank ordinary text (the field still reads "[hidden]")', async () => {
    DB.run("INSERT INTO people (id,name,type,email,mobile,work_id,other_id) VALUES (5,'Short Sue','PhD','a@b','123','A12','777')");
    DB.run("UPDATE projects SET title='A12 plan 777 for 123 and a@b', notes='room 12, 777 samples' WHERE id=1");
    const find = await ext('projects.find', {});
    assert.equal(find.data.items[0].title, 'A12 plan 777 for 123 and a@b');
    assert.equal((await ext('projects.get', { id: 1 })).data.project.notes, 'room 12, 777 samples');
    const sue = (await ext('people.find', { query: 'Short' })).data.items[0];
    assert.equal(sue.workId, '[hidden]', 'the field is hidden by key whatever its length');
  });

  test('a stored number is not taken out of a date, a time or a longer number', async () => {
    DB.run("INSERT INTO people (id,name,type,work_id,other_id) VALUES (6,'Date Dan','PhD','2026','1234')");
    DB.run("UPDATE projects SET notes=? WHERE id=1", ['ID 2026 and 2026-06-10 and 12:34 and 1,234.50 and 1234x and 1234']);
    const res = await ext('projects.get', { id: 1 });
    assert.equal(res.data.project.notes, 'ID [hidden] and 2026-06-10 and 12:34 and 1,234.50 and 1234x and [hidden]');
    assert.equal(res.data.project.startDate, '2026-01-01');
    assert.equal(res.data.milestones.items[0].dueDate, '2026-06-01');
    // (the date is in the data: a lookup's message is a fixed sentence while contact details are hidden)
    const now = await ext('facility.now', {});
    assert.match(now.data.today, /^20\d\d-\d\d-\d\d$/, 'today\'s date, whatever the year');
    assert.equal(now.message, 'Today\'s Date and Time: here is the answer.');
  });

  test('only strings are searched: a number that equals a stored ID is left alone', async () => {
    DB.run("INSERT INTO people (id,name,type,work_id) VALUES (6,'Num Nat','PhD','100')");
    DB.run("INSERT INTO people (id,name,type,work_id) VALUES (7,'Num Nat Two','PhD','90')");
    DB.run("INSERT INTO people (id,name,type,work_id) VALUES (8,'Num Nat Three','PhD','10000')");
    assert.equal((await ext('bookings.get', { id: 1 })).data.total, 100);
  });

  test('a long note full of words is scrubbed quickly', async () => {
    const note = ('word alice.levi@lab-example.org 12 34 ' + 'lorem ipsum dolor sit amet, '.repeat(3)).repeat(150);
    DB.run('UPDATE projects SET notes=? WHERE id=1', [note]);
    const t0 = Date.now();
    const res = await ext('projects.get', { id: 1 });
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
    assert.ok(!res.data.project.notes.includes('alice.levi'));
    assert.ok(res.data.project.notes.length > 10000);
  });

  test('a few thousand people are minimised in well under a few seconds', async () => {
    DB.transaction(() => {
      for (let i = 0; i < 3000; i++) {
        DB.run('INSERT INTO people (name,type,organization,email,mobile,work_id,orcid,other_id) VALUES (?,"PhD",?,?,?,?,?,?)',
          [`Person ${i}`, `Lab ${i % 40}`, `person${i}@many-example.org`, `05${String(10000000 + i)}`, `EMP-${100000 + i}`, `0000-0001-${String(1000 + (i % 9000)).padStart(4, '0')}-${String(1000 + i).padStart(4, '0')}`, `ID ${200000 + i}`]);
      }
    });
    const t0 = Date.now();
    const res = await ext('people.find', { limit: 200 });
    const find = Date.now() - t0;
    assert.equal(res.ok, true);
    assert.equal(res.data.items.length, 200);
    assert.deepEqual(leaks(res), []);
    assert.ok(!JSON.stringify(res).includes('many-example.org'));
    const t1 = Date.now();
    const list = await ext('bookings.list', { from: '2026-06-01', to: '2026-06-30' });
    assert.equal(list.ok, true);
    assert.ok(find < 4000 && Date.now() - t1 < 4000, `people.find ${find} ms, bookings.list ${Date.now() - t1} ms`);
  });
});

/* ================================================================ no oracle */

describe('no oracle: while hidden, a lookup does not match on contact details', () => {
  const QUERIES = [ALICE.email, 'alice.levi', 'lab-example', ALICE.mobile, '0501234567', '1234567', ALICE.workId, 'emp-77', ALICE.otherId, 'visa-99',
    ALICE.orcid, '0000000218250097', '18250097', 'https://orcid.org/0000-0002-1825-0097', BEN.mobile, '765 4321', BEN.otherId];

  test('searching people by an email, a phone number, an ID or an ORCID iD finds nobody, and does not say why it did not', async () => {
    for (const query of QUERIES) {
      const res = await ext('people.find', { query, includeRetired: true });
      assert.equal(res.ok, true);
      assert.equal(res.data.total, 0, `hidden: "${query}" found someone`);
      assert.deepEqual(res.data.items, []);
    }
  });

  test('the same searches DO find them when the person has allowed it (so the test above can tell)', async () => {
    for (const query of QUERIES) {
      const res = await ext('people.find', { query, includeRetired: true }, {}, SHOW);
      assert.ok(res.data.total >= 1, `allowed: "${query}" found nobody`);
    }
  });

  test('the name and the lab are still searchable while hidden, and the lab filter works', async () => {
    assert.equal((await ext('people.find', { query: 'alice' })).data.items[0].name, 'Alice Levi');
    assert.equal((await ext('people.find', { query: 'levi lab' })).data.total, 2);
    assert.equal((await ext('people.find', { organization: 'Levi Lab' })).data.total, 2);
  });

  test('a person found by name has no contact detail in the answer, so a find by name cannot be compared with a find by email', async () => {
    const a = await ext('people.find', { query: 'Alice' });
    assert.deepEqual(leaks(a), []);
  });

  test('an unknown command or a request echoing a contact detail is answered without it', async () => {
    const r = await ext('people.nobody@' + 'lab-example.org', {});
    assert.equal(r.ok, false);
    assert.deepEqual(leaks(r), []);
    const log = await ext('changes.list', { command: ALICE.email });
    assert.equal(log.ok, false);
    assert.equal(log.errors[0].code, 'unknown-command');
    assert.equal(log.errors[0].message, 'There is no command with that name.', 'what the caller sent is never quoted back, right or wrong (see the echo test)');
    const shown = await ext('changes.list', { command: ALICE.email }, {}, SHOW);
    assert.match(shown.errors[0].message, /alice\.levi@lab-example\.org/);
  });
});

/* ================================================================ questions and refusals */

describe('a question a write command asks quotes contact details: the person reads it whole, the assistant does not', () => {
  // With Admin Mode on (only for a caller the app itself trusts: the bridge, while the person allows admin requests and Admin Mode is on) every
  // gated decision is also put to a person, so the questions are picked out by their code.
  const ADMIN_HIDE = { admin: true };
  const ADMIN_SHOW = { admin: true, contacts: true };
  const asks = (res, code) => (res.wouldAsk || []).filter((q) => q.code === code);
  const codes = (res) => (res.wouldAsk || []).map((q) => q.code);

  test('a namesake question (a dry run): the assistant is told one fixed sentence (nothing of the namesake), and the person\'s view is whole', async () => {
    const dry = await ext('people.create', { name: 'Ben Carmel', email: BEN.email }, { dryRun: true }, ADMIN_HIDE);
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.deepEqual(codes(dry), ['admin-decision', 'duplicate-name']);
    const name = asks(dry, 'duplicate-name')[0];
    assert.ok(name, 'a namesake is still a question: it says nothing about a contact detail');
    assert.deepEqual(leaks(dry), []);
    // Second review of 1.16.0, B1: the namesake's description (its lab, "[hidden]") appeared only when an identifier was shared too, which told a
    // right guess from a wrong one. The assistant gets the fixed sentence for the code in both cases.
    assert.equal(name.message, 'Another record has the same name. A person has to confirm.');
    assert.ok(!/is the same too/.test(name.message), 'it does not say the email matched');
    const mine = Commands.forPerson(dry);
    assert.notEqual(mine, dry);
    assert.match(asks(mine, 'duplicate-name')[0].message, /ben\.carmel@core-example\.org/);
    assert.match(asks(mine, 'duplicate-name')[0].message, /The email address is the same too/);
    const allowed = await ext('people.create', { name: 'Ben Carmel', email: BEN.email }, { dryRun: true }, ADMIN_SHOW);
    assert.match(asks(allowed, 'duplicate-name')[0].message, /ben\.carmel@core-example\.org/);
    assert.equal(Commands.forPerson(allowed), allowed);
  });

  test('a question that exists only because a contact detail matched is left out of what the assistant is told, and still asked of the person', async () => {
    const input = { name: 'Zed Zeta', email: ALICE.email };
    const dry = await ext('people.create', input, { dryRun: true }, ADMIN_HIDE);
    assert.equal(dry.ok, true);
    assert.deepEqual(codes(dry), ['admin-decision'], 'no sign that someone has this email');
    assert.deepEqual(leaks(dry), []);
    assert.deepEqual(codes(Commands.forPerson(dry)), ['admin-decision', 'duplicate-contact']);
    assert.match(asks(Commands.forPerson(dry), 'duplicate-contact')[0].message, /alice\.levi@lab-example\.org/);
    assert.match(asks(await ext('people.create', input, { dryRun: true }, ADMIN_SHOW), 'duplicate-contact')[0].message, /alice\.levi@lab-example\.org/);
    // A different address: the answer is the same for the assistant as when it matched.
    const other = await ext('people.create', { name: 'Zed Zeta', email: 'nobody@nowhere-example.org' }, { dryRun: true }, ADMIN_HIDE);
    assert.deepEqual(other, dry, 'a match and a miss look the same');
    assert.deepEqual(codes(Commands.forPerson(other)), ['admin-decision']);
  });

  test('the same for an edit that takes a namesake\'s contact (the question exists only because they share one)', async () => {
    DB.run("INSERT INTO people (id,name,type,email) VALUES (7,'Ben Carmel','PhD','other@x-example.org')");
    const input = { id: 7, email: BEN.email };
    const dry = await ext('people.update', input, { dryRun: true }, ADMIN_HIDE);
    assert.equal(dry.ok, true);
    assert.deepEqual(codes(dry), ['admin-decision']);
    assert.deepEqual(codes(Commands.forPerson(dry)), ['admin-decision', 'duplicate-name']);
    assert.match(asks(await ext('people.update', input, { dryRun: true }, ADMIN_SHOW), 'duplicate-name')[0].message, /is the same too/);
  });

  test('the person is asked the whole question (trusted.approve gets the full text), whatever the assistant is told', async () => {
    const asked = [];
    const approve = async (q) => { asked.push(q); return true; };
    const res = await ext('people.create', { name: 'Zed Zeta', email: ALICE.email }, {}, { admin: true, approve });
    assert.equal(res.ok, true);
    assert.deepEqual(asked.map((q) => q.code), ['admin-decision', 'duplicate-contact']);
    assert.match(asked[1].message, /alice\.levi@lab-example\.org/, 'the person reads the email');
    assert.deepEqual(leaks(res), []);
  });

  test('a "no" is reported without naming the question that exists only because of a contact detail, and with its title when allowed', async () => {
    const approver = (q) => q.code === 'admin-decision';        // yes to the Admin Mode question, no to the other
    const no = await ext('people.create', { name: 'Zed Zeta', email: ALICE.email }, {}, { admin: true, approve: async (q) => approver(q) });
    assert.equal(no.ok, false);
    assert.equal(no.errors[0].code, 'declined');
    assert.equal(no.errors[0].message, 'Not done: the person was asked to confirm this change and did not.', 'a fixed sentence: no title, no reason');
    assert.ok(!/Possible Duplicate/.test(JSON.stringify(no)));
    const shown = await ext('people.create', { name: 'Zed Zeta', email: ALICE.email }, {}, { admin: true, contacts: true, approve: async (q) => approver(q) });
    assert.equal(shown.errors[0].message, 'Not done: the person was asked "Possible Duplicate" and did not confirm.');
    // With nobody to ask, the Admin Mode question is the first one and is named as it always was.
    const none = await ext('people.create', { name: 'Zed Zeta', email: ALICE.email }, {}, { admin: true });
    assert.equal(none.errors[0].code, 'approval-unavailable');
    // Whatever the question was, the assistant is told the same fixed sentence; with contacts allowed the title is named as it always was.
    DB.run('UPDATE projects SET is_archived=1 WHERE id=1');
    const decl = await ext('bookings.create', { title: 'On archive', date: '2027-03-01', projectId: 1 }, {}, { approve: async () => false });
    assert.equal(decl.errors[0].message, 'Not done: the person was asked to confirm this change and did not.');
    const declShown = await ext('bookings.create', { title: 'On archive', date: '2027-03-01', projectId: 1 }, {}, { contacts: true, approve: async () => false });
    assert.equal(declShown.errors[0].message, 'Not done: the person was asked "Project Archived" and did not confirm.');
  });

  test('a refusal never carries a contact detail (an unknown command echoes what was sent)', async () => {
    const r = await ext('nobody.' + 'alice.levi@lab-example.org', {});
    assert.deepEqual(leaks(r), []);
    assert.equal(r.errors[0].code, 'unknown-command');
  });

  test('hidden characters in a request: the result, a dry run and the message carry none of the contact details either', async () => {
    const rlo = String.fromCharCode(0x202E);
    const input = { title: 'Hidden', date: '2027-03-01', note: `see ${rlo}alice.levi@lab-example.org${rlo} and +972 50 123 4567` };
    const dry = await ext('bookings.create', input, { dryRun: true });
    assert.equal(dry.ok, true);
    assert.ok(dry.hiddenCharacters && dry.hiddenCharacters.count > 0, 'the hidden characters are still reported');
    assert.deepEqual(leaks(dry), []);
    const real = await ext('bookings.create', input, {}, { admin: false, approve: async () => true });
    assert.equal(real.ok, true);
    assert.ok(real.hiddenCharacters);
    assert.deepEqual(leaks(real), []);
    const flagged = await ext('bookings.create', { title: 'Hidden two', date: '2027-03-01', note: 'x‍y' + rlo }, { dryRun: true });
    assert.deepEqual(leaks(flagged), []);
  });

  test('a booking made by the assistant that quotes a contact in its note: what comes back is scrubbed, what is stored is what was sent', async () => {
    const res = await ext('bookings.create', { title: 'Mail alice.levi@lab-example.org', date: '2027-03-01', note: 'write to alice.levi@lab-example.org' }, {}, { admin: false, approve: async () => true });
    assert.equal(res.ok, true);
    assert.deepEqual(leaks(res), []);
    const stored = DB.row('SELECT title, note FROM meetings WHERE id=?', [res.id]);
    assert.equal(stored.title, 'Mail alice.levi@lab-example.org', 'storage is not touched');
    assert.match(stored.note, /alice\.levi@lab-example\.org/);
  });
});

/* ================================================================ the change history */

describe('the change history', () => {
  test('the typed input is left out by default, even when allowed', async () => {
    for (const trusted of [HIDE, SHOW]) {
      const res = await ext('changes.list', {}, {}, trusted);
      assert.equal(res.ok, true);
      assert.ok(res.data.items.length >= 2);
      res.data.items.forEach((c) => assert.equal('input' in c, false));
    }
  });

  test('summaries are scrubbed by value, and the input (when asked for) by key and by value, also when it was cut off and is no longer JSON', async () => {
    const res = await ext('changes.list', { includeInput: true });
    const by = Object.fromEntries(res.data.items.map((c) => [c.command, c]));
    assert.equal(by['people.create'].summary, 'Registered Alice ([hidden], [hidden])');
    const input = by['people.create'].input;
    ['email', 'mobile', 'workId', 'orcid', 'otherId'].forEach((k) => assert.equal(input[k], '[hidden]', k));
    assert.equal(input.note, 'write to [hidden]');
    assert.equal(input.name, 'Alice Levi');
    assert.equal(by['people.update'].input, '{"email":"[hidden]","note":"cut off…');
    assert.deepEqual(leaks(res), []);
  });
});

/* ================================================================ by construction */

describe('the full text cannot reach the helper: the result an outside caller gets holds none of it', () => {
  test('the returned object, its JSON, a spread copy and a structured clone hold no contact detail; only forPerson of the original reads it', async () => {
    const res = await ext('people.get', { id: 1 });
    assert.deepEqual(leaks(res), []);
    assert.deepEqual(leaks(JSON.parse(JSON.stringify(res))), []);
    assert.deepEqual(leaks({ ...res }), []);
    assert.deepEqual(leaks(structuredClone(res)), []);
    assert.deepEqual(Object.getOwnPropertySymbols(res), [], 'no hidden slot');
    assert.deepEqual(Object.getOwnPropertyNames(res).sort(), ['command', 'data', 'id', 'message', 'ok']);
    Object.getOwnPropertyNames(res).forEach((k) => assert.equal(Object.getOwnPropertyDescriptor(res, k).get, undefined, `${k} is not a getter`));
    assert.equal(Commands.forPerson(res).data.person.email, ALICE.email, 'the dialog\'s reading is whole');
    const copy = { ...res };
    assert.equal(Commands.forPerson(copy), copy, 'a copy is not linked to the full one');
    assert.equal(Commands.forPerson(null), null);
    assert.equal(Commands.forPerson('x'), 'x');
  });

  test('when contacts are allowed there is nothing to undo: forPerson returns the very result', async () => {
    const res = await ext('people.get', { id: 1 }, {}, SHOW);
    assert.equal(Commands.forPerson(res), res);
  });

  test('a request cannot ask for contact details: a field named contacts or trusted is refused as unknown, and a request object cannot say it', async () => {
    const field = await ext('people.find', { contacts: true });
    assert.equal(field.ok, false);
    assert.equal(field.errors[0].code, 'unknown-field');
    assert.equal((await ext('people.find', { trusted: { contacts: true } })).errors[0].code, 'unknown-field');
    assert.equal((await ext('bookings.create', { title: 'x', date: '2027-03-01', contacts: true }, { dryRun: true })).errors[0].code, 'unknown-field');
    const asked = await Commands.runExternal('people.get', { id: 1 }, { contacts: true, trusted: { contacts: true }, admin: true }, HIDE);
    assert.equal(asked.data.person.email, '[hidden]');
    const dry = await Commands.runExternal('people.get', { id: 1 }, { dryRun: true, contactsHidden: false }, HIDE);
    assert.equal(dry.data.person.email, '[hidden]');
  });

  test('the bridge posts only what runExternal returned: forPerson is used for the dialog and the toast, never in an answer', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'js', 'bridge.js'), 'utf8');
    const uses = src.split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => /forPerson\(/.test(l) && !/^\s*(\/\/|\*)/.test(l));
    assert.ok(uses.length >= 3, 'the dialog reads the person\'s view');
    const start = src.indexOf('async function execute(');
    const end = src.indexOf('const CHANGED_NOTICE');
    const inside = (line) => src.split('\n').slice(0, line - 1).join('\n').length >= start && src.split('\n').slice(0, line - 1).join('\n').length < end;
    uses.forEach(([n, l]) => {
      assert.ok(inside(n), `forPerson outside execute(), line ${n}: ${l.trim()}`);
      assert.ok(!/postResult|return\s/.test(l), `forPerson is not returned or posted: ${l.trim()}`);
    });
    // Every answer the bridge posts is `result` (from execute(), which returns runExternal's own object), or one of its own constant refusals.
    const posts = src.split('\n').filter((l) => /postResult\(/.test(l) && !/^\s*(\/\/|\*)/.test(l) && !/async function postResult/.test(l));
    assert.equal(posts.length, 3);
    posts.forEach((l) => assert.ok(/postResult\(session, call\.id, (result|declined\(call\.name\)|failure\()/.test(l), `an answer posted from something else: ${l.trim()}`));
    const returns = src.slice(start, end).split('\n').filter((l) => /^\s*return\s/.test(l) && /(dry|fresh|first|looked|result|runExternal)\b/.test(l));
    returns.forEach((l) => assert.ok(!/forPerson|mine/.test(l), `execute() returns the person's view: ${l.trim()}`));
    assert.ok(/trusted\.contacts|contacts: contactsAllowed\(\)/.test(src), 'the bridge passes the setting as trusted.contacts');
    assert.ok(!/\[hidden\]|scrub|minimi[sz]e/i.test(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')), 'the bridge holds no rule about it');
  });
});

/* ================================================================ what the assistant is offered */

describe('what the assistant is offered', () => {
  const walk = (schema, found, trail) => {
    if (!schema || typeof schema !== 'object') return;
    Object.entries(schema.properties || {}).forEach(([k, v]) => { if (/^(email|mobile|phone|workid|orcid|otherid)/i.test(k.replace(/[\s_-]+/g, ''))) found.push(trail + k); walk(v, found, trail + k + '.'); });
    if (schema.items) walk(schema.items, found, trail + '[].');
  };

  test('no command open without Admin Mode takes a contact detail as input: only the facility\'s side does', () => {
    const open = Commands.list({ assistant: true }).filter((c) => !ADMIN_COMMANDS.includes(c.name));
    assert.ok(open.length > 20);
    open.forEach((c) => {
      const found = [];
      walk(c.inputSchema, found, '');
      assert.deepEqual(found, [], `${c.name} takes ${found.join(', ')}`);
    });
    const gated = Commands.list({ assistant: true }).filter((c) => ADMIN_COMMANDS.includes(c.name) && (() => { const f = []; walk(c.inputSchema, f, ''); return f.length > 0; })()).map((c) => c.name);
    assert.deepEqual(gated.sort(), ['people.create', 'people.update', 'projects.create'], 'the commands that DO take them all need Admin Mode');
  });

  test('every open command\'s answer, dry run or refusal is free of contact details, on the sample data', async () => {
    const open = Commands.list({ assistant: true }).filter((c) => !c.readOnly && !ADMIN_COMMANDS.includes(c.name)).map((c) => c.name);
    for (const name of open) {
      for (const input of [{}, { id: 1 }, { id: 1, projectId: 1, title: 'x' }]) {
        const res = await ext(name, input, { dryRun: true });
        assert.deepEqual(leaks(res), [], `${name} ${JSON.stringify(input)}`);
      }
    }
    for (const [name, input] of [
      ['bookings.update', { id: 1, title: 'Retitled' }], ['bookings.cancel', { id: 1 }], ['projects.update', { id: 1, notes: 'see alice.levi@lab-example.org' }],
      ['projects.addMember', { projectId: 1, personId: 4, role: 'PhD' }], ['milestones.update', { id: 1, name: 'Late' }], ['customFields.update', { id: 1, value: 'x' }],
      ['outputs.update', { id: 1, title: 'A paper' }], ['milestones.delete', { id: 1 }], ['customFields.delete', { id: 1 }], ['outputs.delete', { id: 1 }]
    ]) {
      const res = await ext(name, input, { dryRun: true });
      assert.deepEqual(leaks(res), [], `${name} ${JSON.stringify(input)} → ${JSON.stringify(res)}`);
    }
  });

  test('the tool descriptions tell the assistant what "[hidden]" means and where the person changes it, in plain words', () => {
    const by = Object.fromEntries(Commands.list({ assistant: true }).map((c) => [c.name, c]));
    ['people.find', 'people.get', 'changes.list'].forEach((n) => {
      assert.match(by[n].description, /\[hidden\]/, n);
      assert.match(by[n].description, /Settings/, n);
    });
    assert.ok(!/schema|boolean|join table|transaction/i.test(by['people.find'].description));
    assert.match(by['people.find'].inputSchema.properties.query.description, /name or lab/);
  });
});
