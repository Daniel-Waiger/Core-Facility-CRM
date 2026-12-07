'use strict';
/* demo-dates.test.js — the demo sandbox keeps up with today (shiftDemoDates in js/db.js).
 *
 * The sandbox keeps its data between visits, so the dates the seed counted from "today" would grow old: upcoming bookings in the
 * past, every milestone overdue. On each later open, every date is moved by the days since the sandbox was last brought up to
 * date, so each keeps its distance from today. These tests pretend the sandbox was last brought up to date some days ago by
 * moving its recorded day back, which is exactly what a real calendar day passing does.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { freshDb } = require('./helpers/sqlite');

// Every day-holding value in the database, by table, column and row, so a whole-database comparison is possible.
function snapshot(DB) {
  const out = {};
  for (const { name: t } of DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")) {
    for (const { name: c } of DB.rows(`SELECT name FROM pragma_table_info('${t}')`)) {
      for (const r of DB.rows(`SELECT rowid AS rid, "${c}" AS v FROM "${t}"`)) out[`${t}.${c}.${r.rid}`] = r.v;
    }
  }
  return out;
}
const plusDays = (UI, text, n) => {
  const [y, m, d] = text.slice(0, 10).split('-').map(Number);
  return UI.ymd(new Date(y, m - 1, d + n)) + text.slice(10);
};

describe('the demo sandbox moves its dates to today', () => {
  test('seeding records the day; a sandbox brought up to date today is not moved', async () => {
    const { DB, UI } = await freshDb({ search: '?demo=1' });
    assert.equal(await DB.seedSampleData(), true);
    assert.equal(DB.getConfig('demo_anchor_day'), UI.today());
    const before = snapshot(DB);
    assert.equal(DB.shiftDemoDates(), 0);
    assert.deepEqual(snapshot(DB), before);
  });

  for (const days of [1, 10, 45, 400]) {
    test(`${days} day(s) later: every date moves ${days} day(s), nothing else changes, and a second call does nothing`, async () => {
      const { DB, UI } = await freshDb({ search: '?demo=1' });
      await DB.seedSampleData();
      // A blank and a non-day text in date columns must stay as they are.
      DB.run("UPDATE meetings SET cancelled_at = '' WHERE id = 1");
      DB.run("UPDATE milestones SET due_date = 'soon' WHERE id = 4");
      DB.setConfig('demo_anchor_day', UI.todayPlusDays(-days));
      const before = snapshot(DB);
      assert.equal(DB.shiftDemoDates(), days);
      const after = snapshot(DB);
      const isDateColumn = (key) => /^(date|at)$|_(date|at|on)$/.test(key.split('.')[1]);
      let moved = 0;
      for (const key of Object.keys(before)) {
        if (key.startsWith('app_config.')) continue;
        const v = before[key];
        if (isDateColumn(key) && typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) {
          assert.equal(after[key], plusDays(UI, v, days), key);
          moved++;
        } else {
          assert.deepEqual(after[key], v, key + ' is not a day and must not change');
        }
      }
      assert.ok(moved > 100, `the seed holds many dates (moved ${moved})`);
      assert.equal(DB.getConfig('demo_anchor_day'), UI.today());
      assert.equal(DB.row("SELECT due_date FROM milestones WHERE id = 4").due_date, 'soon');
      assert.equal(DB.row("SELECT code FROM projects WHERE id = 1").code, 'PRJ-2026-001', 'a project code is a name, not a date');
      assert.equal(DB.shiftDemoDates(), 0);
      assert.deepEqual(snapshot(DB), after);
    });
  }

  test('distances from today are kept: seeded 30 days ago, the overdue milestone is again 5 days overdue and the bookings ahead are ahead', async () => {
    const { DB, UI } = await freshDb({ search: '?demo=1' });
    await DB.seedSampleData();
    const ahead = DB.row('SELECT COUNT(*) AS n FROM meetings WHERE date > ?', [UI.today()]).n;
    assert.ok(ahead > 0, 'the seed has bookings ahead of today');
    assert.equal(DB.row('SELECT due_date FROM milestones WHERE id = 3').due_date, UI.todayPlusDays(-5));
    // Make the sandbox look as it would 30 days after seeding, before the move: every date 30 days further in the past.
    DB.setConfig('demo_anchor_day', UI.todayPlusDays(30));
    assert.equal(DB.shiftDemoDates(), -30);
    assert.equal(DB.row('SELECT due_date FROM milestones WHERE id = 3').due_date, UI.todayPlusDays(-35), 'stale: 35 days overdue');
    assert.equal(DB.row('SELECT COUNT(*) AS n FROM meetings WHERE date > ?', [UI.today()]).n < ahead, true, 'stale: fewer bookings ahead');
    // The visit: the sandbox was last brought up to date 30 days ago.
    DB.setConfig('demo_anchor_day', UI.todayPlusDays(-30));
    assert.equal(DB.shiftDemoDates(), 30);
    assert.equal(DB.row('SELECT due_date FROM milestones WHERE id = 3').due_date, UI.todayPlusDays(-5));
    assert.equal(DB.row('SELECT COUNT(*) AS n FROM meetings WHERE date > ?', [UI.today()]).n, ahead);
  });

  test('a later open (seedSampleData without force on a sandbox with data) moves the dates', async () => {
    const { DB, UI } = await freshDb({ search: '?demo=1' });
    await DB.seedSampleData();
    const due = DB.row('SELECT due_date FROM milestones WHERE id = 2').due_date;
    DB.setConfig('demo_anchor_day', UI.todayPlusDays(-7));
    assert.equal(await DB.seedSampleData(), true);
    assert.equal(DB.row('SELECT due_date FROM milestones WHERE id = 2').due_date, plusDays(UI, due, 7));
  });

  test('a sandbox seeded before the day was recorded: the day is read back from the seed\'s first project', async () => {
    const { DB, UI } = await freshDb({ search: '?demo=1' });
    await DB.seedSampleData();
    DB.run("DELETE FROM app_config WHERE key = 'demo_anchor_day'");
    // The seed sets project 1's created_at to 100 days before the seeding day; pretend the seeding was 12 days ago.
    DB.run('UPDATE projects SET created_at = ? WHERE id = 1', [UI.todayPlusDays(-112) + ' 09:00:00']);
    const date = DB.row('SELECT date FROM meetings WHERE id = 1').date;
    assert.equal(DB.shiftDemoDates(), 12);
    assert.equal(DB.row('SELECT date FROM meetings WHERE id = 1').date, plusDays(UI, date, 12));
  });

  test('no recorded day and no seed project to read it from: nothing moves, and today is recorded', async () => {
    const { DB, UI } = await freshDb({ search: '?demo=1' });
    await DB.seedSampleData();
    DB.run("DELETE FROM app_config WHERE key = 'demo_anchor_day'");
    DB.run("UPDATE projects SET code = 'MINE-1' WHERE id = 1");
    const before = snapshot(DB);
    assert.equal(DB.shiftDemoDates(), 0);
    const after = snapshot(DB);
    for (const k of Object.keys(before)) if (!k.startsWith('app_config.')) assert.deepEqual(after[k], before[k], k);
    assert.equal(DB.getConfig('demo_anchor_day'), UI.today());
  });

  test('a day that would leave the four-digit years is left as it is (review of 1.16.2)', async () => {
    const { DB, UI } = await freshDb({ search: '?demo=1' });
    await DB.seedSampleData();
    DB.run("UPDATE milestones SET due_date = '9999-12-31' WHERE id = 1");
    DB.run("UPDATE milestones SET due_date = '1000-01-01' WHERE id = 2");
    DB.setConfig('demo_anchor_day', UI.todayPlusDays(-1));
    assert.equal(DB.shiftDemoDates(), 1);
    assert.equal(DB.row('SELECT due_date FROM milestones WHERE id = 1').due_date, '9999-12-31');
    assert.equal(DB.row('SELECT due_date FROM milestones WHERE id = 2').due_date, '1000-01-02');
    DB.setConfig('demo_anchor_day', UI.todayPlusDays(5));
    DB.shiftDemoDates();
    assert.equal(DB.row('SELECT due_date FROM milestones WHERE id = 2').due_date, '1000-01-02', 'moving back below year 1000 is refused too');
  });

  test('a move that fails leaves every date and the day as they were, and the sandbox still opens (review of 1.16.2)', async () => {
    const { DB, UI } = await freshDb({ search: '?demo=1' });
    await DB.seedSampleData();
    // A table whose date column refuses any change makes the move fail part-way.
    DB.run("CREATE TABLE demo_trap (id INTEGER PRIMARY KEY, start_date TEXT CHECK (start_date = '2026-01-01'))");
    DB.run("INSERT INTO demo_trap (start_date) VALUES ('2026-01-01')");
    const old = UI.todayPlusDays(-3);
    DB.setConfig('demo_anchor_day', old);
    const before = snapshot(DB);
    assert.throws(() => DB.shiftDemoDates());
    assert.deepEqual(snapshot(DB), before, 'all or nothing');
    const quiet = console.error; console.error = () => {};
    try { assert.equal(await DB.seedSampleData(), true, 'the sandbox opens anyway'); } finally { console.error = quiet; }
    assert.equal(DB.getConfig('demo_anchor_day'), old);
  });

  test('a real facility\'s database is never moved', async () => {
    const { DB, UI } = await freshDb();
    DB.run("INSERT INTO projects (title, code, status, start_date) VALUES ('Real', 'R-1', 'Active', '2020-01-01')");
    DB.setConfig('demo_anchor_day', UI.todayPlusDays(-10));
    assert.equal(DB.shiftDemoDates(), 0);
    assert.equal(DB.row("SELECT start_date FROM projects WHERE code = 'R-1'").start_date, '2020-01-01');
  });
});
