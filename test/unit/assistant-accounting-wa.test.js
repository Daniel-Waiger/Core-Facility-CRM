/* assistant-accounting-wa.test.js — the fixes of release 1.16.1 to the approval dialog's accounting ("Also Changes") and to the dry run it reads.
 *
 *   A1  the write log is not fooled by a text of several statements, and an OR REPLACE conflict that removes a second row is still found;
 *   A2  a booking's pricing tier and its percents are said under Also Changes when the request did not name them;
 *   A3  a list the request names that loses someone makes the dialog a danger dialog (the browser spec shows the button; this is the rule);
 *   A5  `trusted.settle` cannot write: whatever it does is rolled back, and a throw in it leaves the command's answer as it was;
 *   A6  every line under Also Changes about a record that sits inside another names the other one;
 *   A8  a rename that touches a thousand bookings is read row by row, not by table.
 * The dialog itself is in test/browser/assistant-admin-requests.spec.js.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, REPO } = require('./helpers/load-module');
const { SEED, EXTRAS, SIDE_SETUP } = require('./helpers/assistant-requests');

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
const reseed = (setup) => {
  const tables = DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name).filter((t) => !['app_config', 'category_policies'].includes(t));
  DB.run('PRAGMA foreign_keys = OFF');
  tables.forEach((t) => DB.run('DELETE FROM ' + t));
  try { DB.run('DELETE FROM sqlite_sequence'); } catch (_) { /* nothing inserted yet */ }
  DB.run('PRAGMA foreign_keys = ON');
  [SEED, EXTRAS, setup || ''].join(';').split(';').map((s) => s.trim()).filter(Boolean).forEach((s) => DB.run(s));
};
const dump = () => SCHEMA_TABLES().map((t) => t + '=' + JSON.stringify(DB.rows('SELECT * FROM "' + t + '"'))).join('\n');

// Every row of every table with its rowid, as text: the test's own, independent view of what changed.
const snap = () => { const o = {}; SCHEMA_TABLES().filter((t) => t !== 'sqlite_sequence').forEach((t) => { o[t] = new Map(DB.rows('SELECT rowid AS __r, * FROM "' + t + '"').map((r) => [r.__r, JSON.stringify(r)])); }); return o; };
// Runs `script` (statements with their parameters) in a preview; returns the log, and every row that changed, by table.
function preview(script) {
  const before = snap();
  let after; let log;
  DB.preview(() => { script(); after = snap(); log = DB.previewWrites(); });
  const changed = [];
  Object.keys(after).forEach((t) => {
    new Set([...after[t].keys(), ...before[t].keys()]).forEach((r) => { if (after[t].get(r) !== before[t].get(r)) changed.push([t, r]); });
  });
  return { log, changed };
}
// True when the plan of `log` reads every row of `changed`.
function planReads(log, changed) {
  const plan = ACC.planTables(ACC.readSchema(), log);
  const missed = changed.filter(([t, r]) => { const scope = plan.scopes.get(t); return !(scope === 'all' || (scope && scope.has(r))); });
  return { plan, missed };
}

async function dryWith(name, input, hooks) {
  return Commands.runExternal(name, input, { dryRun: true }, Object.assign({ admin: true, contacts: true }, hooks));
}
const lines = (changes, table) => changes.groups.filter((g) => g.table === table).flatMap((g) => g.lines);
async function accountOf(name, input, setup) {
  reseed(setup === undefined ? SIDE_SETUP : setup);
  const def = Commands.list().find((c) => c.name === name);
  const res = await dryWith(name, input, Bridge.hooksFor(def, input));
  assert.equal(res.ok, true, JSON.stringify(res));
  return Commands.forPerson(res).after.changes;
}

/* ------------------------------------------------------------------ A1 */

describe('A1: the write log and a text of several statements', () => {
  test('two statements in one run(): the second table is read too (compared with a full snapshot)', () => {
    reseed(SIDE_SETUP);
    const { log, changed } = preview(() => DB.run("UPDATE people SET note='x' WHERE id=1; UPDATE grants SET note='y' WHERE id=1"));
    assert.ok(changed.some(([t]) => t === 'people') && changed.some(([t]) => t === 'grants'), 'both tables changed');
    assert.equal(log.statements.length, 1);
    assert.equal(log.statements[0].rows, null, 'the log does not claim to know which rows a text of two statements touched');
    const { plan, missed } = planReads(log, changed);
    assert.deepEqual(missed, [], 'every changed row is read');
    assert.ok(plan.tables.includes('people') && plan.tables.includes('grants'));
  });

  test('the first statement without a WHERE and the second with one: the second’s rows are not taken for the first’s', () => {
    reseed(SIDE_SETUP);
    const { log, changed } = preview(() => DB.run("UPDATE people SET note='all'; UPDATE grants SET note='y' WHERE id=2"));
    assert.equal(log.statements[0].rows, null);
    assert.deepEqual(planReads(log, changed).missed, []);
  });

  test('inserts followed by more statements, comments and quoted semicolons', () => {
    reseed(SIDE_SETUP);
    const a = preview(() => DB.run("INSERT INTO vocab (category, value, one_off) VALUES ('T','a',1); INSERT INTO app_config (key, value) VALUES ('kk','v')"));
    assert.equal(a.log.statements[0].rows, null, 'two inserts');
    assert.deepEqual(planReads(a.log, a.changed).missed, []);
    assert.ok(a.changed.some(([t]) => t === 'app_config') && a.changed.some(([t]) => t === 'vocab'));
    // A `;` inside a string, a quoted name or a comment ends nothing: these stay localised.
    const b = preview(() => {
      DB.run("UPDATE people SET note='a;b' WHERE id=1");
      DB.run('UPDATE people SET note=? WHERE id=2 -- a trailing; comment', ['z']);
      DB.run("UPDATE people SET note='q' WHERE id=4;  ");
      DB.run("UPDATE people SET note='r' WHERE id=1; /* nothing follows */");
    });
    assert.deepEqual(b.log.statements.map((s) => s.rows && s.rows.rowids), [[1], [2], [4], [1]], 'one statement each, with or without a closing semicolon');
  });

  test('a first statement that changes nothing (or only an ignored insert) must not stand for the whole text', () => {
    reseed(SIDE_SETUP);
    // The first UPDATE matches no row; the second changes one row of another table. The count (1) is more than the rows the first one matched.
    const a = preview(() => DB.run("UPDATE people SET note='a' WHERE id=999; UPDATE grants SET note='b' WHERE id=1"));
    assert.ok(a.changed.some(([t]) => t === 'grants'));
    assert.deepEqual(planReads(a.log, a.changed).missed, [], 'a first UPDATE that matched nothing');
    // The first INSERT is ignored (the row exists); the second statement changes one row of another table.
    const b = preview(() => DB.run("INSERT OR IGNORE INTO grant_users (grant_id, person_id) VALUES (1, 4); UPDATE people SET note='c' WHERE id=1"));
    assert.ok(b.changed.some(([t]) => t === 'people'));
    assert.deepEqual(planReads(b.log, b.changed).missed, [], 'a first INSERT that was ignored');
  });

  test('a write whose text names no table of the schema makes every table be read', () => {
    reseed(SIDE_SETUP);
    const schema = ACC.readSchema();
    const plan = ACC.planTables(schema, { statements: [{ sql: 'UPDATE "x" SET y=1', changes: 1, rows: null }], changes: 1 });
    assert.equal(plan.all, true);
    assert.match(plan.reason, /names no table/);
  });

  test('OR REPLACE: a conflict that deletes a second row is reported (the exclusion in readWhere is what finds it)', () => {
    reseed(SIDE_SETUP);
    // meeting 1 has attendee 1; give it attendee 4 too, then move 1 onto 4: the row (1,4) is replaced, which SQLite does not count.
    DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (1, 4)');
    const { log, changed } = preview(() => DB.run('UPDATE OR REPLACE meeting_people SET person_id = 4 WHERE meeting_id = 1 AND person_id = 1'));
    assert.equal(log.statements[0].changes, 1, 'the replaced row is not in SQLite’s count');
    assert.equal(changed.filter(([t]) => t === 'meeting_people').length, 2, 'two rows changed: the moved one and the one it replaced');
    assert.equal(log.statements[0].rows, null, 'a REPLACE is not localised');
    assert.deepEqual(planReads(log, changed).missed, []);
  });
});

/* ------------------------------------------------------------------ A5 */

describe('A5: trusted.settle cannot write', () => {
  test('a settle that writes leaves the database unchanged, and the answer is as it would have been', async () => {
    reseed(SIDE_SETUP);
    const before = dump();
    const def = Commands.list().find((c) => c.name === 'projects.update');
    const input = { id: 1, title: 'Seed Live Edited' };
    const hooks = Bridge.hooksFor(def, input);
    let wrote = false;
    const res = await dryWith('projects.update', input, {
      inspect: hooks.inspect,
      settle: (p) => { DB.run("UPDATE people SET note='planted'"); DB.run("INSERT INTO vocab (category, value) VALUES ('X','planted')"); wrote = true; return hooks.settle(p); }
    });
    assert.equal(wrote, true, 'the hook ran');
    assert.equal(res.ok, true);
    assert.equal(dump(), before, 'nothing the hook wrote is kept');
    assert.ok(Commands.forPerson(res).after && Commands.forPerson(res).after.changes, 'and its answer is used');
  });

  test('a settle that opens a transaction is refused, one that throws leaves the command’s result intact, and neither leaves anything behind', async () => {
    reseed(SIDE_SETUP);
    const before = dump();
    const def = Commands.list().find((c) => c.name === 'people.update');
    const input = { id: 1, note: 'z' };
    for (const settle of [() => DB.transaction(() => DB.run("UPDATE people SET note='t'")), () => { DB.run("UPDATE people SET note='boom'"); throw new Error('boom'); }]) {
      const hooks = Bridge.hooksFor(def, input);
      const res = await dryWith('people.update', input, { inspect: hooks.inspect, settle });
      assert.equal(res.ok, true);
      assert.equal(res.dryRun, true);
      assert.equal(res.message, 'Person updated');
      assert.equal(Commands.forPerson(res).after, undefined, 'no answer to show, and no failure either');
      assert.equal(dump(), before);
    }
    // The database is writable again afterwards (no preview or transaction was left open).
    DB.run("UPDATE people SET note='ok' WHERE id=1");
    assert.equal(DB.row('SELECT note FROM people WHERE id=1').note, 'ok');
  });
});

/* ------------------------------------------------------------------ A2 */

describe('A2: a booking’s pricing tier and percents are said when the request did not name them', () => {
  const LAB_CHANGE = "UPDATE meetings SET group_org='Seed Lab', group_discount_pct=10 WHERE id=1; INSERT INTO group_tiers (org, tier_id) VALUES ('Other Lab', 2); UPDATE pricing_tiers SET overhead_pct=15 WHERE id=2";

  test('another lab: the tier and the group discount change with it, each named with what it was and will be', async () => {
    const c = await accountOf('bookings.update', { id: 1, groupOrg: 'Other Lab' }, LAB_CHANGE);
    const l = lines(c, 'meetings');
    assert.ok(l.some((x) => /Pricing Tier changes from \(none\) to Industry$/.test(x)), JSON.stringify(l));
    assert.ok(l.some((x) => /Group Discount changes from 10 percent to 25 percent$/.test(x)), JSON.stringify(l));
    assert.ok(l.every((x) => /^Future Run, 2027-06-10: /.test(x)), 'each line names the booking');
    assert.ok(!l.some((x) => /Total|Subtotal/.test(x)), 'the money is the dialog’s totals rows, not repeated');
    assert.equal(c.groups.find((g) => g.table === 'meetings').removes, false);
  });

  test('what the request itself names is not said twice: a manual discount, and "apply" for the group discount', async () => {
    const m = await accountOf('bookings.update', { id: 1, manualDiscountPct: 5 }, LAB_CHANGE);
    assert.ok(!lines(m, 'meetings').some((x) => /Manual Discount/.test(x)), JSON.stringify(lines(m, 'meetings')));
    const g = await accountOf('bookings.update', { id: 1, groupOrg: 'Other Lab', groupDiscount: 'apply' }, LAB_CHANGE);
    assert.ok(!lines(g, 'meetings').some((x) => /Group Discount/.test(x)), 'named by the request (groupDiscount)');
    assert.ok(lines(g, 'meetings').some((x) => /Pricing Tier changes/.test(x)), 'the tier was not named');
  });

  test('the columns are not in the set that is covered silently', () => {
    const src = fs.readFileSync(path.join(REPO, 'js', 'bridge.js'), 'utf8');
    const own = src.slice(src.indexOf('const OWN_COLUMNS = {'), src.indexOf('};', src.indexOf('const OWN_COLUMNS = {')));
    const bookings = own.match(/\n\s*bookings: \[([^\]]*)\]/)[1];
    for (const col of ['tier_id', 'tier_overhead_pct', 'category_staff_pct', 'discount_pct', 'group_discount_pct']) assert.ok(!bookings.includes(col), col);
    for (const col of ['total_cost', 'subtotal', 'total_before_tax', 'attendees']) assert.ok(bookings.includes(col), col);
  });
});

/* ------------------------------------------------------------------ A6 */

describe('A6: a line about a record inside another names the other one', () => {
  test('a copy of a project: milestone owners, milestone instruments, milestones and custom fields say which project', async () => {
    const setup = SIDE_SETUP + "; INSERT INTO milestone_owners (milestone_id, person_id) VALUES (1, 1); INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (1, 1)";
    const c = await accountOf('projects.duplicate', { id: 1 }, setup);
    const owners = lines(c, 'milestone_owners');
    assert.equal(owners.length, 1);
    assert.match(owners[0], /^Ada Adept added as an owner of First Data in Seed Live \(Copy\) \(PRJ-/, owners[0]);
    assert.match(lines(c, 'milestone_instruments')[0], /^Seed Scope added to First Data in /);
    assert.match(lines(c, 'milestones')[0], /^First Data in .+ added$/);
    assert.match(lines(c, 'kv')[0], /^Grid in .+ added$/);
  });

  test('every description that names a record by its own text and has a project to name, names it', () => {
    const n = (kind, id) => '<' + kind + id + '>';
    const spec = ACC.TABLE_SPECS;
    assert.equal(spec.milestones.name({ name: 'M', project_id: 1 }, n), 'M in <projects1>');
    assert.equal(spec.files.name({ name: 'f.txt', project_id: 1 }, n), 'f.txt in <projects1>');
    assert.equal(spec.kv.name({ key: 'k', project_id: 1 }, n), 'k in <projects1>');
    assert.equal(spec.project_outputs.name({ title: 'T', type: 'publication', project_id: 1 }, n), 'T (publication) in <projects1>');
    assert.equal(spec.project_outputs.name({ title: 'T', type: 'publication', project_id: null }, n), 'T (publication)');
    assert.equal(spec.service_entries.name({ description: 'D', date: '2027-01-01', project_id: 1 }, n), 'D, 2027-01-01 in <projects1>');
  });
});

/* ------------------------------------------------------------------ A3 */

describe('A3: the rule that a list losing someone is a danger', () => {
  test('the readers say who is removed from every kind of list; tags are no list of people', () => {
    reseed(SIDE_SETUP + "; INSERT INTO milestone_owners (milestone_id, person_id) VALUES (1, 1), (1, 2); UPDATE meetings SET tags='a,b' WHERE id=1; INSERT INTO meeting_staff (meeting_id, person_id) VALUES (1, 2)");
    const lose = (name, input) => {
      const def = Commands.list().find((c) => c.name === name);
      return Bridge.listLosesSomeone(def, input, undefined);
    };
    assert.equal(lose('bookings.update', { id: 1, attendeeIds: [] }), true);
    assert.equal(lose('bookings.update', { id: 1, attendeeIds: [1] }), false);
    assert.equal(lose('bookings.update', { id: 1, attendeeIds: [1, 4] }), false, 'a person added is no removal');
    assert.equal(lose('bookings.update', { id: 1, staff: [] }), true);
    assert.equal(lose('bookings.update', { id: 1, instruments: [] }), true);
    assert.equal(lose('bookings.update', { id: 1, tags: [] }), false, 'tags are no alarm');
    assert.equal(lose('milestones.update', { id: 1, ownerIds: [2] }), true);
    assert.equal(lose('milestones.update', { id: 1, ownerIds: [1, 2] }), false);
    assert.equal(lose('grants.update', { id: 1, userIds: [] }), true, 'the users of Seed Grant are removed');
    assert.equal(lose('grants.update', { id: 1, userIds: DB.rows('SELECT person_id AS p FROM grant_users WHERE grant_id=1').map((r) => r.p) }), false);
    assert.equal(lose('instruments.update', { id: 3, supervisorIds: [] }), true);
    assert.equal(lose('bookings.create', { title: 'x', attendeeIds: [] }), false);
  });
});

/* ------------------------------------------------------------------ A8 */

describe('A8: a rename that touches many bookings reads those rows, not the table', () => {
  const bookings = (n) => DB.transaction(() => {
    for (let i = 0; i < n; i++) {
      DB.run('INSERT INTO meetings (title,date,attendees,total_cost) VALUES (?,?,?,0)', ['B' + i, '2027-01-01', i % 3 === 0 ? 'Ada Adept' : '']);
      if (i % 3 === 0) DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (last_insert_rowid(), 1)');
    }
  });

  test('1,500 rows named by the log are kept as rows (not widened to the table) and read in chunks', () => {
    reseed(SIDE_SETUP);
    bookings(3000);
    const schema = ACC.readSchema();
    const ids = DB.rows('SELECT rowid AS r FROM meetings ORDER BY rowid LIMIT 1500').map((r) => r.r);
    const plan = ACC.planTables(schema, { statements: [{ sql: 'UPDATE meetings SET attendees=1 WHERE id=1', changes: 1500, rows: { table: 'meetings', rowids: ids, exact: true } }], changes: 1500 });
    const scope = plan.scopes.get('meetings');
    assert.notEqual(scope, 'all');
    assert.equal(scope.size, 1500);
    assert.equal(ACC.scanTable(schema.tables.get('meetings'), scope).size, 1500, 'read in chunks, every row');
    assert.equal(ACC.scanTable(schema.tables.get('meetings'), new Set()).size, 0);
    // More than the limit: the whole table, as before.
    const many = Array.from({ length: 25000 }, (_, i) => i + 1);
    assert.equal(ACC.planTables(schema, { statements: [{ sql: 'UPDATE meetings SET attendees=1 WHERE id=1', changes: 25000, rows: { table: 'meetings', rowids: many, exact: true } }], changes: 25000 }).scopes.get('meetings'), 'all');
  });

  test('the rename itself: said once, the rows it rewrote are the rows that were read, and nothing was written', async () => {
    reseed(SIDE_SETUP);
    bookings(1500);
    const before = dump();
    const def = Commands.list().find((c) => c.name === 'people.update');
    const input = { id: 1, name: 'Ada Adept-Smith' };
    const res = await dryWith('people.update', input, Bridge.hooksFor(def, input));
    const c = Commands.forPerson(res).after.changes;
    assert.deepEqual(lines(c, 'meetings'), ['Attendee names on 503 bookings follow the new name']);
    assert.equal(c.everything, false);
    assert.equal(dump(), before);
  });
});
