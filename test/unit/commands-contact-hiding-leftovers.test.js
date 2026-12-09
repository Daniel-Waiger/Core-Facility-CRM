/* commands-contact-hiding-leftovers.test.js — what the sixth review of owner's ruling D1 found besides the clash sentences (the clashes: see
 * commands-data-minimisation-joins.test.js).
 *
 * The rule: while "Let the Assistant See Contact Details" is off, no contact value of a registered person reaches the assistant, and the assistant
 * cannot CONFIRM a guessed value without a person's Allow.
 *
 *   B2  a mailbox written with a plus tag was found by a pattern that tried only eight starts, nothing longer than 256 characters, and backtracked:
 *       eight apostrophes (or ten thousand) in front of "alice.levi+q@lab.org", or a local part of more than 256 characters with an apostrophe in it,
 *       showed the tagged address, and "aaaa...a'+x@lab.org" took seconds. It is a walk now, linear in the text.
 *   B3  a lookup filtered by an id that does not exist answered with an empty list, so the lists of the lookups disagreed with their `get` and a
 *       mistaken id looked like "nothing booked". An id filter naming a record that is not there is refused not-found, field named, in every lookup.
 *   B4  a list sorted by a NAME or a CODE ranked a record whose name reads "[hidden]" to the assistant by the stored text. While contacts are hidden
 *       a list is sorted by the text the assistant is SHOWN, ties by id; for everyone else the order is the database's, untouched.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { seedContacts } = require('./helpers/contact-data');

let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); });

const HIDE = { admin: false };
const SHOW = { admin: false, contacts: true };
const ext = (name, input, trusted) => Commands.runExternal(name, input, {}, trusted || HIDE);
const H = '[hidden]';
const note = async (text) => {
  DB.run('UPDATE projects SET notes=? WHERE id=1', [text]);
  return (await ext('projects.get', { id: 1 })).data.project.notes;
};
const timed = async (text) => { const t0 = Date.now(); const out = await note(text); return { out, ms: Date.now() - t0 }; };
const ADDRESS = 'alice.levi+q@lab-example.org';

describe('B2: a mailbox with a plus tag, however much stands in front of it', () => {
  test('eight apostrophes, and ten thousand, in front of the address do not show it', async () => {
    assert.equal(await note(`'''''''' ${ADDRESS}`), `'''''''' ${H}`);
    assert.equal(await note(`''''''''${ADDRESS}`), `''''''''${H}`);
    assert.equal(await note(`${"'".repeat(10000)}${ADDRESS}`), `${"'".repeat(10000)}${H}`);
    assert.equal(await note(`${"'".repeat(10000)} ${ADDRESS} after`), `${"'".repeat(10000)} ${H} after`);
  });

  test('a run of more than 256 characters in front, with an apostrophe before the mailbox, does not show it either', async () => {
    assert.equal(await note(`${'x'.repeat(300)}'${ADDRESS}`), `${'x'.repeat(300)}'${H}`);
    assert.equal(await note(`${"ab'".repeat(200)}${ADDRESS}`), `${"ab'".repeat(200)}${H}`);
    assert.equal(await note(`${'x'.repeat(300)}’${ADDRESS}`), `${'x'.repeat(300)}’${H}`);
  });

  test('another mailbox is still another mailbox: a longer local part, another domain, another tag position', async () => {
    const same = async (text) => assert.equal(await note(text), text, text);
    await same('write to malice.levi+x@lab-example.org now');
    await same('write to alice.levison+x@lab-example.org now');
    await same('write to alice.levi+x@other-example.org now');
    await same('write to foo.alice.levi+x@lab-example.org now');
    await same(`${'x'.repeat(300)}${ADDRESS}`);                          // one mailbox of 300 characters and more: not Alice's
    await same(`${'x'.repeat(40)}.${ADDRESS}`);
    await same(`${"'".repeat(300)}x${ADDRESS}`);                          // the character in front of the mailbox is a letter: part of its name
    assert.equal(await note('write to alice.levi+x@lab-example.org now'), `write to ${H} now`);
  });

  test('the tag may hold plus signs, and several addresses in one text are each found', async () => {
    assert.equal(await note('a alice.levi+x+y@lab-example.org b alice.levi+@lab-example.org c ' + ADDRESS), `a ${H} b ${H} c ${H}`);
  });

  test('time: 100,000 letters, 100,000 apostrophes, and 20,000 characters of "a+b@c.d" shapes are each scrubbed in a time proportional to their length', async () => {
    // (before: "a" x 100,000 + "'+x@lab-example.org" took about five seconds)
    const BOUND = 2500;
    const shapes = {
      letters: 'a'.repeat(100000) + "'+x@lab-example.org",
      apostrophes: "'".repeat(100000) + '+x@lab-example.org',
      pluses: 'a+b@c.d'.repeat(2858),
      plusRuns: 'a+'.repeat(10000) + '@lab-example.org',
      atRuns: 'x@'.repeat(10000),
      mixed: ("'a+".repeat(50) + '@x.org ').repeat(100)
    };
    for (const [name, text] of Object.entries(shapes)) {
      const { ms } = await timed(text);
      assert.ok(ms < BOUND, `${name}: ${ms} ms`);
    }
  });
});

describe('B3: an id filter that names a record that is not there is refused, in every lookup', () => {
  // [lookup, the other fields it needs, the filter]
  const FILTERS = [
    ['bookings.list', { from: '2026-01-01', to: '2026-12-31' }, 'projectId', 'Project'],
    ['bookings.list', { from: '2026-01-01', to: '2026-12-31' }, 'instrumentId', 'Instrument'],
    ['bookings.list', { from: '2026-01-01', to: '2026-12-31' }, 'personId', 'Person'],
    ['serviceEntries.list', {}, 'projectId', 'Project'],
    // a quote refuses a project or a grant that is not there too (the same check the booking's own save makes)
    ['bookings.price', { title: 't', date: '2027-03-01' }, 'projectId', 'Project'],
    ['bookings.price', { title: 't', date: '2027-03-01' }, 'grantId', 'Grant'],
    // a service entry's quote refuses an entry or a staff member that is not there, as its save does (issue #72)
    ['serviceEntries.price', { qty: 1 }, 'id', 'Service entry'],
    ['serviceEntries.price', { qty: 1 }, 'staffId', 'Staff member'],
    ['instruments.schedule', { from: '2026-01-01', to: '2026-01-31' }, 'instrumentId', 'Instrument'],
    ['bookings.get', {}, 'id', 'Booking'],
    ['people.get', {}, 'id', 'Person'],
    ['instruments.get', {}, 'id', 'Instrument'],
    ['projects.get', {}, 'id', 'Project']
  ];

  test('every id filter of every lookup: not-found, the field named, nothing else said', async () => {
    for (const [name, rest, field] of FILTERS) {
      const input = Object.assign({}, rest, { [field]: 99999 });
      const person = Commands.run(name, input, { actor: 'ui' });
      assert.equal(person.ok, false, `${name} ${field}`);
      assert.equal(person.errors[0].code, 'not-found', `${name} ${field}`);
      assert.equal(person.errors[0].field, field, `${name} ${field}`);
      const shown = await ext(name, input, SHOW);
      assert.deepEqual([shown.ok, shown.errors[0].code, shown.errors[0].field], [false, 'not-found', field], name);
      const hidden = await ext(name, input);
      assert.deepEqual(hidden.errors, [{ code: 'not-found', message: 'That record was not found.', field }], `${name} ${field}`);
    }
  });

  test('no id filter is left that is not tested: every id-shaped field of every lookup is in the table or on the list of what is not a record', async () => {
    const tested = new Set(FILTERS.map(([n, , f]) => `${n}.${f}`));
    // `changes.list` entityId names a record that may be gone for good (its history is what is asked for), and entity says which table
    const NOT_RECORDS = new Set(['changes.list.entityId', 'bookings.conflicts.excludeId', 'bookings.price.id']);
    const missing = [];
    for (const def of Commands.list({ assistant: true }).filter((d) => d.readOnly)) {
      Object.keys(def.inputSchema.properties || {}).filter((k) => /(^id$|Id$)/.test(k)).forEach((k) => {
        const key = `${def.name}.${k}`;
        if (!tested.has(key) && !NOT_RECORDS.has(key)) missing.push(key);
      });
    }
    assert.deepEqual(missing, [], 'a lookup with an id filter that is not tested here');
  });

  test('the refusal says nothing about contact values: a Work ID equal to the missing id changes nothing', async () => {
    DB.run("UPDATE people SET work_id='99999' WHERE id=4");
    for (const [name, rest, field] of FILTERS) {
      const input = Object.assign({}, rest, { [field]: 99999 });
      const a = JSON.stringify(await ext(name, input));
      DB.run("UPDATE people SET work_id='51423' WHERE id=4");
      assert.equal(JSON.stringify(await ext(name, input)), a, name);
      DB.run("UPDATE people SET work_id='99999' WHERE id=4");
    }
  });

  test('an id that is there still filters, a retired person too, and the answer is what it was', async () => {
    const ask = (extra) => ext('bookings.list', Object.assign({ from: '2026-06-01', to: '2026-06-30' }, extra));
    assert.equal((await ask({ projectId: 1 })).data.total, 1);
    assert.equal((await ask({ instrumentId: 1 })).data.total, 1);
    assert.equal((await ask({ personId: 1 })).data.total, 1);
    assert.equal((await ask({ personId: 3 })).data.total, 0, 'Rina is retired and has no booking: an empty list, not an error');
    assert.equal((await ext('serviceEntries.list', { projectId: 1 })).data.total, 1);
    assert.equal((await ask({ projectId: 1, instrumentId: 1, personId: 1 })).data.total, 1);
    // the order of refusals: a range that is not in order is refused before an id is looked up
    assert.equal((await ext('bookings.list', { from: '2026-07-01', to: '2026-06-01', projectId: 99999 })).errors[0].code, 'invalid-range');
  });

  test('the app\'s own screens never send such a filter: no screen, report or export asks a lookup with an id filter', () => {
    const dir = path.join(__dirname, '..', '..', 'js');
    const offenders = [];
    fs.readdirSync(dir).filter((f) => /\.js$/.test(f) && !/^commands/.test(f)).forEach((f) => {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      // the lookups that take an id filter, called by name
      if (/['"`](bookings\.list|serviceEntries\.list)['"`]/.test(text)) offenders.push(f);
    });
    assert.deepEqual(offenders, [], 'a file outside the command layer calls bookings.list or serviceEntries.list: check that it never sends an id that may not exist');
  });
});

describe('B4: a list sorted by a name or a code is sorted by what the assistant is shown', () => {
  const A = 'EMP-88456'; const B = 'EMP-00042';          // Ben's and Rina's Work IDs: both read "[hidden]"; stored, B ranks before A

  // The same data twice, the two hidden values swapped between two records: if the order depended on the stored text the answers would differ.
  const clean = () => {
    ['project_people WHERE person_id>=10', 'meeting_people WHERE person_id>=10', 'meeting_staff WHERE person_id>=10', 'meeting_instruments WHERE instrument_id>=10',
      'project_instruments WHERE instrument_id>=10', 'instrument_staff WHERE person_id>=10', 'instrument_tier_rates WHERE tier_id>=10', 'milestone_owners WHERE milestone_id>=10',
      'milestone_instruments WHERE milestone_id>=10', 'milestones WHERE id>=10', 'people WHERE id>=10', 'instruments WHERE id>=10', 'grants WHERE id>=10',
      'projects WHERE id>=10', 'pricing_tiers WHERE id>=10'].forEach((t) => DB.run(`DELETE FROM ${t}`));
  };
  const build = (first, second) => {
    clean();
    DB.run("INSERT INTO people (id,name,type,organization,is_staff) VALUES (10,?,'PhD','Levi Lab',1),(11,?,'PhD','Levi Lab',1)", [`Pat ${first}`, `Pat ${second}`]);
    DB.run("INSERT INTO instruments (id,name,kind,status,cost,cost_unit) VALUES (10,?,'Confocal','Available',1,'time'),(11,?,'Confocal','Available',1,'time')", [`Scan ${first}`, `Scan ${second}`]);
    DB.run("INSERT INTO grants (id,name,number) VALUES (10,?,'g1'),(11,?,'g2')", [`Grant ${first}`, `Grant ${second}`]);
    DB.run("INSERT INTO projects (id,title,code,status,priority,pi_id) VALUES (10,'Ten',?,'Active','High',10),(11,'Eleven',?,'Active','High',11)", [`Code ${first}`, `Code ${second}`]);
    DB.run('INSERT INTO pricing_tiers (id,name,overhead_pct) VALUES (10,?,5),(11,?,6)', [`Tier ${first}`, `Tier ${second}`]);
    DB.run("INSERT INTO milestones (id,project_id,name,due_date,status) VALUES (10,1,'Due','2026-06-01','pending')");
    DB.run('INSERT INTO milestone_owners (milestone_id,person_id) VALUES (10,10),(10,11)');
    DB.run('INSERT INTO milestone_instruments (milestone_id,instrument_id) VALUES (10,10),(10,11)');
    DB.run("INSERT INTO project_people (project_id,person_id,role) VALUES (1,10,'PhD'),(1,11,'PhD')");
    DB.run('INSERT INTO project_instruments (project_id,instrument_id) VALUES (1,10),(1,11)');
    DB.run('INSERT INTO meeting_people (meeting_id,person_id) VALUES (1,10),(1,11)');
    DB.run("INSERT INTO meeting_staff (meeting_id,person_id,start_time,end_time,line_cost) VALUES (1,10,'','',0),(1,11,'','',0)");
    DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (1,10,0,0),(1,11,0,0)');
    DB.run('INSERT INTO instrument_staff (instrument_id,person_id) VALUES (1,10),(1,11)');
    DB.run('INSERT INTO instrument_tier_rates (instrument_id,tier_id,cost) VALUES (1,10,5),(1,11,6)');
  };
  const LOOKUPS = [
    ['people.find', { query: 'Pat' }],
    ['instruments.find', { query: 'Scan' }],
    ['projects.find', { query: 'Code' }],
    ['grants.find', { query: 'Grant' }],
    ['projects.get', { id: 1 }],
    ['instruments.get', { id: 1 }],
    ['bookings.get', { id: 1 }],
    ['bookings.list', { from: '2026-06-01', to: '2026-06-30' }],
    ['lists.get', { name: 'pricing-tiers' }]
  ];
  const ids = (res) => {
    const out = [];
    const walk = (v) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { if (typeof v.id === 'number') out.push(v.id); Object.keys(v).forEach((k) => walk(v[k])); } };
    walk(res.data);
    return out.filter((n, i) => n >= 10 && out.indexOf(n) === i);
  };

  test('two records whose names differ only inside a hidden contact value come back in id order, and the answer is the same whichever holds which', async () => {
    for (const [name, input] of LOOKUPS) {
      build(A, B);
      const one = await ext(name, input);
      assert.equal(one.ok, true, name);
      build(B, A);
      const two = await ext(name, input);
      assert.equal(JSON.stringify(two), JSON.stringify(one), `${name}: the order depends on the hidden text`);
      assert.ok(JSON.stringify(one).includes(H), `${name}: the names read ${H}`);
      assert.ok(!JSON.stringify(one).includes(A) && !JSON.stringify(one).includes(B), name);
    }
  });

  test('the first of two such records in the answer is the one with the smaller id, in every list', async () => {
    build(A, B);                                    // id 10 holds A, which ranks AFTER B, so the database puts id 11 first
    for (const [name, input] of LOOKUPS) {
      const hidden = ids(await ext(name, input));
      const shown = ids(await ext(name, input, SHOW));
      if (!hidden.length) continue;
      const firstTwo = (list) => list.filter((n) => n === 10 || n === 11).slice(0, 2);
      assert.deepEqual(firstTwo(hidden), [10, 11], `${name} hidden`);
      assert.ok(shown.includes(10) && shown.includes(11), `${name} shown`);
    }
    // with contacts shown (and for a person at the app) the order is the database's, as before: id 11 holds the text that ranks first
    assert.deepEqual((await ext('people.find', { query: 'Pat' }, SHOW)).data.items.map((p) => p.id), [11, 10]);
    assert.deepEqual(Commands.run('people.find', { query: 'Pat' }, { actor: 'ui' }).data.items.map((p) => p.id), [11, 10]);
    assert.deepEqual((await ext('people.find', { query: 'Pat' })).data.items.map((p) => p.id), [10, 11]);
    assert.deepEqual((await ext('projects.find', { query: 'Code' }, SHOW)).data.items.map((p) => p.id), [11, 10]);
    assert.deepEqual((await ext('projects.find', { query: 'Code' })).data.items.map((p) => p.id), [10, 11]);
  });

  test('names that differ outside a hidden value keep their order: the sort is by what is shown, not by id alone', async () => {
    DB.run("INSERT INTO people (id,name,type) VALUES (20,'Zed Zeta','PhD'),(21,'Ann Alpha','PhD'),(22,'Mid EMP-88456 Beta','PhD'),(23,'Mid EMP-00042 Alpha','PhD')");
    const names = (await ext('people.find', { limit: 200 })).data.items.map((p) => p.name);
    const plain = names.filter((n) => !/Mid/.test(n));
    assert.deepEqual(plain, [...plain].sort((x, y) => (x.toLowerCase() < y.toLowerCase() ? -1 : 1)));
    // "Mid [hidden] Beta" (22) comes after "Mid [hidden] Alpha" (23): by the shown text, not by id
    assert.ok(names.indexOf('Mid [hidden] Alpha') !== -1 && names.indexOf('Mid [hidden] Alpha') < names.indexOf('Mid [hidden] Beta'), JSON.stringify(names));
  });

  test('a section of a project that holds more than 100 entries keeps the ones that rank first by what is shown, not by the hidden text', async () => {
    // 60 members whose names hold Rina's Work ID and 60 whose names hold Ben's: stored, every EMP-00042 name ranks before every EMP-88456 name, so
    // the cap of 100 would drop twenty EMP-88456 members; by what is shown they are all "Mem [hidden] <n>" and the order is by the number.
    const pad = (n) => String(n).padStart(3, '0');
    for (let i = 0; i < 120; i++) {
      const id = 100 + i;
      DB.run("INSERT INTO people (id,name,type) VALUES (?,?,'PhD')", [id, `Mem ${i % 2 ? A : B} ${pad(i)}`]);
      DB.run("INSERT INTO project_people (project_id,person_id,role) VALUES (1,?,'PhD')", [id]);
    }
    const team = (await ext('projects.get', { id: 1 })).data.team;
    assert.equal(team.total, 122);                                     // the seed's two (Alice is the PI, Ben a member) and these
    const mine = team.items.filter((t) => t.id >= 100).map((t) => t.id);
    assert.equal(team.items.length, 100);
    assert.deepEqual(mine, [...mine].sort((x, y) => x - y), 'by the shown text "Mem [hidden] 000, 001, ...", which is by the number, which is by id');
    // shown: the database's order and cut, as before
    const shownTeam = (await ext('projects.get', { id: 1 }, SHOW)).data.team.items.filter((t) => t.id >= 100).map((t) => t.id);
    assert.ok(shownTeam.length === 98 || shownTeam.length === 100, `${shownTeam.length}`);
    assert.ok(shownTeam.slice(0, 5).every((n) => (n - 100) % 2 === 0), 'stored order: the EMP-00042 names first');
  });
});

describe('B1 (wording): a refusal that lists the facility\'s own terms hides each term alone, never the sentence as a whole', () => {
  test('"Choose one of: ..." joins the code\'s words to stored terms, and neither a word nor a neighbouring term can be joined to one', async () => {
    DB.addVocab('STATUS', 'Ping Pong');
    DB.run("UPDATE people SET other_id='QX-5528-S' WHERE id=4");
    const ask = async () => ext('projects.setStatus', { id: 1, status: 'bogus' });
    const none = await ask();
    assert.equal(none.errors[0].code, 'invalid-value');
    assert.ok(none.errors[0].message.endsWith('Ping Pong.'), none.errors[0].message);
    for (const guess of ['ofPing', 'oneofPing', 'ActiveOn-hold', 'PaidArchivedPing', 'ArchivedPing', 'Archived Ping Pong'.replace(/ /g, ''), 'listOneof', 'PongOnly']) {
      DB.run('UPDATE people SET other_id=? WHERE id=4', [guess]);
      const got = await ask();
      // (a join that lies wholly inside one term, such as "PingPong", hides that term: the cost of hiding by value, N1; none of these does)
      assert.equal(JSON.stringify(got), JSON.stringify(none), guess);
    }
    // a term that holds a contact value is hidden on its own, and the rest of the sentence reads as before
    DB.addVocab('STATUS', 'Zeta EMP-88456');
    const hidden = (await ask()).errors[0].message;
    assert.ok(hidden.endsWith(`Ping Pong, Zeta ${H}.`), hidden);
    // a person at the app reads the sentence as it always was, with the whole list
    const person = Commands.run('projects.setStatus', { id: 1, status: 'bogus' }, { actor: 'ui' });
    assert.ok(person.errors[0].message.includes('EMP-88456') && person.errors[0].message.startsWith('"bogus" is not on the'), person.errors[0].message);
  });
});
