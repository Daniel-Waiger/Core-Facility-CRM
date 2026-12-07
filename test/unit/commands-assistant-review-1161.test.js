/* commands-assistant-review-1161.test.js — the assistant-side findings of the review of release 1.16.1.
 *
 *   1  every list of stored texts the assistant reads is in the order of what it is SHOWN, never of the stored text (a contact value inside a lab
 *      or list-term name must not rank against visible names): the lab refusal, the allowed-values refusal, every list of lists.get, the tags.
 *   2  bookings.conflicts skips the advance-notice rule exactly when bookings.update does (a stored "9:00" is the same start as a sent "09:00").
 *   3  the places the code marks as its own words (`assistantFixed`) accept only the words on their list; any other text there is stored text.
 *   4  a stored mailbox of any length is found in its tagged form ("name+tag@domain") as well as its plain form.
 *   8  the role list of projects.addMember does not offer "Principal Investigator", which the command refuses.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands, withAdmin } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { seedContacts, ALICE } = require('./helpers/contact-data');

let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });

const HIDE = { admin: false };
const SHOW = { admin: false, contacts: true };
const ext = (name, input, trusted, ctx) => Commands.runExternal(name, input, ctx || {}, trusted || HIDE);
const J = (x) => JSON.stringify(x);

/* ------------------------------------------------------------------ 1 */
describe('finding 1: lists the assistant reads are ordered by what it is shown', () => {
  beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); });

  // "Lab EMP-77123" holds Alice's Work ID (shown "Lab [hidden]"); "Lab EMP-5" does not. Stored order: EMP-5 first; shown order: [hidden] first.
  const plantLabs = (first) => {
    DB.run('UPDATE people SET organization=? WHERE id=2', ['Lab ' + first]);
    DB.run("UPDATE people SET organization='Lab EMP-5' WHERE id=3");
  };

  test('the repro: the lab refusal and lists.get labs give the same order, and it is the shown one', async () => {
    plantLabs(ALICE.workId);
    const refusal = (await ext('bookings.create', { title: 'x', date: '2027-03-05', groupOrg: 'Nope Lab' }, HIDE, { dryRun: true })).errors[0].message;
    const labs = (await ext('lists.get', { name: 'labs' })).data.values;
    assert.ok(labs.indexOf('Lab [hidden]') >= 0 && labs.indexOf('Lab [hidden]') < labs.indexOf('Lab EMP-5'), J(labs));
    assert.equal(refusal, `That lab does not match exactly one lab on the list. Send the exact name of one of: ${labs.join(', ')}.`);
  });

  test('the lab refusal, for a right value and for the literal marker, is the same text', async () => {
    const ask = () => ext('bookings.create', { title: 'x', date: '2027-03-05', groupOrg: 'Nope Lab' }, HIDE, { dryRun: true });
    plantLabs(ALICE.workId); const a = J(await ask());
    plantLabs('[hidden]'); const b = J(await ask());
    assert.equal(a, b);
  });

  test('the lab refusal for a person at the app or with contacts shown keeps its order (the stored one)', async () => {
    plantLabs(ALICE.workId);
    const person = Commands.run('bookings.create', { title: 'x', date: '2027-03-05', groupOrg: 'Nope Lab' }, { actor: 'ui', dryRun: true }).errors[0].message;
    assert.ok(person.indexOf('Lab EMP-5') < person.indexOf('Lab EMP-77123'), person);
    const shownToAssistant = (await ext('lists.get', { name: 'labs' }, SHOW)).data.values;
    assert.ok(shownToAssistant.indexOf('Lab EMP-5') < shownToAssistant.indexOf('Lab EMP-77123'), J(shownToAssistant));
  });

  // Each managed list, with the vocabulary behind it. Two facility terms: one holds a contact value, one does not.
  const MANAGED = {
    'project-status': 'STATUS', 'funding': 'FUNDING', 'project-role': 'ROLE', 'modality': 'MODALITY', 'sample-type': 'SAMPLE',
    'person-position': 'PERSON_TYPES', 'cost-unit': 'UNIT', 'booking-category': 'BOOKING_CATEGORY', 'service-unit': 'SERVICE_UNIT', 'output-type': 'OUTPUT_TYPE'
  };
  const plantTerms = (category, first) => {
    DB.run('DELETE FROM vocab WHERE category=?', [category]);
    DB.addVocab(category, 'Zeta ' + first);
    DB.addVocab(category, 'Zeta EMP-5');
  };

  for (const [list, category] of Object.entries(MANAGED)) {
    test(`lists.get ${list}: built-in terms first, as written; the facility's terms by what is shown; same answer for a right value and the marker`, async () => {
      plantTerms(category, ALICE.workId);
      const a = await ext('lists.get', { name: list });
      const values = a.data.values;
      const i = values.indexOf('Zeta [hidden]'); const k = values.indexOf('Zeta EMP-5');
      assert.ok(i >= 0 && k >= 0 && i < k, J(values));
      const builtIn = (global.CONST[category] || []).filter((t) => t !== 'Other' && !(list === 'project-role' && t === 'Principal Investigator'));
      assert.deepEqual(values.slice(0, builtIn.length), builtIn, 'the built-in terms keep the order the code wrote');
      plantTerms(category, '[hidden]');
      assert.equal(J(await ext('lists.get', { name: list })), J(a));
      // and for everyone else the facility's terms stay in the database's own order (EMP-5 before EMP-77123)
      plantTerms(category, ALICE.workId);
      const shownAll = (await ext('lists.get', { name: list }, SHOW)).data.values;
      assert.ok(shownAll.indexOf('Zeta EMP-5') < shownAll.indexOf('Zeta EMP-77123'), J(shownAll));
    });
  }

  test('the allowed-values refusal of a managed list (h.vocab) is in the same order as lists.get, and the same for a right value and the marker', async () => {
    const ask = () => ext('projects.update', { id: 1, modality: 'Nope' }, HIDE, { dryRun: true });
    plantTerms('MODALITY', ALICE.workId);
    const a = await ask();
    const msg = a.errors.map((e) => e.message).find((m) => /Choose one of/.test(m));
    assert.ok(msg, J(a));
    const values = (await ext('lists.get', { name: 'modality' })).data.values;
    assert.equal(msg, `That value is not on the list for this field. Choose one of: ${values.join(', ')}.`);
    plantTerms('MODALITY', '[hidden]');
    assert.equal(J(await ask()), J(a));
  });

  test('lists.get departments and booking-tags: shown order, tags by use first; same answer for a right value and the marker', async () => {
    const plant = (v) => {
      DB.run("UPDATE people SET department=? WHERE id=2", ['Dept ' + v]); DB.run("UPDATE people SET department='Dept EMP-5' WHERE id=3");
      DB.run("DELETE FROM vocab WHERE category='BOOKING_TAG'");
      DB.addVocab('BOOKING_TAG', 'Tag ' + v); DB.addVocab('BOOKING_TAG', 'Tag EMP-5');
    };
    plant(ALICE.workId);
    const d = (await ext('lists.get', { name: 'departments' })).data.values; const t = (await ext('lists.get', { name: 'booking-tags' })).data.values;
    assert.ok(d.indexOf('Dept [hidden]') < d.indexOf('Dept EMP-5'), J(d));
    assert.ok(t.indexOf('Tag [hidden]') >= 0 && t.indexOf('Tag [hidden]') < t.indexOf('Tag EMP-5'), J(t));
    const a = J([await ext('lists.get', { name: 'departments' }), await ext('lists.get', { name: 'booking-tags' })]);
    plant('[hidden]');
    assert.equal(J([await ext('lists.get', { name: 'departments' }), await ext('lists.get', { name: 'booking-tags' })]), a);
    plant(ALICE.workId);
    const tShown = (await ext('lists.get', { name: 'booking-tags' }, SHOW)).data.values;
    assert.ok(tShown.indexOf('Tag EMP-5') < tShown.indexOf('Tag EMP-77123'), J(tShown));
  });

  test('the tags\' tie-break still puts the most used first, and DB.bookingTagCounts() with no argument is unchanged', async () => {
    DB.run("INSERT INTO meetings (title, date, tags) VALUES ('a','2027-01-01','Zed'), ('b','2027-01-02','Zed'), ('c','2027-01-03','Amy EMP-77123')");
    DB.addVocab('BOOKING_TAG', 'Bob');
    assert.deepEqual(DB.bookingTagCounts().map((x) => x.tag), ['Zed', 'Amy EMP-77123', 'Bob']);
    assert.deepEqual((await ext('lists.get', { name: 'booking-tags' })).data.values, ['Zed', 'Amy [hidden]', 'Bob']);
  });

  test('pricing tiers: shown order (as before)', async () => {
    DB.run("INSERT INTO pricing_tiers (name, overhead_pct) VALUES ('Tier EMP-77123', 10), ('Tier EMP-5', 20)");
    const r = await ext('lists.get', { name: 'pricing-tiers' });
    assert.ok(r.data.values.indexOf('Tier [hidden]') < r.data.values.indexOf('Tier EMP-5'), J(r.data.values));
  });
});

/* ------------------------------------------------------------------ 2 */
describe('finding 2: bookings.conflicts and bookings.update skip the advance-notice rule by the same comparison', () => {
  const NOW = new Date(2026, 5, 15, 10, 0, 0);
  let ids;
  const run = (name, input, ctx) => Commands.run(name, input, Object.assign({ now: NOW, actor: 'ui', admin: false }, withAdmin(name, ctx)));
  beforeEach(() => {
    const app = shared.reset(); Commands = app.Commands; DB = app.DB;
    ids = seedFixture(DB);
    DB.run('UPDATE instruments SET min_notice_hours=48 WHERE id IN (1,2)');
  });
  // An old booking (stored by an older version) that holds Scope A, with the times as the table says.
  const plant = (cols) => {
    const c = Object.assign({ date: '2026-06-16', start_time: '9:00', end_time: '10:00', title: 'Old' }, cols);
    DB.run('INSERT INTO meetings (title, date, start_time, end_time, project_id, category) VALUES (?,?,?,?,1,?)', [c.title, c.date, c.start_time, c.end_time, c.category || '']);
    const id = DB.row('SELECT last_insert_rowid() AS id').id;
    DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id, amount, line_cost) VALUES (?,1,0,0)', [id]);
    return id;
  };
  const conflictsOf = (id, edit) => run('bookings.conflicts', { date: edit.date, start: edit.start, end: edit.end, instrumentIds: edit.instruments.map((i) => i.id), excludeId: id }).data.conflicts;
  const updateRefusal = (id, edit) => { const r = run('bookings.update', Object.assign({ id }, edit), { dryRun: true }); return r.ok ? '' : (r.errors || []).map((e) => e.message).join('; '); };

  test('the repro: stored "9:00", instruments changed, start sent as "09:00": no notice rule on either side', async () => {
    const id = plant();
    const edit = { date: '2026-06-16', start: '09:00', end: '10:00', instruments: [{ id: 1 }, { id: 2, amount: 1 }] };
    assert.deepEqual(conflictsOf(id, edit), []);
    assert.equal(updateRefusal(id, edit), '');
  });

  // A table of old shapes and edits: the preview reports a clash exactly when the save refuses for one.
  const SHAPES = [
    { name: 'padded stored start', cols: { start_time: '9:00' } },
    { name: 'padded stored start and end', cols: { start_time: '9:00', end_time: '9:30' } },
    { name: 'padded stored, wide window', cols: { start_time: '8:00', end_time: '17:00' } },
    { name: 'zero-padded stored', cols: {} , zero: true },
    { name: 'stored without a start', cols: { start_time: '', end_time: '' } },
    { name: 'stored date far away', cols: { date: '2026-09-01' } }
  ];
  const EDITS = [
    { name: 'same start, instruments added', e: { date: '2026-06-16', start: '09:00', end: '10:00', instruments: [{ id: 1 }, { id: 2, amount: 1 }] } },
    { name: 'same slot, nothing else', e: { date: '2026-06-16', start: '09:00', end: '10:00', instruments: [{ id: 1 }] } },
    { name: 'start moved', e: { date: '2026-06-16', start: '09:30', end: '10:00', instruments: [{ id: 1 }] } },
    { name: 'end moved only', e: { date: '2026-06-16', start: '09:00', end: '11:00', instruments: [{ id: 1 }] } },
    { name: 'date moved', e: { date: '2026-06-17', start: '09:00', end: '10:00', instruments: [{ id: 1 }] } },
    { name: 'moved far', e: { date: '2026-09-02', start: '09:00', end: '10:00', instruments: [{ id: 1 }] } },
    { name: 'start 08:00, instruments changed', e: { date: '2026-06-16', start: '08:00', end: '10:00', instruments: [{ id: 2, amount: 1 }] } }
  ];
  for (const shape of SHAPES) {
    for (const edit of EDITS) {
      test(`${shape.name} / ${edit.name}: a notice clash is reported exactly when the save refuses for one`, async () => {
        const id = plant(shape.zero ? { start_time: '09:00' } : shape.cols);
        const said = conflictsOf(id, edit.e).filter((c) => /advance notice/.test(c)).length > 0;
        const refused = /advance notice/.test(updateRefusal(id, edit.e));
        assert.equal(said, refused, `${shape.name} / ${edit.name}: preview ${said}, save ${refused}`);
      });
    }
  }
});

/* ------------------------------------------------------------------ 8 */
describe('finding 8: the role list of projects.addMember', () => {
  beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedFixture(DB); });
  test('the refusal for an unknown role does not offer "Principal Investigator", which the command refuses', async () => {
    const r = Commands.run('projects.addMember', { projectId: 1, personId: 2, role: 'Nope' }, { actor: 'ui' });
    assert.equal(r.ok, false);
    const msg = r.errors[0].message;
    assert.ok(!/Principal Investigator/.test(msg), msg);
    assert.equal(Commands.run('projects.addMember', { projectId: 1, personId: 2, role: 'Principal Investigator' }, { actor: 'ui' }).errors[0].code, 'pi-role');
    const a = await ext('projects.addMember', { projectId: 1, personId: 2, role: 'Nope' }, HIDE, { dryRun: true });
    assert.ok(!/Principal Investigator/.test(J(a)), J(a));
    assert.match(a.errors[0].message, /Choose one of/);
  });
});

/* ------------------------------------------------------------------ 3 */
describe('finding 3: a place the code marks as its own words passes only those words', () => {
  beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); });

  test('a change_log row whose actor, command and entity hold contact values reads [hidden]; the real words pass', async () => {
    DB.run("INSERT INTO change_log (at, actor, command, entity, entity_id, summary, input) VALUES ('2026-06-01T08:00:00.000Z', ?, ?, ?, 1, 'crafted', '')", [ALICE.email, ALICE.workId, ALICE.otherId]);
    DB.run("INSERT INTO change_log (at, actor, command, entity, entity_id, summary, input) VALUES ('2026-06-01T09:00:00.000Z', 'ui', 'people.create', 'people', 2, 'real', '')");
    const r = await ext('changes.list', { limit: 10 });
    const crafted = r.data.items.find((c) => c.summary === 'crafted'); const real = r.data.items.find((c) => c.summary === 'real');
    assert.deepEqual([crafted.actor, crafted.command, crafted.entity], ['[hidden]', '[hidden]', '[hidden]'], J(crafted));
    assert.deepEqual([real.actor, real.command, real.entity], ['ui', 'people.create', 'people'], J(real));
    // contacts shown: nothing is hidden for the person who allowed it
    const shown = (await ext('changes.list', { limit: 10 }, SHOW)).data.items.find((c) => c.summary === 'crafted');
    assert.equal(shown.actor, ALICE.email);
  });

  test('an internal command (security.flags) is still a word on the list', async () => {
    DB.run("INSERT INTO change_log (at, actor, command, entity, entity_id, summary, input) VALUES ('2026-06-01T09:00:00.000Z', 'ui', 'security.flags', '', NULL, 'internal', '')");
    const row = (await ext('changes.list', { limit: 10 })).data.items.find((c) => c.summary === 'internal');
    assert.equal(row.command, 'security.flags');
  });

  test('facility.now, lists.get and people.get still give their own words as they are', async () => {
    const now = (await ext('facility.now', {})).data;
    assert.match(now.weekday, /^(Sun|Mon|Tues|Wednes|Thurs|Fri|Satur)day$/);
    now.next7Days.forEach((d) => assert.match(d.weekday, /^(Sun|Mon|Tues|Wednes|Thurs|Fri|Satur)day$/));
    const names = (await ext('lists.get', {})).data.lists;
    assert.ok(names.length > 10 && names.every((l) => /^[a-z-]+$/.test(l.name) && l.about.length > 10), J(names.map((l) => l.name)));
    const one = (await ext('lists.get', { name: 'labs' })).data;
    assert.equal(one.name, 'labs');
    assert.match(one.about, /^Labs \/ groups/);
    DB.run("INSERT INTO instruments (id,name,status,cost,cost_unit) VALUES (9,'Trained scope','Available',1,'time')");
    DB.run("INSERT INTO person_instrument_training (person_id, instrument_id, level, trained_on) VALUES (1, 9, 'Independent', '2020-01-01')");
    const training = (await ext('people.get', { id: 1 })).data.training;
    assert.ok(training.length && ['valid', 'pending', 'expired'].includes(training[0].status), J(training));
  });

  test('the word lists are in the definitions: the only `true` left is the runtime\'s time zone', () => {
    const fs = require('node:fs'); const path = require('node:path');
    const src = fs.readFileSync(path.join(__dirname, '../../js/commands-queries.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '../../js/commands-bookings.js'), 'utf8');
    const trues = [...src.matchAll(/assistantFixed:\s*\{([^\n]*)\}/g)].map((m) => m[1]).filter((t) => /:\s*true\b/.test(t));
    assert.equal(trues.length, 1, J(trues));
    assert.match(trues[0], /timeZone: true/);
    assert.ok(!/:\s*true\b/.test(trues[0].replace(/timeZone: true/, '')), trues[0]);
  });
});

/* ------------------------------------------------------------------ 4 */
describe('finding 4: a stored mailbox of any length is found in its tagged form', () => {
  beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); });
  const note = async (text) => { DB.run('UPDATE projects SET notes=? WHERE id=1', [text]); return (await ext('projects.get', { id: 1 })).data.project.notes; };

  for (const len of [100, 255, 256, 257, 300, 1000, 5000]) {
    test(`a ${len}-character local part: the plain form and the tagged form are both hidden`, async () => {
      const local = 'b'.repeat(len);
      DB.run('UPDATE people SET email=? WHERE id=4', [local + '@lab-example.org']);
      assert.ok((await note('x ' + local + '@lab-example.org y')).includes('[hidden]'), 'plain');
      const tagged = await note('x ' + local + '+tag@lab-example.org y');
      assert.ok(tagged.includes('[hidden]') && !tagged.includes('bbbbbbbbbb'), `tagged: ${tagged.slice(0, 80)}`);
    });
  }

  test('a stored mailbox that is long does not make hostile text slow (the walk stays linear)', async () => {
    DB.run('UPDATE people SET email=? WHERE id=4', ['c'.repeat(5000) + '@lab-example.org']);
    for (const t of ['a+'.repeat(50000) + '@lab-example.org', ('x+y@' + 'a.'.repeat(5)).repeat(10000), ("'a+").repeat(33000) + '@lab-example.org', ('d'.repeat(300) + '+').repeat(300) + '@lab-example.org']) {
      const t0 = Date.now(); await note(t);
      assert.ok(Date.now() - t0 < 4000, `${t.length} characters took ${Date.now() - t0} ms`);
    }
  });
});

/* ------------------------------------------------------------------ 5 */
describe('finding 5: the Assistant Connection card is gated in two layers, each guarded on its own', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const app = fs.readFileSync(path.join(__dirname, '../../js/app.js'), 'utf8');
  const adminActs = () => {
    const m = /const ADMIN_ACTS = \{([\s\S]*?)\n  \};/.exec(app);
    assert.ok(m, 'ADMIN_ACTS is an object in app.js');
    return new Set([...m[1].matchAll(/^\s*'([a-z-]+)':/gm)].map((x) => x[1]));
  };
  // The body of `function name(...) {...}` or `async function name(...) {...}`, by brace matching.
  const bodyOf = (name) => {
    const m = new RegExp(`function ${name}\\s*\\(`).exec(app);
    assert.ok(m, `${name} exists in app.js`);
    let i = app.indexOf('{', app.indexOf(')', m.index));
    const start = i; let depth = 0;
    for (; i < app.length; i++) { if (app[i] === '{') depth += 1; else if (app[i] === '}') { depth -= 1; if (!depth) break; } }
    return app.slice(start, i + 1);
  };
  // act -> the handler the dispatcher gives it to, which must itself call the gate before anything is done
  const ACTS = {
    'assistant-on': 'turnOnAssistant',
    'assistant-save': 'saveAssistantSettings',
    'assistant-code-generate': 'generateAssistantCode',
    'assistant-code-copy': 'copyAssistantCode',
    'assistant-contacts-on': 'allowAssistantContacts',
    'assistant-admin-on': 'allowAssistantAdmin'
  };

  test('layer 1: every act that needs Admin Mode is in ADMIN_ACTS, and handleAct consults ADMIN_ACTS before its switch', () => {
    const set = adminActs();
    Object.keys(ACTS).forEach((a) => assert.ok(set.has(a), `${a} is in ADMIN_ACTS`));
    const handle = bodyOf('handleAct');
    const gate = handle.search(/hasOwnProperty\.call\(ADMIN_ACTS, act\) && !requireAdmin\(/);
    assert.ok(gate >= 0 && gate < handle.indexOf('switch (act)'), 'handleAct refuses a gated act before the switch');
    Object.entries(ACTS).forEach(([a, fn]) => assert.ok(new RegExp(`case '${a}': return ${fn}\\(`).test(handle), `${a} is handled by ${fn}`));
  });

  test('layer 2: each handler calls requireAdmin before it stores, saves or runs anything; Show checks Admin Mode (Hide never does)', () => {
    for (const [act, fn] of Object.entries(ACTS)) {
      const body = bodyOf(fn);
      const at = body.search(/requireAdmin\(/);
      assert.ok(at >= 0, `${fn} (${act}) calls requireAdmin`);
      const ahead = body.slice(0, at).replace(/\/\/[^\n]*/g, '');
      assert.ok(!/UI\.storage\.setItem|Bridge\.(?!enabled)|DB\.|runCommand\(|UI\.confirmModal|copyToClipboard|\.value\s*=/.test(ahead), `${fn}: something is done before requireAdmin: ${ahead.slice(0, 200)}`);
    }
    const show = bodyOf('toggleAssistantCodeVisible');
    assert.ok(/show && force !== true && !requireAdmin\(/.test(show), 'Show checks Admin Mode (only when it would show the code)');
  });
});
