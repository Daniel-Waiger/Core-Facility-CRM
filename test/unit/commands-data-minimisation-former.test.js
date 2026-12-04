/* commands-data-minimisation-former.test.js — a value a person USED to have is hidden like the one they have (owner's ruling D1).
 *
 * A note, a title or a change-history line may quote an address or a number the person no longer has. The index of what to hide is built from the people now
 * on record, from the table former_contacts (the values a person had before an edit changed or removed them, written by people.update and
 * dropped with a person who is deleted for good), and from what the change history shows was typed for a person, so a value is
 * covered whether it is current, former, and whether or not the history still holds it (the newest 2,000 lines are kept, a delete blanks its input, and a
 * line cut off at 4,000 characters is no longer JSON).
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands, freshCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs, installFileReaderStub } = require('./helpers/app-harness');
const { seedContacts } = require('./helpers/contact-data');

const NOW = new Date(2026, 5, 15, 12, 0, 0);
const ADMIN = { actor: 'ui', admin: true, now: NOW };
let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); DB.run('DELETE FROM former_contacts'); });    // the shared data holds a former value of its own: these tests count them

const H = '[hidden]';
const run = (name, input) => Commands.run(name, input, ADMIN);
const ext = (name, input) => Commands.runExternal(name, input, {}, { admin: false });
const former = () => DB.rows('SELECT person_id, kind, value FROM former_contacts ORDER BY id');

// Zed has all five, and each can be changed to another.
const OLD = { email: 'zed.old@old-example.org', mobile: '052-111 2222', workId: 'EMP-10001', orcid: '0000-0001-1111-1111', otherId: 'PASS-AB123' };
const NEW = { email: 'zed.new@new-example.org', mobile: '052-333 4444', workId: 'EMP-20002', orcid: '0000-0002-2222-2222', otherId: 'PASS-CD456' };
const COLUMN = { email: 'email', mobile: 'mobile', workId: 'work_id', orcid: 'orcid', otherId: 'other_id' };
const make = () => { const r = run('people.create', Object.assign({ name: 'Zed Zeta' }, OLD)); assert.equal(r.ok, true, JSON.stringify(r)); return r.id; };

// What a note could say about Zed: every old value, in the ways a person writes them.
const NOTE = 'Old: zed.old@old-example.org / 052 111 2222 / EMP 10001 / 0000.0001.1111.1111 / PASS-AB123. New: zed.new@new-example.org / 052-333-4444 / EMP-20002.';
const read = async () => {
  DB.run('UPDATE projects SET notes=?, title=? WHERE id=1', [NOTE, 'Call zed.old@old-example.org']);
  DB.run('UPDATE meetings SET note=? WHERE id=1', [NOTE]);
  const p = (await ext('projects.get', { id: 1 })).data.project;
  const b = (await ext('bookings.get', { id: 1 })).data.note;
  const f = (await ext('projects.find', {})).data.items[0].title;
  return { notes: p.notes, booking: b, title: f };
};
// Every way the note above writes a value the person has or had, by field: what must not be read from it. A NEW value that is not yet
// on record (its field was not changed) is just text.
const SPELLED = {
  email: [[OLD.email], [NEW.email]],
  mobile: [[OLD.mobile, '052 111 2222'], [NEW.mobile, '052-333-4444']],
  workId: [[OLD.workId, 'EMP 10001'], [NEW.workId]],
  orcid: [[OLD.orcid, '0000.0001.1111.1111'], [NEW.orcid]],
  otherId: [[OLD.otherId], [NEW.otherId]]
};
const quoted = (text, changed) => Object.keys(SPELLED).flatMap((f) => SPELLED[f][0].concat(changed.includes(f) ? SPELLED[f][1] : [])).filter((v) => text.includes(v));

describe('after a person\'s value changes, the old one is hidden as the new one is', () => {
  for (const field of Object.keys(OLD)) {
    test(`${field}: changed to another value`, async () => {
      const id = make();
      const before = await read();
      assert.deepEqual(quoted(before.notes + before.booking + before.title, []), [], 'what the person has is hidden from the start');
      const r = run('people.update', { id, [field]: NEW[field] });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(former(), [{ person_id: id, kind: COLUMN[field], value: OLD[field] }]);
      const after = await read();
      assert.deepEqual(quoted(after.notes + after.booking + after.title, [field]), [], `${field}: ${JSON.stringify(after)}`);
      assert.ok(after.notes.includes(H));
    });

    test(`${field}: removed (the person keeps another identifier)`, async () => {
      const id = make();
      const r = run('people.update', { id, [field]: '' });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(former(), [{ person_id: id, kind: COLUMN[field], value: OLD[field] }]);
      const after = await read();
      assert.deepEqual(quoted(after.notes + after.booking + after.title, []), []);
    });
  }

  test('all five changed at once, then changed again: every value there has been is hidden, and nothing is recorded twice', async () => {
    const id = make();
    assert.equal(run('people.update', { id, email: NEW.email, mobile: NEW.mobile, workId: NEW.workId, orcid: NEW.orcid, otherId: NEW.otherId }).ok, true);
    assert.equal(run('people.update', { id, email: 'zed.third@third-example.org' }).ok, true);
    assert.equal(run('people.update', { id, email: NEW.email }).ok, true);
    assert.equal(run('people.update', { id, email: NEW.email }).ok, true, 'a save that changes nothing');
    assert.deepEqual(former().map((r) => r.value).sort(), [OLD.email, OLD.mobile, OLD.workId, OLD.orcid, OLD.otherId, NEW.email, 'zed.third@third-example.org'].sort());
    DB.run('UPDATE projects SET notes=? WHERE id=1', ['quoted zed.third@third-example.org and zed.old@old-example.org']);
    assert.equal((await ext('projects.get', { id: 1 })).data.project.notes, `quoted ${H} and ${H}`);
  });

  test('the change history\'s own lines are hidden too: a summary that quotes the old address, and the input of the edit (by key and by value)', async () => {
    const id = make();
    run('people.update', { id, email: NEW.email });
    DB.run("INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES ('2026-06-03T08:00:00.000Z','ui','bookings.create','meetings',1,'Booked for zed.old@old-example.org','{}')");
    const res = await ext('changes.list', { includeInput: true });
    const text = JSON.stringify(res);
    Object.values(OLD).concat(Object.values(NEW)).forEach((v) => assert.ok(!text.includes(v), `${v} in ${text.slice(0, 300)}`));
    assert.ok(res.data.items.some((c) => c.summary === `Booked for ${H}`));
    const update = res.data.items.find((c) => c.command === 'people.update');
    assert.equal(update.input.email, H);
  });

  test('a value that stays, or is only written another way, is not a former value', async () => {
    const id = make();
    assert.equal(run('people.update', { id, name: 'Zed Z. Zeta', note: 'x' }).ok, true);
    assert.equal(run('people.update', { id, mobile: '052 111 2222', email: 'ZED.OLD@old-example.org', orcid: '0000000111111111' }).ok, true);
    assert.deepEqual(former(), []);
  });

  test('a refused edit keeps no former value, and a dry run keeps none', async () => {
    const id = make();
    assert.equal(run('people.update', { id, email: '', mobile: '', workId: '', orcid: '', otherId: '' }).ok, false, 'the last identifier cannot go');
    assert.deepEqual(former(), []);
    const dry = Commands.run('people.update', { id, email: NEW.email }, Object.assign({ dryRun: true }, ADMIN));
    assert.equal(dry.ok, true);
    assert.deepEqual(former(), []);
  });

  test('the table is the lasting record: with the whole change history gone, the old value is still hidden', async () => {
    const id = make();
    run('people.update', { id, email: NEW.email, mobile: NEW.mobile });
    DB.run('DELETE FROM change_log');
    const after = await read();
    assert.deepEqual(quoted(after.notes + after.booking + after.title, ['email', 'mobile']), []);
  });

  test('a database from before the table: the change history still covers what was typed for a person (create, update, a new PI)', async () => {
    const id = make();
    run('people.update', { id, email: NEW.email });
    DB.run('DELETE FROM former_contacts');
    const after = await read();
    assert.deepEqual(quoted(after.notes + after.booking + after.title, ['email']), [], 'the create line holds the old values');
    // A new PI made with a project: the step is logged as a people command, the project line holds the newPi object.
    DB.run('DELETE FROM change_log');
    DB.run("INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES ('2026-06-03T08:00:00.000Z','ui','projects.create','projects',9,'Project created',?)",
      [JSON.stringify({ title: 'P', newPi: { firstName: 'N', lastName: 'P', email: 'new.pi@pi-example.org', workId: 'PI-77001' } })]);
    DB.run('UPDATE projects SET notes=? WHERE id=1', ['mail new.pi@pi-example.org badge PI 77001']);
    assert.equal((await ext('projects.get', { id: 1 })).data.project.notes, `mail ${H} badge ${H}`);
  });

  test('a line cut off at 4,000 characters is no longer JSON: the values in it are hidden by key and by value', async () => {
    const long = JSON.stringify({ name: 'Cut Cora', note: 'n'.repeat(3900), email: 'cora.cut@cut-example.org', mobile: '052-444 5555' });
    DB.run("INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES ('2026-06-03T08:00:00.000Z','ui','people.create','people',9,'Registered Cora',?)", [long.slice(0, 4000) + '…']);
    DB.run("INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES ('2026-06-04T08:00:00.000Z','ui','people.update','people',9,'Person updated',?)",
      ['{"name":"Cut Cora","email":"cora.second@cut-example.org","orcid":"0000-0004-9999-12']);
    const res = await ext('changes.list', { includeInput: true });
    const inputs = res.data.items.map((c) => c.input).filter((i) => typeof i === 'string');
    assert.equal(inputs.length, 3, 'the seed row, and these two');
    const half = inputs.find((i) => i.startsWith('{"name":"Cut Cora","email"'));
    assert.equal(half, `{"name":"Cut Cora","email":"${H}","orcid":"${H}`, 'a value cut off in the middle is hidden by its key');
    const cut = inputs.find((i) => i.includes('Cut Cora') && i.length > 3000);
    assert.ok(!cut.includes('cora.cut@cut-example.org') && !cut.includes('052-444 5555'), 'the complete pairs are hidden');
    DB.run('UPDATE projects SET notes=? WHERE id=1', ['write cora.cut@cut-example.org or 052 444 5555 or cora.second@cut-example.org']);
    assert.equal((await ext('projects.get', { id: 1 })).data.project.notes, `write ${H} or ${H} or ${H}`);
  });
});

describe('what happens to the former values', () => {
  test('retiring a person keeps them; deleting one for good removes them (they are forgotten, as their change lines are)', async () => {
    const id = make();
    run('people.update', { id, email: NEW.email });
    assert.equal(former().length, 1);
    const retired = Commands.run('people.retire', { id }, Object.assign({ confirmed: ['delete', 'retire'] }, ADMIN));
    assert.equal(retired.ok, true, JSON.stringify(retired));
    assert.equal(retired.data.outcome, 'deleted', 'nobody refers to this person');
    assert.deepEqual(former(), []);
    DB.run('UPDATE projects SET notes=? WHERE id=1', ['was zed.old@old-example.org']);
    assert.equal((await ext('projects.get', { id: 1 })).data.project.notes, 'was zed.old@old-example.org', 'a person who was deleted is not on record, so their address is not hidden');
  });

  test('a person with history is retired, and the values stay', async () => {
    const id = make();
    run('people.update', { id, email: NEW.email });
    DB.run('INSERT INTO project_people (project_id,person_id,role) VALUES (1,?,?)', [id, 'PhD']);
    const retired = Commands.run('people.retire', { id }, Object.assign({ confirmed: ['retire'] }, ADMIN));
    assert.equal(retired.data.outcome, 'retired');
    assert.equal(former().length, 1);
  });

  test('Clear All Data empties the table', async () => {
    const id = make();
    run('people.update', { id, email: NEW.email });
    assert.equal(former().length, 1);
    await DB.clearAllData();
    assert.deepEqual(former(), []);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM sqlite_sequence WHERE name=?', ['former_contacts']).c, 0);
  });

  test('the table holds at most the newest 5,000', async () => {
    const id = make();
    DB.transaction(() => { for (let i = 0; i < 5100; i++) DB.run("INSERT INTO former_contacts (person_id,kind,value,at) VALUES (?,?,?,?)", [id, 'work_id', `OLD-${100000 + i}`, 'x']); });
    run('people.update', { id, email: NEW.email });
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM former_contacts').c, 5000);
    assert.ok(former().some((r) => r.value === OLD.email), 'the newest is kept');
  });

  test('no command returns it, and the lookups of the assistant say nothing of it', async () => {
    const id = make();
    run('people.update', { id, email: NEW.email });
    for (const name of ['people.get', 'people.find', 'changes.list']) {
      const res = await ext(name, name === 'people.get' ? { id } : { includeInput: name === 'changes.list' });
      assert.ok(!JSON.stringify(res).includes(OLD.email), name);
      assert.ok(!JSON.stringify(res).includes('former'), name);
    }
  });
});

describe('a backup carries it, a restore brings it back', () => {
  test('the table is part of the backup file (it is in the database bytes) and of a restore', async () => {
    const app = await freshCommands();
    installFileReaderStub();
    const { DB: db, Commands: cmds } = app;
    cmds.run('people.create', Object.assign({ name: 'Zed Zeta' }, OLD), ADMIN);
    cmds.run('people.update', { id: 1, email: NEW.email }, ADMIN);
    const backup = await db.buildBackup();
    db.run('DELETE FROM former_contacts');
    assert.equal(db.rows('SELECT * FROM former_contacts').length, 0);
    await db.restoreBackup(backup);
    assert.deepEqual(db.rows('SELECT kind, value FROM former_contacts'), [{ kind: 'email', value: OLD.email }]);
  });

  test('a backup from before the table restores into a database that has it (the migration adds it)', async () => {
    const app = await freshCommands();
    installFileReaderStub();
    const { DB: db } = app;
    db.run('DROP TABLE former_contacts');
    const backup = await db.buildBackup();
    await db.restoreBackup(backup);
    assert.deepEqual(db.rows('SELECT * FROM former_contacts'), []);
  });
});
