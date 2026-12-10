/* commands-legacy-rows.test.js — "sent" versus "changed", for every edit command, and "every refusal
 * before any question".
 *
 * An Edit dialog sends every field every time. A rule in an `*.update` handler must therefore fire
 * when a value CHANGES from what is stored, never merely because the field was sent — otherwise an
 * old record that predates the rule cannot be edited at all, not even its notes. (This release hit
 * that bug three times; the final review found more. See CLAUDE.md, "Sent versus changed".)
 *
 * For each edit command: plant a plausible old row below the rules with DB.run, send its stored
 * values back unchanged plus ONE unrelated change, and prove it saves and nothing else moved —
 * then prove the rule still bites when the value it concerns is changed. The booking shapes live
 * in commands-bookings.test.js and the training and instrument ones in commands-instruments.test.js.
 *
 * The second half proves the order inside a command: all refusals first, then the questions, so a
 * person is never asked "continue anyway?" and then told no.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands, withAdmin } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

const NOW = new Date(2026, 5, 15, 10, 0, 0);
let Commands; let DB; let ids; let shared;
// The facility's side needs Admin Mode (owner's ruling A1): withAdmin() turns it on for those commands only.
const run = (name, input, ctx) => Commands.run(name, input, Object.assign({ now: NOW }, withAdmin(name, ctx)));
const ok = (name, input, ctx) => { const r = run(name, input, ctx); assert.equal(r.ok, true, `${name} ${JSON.stringify(input)} → ${JSON.stringify(r)}`); return r; };
const row = (table, id) => DB.row(`SELECT * FROM ${table} WHERE id=?`, [id]);
const lastId = () => DB.row('SELECT last_insert_rowid() AS id').id;
const insert = (sql, params) => { DB.run(sql, params || []); return lastId(); };

before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => {
  const app = shared.reset();
  Commands = app.Commands; DB = app.DB;
  ids = seedFixture(DB); // alice 1 (not staff), sam 2 (staff), Scope A 1, Prep B 2, Live 1, Old 2 (archived)
  ids.retired = insert("INSERT INTO people (name, type, organization, is_staff, rate, is_retired) VALUES ('Rita','Postdoc','Bio Lab',0,0,1)");
  ids.grant = insert("INSERT INTO grants (name, number) VALUES ('NIH','R01')");
});

describe('people.update: an old record is editable', () => {
  test('a negative stored rate and a position that has left the list are sent back unchanged; changing the rate to another negative is refused', () => {
    const id = insert("INSERT INTO people (name, type, organization, email, mobile, is_staff, rate) VALUES ('Old Staff','Retired Role','Bio Lab','o@x.org','0501234567',1,-3)");
    const before = row('people', id);
    ok('people.update', { id, name: 'Old Staff', type: 'Retired Role', organization: 'Bio Lab', department: '', email: 'o@x.org', mobile: '0501234567', campus: '', note: 'edited', isStaff: true, rate: -3 });
    assert.deepEqual(row('people', id), Object.assign({}, before, { note: 'edited' }));
    assert.equal(run('people.update', { id, rate: -4 }).errors[0].message, 'Rate cannot be negative');
    assert.equal(run('people.update', { id: ids.sam, rate: -3 }).errors[0].message, 'Rate cannot be negative', 'an otherwise identical person with no stored negative');
  });
  test('a person who shares a name or contact with another is not asked again about an unrelated edit', () => {
    const a = insert("INSERT INTO people (name, type, email) VALUES ('Twin','','t@x.org')");
    insert("INSERT INTO people (name, type, email) VALUES ('Twin','','t@x.org')");
    assert.equal(run('people.update', { id: a, name: 'Twin', email: 't@x.org', note: 'edited' }).ok, true);
  });
  test('a name cannot be blanked — and no older record can have a blank one, since every dialog since the first release required it', () => {
    assert.equal(run('people.update', { id: ids.sam, name: ' ' }).errors[0].message, 'Name required');
  });
});

describe('identifiers (ruling P10): a person saved before the rule is editable', () => {
  test('a person with no email, mobile, work ID, ORCID iD or other ID has everything else edited, with the blank identifiers sent back as the dialog sends them', () => {
    const id = insert("INSERT INTO people (name, type, organization, department, campus, note, is_staff, rate) VALUES ('Old Timer','PhD','Bio Lab','D','C','n',0,0)");
    const before = row('people', id);
    ok('people.update', { id, name: 'Old Timer', type: 'PhD', organization: 'Bio Lab', department: 'D', email: '', mobile: '', workId: '', orcid: '', otherId: '', campus: 'C2', note: 'edited', isStaff: false, rate: 0 });
    assert.deepEqual(row('people', id), Object.assign({}, before, { campus: 'C2', note: 'edited' }));
    // The rule still bites where it should: the last identifier cannot be taken away...
    ok('people.update', { id, email: 'now@x.org' });
    assert.equal(run('people.update', { id, email: '' }).errors[0].code, 'identifier-required');
  });
  test('a stored ORCID iD in a shape the rule would refuse comes back untouched; changing it is checked', () => {
    const id = insert("INSERT INTO people (name, type, orcid) VALUES ('Odd Orcid','PhD','orcid-pending')");
    ok('people.update', { id, orcid: 'orcid-pending', note: 'edited' });
    assert.equal(row('people', id).orcid, 'orcid-pending');
    assert.equal(run('people.update', { id, orcid: 'orcid-pending-2' }).errors[0].code, 'invalid-orcid');
  });
});

describe('one-off tags (ruling B18): a booking that already holds tags is editable', () => {
  test('the tags an older booking holds (listed nowhere) are sent back unchanged: nothing is flagged, listed or said; a genuinely new tag is one-off', () => {
    const id = insert("INSERT INTO meetings (title, date, tags) VALUES ('Old booking', '2026-01-01', 'old-tag, Another')");
    const res = ok('bookings.update', { id, title: 'Renamed', tags: ['old-tag', 'Another'] });
    assert.equal(res.message, 'Booking updated');
    assert.equal(DB.row("SELECT COUNT(*) AS c FROM vocab WHERE category='BOOKING_TAG'").c, 0, 'no list row is written for a tag the booking already had');
    const more = ok('bookings.update', { id, tags: ['old-tag', 'Another', 'fresh'] });
    assert.match(more.message, /The new tag "fresh" is a one-off tag/);
    assert.deepEqual(DB.rows("SELECT value, one_off FROM vocab WHERE category='BOOKING_TAG'").map((r) => [r.value, r.one_off]), [['fresh', 1]]);
  });
});

describe('hidden characters (ruling H1): a record that already holds one is editable', () => {
  test('a person\'s name and a project\'s title with a direction override are sent back unchanged; nothing is rewritten, asked or flagged', () => {
    const id = insert("INSERT INTO people (name, type, email, note) VALUES (?, 'PhD', 'old@x.org', 'n')", ['Old‮Name']);
    const before = row('people', id);
    const res = ok('people.update', { id, name: 'Old‮Name', type: 'PhD', organization: '', department: '', email: 'old@x.org', mobile: '', campus: '', note: 'edited', isStaff: false, rate: 0 });
    assert.deepEqual(row('people', id), Object.assign({}, before, { note: 'edited' }), 'only the note moved; the name keeps its old character');
    assert.equal(res.hiddenCharacters, undefined);
    const pid = insert("INSERT INTO projects (title, code, status, priority) VALUES (?, 'OLD-H1', 'Active', 'Medium')", ['Old‮Plan']);
    const pres = ok('projects.update', { id: pid, title: 'Old‮Plan', notes: 'edited' });
    assert.equal(row('projects', pid).title, 'Old‮Plan');
    assert.equal(pres.hiddenCharacters, undefined);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM security_flags').c, 0);
  });
  test('a stored name with a soft hyphen sent back is not "renamed": a namesake is not asked about', () => {
    const a = insert("INSERT INTO people (name, type, email) VALUES (?, 'PhD', 'a@x.org')", ['Da­na']);
    insert("INSERT INTO people (name, type, email) VALUES ('Dana', 'PhD', 'b@x.org')");
    assert.equal(run('people.update', { id: a, name: 'Da­na', note: 'edited' }).ok, true);
    assert.equal(row('people', a).name, 'Da­na');
  });
  test('changing the field cleans it, and only then', () => {
    const id = insert("INSERT INTO people (name, type, email) VALUES (?, 'PhD', 'old@x.org')", ['Old‮Name']);
    const res = ok('people.update', { id, name: 'New‮Name' });
    assert.equal(row('people', id).name, 'New_Name');
    assert.equal(res.hiddenCharacters.count, 1);
  });
});

describe('hidden characters (ruling H1): a stored list element comes back unchanged (second review, N2)', () => {
  const FLAG = 'Old\u202EFlag';
  const TAG = 'Old\u202ETag';

  test('an untouched Edit Project: a stored flag with a direction override is not refused, not rewritten, not flagged', () => {
    const id = insert("INSERT INTO projects (title, code, status, priority, flags) VALUES ('Flagged', 'FL-1', 'Active', 'Medium', ?)", ['At-risk,' + FLAG]);
    // The dialog sends every field and the whole flag list, exactly as the record holds it.
    const res = run('projects.update', { id, title: 'Flagged', flags: ['At-risk', FLAG], notes: 'edited' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(row('projects', id).flags, 'At-risk,' + FLAG, 'the stored flag keeps its old character');
    assert.equal(row('projects', id).notes, 'edited');
    assert.equal(res.hiddenCharacters, undefined);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM security_flags').c, 0, 'nobody is flagged for it');
  });

  test('a NEW flag with the character is still cleaned and flagged, beside the stored one that is left alone', () => {
    const id = insert("INSERT INTO projects (title, code, status, priority, flags) VALUES ('Flagged', 'FL-2', 'Active', 'Medium', ?)", [FLAG]);
    const res = run('projects.update', { id, flags: [FLAG, 'Blocked\u2060'] });
    assert.equal(res.ok, false, 'a flag that is not on the list and not stored is refused, after cleaning');
    assert.equal(res.errors[0].code, 'invalid-value');
    assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['flags[1]'] });
    assert.equal(row('projects', id).flags, FLAG);
  });

  test('an outside caller gets no such allowance: the same list is cleaned and refused', () => {
    const id = insert("INSERT INTO projects (title, code, status, priority, flags) VALUES ('Flagged', 'FL-3', 'Active', 'Medium', ?)", [FLAG]);
    const res = Commands.run('projects.update', { id, flags: [FLAG] }, { actor: 'ai', now: NOW });
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'invalid-value');
    assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['flags[0]'] });
  });

  test('an untouched Edit Booking: a stored tag with a direction override stays as it is, and joins no list', () => {
    const id = insert("INSERT INTO meetings (title, date, tags) VALUES ('Tagged', '2027-03-01', ?)", ['plain, ' + TAG]);
    insert("INSERT INTO vocab (category, value, one_off) VALUES ('BOOKING_TAG', ?, 1)", [TAG]);
    const res = run('bookings.update', { id, title: 'Tagged', tags: ['plain', TAG] }, { admin: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(row('meetings', id).tags, 'plain, ' + TAG, 'not stored as Old_Tag');
    assert.equal(res.hiddenCharacters, undefined);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM security_flags').c, 0);
    assert.deepEqual(DB.rows("SELECT value, one_off FROM vocab WHERE category='BOOKING_TAG'").map((r) => [r.value, r.one_off]), [[TAG, 1]], 'with Admin Mode too: nothing was promoted, nothing new was listed');
  });

  test('a new tag beside the stored one is cleaned and flagged; the stored one is left alone', () => {
    const id = insert("INSERT INTO meetings (title, date, tags) VALUES ('Tagged', '2027-03-01', ?)", [TAG]);
    const res = run('bookings.update', { id, tags: [TAG, 'New\u202ETag'] });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(row('meetings', id).tags, TAG + ', New_Tag');
    assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['tags[1]'] });
  });

  test('a tag that is not what the booking holds is not an echo, even if it only looks like one', () => {
    const id = insert("INSERT INTO meetings (title, date, tags) VALUES ('Tagged', '2027-03-01', 'plain')");
    const res = run('bookings.update', { id, tags: [TAG] });
    assert.equal(row('meetings', id).tags, 'Old_Tag');
    assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['tags[0]'] });
  });
});

describe('bookings.update: a lab stored with a trailing space keeps its spelling, its discount and its total (fourth review)', () => {
  // "BioLab " (a trailing space) was stored by an older version and billed at 5%; "BioLab" is another lab
  // at 20%. Every value arrives trimmed, so the stored lab was read back as "BioLab" and the edit of the
  // title moved the booking to the other lab and re-priced it (380 became 320).
  let id;
  beforeEach(() => {
    insert("INSERT INTO people (name, organization, type) VALUES ('Bio One', 'BioLab', 'Internal')");
    DB.setGroupDiscount('BioLab', 20);
    DB.setGroupDiscount('BioLab ', 5);
    id = ok('bookings.create', { title: 'Old', date: '2027-03-01', start: '10:00', end: '12:00', instruments: [{ id: ids.scopeA }], groupOrg: 'BioLab' }).id;
    DB.run("UPDATE meetings SET group_org='BioLab ', group_discount_pct=5, total_cost=380 WHERE id=?", [id]);
  });
  const lab = () => { const m = row('meetings', id); return [m.group_org, m.group_discount_pct, m.total_cost]; };
  const legacy = ['BioLab ', 5, 380];

  test('a person\'s edit of the title alone', () => {
    const res = ok('bookings.update', { id, title: 'Renamed' }, { actor: 'ui', admin: false });
    assert.equal(res.data.repriced, false);
    assert.deepEqual(lab(), legacy);
    assert.equal(row('meetings', id).title, 'Renamed');
  });

  // W-D D1: the Edit dialog sends the lab as stored until the person picks another, so only the EXACT echo keeps the stored lab; the
  // same text without its stray space, when a lab on the list is spelled that way, is a lab being chosen (see the describe at the end).
  test('a person\'s Edit dialog, which sends the lab back as stored', () => {
    const res = ok('bookings.update', { id, title: 'Renamed', groupOrg: 'BioLab ' }, { actor: 'ui', admin: false });
    assert.equal(res.data.repriced, false);
    assert.deepEqual(lab(), legacy);
  });

  test('the assistant\'s edit of the title alone keeps the lab and the price', async () => {
    const trusted = { admin: false, approve: async () => true };
    const a = await Commands.runExternal('bookings.update', { id, title: 'By assistant' }, {}, trusted);
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.deepEqual(lab(), legacy);
  });

  test('P1: the assistant sending the trimmed spelling, when a lab on the list has exactly that spelling, is told which two labs it could mean (it used to be told "done")', async () => {
    const trusted = { admin: false, approve: async () => true };
    const b = await Commands.runExternal('bookings.update', { id, title: 'By assistant 2', groupOrg: 'BioLab' }, {}, trusted);
    assert.equal(b.ok, false, JSON.stringify(b));
    assert.equal(b.errors[0].code, 'invalid-value');
    assert.equal(b.errors[0].field, 'groupOrg');
    assert.match(Commands.forPerson(b).errors[0].message, /^"BioLab" could be the lab this booking holds, "BioLab " \(it has spaces or a line break around it\), or the lab on the list, "BioLab"\./);
    assert.deepEqual(lab(), legacy, 'nothing was changed');
    assert.equal(row('meetings', id).title, 'Old');
    // Nothing is stored, a dry run says the same, and the price question is the same.
    const dry = await Commands.runExternal('bookings.update', { id, groupOrg: 'BioLab' }, { dryRun: true }, trusted);
    assert.equal(dry.ok, false);
    assert.equal(Commands.run('bookings.price', { id, groupOrg: 'BioLab' }, { actor: 'ai' }).ok, false, 'the quote refuses what the save refuses');
    assert.equal(Commands.run('bookings.price', { id, groupOrg: 'BioLab' }, { actor: 'ui' }).ok, true, 'and for a person at the app the trimmed spelling is the lab the booking holds');
  });

  test('P1: a lab that is the booking\'s own only because of spaces, with no lab on the list that spells it that way, is still the same lab for the assistant', async () => {
    DB.run("UPDATE people SET organization='Elsewhere Lab' WHERE name='Bio One'");
    DB.run("UPDATE meetings SET group_org='Other Lab\t', group_discount_pct=5, total_cost=380 WHERE id=?", [id]);
    const res = await Commands.runExternal('bookings.update', { id, title: 'Same lab', groupOrg: 'Other Lab' }, {}, { admin: false, approve: async () => true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(lab(), ['Other Lab\t', 5, 380]);
  });

  test('bookings.price for the same edit still says the saved price is kept', () => {
    const q = ok('bookings.price', { id, title: 'Renamed', groupOrg: 'BioLab ' });
    assert.equal(q.data.frozen, true);
    assert.equal(q.data.saved.total, 380);
    assert.equal(q.data.groupPct, 5);
  });

  test('a genuine change of lab still re-prices: another lab, or the same name with a different spelling that is a different lab', () => {
    insert("INSERT INTO people (name, organization, type) VALUES ('Chem One', 'ChemLab', 'Internal')");
    DB.setGroupDiscount('ChemLab', 50);
    const res = ok('bookings.update', { id, groupOrg: 'ChemLab' }, { actor: 'ui', admin: false });
    assert.equal(res.data.repriced, true);
    assert.deepEqual(lab().slice(0, 2), ['ChemLab', 50]);
  });

  test('a lab that is only spaces is just as untouched by an edit of something else', () => {
    DB.run("UPDATE meetings SET group_org='  ', group_discount_pct=5, total_cost=380 WHERE id=?", [id]);
    ok('bookings.update', { id, title: 'Spaces', groupOrg: '' }, { actor: 'ui', admin: false });
    assert.deepEqual(lab(), ['  ', 5, 380]);
  });

  test('the booking\'s other priced text fields do not behave this way: the category comes back as stored', () => {
    DB.run("UPDATE meetings SET category='Assisted ' WHERE id=?", [id]);
    DB.addVocab('BOOKING_CATEGORY', 'Assisted');
    const res = ok('bookings.update', { id, title: 'Cat', category: 'Assisted' }, { actor: 'ui', admin: false });
    assert.equal(res.data.repriced, false);
    assert.equal(row('meetings', id).category, 'Assisted ');
  });
});

describe('bookings.update: the category discount\'s approval for the instruments (the owner\'s ruling on Q1) in a shape no version wrote stays as stored', () => {
  // The column is 1 (approved) or 0 / NULL (not). A value that is neither (2, text) reads as NOT approved, and an edit that does not re-price
  // writes it back exactly as stored; an edit that does re-price writes 0, and only an approval sent in Admin Mode writes 1.
  let id;
  beforeEach(() => {
    id = ok('bookings.create', { title: 'Old', date: '2027-03-01', start: '10:00', end: '12:00', instruments: [{ id: ids.scopeA }], category: 'consult' }).id;
  });
  for (const stored of [2, 'yes', null]) {
    test(`a stored ${JSON.stringify(stored)}: an unrelated edit, by a person and by the assistant, keeps it and the price; a re-price reads it as not approved`, async () => {
      DB.run('UPDATE meetings SET category_discount_instruments=?, total_cost=777 WHERE id=?', [stored, id]);
      const res = ok('bookings.update', { id, title: 'Renamed' }, { actor: 'ui', admin: false });
      assert.equal(res.data.repriced, false);
      assert.deepEqual([row('meetings', id).category_discount_instruments, row('meetings', id).total_cost], [stored, 777]);
      const a = await Commands.runExternal('bookings.update', { id, title: 'By assistant' }, { now: NOW }, { admin: false, approve: async () => true });
      assert.equal(a.ok, true, JSON.stringify(a));
      assert.deepEqual([row('meetings', id).category_discount_instruments, row('meetings', id).total_cost], [stored, 777]);
      // Sending "not approved" is what it already reads as: no decision, no Admin Mode.
      ok('bookings.update', { id, title: 'Echo', categoryDiscountInstruments: false }, { actor: 'ui', admin: false });
      // A re-price charges the instrument in full.
      ok('bookings.update', { id, end: '11:00' }, { actor: 'ui', admin: false });
      const m = row('meetings', id);
      assert.equal(m.category_discount_amt, 0);
      assert.ok(m.total_cost > 0);
      assert.equal(m.category_discount_instruments, stored === null ? null : 0);
    });
  }
  test('a cancelled booking that holds an approval keeps it through an edit of its title', () => {
    DB.run('UPDATE meetings SET category_discount_instruments=1 WHERE id=?', [id]);
    ok('bookings.cancel', { id }, { confirmed: ['cancel'] });
    ok('bookings.update', { id, title: 'Cancelled, renamed', categoryDiscountInstruments: true }, { actor: 'ui', admin: false });
    assert.equal(row('meetings', id).category_discount_instruments, 1);
  });
});

describe('projects.update: an old record is editable', () => {
  test('an end before the start, an unlisted status, flag and modality, a blank priority, and a grant and PI that no longer exist are sent back; nothing else moves', () => {
    const id = insert(`INSERT INTO projects (title, code, status, priority, pi_id, grant_id, modality, funding, sample, flags, start_date, end_date, tags, notes)
      VALUES ('Old One','OLD-1','Retired Status','',99,98,'Old Modality','Old Funder','Old Sample','Blocked,Legacy-Flag','2026-05-01','2026-01-01','a,b','n')`);
    const before = row('projects', id);
    const res = ok('projects.update', {
      id, title: 'Old One', status: 'Retired Status', priority: '', piId: 99, grantId: 98, modality: 'Old Modality', funding: 'Old Funder', sample: 'Old Sample',
      flags: ['Blocked', 'Legacy-Flag'], startDate: '2026-05-01', endDate: '2026-01-01', tags: 'a,b,c', notes: 'n'
    });
    assert.equal(res.message, 'Project updated');
    const after = row('projects', id);
    delete before.updated_at; delete after.updated_at;
    assert.deepEqual(after, Object.assign({}, before, { tags: 'a,b,c' }));
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM project_people WHERE project_id=?', [id]).c, 0, 'no team row was invented for the PI the project names');
    // the rules still bite when the value they concern is changed
    assert.equal(run('projects.update', { id, endDate: '2025-12-01' }).errors[0].code, 'end-before-start');
    assert.equal(run('projects.update', { id, grantId: 97 }).errors[0].code, 'not-found');
    assert.equal(run('projects.update', { id, status: 'Another Unlisted' }).errors[0].code, 'invalid-value');
  });
  test('a PI held on the team under another role keeps that role when the dialog sends the PI back; only a change of PI rewrites the team', () => {
    DB.run("UPDATE project_people SET role='Co-PI' WHERE project_id=1 AND person_id=1");
    ok('projects.update', { id: 1, title: 'Live', piId: 1 });
    assert.equal(DB.row('SELECT role FROM project_people WHERE project_id=1 AND person_id=1').role, 'Co-PI');
    ok('projects.update', { id: 1, piId: ids.sam });
    assert.equal(DB.row('SELECT role FROM project_people WHERE project_id=1 AND person_id=?', [ids.sam]).role, 'Principal Investigator');
  });
  test('a project that shares a title or a code spelling with another is not asked about it again', () => {
    insert("INSERT INTO projects (title, code) VALUES ('Live','p-1')");
    assert.equal(run('projects.update', { id: 1, title: 'Live', code: 'P-1', notes: 'edited' }).ok, true);
  });
});

describe('milestones.update: an old record is editable', () => {
  test('a status that has left the list and a retired owner and instrument are sent back unchanged', () => {
    const m = insert("INSERT INTO milestones (project_id, name, due_date, status, note) VALUES (1,'Old','2026-01-01','blocked','n')");
    DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m, ids.retired]);
    DB.run('UPDATE instruments SET is_retired=1 WHERE id=2');
    DB.run('INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (?,2)', [m]);
    ok('milestones.update', { id: m, name: 'Old', dueDate: '2026-01-01', status: 'blocked', note: 'edited', ownerIds: [ids.retired], instrumentIds: [2] });
    assert.deepEqual([row('milestones', m).status, row('milestones', m).note], ['blocked', 'edited']);
    assert.deepEqual(DB.rows('SELECT person_id FROM milestone_owners WHERE milestone_id=?', [m]).map((r) => r.person_id), [ids.retired]);
    assert.equal(run('milestones.update', { id: m, status: 'stuck' }).errors[0].code, 'invalid-value');
  });
});

describe('customFields.update: an old record is editable', () => {
  test('two fields that already share a name do not start asking when one is edited', () => {
    const a = insert("INSERT INTO kv (project_id, key, value) VALUES (1,'Grid','a')");
    insert("INSERT INTO kv (project_id, key, value) VALUES (1,'grid','b')");
    assert.equal(run('customFields.update', { id: a, key: 'Grid', value: 'edited' }).ok, true);
    assert.equal(row('kv', a).value, 'edited');
  });
});

describe('outputs.update: an old record is editable', () => {
  test('a blank type and title, a DOI not in the 10.xxxx/yyyy form and a web address that does not start with http are sent back; nothing else moves', () => {
    const o = insert("INSERT INTO project_outputs (project_id, type, title, reference, date, note, doi, url, authors, acknowledges_facility) VALUES (1,'','','ref','2025-01-01','n','doi pending','www.example.org','A; B',1)");
    const before = row('project_outputs', o);
    ok('outputs.update', { id: o, type: '', title: '', reference: 'ref', doi: 'doi pending', url: 'www.example.org', authors: 'A; B', acknowledgesFacility: true, date: '2025-01-01', note: 'edited' });
    assert.deepEqual(row('project_outputs', o), Object.assign({}, before, { note: 'edited' }));
    // changing the type or the title TO blank, or to an invalid DOI / address, is refused as before
    const t = insert("INSERT INTO project_outputs (project_id, type, title) VALUES (1,'publication','T')");
    assert.deepEqual(run('outputs.update', { id: t, type: '' }).errors.map((e) => e.message), ['Type and title are required']);
    assert.deepEqual(run('outputs.update', { id: t, title: ' ' }).errors.map((e) => e.field), ['title']);
    assert.equal(run('outputs.update', { id: o, doi: 'still not a doi' }).errors[0].code, 'invalid-doi');
    assert.equal(run('outputs.update', { id: o, url: 'ftp://x' }).errors[0].code, 'invalid-url');
    // and a new output still needs both
    assert.equal(run('outputs.create', { projectId: 1, type: '', title: 'x' }).errors[0].message, 'Type and title are required');
  });
});

describe('serviceEntries.update: an old record is editable', () => {
  const stored = (id) => {
    const e = row('service_entries', id);
    return { id, description: e.description, staffId: e.person_id, projectId: e.project_id, grantId: e.grant_id, instrumentId: e.instrument_id, unit: e.unit, qty: e.qty, rate: e.rate };
  };
  test('a negative stored rate, a blank unit and date, and a staff member, instrument and grant that no longer exist are sent back; nothing else moves', () => {
    const e = insert("INSERT INTO service_entries (project_id, grant_id, person_id, instrument_id, date, description, qty, unit, rate, total_cost) VALUES (1,98,99,97,'','Old work',2,'',-4,-8)");
    const before = row('service_entries', e);
    ok('serviceEntries.update', Object.assign(stored(e), { description: 'Old work, edited', date: '' }));
    assert.deepEqual(row('service_entries', e), Object.assign({}, before, { description: 'Old work, edited' }));
    ok('serviceEntries.update', Object.assign(stored(e), { description: 'Again' })); // the date left unsent, as the dialog does
    assert.deepEqual([row('service_entries', e).unit, row('service_entries', e).date], ['', '']);
    // changing a figure checks the whole result as ever
    assert.equal(run('serviceEntries.update', { id: e, qty: 3 }).errors[0].message, 'Rate cannot be negative');
    assert.equal(run('serviceEntries.update', { id: e, staffId: 96 }).errors[0].code, 'not-found');
    assert.equal(run('serviceEntries.update', { id: e, grantId: 96 }).errors[0].code, 'not-found');
    // a unit the person picks is stored; a unit that is not on the list is refused
    ok('serviceEntries.update', { id: e, unit: 'sample' });
    assert.equal(row('service_entries', e).unit, 'sample');
    assert.equal(run('serviceEntries.update', { id: e, unit: 'parsec' }).errors[0].code, 'invalid-value');
  });
  test('a blank unit is kept blank only for an entry that holds none: clearing a stored unit still means hour', () => {
    const a = insert("INSERT INTO service_entries (description, qty, unit, rate, total_cost) VALUES ('A',1,'sample',5,5)");
    ok('serviceEntries.update', { id: a, unit: '' });
    assert.equal(row('service_entries', a).unit, 'hour');
  });
  test('a CANCELLED entry with a negative stored figure can still have its description edited', () => {
    const e = insert("INSERT INTO service_entries (description, qty, unit, rate, total_cost, is_cancelled, billing_retained) VALUES ('C',1,'hour',-2,-2,1,1)");
    ok('serviceEntries.update', Object.assign(stored(e), { description: 'C, edited' }));
    assert.equal(row('service_entries', e).total_cost, -2);
  });
  // Issue #72: staff time in hours is billed per hour or any part of an hour. An entry saved before that rule (0.4 h of
  // Sam's time at 100, billed 40, no billed hours stored) keeps its saved total on every edit that does not change what
  // decides the price, and is billed by the rule once one of those changes.
  test('(issue #72) a staff entry in hours saved before the hour rule keeps its total on an unrelated edit, every field sent back', () => {
    const e = insert('INSERT INTO service_entries (person_id, date, description, qty, unit, rate, total_cost) VALUES (?,?,?,?,?,?,?)',
      [ids.sam, '2026-03-05', 'Old staff time', 0.4, 'hour', 100, 40]);
    const before = row('service_entries', e);
    assert.equal(before.billed_hours, null);
    const res = ok('serviceEntries.update', Object.assign(stored(e), { description: 'Old staff time, edited', exactHours: false, date: '2026-03-06', projectId: ids.liveProject }));
    assert.deepEqual(row('service_entries', e), Object.assign({}, before, { description: 'Old staff time, edited', date: '2026-03-06', project_id: ids.liveProject }));
    assert.deepEqual(res.data, { total: 40, workedHours: 0.4, billedHours: null, exactHours: false });
    // one staff member for another is not a change of the price either
    const tess = insert("INSERT INTO people (name, type, is_staff, rate) VALUES ('Tess','Facility Staff',1,120)");
    ok('serviceEntries.update', Object.assign(stored(e), { staffId: tess }));
    assert.deepEqual([row('service_entries', e).total_cost, row('service_entries', e).billed_hours], [40, null]);
    // the quantity really changes: billed by the rule
    ok('serviceEntries.update', { id: e, qty: 0.5 });
    assert.deepEqual([row('service_entries', e).total_cost, row('service_entries', e).billed_hours], [100, 1]);
  });
  // Review of issue #72: a CANCELLED entry stored in an older shape (a negative rate; a quantity too large to multiply) is never
  // refused for its locked figures. Its saved money is kept without being checked again; an edit that would switch the hour rule
  // is refused for what it is (cancelled-locked), never as "Rate cannot be negative" on a field the dialog locks.
  test('(issue #72, review) a cancelled entry with a negative rate or a huge quantity stays editable; a switch of the hour rule is refused as locked', () => {
    const tess = insert("INSERT INTO people (name, type, is_staff, rate) VALUES ('Tess','Facility Staff',1,120)");
    const neg = insert('INSERT INTO service_entries (person_id, date, description, qty, unit, rate, total_cost, is_cancelled, billing_retained) VALUES (?,?,?,?,?,?,?,1,1)',
      [ids.sam, '2026-01-01', 'neg', 2, 'hour', -5, -10]);
    const big = insert('INSERT INTO service_entries (person_id, date, description, qty, unit, rate, total_cost, is_cancelled, billing_retained) VALUES (?,?,?,?,?,?,?,1,1)',
      [ids.sam, '2026-01-01', 'big', 1e200, 'sample', 1e200, 5]);
    const negBefore = row('service_entries', neg); const bigBefore = row('service_entries', big);
    // what the Edit dialog sends for a cancelled entry: every field but the locked quantity, rate and exact hours
    const sent = (id, more) => { const s = stored(id); delete s.qty; delete s.rate; return Object.assign(s, more); };
    ok('serviceEntries.update', sent(neg, { description: 'neg, edited', staffId: tess }));
    ok('serviceEntries.update', sent(big, { description: 'big, edited', staffId: tess, unit: 'day' }));
    assert.deepEqual(row('service_entries', neg), Object.assign({}, negBefore, { description: 'neg, edited', person_id: tess }));
    assert.deepEqual(row('service_entries', big), Object.assign({}, bigBefore, { description: 'big, edited', person_id: tess, unit: 'day' }));
    for (const [id, input] of [[neg, { unit: 'sample' }], [neg, { staffId: null }], [big, { unit: 'hour' }]]) {
      for (const name of ['serviceEntries.update', 'serviceEntries.price']) {
        const res = run(name, Object.assign({ id }, input));
        assert.equal(res.errors[0].code, 'cancelled-locked', name + ' ' + JSON.stringify(input) + ': ' + JSON.stringify(res.errors));
      }
    }
    assert.deepEqual(ok('serviceEntries.price', { id: neg, staffId: ids.sam }).data, { total: -10, workedHours: 2, billedHours: null, exactHours: false, kept: true });
    assert.deepEqual(ok('serviceEntries.price', { id: big, unit: 'unit' }).data.kept, true);
    // A LIVE entry stored with a negative rate that an edit bills again is checked like a new one (as a booking re-priced is).
    const live = insert('INSERT INTO service_entries (person_id, date, description, qty, unit, rate, total_cost) VALUES (?,?,?,?,?,?,?)',
      [ids.sam, '2026-01-01', 'live neg', 2, 'hour', -5, -10]);
    ok('serviceEntries.update', sent(live, { description: 'live neg, edited' }));
    assert.equal(run('serviceEntries.update', { id: live, unit: 'sample' }).errors[0].message, 'Rate cannot be negative');
  });
});

describe('grants.update: an old record is editable', () => {
  test('a retired allowed user and a namesake grant do not block an edit of the note', () => {
    insert("INSERT INTO grants (name, number) VALUES ('NIH','R02')");
    DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (?,?)', [ids.grant, ids.retired]);
    ok('grants.update', { id: ids.grant, name: 'NIH', number: 'R01', note: 'edited', userIds: [ids.retired] });
    assert.deepEqual(DB.rows('SELECT person_id FROM grant_users WHERE grant_id=?', [ids.grant]).map((r) => r.person_id), [ids.retired]);
  });
});

describe('every refusal comes before any question', () => {
  // Each case sends something that WOULD be asked about (a namesake, an archived project, an
  // instrument marked Down) together with something that must be refused. The refusal wins, with
  // no `confirm`; the same input without the refusal does ask.
  const refusedFirst = (name, input, code, ctx) => {
    const r = run(name, input, ctx);
    assert.equal(r.confirm, undefined, `${name} asked ${r.confirm && r.confirm.code} before refusing`);
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].code, code, JSON.stringify(r));
  };

  test('grants: a namesake rename with a retired allowed user', () => {
    const other = insert("INSERT INTO grants (name) VALUES ('Other')");
    refusedFirst('grants.update', { id: ids.grant, name: 'other', userIds: [ids.retired] }, 'retired');
    assert.equal(run('grants.update', { id: ids.grant, name: 'other' }).confirm.code, 'duplicate-name');
    refusedFirst('grants.create', { name: 'Other', userIds: [ids.retired] }, 'retired');
    assert.equal(row('grants', other).name, 'Other');
  });
  test('projects: a namesake title with a duplicate code, a retired PI, or a brand-new PI whose type is not on the list', () => {
    const other = insert("INSERT INTO projects (title, code) VALUES ('Other','X-9')");
    refusedFirst('projects.update', { id: 1, title: 'other', code: 'x-9' }, 'duplicate-code');
    refusedFirst('projects.update', { id: 1, title: 'other', piId: ids.retired }, 'retired');
    assert.equal(run('projects.update', { id: 1, title: 'other' }).confirm.code, 'duplicate-name');
    refusedFirst('projects.create', { title: 'Other', piId: ids.retired }, 'retired');
    refusedFirst('projects.create', { title: 'Other', newPi: { firstName: 'Zed', lastName: 'Q', type: 'Not A Role', email: 'pi@x.org' } }, 'invalid-value');
    refusedFirst('projects.create', { title: 'Other', newPi: { firstName: ' ', lastName: ' ', email: 'pi@x.org' } }, 'required');
    assert.equal(run('projects.create', { title: 'Other' }).confirm.code, 'duplicate-name');
    assert.equal(row('projects', other).title, 'Other');
  });
  test('projects.create: a namesake new PI is asked first, and the project\'s own namesake question only after it (both are questions)', () => {
    insert("INSERT INTO projects (title, code) VALUES ('Other','X-9')");
    const r = run('projects.create', { title: 'Other', newPi: { firstName: 'Alice', lastName: '', email: 'pi@x.org' } });
    assert.equal(r.confirm.code, 'duplicate-name');
    assert.match(r.confirm.message, /a person named/);
  });
  test('people: a namesake or shared contact with a negative rate or a position that is not on the list', () => {
    refusedFirst('people.create', { name: 'Alice', rate: -1 }, 'negative');
    refusedFirst('people.create', { name: 'Alice', type: 'Not A Role' }, 'invalid-value');
    refusedFirst('people.update', { id: ids.sam, name: 'Alice', rate: -1 }, 'negative');
    assert.equal(run('people.update', { id: ids.sam, name: 'Alice' }).confirm.code, 'duplicate-name');
  });
  test('custom fields: a namesake field with a blank value, on create (archived project too) and on update', () => {
    insert("INSERT INTO kv (project_id, key, value) VALUES (2,'Grid','x')");
    refusedFirst('customFields.create', { projectId: 2, key: 'grid', value: ' ' }, 'required');
    assert.equal(run('customFields.create', { projectId: 2, key: 'grid', value: 'v' }).confirm.code, 'archived-project');
    const b = insert("INSERT INTO kv (project_id, key, value) VALUES (2,'Other','y')");
    refusedFirst('customFields.update', { id: b, key: 'grid', value: ' ' }, 'required');
  });
  test('outputs, milestones, service entries and team members on an archived project: a refusal first', () => {
    refusedFirst('outputs.create', { projectId: 2, type: 'publication', title: 'T', doi: 'bad' }, 'invalid-doi');
    refusedFirst('milestones.create', { projectId: 2, name: 'M', status: 'stuck' }, 'invalid-value');
    refusedFirst('serviceEntries.create', { projectId: 2, description: 'S', qty: -1 }, 'negative');
    refusedFirst('serviceEntries.update', { id: insert("INSERT INTO service_entries (description, qty, rate) VALUES ('S',1,1)"), projectId: 2, qty: -1 }, 'negative');
    DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (2, 2, 'Postdoc')");
    refusedFirst('projects.addMember', { projectId: 2, personId: 2 }, 'already-member');
    refusedFirst('projects.addInstrument', { projectId: 2, instrumentId: 1 }, 'already-linked');
    assert.equal(run('milestones.create', { projectId: 2, name: 'M' }).confirm.code, 'archived-project');
  });
  test('bookings: an archived project and an instrument marked Down, with a clash, a staff list that is not staff or a bad lab', () => {
    DB.run("UPDATE instruments SET status='Down' WHERE id=1");
    const first = ok('bookings.create', { title: 'First', date: '2026-07-01', start: '09:00', end: '10:00', instruments: [{ id: 2 }] }).id;
    assert.ok(first);
    const base = { title: 'B', date: '2026-07-01', start: '09:00', end: '10:00', projectId: 2, instruments: [{ id: 1 }] };
    refusedFirst('bookings.create', Object.assign({}, base, { instruments: [{ id: 1 }, { id: 2 }] }), 'conflict');
    refusedFirst('bookings.create', Object.assign({}, base, { staff: [{ id: ids.alice }] }), 'not-staff');
    refusedFirst('bookings.create', Object.assign({}, base, { groupOrg: 'No Such Lab' }), 'invalid-value');
    assert.equal(run('bookings.create', base).confirm.code, 'archived-project');
    const live = ok('bookings.create', { title: 'L', date: '2026-07-01', start: '11:00', end: '12:00' }).id;
    refusedFirst('bookings.update', { id: live, projectId: 2, instruments: [{ id: 1 }, { id: 2 }], start: '09:00', end: '10:00' }, 'conflict');
  });
  test('instruments: see commands-instruments.test.js (the supervisors are checked before the namesake)', () => {
    refusedFirst('instruments.update', { id: 1, name: 'prep b', supervisorIds: [ids.alice] }, 'not-staff');
  });
});

describe('bookings.update: a lab stored with a carriage return or a NUL byte keeps its spelling, its discount and its total (1.16.1, third review)', () => {
  // The HTML parser turns a carriage return in an <option> value into a line feed and a NUL into U+FFFD, so the Edit dialog used to find no
  // option for the stored lab and send "" (the app now selects the stored option by a mark and sends the stored text verbatim; see
  // test/browser/booking-leftovers.spec.js). The command's half: the exact echo of the stored text is no change.
  for (const text of ['BioLab\r', 'BioLab\r\n', 'BioLab\n', 'BioLab\0', '\tBioLab', 'BioLab ']) {
    test(`${JSON.stringify(text)}: an untouched save, a title edit, a note edit and an attendees edit change neither the lab, the percent nor the total`, () => {
      insert("INSERT INTO people (name, organization, type) VALUES ('Bio One', 'BioLab', 'Internal')");
      DB.setGroupDiscount(text, 6);
      const id = ok('bookings.create', { title: 'Old', date: '2027-03-01', start: '10:00', end: '12:00', instruments: [{ id: ids.scopeA }], groupOrg: 'BioLab' }).id;
      DB.run('UPDATE meetings SET group_org=?, group_discount_pct=6, total_cost=111.15 WHERE id=?', [text, id]);
      const before = row('meetings', id);
      const kept = () => { const m = row('meetings', id); return [m.group_org, m.group_discount_pct, m.total_cost, m.tier_id, m.tier_overhead_pct, m.category_staff_pct, m.subtotal]; };
      const base = [before.group_org, 6, 111.15, before.tier_id, before.tier_overhead_pct, before.category_staff_pct, before.subtotal];
      for (const edit of [{}, { title: 'Renamed' }, { note: 'a note' }, { attendeeIds: [ids.alice] }]) {
        ok('bookings.update', Object.assign({ id, groupOrg: before.group_org }, edit), { actor: 'ui', admin: false });
        assert.deepEqual(kept(), base, JSON.stringify(edit));
      }
      // the same edits with the lab left out, as the assistant sends them
      ok('bookings.update', { id, title: 'Again' }, { actor: 'ui', admin: false });
      assert.deepEqual(kept(), base);
    });
  }
});

describe('a stored text a dialog cannot hold comes back as stored (1.16.1, third review): the form echo', () => {
  // A carriage return becomes a line feed, a NUL becomes U+FFFD, in the control an Edit dialog shows it in; the untouched control sends that.
  test('a person\'s edit of the tags: the notes, with CR LF and a lone CR, are sent back as the text area holds them (line feeds) and are kept as stored', () => {
    const id = insert("INSERT INTO projects (code, title, status, notes) VALUES ('FE-1', 'Form Echo', 'Active', ?)", ['one\r\ntwo\rthree']);
    ok('projects.update', { id, notes: 'one\ntwo\nthree', tags: 'edited' }, { actor: 'ui' });
    assert.equal(row('projects', id).notes, 'one\r\ntwo\rthree');
    assert.equal(row('projects', id).tags, 'edited');
  });
  test('an edit that really changes the text is an edit, and the assistant never gets the allowance', async () => {
    const id = insert("INSERT INTO projects (code, title, status, notes) VALUES ('FE-2', 'Form Echo', 'Active', ?)", ['one\r\ntwo']);
    ok('projects.update', { id, notes: 'one\ntwo and more' }, { actor: 'ui' });
    assert.equal(row('projects', id).notes, 'one\ntwo and more');
    const other = insert("INSERT INTO projects (code, title, status, notes) VALUES ('FE-3', 'Form Echo 3', 'Active', ?)", ['one\r\ntwo']);
    const a = await Commands.runExternal('projects.update', { id: other, notes: 'one\ntwo' }, {}, { admin: false });
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.equal(row('projects', other).notes, 'one\ntwo', 'the assistant sends what it changes: the text it sent is stored');
  });
  test('a text area where a person deletes a line break is an edit (a one-line box and a text area drop line breaks on their own, so those are not echoes)', () => {
    const id = insert("INSERT INTO projects (code, title, status, notes) VALUES ('FE-4', 'Form Echo 4', 'Active', ?)", ['a\nb']);
    ok('projects.update', { id, notes: 'ab' }, { actor: 'ui' });
    assert.equal(row('projects', id).notes, 'ab');
  });
});

/* Third review of 1.16.1, finding 10: restoreFormEchoes compares a field with its OWN column of the record, never with another. The
   mutation "compare with any column" passed every test. Here the Authors column holds a line break the control would change (CR LF) and a
   character the cleaner replaces; the Note field arrives as the text the Authors control would send. It is another field, so it is NEW TEXT:
   cleaned and flagged, and it keeps the line feed it arrived with (the stored Authors text, restored into it, would bring the CR back). */
describe('a form echo is the field\'s OWN column and no other (1.16.1, third review)', () => {
  test('a field that arrives as the form text of a DIFFERENT column of the same record is not restored: it is cleaned and flagged as new text', () => {
    const authors = 'A. Cohen\u202E\r\nB. Levi';
    const id = insert("INSERT INTO project_outputs (project_id, type, title, authors, note) VALUES (1, 'publication', 'Form Echo Output', ?, '')", [authors]);
    const r = ok('outputs.update', { id, note: 'A. Cohen\u202E\nB. Levi' }, { actor: 'ui' });
    assert.equal(row('project_outputs', id).note, 'A. Cohen_\nB. Levi', 'cleaned, and with the line feed it arrived with');
    assert.deepEqual(r.hiddenCharacters, { count: 1, fields: ['note'] });
    // and the same text in the field it BELONGS to is the echo of the stored text: restored, not cleaned, not flagged
    const own = ok('outputs.update', { id, authors: 'A. Cohen\u202E\nB. Levi' }, { actor: 'ui' });
    assert.equal(row('project_outputs', id).authors, authors);
    assert.equal(own.hiddenCharacters, undefined);
  });
});
