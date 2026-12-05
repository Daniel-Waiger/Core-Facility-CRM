/* commands-people.test.js — the People commands (js/commands-people.js).
 *
 * Each test states a rule an outside caller must not be able to get around. The dialogs in app.js
 * call these same commands, so a rule proven here holds for a person clicking Save and for an AI
 * sending JSON alike.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');

let Commands; let DB; let ids;
// People are the facility's side: every command needs Admin Mode (owner's ruling A1), so the wrapper turns it on; a test that checks the refusal passes { admin: false }.
const run = (name, input, ctx) => Commands.run(name, input, Object.assign({ admin: true }, ctx));
const person = (id) => DB.row('SELECT * FROM people WHERE id=?', [id]);
const count = (sql, params) => DB.row(`SELECT COUNT(*) AS c FROM ${sql}`, params || []).c;

let shared;
before(async () => { shared = await sharedCommands(); });
beforeEach(() => {
  const app = shared.reset();
  Commands = app.Commands;
  DB = app.DB;
  ids = seedFixture(DB); // alice (PI on two projects), sam (staff, no history)
});

describe('people.create', () => {
  test('stores every field trimmed and returns the new id', () => {
    const res = run('people.create', {
      name: '  Dana Levi ', type: 'PhD', organization: ' Bio Lab ', department: 'Life Sciences', email: ' dana@example.org ',
      mobile: '050-1234567', campus: 'Main', note: ' STORM ', isStaff: true, rate: 120
    });
    assert.equal(res.ok, true);
    assert.equal(res.message, 'Registered Dana Levi');
    const p = person(res.id);
    assert.deepEqual(
      [p.name, p.type, p.organization, p.department, p.email, p.mobile, p.campus, p.note, p.is_staff, p.rate, p.is_retired],
      ['Dana Levi', 'PhD', 'Bio Lab', 'Life Sciences', 'dana@example.org', '050-1234567', 'Main', 'STORM', 1, 120, 0]
    );
  });

  test('a line break cannot be stored in a field the dialog shows as a single-line box', () => {
    const p = person(run('people.create', { name: 'Dana\nLevi', email: 'd@x\r\n.org', note: 'a\nb' }).id);
    assert.deepEqual([p.name, p.email, p.note], ['DanaLevi', 'd@x.org', 'ab']);
  });

  test('a name and one identifier are enough; everything else defaults to blank, not staff, rate 0', () => {
    const p = person(run('people.create', { name: 'Solo', email: 'solo@x.org' }).id);
    assert.deepEqual([p.type, p.organization, p.email, p.mobile, p.work_id, p.orcid, p.other_id, p.is_staff, p.rate], ['', '', 'solo@x.org', '', '', '', '', 0, 0]);
  });

  test('a blank name is refused with the dialog\'s own wording, and nothing is stored', () => {
    const before = count('people');
    const res = run('people.create', { name: '   ' });
    assert.deepEqual(res.errors, [{ code: 'required', message: 'Name required', field: 'name' }]);
    assert.equal(count('people'), before);
  });

  test('a negative rate is refused', () => {
    const res = run('people.create', { name: 'Dana', rate: -5 });
    assert.deepEqual(res.errors, [{ code: 'negative', message: 'Rate cannot be negative', field: 'rate' }]);
  });

  test('a Position / Role that is not on the list is refused — the form only ever offers the list', () => {
    const res = run('people.create', { name: 'Dana', type: 'Wizard' });
    assert.equal(res.errors[0].code, 'invalid-value');
    assert.equal(res.errors[0].field, 'type');
    assert.match(res.errors[0].message, /PhD/);
  });

  test('"Other" is the form\'s add-a-term button, not a role that can be stored', () => {
    assert.equal(run('people.create', { name: 'Dana', type: 'Other' }).errors[0].code, 'invalid-value');
  });

  test('a role the facility added to its own list is accepted', () => {
    DB.addVocab('PERSON_TYPES', 'Visiting Scientist');
    assert.equal(run('people.create', { name: 'Dana', type: 'Visiting Scientist', email: 'v@x.org' }).ok, true);
  });
  test('a namesake asks first; confirmed, the second person is added', () => {
    const res = run('people.create', { name: ' alice ', email: 'alice.two@x.org' });
    assert.equal(res.confirm.code, 'duplicate-name');
    assert.equal(res.confirm.message, 'There is already a person named "Alice" (Bio Lab). Continue anyway?', 'the existing record is named as stored, with what tells them apart');
    assert.equal(count("people WHERE LOWER(name)='alice'"), 1);
    assert.equal(run('people.create', { name: 'alice', email: 'alice.two@x.org' }, { confirmed: ['duplicate-name'] }).ok, true);
    assert.equal(count("people WHERE LOWER(name)='alice'"), 2);
  });
});

describe('telling people apart: email and mobile identify a person, a name does not', () => {
  let dana;
  beforeEach(() => {
    dana = run('people.create', { name: 'Dana Levi', organization: 'Levi Lab', email: 'Dana.Levi@Example.org', mobile: '050-123 4567' }).id;
  });

  test('a namesake with different details is shown with what tells them apart', () => {
    const res = run('people.create', { name: 'dana levi', email: 'other@example.org' });
    assert.equal(res.confirm.code, 'duplicate-name');
    assert.equal(res.confirm.message, 'There is already a person named "Dana Levi" (Levi Lab, Dana.Levi@Example.org, 050-123 4567). Continue anyway?');
  });

  test('a namesake with the same email is called out as the same person', () => {
    const res = run('people.create', { name: 'Dana Levi', email: ' dana.levi@example.ORG ' });
    assert.equal(res.confirm.message, 'There is already a person named "Dana Levi" (Levi Lab, Dana.Levi@Example.org, 050-123 4567). The email address is the same too, so this looks like the same person. Continue anyway?');
  });

  test('the same mobile under a DIFFERENT name asks too — however the number is punctuated', () => {
    const res = run('people.create', { name: 'D. Cohen-Levi', mobile: '(050) 1234567' });
    assert.deepEqual([res.confirm.code, res.confirm.title], ['duplicate-contact', 'Possible Duplicate']);
    assert.equal(res.confirm.message, '"Dana Levi" (Levi Lab, Dana.Levi@Example.org, 050-123 4567) already has this mobile number. Two records for one person split their history. Continue anyway?');
    assert.equal(count("people WHERE name='D. Cohen-Levi'"), 0);
    assert.equal(run('people.create', { name: 'D. Cohen-Levi', mobile: '(050) 1234567' }, { confirmed: ['duplicate-contact'] }).ok, true);
  });

  test('the same email under a different name asks', () => {
    assert.equal(run('people.create', { name: 'Someone Else', email: 'dana.levi@example.org' }).confirm.code, 'duplicate-contact');
  });

  test('a different name, email and mobile is simply a new person; a short or blank number identifies nobody', () => {
    assert.equal(run('people.create', { name: 'New Person', email: 'new@example.org', mobile: '052-7654321' }).ok, true);
    DB.run("UPDATE people SET mobile='123' WHERE id=?", [dana]);
    assert.equal(run('people.create', { name: 'Short Number', mobile: '123' }).ok, true);
    assert.equal(run('people.create', { name: 'Short Number Two', mobile: '123' }).ok, true, 'two short numbers do not match each other');
  });

  test('a retired namesake is shown as retired', () => {
    DB.setRetired('people', dana, true);
    assert.equal(run('people.create', { name: 'Dana Levi', email: 'return@example.org' }).confirm.message,
      'There is already a person named "Dana Levi" (retired; Levi Lab, Dana.Levi@Example.org, 050-123 4567). If this is the retired person returning, restore them instead of adding a new record. Continue anyway?');
  });

  test('several namesakes are listed', () => {
    run('people.create', { name: 'Dana Levi', organization: 'Other Lab', email: 'dl2@example.org' }, { confirmed: ['duplicate-name'] });
    const msg = run('people.create', { name: 'Dana Levi', email: 'dl3@example.org' }).confirm.message;
    assert.equal(msg, 'There are already 2 people with this name: "Dana Levi" (Levi Lab, Dana.Levi@Example.org, 050-123 4567); "Dana Levi" (Other Lab, dl2@example.org). Continue anyway?');
  });

  test('taking a namesake\'s email or mobile asks; changing them to something nobody shares does not', () => {
    const twin = run('people.create', { name: 'Dana Levi', email: 'second@example.org' }, { confirmed: ['duplicate-name'] }).id;
    const res = run('people.update', { id: twin, email: 'dana.levi@example.org' });
    assert.equal(res.confirm.code, 'duplicate-name');
    assert.match(res.confirm.message, /The email address is the same too, so this looks like the same person/);
    assert.equal(run('people.update', { id: twin, mobile: '0501234567' }).confirm.code, 'duplicate-name');
    assert.equal(run('people.update', { id: twin, email: 'third@example.org' }).ok, true, 'a new email nobody has, with a namesake on record, asks nothing');
    assert.equal(run('people.update', { id: twin, campus: 'North' }).ok, true, 'an unrelated edit still asks nothing');
    // Two records share a name and an email (older data); renaming one away still leaves two records with one email.
    DB.run("UPDATE people SET email='dana.levi@example.org' WHERE id=?", [twin]);
    assert.equal(run('people.update', { id: twin, name: 'D. Levi' }).confirm.code, 'duplicate-contact');
  });

  test('editing someone asks only when the change itself creates the look-alike', () => {
    const other = run('people.create', { name: 'Other Person', email: 'o@example.org' }).id;
    assert.equal(run('people.update', { id: other, note: 'unrelated' }).ok, true);
    assert.equal(run('people.update', { id: other, email: 'dana.levi@example.org' }).confirm.code, 'duplicate-contact', 'taking over another person\'s email');
    assert.equal(run('people.update', { id: other, mobile: '0501234567' }).confirm.code, 'duplicate-contact');
    assert.equal(run('people.update', { id: other, name: 'Dana Levi' }).confirm.code, 'duplicate-name');
    assert.equal(run('people.update', { id: dana, mobile: '050 123 4567' }).ok, true, 'reformatting your own number is not a change of number');
    // Two records that already share an email (older data) can each still be edited.
    DB.run("UPDATE people SET email='dana.levi@example.org' WHERE id=?", [other]);
    assert.equal(run('people.update', { id: other, campus: 'North' }).ok, true);
  });
});

describe('a person needs at least one identifier (ruling P10)', () => {
  const NEEDS = { code: 'identifier-required', message: 'Give at least one of: email, mobile, work ID, ORCID iD or other ID.', field: 'email' };

  test('a name alone is refused, with the owner\'s sentence, and nothing is stored', () => {
    const before = count('people');
    assert.deepEqual(run('people.create', { name: 'Solo' }).errors, [NEEDS]);
    assert.deepEqual(run('people.create', { name: 'Solo', email: '  ', mobile: '', workId: ' ', orcid: '', otherId: '' }).errors, [NEEDS], 'blank is not filled in');
    assert.equal(count('people'), before);
  });

  for (const [field, value, column] of [['email', 'a@x.org', 'email'], ['mobile', '050-1234567', 'mobile'], ['workId', 'E-1042', 'work_id'], ['orcid', '0000-0002-1825-0097', 'orcid'], ['otherId', 'visitor-7', 'other_id']]) {
    test(`any ONE of the five is enough: ${field}`, () => {
      const res = run('people.create', { name: 'Person ' + field, [field]: value });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(person(res.id)[column], value);
    });
  }

  test('all five can be given together, each stored as typed (the ORCID iD with dashes)', () => {
    const p = person(run('people.create', { name: 'Everything', email: 'e@x.org', mobile: '050-1234567', workId: 'W9', orcid: '0000000218250097', otherId: 'O1' }).id);
    assert.deepEqual([p.email, p.mobile, p.work_id, p.orcid, p.other_id], ['e@x.org', '050-1234567', 'W9', '0000-0002-1825-0097', 'O1']);
  });

  test('the identifier is checked after the other refusals of the same save are reported, and before any question', () => {
    assert.equal(run('people.create', { name: ' ' }).errors[0].code, 'required');
    assert.equal(run('people.create', { name: 'Alice' }).errors[0].code, 'identifier-required', 'a namesake is not asked until the person is complete');
  });

  test('an edit that takes away the LAST identifier is refused; one that leaves another is not', () => {
    const only = run('people.create', { name: 'Only Email', email: 'only@x.org' }).id;
    assert.deepEqual(run('people.update', { id: only, email: '' }).errors, [NEEDS]);
    assert.equal(person(only).email, 'only@x.org');
    assert.equal(run('people.update', { id: only, email: '', workId: 'W1' }).ok, true, 'swapping one identifier for another is fine');
    assert.equal(run('people.update', { id: only, workId: '' }).errors[0].code, 'identifier-required');
    const two = run('people.create', { name: 'Two', email: 'two@x.org', orcid: '0000-0002-1825-0097' }).id;
    assert.equal(run('people.update', { id: two, email: '' }).ok, true, 'one is left');
  });

  test('a person saved with none (older data) stays editable in every other field, and can be given one', () => {
    DB.run("INSERT INTO people (name, type) VALUES ('Old Timer', 'PhD')");
    const id = DB.row("SELECT id FROM people WHERE name='Old Timer'").id;
    assert.equal(run('people.update', { id, note: 'edited', campus: 'North' }).ok, true);
    assert.equal(run('people.update', { id, name: 'Old Timer', email: '', note: 'again' }).ok, true, 'sending the blank identifiers back unchanged, as the dialog does');
    assert.equal(run('people.update', { id, otherId: 'badge-1' }).ok, true);
    assert.equal(person(id).other_id, 'badge-1');
  });

  test('projects.create with a brand-new PI inherits the rule, and the PI\'s identifiers are stored', () => {
    const refused = run('projects.create', { title: 'No Identifier', newPi: { firstName: 'Zed', lastName: 'Q' } });
    assert.deepEqual(refused.errors.map((e) => e.code), ['identifier-required']);
    assert.equal(count("projects WHERE title='No Identifier'"), 0);
    const made = run('projects.create', { title: 'With Work ID', newPi: { firstName: 'Zed', lastName: 'Q', workId: 'W-77', orcid: 'https://orcid.org/0000-0002-1825-009x', mobile: '050-7654321', otherId: 'o' } });
    assert.equal(made.ok, true, JSON.stringify(made));
    const p = person(made.data.personId);
    assert.deepEqual([p.work_id, p.orcid, p.mobile, p.other_id, p.email], ['W-77', '0000-0002-1825-009X', '050-7654321', 'o', '']);
  });
});

describe('the ORCID iD (ruling P10)', () => {
  const BAD = { code: 'invalid-orcid', message: 'ORCID iD must be 16 characters: 15 digits and a final digit or X, for example 0000-0002-1825-0097.', field: 'orcid' };
  const stored = (orcid) => { const r = run('people.create', { name: 'Orc ' + orcid.length + Math.random(), orcid }); return r.ok ? person(r.id).orcid : r; };

  test('dashes, no dashes, the https://orcid.org/ address and a lower-case x all come out as 0000-0000-0000-000X', () => {
    assert.equal(stored('0000-0002-1825-0097'), '0000-0002-1825-0097');
    assert.equal(stored('0000000311112222'), '0000-0003-1111-2222');
    assert.equal(stored('https://orcid.org/0000-0004-3333-4444'), '0000-0004-3333-4444');
    assert.equal(stored('http://www.orcid.org/0000000555566667'), '0000-0005-5556-6667');
    assert.equal(stored('  0000-0001-5109-370x '), '0000-0001-5109-370X');
  });

  test('anything else is refused: too short, too long, a letter in the middle, an X that is not last, a dash in the wrong place is just a dash', () => {
    for (const bad of ['0000-0002-1825-009', '0000-0002-1825-00977', '0000-0002-18A5-0097', '0000-0002-1825-X097', 'orcid', 'https://example.org/0000-0002-1825-0097']) {
      assert.deepEqual(run('people.create', { name: 'Bad', orcid: bad, email: 'b@x.org' }).errors, [BAD], bad);
    }
  });

  test('no check digit is verified: a well-formed number with a wrong check digit is accepted', () => {
    assert.equal(stored('0000-0000-0000-0000'), '0000-0000-0000-0000');
  });

  test('on an edit it is checked only when the value CHANGES', () => {
    const id = run('people.create', { name: 'Has Orcid', orcid: '0000-0002-1825-0097' }).id;
    assert.equal(run('people.update', { id, orcid: '0000000218250097', note: 'same number, no dashes' }).ok, true, 'the same number written another way is no change');
    assert.equal(person(id).orcid, '0000-0002-1825-0097');
    assert.deepEqual(run('people.update', { id, orcid: '1234' }).errors, [BAD]);
    DB.run("UPDATE people SET orcid='not-an-orcid' WHERE id=?", [id]);
    assert.equal(run('people.update', { id, orcid: 'not-an-orcid', note: 'edited' }).ok, true, 'an older value in any shape comes back untouched');
    assert.equal(person(id).orcid, 'not-an-orcid');
    assert.deepEqual(run('people.update', { id, orcid: 'something else' }).errors, [BAD]);
  });
});

describe('telling people apart by the new identifiers (ruling P10 extends P9)', () => {
  let dana;
  beforeEach(() => {
    dana = run('people.create', { name: 'Dana Levi', organization: 'Levi Lab', email: 'dana@example.org', workId: 'E-1042', orcid: '0000-0002-1825-0097', otherId: 'Badge-9' }).id;
  });

  test('the same Work ID under a DIFFERENT name asks, naming the record and the identifier; confirmed, it is added', () => {
    const res = run('people.create', { name: 'D. Cohen', workId: ' e-1042 ' });
    assert.deepEqual([res.confirm.code, res.confirm.title], ['duplicate-contact', 'Possible Duplicate']);
    assert.equal(res.confirm.message, '"Dana Levi" (Levi Lab, dana@example.org, work ID E-1042, ORCID iD 0000-0002-1825-0097, other ID Badge-9) already has this work ID. Two records for one person split their history. Continue anyway?');
    assert.equal(run('people.create', { name: 'D. Cohen', workId: 'E-1042' }, { confirmed: ['duplicate-contact'] }).ok, true);
  });

  test('the same ORCID iD asks however it is written, and the same Other ID asks too', () => {
    assert.equal(run('people.create', { name: 'Someone', orcid: 'https://orcid.org/0000000218250097' }).confirm.code, 'duplicate-contact');
    assert.match(run('people.create', { name: 'Someone', orcid: '0000-0002-1825-0097' }).confirm.message, /already has this ORCID iD/);
    assert.match(run('people.create', { name: 'Someone', otherId: 'BADGE-9' }).confirm.message, /already has this other ID/);
  });

  test('several shared identifiers are listed in words', () => {
    const res = run('people.create', { name: 'Someone', email: 'dana@example.org', workId: 'E-1042', orcid: '0000-0002-1825-0097' });
    assert.match(res.confirm.message, /already has this email address, work ID and ORCID iD\./);
  });

  test('a namesake who also shares one of the new identifiers is called out as the same person', () => {
    const res = run('people.create', { name: 'dana levi', workId: 'E-1042' });
    assert.equal(res.confirm.code, 'duplicate-name');
    assert.match(res.confirm.message, /The work ID is the same too, so this looks like the same person\./);
  });

  test('different identifiers are simply a new person', () => {
    assert.equal(run('people.create', { name: 'New', workId: 'E-2000', orcid: '0000-0001-5109-3700', otherId: 'x' }).ok, true);
  });

  test('an edit asks only when the CHANGE creates the look-alike: taking another person\'s Work ID asks, reformatting your own ORCID does not', () => {
    const other = run('people.create', { name: 'Other Person', email: 'o@example.org' }).id;
    assert.equal(run('people.update', { id: other, note: 'unrelated' }).ok, true);
    assert.equal(run('people.update', { id: other, workId: 'E-1042' }).confirm.code, 'duplicate-contact');
    assert.equal(run('people.update', { id: other, orcid: '0000000218250097' }).confirm.code, 'duplicate-contact');
    assert.equal(run('people.update', { id: dana, orcid: 'https://orcid.org/0000-0002-1825-0097' }).ok, true, 'the same ORCID iD written another way is no change');
    // Two records that already share a Work ID (older data) can each still be edited.
    DB.run("UPDATE people SET work_id='E-1042' WHERE id=?", [other]);
    assert.equal(run('people.update', { id: other, campus: 'North' }).ok, true);
  });
});

describe('people.update', () => {
  test('changes only the fields that were sent', () => {
    const before = person(ids.sam);
    const res = run('people.update', { id: ids.sam, email: 'sam@core.example' });
    assert.equal(res.message, 'Person updated');
    const after = person(ids.sam);
    assert.equal(after.email, 'sam@core.example');
    assert.deepEqual(
      [after.name, after.type, after.organization, after.is_staff, after.rate],
      [before.name, before.type, before.organization, before.is_staff, before.rate]
    );
  });

  test('an edit of one field leaves every other stored field exactly as it was', () => {
    const made = run('people.create', {
      name: 'Dana', type: 'PhD', organization: 'Bio Lab', department: 'Life Sciences', email: 'd@x', mobile: '050', campus: 'North', note: 'STORM', isStaff: true, rate: 80
    });
    const before = person(made.id);
    run('people.update', { id: made.id, campus: 'South' });
    const after = person(made.id);
    assert.deepEqual(Object.assign({}, after, { campus: null }), Object.assign({}, before, { campus: null }));
    assert.equal(after.campus, 'South');
  });

  test('a stored role with a trailing space does not block an edit of something else', () => {
    DB.run("UPDATE people SET type='Visiting ' WHERE id=?", [ids.sam]);
    assert.equal(run('people.update', { id: ids.sam, email: 'a@b' }).ok, true);
    assert.equal(person(ids.sam).type, 'Visiting ');
  });

  test('an unknown id is refused', () => {
    assert.equal(run('people.update', { id: 999, email: 'x' }).errors[0].code, 'not-found');
  });

  test('clearing the name is refused', () => {
    assert.equal(run('people.update', { id: ids.sam, name: '' }).errors[0].message, 'Name required');
    assert.equal(person(ids.sam).name, 'Sam');
  });

  test('a role that predates the list survives an edit of another field, but cannot be newly chosen', () => {
    DB.run("UPDATE people SET type='Legacy Role' WHERE id=?", [ids.sam]);
    assert.equal(run('people.update', { id: ids.sam, email: 'a@b' }).ok, true);
    assert.equal(person(ids.sam).type, 'Legacy Role');
    assert.equal(run('people.update', { id: ids.alice, type: 'Legacy Role' }).errors[0].code, 'invalid-value');
  });

  test('renaming someone to a name another person already has asks first; other edits never ask', () => {
    assert.equal(run('people.update', { id: ids.sam, name: 'Alice' }).confirm.code, 'duplicate-name');
    assert.equal(person(ids.sam).name, 'Sam');
    DB.run("INSERT INTO people (name, type) VALUES ('Sam', 'PhD')"); // an existing namesake of Sam
    assert.equal(run('people.update', { id: ids.sam, email: 'sam@core.example' }).ok, true);
    assert.equal(run('people.update', { id: ids.sam, name: ' sam ' }).ok, true, 'a change of case or spacing is not a rename onto someone else');
  });

  test('a rename rewrites the attendee names shown on every booking that person attended', () => {
    DB.run("INSERT INTO meetings (title, date, attendees) VALUES ('Session', '2026-03-05', 'Alice, Sam')");
    DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (1, ?), (1, ?)', [ids.alice, ids.sam]);
    run('people.update', { id: ids.alice, name: 'Alice Cohen' });
    assert.equal(DB.row('SELECT attendees FROM meetings WHERE id=1').attendees, 'Alice Cohen, Sam');
  });

  test('an edit that is not a rename leaves a booking\'s stored attendee text untouched', () => {
    // Deliberately out of step with the join table: only a rename may trigger the rebuild.
    DB.run("INSERT INTO meetings (title, date, attendees) VALUES ('Session', '2026-03-05', 'as typed')");
    DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (1, ?)', [ids.alice]);
    run('people.update', { id: ids.alice, email: 'alice@example.org' });
    assert.equal(DB.row('SELECT attendees FROM meetings WHERE id=1').attendees, 'as typed');
  });
});

describe('people.retire: a person with history is retired, never deleted', () => {
  test('it first asks, saying where the person appears', () => {
    const res = run('people.retire', { id: ids.alice });
    assert.equal(res.confirm.code, 'retire');
    assert.equal(res.confirm.title, 'Retire Person');
    assert.equal(res.confirm.confirmText, 'Retire');
    assert.equal(res.confirm.danger, undefined);
    assert.match(res.confirm.message, /^"Alice" is PI on 2 projects, on 2 project teams\. /);
    assert.equal(person(ids.alice).is_retired, 0);
  });

  test('the confirmation names every kind of record the person appears on', () => {
    DB.run("INSERT INTO meetings (title, date) VALUES ('S', '2026-03-05')");
    DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (1, ?)', [ids.alice]);
    DB.run('INSERT INTO meeting_staff (meeting_id, person_id) VALUES (1, ?)', [ids.alice]);
    DB.run("INSERT INTO milestones (project_id, name) VALUES (?, 'M')", [ids.liveProject]);
    DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (1, ?)', [ids.alice]);
    const msg = run('people.retire', { id: ids.alice }).confirm.message;
    assert.equal(msg.startsWith('"Alice" is PI on 2 projects, on 2 project teams, owner of 1 milestone, an attendee on 1 booking, billable staff on 1 booking. '), true, msg);
  });

  test('confirmed, it sets the flag and touches no link', () => {
    const links = count('project_people WHERE person_id=?', [ids.alice]);
    const res = run('people.retire', { id: ids.alice }, { confirmed: ['retire'] });
    assert.equal(res.message, 'Alice retired');
    assert.equal(res.data.outcome, 'retired');
    assert.equal(person(ids.alice).is_retired, 1);
    assert.equal(count('project_people WHERE person_id=?', [ids.alice]), links);
    assert.equal(DB.row('SELECT pi_id FROM projects WHERE id=?', [ids.liveProject]).pi_id, ids.alice);
  });

  test('a "delete" confirmation cannot be used to delete someone who has history', () => {
    const res = run('people.retire', { id: ids.alice }, { confirmed: ['delete'] });
    assert.equal(res.confirm.code, 'retire');
    assert.ok(person(ids.alice), 'Alice must still exist');
  });

  test('an already retired person is refused rather than re-stamped', () => {
    run('people.retire', { id: ids.alice }, { confirmed: ['retire'] });
    const stamp = person(ids.alice).retired_at;
    const res = run('people.retire', { id: ids.alice }, { confirmed: ['retire', 'delete'] });
    assert.equal(res.errors[0].code, 'already-retired');
    assert.equal(person(ids.alice).retired_at, stamp);
  });
});

describe('people.retire: a person nothing refers to is deleted', () => {
  test('it first asks, as a danger confirmation', () => {
    const res = run('people.retire', { id: ids.sam });
    assert.deepEqual(
      [res.confirm.code, res.confirm.title, res.confirm.confirmText, res.confirm.danger],
      ['delete', 'Delete Person', 'Delete', true]
    );
    assert.ok(person(ids.sam));
  });

  test('a "retire" confirmation does not authorise the delete', () => {
    const res = run('people.retire', { id: ids.sam }, { confirmed: ['retire'] });
    assert.equal(res.confirm.code, 'delete');
    assert.ok(person(ids.sam));
  });

  test('confirmed, it removes the person and every current assignment, and keeps training they gave', () => {
    DB.run('INSERT INTO instrument_staff (instrument_id, person_id) VALUES (?,?)', [ids.scopeA, ids.sam]);
    DB.run("INSERT INTO grants (name) VALUES ('G')");
    DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (1, ?)', [ids.sam]);
    DB.run("INSERT INTO person_instrument_training (person_id, instrument_id, trainer_id) VALUES (?,?,?)", [ids.alice, ids.scopeA, ids.sam]);

    const res = run('people.retire', { id: ids.sam }, { confirmed: ['delete'] });
    assert.equal(res.message, 'Person deleted');
    assert.equal(res.data.outcome, 'deleted');
    assert.equal(person(ids.sam), null);
    assert.equal(count('instrument_staff WHERE person_id=?', [ids.sam]), 0);
    assert.equal(count('grant_users WHERE person_id=?', [ids.sam]), 0);
    const training = DB.row('SELECT person_id, trainer_id FROM person_instrument_training');
    assert.deepEqual(training, { person_id: ids.alice, trainer_id: null }, "Alice's training record survives with its trainer cleared");
  });

  test('the Delete question names the links that go with the person (fifth review of 1.16.0), and says nothing of links there are none of', () => {
    const plain = run('people.retire', { id: ids.sam }).confirm.message;
    assert.equal(plain, '"Sam" isn\'t referenced by any project, milestone, booking or training record, so there\'s no history to keep. Delete permanently?');
    DB.run('INSERT INTO instrument_staff (instrument_id, person_id) VALUES (?,?), (?,?)', [ids.scopeA, ids.sam, ids.prepB, ids.sam]);
    DB.run("INSERT INTO grants (name) VALUES ('G')");
    DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (1, ?)', [ids.sam]);
    DB.run('INSERT INTO person_instrument_training (person_id, instrument_id, trainer_id) VALUES (?,?,?)', [ids.alice, ids.scopeA, ids.sam]);
    const full = run('people.retire', { id: ids.sam });
    assert.equal(full.confirm.code, 'delete');
    assert.equal(full.confirm.message, '"Sam" isn\'t referenced by any project, milestone, booking or training record, so there\'s no history to keep. Deleting them also removes them from 1 grant\'s users and 2 instruments\' supervisors, and clears them as the trainer on 1 training record (the records are kept). Delete permanently?');
    // only one kind of link
    DB.run('DELETE FROM instrument_staff WHERE person_id=?', [ids.sam]);
    DB.run('UPDATE person_instrument_training SET trainer_id=NULL');
    assert.match(run('people.retire', { id: ids.sam }).confirm.message, /keep\. Deleting them also removes them from 1 grant's users\. Delete permanently\?$/);
    DB.run('DELETE FROM grant_users');
    DB.run('UPDATE person_instrument_training SET trainer_id=?', [ids.sam]);
    assert.match(run('people.retire', { id: ids.sam }).confirm.message, /keep\. Deleting them also clears them as the trainer on 1 training record \(the records are kept\)\. Delete permanently\?$/);
  });

  test('the Delete question is still a fixed sentence for the assistant: the links are in the person\'s question only', async () => {
    DB.run('INSERT INTO instrument_staff (instrument_id, person_id) VALUES (?,?)', [ids.scopeA, ids.sam]);
    DB.run("INSERT INTO grants (name) VALUES ('G')");
    DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (1, ?)', [ids.sam]);
    const plainFirst = await Commands.runExternal('people.retire', { id: ids.alice }, { dryRun: true }, { admin: true });
    void plainFirst;
    const withLinks = await Commands.runExternal('people.retire', { id: ids.sam }, { dryRun: true }, { admin: true });
    DB.run('DELETE FROM instrument_staff'); DB.run('DELETE FROM grant_users');
    const without = await Commands.runExternal('people.retire', { id: ids.sam }, { dryRun: true }, { admin: true });
    assert.deepEqual(withLinks.wouldAsk, without.wouldAsk, 'the assistant is told the same, with links and without');
    assert.ok(!/grant|supervis/i.test(JSON.stringify(withLinks)), JSON.stringify(withLinks));
    const mine = Commands.forPerson(withLinks).wouldAsk;
    assert.ok(/Deleting them also removes them from 1 grant's users and 1 instrument's supervisors/.test(mine[mine.length - 1].message), JSON.stringify(mine));
  });

  test('the explicit cleanup does the work itself — it still holds with cascading deletes switched off', () => {
    DB.run('INSERT INTO instrument_staff (instrument_id, person_id) VALUES (?,?)', [ids.scopeA, ids.sam]);
    DB.run("INSERT INTO grants (name) VALUES ('G')");
    DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (1, ?)', [ids.sam]);
    DB.run('INSERT INTO person_instrument_training (person_id, instrument_id, trainer_id) VALUES (?,?,?)', [ids.alice, ids.scopeA, ids.sam]);
    DB.run('PRAGMA foreign_keys = OFF');
    try {
      assert.equal(run('people.retire', { id: ids.sam }, { confirmed: ['delete'] }).ok, true);
      assert.equal(count('instrument_staff WHERE person_id=?', [ids.sam]), 0);
      assert.equal(count('grant_users WHERE person_id=?', [ids.sam]), 0);
      assert.equal(DB.row('SELECT trainer_id FROM person_instrument_training').trainer_id, null);
    } finally { DB.run('PRAGMA foreign_keys = ON'); }
  });

  test('one reference is enough to make it a retirement, not a delete', () => {
    DB.run('INSERT INTO person_instrument_training (person_id, instrument_id) VALUES (?,?)', [ids.sam, ids.scopeA]);
    const res = run('people.retire', { id: ids.sam }, { confirmed: ['delete'] });
    assert.equal(res.confirm.code, 'retire');
    assert.equal(res.confirm.message.startsWith('"Sam" is trained on 1 instrument. '), true);
    assert.ok(person(ids.sam));
  });

  test('a dry run of the confirmed delete removes nothing', () => {
    const res = run('people.retire', { id: ids.sam }, { confirmed: ['delete'], dryRun: true });
    assert.equal(res.dryRun, true);
    assert.equal(res.data.outcome, 'deleted');
    assert.ok(person(ids.sam));
  });
});

describe('people.restore', () => {
  test('clears the flag and the timestamp', () => {
    run('people.retire', { id: ids.alice }, { confirmed: ['retire'] });
    const res = run('people.restore', { id: ids.alice });
    assert.equal(res.message, 'Alice restored');
    assert.deepEqual([person(ids.alice).is_retired, person(ids.alice).retired_at], [0, '']);
  });

  test('someone who is not retired is refused', () => {
    assert.equal(run('people.restore', { id: ids.alice }).errors[0].code, 'not-retired');
  });
});

describe('every People change is logged; a refusal is not', () => {
  test('one line per change, naming the actor and the command', () => {
    const made = run('people.create', { name: 'Dana', email: 'dana@x.org' }, { actor: 'ai', confirmed: ['admin-decision'] });
    run('people.create', { name: '' }, { actor: 'ai', confirmed: ['admin-decision'] });
    run('people.retire', { id: ids.alice });                       // stops at the confirmation
    run('people.retire', { id: ids.alice }, { confirmed: ['retire'] });
    assert.deepEqual(
      DB.rows('SELECT actor, command, entity, entity_id, summary FROM change_log ORDER BY id'),
      [
        { actor: 'ai', command: 'people.create', entity: 'people', entity_id: made.id, summary: 'Registered Dana' },
        { actor: 'ui', command: 'people.retire', entity: 'people', entity_id: ids.alice, summary: 'Alice retired' }
      ]
    );
  });
});

describe('the People dialogs call the commands (js/app.js runCommand)', () => {
  const { freshApp } = require('./helpers/app-harness');

  test('two retire clicks handled in the same turn act once; a later one acts normally', async () => {
    const app = await freshApp({ confirm: true, store: { 'admin-mode': '1' } });
    const { DB: db, internals } = app;
    db.run("INSERT INTO people (name, type) VALUES ('One', 'PhD'), ('Two', 'PhD'), ('Three', 'PhD')");
    const first = internals.retirePerson(1);
    const second = internals.retirePerson(2);            // same turn: the first is still in flight
    await Promise.all([first, second]);
    assert.deepEqual(db.rows('SELECT id FROM people ORDER BY id').map((r) => r.id), [2, 3], 'only the first click acted');
    await internals.retirePerson(3);                      // afterwards the dialogs work as usual
    assert.deepEqual(db.rows('SELECT id FROM people ORDER BY id').map((r) => r.id), [2]);
  });
});
