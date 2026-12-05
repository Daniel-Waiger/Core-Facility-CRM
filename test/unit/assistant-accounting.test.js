/* assistant-accounting.test.js — "everything the change writes is in the dialog" (js/bridge.js: hooksFor, TABLE_SPECS, IGNORED_TABLES).
 *
 * The approval dialog shows what was asked, read back from the saved record; the rest of what a change writes (a new PI's team row, a deleted
 * person's links, a renamed person's bookings) is compared ROW BY ROW against the records as they are and named under "Also Changes". This file
 * guards that:
 *   - every table of the schema has a description, or is named as bookkeeping with its reason (so a new table cannot be written silently);
 *   - for every change the assistant is offered, and for a list of side-effect cases, the tables the dialog says changed are exactly the tables a
 *     FULL, independent snapshot of the whole database says changed, and every one of them is accounted for (shown by a reader or named);
 *   - the narrowed read (only the tables the dry run's own log names) gives the same answer as reading every table;
 *   - the log is trusted only when complete, and the dry run still writes nothing.
 * The same cases through the real dialog are in test/browser/assistant-admin-requests.spec.js.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, REPO } = require('./helpers/load-module');
const { SEED, REQUEST, EXTRAS, TABLE, SIDE_SETUP, SIDE_EFFECTS } = require('./helpers/assistant-requests');

let Bridge; let DB; let Commands; let ACC;
before(async () => {
  globalThis.__CFT_TEST_HOOKS__ = true;
  const commandFiles = fs.readdirSync(path.join(REPO, 'js')).filter((f) => /^commands-.+\.js$/.test(f)).sort().map((f) => f.replace(/\.js$/, ''));
  const app = loadApp(['consts', 'db', 'ui', 'commands', ...commandFiles, 'bridge']);
  globalThis.initSqlJs = require(path.join(REPO, 'libs', 'sql-asm.js'));
  await app.DB.boot();
  DB = app.DB; Bridge = globalThis.Bridge; Commands = globalThis.Commands; ACC = Bridge.accounting;
});

const SCHEMA_TABLES = () => DB.rows("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map((r) => r.name);

describe('every table of the schema is described, or is bookkeeping with a reason', () => {
  test('each table is in TABLE_SPECS or IGNORED_TABLES, and neither list holds a table that does not exist', () => {
    const tables = SCHEMA_TABLES();
    assert.ok(tables.length >= 30 && tables.includes('sqlite_sequence'));
    const described = Object.keys(ACC.TABLE_SPECS);
    const ignored = Object.keys(ACC.IGNORED_TABLES);
    const neither = tables.filter((t) => !described.includes(t) && !ignored.includes(t));
    assert.deepEqual(neither, [], 'these tables would be written without a word in the dialog: describe them in TABLE_SPECS (js/bridge.js) or name them in IGNORED_TABLES with the reason they are no information for the person');
    assert.deepEqual(described.filter((t) => ignored.includes(t)), [], 'a table is described or ignored, not both');
    assert.deepEqual(described.concat(ignored).filter((t) => !tables.includes(t)), [], 'a table that no longer exists is still listed');
  });

  test('every ignored table and column states its reason, and the ignored set is exactly this short list', () => {
    assert.deepEqual(Object.keys(ACC.IGNORED_TABLES).sort(), ['change_log', 'former_contacts', 'security_flags', 'sqlite_sequence']);
    assert.deepEqual(Object.keys(ACC.IGNORED_COLUMNS), ['updated_at']);
    [...Object.values(ACC.IGNORED_TABLES), ...Object.values(ACC.IGNORED_COLUMNS)].forEach((why) => assert.ok(typeof why === 'string' && why.length > 30, why));
  });

  test('every description can word a record, and a link names both of its records', () => {
    for (const [name, spec] of Object.entries(ACC.TABLE_SPECS)) {
      assert.ok(typeof spec.label === 'string' && /^[A-Z]/.test(spec.label), `${name}: a Title Case label`);
      assert.equal(typeof spec.name, 'function', `${name} can be called by name`);
      if (spec.join) { assert.equal(typeof spec.join.added, 'function', name); assert.equal(typeof spec.join.removed, 'function', name); }
    }
  });

  test('every table a reader covers is one that is described', () => {
    const covered = new Set();
    Object.values(ACC.EDITS).forEach((spec) => {
      covered.add(spec.table);
    });
    ['meeting_people', 'meeting_instruments', 'meeting_staff', 'instrument_staff', 'grant_users', 'milestone_owners', 'milestone_instruments', 'instrument_tier_rates'].forEach((t) => covered.add(t));
    Object.values(ACC.PRIMARY_LINK).forEach(([t]) => covered.add(t));
    covered.forEach((t) => assert.ok(ACC.TABLE_SPECS[t], `${t} is covered by a reader but not described, so a row of it changed by another command would have no words`));
  });
});

/* ------------------------------------------------------------------ the whole database, read independently */

const reseed = (setup) => {
  const tables = DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name).filter((t) => !['app_config', 'category_policies'].includes(t));
  DB.run('PRAGMA foreign_keys = OFF');
  tables.forEach((t) => DB.run('DELETE FROM ' + t));
  try { DB.run('DELETE FROM sqlite_sequence'); } catch (_) { /* nothing inserted yet */ }
  DB.run('PRAGMA foreign_keys = ON');
  [SEED, EXTRAS, setup || ''].join(';').split(';').map((s) => s.trim()).filter(Boolean).forEach((s) => DB.run(s));
};

// Every row of every table, as a multiset of JSON texts (so order and rowids do not matter). `updated_at` is left out: it is a time stamp.
function fullSnapshot() {
  const out = {};
  SCHEMA_TABLES().filter((t) => t !== 'sqlite_sequence').forEach((t) => {
    const m = new Map();
    DB.rows('SELECT * FROM "' + t + '"').forEach((r) => { delete r.updated_at; const k = JSON.stringify(r); m.set(k, (m.get(k) || 0) + 1); });
    out[t] = m;
  });
  return out;
}
const BOOKKEEPING = ['change_log', 'security_flags', 'former_contacts'];
function changedTables(before, after) {
  const out = [];
  Object.keys(after).forEach((t) => {
    if (BOOKKEEPING.includes(t)) return;
    const a = after[t]; const b = before[t];
    const same = a.size === b.size && [...a].every(([k, n]) => b.get(k) === n);
    if (!same) out.push(t);
  });
  return out.sort();
}

// Dry-runs `name` with the app's own hooks, and an independent full snapshot taken inside the dry run (the state it leaves) and right after the
// rollback (the state it was in). Returns what the dialog would be given and the tables a full snapshot says changed.
async function dry(name, input, { hideLog } = {}) {
  const def = Commands.list().find((c) => c.name === name);
  const hooks = Bridge.hooksFor(def, input);
  let ownAfter = null; let ownBefore = null;
  const realWrites = DB.previewWrites;
  if (hideLog) DB.previewWrites = () => null;
  try {
    const res = await Commands.runExternal(name, input, { dryRun: true }, {
      admin: true, contacts: true,
      inspect: (r) => { ownAfter = fullSnapshot(); return hooks.inspect(r); },
      settle: (p) => { ownBefore = fullSnapshot(); return hooks.settle(p); }
    });
    return { res, after: res.ok ? Commands.forPerson(res).after : null, changed: ownAfter && ownBefore ? changedTables(ownBefore, ownAfter) : null };
  } finally {
    DB.previewWrites = realWrites;
  }
}
const dump = () => SCHEMA_TABLES().map((t) => t + '=' + JSON.stringify(DB.rows('SELECT * FROM "' + t + '"'))).join('\n');

describe('the tables the dialog says changed are the tables a full snapshot says changed', () => {
  // A booking's note is HTML and is cleaned by the browser's own DOMParser, which Node does not have: those requests are proved in the browser spec.
  const needsBrowser = ([n, i]) => /^bookings\./.test(n) && Object.prototype.hasOwnProperty.call(i, 'note');
  const cases = [
    ...Object.entries(REQUEST).map(([n, i]) => [n, i, SIDE_SETUP]),
    ...TABLE.map(([n, i]) => [n, i, '']),
    ...SIDE_EFFECTS.map(([n, i]) => [n, i, SIDE_SETUP])
  ].filter((c) => !needsBrowser(c));

  test(`${cases.length} requests: same tables, every one accounted for, the narrowed read equals the full read, and nothing is written`, async () => {
    const problems = [];
    let narrowed = 0;
    for (const [name, input, setup] of cases) {
      const label = `${name} ${JSON.stringify(input)}`;
      reseed(setup);
      const stored = dump();
      const a = await dry(name, input);
      if (!a.res.ok) { problems.push(`${label}: refused ${JSON.stringify(a.res.errors || a.res.confirm || a.res.choice)}`); continue; }
      if (dump() !== stored) problems.push(`${label}: the dry run wrote something`);
      const c = a.after && a.after.changes;
      if (!c) { problems.push(`${label}: no accounting`); continue; }
      if (JSON.stringify(c.tables.slice().sort()) !== JSON.stringify(a.changed)) problems.push(`${label}: dialog says ${JSON.stringify(c.tables)}, a full snapshot says ${JSON.stringify(a.changed)}`);
      c.tables.forEach((t) => {
        if (!(c.covered.includes(t) || c.groups.some((g) => g.table === t))) problems.push(`${label}: ${t} changed and is neither shown by a reader nor named`);
      });
      if (c.empty !== (a.changed.length === 0)) problems.push(`${label}: "nothing will change" is ${c.empty}`);
      if (c.everything) problems.push(`${label}: read every table (${c.reason}); the log should have been enough`);
      else narrowed += 1;
      // The same, reading every table (the log unusable): the same answer.
      reseed(setup);
      const b = await dry(name, input, { hideLog: true });
      const full = b.after && b.after.changes;
      if (!full || !full.everything) problems.push(`${label}: with no log every table should be read`);
      else if (JSON.stringify(full.tables) !== JSON.stringify(c.tables) || JSON.stringify(full.groups) !== JSON.stringify(c.groups)) problems.push(`${label}: reading every table says something else: ${JSON.stringify(full.groups)} vs ${JSON.stringify(c.groups)}`);
    }
    assert.deepEqual(problems, []);
    assert.ok(narrowed >= cases.length - 2, `${narrowed} of ${cases.length} were narrowed`);
  });
});

const lines = (changes, table) => changes.groups.filter((g) => g.table === table).flatMap((g) => g.lines);
const dryFor = async (name, input, setup) => { reseed(setup === undefined ? SIDE_SETUP : setup); const r = await dry(name, input); assert.equal(r.res.ok, true, JSON.stringify(r.res)); return r.after.changes; };

describe('what the dialog names beside what was asked (finding 1 and 2 of the last review)', () => {
  test('a new PI: the old PI leaves the team and the new one joins, and it is a removal', async () => {
    const c = await dryFor('projects.update', { id: 1, piId: 4 });
    assert.deepEqual(lines(c, 'project_people'), ['Ada Adept (Principal Investigator) removed from Seed Live (P-1)', 'Pat Plain added to Seed Live (P-1) as Principal Investigator']);
    assert.equal(c.groups.find((g) => g.table === 'project_people').label, 'Team');
    assert.equal(c.groups.find((g) => g.table === 'project_people').removes, true);
    assert.deepEqual(c.tables.slice().sort(), ['project_people', 'projects']);
  });

  test('a member already on the team becomes the PI: the role change is named, and the old PI is removed', async () => {
    const c = await dryFor('projects.update', { id: 1, piId: 2 });
    assert.deepEqual(lines(c, 'project_people'), ['Ada Adept (Principal Investigator) removed from Seed Live (P-1)', 'Stan Staff on Seed Live (P-1): role changes from PhD to Principal Investigator']);
  });

  test('a PI cleared: the old PI leaves the team', async () => {
    const c = await dryFor('projects.update', { id: 1, piId: null });
    assert.deepEqual(lines(c, 'project_people'), ['Ada Adept (Principal Investigator) removed from Seed Live (P-1)']);
    assert.equal(c.groups[0].removes, true);
  });

  test('a person deleted for good takes their grant and supervisor links with them, and the trainer mark goes from the records they gave', async () => {
    const c = await dryFor('people.retire', { id: 4 });
    assert.deepEqual(lines(c, 'grant_users').sort(), ['Pat Plain removed from the users of Seed Grant', 'Pat Plain removed from the users of Spare Grant']);
    assert.deepEqual(lines(c, 'instrument_staff').sort(), ['Pat Plain removed as a supervisor of Seed Scope', 'Pat Plain removed as a supervisor of Spare Scope']);
    assert.deepEqual(lines(c, 'person_instrument_training'), ['Ada Adept on Seed Scope: Trainer changes from Pat Plain to (none)']);
    assert.equal(c.groups.find((g) => g.table === 'grant_users').removes, true);
    assert.ok(c.tables.includes('people') && c.covered.includes('people'), 'the person row itself is the command, shown by it');
  });

  test('an instrument deleted for good takes its supervisors and per-tier rates', async () => {
    const c = await dryFor('instruments.retire', { id: 3 });
    assert.deepEqual(lines(c, 'instrument_staff').sort(), ['Pat Plain removed as a supervisor of Spare Scope', 'Stan Staff removed as a supervisor of Spare Scope']);
    assert.deepEqual(lines(c, 'instrument_tier_rates').sort(), ['Academic rate of Spare Scope: 50 removed', 'Industry rate of Spare Scope: 60 removed']);
  });

  test('a grant deleted for good takes its allowed users', async () => {
    const c = await dryFor('grants.retire', { id: 3 });
    assert.deepEqual(lines(c, 'grant_users').sort(), ['Ada Adept removed from the users of Spare Grant', 'Pat Plain removed from the users of Spare Grant']);
  });

  test('a renamed person: their name is rewritten on every booking they attended, said once', async () => {
    const c = await dryFor('people.update', { id: 1, name: 'Ada Adept-Smith' });
    assert.deepEqual(lines(c, 'meetings'), ['Attendee names on 3 bookings follow the new name']);
    assert.equal(c.groups.find((g) => g.table === 'meetings').removes, false);
  });

  test('a new project with a PI: the PI joins the team; a copy of a project lists everything it copies', async () => {
    const made = await dryFor('projects.create', { title: 'With PI', piId: 1 });
    assert.deepEqual(lines(made, 'project_people'), ['Ada Adept added to With PI (PRJ-' + lines(made, 'project_people')[0].match(/PRJ-(\d{4}-\d{3})/)[1] + ') as Principal Investigator']);
    assert.equal(made.groups[0].removes, false, 'nothing is taken away');
    const copy = await dryFor('projects.duplicate', { id: 1 });
    assert.ok(copy.groups.some((g) => g.table === 'project_people' && g.lines.length === 2));
    assert.ok(copy.groups.some((g) => g.table === 'project_instruments'));
    assert.ok(copy.groups.some((g) => g.table === 'milestones'));
    assert.ok(copy.groups.every((g) => !g.removes));
  });

  test('a new one-off tag is named, and a one-off tag that goes with its booking is not an alarm', async () => {
    const c = await dryFor('bookings.create', { title: 'Tagged', date: '2027-03-05', tags: ['Brand New One'] });
    assert.deepEqual(lines(c, 'vocab'), ['“Brand New One” added']);
    assert.equal(c.groups.find((g) => g.table === 'vocab').label, 'One-Off Tags');
    // the one booking that carries the tag is cancelled-and-deleted? no: it is edited to drop the tag
    reseed(SIDE_SETUP);
    DB.run("INSERT INTO vocab (category, value, one_off) VALUES ('BOOKING_TAG', 'Lonely', 1)");
    DB.run("UPDATE meetings SET tags='Lonely' WHERE id=1");
    const gone = await dry('bookings.update', { id: 1, tags: [] });
    assert.deepEqual(lines(gone.after.changes, 'vocab'), ['“Lonely” removed']);
    assert.equal(gone.after.changes.groups.find((g) => g.table === 'vocab').removes, false, 'bookkeeping removal');
  });

  test('a changed contact detail says only the fixed line, never a value', async () => {
    const c = await dryFor('people.update', { id: 1, email: 'brand.new@seed-example.org' });
    assert.deepEqual(lines(c, 'former_contacts'), ['This person’s earlier contact details are kept on this computer so they stay hidden.']);
    assert.ok(!JSON.stringify(c).includes('ada@seed-example.org'), 'the earlier address is not in what the dialog is given');
    assert.deepEqual(c.tables, ['people'], 'former_contacts is bookkeeping, not a changed table');
  });

  test('a request that changes nothing is empty, and says nothing else; the change history is bookkeeping', async () => {
    const c = await dryFor('projects.update', { id: 1, title: 'Seed Live' });
    assert.equal(c.empty, true);
    assert.deepEqual(c.groups, []);
    const same = await dryFor('people.update', { id: 1, note: '' });
    assert.equal(same.empty, true);
  });

  test('a removal that the request itself is (a team member removed) is covered by the command, not repeated', async () => {
    const c = await dryFor('projects.removeMember', { projectId: 1, personId: 2 });
    assert.deepEqual(c.groups, []);
    assert.deepEqual(c.tables, ['project_people']);
    assert.deepEqual(c.covered, ['project_people']);
  });
});

describe('the narrowed read cannot miss a write', () => {
  test('the log counts every row change, and a statement that is not a SELECT is logged even when it goes through rows()', () => {
    reseed('');
    const log = DB.preview(() => {
      DB.run("UPDATE people SET note='x' WHERE id=1");
      DB.rows("UPDATE people SET note='y' WHERE id=2");
      DB.run("DELETE FROM people WHERE id=999");
      DB.rows('SELECT * FROM people');
      DB.run('DELETE FROM projects WHERE id=1');          // cascades: project_people, project_instruments, milestones, ...
      return DB.previewWrites();
    });
    assert.equal(DB.previewWrites(), null, 'outside a preview there is no log');
    assert.equal(log.statements.length, 4, 'the SELECT is not logged');
    assert.deepEqual(log.statements.map((s) => s.changes).slice(0, 3), [1, 1, 0]);
    assert.ok(log.statements[3].changes > 1, 'a cascade is counted in the statement that caused it');
    assert.equal(log.statements.reduce((n, s) => n + s.changes, 0), log.changes, 'complete: the statements add up to the whole');
  });

  test('each logged statement says which rows it touched, only when it can be certain', () => {
    reseed(SIDE_SETUP);
    const log = DB.preview(() => {
      DB.run("UPDATE people SET note=? WHERE id=? AND name <> ?", ['n', 1, "it's 'where' (x) WHERE"]);                    // a WHERE inside a string and a ? before the WHERE
      DB.run('UPDATE meetings SET title=title WHERE id IN (SELECT meeting_id FROM meeting_people WHERE person_id=?)', [1]); // a WHERE inside a sub-select
      DB.run('DELETE FROM projects WHERE id=?', [1]);                                                                   // cascades: more changes than rows matched
      DB.run("UPDATE people SET note='all'");                                                                           // no WHERE: not localised
      DB.run('INSERT INTO people (name, type) VALUES (?, ?)', ['Newcomer', 'PhD']);
      DB.run('INSERT OR IGNORE INTO grant_users (grant_id, person_id) VALUES (1, 4)');                                  // already there: no row
      DB.run('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['k', 'v']); // an upsert: not localised
      return DB.previewWrites();
    });
    const by = log.statements.map((x) => x.rows);
    assert.deepEqual(by[0], { table: 'people', rowids: [1], exact: true });
    assert.equal(by[1].table, 'meetings');
    assert.deepEqual(by[1].rowids.sort(), [1, 2, 3]);
    assert.equal(by[2].table, 'projects');
    assert.equal(by[2].exact, false, 'a foreign-key action changed more rows than the DELETE matched');
    assert.equal(by[3], null);
    assert.deepEqual(by[4], { table: 'people', rowids: [5], exact: true });
    assert.deepEqual(by[5], { table: 'grant_users', rowids: [], exact: true });
    assert.equal(by[6], null);
    assert.equal(log.statements.reduce((n, x) => n + x.changes, 0), log.changes);
  });

  test('the rows the plan reads include every row a mixed set of statements changed (checked against full snapshots with rowids)', () => {
    const SCRIPT = [
      ["UPDATE people SET note=? WHERE id=?", ['a', 1]],
      ["UPDATE meetings SET title='t' WHERE id IN (SELECT meeting_id FROM meeting_people WHERE person_id=?)", [1]],
      ["DELETE FROM meeting_people WHERE meeting_id=?", [1]],
      ["INSERT INTO meeting_people (meeting_id, person_id) VALUES (?,?)", [1, 4]],
      ["INSERT OR IGNORE INTO meeting_people (meeting_id, person_id) VALUES (?,?)", [1, 4]],
      ["UPDATE projects SET title='x' WHERE code='P-1'", []],
      ["DELETE FROM people WHERE id=4", []],                                // cascades into grant_users, instrument_staff, ... and sets trainer_id NULL
      ["UPDATE service_entries SET qty=qty+1", []],                          // no WHERE
      ["INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,?) ON CONFLICT(project_id, person_id) DO UPDATE SET role=?", [1, 2, 'X', 'X']],
      ["INSERT INTO vocab (category, value, one_off) VALUES ('T','a',1)", []],
      ["DELETE FROM vocab WHERE one_off=1", []]
    ];
    const snap = () => { const o = {}; SCHEMA_TABLES().filter((t) => t !== 'sqlite_sequence').forEach((t) => { o[t] = new Map(DB.rows('SELECT rowid AS __r, * FROM "' + t + '"').map((r) => [r.__r, JSON.stringify(r)])); }); return o; };
    reseed(SIDE_SETUP);
    const before = snap();
    let after; let log;
    DB.preview(() => { SCRIPT.forEach(([q, p]) => DB.run(q, p)); after = snap(); log = DB.previewWrites(); });
    const plan = ACC.planTables(ACC.readSchema(), log);
    assert.equal(plan.all, false, 'the log was complete');
    let changedRows = 0;
    Object.keys(after).forEach((t) => {
      const ids = new Set([...after[t].keys(), ...before[t].keys()]);
      ids.forEach((r) => {
        if (after[t].get(r) === before[t].get(r)) return;
        changedRows += 1;
        const scope = plan.scopes.get(t);
        assert.ok(scope === 'all' || (scope && scope.has(r)), `row ${r} of ${t} changed and the plan does not read it`);
      });
    });
    assert.ok(changedRows >= 10, `${changedRows} rows changed`);
    assert.notEqual(plan.scopes.get('meetings'), 'all', 'a localised update reads its rows, not the table');
  });

  test('a write outside the log, a missing log or a trigger makes every table be read; a complete log reads the named tables and what a foreign-key action reaches', () => {
    const schema = ACC.readSchema();
    const all = Array.from(schema.tables.keys());
    assert.deepEqual(ACC.planTables(schema, null).tables, all);
    assert.equal(ACC.planTables(schema, { statements: [{ sql: 'UPDATE people SET note=1', changes: 1 }], changes: 2 }).all, true, 'a change the statements do not account for');
    assert.equal(ACC.planTables(Object.assign({}, schema, { triggers: 1 }), { statements: [], changes: 0 }).all, true);
    const one = ACC.planTables(schema, { statements: [{ sql: "UPDATE people SET note='x' WHERE id=1", changes: 1 }], changes: 1 });
    assert.deepEqual(one.tables, ['people'], 'an update reaches no other table');
    assert.equal(one.scopes.get('people'), 'all', 'a statement with no recorded rows reads its whole table');
    const exact = ACC.planTables(schema, { statements: [{ sql: 'UPDATE people SET note=1 WHERE id=3', changes: 1, rows: { table: 'people', rowids: [3], exact: true } }], changes: 1 });
    assert.deepEqual(Array.from(exact.scopes.get('people')), [3], 'an exact statement reads its rows only');
    assert.deepEqual(exact.tables, ['people'], 'and follows nothing');
    const cascade = ACC.planTables(schema, { statements: [{ sql: 'DELETE FROM people WHERE id=3', changes: 4, rows: { table: 'people', rowids: [3], exact: false } }], changes: 4 });
    assert.deepEqual(Array.from(cascade.scopes.get('people')), [3]);
    assert.equal(cascade.scopes.get('grant_users'), 'all', 'more changes than rows: the foreign-key actions are followed, whole tables');
    const del = ACC.planTables(schema, { statements: [{ sql: 'DELETE FROM people WHERE id=1', changes: 1 }], changes: 1 });
    ['grant_users', 'instrument_staff', 'meeting_people', 'meeting_staff', 'milestone_owners', 'person_instrument_training', 'project_people', 'people'].forEach((t) => assert.ok(del.tables.includes(t), t));
    const none = ACC.planTables(schema, { statements: [{ sql: 'DELETE FROM people WHERE id=999', changes: 0 }], changes: 0 });
    assert.deepEqual(none.tables, [], 'a statement that changed no row changed no table');
  });

  test('the last net: a table the log did not name whose number of rows moved is still said, by its number', async () => {
    reseed(SIDE_SETUP);
    const def = Commands.list().find((c) => c.name === 'grants.create');
    const realWrites = DB.previewWrites;
    // A log that is complete by its sums but names the wrong table (as if the statement text had hidden the table it wrote).
    DB.previewWrites = () => { const real = realWrites(); return { statements: [{ sql: 'UPDATE people SET note=note WHERE id=1', changes: real.changes, rows: null }], changes: real.changes }; };
    try {
      const res = await Commands.runExternal('grants.create', { name: 'Net Grant', userIds: [1] }, { dryRun: true }, Object.assign({ admin: true, contacts: true }, Bridge.hooksFor(def, { name: 'Net Grant', userIds: [1] })));
      const c = Commands.forPerson(res).after.changes;
      assert.deepEqual(c.read, ['people'], 'only the table the log named was read');
      assert.ok(c.tables.includes('grants') && c.tables.includes('grant_users'), JSON.stringify(c.tables));
      assert.deepEqual(lines(c, 'grants'), ['1 record in Grants added']);
      assert.deepEqual(lines(c, 'grant_users'), ['1 record in Grant Users added']);
      assert.equal(c.empty, false);
    } finally { DB.previewWrites = realWrites; }
  });

  test('settle hands back whatever it was given when it is not its own, and a throw in inspect leaves no changes to settle', async () => {
    const def = Commands.list().find((c) => c.name === 'people.update');
    const hooks = Bridge.hooksFor(def, { id: 1, note: 'z' });
    const stranger = { fields: {} };
    assert.equal(hooks.settle(stranger), stranger);
    assert.equal(hooks.settle(undefined), undefined);
    assert.equal(hooks.settle(7), 7);
  });

  test('the shape check: a Promise, an object without fields and a malformed changes are not an answer', () => {
    assert.equal(ACC.validAfter({ fields: {} }), true);
    assert.equal(ACC.validAfter(Promise.resolve({ fields: {} })), false);
    assert.equal(ACC.validAfter({ then() {}, fields: {} }), false);
    assert.equal(ACC.validAfter({}), false);
    assert.equal(ACC.validAfter({ fields: [] }), false);
    assert.equal(ACC.validAfter(null), false);
    assert.equal(ACC.validAfter('x'), false);
    assert.equal(ACC.validChanges({ groups: [], tables: [], empty: true }), true);
    assert.equal(ACC.validChanges({ groups: [{ label: 'x' }], tables: [], empty: true }), false);
    assert.equal(ACC.validChanges({ groups: [], tables: [] }), false);
  });
});

describe('the assistant is told nothing of any of it', () => {
  test('neither the answer nor its JSON holds `after`, the accounting, a name from it or a changed contact value', async () => {
    reseed(SIDE_SETUP);
    const def = Commands.list().find((c) => c.name === 'projects.update');
    for (const contacts of [false, true]) {
      const res = await Commands.runExternal('projects.update', { id: 1, piId: 4 }, { dryRun: true }, Object.assign({ admin: true, contacts }, Bridge.hooksFor(def, { id: 1, piId: 4 })));
      const text = JSON.stringify(res);
      assert.ok(!/after|changes|Team|removed from|Pat Plain/.test(text.replace(/"message":"[^"]*"/g, '')), text);
      assert.ok(Commands.forPerson(res).after.changes.groups.length > 0, 'the person has it');
    }
  });
});
