/* commands-bookings.test.js — the Bookings commands (js/commands-bookings.js).
 *
 * Two kinds of test live here:
 *   1. RULES: each command's refusals, confirmations and choices, with their exact code and
 *      message, run against a fresh in-memory database booted through helpers/commands.js.
 *   2. RULINGS: one named test per ruling that deliberately changes today's behaviour (B1–B5,
 *      B11, and the others in rulings.md §2), asserting the NEW behaviour.
 * The PARITY group that compared these commands with the old dialog code in js/app.js passed
 * (29 tests) immediately before the dialogs were rewired to call them, and was then deleted: after
 * the rewire it would compare each command with itself (G18). The dialog half is proven in a real
 * browser by test/browser/commands-bookings.spec.js.
 *
 * "Now" is fixed: commands get ctx.now. Notes are tag-free text only: under Node the note
 * sanitiser is the harness's stand-in (installNoteSanitizerStubs), which understands nothing else.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

/* Booting is expensive and sql.js never gives a booted heap back (a process runs out of memory
   after ~50 boots), so this file boots once, through helpers/commands.js's sharedCommands, and
   wipes and re-seeds its database before every test.

   app_config and category_policies are seeded at boot; resetting a database restores both to
   their boot-time contents, so a test that changes a rate, a policy or a cancellation rule cannot
   leak it into the next test. */
function snapshotSeeded(DB) {
  const cfg = DB.rows('SELECT key, value FROM app_config');
  const pol = DB.rows('SELECT category, staff_pct, requires_staff, follow_assisted FROM category_policies');
  return () => {
    DB.run('DELETE FROM app_config');
    cfg.forEach((r) => DB.run('INSERT INTO app_config (key, value) VALUES (?,?)', [r.key, r.value]));
    DB.run('DELETE FROM category_policies');
    pol.forEach((r) => DB.run('INSERT INTO category_policies (category, staff_pct, requires_staff, follow_assisted) VALUES (?,?,?,?)',
      [r.category, r.staff_pct, r.requires_staff, r.follow_assisted]));
  };
}
// 2026-06-15 10:00 local time. FUTURE and PAST are days either side of it.
const NOW = new Date(2026, 5, 15, 10, 0, 0);
const FUTURE = '2026-07-01';
const PAST = '2026-06-01';

/* ---------------- Fixture ----------------
   Every row a test needs, built through the shipped schema. Ids are fixed by insertion order. */
function seed(DB) {
  const person = (name, org, isStaff, rate) => {
    DB.run('INSERT INTO people (name, type, organization, is_staff, rate) VALUES (?,?,?,?,?)', [name, '', org, isStaff ? 1 : 0, rate]);
    return DB.row('SELECT last_insert_rowid() AS id').id;
  };
  const instrument = (name, cost, unit, status) => {
    DB.run('INSERT INTO instruments (name, status, cost, cost_unit) VALUES (?,?,?,?)', [name, status || 'Available', cost, unit]);
    return DB.row('SELECT last_insert_rowid() AS id').id;
  };
  const ids = {
    alice: person('Alice', 'Bio Lab', false, 0),
    sam: person('Sam', 'Core', true, 90),
    dana: person('Dana', 'Core', true, 60),
    ron: person('Ron', 'Bio Lab', false, 0),         // retired below
    eve: person('Eve', 'Chem Lab', false, 100),      // not staff, but carries a rate
    tom: person('Tom', 'Core', true, 70),            // staff, retired below
    scope: instrument('Scope A', 200, 'time'),
    prep: instrument('Prep B', 15, 'sample'),
    down: instrument('Down C', 100, 'time', 'Down'),
    old: instrument('Old D', 50, 'time')             // retired below
  };
  DB.setRetired('people', ids.ron, true);
  DB.setRetired('people', ids.tom, true);
  DB.setRetired('instruments', ids.old, true);
  DB.run("INSERT INTO projects (title, code, status, is_archived, pi_id) VALUES ('Live','P-1','Active',0,?)", [ids.alice]);
  ids.live = DB.row('SELECT last_insert_rowid() AS id').id;
  DB.run("INSERT INTO projects (title, code, status, is_archived, pi_id) VALUES ('Old','P-2','Completed',1,?)", [ids.alice]);
  ids.archived = DB.row('SELECT last_insert_rowid() AS id').id;
  DB.run("INSERT INTO grants (name, number) VALUES ('NIH R01','R01-1')");
  ids.grant = DB.row('SELECT last_insert_rowid() AS id').id;
  DB.run("INSERT INTO grants (name, number, is_retired) VALUES ('Old Grant','X-9',1)");
  ids.oldGrant = DB.row('SELECT last_insert_rowid() AS id').id;
  // Bio Lab: 10% standing discount and the "Internal" tier (15% overhead, Scope A at 180/h).
  // Chem Lab: 5% standing discount, no tier (legacy overhead 2 + 3 = 5%). Tax 8%.
  DB.setGroupDiscount('Bio Lab', 10);
  DB.setGroupDiscount('Chem Lab', 5);
  ids.tier = DB.upsertPricingTierByName('Internal', 15);
  DB.setGroupTier('Bio Lab', ids.tier);
  DB.setInstrumentTierRate(ids.scope, ids.tier, 180);
  DB.setConfig('overhead_internal', 2);
  DB.setConfig('overhead_external', 3);
  DB.setConfig('tax_pct', 8);
  DB.setCategoryPolicy('consult', { staff_pct: 50, requires_staff: false, follow_assisted: false });
  DB.addVocab('ORG', 'Vocab Lab');
  return ids;
}

const strip = (r) => {
  const o = Object.assign({}, r);
  delete o.created_at; delete o.updated_at;
  o.cancelled_at = o.cancelled_at ? 'set' : '';
  return o;
};
/* What the New Booking dialog holds after a person has filled it, as the command input the
   dialog sends (readBookingForm in js/app.js). */
function createInputFor(st) {
  const input = {
    title: st.title || '', date: st.date || '', start: st.start || '', end: st.end || '',
    projectId: st.projectId != null ? st.projectId : null, grantId: st.grantId != null ? st.grantId : null,
    groupOrg: st.groupOrg || '', category: st.category || '', note: st.note || '', actions: st.actions || '',
    tags: st.tags || [], attendeeIds: st.ownerIds || [],
    instruments: (st.instIds || []).map((id) => ({ id, amount: (st.amounts || {})[id] || 0 })),
    staff: (st.staffIds || []).map((id) => ({ id, start: ((st.windows || {})[id] || {}).start || '', end: ((st.windows || {})[id] || {}).end || '' }))
  };
  if (st.manualPct) input.manualDiscountPct = st.manualPct;
  if (st.revoked) input.groupDiscount = 'revoke';
  if (st.repeatUntil) { input.repeatUntil = st.repeatUntil; input.repeatWeeks = Number(st.repeatWeeks || 1); }
  return input;
}
const UI_round2 = (n) => Math.round(n * 100) / 100;
const ctxNow = (extra) => Object.assign({ now: NOW }, extra || {});

/* ---------------- Command-only tests: one database, wiped and re-seeded per test ---------------- */
let Commands; let DB; let ids;
const run = (name, input, ctx) => Commands.run(name, input, ctxNow(ctx));
const meeting = (id) => DB.row('SELECT * FROM meetings WHERE id=?', [id]);
const count = (sql, params) => DB.row(`SELECT COUNT(*) AS c FROM ${sql}`, params || []).c;
const lines = (id) => ({
  inst: DB.rows('SELECT instrument_id, amount, line_cost FROM meeting_instruments WHERE meeting_id=? ORDER BY instrument_id', [id]),
  staff: DB.rows('SELECT person_id, start_time, end_time, line_cost FROM meeting_staff WHERE meeting_id=? ORDER BY person_id', [id])
});

let shared = null; let restoreShared = null;
async function bootRules() {
  shared = await sharedCommands();
  installNoteSanitizerStubs();
  restoreShared = snapshotSeeded(shared.app.DB);
}
function boot() {
  const app = shared.reset();
  restoreShared();
  Commands = app.Commands;
  DB = app.DB;
  ids = seed(DB);
}

// A plain valid booking to build variations on.
const basic = (extra) => Object.assign({ title: 'Session', date: FUTURE, start: '09:00', end: '10:00' }, extra || {});

// The richest dialog state the New Booking form can hold: two instruments (one time-billed, one
// per-sample with an amount), two staff (one billed for the whole booking, one for a window), a
// lab with a standing discount AND a pricing tier with a per-tier instrument rate, a category
// that bills staff at 50%, attendees, project, grant, tags, note and action items.
const RICH = (ids) => ({
  title: 'Live imaging', date: FUTURE, start: '09:00', end: '11:30', projectId: ids.live, grantId: ids.grant,
  groupOrg: 'Bio Lab', category: 'consult', note: 'Bring samples on ice', actions: 'Send data',
  tags: ['live', 'Confocal'], ownerIds: [ids.alice, ids.eve], instIds: [ids.scope, ids.prep], staffIds: [ids.sam, ids.dana],
  amounts: { [ids.prep]: 4 }, windows: { [ids.dana]: { start: '09:30', end: '10:30' } }
});

/* =====================================================================================
   The commands' own rules, on a fresh database per test
   ===================================================================================== */

describe('the Bookings commands on their own', () => {
  before(bootRules);

  // RICH as command input, for the rule tests below.
  const richInput = (extra) => Object.assign(createInputFor(RICH(ids)), extra || {});

  describe('bookings.price', () => {
    beforeEach(boot);

    test('reproduces the 490 / 546.25 / 589.95 figures money.test.js pins', () => {
      // money.test.js: 2 h of a 150/h instrument, a 95/h staff member, 5% group discount,
      // 15% overhead, 8% tax.
      DB.run("INSERT INTO instruments (name, cost, cost_unit) VALUES ('Money Scope', 150, 'time')");
      const inst = DB.row('SELECT last_insert_rowid() AS id').id;
      DB.run("INSERT INTO people (name, type, organization, is_staff, rate) VALUES ('Money Staff', '', 'Money Lab', 1, 95)");
      const staff = DB.row('SELECT last_insert_rowid() AS id').id;
      DB.setGroupDiscount('Money Lab', 5);
      DB.setConfig('overhead_internal', 15);
      DB.setConfig('overhead_external', 0);
      const res = run('bookings.price', { start: '09:00', end: '11:00', groupOrg: 'Money Lab', instruments: [{ id: inst }], staff: [{ id: staff }] });
      assert.equal(res.ok, true, JSON.stringify(res));
      const d = res.data;
      assert.deepEqual([d.subtotal, d.discountAmt, d.overheadAmt, d.beforeTax, d.taxAmt, d.total], [490, 15, 71.25, 546.25, 43.7, 589.95]);
      assert.equal(res.message, 'Total $589.95');
    });

    test('returns every number the Cost & Time Breakdown shows', () => {
      const res = run('bookings.price', richInput({
        staff: [{ id: ids.sam }, { id: ids.dana, start: '09:30', end: '09:50' }], manualDiscountPct: 95
      }));
      const d = res.data;
      assert.equal(d.bookingHours, 2.5);
      assert.deepEqual(d.instrumentLines, [
        { id: ids.scope, name: 'Scope A', costUnit: 'time', isTime: true, rate: 180, hours: 2.5, amount: 0, line: 450 },
        { id: ids.prep, name: 'Prep B', costUnit: 'sample', isTime: false, rate: 15, hours: null, amount: 4, line: 60 }
      ]);
      assert.deepEqual(d.staffLines.map((l) => [l.name, l.rate, l.billHours, l.floored, l.line]), [['Sam', 90, 3, false, 135], ['Dana', 60, 1, true, 30]]);
      // 10% group + 95% manual = 105%: the deduction is capped at 100% of instrument time, and the two
      // rows are scaled to add up to it, exactly as the dialog displays them.
      assert.equal(d.discPct, 100);
      assert.equal(d.discountAmt, 450);
      assert.equal(Math.round((d.groupDiscountAmt + d.manualDiscountAmt) * 100) / 100, 450);
      assert.ok(d.groupDiscountAmt < 450 * 0.10);
      assert.deepEqual([d.groupOrg, d.standingGroupPct, d.groupPct, d.manualPct], ['Bio Lab', 10, 10, 95]);
      assert.deepEqual([d.tierId, d.tierName, d.tierOverheadPct, d.overheadPct, d.taxPct], [ids.tier, 'Internal', 15, 15, 8]);
      assert.deepEqual([d.categoryStaffPct, d.staffPctFactor, d.categoryRequiresStaff], [50, 0.5, false]);
      assert.deepEqual([d.frozen, d.saved.total], [false, d.total]);
    });

    test('writes nothing and logs nothing', () => {
      const before = [count('meetings'), count('change_log'), count("vocab WHERE category='BOOKING_TAG'")];
      run('bookings.price', richInput());
      assert.deepEqual([count('meetings'), count('change_log'), count("vocab WHERE category='BOOKING_TAG'")], before);
    });

    test('for an edit that changes nothing priced, it says the saved total would be kept', () => {
      const id = run('bookings.create', richInput()).id;
      DB.run('UPDATE instruments SET cost=999 WHERE id=?', [ids.prep]);
      const kept = run('bookings.price', { id, date: '2026-07-09', title: 'Moved' });
      assert.equal(kept.data.frozen, true);
      assert.equal(kept.data.saved.total, meeting(id).total_cost);
      assert.notEqual(kept.data.total, kept.data.saved.total, 'the live figure is today\'s rates; the saved one is the snapshot');
      assert.match(kept.message, /would be kept$/);
      const moved = run('bookings.price', { id, end: '12:00' });
      assert.equal(moved.data.frozen, false);
      assert.equal(moved.data.saved.total, moved.data.total);
    });

    test('prices a half-filled form (start but no end yet) instead of refusing it', () => {
      const res = run('bookings.price', { start: '09:00', instruments: [{ id: ids.scope }] });
      assert.equal(res.ok, true);
      assert.equal(res.data.total, 0);
    });

    test('refuses what the form cannot pick: a retired instrument new to the booking', () => {
      assert.equal(run('bookings.price', { instruments: [{ id: ids.old }] }).errors[0].code, 'retired');
      assert.equal(run('bookings.price', { instruments: [{ id: ids.scope }] }).ok, true);
    });

    test('one pricing path: what create stores is exactly what price quoted', () => {
      const quote = run('bookings.price', richInput()).data;
      const id = run('bookings.create', richInput()).id;
      const m = meeting(id);
      assert.deepEqual([m.subtotal, m.total_before_tax, m.total_cost, m.tier_id, m.tier_overhead_pct, m.category_staff_pct],
        [quote.saved.subtotal, quote.saved.totalBeforeTax, quote.saved.total, quote.saved.tierId, quote.saved.tierOverheadPct, quote.saved.categoryStaffPct]);
      assert.deepEqual(lines(id).inst.map((l) => l.line_cost), quote.instrumentLines.map((l) => l.line));
      assert.deepEqual(lines(id).staff.map((l) => l.line_cost), quote.staffLines.map((l) => l.line));
    });

    /* Item 15: price stays lenient (a half-filled form still gets a total) but also lists what a
       save would refuse about the times and staff hours — each with the field and the very text
       bookings.create refuses with, because both come from the same checking code. */
    describe('problems (what a save would refuse about times and staff hours)', () => {
      const staffOf = (extra) => Object.assign({ id: ids.sam }, extra);
      const CASES = [
        ['a start with no end', () => ({ start: '09:00', end: '' })],
        ['an end with no start', () => ({ start: '', end: '10:00' })],
        ['an instrument with no times', () => ({ start: '', end: '', instruments: [{ id: ids.scope }] })],
        ['a staff member with no times', () => ({ start: '', end: '', staff: [staffOf()] })],
        ['an end at or before the start', () => ({ start: '10:00', end: '09:00' })],
        ['a staff window with only a start', () => ({ staff: [staffOf({ start: '09:10' })] })],
        ['a staff window with only an end', () => ({ staff: [staffOf({ end: '09:50' })] })],
        ['a staff window that ends before it starts', () => ({ staff: [staffOf({ start: '09:40', end: '09:20' })] })],
        ['a staff window outside the booking', () => ({ staff: [staffOf({ start: '09:30', end: '10:30' })] })],
      ];
      CASES.forEach(([label, extra]) => {
        test(`${label}: listed with the field and the text create refuses with, and price still answers`, () => {
          const input = basic(extra());
          const refused = run('bookings.create', input).errors;
          assert.equal(refused.length, 1, 'create refuses it: ' + JSON.stringify(refused));
          const quote = run('bookings.price', input);
          assert.equal(quote.ok, true, 'price is lenient: ' + JSON.stringify(quote));
          assert.deepEqual(quote.data.problems[0], { field: refused[0].field, message: refused[0].message });
          assert.equal(typeof quote.data.total, 'number');
        });
      });
      test('a valid form has none — whole-booking staff, an exact window, and a time-less note alike', () => {
        assert.deepEqual(run('bookings.price', basic({ instruments: [{ id: ids.scope }], staff: [staffOf(), { id: ids.dana, start: '09:00', end: '10:00' }] })).data.problems, []);
        assert.deepEqual(run('bookings.price', { title: 'A note', date: FUTURE }).data.problems, []);
      });
      test('one fault is listed once: a missing end is not repeated as "reversed" or "needs times"', () => {
        const p = run('bookings.price', { start: '09:00', instruments: [{ id: ids.scope }], staff: [staffOf({ start: '09:10', end: '09:20' })] }).data.problems;
        assert.deepEqual(p.map((x) => x.message), ['Give both a start and an end time, or neither']);
      });
      test('several faults are all listed, in the order a save would meet them', () => {
        const p = run('bookings.price', basic({ staff: [staffOf({ start: '09:10' }), { id: ids.dana, start: '09:40', end: '09:20' }] })).data.problems;
        assert.deepEqual(p.map((x) => x.field), ['staff[0]', 'staff[1].end']);
      });
      test('an edit lists them too, against the stored booking; a cancelled booking lists none (its times cannot change)', () => {
        const id = run('bookings.create', basic({ instruments: [{ id: ids.scope }] })).id;
        assert.deepEqual(run('bookings.price', { id, end: '' }).data.problems.map((x) => x.message), ['Give both a start and an end time, or neither']);
        run('bookings.cancel', { id }, { confirmed: ['cancel'] });
        assert.deepEqual(run('bookings.price', { id, end: '' }).data.problems, []);
      });
      test('a negative amount is still refused outright, with the text create uses (it is shown in place of the totals)', () => {
        const input = basic({ instruments: [{ id: ids.prep, amount: -5 }] });
        assert.equal(run('bookings.price', input).errors[0].message, run('bookings.create', input).errors[0].message);
      });
    });

    /* Item 14: whenever a saved total is returned, so are the saved lines it was made of. */
    describe('saved lines (a kept price keeps its lines)', () => {
      test('an edit that changes nothing priced returns each line as stored, even after rates moved', () => {
        const id = run('bookings.create', richInput()).id;
        const stored = lines(id);
        DB.run('UPDATE instruments SET cost=999 WHERE id=?', [ids.prep]);
        DB.run('UPDATE people SET rate=500 WHERE id=?', [ids.sam]);
        const kept = run('bookings.price', { id, title: 'Renamed' }).data;
        assert.equal(kept.frozen, true);
        assert.deepEqual(kept.saved.instrumentLines.map((l) => [l.id, l.amount, l.line]), stored.inst.map((r) => [r.instrument_id, r.amount, r.line_cost]));
        assert.deepEqual(kept.saved.staffLines.map((l) => [l.id, l.start, l.end, l.line]), stored.staff.map((r) => [r.person_id, r.start_time, r.end_time, r.line_cost]));
        assert.deepEqual(kept.saved.instrumentLines.map((l) => l.name), ['Scope A', 'Prep B']);
        assert.notDeepEqual(kept.instrumentLines.map((l) => l.line), kept.saved.instrumentLines.map((l) => l.line), 'today\'s lines are different; the saved ones are not today\'s');
        assert.equal(kept.saved.total, meeting(id).total_cost);
      });
      test('a re-price\'s saved lines are the lines just priced; a cancelled booking\'s are the stored ones', () => {
        const id = run('bookings.create', richInput()).id;
        const moved = run('bookings.price', { id, end: '12:00' }).data;
        assert.equal(moved.frozen, false);
        assert.deepEqual(moved.saved.instrumentLines.map((l) => l.line), moved.instrumentLines.map((l) => l.line));
        assert.deepEqual(moved.saved.staffLines.map((l) => l.line), moved.staffLines.map((l) => l.line));
        const stored = lines(id);
        run('bookings.cancel', { id }, { confirmed: ['cancel'] });
        const locked = run('bookings.price', { id }).data;
        assert.deepEqual(locked.saved.instrumentLines.map((l) => l.line), stored.inst.map((r) => r.line_cost));
        assert.deepEqual(locked.saved.staffLines.map((l) => l.line), stored.staff.map((r) => r.line_cost));
      });
    });
  });

  describe('bookings.conflicts', () => {
    beforeEach(boot);

    test('an open slot: the all-clear message, plus the Down-instrument and staff-required warnings', () => {
      const res = run('bookings.conflicts', { date: FUTURE, start: '09:00', end: '10:00', instrumentIds: [ids.down, ids.scope], category: 'assisted session' });
      assert.equal(res.message, 'No conflicts with existing bookings.');
      assert.deepEqual(res.data, {
        timesGiven: true, occurrences: 1, conflicts: [],
        instrumentStatus: ['Down C is currently marked "Down"'],
        staffAdvisory: '"assisted session" bookings require a facility staff member',
        repeatAdvisory: ''
      });
    });

    test('no times yet: no conflict check, warnings only', () => {
      const res = run('bookings.conflicts', { date: FUTURE, start: '09:00', instrumentIds: [ids.down] });
      assert.deepEqual([res.message, res.data.timesGiven, res.data.conflicts, res.data.instrumentStatus.length], ['', false, [], 1]);
    });

    test('an existing booking does not clash with itself, and an unchanged old booking is not nagged about staff', () => {
      DB.run("INSERT INTO meetings (title, date, start_time, end_time, category) VALUES ('Legacy', ?, '09:00', '10:00', 'assisted session')", [FUTURE]);
      DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id) VALUES (1, ?)', [ids.scope]);
      const self = run('bookings.conflicts', { date: FUTURE, start: '09:00', end: '10:00', instrumentIds: [ids.scope], category: 'assisted session', excludeId: 1 });
      assert.deepEqual([self.data.conflicts, self.data.staffAdvisory], [[], '']);
      const other = run('bookings.conflicts', { date: FUTURE, start: '09:00', end: '10:00', instrumentIds: [ids.scope], category: 'assisted session' });
      assert.deepEqual(other.data.conflicts, ['Scope A is already booked 09:00–10:00 on "Legacy"']);
      assert.notEqual(other.data.staffAdvisory, '');
    });

    test('with excludeId, advance notice is skipped only when the date and start stay put', () => {
      DB.run('UPDATE instruments SET min_notice_hours=48 WHERE id=?', [ids.scope]);
      DB.run("INSERT INTO meetings (title, date, start_time, end_time) VALUES ('Soon', '2026-06-16', '09:00', '10:00')");
      const unmoved = run('bookings.conflicts', { date: '2026-06-16', start: '09:00', end: '11:00', instrumentIds: [ids.scope], excludeId: 1 });
      const moved = run('bookings.conflicts', { date: '2026-06-16', start: '09:30', end: '11:00', instrumentIds: [ids.scope], excludeId: 1 });
      assert.deepEqual(unmoved.data.conflicts, []);
      assert.deepEqual(moved.data.conflicts, ['Scope A requires at least 48 hours advance notice']);
    });

    test('advance notice is measured from the caller\'s now, not the wall clock', () => {
      DB.run('UPDATE instruments SET min_notice_hours=48 WHERE id=?', [ids.scope]);
      const probe = { date: '2030-01-02', start: '09:00', end: '10:00', instrumentIds: [ids.scope] };
      assert.deepEqual(run('bookings.conflicts', probe, { now: new Date(2030, 0, 1, 10, 0) }).data.conflicts, ['Scope A requires at least 48 hours advance notice']);
      assert.deepEqual(run('bookings.conflicts', probe, { now: new Date(2029, 11, 1, 10, 0) }).data.conflicts, []);
    });

    /* Item 12: a repeat is checked on every date, by the code create refuses with. */
    describe('a repeating booking', () => {
      const SERIES = { date: FUTURE, start: '09:00', end: '10:00', repeatWeeks: 1, repeatUntil: '2026-07-29' }; // 5 Wednesdays
      const blocker = (date) => run('bookings.create', basic({ title: 'Blocker', date, instruments: [{ id: ids.scope }] }));

      test('a clash on occurrence 3 of 5 is reported — the first date alone is free', () => {
        blocker('2026-07-15');
        const first = run('bookings.conflicts', { date: FUTURE, start: '09:00', end: '10:00', instrumentIds: [ids.scope] });
        assert.deepEqual(first.data.conflicts, [], 'what the advisory used to look at');
        const res = run('bookings.conflicts', Object.assign({ instrumentIds: [ids.scope] }, SERIES));
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.deepEqual(res.data.conflicts, ['Conflicts on 1 date(s) — 2026-07-15: Scope A is already booked 09:00–10:00 on "Blocker"']);
        assert.equal(res.data.occurrences, 5);
      });
      test('the advisory is exactly the sentence create then refuses with', () => {
        blocker('2026-07-15'); blocker('2026-07-29');
        const advised = run('bookings.conflicts', Object.assign({ instrumentIds: [ids.scope] }, SERIES));
        const refused = run('bookings.create', basic({ repeatWeeks: 1, repeatUntil: '2026-07-29', instruments: [{ id: ids.scope }] }));
        assert.equal(refused.ok, false);
        assert.match(refused.errors[0].message, /^Conflicts on 2 date\(s\) — 2026-07-15: .* \| 2026-07-29: /);
        assert.deepEqual(advised.data.conflicts, [refused.errors[0].message]);
        assert.equal(advised.message, refused.errors[0].message);
      });
      test('staff clashes and instrument limits on a later date are reported the same way', () => {
        DB.run('UPDATE instruments SET max_duration_mins=30 WHERE id=?', [ids.scope]);
        run('bookings.create', basic({ title: 'Staffed', date: '2026-07-08', staff: [{ id: ids.sam }] }));
        const res = run('bookings.conflicts', Object.assign({ staffIds: [ids.sam] }, SERIES));
        assert.deepEqual(res.data.conflicts, ['Conflicts on 1 date(s) — 2026-07-08: Sam is already booked 09:00–10:00 on "Staffed"']);
        const lim = run('bookings.conflicts', Object.assign({ instrumentIds: [ids.scope] }, SERIES));
        assert.match(lim.data.conflicts[0], /^Conflicts on 5 date\(s\) — 2026-07-01: Scope A allows a maximum booking duration of 30 minutes \| 2026-07-08: /);
      });
      test('a series with no clash reports none, and says how many dates it checked', () => {
        const res = run('bookings.conflicts', Object.assign({ instrumentIds: [ids.scope] }, SERIES));
        assert.deepEqual([res.data.conflicts, res.data.occurrences, res.data.repeatAdvisory, res.message], [[], 5, '', 'No conflicts with existing bookings.']);
      });
      test('every N weeks is honoured', () => {
        blocker('2026-07-08'); // not on a fortnightly series from 07-01
        assert.deepEqual(run('bookings.conflicts', Object.assign({ instrumentIds: [ids.scope] }, SERIES, { repeatWeeks: 2 })).data.conflicts, []);
        blocker('2026-07-15');
        assert.equal(run('bookings.conflicts', Object.assign({ instrumentIds: [ids.scope] }, SERIES, { repeatWeeks: 2 })).data.occurrences, 3);
        assert.match(run('bookings.conflicts', Object.assign({ instrumentIds: [ids.scope] }, SERIES, { repeatWeeks: 2 })).data.conflicts[0], /^Conflicts on 1 date\(s\) — 2026-07-15: /);
      });
      test('a repeat that could not be created is an advisory, not an error — in the words create refuses with — and only the first date is checked', () => {
        blocker(FUTURE);
        const cases = [
          [{ repeatUntil: '2031-01-01' }, 'too-many-occurrences'],
          [{ repeatUntil: '2026-06-01' }, 'invalid-repeat'],
          [{ repeatWeeks: 0, repeatUntil: '2026-07-29' }, 'too-small']
        ];
        cases.forEach(([extra, code]) => {
          const refused = run('bookings.create', basic(Object.assign({ instruments: [{ id: ids.scope }] }, extra))).errors[0];
          assert.equal(refused.code, code);
          const res = run('bookings.conflicts', Object.assign({ date: FUTURE, start: '09:00', end: '10:00', instrumentIds: [ids.scope] }, extra));
          assert.equal(res.ok, true, code + ': ' + JSON.stringify(res));
          assert.equal(res.data.repeatAdvisory, refused.message);
          assert.deepEqual([res.data.occurrences, res.data.conflicts.length], [1, 1], 'the first date is still checked on its own');
        });
      });
      test('a repeat that ends the same day is one date, worded as a single booking always was', () => {
        blocker(FUTURE);
        const res = run('bookings.conflicts', { date: FUTURE, start: '09:00', end: '10:00', instrumentIds: [ids.scope], repeatUntil: FUTURE });
        assert.deepEqual([res.data.occurrences, res.data.conflicts], [1, ['Scope A is already booked 09:00–10:00 on "Blocker"']]);
      });
      test('it writes nothing and logs nothing', () => {
        const before = [count('meetings'), count('change_log')];
        run('bookings.conflicts', Object.assign({ instrumentIds: [ids.scope] }, SERIES));
        assert.deepEqual([count('meetings'), count('change_log')], before);
      });
    });

    test('an id that does not exist is refused rather than reported as free', () => {
      assert.deepEqual(run('bookings.conflicts', { date: FUTURE, start: '09:00', end: '10:00', instrumentIds: [999] }).errors,
        [{ code: 'not-found', message: 'Instrument 999 was not found', field: 'instrumentIds[0]' }]);
      assert.equal(run('bookings.conflicts', { excludeId: 999 }).errors[0].code, 'not-found');
    });
  });

  describe('bookings.create', () => {
    beforeEach(boot);

    test('stores every field, every line and the price, and returns the new id', () => {
      // (With Admin Mode on, so that the two new tags join the facility's tag list; without it they are one-off tags, see ruling B18 below.)
      const res = run('bookings.create', richInput({ title: '  Live imaging ', actions: ' Send data ', tags: [' live', 'Confocal', 'live', ''] }), { admin: true });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.deepEqual([res.id, res.message], [1, 'Booking saved']);
      const m = strip(meeting(1));
      assert.deepEqual(m, {
        id: 1, project_id: ids.live, grant_id: ids.grant, title: 'Live imaging', date: FUTURE, start_time: '09:00', end_time: '11:30',
        attendees: 'Alice, Eve', link: '', category: 'consult', tags: 'live, Confocal', note: 'Bring samples on ice', actions: 'Send data',
        discount_pct: 0, group_org: 'Bio Lab', group_discount_pct: 10, subtotal: 675, total_before_tax: m.total_before_tax, total_cost: m.total_cost,
        is_cancelled: 0, cancelled_at: '', billing_retained: 0, tier_id: ids.tier, tier_overhead_pct: 15, category_staff_pct: 50,
        // Issue #71: the category discount is snapshotted too (this file's consult policy has none), and whether Admin Mode approved it on the
        // instruments (the owner's ruling on Q1; not approved), with the instrument part of the discount on its own (0: not approved).
        category_discount_pct: 0, category_discount_amt: 0, category_instrument_discount_amt: 0, category_discount_instruments: 0
      });
      // (675 − 10% of 450) × 1.15 = 724.5; × 1.08 = 782.46
      assert.deepEqual([m.total_before_tax, m.total_cost], [724.5, 782.46]);
      assert.deepEqual(DB.rows('SELECT person_id FROM meeting_people WHERE meeting_id=1 ORDER BY person_id').map((r) => r.person_id), [ids.alice, ids.eve]);
      assert.deepEqual(lines(1), {
        inst: [{ instrument_id: ids.scope, amount: 0, line_cost: 450 }, { instrument_id: ids.prep, amount: 4, line_cost: 60 }],
        staff: [{ person_id: ids.sam, start_time: '', end_time: '', line_cost: 135 }, { person_id: ids.dana, start_time: '09:30', end_time: '10:30', line_cost: 30 }]
      });
      assert.deepEqual(res.data, { ids: [1], dates: [FUTURE], subtotal: 675, totalBeforeTax: 724.5, total: 782.46, groupOrg: 'Bio Lab', groupPct: 10, categoryPct: 0, categoryInstruments: false });
      assert.deepEqual(DB.vocabList('BOOKING_TAG'), ['Confocal', 'live']);
    });

    test('a blank title or date is refused with the dialog\'s own words, and nothing is stored', () => {
      assert.deepEqual(run('bookings.create', basic({ title: '  ' })).errors, [{ code: 'required', message: 'Booking title required', field: 'title' }]);
      assert.deepEqual(run('bookings.create', basic({ date: '' })).errors, [{ code: 'required', message: 'Date is required', field: 'date' }]);
      assert.equal(run('bookings.create', basic({ date: '2026-02-30' })).errors[0].code, 'invalid-date');
      assert.equal(run('bookings.create', basic({ start: '9:00' })).errors[0].code, 'invalid-time', 'an unpadded time once defeated the overlap check (LB-12)');
      assert.equal(count('meetings'), 0);
    });

    test('a clash is refused with the dialog\'s words, and nothing is stored', () => {
      run('bookings.create', basic({ title: 'First', instruments: [{ id: ids.scope }] }));
      const res = run('bookings.create', basic({ title: 'Second', start: '09:30', end: '10:30', instruments: [{ id: ids.scope }] }));
      assert.deepEqual(res.errors, [{ code: 'conflict', message: 'Scope A is already booked 09:00–10:00 on "First"' }]);
      assert.equal(count('meetings'), 1);
    });

    test('a category that needs facility staff is refused without any', () => {
      assert.deepEqual(run('bookings.create', basic({ category: 'assisted session' })).errors,
        [{ code: 'staff-required', message: '"assisted session" bookings require a facility staff member', field: 'staff' }]);
      assert.equal(run('bookings.create', basic({ category: 'assisted session', staff: [{ id: ids.sam }] })).ok, true);
    });

    test('B15: a past date is accepted — logging a session after the fact is normal', () => {
      assert.equal(run('bookings.create', basic({ date: PAST, instruments: [{ id: ids.scope }] })).ok, true);
    });

    test('B10: an instrument marked Down asks first; confirmed, it is booked', () => {
      const asked = run('bookings.create', basic({ instruments: [{ id: ids.down }] }));
      assert.deepEqual(asked.confirm, { code: 'instrument-unavailable', title: 'Instrument Not Available', message: 'Down C is currently marked "Down". Book it anyway?', confirmText: 'Book Anyway' });
      assert.equal(count('meetings'), 0);
      assert.equal(run('bookings.create', basic({ instruments: [{ id: ids.down }] }), { confirmed: ['instrument-unavailable'] }).ok, true);
      assert.equal(run('bookings.create', basic({ start: '11:00', end: '12:00', instruments: [{ id: ids.scope }] })).ok, true, 'an Available instrument does not ask');
    });

    test('G8: a new booking on an archived project asks first; on a live project it does not', () => {
      const asked = run('bookings.create', basic({ projectId: ids.archived }));
      assert.equal(asked.confirm.code, 'archived-project');
      assert.equal(count('meetings'), 0);
      assert.equal(run('bookings.create', basic({ projectId: ids.archived }), { confirmed: ['archived-project'] }).ok, true);
      assert.equal(run('bookings.create', basic({ projectId: ids.live })).ok, true);
      assert.equal(run('bookings.create', basic({ projectId: 999 })).errors[0].code, 'not-found');
    });

    test('a dry run checks everything and leaves nothing — not even a new tag on the tag list', () => {
      const res = run('bookings.create', richInput({ tags: ['brand-new'] }), { dryRun: true, admin: true });
      assert.deepEqual([res.ok, res.dryRun, res.id, res.data.ids.length], [true, true, undefined, 1]);
      assert.deepEqual([count('meetings'), count('meeting_people'), count('meeting_instruments'), count('meeting_staff'), count('change_log')], [0, 0, 0, 0, 0]);
      assert.deepEqual(DB.vocabList('BOOKING_TAG'), [], 'the tag list is written in the same transaction as the booking (task item 7)');
    });

    test('B14: the note goes through the note sanitiser before it is stored', () => {
      // Under Node the sanitiser is the harness's stand-in, which refuses any markup outright — so a
      // note with a tag reaching it proves the command calls it. What the real sanitiser keeps and
      // drops is covered in the browser (test/browser), not here.
      assert.throws(() => run('bookings.create', basic({ note: '<b>bold</b>' })), /tag-free/);
      assert.equal(meeting(run('bookings.create', basic({ note: 'plain words' })).id).note, 'plain words');
    });

    test('the same instrument or staff member listed twice is refused', () => {
      assert.equal(run('bookings.create', basic({ instruments: [{ id: ids.prep, amount: 1 }, { id: ids.prep, amount: 2 }] })).errors[0].code, 'duplicate');
      assert.equal(run('bookings.create', basic({ staff: [{ id: ids.sam }, { id: ids.sam }] })).errors[0].code, 'duplicate');
      assert.equal(run('bookings.create', basic({ attendeeIds: [ids.alice, ids.alice] })).errors[0].code, 'duplicate');
    });

    test('a field the command does not have is refused, not ignored', () => {
      assert.equal(run('bookings.create', basic({ attendees: [ids.alice] })).errors[0].code, 'unknown-field');
    });
  });

  describe('rulings that change today\'s behaviour (bookings)', () => {
    beforeEach(boot);

    // ---- B1 ----
    test('B1: a start time without an end time is refused (today it saved and skipped every check)', () => {
      assert.deepEqual(run('bookings.create', basic({ end: '' })).errors, [{ code: 'times-incomplete', message: 'Give both a start and an end time, or neither', field: 'end' }]);
      assert.deepEqual(run('bookings.create', basic({ start: '' })).errors, [{ code: 'times-incomplete', message: 'Give both a start and an end time, or neither', field: 'start' }]);
    });
    test('B1: a booking with an instrument or a staff member must have times; one with neither may be time-less', () => {
      const untimed = { title: 'Note', date: FUTURE };
      assert.equal(run('bookings.create', Object.assign({ instruments: [{ id: ids.prep, amount: 1 }] }, untimed)).errors[0].code, 'times-required');
      assert.deepEqual(run('bookings.create', Object.assign({ staff: [{ id: ids.sam }] }, untimed)).errors,
        [{ code: 'times-required', message: 'A booking with instruments or facility staff needs a start and an end time', field: 'start' }]);
      assert.equal(run('bookings.create', Object.assign({ attendeeIds: [ids.alice] }, untimed)).ok, true);
    });
    test('B1: an end at or before the start is refused with today\'s words', () => {
      assert.deepEqual(run('bookings.create', basic({ start: '10:00', end: '10:00' })).errors,
        [{ code: 'invalid-time-range', message: 'End time must be after the start time', field: 'end' }]);
    });

    // ---- B2 ----
    test('B2: a staff window with only one end is refused (today it silently billed the whole booking)', () => {
      assert.deepEqual(run('bookings.create', basic({ staff: [{ id: ids.sam, start: '09:00' }] })).errors,
        [{ code: 'window-incomplete', message: 'Sam\'s billing window needs both a start and an end time, or neither to bill the whole booking', field: 'staff[0]' }]);
    });
    test('B2: a staff window that ends before it starts is refused (today it billed 0)', () => {
      assert.equal(run('bookings.create', basic({ staff: [{ id: ids.sam, start: '09:40', end: '09:20' }] })).errors[0].code, 'invalid-window');
    });
    test('B2: a staff window outside the booking is refused (today it billed the outside hours)', () => {
      assert.deepEqual(run('bookings.create', basic({ staff: [{ id: ids.sam, start: '09:30', end: '10:30' }] })).errors,
        [{ code: 'window-outside-booking', message: 'Sam\'s billing window must lie inside the booking\'s 09:00–10:00', field: 'staff[0]' }]);
      assert.equal(run('bookings.create', basic({ staff: [{ id: ids.sam, start: '09:00', end: '10:00' }] })).ok, true, 'the window may be the whole booking');
    });
    test('B2: no window bills the whole booking, as before', () => {
      const id = run('bookings.create', basic({ start: '09:00', end: '11:00', staff: [{ id: ids.sam }] })).id;
      assert.deepEqual(lines(id).staff, [{ person_id: ids.sam, start_time: '', end_time: '', line_cost: 180 }]);
    });

    // ---- B3 ----
    test('B3: a negative instrument amount is refused (today it was stored as -5)', () => {
      assert.deepEqual(run('bookings.create', basic({ instruments: [{ id: ids.prep, amount: -5 }] })).errors,
        [{ code: 'negative', message: 'Amount for Prep B cannot be negative', field: 'instruments[0].amount' }]);
    });
    test('B3: an amount sent for a time-billed instrument is stored as 0; a per-unit one keeps its amount', () => {
      const id = run('bookings.create', basic({ instruments: [{ id: ids.scope, amount: 7 }, { id: ids.prep, amount: 7 }] })).id;
      assert.deepEqual(lines(id).inst.map((l) => [l.instrument_id, l.amount]), [[ids.scope, 0], [ids.prep, 7]]);
    });

    // ---- B4 ----
    test('B4: the group discount percent is never an input', () => {
      assert.equal(run('bookings.create', basic({ groupOrg: 'Chem Lab', groupDiscountPct: 50 })).errors[0].code, 'unknown-field');
    });
    test('B4: the lab must be one the facility knows (today any string was stored)', () => {
      assert.deepEqual(run('bookings.create', basic({ groupOrg: 'Nowhere Lab' })).errors[0].field, 'groupOrg');
      assert.equal(run('bookings.create', basic({ groupOrg: 'Chem Lab' })).ok, true, 'a lab on someone\'s record');
      assert.equal(run('bookings.create', basic({ groupOrg: 'Vocab Lab', start: '11:00', end: '12:00' })).ok, true, 'a lab on the Labs list');
    });
    test('B4: the lab, its discount and its tier all come from one value and cannot disagree', () => {
      const bio = meeting(run('bookings.create', basic({ groupOrg: 'Bio Lab' })).id);
      const chem = meeting(run('bookings.create', basic({ groupOrg: 'Chem Lab', start: '11:00', end: '12:00' })).id);
      assert.deepEqual([bio.group_org, bio.group_discount_pct, bio.tier_id], ['Bio Lab', 10, ids.tier]);
      assert.deepEqual([chem.group_org, chem.group_discount_pct, chem.tier_id], ['Chem Lab', 5, null]);
    });
    test('B4: revoking or re-applying the lab discount needs Admin Mode', () => {
      assert.deepEqual(run('bookings.create', basic({ groupOrg: 'Bio Lab', groupDiscount: 'revoke' })).errors,
        [{ code: 'admin-required', message: 'Only Admin Mode can revoke or re-apply a lab\'s group discount' }]);
      const id = run('bookings.create', basic({ groupOrg: 'Bio Lab', groupDiscount: 'revoke' }), { admin: true }).id;
      assert.equal(meeting(id).group_discount_pct, 0);
    });
    test('B4: an edit keeps the discount the booking was saved with, even after the lab\'s standing rate changes', () => {
      const id = run('bookings.create', basic({ groupOrg: 'Bio Lab' })).id;
      DB.setGroupDiscount('Bio Lab', 30);
      run('bookings.update', { id, title: 'Renamed', end: '11:00' });
      assert.equal(meeting(id).group_discount_pct, 10);
    });
    test('B4: an edit that changes the lab takes the new lab\'s standing discount', () => {
      const id = run('bookings.create', basic({ groupOrg: 'Bio Lab' })).id;
      run('bookings.update', { id, groupOrg: 'Chem Lab' });
      assert.deepEqual([meeting(id).group_org, meeting(id).group_discount_pct], ['Chem Lab', 5]);
    });
    test('B4: "apply" on an edit takes the lab\'s current standing discount, not the old one', () => {
      const id = run('bookings.create', basic({ groupOrg: 'Bio Lab', groupDiscount: 'revoke' }), { admin: true }).id;
      DB.setGroupDiscount('Bio Lab', 30);
      assert.equal(run('bookings.update', { id, groupDiscount: 'apply' }).errors[0].code, 'admin-required');
      run('bookings.update', { id, groupDiscount: 'apply' }, { admin: true });
      assert.equal(meeting(id).group_discount_pct, 30);
    });
    test('B4: a lab no longer on any list survives an edit of something else, but cannot be newly chosen', () => {
      const id = run('bookings.create', basic({ groupOrg: 'Chem Lab' })).id;
      DB.run("UPDATE people SET organization='Renamed Chem' WHERE organization='Chem Lab'");
      assert.equal(run('bookings.update', { id, title: 'Still Chem' }).ok, true);
      assert.equal(meeting(id).group_org, 'Chem Lab');
      assert.equal(run('bookings.create', basic({ groupOrg: 'Chem Lab', start: '12:00', end: '13:00' })).errors[0].code, 'invalid-value');
    });

    // ---- B5 ----
    test('B5: a manual discount on a new booking needs Admin Mode (today the save never checked)', () => {
      assert.deepEqual(run('bookings.create', basic({ manualDiscountPct: 20 })).errors,
        [{ code: 'admin-required', message: 'Only Admin Mode can set a manual discount' }]);
      assert.equal(run('bookings.create', basic({ manualDiscountPct: 0 })).ok, true);
      assert.equal(meeting(run('bookings.create', basic({ manualDiscountPct: 20, start: '11:00', end: '12:00' }), { admin: true }).id).discount_pct, 20);
    });
    test('B5: a percent outside 0–100 is refused, never clamped (today 150 was stored as 100)', () => {
      const high = run('bookings.create', basic({ manualDiscountPct: 150 }), { admin: true }).errors[0];
      assert.deepEqual([high.code, high.message, high.field], ['too-large', 'Manual discount must be between 0 and 100', 'manualDiscountPct']);
      const low = run('bookings.create', basic({ manualDiscountPct: -5 }), { admin: true }).errors[0];
      assert.deepEqual([low.code, low.message], ['too-small', 'Manual discount must be between 0 and 100']);
      const id = run('bookings.create', basic({ manualDiscountPct: 20, start: '13:00', end: '14:00' }), { admin: true }).id;
      assert.equal(run('bookings.update', { id, manualDiscountPct: 101 }, { admin: true }).errors[0].message, 'Manual discount must be between 0 and 100');
    });
    test('B5: on an edit, keeping the stored manual discount needs nothing; changing it needs Admin Mode', () => {
      const id = run('bookings.create', basic({ manualDiscountPct: 20 }), { admin: true }).id;
      assert.equal(run('bookings.update', { id, manualDiscountPct: 20, title: 'Same discount' }).ok, true);
      assert.equal(run('bookings.update', { id, title: 'Discount not sent' }).ok, true, 'an edit that does not send the discount keeps it');
      assert.equal(meeting(id).discount_pct, 20);
      assert.deepEqual(run('bookings.update', { id, manualDiscountPct: 0 }).errors,
        [{ code: 'admin-required', message: 'Only Admin Mode can change a booking\'s manual discount' }]);
      assert.equal(meeting(id).discount_pct, 20);
    });

    // ---- B6, B7, B8 ----
    test('B6: a category not on the list is refused (today "Bogus" was stored); "Other" is not a category', () => {
      assert.equal(run('bookings.create', basic({ category: 'Bogus' })).errors[0].field, 'category');
      assert.equal(run('bookings.create', basic({ category: 'Consult' })).errors[0].code, 'invalid-value', 'exact match: the list says "consult"');
      assert.equal(run('bookings.create', basic({ category: 'Other' })).errors[0].code, 'invalid-value');
    });
    test('B6: the stored staff percent is what was billed — capped at 100 (today 150 was stored)', () => {
      DB.setCategoryPolicy('sync', { staff_pct: 150, requires_staff: false, follow_assisted: false });
      const over = meeting(run('bookings.create', basic({ category: 'sync', staff: [{ id: ids.sam }] })).id);
      const plain = meeting(run('bookings.create', basic({ category: 'training', start: '11:00', end: '12:00', staff: [{ id: ids.sam }] })).id);
      assert.deepEqual([over.category_staff_pct, over.subtotal], [100, 90]);
      assert.deepEqual([plain.category_staff_pct, plain.subtotal], [100, 90]);
    });
    test('B7: a retired grant cannot be newly chosen, and a grant that does not exist is refused (today any number was stored)', () => {
      assert.deepEqual(run('bookings.create', basic({ grantId: ids.oldGrant })).errors,
        [{ code: 'retired', message: 'Old Grant is retired and cannot be assigned to new work', field: 'grantId' }]);
      assert.equal(run('bookings.create', basic({ grantId: 999 })).errors[0].code, 'not-found');
      assert.equal(run('bookings.create', basic({ grantId: ids.grant })).ok, true);
    });
    test('B8: a retired person, instrument or staff member cannot be newly added', () => {
      assert.equal(run('bookings.create', basic({ attendeeIds: [ids.ron] })).errors[0].message, 'Ron is retired and cannot be assigned to new work');
      assert.equal(run('bookings.create', basic({ instruments: [{ id: ids.old }] })).errors[0].message, 'Old D is retired and cannot be assigned to new work');
      assert.equal(run('bookings.create', basic({ staff: [{ id: ids.tom }] })).errors[0].code, 'retired');
      assert.equal(run('bookings.create', basic({ attendeeIds: [ids.alice], instruments: [{ id: ids.scope }], staff: [{ id: ids.sam }] })).ok, true);
    });
    test('B8: only facility staff can be newly put on the staff list (today a non-staff person was billed at their rate)', () => {
      assert.deepEqual(run('bookings.create', basic({ staff: [{ id: ids.eve }] })).errors,
        [{ code: 'not-staff', message: 'Eve is not facility staff', field: 'staff[0]' }]);
    });
    test('B8: an instrument or staff id that does not exist is refused (today it was silently dropped)', () => {
      assert.equal(run('bookings.create', basic({ instruments: [{ id: 999 }] })).errors[0].code, 'not-found');
      assert.equal(run('bookings.create', basic({ category: 'assisted session', staff: [{ id: 999 }] })).errors[0].code, 'not-found',
        'a missing staff id once satisfied "requires a facility staff member"');
    });
    test('B8: a retired attendee, instrument or staff member already on a booking stays on it through an edit', () => {
      const id = run('bookings.create', basic({ attendeeIds: [ids.alice], instruments: [{ id: ids.scope }], staff: [{ id: ids.sam }] })).id;
      DB.setRetired('people', ids.alice, true);
      DB.setRetired('instruments', ids.scope, true);
      DB.run('UPDATE people SET is_staff=0 WHERE id=?', [ids.sam]);
      assert.equal(run('bookings.update', { id, title: 'Kept', attendeeIds: [ids.alice], instruments: [{ id: ids.scope }], staff: [{ id: ids.sam }] }).ok, true);
      assert.deepEqual([count('meeting_people WHERE meeting_id=?', [id]), count('meeting_instruments WHERE meeting_id=?', [id]), count('meeting_staff WHERE meeting_id=?', [id])], [1, 1, 1]);
      assert.equal(run('bookings.update', { id, attendeeIds: [ids.alice, ids.ron] }).errors[0].code, 'retired', 'but another retired person cannot join them');
    });

    // ---- B9 ----
    test('B9: "repeat until" before the booking date is refused with today\'s words', () => {
      assert.deepEqual(run('bookings.create', basic({ repeatUntil: '2026-06-30' })).errors,
        [{ code: 'invalid-repeat', message: '"Repeat until" date must be on or after the booking date', field: 'repeatUntil' }]);
    });
    test('B9: too many occurrences is refused, and the message states the true number (today it always said 53)', () => {
      assert.equal(run('bookings.create', basic({ date: '2026-01-01', repeatUntil: '2027-12-30' })).errors[0].message,
        'That repeat schedule would create 105 bookings — the max is 52. Choose a shorter "until" date.');
      assert.match(run('bookings.create', basic({ date: '2026-01-01', repeatUntil: '2026-12-31' })).errors[0].message, /create 53 bookings/);
      assert.equal(run('bookings.create', basic({ date: '2026-01-01', repeatUntil: '2026-12-24' }), { dryRun: true }).data.ids.length, 52);
      assert.equal(count('meetings'), 0);
    });
    test('B9: repeat every N weeks is a whole number of at least 1 (today 0 and -3 silently became 1)', () => {
      const zero = run('bookings.create', basic({ repeatWeeks: 0, repeatUntil: '2026-07-29' })).errors[0];
      assert.deepEqual([zero.code, zero.message, zero.field], ['too-small', 'Repeat every must be at least 1 week', 'repeatWeeks']);
      assert.equal(run('bookings.create', basic({ repeatWeeks: 2.5, repeatUntil: '2026-07-29' })).errors[0].code, 'invalid-type');
    });
    test('B9: a clash on any occurrence refuses the whole series, naming each date', () => {
      run('bookings.create', basic({ title: 'Blocker', date: '2026-07-15', instruments: [{ id: ids.scope }] }));
      const res = run('bookings.create', basic({ title: 'Series', repeatUntil: '2026-07-29', instruments: [{ id: ids.scope }] }));
      assert.deepEqual(res.errors, [{ code: 'conflict', message: 'Conflicts on 1 date(s) — 2026-07-15: Scope A is already booked 09:00–10:00 on "Blocker"' }]);
      assert.equal(count('meetings'), 1);
    });
  });

  describe('bookings.update', () => {
    beforeEach(boot);

    test('changes only what was sent; the lists and the money stay as they were', () => {
      const id = run('bookings.create', richInput()).id;
      const before = { m: strip(meeting(id)), l: lines(id), p: count('meeting_people WHERE meeting_id=?', [id]) };
      const res = run('bookings.update', { id, title: 'Renamed' });
      assert.deepEqual([res.ok, res.id, res.message, res.data.repriced], [true, id, 'Booking updated', false]);
      assert.deepEqual(strip(meeting(id)), Object.assign({}, before.m, { title: 'Renamed' }));
      assert.deepEqual(lines(id), before.l);
      assert.equal(count('meeting_people WHERE meeting_id=?', [id]), before.p);
    });

    test('a list that is sent replaces the whole list, and the attendee names follow', () => {
      const id = run('bookings.create', richInput()).id;
      run('bookings.update', { id, attendeeIds: [ids.eve] });
      assert.deepEqual(DB.rows('SELECT person_id FROM meeting_people WHERE meeting_id=?', [id]).map((r) => r.person_id), [ids.eve]);
      assert.equal(meeting(id).attendees, 'Eve');
    });

    test('a booking that does not exist is refused, not reported as updated', () => {
      assert.deepEqual(run('bookings.update', { id: 999, title: 'x' }).errors, [{ code: 'not-found', message: 'Booking 999 was not found', field: 'id' }]);
    });

    test('a blank title is refused with the edit dialog\'s own words', () => {
      const id = run('bookings.create', basic()).id;
      assert.deepEqual(run('bookings.update', { id, title: '' }).errors, [{ code: 'required', message: 'Title required', field: 'title' }]);
    });

    test('B12: nothing priced changed → every money column and line is kept, even though rates moved', () => {
      const id = run('bookings.create', richInput()).id;
      const before = { m: meeting(id), l: lines(id) };
      // Everything that sets a price moves: instrument costs, tax, the tier's own percent, the tier
      // rate for Scope A, which tier the lab is on, the category policy and the lab's discount.
      DB.run('UPDATE instruments SET cost=999');
      DB.setConfig('tax_pct', 50);
      DB.run('UPDATE pricing_tiers SET overhead_pct=60 WHERE id=?', [ids.tier]);
      DB.setInstrumentTierRate(ids.scope, ids.tier, 777);
      DB.setGroupTier('Bio Lab', DB.upsertPricingTierByName('External', 40));
      DB.setCategoryPolicy('consult', { staff_pct: 80, requires_staff: false, follow_assisted: false });
      DB.setGroupDiscount('Bio Lab', 40);
      const res = run('bookings.update', { id, date: '2026-07-08', projectId: null, grantId: null, attendeeIds: [ids.eve], tags: ['x'], note: 'n', actions: 'a' });
      assert.equal(res.data.repriced, false);
      const after = meeting(id);
      ['subtotal', 'total_before_tax', 'total_cost', 'tier_id', 'tier_overhead_pct', 'category_staff_pct', 'group_discount_pct', 'discount_pct', 'group_org']
        .forEach((c) => assert.equal(after[c], before.m[c], c));
      assert.deepEqual([after.tier_id, after.tier_overhead_pct, after.category_staff_pct, after.group_discount_pct], [ids.tier, 15, 50, 10]);
      assert.deepEqual(lines(id), before.l);
    });

    test('B12: one priced change → the whole booking is re-priced at today\'s rates', () => {
      const id = run('bookings.create', basic({ instruments: [{ id: ids.scope }, { id: ids.prep, amount: 2 }] })).id;
      DB.run('UPDATE instruments SET cost=cost*2');
      const res = run('bookings.update', { id, end: '11:00' });
      assert.equal(res.data.repriced, true);
      // Scope A 400/h × 2 h = 800, and Prep B — whose amount did not change — at its new 30 = 60.
      assert.deepEqual(lines(id).inst.map((l) => l.line_cost), [800, 60]);
    });

    test('B12: a time-billed instrument\'s amount is never a priced change', () => {
      const id = run('bookings.create', basic({ instruments: [{ id: ids.scope }] })).id;
      DB.run('UPDATE meeting_instruments SET amount=7 WHERE meeting_id=?', [id]); // an old row from before B3
      DB.run('UPDATE instruments SET cost=999 WHERE id=?', [ids.scope]);
      assert.equal(run('bookings.update', { id, instruments: [{ id: ids.scope, amount: 3 }] }).data.repriced, false);
    });

    test('B11: a cancelled booking cannot have its times changed', () => {
      const id = run('bookings.create', basic({ attendeeIds: [ids.alice], instruments: [{ id: ids.scope }] })).id;
      DB.setBookingCancelled(id, true, true);
      assert.deepEqual(run('bookings.update', { id, end: '11:00' }).errors, [{ code: 'cancelled-locked', message: 'This booking is cancelled. Reinstate it to change its times, instruments, staff or billing.' }]);
      assert.equal(meeting(id).end_time, '10:00');
    });

    test('B11: a cancelled booking cannot have its instruments, amounts, staff, windows, lab, category or discounts changed', () => {
      const id = run('bookings.create', basic({ groupOrg: 'Bio Lab', instruments: [{ id: ids.prep, amount: 1 }], staff: [{ id: ids.sam }] })).id;
      DB.setBookingCancelled(id, true, true);
      const locked = (patch, ctx) => assert.equal(run('bookings.update', Object.assign({ id }, patch), ctx).errors[0].code, 'cancelled-locked', JSON.stringify(patch));
      locked({ instruments: [] });
      locked({ instruments: [{ id: ids.prep, amount: 2 }] });
      locked({ staff: [{ id: ids.dana }] });
      locked({ staff: [{ id: ids.sam, start: '09:00', end: '09:30' }] });
      locked({ groupOrg: 'Chem Lab' });
      locked({ category: 'consult' });
      locked({ manualDiscountPct: 10 }, { admin: true });
      locked({ groupDiscount: 'revoke' }, { admin: true });
    });

    test('B11: a cancelled booking\'s title, note, actions, tags, date, project, grant and attendees stay editable — and resending unchanged values is fine', () => {
      const id = run('bookings.create', basic({ attendeeIds: [ids.alice], instruments: [{ id: ids.scope }] })).id;
      DB.setBookingCancelled(id, true, true);
      const res = run('bookings.update', {
        id, title: 'T', note: 'N', actions: 'A', tags: ['t'], date: '2026-07-02', projectId: ids.live, grantId: ids.grant,
        attendeeIds: [ids.eve], start: '09:00', end: '10:00', instruments: [{ id: ids.scope }]
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.deepEqual([meeting(id).title, meeting(id).date, meeting(id).is_cancelled, meeting(id).billing_retained], ['T', '2026-07-02', 1, 1]);
      // BK-13: it gave its slot back, so someone else's booking there now does not block its edits.
      assert.equal(run('bookings.create', basic({ title: 'Taker', date: '2026-07-02', instruments: [{ id: ids.scope }] })).ok, true);
      assert.equal(run('bookings.update', { id, note: 'Still editable' }).ok, true);
    });

    test('B11: a cancelled booking whose stored times or amounts break B1–B3 can still have its notes edited', () => {
      // An old row the new rules would refuse: an instrument with a start but no end, and a negative amount.
      DB.run("INSERT INTO meetings (title, date, start_time, end_time, total_cost, is_cancelled) VALUES ('Old', ?, '09:00', '', 50, 1)", [PAST]);
      DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id, amount) VALUES (1, ?, -5)', [ids.prep]);
      assert.equal(run('bookings.update', { id: 1, note: 'Annotated' }).ok, true);
      DB.run('UPDATE meetings SET is_cancelled=0 WHERE id=1');
      // An active booking saves too while its times, instruments and staff are left alone (see the
      // legacy-shape tests below); changing an amount without fixing it is refused.
      assert.equal(run('bookings.update', { id: 1, note: 'Annotated' }).ok, true);
      assert.equal(run('bookings.update', { id: 1, instruments: [{ id: ids.prep, amount: -6 }] }).errors[0].code, 'negative');
    });

    /* "Sent" versus "changed": the Edit dialog sends every field every time, so B1–B3 judge what
       changed from what is stored. A booking saved by 1.13.0 in a shape they now refuse keeps its
       title, note, attendees and the rest editable — with every stored value and every money
       column, and every line row, exactly as they were — until its times, instruments or staff are
       touched; then the whole result must satisfy them, exactly as before. */
    describe('a booking stored in a shape 1.13.0 allowed (B1–B3) can still be edited', () => {
      const plant = (title, { start = '', end = '', inst = [], staff = [] }) => {
        DB.run("INSERT INTO meetings (title, date, start_time, end_time, attendees, subtotal, total_before_tax, total_cost) VALUES (?,?,?,?, 'Alice', 100, 110, 123.45)", [title, FUTURE, start, end]);
        const id = DB.row('SELECT last_insert_rowid() AS id').id;
        DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?,?)', [id, ids.alice]);
        inst.forEach(([iid, amount]) => DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id, amount, line_cost) VALUES (?,?,?,7.5)', [id, iid, amount]));
        staff.forEach(([pid, st, en]) => DB.run('INSERT INTO meeting_staff (meeting_id, person_id, start_time, end_time, line_cost) VALUES (?,?,?,?,9.25)', [id, pid, st, en]));
        return id;
      };
      // What the Edit dialog sends: everything it shows, exactly as stored.
      const dialogState = (id) => {
        const m = meeting(id); const l = lines(id);
        return {
          id, title: m.title, date: m.date, start: m.start_time, end: m.end_time, projectId: m.project_id, grantId: m.grant_id,
          groupOrg: m.group_org, category: m.category, actions: m.actions, tags: [], attendeeIds: [ids.alice],
          instruments: l.inst.map((r) => ({ id: r.instrument_id, amount: r.amount })),
          staff: l.staff.map((r) => ({ id: r.person_id, start: r.start_time, end: r.end_time }))
        };
      };
      // `shape` names instruments by 'scope' / 'prep' and staff by 'sam', resolved after the seed.
      const CASES = [
        { label: 'an instrument and no times', shape: { inst: [['scope', 0]] }, touch: (id) => ({ id, instruments: [{ id: ids.scope }, { id: ids.prep, amount: 1 }] }),
          refused: ['times-required', 'A booking with instruments or facility staff needs a start and an end time'], fix: (id) => ({ id, start: '09:00', end: '10:00' }) },
        { label: 'a staff member and no times', shape: { staff: [['sam', '', '']] }, touch: (id) => ({ id, staff: [{ id: ids.sam }, { id: ids.dana }] }),
          refused: ['times-required', 'A booking with instruments or facility staff needs a start and an end time'], fix: (id) => ({ id, start: '09:00', end: '10:00' }) },
        { label: 'a start with no end', shape: { start: '09:00' }, touch: (id) => ({ id, start: '09:30' }),
          refused: ['times-incomplete', 'Give both a start and an end time, or neither'], fix: (id) => ({ id, end: '10:00' }) },
        { label: 'a negative per-unit amount', shape: { start: '09:00', end: '10:00', inst: [['prep', -5]] }, touch: (id) => ({ id, instruments: [{ id: ids.prep, amount: -6 }] }),
          refused: ['negative', 'Amount for Prep B cannot be negative'], fix: (id) => ({ id, instruments: [{ id: ids.prep, amount: 2 }] }) },
        { label: 'a staff window with one end', shape: { start: '13:00', end: '14:00', staff: [['sam', '13:30', '']] }, touch: (id) => ({ id, staff: [{ id: ids.sam, start: '13:20', end: '' }] }),
          refused: ['window-incomplete', "Sam's billing window needs both a start and an end time, or neither to bill the whole booking"], fix: (id) => ({ id, staff: [{ id: ids.sam, start: '13:30', end: '14:00' }] }) },
        { label: 'a staff window that ends before it starts', shape: { start: '13:00', end: '14:00', staff: [['sam', '13:40', '13:20']] }, touch: (id) => ({ id, staff: [{ id: ids.sam, start: '13:45', end: '13:20' }] }),
          refused: ['invalid-window', "Sam's billing window must end after it starts"], fix: (id) => ({ id, staff: [{ id: ids.sam, start: '13:10', end: '13:20' }] }) },
        { label: 'a staff window outside the booking (left behind when it was moved)', shape: { start: '13:00', end: '14:00', staff: [['sam', '12:00', '13:30']] }, touch: (id) => ({ id, end: '14:30' }),
          refused: ['window-outside-booking', "Sam's billing window must lie inside the booking's 13:00–14:30"], fix: (id) => ({ id, staff: [{ id: ids.sam, start: '13:00', end: '13:30' }], end: '14:30' }) }
      ];
      CASES.forEach((c) => {
        const make = () => plant('Legacy: ' + c.label, {
          start: c.shape.start, end: c.shape.end,
          inst: (c.shape.inst || []).map(([n, amount]) => [ids[n], amount]),
          staff: (c.shape.staff || []).map(([n, st, en]) => [ids[n], st, en])
        });
        test(`${c.label}: a title-only save succeeds and moves nothing; the dialog's whole state saves too`, () => {
          const id = make();
          const before = { m: strip(meeting(id)), l: lines(id) };
          const minimal = run('bookings.update', { id, title: 'Renamed' });
          assert.equal(minimal.ok, true, JSON.stringify(minimal));
          assert.equal(minimal.data.repriced, false);
          assert.deepEqual(strip(meeting(id)), Object.assign({}, before.m, { title: 'Renamed' }));
          assert.deepEqual(lines(id), before.l, 'every line row is untouched');
          const whole = run('bookings.update', Object.assign(dialogState(id), { title: 'Renamed twice', actions: 'Next', tags: ['legacy'] }));
          assert.equal(whole.ok, true, JSON.stringify(whole));
          assert.deepEqual(strip(meeting(id)), Object.assign({}, before.m, { title: 'Renamed twice', actions: 'Next', tags: 'legacy' }));
          assert.deepEqual(lines(id), before.l);
          assert.equal(count('meeting_people WHERE meeting_id=?', [id]), 1);
        });
        test(`${c.label}: the title, note, date, project, grant and attendees all stay editable`, () => {
          const id = make();
          const res = run('bookings.update', { id, title: 'New', note: 'A note', date: '2026-07-02', projectId: ids.live, grantId: ids.grant, attendeeIds: [ids.alice, ids.eve] });
          assert.equal(res.ok, true, JSON.stringify(res));
          const m = meeting(id);
          assert.deepEqual([m.title, m.note, m.date, m.project_id, m.grant_id, m.total_cost], ['New', 'A note', '2026-07-02', ids.live, ids.grant, 123.45]);
        });
        test(`${c.label}: changing the part it concerns without fixing it is refused, with the same words as ever, and nothing is stored`, () => {
          const id = make();
          const before = { m: strip(meeting(id)), l: lines(id) };
          const res = run('bookings.update', c.touch(id));
          assert.deepEqual([res.errors[0].code, res.errors[0].message], c.refused);
          assert.deepEqual(strip(meeting(id)), before.m);
          assert.deepEqual(lines(id), before.l);
        });
        test(`${c.label}: fixing it saves, and re-prices`, () => {
          const id = make();
          const res = run('bookings.update', c.fix(id));
          assert.equal(res.ok, true, JSON.stringify(res));
          assert.equal(res.data.repriced, true);
        });
        test(`${c.label}: bookings.price lists nothing for an untouched edit, and lists it once the part is changed`, () => {
          const id = make();
          const untouched = run('bookings.price', dialogState(id));
          assert.equal(untouched.ok, true, JSON.stringify(untouched));
          assert.deepEqual(untouched.data.problems, []);
          assert.equal(run('bookings.price', { id }).data.problems.length, 0);
          const touched = run('bookings.price', c.touch(id));
          if (c.refused[0] === 'negative') assert.equal(touched.errors[0].message, c.refused[1], 'a changed negative amount is refused outright, as ever');
          else assert.deepEqual(touched.data.problems.map((p) => p.message), [c.refused[1]]);
        });
      });

      test('create is unchanged: every one of these shapes is still refused for a NEW booking', () => {
        assert.equal(run('bookings.create', basic({ start: '', end: '', instruments: [{ id: ids.scope }] })).errors[0].code, 'times-required');
        assert.equal(run('bookings.create', basic({ end: '' })).errors[0].code, 'times-incomplete');
        assert.equal(run('bookings.create', basic({ instruments: [{ id: ids.prep, amount: -5 }] })).errors[0].code, 'negative');
        assert.equal(run('bookings.create', basic({ staff: [{ id: ids.sam, start: '09:10' }] })).errors[0].code, 'window-incomplete');
      });

      test('a booking that already overlaps another, or a grant that has since been deleted, does not block a title edit — only moving the slot or changing the grant does', () => {
        const a = run('bookings.create', basic({ instruments: [{ id: ids.scope }] })).id;
        // Planted below the check, as an old release could have left it.
        DB.run("INSERT INTO meetings (title, date, start_time, end_time, grant_id) VALUES ('Overlapper', ?, '09:30', '10:30', 99)", [FUTURE]);
        const b = DB.row('SELECT last_insert_rowid() AS id').id;
        DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id, amount) VALUES (?,?,0)', [b, ids.scope]);
        assert.equal(run('bookings.update', { id: b, title: 'Overlapper, renamed', grantId: 99, start: '09:30', end: '10:30', instruments: [{ id: ids.scope }] }).ok, true);
        assert.equal(meeting(b).grant_id, 99, 'the grant that no longer exists is left as it was');
        assert.match(run('bookings.update', { id: b, end: '10:45' }).errors[0].message, /Scope A is already booked/);
        assert.equal(run('bookings.update', { id: b, grantId: 98 }).errors[0].code, 'not-found');
        assert.equal(meeting(a).title, 'Session');
      });

      test('discounts stored outside 0–100 are written back as stored when nothing priced changed', () => {
        DB.run("INSERT INTO meetings (title, date, discount_pct, group_discount_pct, total_cost) VALUES ('Odd discounts', ?, 150, -5, 10)", [FUTURE]);
        const before = strip(meeting(1));
        assert.equal(run('bookings.update', { id: 1, title: 'Odd, renamed' }).ok, true);
        assert.deepEqual(strip(meeting(1)), Object.assign({}, before, { title: 'Odd, renamed' }));
      });
    });

    describe('bookings.price says whether the booking has started, as bookings.update judges it', () => {
      test('from the stored date and start time against the command\'s clock — an input date cannot change it', () => {
        const past = run('bookings.create', basic({ date: PAST })).id;
        const future = run('bookings.create', basic({ date: FUTURE, start: '11:00', end: '12:00' })).id;
        assert.equal(run('bookings.price', { id: past }).data.started, true);
        assert.equal(run('bookings.price', { id: future }).data.started, false);
        assert.equal(run('bookings.price', { id: past, date: FUTURE }).data.started, true, 'judged on what is stored');
        assert.equal(run('bookings.price', { id: future, date: PAST }).data.started, false);
        // The clock is 10:00 on 15 June: 09:59 has started, 10:01 has not.
        const today = '2026-06-15';
        const earlier = run('bookings.create', basic({ date: today, start: '09:59', end: '10:30' })).id;
        const later = run('bookings.create', basic({ date: today, start: '10:01', end: '10:30', title: 'Later' })).id;
        assert.deepEqual([run('bookings.price', { id: earlier }).data.started, run('bookings.price', { id: later }).data.started], [true, false]);
        assert.equal(run('bookings.price', { id: earlier }, { now: new Date(2026, 5, 15, 9, 0, 0) }).data.started, false, 'the caller\'s clock, not the wall clock');
      });
      test('a booking with no date has not started; a time-less booking counts from 00:00; no id, no answer', () => {
        DB.run("INSERT INTO meetings (title, date) VALUES ('Dateless', NULL)");
        assert.equal(run('bookings.price', { id: 1 }).data.started, false);
        assert.equal(run('bookings.price', basic()).data.started, undefined);
        const id = run('bookings.create', { title: 'Note', date: '2026-06-15' }).id;
        assert.equal(run('bookings.price', { id }).data.started, true);
      });
      test('a cancelled booking\'s locked quote says it too, and it agrees with the B17 rule update applies', () => {
        const id = run('bookings.create', basic({ date: PAST, instruments: [{ id: ids.scope }] })).id;
        run('bookings.cancel', { id }, { confirmed: ['cancel'] });
        assert.equal(run('bookings.price', { id }).data.started, true);
        assert.match(run('bookings.update', { id, date: FUTURE }).errors[0].message, /Only Admin Mode can move a booking that has already started/);
      });
    });

    test('G8: editing a booking already on an archived project does not ask; moving one onto it does', () => {
      const onArchived = run('bookings.create', basic({ projectId: ids.archived }), { confirmed: ['archived-project'] }).id;
      assert.equal(run('bookings.update', { id: onArchived, title: 'Annotated' }).ok, true);
      const onLive = run('bookings.create', basic({ projectId: ids.live, start: '11:00', end: '12:00' })).id;
      assert.equal(run('bookings.update', { id: onLive, projectId: ids.archived }).confirm.code, 'archived-project');
      assert.equal(meeting(onLive).project_id, ids.live);
    });

    test('an old booking saved without staff in a category that now needs it can still be edited — until its category or staff change', () => {
      DB.run("INSERT INTO meetings (title, date, category) VALUES ('Legacy', ?, 'assisted session')", [FUTURE]);
      assert.equal(run('bookings.update', { id: 1, title: 'Annotated' }).ok, true);
      assert.equal(run('bookings.update', { id: 1, category: 'training' }).errors[0].code, 'staff-required');
      DB.run("INSERT INTO meetings (title, date, category) VALUES ('Fresh', ?, 'sync')", [FUTURE]);
      assert.equal(run('bookings.update', { id: 2, category: 'assisted session' }).errors[0].code, 'staff-required');
    });

    test('B10: an edit asks about a Down instrument only if the instruments changed or the session is still to come', () => {
      const past = run('bookings.create', basic({ date: PAST, instruments: [{ id: ids.down }] }), { confirmed: ['instrument-unavailable'] }).id;
      const future = run('bookings.create', basic({ instruments: [{ id: ids.down }] }), { confirmed: ['instrument-unavailable'] }).id;
      assert.equal(run('bookings.update', { id: past, title: 'Notes' }).ok, true);
      assert.equal(run('bookings.update', { id: future, title: 'Notes' }).confirm.code, 'instrument-unavailable');
      assert.equal(run('bookings.update', { id: past, instruments: [{ id: ids.down }, { id: ids.scope }] }).confirm.code, 'instrument-unavailable');
    });

    test('an edit does not clash with itself, and skips advance notice unless the date or start moves', () => {
      const id = run('bookings.create', basic({ date: PAST, instruments: [{ id: ids.scope }] })).id;
      DB.run('UPDATE instruments SET min_notice_hours=48 WHERE id=?', [ids.scope]);
      assert.equal(run('bookings.update', { id, end: '10:30' }).ok, true, 'a past booking keeps its slot: notice is not re-litigated');
      // Moving a started booking into the future is an Admin Mode action (B17); with it, the notice rule applies.
      assert.equal(run('bookings.update', { id, date: '2026-06-16' }, { admin: true }).errors[0].message, 'Scope A requires at least 48 hours advance notice');
    });

    describe('B17 (owner): a charge that stands cannot be edited away without Admin Mode', () => {
      const MOVE = 'Only Admin Mode can move a booking that has already started to a time that has not started yet';
      const LOWER = 'Only Admin Mode can lower the charge of a booking that has already started';
      // NOW is 2026-06-15 10:00; PAST is 2026-06-01, FUTURE is 2026-07-01. Scope A bills by the hour.
      const started = () => run('bookings.create', basic({ date: PAST, start: '09:00', end: '11:00', instruments: [{ id: ids.scope }] })).id;

      test('a started booking cannot be moved to a day that has not arrived, but can be moved within the past', () => {
        const id = started();
        assert.deepEqual(run('bookings.update', { id, date: FUTURE }).errors, [{ code: 'admin-required', message: MOVE }]);
        assert.equal(meeting(id).date, PAST);
        assert.equal(run('bookings.update', { id, date: '2026-06-02' }).ok, true, 'correcting which past day it was is not a way round the charge');
        assert.equal(run('bookings.update', { id, date: FUTURE }, { admin: true }).ok, true);
      });

      test('a started booking cannot have its start time pushed past now on the same day', () => {
        const id = run('bookings.create', basic({ date: '2026-06-15', start: '09:00', end: '18:00', instruments: [{ id: ids.scope }] })).id;
        assert.equal(run('bookings.update', { id, start: '11:00' }).errors[0].message, MOVE, '11:00 has not arrived at 10:00');
        assert.equal(run('bookings.update', { id, start: '09:30', end: '18:30' }).ok, true, 'still started, and no cheaper');
      });

      test('the route the review found is closed: kept charge → move to the future → reinstate → cancel as "not started"', () => {
        const id = started();
        assert.equal(run('bookings.cancel', { id }, { confirmed: ['cancel'] }).data.billingRetained, true);
        assert.equal(run('bookings.update', { id, date: FUTURE }).errors[0].message, MOVE, 'a cancelled booking that had started cannot be moved forward either');
        run('bookings.reinstate', { id });
        assert.equal(run('bookings.update', { id, date: FUTURE }).errors[0].message, MOVE);
        assert.equal(run('bookings.cancel', { id }, { confirmed: ['cancel'] }).data.billingRetained, true, 'so cancelling again still keeps the charge');
      });

      test('a booking that has not started can be moved freely, cancelled or not', () => {
        const id = run('bookings.create', basic({ date: FUTURE, instruments: [{ id: ids.scope }] })).id;
        assert.equal(run('bookings.update', { id, date: '2026-07-05' }).ok, true);
        DB.setBookingCancelled(id, true, false);
        assert.equal(run('bookings.update', { id, date: '2026-07-09' }).ok, true);
      });

      test('a started booking cannot be made cheaper; the same price or a higher one is fine', () => {
        const id = started();
        const total = meeting(id).total_cost;
        assert.ok(total > 0);
        assert.deepEqual(run('bookings.update', { id, end: '10:00' }).errors, [{ code: 'admin-required', message: LOWER }], 'one hour instead of two');
        assert.equal(run('bookings.update', { id, instruments: [] }).errors[0].message, LOWER, 'removing the instrument would zero it');
        assert.equal(meeting(id).total_cost, total, 'nothing was written');
        assert.equal(run('bookings.update', { id, title: 'Renamed', note: 'n' }).ok, true, 'nothing priced changed');
        assert.equal(run('bookings.update', { id, end: '12:00' }).ok, true, 'three hours: a higher total');
        assert.equal(run('bookings.update', { id, end: '10:00' }, { admin: true }).ok, true, 'Admin Mode may lower it');
        assert.ok(meeting(id).total_cost < total);
      });

      test('a booking that has not started can be made cheaper by anyone', () => {
        const id = run('bookings.create', basic({ date: FUTURE, start: '09:00', end: '11:00', instruments: [{ id: ids.scope }] })).id;
        assert.equal(run('bookings.update', { id, end: '10:00' }).ok, true);
      });
    });

    test('B1 applies to the edited result: removing the end time of a booking with an instrument is refused', () => {
      const id = run('bookings.create', basic({ instruments: [{ id: ids.scope }] })).id;
      assert.equal(run('bookings.update', { id, end: '' }).errors[0].code, 'times-incomplete');
      assert.equal(run('bookings.update', { id, start: '', end: '' }).errors[0].code, 'times-required');
    });

    test('a dry run of an edit leaves the booking as it was', () => {
      const id = run('bookings.create', richInput()).id;
      const before = { m: strip(meeting(id)), l: lines(id) };
      assert.equal(run('bookings.update', { id, end: '12:00', attendeeIds: [] }, { dryRun: true }).dryRun, true);
      assert.deepEqual({ m: strip(meeting(id)), l: lines(id) }, before);
    });

    // F3 (fourth review of 1.16.0): `data.groupPct` is what the booking will hold. For an edit that does not re-price it is the percent the booking was SAVED
    // with, not the lab's current one. A mutation that reported (and wrote) the lab's current percent passed every test before this one.
    test('an edit that does not re-price keeps, reports and stores the percent the booking was saved with, not the lab\'s current one', () => {
      const id = run('bookings.create', basic({ instruments: [{ id: ids.scope }], groupOrg: 'Bio Lab' })).id;
      assert.equal(meeting(id).group_discount_pct, 10, 'saved with the lab\'s percent of the time');
      DB.setGroupDiscount('Bio Lab', 30);                       // the lab's standing discount moves afterwards
      const saved = meeting(id);
      const dry = run('bookings.update', { id, title: 'Renamed' }, { dryRun: true });
      assert.equal(dry.ok, true, JSON.stringify(dry));
      assert.equal(dry.data.repriced, false);
      assert.equal(dry.data.groupPct, 10, 'the dry run reports the stored percent');
      const real = run('bookings.update', { id, title: 'Renamed' });
      assert.equal(real.data.groupPct, 10);
      assert.equal(meeting(id).group_discount_pct, 10, 'and that is what stays stored');
      assert.equal(meeting(id).total_cost, saved.total_cost, 'the saved total is untouched');
      // The lab named again is the lab the booking already has: still not a re-price of the percent.
      const same = run('bookings.update', { id, groupOrg: 'Bio Lab', title: 'Again' });
      assert.equal(same.ok, true, JSON.stringify(same));
      assert.equal(same.data.groupPct, meeting(id).group_discount_pct, 'what is reported is what is stored');
    });
  });

  describe('bookings.cancel', () => {
    beforeEach(boot);
    const booked = (date, extra) => run('bookings.create', Object.assign({ title: 'Session', date, start: '09:00', end: '10:00', attendeeIds: [ids.alice] }, extra || {})).id;
    const withCharge = (date) => booked(date, { instruments: [{ id: ids.scope }] }); // 200/h, +5% legacy overhead, +8% tax → $226.80

    test('the confirmation carries the dialog\'s sentence for each case', () => {
      const msg = (id, ctx) => run('bookings.cancel', { id }, ctx).confirm;
      const tail = ' The booking stays logged with its line items, and its instrument and staff time is freed up for other bookings.';
      const c = msg(withCharge(FUTURE));
      assert.deepEqual(c, { code: 'cancel', title: 'Cancel Booking', message: 'Cancel "Session"? It hasn\'t started yet, so its $226.80 charge is dropped from Project Costs.' + tail, confirmText: 'Cancel Booking', cancelText: 'Keep Booking' });
      assert.equal(msg(booked(FUTURE)).message, 'Cancel "Session"? It hasn\'t started yet, so nothing is charged.' + tail);
      assert.equal(msg(withCharge(PAST)).message, 'Cancel "Session"? Its start time has passed, so the slot was held and its $226.80 charge still counts toward Project Costs. Only Admin Mode can waive it.' + tail);
      assert.equal(msg(booked(PAST)).message, 'Cancel "Session"? Its start time has passed, so it stays on the record as a late cancellation.' + tail);
      DB.setConfig('cancel_after_start_charge', 0);
      DB.setConfig('cancel_before_start_charge', 1);
      assert.equal(msg(withCharge('2026-05-01')).message, 'Cancel "Session"? Its start time has passed, but this facility\'s cancellation rule drops the charge for after-start cancellations, so its $226.80 charge is dropped from Project Costs.' + tail);
      assert.equal(msg(withCharge('2026-08-01')).message, 'Cancel "Session"? It hasn\'t started yet, but this facility\'s cancellation rule keeps the charge for before-start cancellations, so its $226.80 charge still counts toward Project Costs.' + tail);
      assert.equal(count('meetings WHERE is_cancelled=1'), 0, 'asking changes nothing');
    });

    test('"has it started?" is measured against the caller\'s now, not the wall clock', () => {
      const id = withCharge('2026-06-15'); // 09:00 on the day of NOW (10:00)
      const before = run('bookings.cancel', { id }, { now: new Date(2026, 5, 15, 8, 59) }).confirm.message;
      const after = run('bookings.cancel', { id }, { now: new Date(2026, 5, 15, 9, 0) }).confirm.message;
      assert.match(before, /hasn't started yet/);
      assert.match(after, /start time has passed/);
    });

    test('a started booking with no charge keeps nothing, whatever the rule says', () => {
      const id = booked(PAST); // an attendee, no lines, no cost
      assert.deepEqual(run('bookings.cancel', { id }, { confirmed: ['cancel'] }).data, { outcome: 'cancelled', billingRetained: false });
      assert.equal(meeting(id).billing_retained, 0);
    });

    test('confirmed, the flag and the retained charge are written', () => {
      const id = withCharge(PAST);
      const res = run('bookings.cancel', { id }, { confirmed: ['cancel'] });
      assert.deepEqual([res.message, res.data], ['Booking cancelled — charge kept', { outcome: 'cancelled', billingRetained: true }]);
      assert.deepEqual([meeting(id).is_cancelled, meeting(id).billing_retained, !!meeting(id).cancelled_at], [1, 1, true]);
      assert.equal(count('meeting_instruments WHERE meeting_id=?', [id]), 1, 'line items stay');
    });

    test('G6: cancelling a cancelled booking is refused — it no longer reinstates it (today it was a toggle)', () => {
      const id = withCharge(PAST);
      run('bookings.cancel', { id }, { confirmed: ['cancel'] });
      assert.deepEqual(run('bookings.cancel', { id }, { confirmed: ['cancel', 'delete'] }).errors, [{ code: 'already-cancelled', message: '"Session" is already cancelled. To change whether its charge is kept, reinstate it and cancel it again.', field: 'id' }]);
      assert.deepEqual([meeting(id).is_cancelled, meeting(id).billing_retained], [1, 1]);
    });

    test('B13: an admin cancelling a started booking with a charge is asked to keep or waive it', () => {
      const id = withCharge(PAST);
      const res = run('bookings.cancel', { id }, { admin: true });
      assert.deepEqual(res.choice, {
        field: 'billing', title: 'Cancel Booking',
        message: '"Session" has already passed its start time, so the facility held that slot. The booking stays on the record either way — does its $226.80 charge still count toward Project Costs?',
        options: [{ value: 'waive', label: 'Cancel & Waive Charge' }, { value: 'keep', label: 'Cancel & Keep Charge' }]
      });
      const waived = run('bookings.cancel', { id, billing: 'waive' }, { admin: true });
      assert.deepEqual(waived.data, { outcome: 'cancelled', billingRetained: false }, 'the choice is the person\'s answer; no second confirmation');
    });

    test('B13: an admin\'s choice overrides the Settings rule', () => {
      DB.setConfig('cancel_after_start_charge', 0);
      const id = withCharge(PAST);
      assert.equal(run('bookings.cancel', { id, billing: 'keep' }, { admin: true }).data.billingRetained, true);
    });

    test('B13: without Admin Mode, billing may only repeat what the rule gives', () => {
      const id = withCharge(PAST); // the rule keeps it
      assert.deepEqual(run('bookings.cancel', { id, billing: 'waive' }).errors,
        [{ code: 'admin-required', message: 'Only Admin Mode can override the cancellation rule for this booking\'s charge' }]);
      assert.equal(run('bookings.cancel', { id, billing: 'keep' }).confirm.code, 'cancel');
      assert.equal(run('bookings.cancel', { id, billing: 'keep' }, { confirmed: ['cancel'] }).data.billingRetained, true);
    });

    test('B13: before the start time not even Admin Mode chooses — the rule decides', () => {
      const id = withCharge(FUTURE);
      assert.equal(run('bookings.cancel', { id }, { admin: true }).confirm.code, 'cancel');
      assert.equal(run('bookings.cancel', { id, billing: 'keep' }, { admin: true }).errors[0].code, 'invalid-value');
    });

    test('B13: an empty booking asks to delete — a danger confirmation — and is deleted with its child rows', () => {
      const id = run('bookings.create', { title: 'Empty note', date: FUTURE, actions: 'Call back' }).id;
      const asked = run('bookings.cancel', { id }, { confirmed: ['cancel'] });
      assert.deepEqual(asked.confirm, {
        code: 'delete', title: 'Delete Booking',
        message: '"Empty note" has no attendees, instruments, staff or cost recorded against it, so there\'s no record to keep. Delete permanently?',
        confirmText: 'Delete', danger: true
      });
      assert.ok(meeting(id), 'a "cancel" confirmation does not authorise a delete');
      const res = run('bookings.cancel', { id }, { confirmed: ['delete'] });
      assert.deepEqual([res.message, res.data], ['Booking deleted', { outcome: 'deleted', billingRetained: false }]);
      assert.equal(meeting(id), null);
    });

    test('a "delete" confirmation cannot delete a booking that has a record', () => {
      const id = booked(FUTURE);
      assert.equal(run('bookings.cancel', { id }, { confirmed: ['delete'] }).confirm.code, 'cancel');
      assert.equal(meeting(id).is_cancelled, 0);
    });

    test('a dry run of a confirmed cancel leaves the booking active', () => {
      const id = withCharge(PAST);
      const res = run('bookings.cancel', { id }, { confirmed: ['cancel'], dryRun: true });
      assert.deepEqual([res.dryRun, res.data.outcome, meeting(id).is_cancelled], [true, 'cancelled', 0]);
    });

    test('a booking that does not exist is refused', () => {
      assert.equal(run('bookings.cancel', { id: 999 }).errors[0].code, 'not-found');
    });
  });

  describe('bookings.reinstate', () => {
    beforeEach(boot);

    test('puts a cancelled booking back and clears the retained charge', () => {
      const id = run('bookings.create', basic({ date: PAST, attendeeIds: [ids.alice], instruments: [{ id: ids.scope }] })).id;
      run('bookings.cancel', { id }, { confirmed: ['cancel'] });
      const res = run('bookings.reinstate', { id });
      assert.deepEqual([res.ok, res.message], [true, 'Booking reinstated']);
      assert.deepEqual([meeting(id).is_cancelled, meeting(id).billing_retained, meeting(id).cancelled_at], [0, 0, '']);
    });

    test('G6: reinstating a booking that is not cancelled is refused', () => {
      const id = run('bookings.create', basic()).id;
      assert.deepEqual(run('bookings.reinstate', { id }).errors, [{ code: 'not-cancelled', message: '"Session" is not cancelled', field: 'id' }]);
    });

    test('advance notice is not re-checked; every other clash is', () => {
      DB.run('UPDATE instruments SET min_notice_hours=48, min_duration_mins=120 WHERE id=?', [ids.prep]);
      DB.run("INSERT INTO meetings (title, date, start_time, end_time, is_cancelled) VALUES ('Soon', '2026-06-16', '09:00', '11:00', 1)");
      DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id) VALUES (1, ?)', [ids.prep]);
      assert.equal(run('bookings.reinstate', { id: 1 }).ok, true, 'inside the notice window, but notice is skipped');
      DB.run("INSERT INTO meetings (title, date, start_time, end_time, is_cancelled) VALUES ('Short', '2026-06-16', '12:00', '12:30', 1)");
      DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id) VALUES (2, ?)', [ids.prep]);
      assert.deepEqual(run('bookings.reinstate', { id: 2 }).errors, [{ code: 'conflict', message: 'Cannot reinstate — Prep B requires a minimum booking duration of 120 minutes' }]);
      // An instrument overlap, a gap and a maximum length are re-checked as well.
      DB.run('UPDATE instruments SET min_gap_mins=30, max_duration_mins=90 WHERE id=?', [ids.scope]);
      run('bookings.create', basic({ title: 'Holder', date: '2026-07-01', start: '10:00', end: '11:00', instruments: [{ id: ids.scope }] }));
      const cancelled = (start, end) => {
        DB.run("INSERT INTO meetings (title, date, start_time, end_time, is_cancelled) VALUES ('C', '2026-07-01', ?, ?, 1)", [start, end]);
        const mid = DB.row('SELECT last_insert_rowid() AS id').id;
        DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id) VALUES (?, ?)', [mid, ids.scope]);
        return mid;
      };
      assert.match(run('bookings.reinstate', { id: cancelled('10:30', '11:30') }).errors[0].message, /Scope A is already booked 10:00–11:00/);
      assert.match(run('bookings.reinstate', { id: cancelled('11:10', '12:00') }).errors[0].message, /at least 30 minutes between bookings/);
      assert.match(run('bookings.reinstate', { id: cancelled('13:00', '15:00') }).errors[0].message, /maximum booking duration of 90 minutes/);
      assert.equal(run('bookings.reinstate', { id: cancelled('13:00', '14:00') }).ok, true);
    });
  });

  describe('the Bookings command set', () => {
    beforeEach(boot);

    test('there is no bookings.delete: the dialog\'s only delete is the empty-booking branch of cancel', () => {
      const mine = ['bookings.cancel', 'bookings.conflicts', 'bookings.create', 'bookings.price', 'bookings.reinstate', 'bookings.update'];
      assert.deepEqual(Commands.list().filter((c) => mine.includes(c.name)).map((c) => [c.name, c.readOnly, c.destructive]), [
        ['bookings.cancel', false, true], ['bookings.conflicts', true, false], ['bookings.create', false, false],
        ['bookings.price', true, false], ['bookings.reinstate', false, false], ['bookings.update', false, false]
      ]);
      assert.equal(Commands.has('bookings.delete'), false);
    });

    test('every change is logged once, against the booking; a refusal and a lookup are not', () => {
      const made = run('bookings.create', basic({ attendeeIds: [ids.alice] }), { actor: 'ai' });
      run('bookings.create', basic({ title: '' }), { actor: 'ai' });
      run('bookings.price', basic());
      run('bookings.update', { id: made.id, title: 'Renamed' });
      run('bookings.cancel', { id: made.id }, { confirmed: ['cancel'] });
      run('bookings.reinstate', { id: made.id });
      assert.deepEqual(DB.rows('SELECT actor, command, entity, entity_id, summary FROM change_log ORDER BY id'), [
        { actor: 'ai', command: 'bookings.create', entity: 'meetings', entity_id: made.id, summary: 'Booking saved' },
        { actor: 'ui', command: 'bookings.update', entity: 'meetings', entity_id: made.id, summary: 'Booking updated' },
        { actor: 'ui', command: 'bookings.cancel', entity: 'meetings', entity_id: made.id, summary: 'Booking cancelled' },
        { actor: 'ui', command: 'bookings.reinstate', entity: 'meetings', entity_id: made.id, summary: 'Booking reinstated' }
      ]);
    });

    test('a repeat logs once, for the first booking, and returns every id', () => {
      const res = run('bookings.create', basic({ repeatUntil: '2026-07-15' }));
      assert.deepEqual([res.id, res.message, res.data.ids, res.data.dates], [1, '3 bookings created', [1, 2, 3], ['2026-07-01', '2026-07-08', '2026-07-15']]);
      assert.equal(count('change_log'), 1);
    });
  });
  describe('rules pinned one by one (each fixture differs from an accepted one in one thing)', () => {
    beforeEach(boot);

    test('G17: title and action items are single lines — line breaks are removed', () => {
      const id = run('bookings.create', basic({ title: 'Live\nimaging', actions: 'Send\r\ndata' })).id;
      assert.deepEqual([meeting(id).title, meeting(id).actions], ['Liveimaging', 'Senddata']);
      run('bookings.update', { id, title: ' Re\nnamed ' });
      assert.equal(meeting(id).title, 'Renamed');
    });
    test('G17: a tag cannot carry a line break', () => {
      const id = run('bookings.create', basic({ tags: ['con\nfocal', 'live'] }), { admin: true }).id;
      assert.equal(meeting(id).tags, 'confocal, live');
      assert.deepEqual(DB.vocabList('BOOKING_TAG'), ['confocal', 'live']);
    });
    test('the note keeps its line structure (it is rich text, sanitised rather than flattened)', () => {
      assert.equal(meeting(run('bookings.create', basic({ note: 'line one\nline two' })).id).note, 'line one\nline two');
    });

    test('an end time must be a zero-padded HH:MM', () => {
      assert.deepEqual(run('bookings.create', basic({ end: '9:30' })).errors.map((e) => [e.code, e.field]), [['invalid-time', 'end']]);
      assert.equal(run('bookings.create', basic({ start: '09:00', end: '09:30' })).ok, true);
    });
    test('a staff window\'s start and end must each be a zero-padded HH:MM', () => {
      assert.deepEqual(run('bookings.create', basic({ staff: [{ id: ids.sam, start: '9:15', end: '09:45' }] })).errors.map((e) => [e.code, e.field]), [['invalid-time', 'staff[0].start']]);
      assert.deepEqual(run('bookings.create', basic({ staff: [{ id: ids.sam, start: '09:15', end: '9:45' }] })).errors.map((e) => [e.code, e.field]), [['invalid-time', 'staff[0].end']]);
      assert.equal(run('bookings.create', basic({ staff: [{ id: ids.sam, start: '09:15', end: '09:45' }] })).ok, true);
    });
    test('"repeat until" must be a real calendar day written YYYY-MM-DD', () => {
      assert.equal(run('bookings.create', basic({ repeatUntil: '2026-7-15' })).errors[0].code, 'invalid-date');
      assert.equal(run('bookings.create', basic({ repeatUntil: '2026-07-15' })).ok, true);
    });

    test('B4: the lab is trimmed and stored in the list\'s own spelling', () => {
      assert.equal(meeting(run('bookings.create', basic({ groupOrg: '  Chem Lab ' })).id).group_org, 'Chem Lab');
      assert.equal(meeting(run('bookings.create', basic({ groupOrg: 'chem lab', start: '11:00', end: '12:00' })).id).group_org, 'Chem Lab');
    });
    test('B4: "Other" is the Labs list\'s add-a-lab button, never a lab', () => {
      DB.addVocab('ORG', 'Other');
      assert.equal(run('bookings.create', basic({ groupOrg: 'Other' })).errors[0].code, 'invalid-value');
      assert.equal(run('bookings.create', basic({ groupOrg: 'Vocab Lab' })).ok, true);
    });
    test('B4: re-sending the stored lab in another case keeps the stored spelling and re-prices nothing', () => {
      const id = run('bookings.create', basic({ groupOrg: 'Chem Lab' })).id;
      DB.run("UPDATE people SET organization='CHEM LAB' WHERE organization='Chem Lab'");
      const res = run('bookings.update', { id, groupOrg: 'chem lab' });
      assert.deepEqual([res.data.repriced, meeting(id).group_org], [false, 'Chem Lab']);
    });
    test('B4: the lab is a priced input — two labs with the same discount but different tiers re-price, and lab and tier agree afterwards', () => {
      DB.addVocab('ORG', 'Tier Lab');
      DB.setGroupDiscount('Tier Lab', 10); // the same 10% as Bio Lab
      const external = DB.upsertPricingTierByName('External', 40);
      DB.setGroupTier('Tier Lab', external);
      const id = run('bookings.create', basic({ groupOrg: 'Bio Lab', instruments: [{ id: ids.scope }] })).id;
      const res = run('bookings.update', { id, groupOrg: 'Tier Lab' });
      const m = meeting(id);
      assert.equal(res.data.repriced, true);
      assert.deepEqual([m.group_org, m.group_discount_pct, m.tier_id, m.tier_overhead_pct], ['Tier Lab', 10, external, 40]);
      // Scope A at its own 200/h (no External rate), less 10%, plus 40%, plus 8% tax.
      assert.equal(m.total_cost, UI_round2(200 * 0.9 * 1.4 * 1.08));
    });

    test('B5: the Admin Mode gate compares the manual discount exactly as it is stored (12.504 is not 12.5)', () => {
      const id = run('bookings.create', basic({ manualDiscountPct: 12.5 }), { admin: true }).id;
      assert.equal(run('bookings.update', { id, manualDiscountPct: 12.504 }).errors[0].code, 'admin-required');
      assert.equal(meeting(id).discount_pct, 12.5);
      assert.equal(run('bookings.update', { id, manualDiscountPct: 12.5 }).ok, true);
    });

    test('an edit that blanks the date is refused with the dialog\'s "Date is required"', () => {
      const id = run('bookings.create', basic()).id;
      assert.deepEqual(run('bookings.update', { id, date: '' }).errors, [{ code: 'required', message: 'Date is required', field: 'date' }]);
      assert.equal(run('bookings.update', { id, date: '2026-07-02' }).ok, true);
    });
    test('B7: a grant retired since it was put on the booking stays on it; it cannot be newly chosen', () => {
      const id = run('bookings.create', basic({ grantId: ids.grant })).id;
      DB.setRetired('grants', ids.grant, true);
      assert.equal(run('bookings.update', { id, title: 'Kept', grantId: ids.grant }).ok, true);
      assert.equal(meeting(id).grant_id, ids.grant);
      const other = run('bookings.create', basic({ start: '11:00', end: '12:00' })).id;
      assert.equal(run('bookings.update', { id: other, grantId: ids.grant }).errors[0].code, 'retired');
    });
    test('B6: a category since removed from the list stays on its booking; it cannot be newly chosen', () => {
      const id = run('bookings.create', basic()).id;
      DB.run("UPDATE meetings SET category='old category' WHERE id=?", [id]);
      assert.equal(run('bookings.update', { id, title: 'Kept', category: 'old category' }).ok, true);
      assert.equal(meeting(id).category, 'old category');
      assert.equal(run('bookings.create', basic({ category: 'old category', start: '11:00', end: '12:00' })).errors[0].code, 'invalid-value');
    });

    test('B2: a zero-length staff window is refused', () => {
      assert.equal(run('bookings.create', basic({ staff: [{ id: ids.sam, start: '09:30', end: '09:30' }] })).errors[0].code, 'invalid-window');
      assert.equal(run('bookings.create', basic({ staff: [{ id: ids.sam, start: '09:30', end: '09:31' }] })).ok, true);
    });
    test('B2: a staff window that starts before the booking is refused (and one that ends after it)', () => {
      assert.equal(run('bookings.create', basic({ staff: [{ id: ids.sam, start: '08:59', end: '09:30' }] })).errors[0].code, 'window-outside-booking');
      assert.equal(run('bookings.create', basic({ staff: [{ id: ids.sam, start: '09:30', end: '10:01' }] })).errors[0].code, 'window-outside-booking');
      assert.equal(run('bookings.create', basic({ staff: [{ id: ids.sam, start: '09:00', end: '09:30' }] })).ok, true);
    });

    test('a re-price stores the category staff percent in force now', () => {
      const id = run('bookings.create', basic({ category: 'consult', staff: [{ id: ids.sam }] })).id;
      assert.equal(meeting(id).category_staff_pct, 50);
      DB.setCategoryPolicy('consult', { staff_pct: 80, requires_staff: false, follow_assisted: false });
      run('bookings.update', { id, end: '11:00' });
      assert.deepEqual([meeting(id).category_staff_pct, lines(id).staff[0].line_cost], [80, 90 * 2 * 0.8]);
    });

    test('minimum gap: a neighbour starting too soon AFTER the booking clashes; a cancelled one or the booking itself does not', () => {
      DB.run('UPDATE instruments SET min_gap_mins=30 WHERE id=?', [ids.scope]);
      const neighbour = run('bookings.create', basic({ title: 'Later', start: '11:00', end: '12:00', instruments: [{ id: ids.scope }] })).id;
      const probe = (start, end, extra) => run('bookings.conflicts', Object.assign({ date: FUTURE, start, end, instrumentIds: [ids.scope] }, extra || {})).data.conflicts;
      assert.deepEqual(probe('10:00', '10:45'), ['Scope A requires at least 30 minutes between bookings']);
      assert.deepEqual(probe('10:00', '10:30'), [], 'exactly the gap is fine');
      assert.deepEqual(probe('10:00', '10:45', { excludeId: neighbour }), [], 'a booking is not its own neighbour');
      DB.setBookingCancelled(neighbour, true, false);
      assert.deepEqual(probe('10:00', '10:45'), [], 'a cancelled neighbour holds no slot');
    });

    test('B10: an instrument in Maintenance asks too; one In-use does not', () => {
      DB.run("UPDATE instruments SET status='Maintenance' WHERE id=?", [ids.scope]);
      DB.run("UPDATE instruments SET status='In-use' WHERE id=?", [ids.prep]);
      assert.equal(run('bookings.create', basic({ instruments: [{ id: ids.scope }] })).confirm.message, 'Scope A is currently marked "Maintenance". Book it anyway?');
      assert.equal(run('bookings.create', basic({ instruments: [{ id: ids.prep, amount: 1 }] })).ok, true);
    });

    test('a time-less booking counts as started from local 00:00 of its date', () => {
      const id = run('bookings.create', { title: 'All day', date: '2026-06-15', attendeeIds: [ids.alice] }).id;
      assert.match(run('bookings.cancel', { id }, { now: new Date(2026, 5, 14, 23, 59) }).confirm.message, /hasn't started yet/);
      assert.match(run('bookings.cancel', { id }, { now: new Date(2026, 5, 15, 0, 0) }).confirm.message, /start time has passed/);
    });

    test('B13: the keep-or-waive choice is offered only when there is a charge', () => {
      const free = run('bookings.create', { title: 'Free', date: PAST, start: '09:00', end: '10:00', attendeeIds: [ids.alice] }).id;
      const charged = run('bookings.create', basic({ title: 'Charged', date: PAST, instruments: [{ id: ids.scope }] })).id;
      const a = run('bookings.cancel', { id: free }, { admin: true });
      assert.deepEqual([a.confirm && a.confirm.code, a.choice], ['cancel', undefined]);
      assert.equal(run('bookings.cancel', { id: charged }, { admin: true }).choice.field, 'billing');
    });

    test('reinstate refuses a facility staff clash', () => {
      const id = run('bookings.create', basic({ title: 'Mine', staff: [{ id: ids.sam }] })).id;
      run('bookings.cancel', { id }, { confirmed: ['cancel'] });
      run('bookings.create', basic({ title: 'Theirs', start: '09:30', end: '10:30', staff: [{ id: ids.sam }] }));
      assert.deepEqual(run('bookings.reinstate', { id }).errors, [{ code: 'conflict', message: 'Cannot reinstate — Sam is already booked 09:30–10:30 on "Theirs"' }]);
    });

    test('deleting an empty booking leaves no orphan rows even with the database\'s own cascade turned off', () => {
      const id = run('bookings.create', { title: 'Empty', date: FUTURE }).id;
      DB.run('PRAGMA foreign_keys = OFF');
      try {
        assert.equal(run('bookings.cancel', { id }, { confirmed: ['delete'] }).data.outcome, 'deleted');
        assert.deepEqual([count('meetings WHERE id=?', [id]), count('meeting_people WHERE meeting_id=?', [id]), count('meeting_instruments WHERE meeting_id=?', [id]), count('meeting_staff WHERE meeting_id=?', [id])], [0, 0, 0, 0]);
      } finally {
        DB.run('PRAGMA foreign_keys = ON');
      }
    });

    test('bookings.conflicts refuses an unknown staff id', () => {
      assert.deepEqual(run('bookings.conflicts', { date: FUTURE, start: '09:00', end: '10:00', staffIds: [999] }).errors,
        [{ code: 'not-found', message: 'Person 999 was not found', field: 'staffIds[0]' }]);
      assert.equal(run('bookings.conflicts', { date: FUTURE, start: '09:00', end: '10:00', staffIds: [ids.sam] }).ok, true);
    });
    test('bookings.price refuses an unknown project', () => {
      assert.equal(run('bookings.price', { projectId: 999 }).errors[0].code, 'not-found');
      assert.equal(run('bookings.price', { projectId: ids.live }).ok, true);
    });

    test('B11: bookings.price for a cancelled booking returns its locked, saved snapshot — not a re-price update would refuse', () => {
      const id = run('bookings.create', basic({ date: PAST, attendeeIds: [ids.alice], instruments: [{ id: ids.scope }] })).id;
      run('bookings.cancel', { id }, { confirmed: ['cancel'] });
      DB.run('UPDATE instruments SET cost=999 WHERE id=?', [ids.scope]);
      const same = run('bookings.price', { id });
      assert.deepEqual([same.data.locked, same.data.frozen, same.data.wouldBeRefused, same.data.total, same.data.saved.total], [true, true, false, 226.8, 226.8]);
      assert.deepEqual(same.data.instrumentLines, [{ id: ids.scope, name: 'Scope A', amount: 0, line: 200 }]);
      assert.equal(same.message, 'This booking is cancelled: its saved total $226.80 is locked');
      const moved = run('bookings.price', { id, end: '11:00' });
      assert.deepEqual([moved.data.locked, moved.data.wouldBeRefused, moved.data.total], [true, true, 226.8]);
      assert.equal(run('bookings.update', { id, end: '11:00' }).errors[0].code, 'cancelled-locked', 'and update does refuse it');
    });

    test('G19: no description tells a caller it can pass Admin Mode, the time, who it is, or confirmations', () => {
      Commands.list().filter((c) => c.name.startsWith('bookings.')).forEach((c) => {
        const text = c.description + JSON.stringify(c.inputSchema);
        assert.doesNotMatch(text, /\bctx\b|confirmed|\bactor\b|\bpass (admin|now)\b/i, c.name);
      });
    });
  });
});
