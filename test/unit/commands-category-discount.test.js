/* commands-category-discount.test.js — a booking category's default discount (issue #71).
 *
 * A consult is free but shows what the facility's time is worth: the category's default discount is taken off every line of a booking
 * (staff time and instruments, after the lab's and the manual discount), overhead and tax follow it, and the percent is saved with the
 * booking like the group discount (B4's pattern): an edit keeps it unless the category changes, Admin Mode can revoke or re-apply it on
 * one booking (`categoryDiscount`). Rulings: docs/plans/1.14.0-command-layer/rulings.md §7.
 *
 * The two acceptance figures of the issue are pinned exactly: a 20-minute consult with one staff member at 100 an hour prices as staff
 * 100, category discount -100, overhead 0, tax 0, total 0; revoked, the same booking is 124.20 (15 percent overhead, 8 percent tax).
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

// 2026-06-15 10:00 local time.
const NOW = new Date(2026, 5, 15, 10, 0, 0);
const FUTURE = '2026-07-01';
const PAST = '2026-06-01';

let shared; let Commands; let DB; let UI; let ids; let policies;
const run = (name, input, ctx) => Commands.run(name, input, Object.assign({ now: NOW }, ctx || {}));
const ADMIN = { admin: true };
const meeting = (id) => DB.row('SELECT * FROM meetings WHERE id=?', [id]);
const staffLine = (id) => DB.row('SELECT line_cost FROM meeting_staff WHERE meeting_id=?', [id]).line_cost;

function seed() {
  DB.run("INSERT INTO people (name, type, organization, is_staff, rate) VALUES ('Sam', '', 'Core', 1, 100)");
  const sam = DB.row('SELECT last_insert_rowid() AS id').id;
  DB.run("INSERT INTO people (name, type, organization, is_staff, rate) VALUES ('Alice', '', 'Plain Lab', 0, 0)");
  const alice = DB.row('SELECT last_insert_rowid() AS id').id;
  DB.run("INSERT INTO instruments (name, status, cost, cost_unit) VALUES ('Scope', 'Available', 180, 'time')");
  const scope = DB.row('SELECT last_insert_rowid() AS id').id;
  DB.run("INSERT INTO instruments (name, status, cost, cost_unit) VALUES ('Prep', 'Available', 15, 'sample')");
  const prep = DB.row('SELECT last_insert_rowid() AS id').id;
  // Plain Lab: no discount, no tier, so overhead is the legacy 10 + 5 = 15 percent. Bio Lab: 10 percent discount. Tax 8 percent.
  DB.setGroupDiscount('Bio Lab', 10);
  DB.addVocab('ORG', 'Plain Lab');
  DB.addVocab('ORG', 'Bio Lab');
  DB.setConfig('overhead_internal', 10);
  DB.setConfig('overhead_external', 5);
  DB.setConfig('tax_pct', 8);
  return { sam, alice, scope, prep };
}

// The issue's booking: a 20-minute consult with one staff member.
const consult = (extra) => Object.assign({
  title: 'Consult', date: FUTURE, start: '09:00', end: '09:20', groupOrg: 'Plain Lab', category: 'consult', staff: [{ id: ids.sam }]
}, extra || {});

before(async () => {
  shared = await sharedCommands();
  installNoteSanitizerStubs();
  policies = shared.app.DB.rows('SELECT * FROM category_policies');
});
beforeEach(() => {
  const app = shared.reset();
  Commands = app.Commands; DB = app.DB; UI = app.UI;
  // category_policies is seeded at boot and not emptied by reset(): put it back as booted.
  DB.run('DELETE FROM category_policies');
  policies.forEach((r) => DB.setCategoryPolicy(r.category, r));
  ids = seed();
});

describe('a brand-new database', () => {
  test('consult starts with a 100 percent default discount; the other built-in categories with none', () => {
    const pct = (c) => DB.categoryPolicy(c).default_discount_pct;
    assert.deepEqual([pct('consult'), pct('sync'), pct('assisted session'), pct('training'), pct('')], [100, 0, 0, 0, 0]);
  });
});

describe('the money rule (UI.computeBookingBOM)', () => {
  test('acceptance 1: staff 100, category discount -100, overhead 0, tax 0, total 0', () => {
    const bom = UI.computeBookingBOM({ start: '09:00', end: '09:20', instruments: [], staff: [{ rate: 100 }], groupPct: 0, manualPct: 0, rates: { overheadPct: 15, taxPct: 8 }, staffPctFactor: 1, categoryPct: 100 });
    assert.deepEqual([bom.staffTotal, bom.subtotal, bom.categoryDiscountAmt, bom.overheadAmt, bom.taxAmt, bom.beforeTax, bom.total], [100, 100, 100, 0, 0, 0, 0]);
  });
  test('acceptance 2: the same booking without the category discount is 124.20', () => {
    const bom = UI.computeBookingBOM({ start: '09:00', end: '09:20', instruments: [], staff: [{ rate: 100 }], groupPct: 0, manualPct: 0, rates: { overheadPct: 15, taxPct: 8 }, staffPctFactor: 1, categoryPct: 0 });
    assert.deepEqual([bom.subtotal, bom.categoryDiscountAmt, bom.overheadAmt, bom.beforeTax, bom.taxAmt, bom.total], [100, 0, 15, 115, 9.2, 124.2]);
  });
  test('it comes after the lab and manual discounts and takes its percent of what they left, on every line', () => {
    // 2 h of a 180/h instrument (360), 4 samples at 15 (60), 2 staff hours at 100 (200): 620. Lab 10 + manual 5 = 15 percent of the
    // instrument TIME only = 54. Category 50 percent of 620 - 54 = 283. Left 283, overhead 15 percent 42.45, tax 8 percent of 325.45 = 26.036.
    const bom = UI.computeBookingBOM({
      start: '09:00', end: '11:00', instruments: [{ cost: 180, cost_unit: 'time' }, { cost: 15, cost_unit: 'sample', amount: 4 }], staff: [{ rate: 100 }],
      groupPct: 10, manualPct: 5, rates: { overheadPct: 15, taxPct: 8 }, staffPctFactor: 1, categoryPct: 50
    });
    assert.deepEqual([bom.subtotal, bom.discountAmt, bom.categoryDiscountAmt, bom.afterDiscount, bom.overheadAmt, bom.beforeTax, bom.total], [620, 54, 283, 283, 42.45, 325.45, 351.49]);
  });
  test('left out (every caller that predates it), a percent over 100 or a negative one is 0..100', () => {
    const base = { start: '09:00', end: '11:00', instruments: [{ cost: 150, cost_unit: 'time' }], staff: [{ rate: 95 }], groupPct: 5, manualPct: 0, rates: { overheadPct: 15, taxPct: 8 }, staffPctFactor: 1 };
    const none = UI.computeBookingBOM(base);
    assert.deepEqual([none.subtotal, none.beforeTax, none.total, none.categoryPct, none.categoryDiscountAmt], [490, 546.25, 589.95, 0, 0], 'the regression triple is untouched');
    assert.equal(UI.computeBookingBOM(Object.assign({ categoryPct: 250 }, base)).total, 0);
    assert.equal(UI.computeBookingBOM(Object.assign({ categoryPct: -20 }, base)).total, 589.95);
  });
});

describe('bookings.price, bookings.create and bookings.update', () => {
  test('acceptance 1 through the commands: the consult is saved at 0 with its gross value and the discount', () => {
    const q = run('bookings.price', consult());
    assert.ok(q.ok, JSON.stringify(q));
    const d = q.data;
    assert.deepEqual([d.staffLines[0].line, d.subtotal, d.categoryPct, d.categoryDiscountAmt, d.overheadAmt, d.taxAmt, d.total, d.standingCategoryPct], [100, 100, 100, 100, 0, 0, 0, 100]);
    const res = run('bookings.create', consult());
    assert.ok(res.ok, JSON.stringify(res));
    const m = meeting(res.id);
    assert.deepEqual([m.subtotal, m.category_discount_pct, m.category_discount_amt, m.total_before_tax, m.total_cost, staffLine(res.id)], [100, 100, 100, 0, 0, 100]);
    assert.equal(res.data.categoryPct, 100);
  });

  test('acceptance 2: after categoryDiscount "revoke" the same booking prices as 124.20', () => {
    const id = run('bookings.create', consult()).id;
    const res = run('bookings.update', { id, categoryDiscount: 'revoke' }, ADMIN);
    assert.ok(res.ok, JSON.stringify(res));
    const m = meeting(id);
    assert.deepEqual([m.subtotal, m.category_discount_pct, m.category_discount_amt, m.total_before_tax, m.total_cost], [100, 0, 0, 115, 124.2]);
    assert.equal(run('bookings.price', consult({ categoryDiscount: 'revoke' }), ADMIN).data.total, 124.2);
    // ...and "apply" puts the category's current default back.
    assert.ok(run('bookings.update', { id, categoryDiscount: 'apply' }, ADMIN).ok);
    assert.deepEqual([meeting(id).category_discount_pct, meeting(id).total_cost], [100, 0]);
    // A new booking can be made with it revoked from the start, in Admin Mode.
    const r2 = run('bookings.create', consult({ title: 'Paid consult', start: '11:00', end: '11:20', categoryDiscount: 'revoke' }), ADMIN);
    assert.deepEqual([meeting(r2.id).category_discount_pct, meeting(r2.id).total_cost], [0, 124.2]);
  });

  test('the Admin Mode gate: revoking or re-applying needs Admin Mode, on create, update and the price check alike, and nothing is written', () => {
    const id = run('bookings.create', consult()).id;
    const before = JSON.stringify(meeting(id));
    for (const value of ['revoke', 'apply']) {
      const up = run('bookings.update', { id, categoryDiscount: value });
      assert.equal(up.ok, false);
      assert.equal(up.errors[0].code, 'admin-required');
      assert.equal(up.errors[0].message, 'Only Admin Mode can revoke or re-apply a booking category\'s discount');
      const cr = run('bookings.create', consult({ start: '12:00', end: '12:20', categoryDiscount: value }));
      assert.equal(cr.errors[0].code, 'admin-required');
    }
    assert.equal(JSON.stringify(meeting(id)), before);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM meetings').c, 1);
  });

  test('a dry run of a revoke says what it would cost and writes nothing', () => {
    const id = run('bookings.create', consult()).id;
    const before = JSON.stringify(meeting(id));
    const res = run('bookings.update', { id, categoryDiscount: 'revoke' }, { admin: true, dryRun: true });
    assert.ok(res.ok && res.dryRun, JSON.stringify(res));
    assert.equal(res.data.total, 124.2);
    assert.equal(JSON.stringify(meeting(id)), before);
  });

  test('sent versus changed: an unrelated edit keeps the saved percent and total, even after the category\'s policy changed', () => {
    const id = run('bookings.create', consult()).id;
    assert.ok(run('categories.update', { category: 'consult', defaultDiscountPct: 50 }, ADMIN).ok);
    const res = run('bookings.update', { id, title: 'Renamed', groupOrg: 'Plain Lab', category: 'consult', staff: [{ id: ids.sam, start: '', end: '' }] });
    assert.ok(res.ok, JSON.stringify(res));
    assert.equal(res.data.repriced, false);
    assert.deepEqual([meeting(id).category_discount_pct, meeting(id).total_cost], [100, 0]);
    // A change of time re-prices at today's rates but keeps the booking's own percent (like the group discount).
    assert.ok(run('bookings.update', { id, end: '10:30' }).ok);
    assert.deepEqual([meeting(id).subtotal, meeting(id).category_discount_pct, meeting(id).total_cost], [200, 100, 0]);
  });

  test('changing the category applies the new category\'s default (no Admin Mode needed, as a change of lab)', () => {
    const id = run('bookings.create', consult({ category: 'sync' })).id;
    assert.deepEqual([meeting(id).category_discount_pct, meeting(id).total_cost], [0, 124.2]);
    const res = run('bookings.update', { id, category: 'consult' });
    assert.ok(res.ok, JSON.stringify(res));
    assert.deepEqual([meeting(id).category_discount_pct, meeting(id).total_cost], [100, 0]);
    assert.ok(run('bookings.update', { id, category: 'sync' }).ok);
    assert.deepEqual([meeting(id).category_discount_pct, meeting(id).total_cost], [0, 124.2]);
  });

  test('the discount applies to instrument lines too, after the lab discount', () => {
    assert.ok(run('categories.update', { category: 'sync', defaultDiscountPct: 50 }, ADMIN).ok);
    const res = run('bookings.create', {
      title: 'Imaging', date: FUTURE, start: '09:00', end: '11:00', groupOrg: 'Bio Lab', category: 'sync',
      instruments: [{ id: ids.scope }, { id: ids.prep, amount: 4 }], staff: [{ id: ids.sam }]
    });
    assert.ok(res.ok, JSON.stringify(res));
    // 360 + 60 + 200 = 620; lab 10 percent of the instrument time 360 = 36; category 50 percent of 584 = 292; overhead 15 percent of 292 = 43.8 (Bio Lab
    // has no tier, so the legacy 15 percent); tax 8 percent of 335.8 = 26.864.
    const m = meeting(res.id);
    assert.deepEqual([m.subtotal, m.category_discount_amt, m.total_before_tax, m.total_cost], [620, 292, 335.8, 362.66]);
  });

  test('a booking saved before the category discount existed keeps its total, and a re-price adds no discount it never had', () => {
    // An older version's consult: no category discount columns (NULL), billed 124.20.
    DB.run(`INSERT INTO meetings (title, date, start_time, end_time, group_org, category, subtotal, total_before_tax, total_cost, category_staff_pct)
            VALUES ('Old consult', ?, '09:00', '09:20', 'Plain Lab', 'consult', 100, 115, 124.2, 100)`, [FUTURE]);
    const id = DB.row('SELECT last_insert_rowid() AS id').id;
    DB.run('INSERT INTO meeting_staff (meeting_id, person_id, start_time, end_time, line_cost) VALUES (?,?,?,?,?)', [id, ids.sam, '', '', 100]);
    const q = run('bookings.price', { id, title: 'x' });
    assert.equal(q.data.frozen, true);
    assert.equal(q.data.saved.total, 124.2);
    // An edit of the title changes no money column, NULLs included.
    assert.ok(run('bookings.update', { id, title: 'Old consult, renamed' }).ok);
    assert.deepEqual([meeting(id).category_discount_pct, meeting(id).category_discount_amt, meeting(id).total_cost], [null, null, 124.2]);
    // A change of time re-prices it with NO category discount (it had none): the bill follows the time, it does not drop to 0.
    assert.ok(run('bookings.update', { id, end: '10:30' }).ok);
    assert.deepEqual([meeting(id).subtotal, meeting(id).category_discount_pct, meeting(id).total_cost], [200, 0, 248.4]);
    // Admin Mode can apply the consult discount to it on purpose.
    assert.ok(run('bookings.update', { id, categoryDiscount: 'apply' }, ADMIN).ok);
    assert.deepEqual([meeting(id).category_discount_pct, meeting(id).total_cost], [100, 0]);
  });

  test('B11: a cancelled booking is locked for the category discount too', () => {
    const id = run('bookings.create', consult({ categoryDiscount: 'revoke' }), ADMIN).id;
    assert.ok(run('bookings.cancel', { id }, { confirmed: ['cancel'] }).ok);
    const before = JSON.stringify(meeting(id));
    const res = run('bookings.update', { id, categoryDiscount: 'apply' }, ADMIN);
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'cancelled-locked');
    assert.equal(JSON.stringify(meeting(id)), before);
    const q = run('bookings.price', { id }, ADMIN);
    assert.deepEqual([q.data.locked, q.data.categoryPct, q.data.total], [true, 0, 124.2]);
  });

  test('B17: applying the discount to a booking that has started needs Admin Mode (it is also a billing decision)', () => {
    const id = run('bookings.create', consult({ date: PAST, categoryDiscount: 'revoke' }), ADMIN).id;
    const res = run('bookings.update', { id, categoryDiscount: 'apply' });
    assert.equal(res.errors[0].code, 'admin-required');
    // Changing a started booking's category to consult lowers its total: B17 asks for Admin Mode.
    const other = run('bookings.create', consult({ date: PAST, start: '13:00', end: '13:20', category: 'sync' })).id;
    const up = run('bookings.update', { id: other, category: 'consult' });
    assert.equal(up.errors[0].code, 'admin-required');
    assert.equal(up.errors[0].message, 'Only Admin Mode can lower the charge of a booking that has already started');
  });
});

describe('categories.get and categories.update', () => {
  test('categories.get lists every category\'s policy, or one', () => {
    const all = run('categories.get', {});
    assert.ok(all.ok);
    const consultRow = all.data.categories.find((c) => c.category === 'consult');
    assert.deepEqual(consultRow, { category: 'consult', staffPct: 100, requiresStaff: false, followAssisted: false, billedStaffPct: 100, defaultDiscountPct: 100 });
    assert.deepEqual(run('categories.get', { category: 'training' }).data.categories.map((c) => [c.category, c.followAssisted, c.requiresStaff]), [['training', true, true]]);
    const none = run('categories.get', { category: 'nope' });
    assert.equal(none.errors[0].code, 'not-found');
  });

  test('Admin Mode is asked first, before any other refusal, and nothing is written', () => {
    const res = run('categories.update', { category: 'nope', staffPct: 500 });
    assert.equal(res.errors[0].code, 'admin-required');
    assert.equal(res.errors[0].message, 'Only Admin Mode can change category billing');
  });

  test('each rule, with its code and wording; a field left out is kept', () => {
    const fail = (input) => run('categories.update', input, ADMIN).errors[0];
    assert.deepEqual(fail({ category: 'nope' }).code, 'invalid-value');
    assert.deepEqual([fail({ category: 'consult', defaultDiscountPct: 101 }).code, fail({ category: 'consult', defaultDiscountPct: 101 }).message], ['too-large', '"consult" default discount % must be between 0 and 100']);
    assert.deepEqual([fail({ category: 'consult', staffPct: -1 }).code, fail({ category: 'consult', staffPct: -1 }).field], ['too-small', 'staffPct']);
    assert.equal(fail({ category: 'consult', followAssisted: true }).message, 'Only training can follow the assisted session\'s staff percent');
    const ok = run('categories.update', { category: 'consult', staffPct: 80 }, ADMIN);
    assert.ok(ok.ok, JSON.stringify(ok));
    assert.equal(ok.message, 'Category billing for "consult" saved');
    assert.deepEqual(DB.getCategoryPolicyRaw('consult'), { staff_pct: 80, requires_staff: false, follow_assisted: false, default_discount_pct: 100 });
    assert.ok(Number.isInteger(ok.id));
    const log = DB.row("SELECT * FROM change_log WHERE command='categories.update'");
    assert.deepEqual([log.entity, log.entity_id, log.actor], ['category_policies', ok.id, 'ui']);
  });

  test('sent versus changed: a policy stored outside 0-100 by an older version stays editable in its other fields', () => {
    DB.run("UPDATE category_policies SET staff_pct = 150 WHERE category = 'sync'");
    const res = run('categories.update', { category: 'sync', staffPct: 150, requiresStaff: true }, ADMIN);
    assert.ok(res.ok, JSON.stringify(res));
    assert.deepEqual([DB.getCategoryPolicyRaw('sync').staff_pct, DB.getCategoryPolicyRaw('sync').requires_staff], [150, true]);
  });

  test('a policy change prices new bookings only', () => {
    const old = run('bookings.create', consult()).id;
    assert.ok(run('categories.update', { category: 'consult', defaultDiscountPct: 0 }, ADMIN).ok);
    const fresh = run('bookings.create', consult({ start: '11:00', end: '11:20' })).id;
    assert.deepEqual([meeting(old).total_cost, meeting(fresh).total_cost], [0, 124.2]);
  });
});

describe('categories.updateAll (the Settings card\'s save): all or nothing', () => {
  test('a set whose LAST row is refused writes nothing, not even the rows before it, and names the row', () => {
    const before = DB.rows('SELECT * FROM category_policies ORDER BY category');
    const logs = DB.row('SELECT COUNT(*) AS c FROM change_log').c;
    const res = run('categories.updateAll', { categories: [
      { category: 'consult', defaultDiscountPct: 40 },
      { category: 'sync', staffPct: 50 },
      { category: 'training', defaultDiscountPct: 150 }
    ] }, ADMIN);
    assert.equal(res.ok, false);
    assert.deepEqual(res.errors, [{ code: 'too-large', message: '"training" default discount % must be between 0 and 100', field: 'categories[2].defaultDiscountPct' }]);
    assert.deepEqual(DB.rows('SELECT * FROM category_policies ORDER BY category'), before);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM change_log').c, logs);
  });

  test('a good set saves every row in one go, each logged under its category, the set on a line of its own', () => {
    const res = run('categories.updateAll', { categories: [{ category: 'consult', defaultDiscountPct: 40 }, { category: 'sync', staffPct: 50 }] }, ADMIN);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual([DB.categoryPolicy('consult').default_discount_pct, DB.getCategoryPolicyRaw('sync').staff_pct], [40, 50]);
    assert.deepEqual(DB.rows('SELECT command FROM change_log ORDER BY id').map((r) => r.command), ['categories.update', 'categories.update', 'categories.updateAll']);
  });

  test('a category listed twice is refused; Admin Mode is asked first; the assistant is not offered it', () => {
    assert.equal(run('categories.updateAll', { categories: [{ category: 'consult' }, { category: 'consult', staffPct: 10 }] }, ADMIN).errors[0].code, 'invalid-value');
    assert.equal(run('categories.updateAll', { categories: [{ category: 'nope' }] }).errors[0].code, 'admin-required');
    assert.ok(!Commands.list({ assistant: true }).some((c) => c.name === 'categories.updateAll'));
  });
});

describe('OPEN QUESTION FOR THE OWNER (rulings.md section 7, Q1): the category discount covers instrument time, and the category is anyone\'s choice', () => {
  test('as built: without Admin Mode, an 8-hour instrument booking made in a 100 percent category totals 0', () => {
    // This pins the behaviour AS BUILT, which follows the issue's text ("apply to staff lines and instrument lines") and leaves the
    // category a free choice. The owner may instead choose (b): without Admin Mode the default covers staff lines only, or a discounted
    // category on a booking with a charged instrument needs Admin Mode. If so, this test changes with that ruling.
    const res = run('bookings.create', { title: 'Long scope run', date: FUTURE, start: '08:00', end: '16:00', groupOrg: 'Plain Lab', category: 'consult', instruments: [{ id: ids.scope }] }, { admin: false });
    assert.equal(res.ok, true, JSON.stringify(res));
    const m = meeting(res.id);
    assert.deepEqual([m.subtotal, m.category_discount_pct, m.category_discount_amt, m.total_cost], [1440, 100, 1440, 0]);
    // The same booking in a category with no discount bills 8 h x 180 with overhead and tax.
    const paid = run('bookings.create', { title: 'Long scope run 2', date: '2026-07-02', start: '08:00', end: '16:00', groupOrg: 'Plain Lab', category: 'sync', instruments: [{ id: ids.scope }] }, { admin: false });
    assert.equal(meeting(paid.id).total_cost, 1788.48);
    // And a booking that has not started can be moved INTO the category without Admin Mode (B17 guards only a started booking).
    const moved = run('bookings.update', { id: paid.id, category: 'consult' }, { admin: false });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(meeting(paid.id).total_cost, 0);
  });
});
