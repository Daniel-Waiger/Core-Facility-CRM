/* commands-category-discount.test.js — a booking category's default discount (issue #71).
 *
 * A consult is free but shows what the facility's time is worth: the category's default discount is taken off the STAFF lines of a
 * booking, overhead and tax follow it, and the percent is saved with the booking like the group discount (B4's pattern): an edit keeps it
 * unless the category changes, Admin Mode can revoke or re-apply it on one booking (`categoryDiscount`). The owner's ruling on Q1
 * (2026-12-10): "instruments are always charged, no discount, unless an admin approves it." Instrument lines are charged in full unless
 * Admin Mode approves the category discount on one booking's instruments (`categoryDiscountInstruments`), which is then taken off what the
 * lab's and the manual discount left of them. Rulings: docs/plans/1.14.0-command-layer/rulings.md §7.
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
  const mixed = {
    start: '09:00', end: '11:00', instruments: [{ cost: 180, cost_unit: 'time' }, { cost: 15, cost_unit: 'sample', amount: 4 }], staff: [{ rate: 100 }],
    groupPct: 10, manualPct: 5, rates: { overheadPct: 15, taxPct: 8 }, staffPctFactor: 1, categoryPct: 50
  };
  test('the owner\'s ruling on Q1: it is taken off the staff lines only; the instruments are charged in full', () => {
    // 2 h of a 180/h instrument (360), 4 samples at 15 (60), 2 staff hours at 100 (200): 620. Lab 10 + manual 5 = 15 percent of the
    // instrument TIME only = 54. Category 50 percent of the staff lines (200) = 100. Left 620 - 54 - 100 = 466, overhead 15 percent 69.90,
    // tax 8 percent of 535.90 = 42.872.
    const bom = UI.computeBookingBOM(mixed);
    assert.deepEqual([bom.subtotal, bom.discountAmt, bom.categoryStaffDiscountAmt, bom.categoryInstrumentDiscountAmt, bom.categoryDiscountAmt, bom.afterDiscount, bom.overheadAmt, bom.beforeTax, bom.total],
      [620, 54, 100, 0, 100, 466, 69.9, 535.9, 578.77]);
    assert.equal(bom.categoryInstruments, false);
    // Only the boolean true approves it: anything else is no approval.
    assert.equal(UI.computeBookingBOM(Object.assign({}, mixed, { categoryInstruments: 'yes' })).total, 578.77);
    assert.equal(UI.computeBookingBOM(Object.assign({}, mixed, { categoryInstruments: 1 })).total, 578.77);
  });
  test('with an admin\'s approval it covers the instruments too, after the lab and manual discounts, taking its percent of what they left', () => {
    // Staff part 50 percent of 200 = 100; instrument part 50 percent of (360 + 60 - 54) = 183; together 283 = 50 percent of 620 - 54.
    // Left 283, overhead 15 percent 42.45, tax 8 percent of 325.45 = 26.036.
    const bom = UI.computeBookingBOM(Object.assign({}, mixed, { categoryInstruments: true }));
    assert.deepEqual([bom.subtotal, bom.discountAmt, bom.categoryStaffDiscountAmt, bom.categoryInstrumentDiscountAmt, bom.categoryDiscountAmt, bom.afterDiscount, bom.overheadAmt, bom.beforeTax, bom.total],
      [620, 54, 100, 183, 283, 283, 42.45, 325.45, 351.49]);
    assert.equal(bom.categoryInstruments, true);
  });
  test('left out (every caller that predates it), a percent over 100 or a negative one is 0..100', () => {
    const base = { start: '09:00', end: '11:00', instruments: [{ cost: 150, cost_unit: 'time' }], staff: [{ rate: 95 }], groupPct: 5, manualPct: 0, rates: { overheadPct: 15, taxPct: 8 }, staffPctFactor: 1 };
    const none = UI.computeBookingBOM(base);
    assert.deepEqual([none.subtotal, none.beforeTax, none.total, none.categoryPct, none.categoryDiscountAmt], [490, 546.25, 589.95, 0, 0], 'the regression triple is untouched');
    // 250 is 100: the whole staff line (190) is taken off, the instrument (300, less the lab's 15) is charged in full: 285 + 15 percent + 8 percent.
    assert.equal(UI.computeBookingBOM(Object.assign({ categoryPct: 250 }, base)).total, 353.97);
    assert.equal(UI.computeBookingBOM(Object.assign({ categoryPct: 250, categoryInstruments: true }, base)).total, 0);
    assert.equal(UI.computeBookingBOM(Object.assign({ categoryPct: -20, categoryInstruments: true }, base)).total, 589.95);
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

  test('the discount covers the staff lines; the instruments only with an admin\'s approval, after the lab discount', () => {
    assert.ok(run('categories.update', { category: 'sync', defaultDiscountPct: 50 }, ADMIN).ok);
    const imaging = (extra) => Object.assign({
      title: 'Imaging', date: FUTURE, start: '09:00', end: '11:00', groupOrg: 'Bio Lab', category: 'sync',
      instruments: [{ id: ids.scope }, { id: ids.prep, amount: 4 }], staff: [{ id: ids.sam }]
    }, extra || {});
    const res = run('bookings.create', imaging());
    assert.ok(res.ok, JSON.stringify(res));
    // 360 + 60 + 200 = 620; lab 10 percent of the instrument time 360 = 36; category 50 percent of the staff 200 = 100; left 484; overhead 15
    // percent 72.6 (Bio Lab has no tier, so the legacy 15 percent); tax 8 percent of 556.6 = 44.528.
    let m = meeting(res.id);
    assert.deepEqual([m.subtotal, m.category_discount_amt, m.category_discount_instruments, m.total_before_tax, m.total_cost], [620, 100, 0, 556.6, 601.13]);
    assert.equal(res.data.categoryInstruments, false);
    // Approved in Admin Mode: category 50 percent of the staff 200 and of the instruments' 420 - 36 = 384, so 100 + 192 = 292; overhead 15
    // percent of 292 = 43.8; tax 8 percent of 335.8 = 26.864.
    const ok = run('bookings.create', imaging({ start: '13:00', end: '15:00', categoryDiscountInstruments: true }), ADMIN);
    assert.ok(ok.ok, JSON.stringify(ok));
    m = meeting(ok.id);
    assert.deepEqual([m.subtotal, m.category_discount_amt, m.category_discount_instruments, m.total_before_tax, m.total_cost], [620, 292, 1, 335.8, 362.66]);
    assert.equal(ok.data.categoryInstruments, true);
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

describe('THE OWNER\'S RULING ON Q1 (rulings.md section 7, 2026-12-10): "instruments are always charged, no discount, unless an admin approves it."', () => {
  const scopeRun = (extra) => Object.assign({ title: 'Long scope run', date: FUTURE, start: '08:00', end: '16:00', groupOrg: 'Plain Lab', category: 'consult', instruments: [{ id: ids.scope }] }, extra || {});
  const NOT_ADMIN = { admin: false };
  const APPROVAL_REFUSED = 'Only Admin Mode can approve or withdraw the category discount on a booking\'s instruments';

  test('acceptance 3: a consult with a staff member and a charged instrument, not approved: staff discounted, instrument charged in full with overhead and tax', () => {
    // 20 minutes: staff 100 (the one-hour floor), instrument 180 x 1/3 = 60; subtotal 160. Category 100 percent of the staff 100. Left 60,
    // overhead 15 percent 9, before tax 69, tax 8 percent 5.52, total 74.52.
    const q = run('bookings.price', consult({ instruments: [{ id: ids.scope }] }));
    assert.ok(q.ok, JSON.stringify(q));
    const d = q.data;
    assert.deepEqual([d.subtotal, d.categoryPct, d.categoryStaffDiscountAmt, d.categoryInstrumentDiscountAmt, d.categoryDiscountAmt, d.overheadAmt, d.beforeTax, d.taxAmt, d.total, d.categoryInstruments],
      [160, 100, 100, 0, 100, 9, 69, 5.52, 74.52, false]);
    const res = run('bookings.create', consult({ instruments: [{ id: ids.scope }] }));
    assert.ok(res.ok, JSON.stringify(res));
    const m = meeting(res.id);
    assert.deepEqual([m.subtotal, m.category_discount_pct, m.category_discount_amt, m.category_discount_instruments, m.total_before_tax, m.total_cost], [160, 100, 100, 0, 69, 74.52]);
  });

  test('acceptance 4: the same consult with an admin\'s approval totals 0, and the price check says what the approval takes off the instruments', () => {
    const q = run('bookings.price', consult({ instruments: [{ id: ids.scope }], categoryDiscountInstruments: true }), ADMIN);
    assert.deepEqual([q.data.categoryStaffDiscountAmt, q.data.categoryInstrumentDiscountAmt, q.data.categoryDiscountAmt, q.data.total, q.data.categoryInstruments], [100, 60, 160, 0, true]);
    const res = run('bookings.create', consult({ instruments: [{ id: ids.scope }], categoryDiscountInstruments: true }), ADMIN);
    assert.ok(res.ok, JSON.stringify(res));
    const m = meeting(res.id);
    assert.deepEqual([m.subtotal, m.category_discount_amt, m.category_discount_instruments, m.total_cost], [160, 160, 1, 0]);
    // Approved on an existing booking (an edit), the same.
    const id = run('bookings.create', consult({ start: '11:00', end: '11:20', instruments: [{ id: ids.scope }] })).id;
    assert.equal(meeting(id).total_cost, 74.52);
    const up = run('bookings.update', { id, categoryDiscountInstruments: true }, ADMIN);
    assert.ok(up.ok, JSON.stringify(up));
    assert.deepEqual([up.data.repriced, up.data.categoryInstruments, meeting(id).category_discount_instruments, meeting(id).total_cost], [true, true, 1, 0]);
  });

  test('without Admin Mode no sequence of create, category change and edit discounts an instrument line through the category', () => {
    // An 8-hour instrument booking made in a 100 percent category: the instrument is charged in full, 8 h x 180 with overhead and tax.
    const res = run('bookings.create', scopeRun(), NOT_ADMIN);
    assert.equal(res.ok, true, JSON.stringify(res));
    const id = res.id;
    assert.deepEqual([meeting(id).subtotal, meeting(id).category_discount_pct, meeting(id).category_discount_amt, meeting(id).total_cost], [1440, 100, 0, 1788.48]);
    // The same booking in a category with no discount bills exactly the same.
    const paid = run('bookings.create', scopeRun({ title: 'Long scope run 2', date: '2026-07-02', category: 'sync' }), NOT_ADMIN);
    assert.equal(meeting(paid.id).total_cost, 1788.48);
    // Moved into the category, back out, and in again; its times and instrument changed; a staff member added: never an instrument discount.
    const steps = [
      { id: paid.id, category: 'consult' },
      { id: paid.id, category: 'sync' },
      { id: paid.id, category: 'consult', end: '15:00' },
      { id: paid.id, instruments: [{ id: ids.scope }, { id: ids.prep, amount: 3 }] },
      { id: paid.id, staff: [{ id: ids.sam }] },
      { id, title: 'Renamed', end: '17:00' }
    ];
    for (const step of steps) {
      const r = run('bookings.update', step, NOT_ADMIN);
      assert.equal(r.ok, true, JSON.stringify([step, r]));
      for (const m of [meeting(id), meeting(paid.id)]) {
        assert.equal(Number(m.category_discount_instruments) || 0, 0, JSON.stringify(step));
        // Whatever the category takes off is the staff part only: no more than the staff lines.
        const staff = DB.row('SELECT COALESCE(SUM(line_cost), 0) AS s FROM meeting_staff WHERE meeting_id=?', [m.id]).s;
        assert.ok((Number(m.category_discount_amt) || 0) <= staff + 1e-9, JSON.stringify([step, m.category_discount_amt, staff]));
      }
    }
    // 7 h x 180 = 1260, 3 samples at 15 = 45, staff 7 h at 100 = 700 discounted in full: 1305 + 15 percent + 8 percent.
    assert.deepEqual([meeting(paid.id).subtotal, meeting(paid.id).category_discount_amt, meeting(paid.id).total_cost], [2005, 700, 1620.81]);
    assert.equal(meeting(id).total_cost, 2012.04); // 9 h x 180 = 1620 + 15 percent + 8 percent
  });

  test('starting from a booking an admin approved, no edit or sequence of edits without Admin Mode discounts more instrument charge than was approved', () => {
    // Approved in Admin Mode: a 20-minute consult with Scope in Bio Lab (10 percent off instrument time): the approval takes 60 - 6 = 54 off the instruments.
    const approve = (date) => run('bookings.create', consult({ date, groupOrg: 'Bio Lab', instruments: [{ id: ids.scope }], categoryDiscountInstruments: true }), ADMIN).id;
    const instrumentPart = (id) => {
      const m = meeting(id);
      const staff = DB.row('SELECT COALESCE(SUM(line_cost), 0) AS s FROM meeting_staff WHERE meeting_id=?', [id]).s;
      return Math.round(((Number(m.category_discount_amt) || 0) - staff * (Number(m.category_discount_pct) || 0) / 100) * 100) / 100;
    };
    const steps = [
      { staff: [{ id: ids.sam, start: '09:00', end: '09:10' }] },    // the instruments untouched: kept
      { end: '09:10' },                                              // shorter: kept, less taken off
      { end: '09:20' },                                              // back to the length approved: a rise from what it now holds
      { end: '17:00' },
      { instruments: [{ id: ids.scope }, { id: ids.prep, amount: 50 }] },
      { instruments: [{ id: ids.prep, amount: 1 }] },
      { groupOrg: 'Plain Lab' },
      { category: 'sync' }, { category: 'consult' },
      { categoryDiscountInstruments: true },                         // a new approval without Admin Mode: refused, nothing written
      { title: 'Renamed', end: '20:00', instruments: [{ id: ids.prep, amount: 400 }] }
    ];
    // Each edit alone, from the approved booking...
    steps.forEach((step, i) => {
      const id = approve('2026-07-' + String(i + 2).padStart(2, '0'));
      assert.equal(instrumentPart(id), 54);
      const r = run('bookings.update', Object.assign({ id }, step), NOT_ADMIN);
      if (!r.ok) assert.equal(r.errors[0].code, 'admin-required', JSON.stringify([step, r]));
      assert.ok(instrumentPart(id) <= 54 + 1e-9, JSON.stringify([step, instrumentPart(id), meeting(id)]));
    });
    // ...and all of them in a row, each measured against the least the approval has covered so far.
    const id = approve('2026-07-30');
    let most = 54;
    for (const step of steps) {
      const r = run('bookings.update', Object.assign({ id }, step), NOT_ADMIN);
      if (!r.ok) assert.equal(r.errors[0].code, 'admin-required', JSON.stringify([step, r]));
      assert.ok(instrumentPart(id) <= most + 1e-9, JSON.stringify([step, instrumentPart(id), most, meeting(id)]));
      most = Math.min(most, instrumentPart(id));
    }
    assert.deepEqual([meeting(id).category_discount_instruments, instrumentPart(id)], [0, 0]);
  });

  test('sending the approval without Admin Mode is admin-required, on create and update, either way, and nothing is written', () => {
    const before = DB.row('SELECT COUNT(*) AS c FROM meetings').c;
    const cr = run('bookings.create', scopeRun({ categoryDiscountInstruments: true }), NOT_ADMIN);
    assert.deepEqual(cr.errors, [{ code: 'admin-required', message: APPROVAL_REFUSED }]);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM meetings').c, before);
    const id = run('bookings.create', scopeRun()).id;
    const approved = run('bookings.create', scopeRun({ date: '2026-07-03', categoryDiscountInstruments: true }), ADMIN).id;
    const snap = () => JSON.stringify([meeting(id), meeting(approved), DB.rows('SELECT * FROM meeting_instruments ORDER BY rowid')]);
    const was = snap();
    const logs = DB.row('SELECT COUNT(*) AS c FROM change_log').c;
    for (const [target, value] of [[id, true], [approved, false]]) {
      const r = run('bookings.update', { id: target, categoryDiscountInstruments: value }, NOT_ADMIN);
      assert.deepEqual(r.errors, [{ code: 'admin-required', message: APPROVAL_REFUSED }]);
      // The same with the category or a discount changed too, and as a dry run.
      assert.equal(run('bookings.update', { id: target, title: 'x', categoryDiscountInstruments: value }, { admin: false, dryRun: true }).errors[0].code, 'admin-required');
    }
    // A category change with the approval sent again is a new approval: Admin Mode.
    assert.equal(run('bookings.update', { id: approved, category: 'sync', categoryDiscountInstruments: true }, NOT_ADMIN).errors[0].code, 'admin-required');
    assert.equal(snap(), was);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM change_log').c, logs);
    // Sending what the booking already holds is no decision (an echo): no Admin Mode needed, nothing changes.
    assert.ok(run('bookings.update', { id, title: 'Echo', categoryDiscountInstruments: false }, NOT_ADMIN).ok);
    assert.ok(run('bookings.update', { id: approved, title: 'Echo 2', categoryDiscountInstruments: true }, NOT_ADMIN).ok);
    assert.deepEqual([meeting(id).category_discount_instruments, meeting(approved).category_discount_instruments, meeting(approved).total_cost], [0, 1, 0]);
  });

  test('an approval is kept like the booking\'s other priced inputs: an unrelated edit keeps the row as it is, a re-price that does not raise the instruments\' charge keeps it, and the policy moving does not touch it', () => {
    const id = run('bookings.create', consult({ instruments: [{ id: ids.scope }], categoryDiscountInstruments: true }), ADMIN).id;
    assert.ok(run('categories.update', { category: 'consult', defaultDiscountPct: 50 }, ADMIN).ok);
    const was = JSON.stringify(meeting(id));
    const r1 = run('bookings.update', { id, title: 'Renamed' }, NOT_ADMIN);
    assert.deepEqual([r1.data.repriced, meeting(id).category_discount_instruments, meeting(id).total_cost], [false, 1, 0]);
    assert.equal(JSON.stringify(Object.assign({}, meeting(id), { title: 'Consult', updated_at: null })), JSON.stringify(Object.assign(JSON.parse(was), { updated_at: null })));
    // A change of time that does not lengthen the instrument time re-prices: the booking keeps its own percent (100) and its approval.
    assert.ok(run('bookings.update', { id, staff: [{ id: ids.sam, start: '09:00', end: '09:10' }] }, NOT_ADMIN).ok);
    assert.deepEqual([meeting(id).category_discount_pct, meeting(id).category_discount_instruments, meeting(id).total_cost], [100, 1, 0]);
  });

  describe('D-o (rulings section 7): an approval covers the instruments\' charge as it stood when Admin Mode approved it', () => {
    const approved = (extra) => run('bookings.create', consult(Object.assign({ instruments: [{ id: ids.scope }], categoryDiscountInstruments: true }, extra || {})), ADMIN).id;
    // The three reproductions of the review: an instrument added, the booking lengthened, a per-unit amount raised.
    const RAISES_OF = () => [
      ['an instrument added', {}, { instruments: [{ id: ids.scope }, { id: ids.prep, amount: 3 }] }],
      ['the booking lengthened', {}, { end: '10:00' }],
      ['a per-unit amount raised', { instruments: [{ id: ids.scope }, { id: ids.prep, amount: 2 }] }, { instruments: [{ id: ids.scope }, { id: ids.prep, amount: 5 }] }]
    ];
    // Without Admin Mode the approval is dropped and the instruments are charged in full: staff discounted, instruments + 15 percent + 8 percent.
    //   added:      scope 60 + 3 x 15 = 105 -> 120.75 -> 130.41
    //   lengthened: one hour, scope 180 (staff 100 for its hour, discounted) -> 207 -> 223.56
    //   raised:     scope 60 + 5 x 15 = 135 -> 155.25 -> 167.67
    const CHARGED = [130.41, 223.56, 167.67];

    test('without Admin Mode: the approval is dropped (not refused), the instruments are charged in full, and the price check said so first', () => {
      RAISES_OF().forEach(([what, made, edit], i) => {
        const id = approved(Object.assign({ date: '2026-07-0' + (i + 1) }, made));
        assert.equal(meeting(id).total_cost, 0, what);
        const q = run('bookings.price', Object.assign({ id }, edit), NOT_ADMIN);
        assert.ok(q.ok, JSON.stringify(q));
        assert.deepEqual([q.data.categoryInstrumentsDropped, q.data.categoryInstruments, q.data.categoryInstrumentDiscountAmt, q.data.total], [true, false, 0, CHARGED[i]], what);
        const r = run('bookings.update', Object.assign({ id }, edit), NOT_ADMIN);
        assert.ok(r.ok, JSON.stringify([what, r]));
        assert.equal(r.data.categoryInstruments, false, what);
        const m = meeting(id);
        assert.deepEqual([m.category_discount_instruments, m.category_discount_amt, m.total_cost], [0, 100, CHARGED[i]], what);
      });
    });

    test('with Admin Mode the same edits keep the approval (an Admin Mode decision), and the booking stays free', () => {
      RAISES_OF().forEach(([what, made, edit], i) => {
        const id = approved(Object.assign({ date: '2026-07-1' + (i + 1) }, made));
        const q = run('bookings.price', Object.assign({ id }, edit), ADMIN);
        assert.deepEqual([q.data.categoryInstrumentsDropped, q.data.categoryInstruments, q.data.total], [false, true, 0], what);
        const r = run('bookings.update', Object.assign({ id }, edit), ADMIN);
        assert.ok(r.ok, JSON.stringify([what, r]));
        assert.deepEqual([meeting(id).category_discount_instruments, meeting(id).total_cost], [1, 0], what);
      });
    });

    test('without Admin Mode an edit that leaves the instruments\' charge as it is or lowers it keeps the approval', () => {
      const id = approved({ instruments: [{ id: ids.scope }, { id: ids.prep, amount: 5 }] });
      for (const edit of [
        { instruments: [{ id: ids.scope }, { id: ids.prep, amount: 2 }] }, // lower: 60 + 30
        { end: '09:10' },                                                  // shorter: scope 30 + 30
        { staff: [], category: 'consult', end: '09:10', instruments: [{ id: ids.scope }, { id: ids.prep, amount: 2 }] }, // the same charge, staff removed
        { instruments: [{ id: ids.prep, amount: 2 }] }                     // an instrument removed
      ]) {
        const r = run('bookings.update', Object.assign({ id }, edit), NOT_ADMIN);
        assert.ok(r.ok, JSON.stringify([edit, r]));
        assert.deepEqual([meeting(id).category_discount_instruments, meeting(id).total_cost], [1, 0], JSON.stringify(edit));
      }
      // ...and once lowered, raising it back above what it now holds is a rise: the approval follows the charge it last stood at.
      const r = run('bookings.update', { id, instruments: [{ id: ids.prep, amount: 3 }] }, NOT_ADMIN);
      assert.ok(r.ok, JSON.stringify(r));
      assert.equal(meeting(id).category_discount_instruments, 0);
    });

    test('a lab with a smaller discount raises what the approval would take off the instruments: dropped without Admin Mode', () => {
      // Bio Lab takes 10 percent off instrument time: scope 60 - 6 = 54 approved. Plain Lab takes nothing: 60.
      const id = approved({ groupOrg: 'Bio Lab', start: '09:00', end: '09:20' });
      assert.equal(meeting(id).total_cost, 0);
      assert.ok(run('bookings.update', { id, groupOrg: 'Plain Lab' }, NOT_ADMIN).ok);
      assert.deepEqual([meeting(id).category_discount_instruments, meeting(id).total_cost], [0, 74.52]);
      // The other way (a larger discount) is a lower charge, kept.
      const id2 = approved({ date: '2026-07-02' });
      assert.ok(run('bookings.update', { id: id2, groupOrg: 'Bio Lab' }, NOT_ADMIN).ok);
      assert.deepEqual([meeting(id2).category_discount_instruments, meeting(id2).total_cost], [1, 0]);
    });

    test('sending true again without Admin Mode does not keep it when the charge rises: admin-required, nothing written', () => {
      const id = approved();
      const was = JSON.stringify(meeting(id));
      const r = run('bookings.update', { id, end: '10:00', categoryDiscountInstruments: true }, NOT_ADMIN);
      assert.deepEqual(r.errors, [{ code: 'admin-required', message: 'Only Admin Mode can keep the category discount on a booking\'s instruments when their charge goes up' }]);
      assert.equal(JSON.stringify(meeting(id)), was);
      // The echo with no rise is still no decision.
      assert.ok(run('bookings.update', { id, title: 'Echo', categoryDiscountInstruments: true }, NOT_ADMIN).ok);
      assert.ok(run('bookings.update', { id, end: '09:10', categoryDiscountInstruments: true }, NOT_ADMIN).ok);
      assert.deepEqual([meeting(id).category_discount_instruments, meeting(id).total_cost], [1, 0]);
    });

    test('B11 and B17: a cancelled booking stays locked; a started one is not refused, because dropping only raises its total', () => {
      const id = approved();
      assert.ok(run('bookings.cancel', { id }, { confirmed: ['cancel'] }).ok);
      assert.equal(run('bookings.update', { id, end: '10:00' }, NOT_ADMIN).errors[0].code, 'cancelled-locked');
      assert.equal(meeting(id).category_discount_instruments, 1);
      const past = approved({ date: PAST });
      const r = run('bookings.update', { id: past, end: '10:00' }, NOT_ADMIN);
      assert.ok(r.ok, JSON.stringify(r));
      assert.deepEqual([meeting(past).category_discount_instruments, meeting(past).total_cost], [0, 223.56]);
    });

    test('the assistant: without the grant the rise drops the approval at the dry run and the real run; with it the change needs Admin Mode', async () => {
      const id = approved();
      const dry = await Commands.runExternal('bookings.update', { id, end: '10:00' }, { now: NOW, dryRun: true }, { approve: async () => true });
      assert.ok(dry.ok && dry.dryRun, JSON.stringify(dry));
      assert.deepEqual([dry.data.categoryInstruments, dry.data.total], [false, 223.56]);
      assert.equal(Commands.forPerson(dry).needsAdmin, undefined);
      assert.equal(meeting(id).category_discount_instruments, 1);
      const done = await Commands.runExternal('bookings.update', { id, end: '10:00' }, { now: NOW }, { approve: async () => true });
      assert.ok(done.ok, JSON.stringify(done));
      assert.deepEqual([meeting(id).category_discount_instruments, meeting(id).total_cost], [0, 223.56]);
      // With the grant: kept, and the request is marked as needing Admin Mode, its question put to a person.
      const id2 = approved({ date: '2026-07-02' });
      const asked = [];
      const dry2 = await Commands.runExternal('bookings.update', { id: id2, end: '10:00' }, { now: NOW, dryRun: true }, { admin: true, approve: async () => true });
      assert.ok(dry2.ok, JSON.stringify(dry2));
      assert.equal(Commands.forPerson(dry2).needsAdmin, true);
      assert.equal(dry2.data.categoryInstruments, true);
      assert.ok((dry2.wouldAsk || []).some((q) => q.code === 'admin-decision'), JSON.stringify(dry2.wouldAsk));
      const done2 = await Commands.runExternal('bookings.update', { id: id2, end: '10:00' }, { now: NOW }, { admin: true, approve: async (q) => { asked.push(q); return true; } });
      assert.ok(done2.ok, JSON.stringify(done2));
      assert.ok(asked.some((q) => q.code === 'admin-decision' && /keep the category discount on a booking's instruments when their charge goes up/.test(q.message)), JSON.stringify(asked));
      assert.deepEqual([meeting(id2).category_discount_instruments, meeting(id2).total_cost], [1, 0]);
    });

    /* Second review of 1b39c11: the stored side of D-o was rebuilt from the saved instrument lines, sorted into time-billed and per-unit by
       each instrument's CURRENT unit, and the lab's discount taken off the time-billed part. After an admin moved an instrument from "time"
       to a per-unit unit the stored charge read too high (the saved line lost its lab discount in that sum), and an edit without Admin Mode
       kept the approval while the instruments' discount doubled. The stored side is now what the booking stored: its category discount less
       the staff part. */
    describe('an admin-side change between the approval and the edit (second review of 1b39c11)', () => {
      const halfLab = () => { DB.setGroupDiscount('Half Lab', 50); DB.addVocab('ORG', 'Half Lab'); };
      // A one-hour consult in Half Lab (50 percent off instrument time) with Sam (100 an hour), approved in Admin Mode.
      const hour = (extra) => run('bookings.create', consult(Object.assign({ start: '09:00', end: '10:00', groupOrg: 'Half Lab', categoryDiscountInstruments: true }, extra)), ADMIN).id;
      const row = (id) => { const m = meeting(id); return [m.category_discount_instruments, m.category_discount_amt, m.total_cost]; };

      test('the reproduction: Scope moved from time to per-unit; an edit without Admin Mode cannot take more than the 90 approved off it', () => {
        halfLab();
        const id = hour({ instruments: [{ id: ids.scope }] });
        // Staff 100 off; Scope 180 - 90 (the lab) = 90 off: 190 taken off, total 0.
        assert.deepEqual(row(id), [1, 190, 0]);
        assert.ok(run('instruments.update', { id: ids.scope, costUnit: 'unit' }, ADMIN).ok);
        // One sample at 180 is 180 of instrument charge: more than the 90 approved. Dropped, and the price check said so first.
        const edit = { id, instruments: [{ id: ids.scope, amount: 1 }] };
        const q = run('bookings.price', edit, NOT_ADMIN);
        assert.deepEqual([q.data.categoryInstrumentsDropped, q.data.categoryInstrumentsNeedsAdmin, q.data.categoryInstrumentDiscountAmt, q.data.total], [true, false, 0, 223.56]);
        assert.ok(run('bookings.update', edit, NOT_ADMIN).ok);
        // Staff discounted (100); Scope 180 charged in full, + 15 percent overhead = 207, + 8 percent tax = 223.56.
        assert.deepEqual(row(id), [0, 100, 223.56]);
        // Half a sample is 90 of charge: what was approved, so kept, and 90 is still all it takes off the instruments.
        const id2 = hour({ date: '2026-07-02', instruments: [{ id: ids.prep, amount: 1 }] });
        assert.ok(run('instruments.update', { id: ids.prep, costUnit: 'time', cost: 180 }, ADMIN).ok);
        // (A staff window re-prices it: a time-billed line's amount is not a priced input, so the instrument list alone would keep the saved total.)
        assert.ok(run('bookings.update', { id: id2, instruments: [{ id: ids.prep }], staff: [{ id: ids.sam, start: '09:00', end: '09:30' }] }, NOT_ADMIN).ok);
        // Prep was approved at one sample, 15 off. Now 180 an hour less the lab's 50 percent = 90: more than 15, dropped.
        // 90 + 15 percent = 103.50, + 8 percent = 111.78.
        assert.deepEqual(row(id2), [0, 100, 111.78]);
        const id3 = hour({ date: '2026-07-03', instruments: [{ id: ids.scope, amount: 1 }] });
        // Approved after the change: one sample at 180, all 180 off (no lab discount on a per-unit line); total 0.
        assert.deepEqual(row(id3), [1, 280, 0]);
        assert.ok(run('bookings.update', { id: id3, instruments: [{ id: ids.scope, amount: 0.5 }] }, NOT_ADMIN).ok);
        assert.deepEqual(row(id3), [1, 190, 0]);
      });

      test('the reverse: an instrument moved from per-unit to time keeps the approval while it takes no more than was approved', () => {
        halfLab();
        // Prep: 4 samples at 15 = 60, approved: 60 off the instruments, 100 off staff: 160, total 0.
        const id = hour({ instruments: [{ id: ids.prep, amount: 4 }] });
        assert.deepEqual(row(id), [1, 160, 0]);
        // Prep now bills 90 an hour: one hour, less the lab's 50 percent, is 45 of charge, under the 60 approved. Kept (the version that
        // sorted saved lines by today's unit read the stored 60 as time, took the lab's half off, and dropped this approval for nothing).
        assert.ok(run('instruments.update', { id: ids.prep, costUnit: 'time', cost: 90 }, ADMIN).ok);
        // (A staff window re-prices it: a time-billed line's amount is not a priced input, so the instrument list alone would keep the saved total.)
        const edit = { id, instruments: [{ id: ids.prep }], staff: [{ id: ids.sam, start: '09:00', end: '09:30' }] };
        const q = run('bookings.price', edit, NOT_ADMIN);
        assert.deepEqual([q.data.frozen, q.data.categoryInstrumentsDropped, q.data.categoryInstruments, q.data.total], [false, false, true, 0]);
        assert.ok(run('bookings.update', edit, NOT_ADMIN).ok);
        assert.deepEqual(row(id), [1, 145, 0]);
        // At 150 an hour it is 75 of charge, over the 45 the approval now covers: dropped. 150 - 75 = 75, + 15 percent = 86.25, + 8 percent = 93.15.
        assert.ok(run('instruments.update', { id: ids.prep, cost: 150 }, ADMIN).ok);
        assert.ok(run('bookings.update', { id, end: '09:59' }, NOT_ADMIN).ok);
        // 59 minutes: Prep 147.50 less half = 73.75, over 45: dropped. Staff still bills its one hour (100, discounted). 73.75 + 15 percent
        // = 84.81, + 8 percent = 91.60.
        assert.deepEqual(row(id), [0, 100, 91.6]);
      });

      test('property: whatever an admin changes in between (unit, rate, the lab\'s standing discount, a tier and its rate), no edit without Admin Mode takes more off the instruments than was approved', () => {
        halfLab();
        const instrumentPart = (id) => {
          const m = meeting(id);
          const staff = DB.row('SELECT COALESCE(SUM(line_cost), 0) AS s FROM meeting_staff WHERE meeting_id=?', [id]).s;
          return Math.round(((Number(m.category_discount_amt) || 0) - staff * (Number(m.category_discount_pct) || 0) / 100) * 100) / 100;
        };
        DB.run("INSERT INTO pricing_tiers (name, overhead_pct) VALUES ('Dear', 20)");
        const tier = DB.row('SELECT last_insert_rowid() AS id').id;
        // Every case starts from the instruments, Half Lab's discount and its tier as seeded: the admin-side change of the case before is put back.
        const restore = () => {
          DB.run("UPDATE instruments SET cost=180, cost_unit='time' WHERE id=?", [ids.scope]);
          DB.run("UPDATE instruments SET cost=15, cost_unit='sample' WHERE id=?", [ids.prep]);
          DB.run('DELETE FROM instrument_tier_rates'); DB.setGroupTier('Half Lab', null); DB.setGroupDiscount('Half Lab', 50);
        };
        const ADMIN_CHANGES = [
          ['Scope to per-unit', () => run('instruments.update', { id: ids.scope, costUnit: 'unit' }, ADMIN)],
          ['Prep to time', () => run('instruments.update', { id: ids.prep, costUnit: 'time', cost: 120 }, ADMIN)],
          ['Scope rate up', () => run('instruments.update', { id: ids.scope, cost: 400 }, ADMIN)],
          ['Prep rate up', () => run('instruments.update', { id: ids.prep, cost: 60 }, ADMIN)],
          ['Scope rate down', () => run('instruments.update', { id: ids.scope, cost: 20 }, ADMIN)],
          ['the lab\'s standing discount to 0', () => { DB.setGroupDiscount('Half Lab', 0); return { ok: true }; }],
          ['a tier with a higher rate', () => { DB.setGroupTier('Half Lab', tier); return run('instruments.update', { id: ids.scope, tierRates: [{ tierId: tier, rate: 500 }] }, ADMIN); }]
        ];
        const STEPS = [
          { staff: [{ id: ids.sam, start: '09:00', end: '09:30' }] },
          { end: '09:30' }, { end: '10:00' }, { end: '17:00' },
          { instruments: [{ id: ids.scope, amount: 1 }, { id: ids.prep, amount: 4 }] },
          { instruments: [{ id: ids.scope, amount: 3 }, { id: ids.prep, amount: 9 }] },
          { instruments: [{ id: ids.prep, amount: 2 }] },
          { groupOrg: 'Plain Lab' }, { groupOrg: 'Half Lab' },
          { category: 'sync' }, { category: 'consult' },
          { categoryDiscountInstruments: true },
          { title: 'Renamed', end: '20:00', instruments: [{ id: ids.scope, amount: 2 }, { id: ids.prep, amount: 40 }] }
        ];
        let day = 0;
        const approve = () => {
          day += 1;
          const date = `2026-${String(7 + Math.floor(day / 28)).padStart(2, '0')}-${String(1 + (day % 28)).padStart(2, '0')}`;
          return hour({ date, instruments: [{ id: ids.scope }, { id: ids.prep, amount: 4 }] });
        };
        for (const [what, change] of ADMIN_CHANGES) {
          // Each edit alone after the change...
          for (const step of STEPS) {
            restore();
            const id = approve();
            const approved = instrumentPart(id);
            assert.equal(approved, 150, what); // Scope 180 - 90 + Prep 60
            assert.ok(change().ok, what);
            const q = run('bookings.price', Object.assign({ id }, step), NOT_ADMIN);
            const r = run('bookings.update', Object.assign({ id }, step), NOT_ADMIN);
            if (!r.ok) assert.equal(r.errors[0].code, 'admin-required', JSON.stringify([what, step, r]));
            else assert.equal(q.data.frozen ? q.data.saved.total : q.data.total, meeting(id).total_cost, JSON.stringify([what, step, 'the price check and Save agree']));
            assert.ok(instrumentPart(id) <= approved + 1e-9, JSON.stringify([what, step, instrumentPart(id), meeting(id)]));
          }
          // ...and all of them in a row, each measured against the least the approval has covered so far.
          restore();
          const id = approve();
          let most = instrumentPart(id);
          assert.ok(change().ok, what);
          for (const step of STEPS) {
            const r = run('bookings.update', Object.assign({ id }, step), NOT_ADMIN);
            if (!r.ok) assert.equal(r.errors[0].code, 'admin-required', JSON.stringify([what, step, r]));
            assert.ok(instrumentPart(id) <= most + 1e-9, JSON.stringify([what, step, instrumentPart(id), most, meeting(id)]));
            most = Math.min(most, instrumentPart(id));
          }
        }
      });
    });

    test('the price check says when Save would refuse the approval for lack of Admin Mode (categoryInstrumentsNeedsAdmin), with the caller\'s Admin Mode', () => {
      const id = approved();
      // Include clicked in Admin Mode, then the booking lengthened with Admin Mode off: keeping the approval needs Admin Mode.
      const kept = { id, end: '10:00', categoryDiscountInstruments: true };
      const off = run('bookings.price', kept, NOT_ADMIN);
      assert.deepEqual([off.data.categoryInstrumentsNeedsAdmin, off.data.categoryInstrumentsDropped], [true, false]);
      assert.equal(run('bookings.update', kept, NOT_ADMIN).errors[0].code, 'admin-required');
      const on = run('bookings.price', kept, ADMIN);
      assert.deepEqual([on.data.categoryInstrumentsNeedsAdmin, on.data.total], [false, 0]);
      // Withdrawing (or approving) without Admin Mode: the same.
      assert.equal(run('bookings.price', { id, categoryDiscountInstruments: false }, NOT_ADMIN).data.categoryInstrumentsNeedsAdmin, true);
      // Lengthened with no click and Admin Mode off: dropped, which needs nothing (the price check agrees with Save).
      const plain = run('bookings.price', { id, end: '10:00' }, NOT_ADMIN);
      assert.deepEqual([plain.data.categoryInstrumentsNeedsAdmin, plain.data.categoryInstrumentsDropped, plain.data.total], [false, true, 223.56]);
      // An echo of the stored approval with no rise needs nothing.
      assert.equal(run('bookings.price', { id, title: 'x', categoryDiscountInstruments: true }, NOT_ADMIN).data.categoryInstrumentsNeedsAdmin, false);
    });

    test('issue 5: "revoke" with the approval sent, without Admin Mode, is told about Admin Mode first', () => {
      const id = approved();
      const r = run('bookings.update', { id, categoryDiscount: 'revoke', categoryDiscountInstruments: true }, NOT_ADMIN);
      assert.deepEqual(r.errors, [{ code: 'admin-required', message: 'Only Admin Mode can revoke or re-apply a booking category\'s discount' }]);
      const c = run('bookings.create', consult({ categoryDiscount: 'revoke', categoryDiscountInstruments: true }), NOT_ADMIN);
      assert.equal(c.errors[0].code, 'admin-required');
    });
  });

  test('DEFAULT: a change of category drops the approval (it was for the old category\'s discount), unless the same Admin Mode request sets it again', () => {
    const id = run('bookings.create', consult({ instruments: [{ id: ids.scope }], categoryDiscountInstruments: true }), ADMIN).id;
    assert.ok(run('categories.update', { category: 'sync', defaultDiscountPct: 100 }, ADMIN).ok);
    const r = run('bookings.update', { id, category: 'sync' }, NOT_ADMIN);
    assert.ok(r.ok, JSON.stringify(r));
    assert.deepEqual([r.data.categoryInstruments, meeting(id).category_discount_instruments, meeting(id).total_cost], [false, 0, 74.52]);
    // Back to consult: still not approved.
    assert.ok(run('bookings.update', { id, category: 'consult' }, NOT_ADMIN).ok);
    assert.deepEqual([meeting(id).category_discount_instruments, meeting(id).total_cost], [0, 74.52]);
    // In Admin Mode, a change of category with the approval sent in the same request keeps the instruments discounted.
    assert.ok(run('bookings.update', { id, category: 'sync', categoryDiscountInstruments: true }, ADMIN).ok);
    assert.deepEqual([meeting(id).category, meeting(id).category_discount_instruments, meeting(id).total_cost], ['sync', 1, 0]);
  });

  test('DEFAULT: "revoke" removes the whole category discount, the approval with it; sending both is refused; "apply" does not bring the approval back', () => {
    const id = run('bookings.create', consult({ instruments: [{ id: ids.scope }], categoryDiscountInstruments: true }), ADMIN).id;
    const both = run('bookings.update', { id, categoryDiscount: 'revoke', categoryDiscountInstruments: true }, ADMIN);
    assert.deepEqual(both.errors, [{ code: 'invalid-value', message: 'A revoked category discount cannot cover the instruments: leave out the approval, or do not revoke', field: 'categoryDiscountInstruments' }]);
    assert.equal(meeting(id).category_discount_instruments, 1);
    assert.ok(run('bookings.update', { id, categoryDiscount: 'revoke' }, ADMIN).ok);
    // 160 + 15 percent + 8 percent.
    assert.deepEqual([meeting(id).category_discount_pct, meeting(id).category_discount_instruments, meeting(id).total_cost], [0, 0, 198.72]);
    assert.ok(run('bookings.update', { id, categoryDiscount: 'apply' }, ADMIN).ok);
    assert.deepEqual([meeting(id).category_discount_pct, meeting(id).category_discount_instruments, meeting(id).total_cost], [100, 0, 74.52]);
  });

  test('B11: a cancelled booking\'s approval is locked with the rest of its money', () => {
    const id = run('bookings.create', consult({ instruments: [{ id: ids.scope }] })).id;
    assert.ok(run('bookings.cancel', { id }, { confirmed: ['cancel'] }).ok);
    const before = JSON.stringify(meeting(id));
    const res = run('bookings.update', { id, categoryDiscountInstruments: true }, ADMIN);
    assert.equal(res.errors[0].code, 'cancelled-locked');
    assert.equal(JSON.stringify(meeting(id)), before);
    assert.equal(run('bookings.price', { id, categoryDiscountInstruments: true }, ADMIN).data.wouldBeRefused, true);
  });

  test('B17: approving the instruments of a booking that has started lowers its total, which is Admin Mode anyway', () => {
    const id = run('bookings.create', consult({ date: PAST, instruments: [{ id: ids.scope }] })).id;
    assert.equal(run('bookings.update', { id, categoryDiscountInstruments: true }).errors[0].code, 'admin-required');
    assert.ok(run('bookings.update', { id, categoryDiscountInstruments: true }, ADMIN).ok);
    assert.equal(meeting(id).total_cost, 0);
  });

  test('a booking saved before the ruling reads as not approved, and a re-price does not approve it', () => {
    // An older shape: the column was never written (NULL), the consult's instrument discounted by the category as 1.20.0 drafts priced it.
    DB.run(`INSERT INTO meetings (title, date, start_time, end_time, group_org, category, subtotal, total_before_tax, total_cost, category_staff_pct, category_discount_pct, category_discount_amt, category_discount_instruments)
            VALUES ('Old consult', ?, '09:00', '09:20', 'Plain Lab', 'consult', 160, 0, 0, 100, 100, 160, NULL)`, [FUTURE]);
    const id = DB.row('SELECT last_insert_rowid() AS id').id;
    DB.run('INSERT INTO meeting_staff (meeting_id, person_id, start_time, end_time, line_cost) VALUES (?,?,?,?,?)', [id, ids.sam, '', '', 100]);
    DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id, amount, line_cost) VALUES (?,?,?,?)', [id, ids.scope, 0, 60]);
    // An unrelated edit keeps everything as stored, NULL included.
    assert.ok(run('bookings.update', { id, title: 'Old consult, renamed' }).ok);
    assert.deepEqual([meeting(id).category_discount_instruments, meeting(id).total_cost], [null, 0]);
    // A re-price charges the instrument (the booking holds no approval) and leaves the column as it was.
    assert.ok(run('bookings.update', { id, end: '09:40' }, ADMIN).ok);
    assert.deepEqual([meeting(id).category_discount_instruments, meeting(id).category_discount_amt, meeting(id).total_cost], [null, 100, 149.04]);
  });

  test('the assistant: without the Admin Mode grant the approval is refused at once; with it the change waits for a person and is then done', async () => {
    const id = run('bookings.create', consult({ instruments: [{ id: ids.scope }] })).id;
    const before = JSON.stringify(meeting(id));
    const refused = await Commands.runExternal('bookings.update', { id, categoryDiscountInstruments: true }, { now: NOW }, { approve: async () => true });
    assert.equal(refused.ok, false);
    assert.equal(refused.errors[0].code, 'admin-required');
    assert.equal(JSON.stringify(meeting(id)), before);
    const dry = await Commands.runExternal('bookings.update', { id, categoryDiscountInstruments: true }, { now: NOW, dryRun: true }, { admin: true, approve: async () => true });
    assert.ok(dry.ok && dry.dryRun, JSON.stringify(dry));
    assert.equal(Commands.forPerson(dry).needsAdmin, true, 'the approval dialog says "This change needs Admin Mode."');
    assert.equal(dry.data.categoryInstruments, true, 'the boolean reaches the assistant as a boolean');
    assert.equal(JSON.stringify(meeting(id)), before);
    const done = await Commands.runExternal('bookings.update', { id, categoryDiscountInstruments: true }, { now: NOW }, { admin: true, approve: async () => true });
    assert.ok(done.ok, JSON.stringify(done));
    assert.deepEqual([meeting(id).category_discount_instruments, meeting(id).total_cost], [1, 0]);
  });
});

/* Third review of the Q1 ruling: the instrument part of the category discount was worked out as round2(whole) - round2(staff part), which moves
   by a cent either way when only the staff lines change, and D-o's 0.001 tolerance then read a staff-only edit as a rise and dropped the
   approval (only at a percent below 100). Now computeBookingBOM rounds each part to cents on its own, the booking stores the instrument part
   (`category_instrument_discount_amt`) and D-o compares it with the stored one in whole cents. */
describe('D-o in whole cents: the instrument part is its own figure, stored with the booking (third review of the Q1 ruling)', () => {
  const NOT_ADMIN = { admin: false };
  const cents = (n) => Math.round((Number(n) || 0) * 100);
  const person = (rate) => { DB.run("INSERT INTO people (name, type, organization, is_staff, rate) VALUES ('Staff', '', 'Core', 1, ?)", [rate]); return DB.row('SELECT last_insert_rowid() AS id').id; };
  const instrument = (cost, unit) => { DB.run("INSERT INTO instruments (name, status, cost, cost_unit) VALUES ('Inst', 'Available', ?, ?)", [cost, unit]); return DB.row('SELECT last_insert_rowid() AS id').id; };
  const consultPct = (pct) => DB.run("UPDATE category_policies SET default_discount_pct=? WHERE category='consult'", [pct]);

  test('the reproduction: consult at 50 percent, Sam swapped for Kim without Admin Mode keeps the approval and the instrument part to the cent', () => {
    consultPct(50);
    const sam = person(76.45); const kim = person(80.08); const scope = instrument(125.46, 'time');
    DB.setGroupDiscount('Seven Lab', 7); DB.addVocab('ORG', 'Seven Lab');
    const id = run('bookings.create', consult({ start: '09:00', end: '09:50', groupOrg: 'Seven Lab', staff: [{ id: sam }], instruments: [{ id: scope }], categoryDiscountInstruments: true }), ADMIN).id;
    // Scope 50 minutes at 125.46 = 104.55, less the lab's 7 percent (7.3185) = 97.2315; half of it = 48.61575 -> 48.62 off the instruments.
    // Sam bills his one hour: 76.45; half = 38.225 -> 38.23 off staff time. Whole: 38.23 + 48.62 = 86.85.
    let m = meeting(id);
    assert.deepEqual([m.category_discount_instruments, m.category_instrument_discount_amt, m.category_discount_amt], [1, 48.62, 86.85]);
    const edit = { id, staff: [{ id: kim }] };
    const q = run('bookings.price', edit, NOT_ADMIN);
    assert.deepEqual([q.data.categoryInstrumentsDropped, q.data.categoryInstrumentsNeedsAdmin, q.data.categoryInstruments, q.data.categoryInstrumentDiscountAmt, q.data.categoryStaffDiscountAmt],
      [false, false, true, 48.62, 40.04]);
    const r = run('bookings.update', edit, NOT_ADMIN);
    assert.ok(r.ok, JSON.stringify(r));
    m = meeting(id);
    // Kim bills 80.08; half = 40.04. The instrument part is untouched: 48.62. Whole: 88.66.
    assert.deepEqual([m.category_discount_instruments, m.category_instrument_discount_amt, m.category_discount_amt], [1, 48.62, 88.66]);
    assert.equal(m.total_cost, q.data.total);
  });

  test('the part is computed on its own: a staff-only booking stores 0, an unapproved one 0, and an unrelated edit keeps the column as stored', () => {
    const id = run('bookings.create', consult()).id;
    assert.deepEqual([meeting(id).category_instrument_discount_amt, meeting(id).category_discount_amt], [0, 100]);
    const approved = run('bookings.create', consult({ date: '2026-07-02', instruments: [{ id: ids.scope }], categoryDiscountInstruments: true }), ADMIN).id;
    assert.deepEqual([meeting(approved).category_instrument_discount_amt, meeting(approved).category_discount_amt], [60, 160]);
    DB.run('UPDATE meetings SET category_instrument_discount_amt=59.99 WHERE id=?', [approved]);
    assert.ok(run('bookings.update', { id: approved, title: 'Renamed' }, NOT_ADMIN).ok);
    assert.equal(meeting(approved).category_instrument_discount_amt, 59.99, 'kept as stored: the price was not touched (B12)');
    // Kept at 59.99, the same 60 again is a rise of one cent: dropped without Admin Mode. Compared in whole cents, nothing finer.
    assert.ok(run('bookings.update', { id: approved, staff: [{ id: ids.sam, start: '09:00', end: '09:10' }] }, NOT_ADMIN).ok);
    assert.deepEqual([meeting(approved).category_discount_instruments, meeting(approved).category_instrument_discount_amt], [0, 0]);
  });

  test('a booking an interim build approved without the column: the part is derived from what it holds, as those builds did', () => {
    const id = run('bookings.create', consult({ instruments: [{ id: ids.scope }], categoryDiscountInstruments: true }), ADMIN).id;
    DB.run('UPDATE meetings SET category_instrument_discount_amt=NULL WHERE id=?', [id]);
    // 160 stored less 100 percent of the 100 staff line: 60. Shorter is lower: kept, and the save writes the column.
    assert.ok(run('bookings.update', { id, end: '09:10' }, NOT_ADMIN).ok);
    assert.deepEqual([meeting(id).category_discount_instruments, meeting(id).category_instrument_discount_amt], [1, 30]);
  });

  /* A seeded pseudo-random property (no Math.random). Percents 7, 12.5, 15, 25, 33.3, 50 and 100; random staff rates, instrument rates
     (time-billed and per-unit), lab discounts and durations. */
  test('property: staff-only edits never move the approval or the stored instrument part by a cent; no edit sequence without Admin Mode raises the part; the price check and Save agree', () => {
    let seed = 20261210;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const money = (max) => Math.round(rnd() * max * 100) / 100 + 1;
    const PCTS = [7, 12.5, 15, 25, 33.3, 50, 100];
    const hhmm = (mins) => String(Math.floor(mins / 60)).padStart(2, '0') + ':' + String(mins % 60).padStart(2, '0');
    let day = 0;
    const nextDate = () => { const d = new Date(2026, 6, 1 + day++); return UI.ymd(d); };
    let labs = 0;
    // One approved booking: 1-3 staff, a time-billed instrument and maybe a per-unit one, a lab with a random discount.
    const makeCase = () => {
      const pct = pick(PCTS);
      consultPct(pct);
      const lab = 'Lab ' + (++labs);
      DB.setGroupDiscount(lab, pick([0, 3, 7, 10, 12.5, 13, 33]));
      DB.addVocab('ORG', lab);
      const staffPool = [person(money(180)), person(money(180)), person(money(180)), person(money(180))];
      const time = instrument(money(400), 'time');
      const unit = instrument(money(60), 'sample');
      const end = 9 * 60 + 10 + 5 * Math.floor(rnd() * 36);
      const instruments = rnd() < 0.5 ? [{ id: time }] : [{ id: time }, { id: unit, amount: 1 + Math.floor(rnd() * 6) }];
      const staff = staffPool.slice(0, 1 + Math.floor(rnd() * 3)).map((sid) => ({ id: sid }));
      const res = run('bookings.create', consult({ date: nextDate(), start: '09:00', end: hhmm(end), groupOrg: lab, staff, instruments, categoryDiscountInstruments: true }), ADMIN);
      assert.ok(res.ok, JSON.stringify(res));
      return { id: res.id, pct, lab, staffPool, time, unit, end, instruments, staff };
    };
    // A staff-only edit: swap one, add one, remove one, or change a window (inside the booking).
    const staffEdit = (c, cur) => {
      const ids2 = cur.map((st) => st.id);
      const kind = pick(['swap', 'add', 'remove', 'window']);
      if (kind === 'add' && ids2.length < c.staffPool.length) return cur.concat([{ id: c.staffPool.find((x) => !ids2.includes(x)) }]);
      if (kind === 'remove' && cur.length > 1) return cur.slice(1);
      if (kind === 'swap') {
        const spare = c.staffPool.filter((x) => !ids2.includes(x));
        if (spare.length) return [{ id: pick(spare) }].concat(cur.slice(1));
      }
      const a = 9 * 60 + 5 * Math.floor(rnd() * ((c.end - 9 * 60) / 5));
      const b = a + 5 + 5 * Math.floor(rnd() * ((c.end - a - 5) / 5 + 1));
      return [{ id: cur[0].id, start: hhmm(a), end: hhmm(Math.min(b, c.end)) }].concat(cur.slice(1));
    };
    const storedStaff = (id) => DB.rows('SELECT person_id AS id, start_time AS s, end_time AS e FROM meeting_staff WHERE meeting_id=? ORDER BY rowid', [id])
      .map((r) => (r.s && r.e ? { id: r.id, start: r.s, end: r.e } : { id: r.id }));
    // (c) the price check answers what Save then stores.
    const priceThenSave = (input, what) => {
      const q = run('bookings.price', input, NOT_ADMIN);
      const r = run('bookings.update', input, NOT_ADMIN);
      if (!r.ok) { assert.equal(r.errors[0].code, 'admin-required', JSON.stringify([what, input, r])); return false; }
      assert.ok(q.ok, JSON.stringify([what, q]));
      const m = meeting(input.id);
      if (q.data.frozen) assert.equal(cents(q.data.saved.total), cents(m.total_cost), JSON.stringify([what, input]));
      else {
        assert.deepEqual([cents(q.data.total), cents(q.data.categoryDiscountAmt), cents(q.data.categoryInstrumentDiscountAmt), q.data.categoryInstruments],
          [cents(m.total_cost), cents(m.category_discount_amt), cents(m.category_instrument_discount_amt), m.category_discount_instruments === 1], JSON.stringify([what, input, q.data, m]));
      }
      return true;
    };

    // (a) 1,000 staff-only edits, each from a freshly approved booking.
    let staffOnly = 0;
    for (let i = 0; i < 1000; i++) {
      const c = makeCase();
      const before = meeting(c.id);
      assert.equal(before.category_discount_instruments, 1);
      const input = { id: c.id, staff: staffEdit(c, storedStaff(c.id)) };
      assert.ok(priceThenSave(input, 'staff only'), JSON.stringify(input));
      const after = meeting(c.id);
      assert.deepEqual([after.category_discount_instruments, cents(after.category_instrument_discount_amt)], [1, cents(before.category_instrument_discount_amt)],
        JSON.stringify([c.pct, input, before, after]));
      staffOnly += 1;
    }
    assert.equal(staffOnly, 1000);

    // (b) 300 sequences of six edits without Admin Mode (staff, times, instruments and amounts, the lab, the category and back, the approval
    // sent again): the stored instrument part never rises above what it last held, in whole cents, and Save agrees with the price check.
    for (let i = 0; i < 300; i++) {
      const c = makeCase();
      let held = cents(meeting(c.id).category_instrument_discount_amt);
      const approvedAt = held;
      for (let k = 0; k < 6; k++) {
        const kind = pick(['staff', 'end', 'amount', 'instruments', 'lab', 'category', 'resend']);
        const input = { id: c.id };
        if (kind === 'staff') input.staff = staffEdit(c, storedStaff(c.id));
        // (A new end with every staff window back to the whole booking, so no window falls outside it.)
        else if (kind === 'end') { input.end = hhmm(9 * 60 + 10 + 5 * Math.floor(rnd() * 36)); input.staff = storedStaff(c.id).map((st) => ({ id: st.id, start: '', end: '' })); }
        else if (kind === 'amount') input.instruments = [{ id: c.time }, { id: c.unit, amount: 1 + Math.floor(rnd() * 8) }];
        else if (kind === 'instruments') input.instruments = pick([[{ id: c.time }], [{ id: c.unit, amount: 2 }], [{ id: c.time }, { id: c.unit, amount: 1 }]]);
        else if (kind === 'lab') input.groupOrg = pick(['Plain Lab', 'Bio Lab', c.lab]);
        else if (kind === 'category') input.category = pick(['sync', 'consult']);
        else input.categoryDiscountInstruments = true;
        priceThenSave(input, kind);
        const m = meeting(c.id);
        c.end = UI.timeToMinutes(m.end_time);
        const now = cents(m.category_instrument_discount_amt);
        assert.ok(now <= held, JSON.stringify([kind, input, held, m]));
        assert.ok(now <= approvedAt);
        if (m.category_discount_instruments !== 1) assert.equal(now, 0, JSON.stringify([kind, m]));
        held = now;
      }
    }
  });
});
