/* commands-bookings.test.js — the Bookings commands (js/commands-bookings.js).
 *
 * Three kinds of test live here:
 *   1. RULES: each command's refusals, confirmations and choices, with their exact code and
 *      message, run against a fresh in-memory database booted through helpers/commands.js.
 *   2. RULINGS: one named test per ruling that deliberately changes today's behaviour (B1–B5,
 *      B11, and the others in rulings.md §2), asserting the NEW behaviour.
 *   3. PARITY: the old save functions in js/app.js (bookingSave, bookingEditSave, cancelBooking,
 *      reinstateBooking, findBookingConflicts, computeRecurringDates — reached through
 *      helpers/app-harness.js) and the commands are driven over the same fixtures, and the rows
 *      they leave in meetings, meeting_people, meeting_instruments and meeting_staff must match
 *      column for column (created_at/updated_at ignored, cancelled_at compared as set/unset).
 *      helpers/app-harness.js's fakeBookingModal only models a booking with no instruments or
 *      staff, so this file builds its own richer stand-in (richModal) carrying instruments with
 *      amounts, staff with windows and the dialog's m._bom state.
 *
 * "Now" is fixed: commands get ctx.now, and the old functions (which read Date.now()) run with
 * Date.now stubbed to the same instant. Notes are tag-free text only: under Node the note
 * sanitiser is the harness's stand-in (installNoteSanitizerStubs), which understands nothing else.
 */
'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { freshCommands } = require('./helpers/commands');
const { freshApp, installNoteSanitizerStubs } = require('./helpers/app-harness');

/* sql.js (libs/sql-asm.js) keeps ONE module instance per process — its init function caches its
   promise — so every database a test boots shares one fixed-size heap and is never freed. This file
   boots two databases per parity test, which exhausts that heap ("Aborted(OOM)"). Dropping the
   module from require's cache before each boot gives each database its own instance, which is
   garbage-collected with it. */
const SQL_ASM = require.resolve('../../libs/sql-asm.js');
async function freshAppIsolated() { delete require.cache[SQL_ASM]; return freshApp(); }
async function freshCommandsIsolated() { delete require.cache[SQL_ASM]; return freshCommands(); }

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
function tables(DB) {
  return {
    meetings: DB.rows('SELECT * FROM meetings ORDER BY id').map(strip),
    meeting_people: DB.rows('SELECT * FROM meeting_people ORDER BY meeting_id, person_id'),
    meeting_instruments: DB.rows('SELECT * FROM meeting_instruments ORDER BY meeting_id, instrument_id'),
    meeting_staff: DB.rows('SELECT * FROM meeting_staff ORDER BY meeting_id, person_id'),
    tag_list: DB.rows("SELECT value FROM vocab WHERE category='BOOKING_TAG' ORDER BY value")
  };
}

/* ---------------- The old dialog, faked ----------------
   A stand-in for an open New/Edit Booking dialog that answers exactly the lookups bookingSave,
   bookingEditSave and recomputeBomTotals make: '#<id>' fields, the three token pickers, and the
   m._bom state the dialog keeps (instrument amounts, staff windows, both discount percents and
   the lab). Every other lookup (the cost-breakdown cells) answers null, as a real querySelector
   does for an element that is not there — every call site guards for that. */
function richModal(s) {
  const p = s.prefix;
  const f = {};
  const field = (id, value) => { f[id] = { value, classList: { add() {} } }; };
  field(`${p}-title`, s.title || '');
  field(`${p}-date`, s.date || '');
  field(`${p}-start`, s.start || '');
  field(`${p}-end`, s.end || '');
  field(`${p}-project`, s.projectId != null ? String(s.projectId) : '');
  field(`${p}-grant`, s.grantId != null ? String(s.grantId) : '');
  field(`${p}-group`, s.groupOrg || '');
  field(`${p}-category`, s.category || '');
  field(`${p}-act`, s.actions || '');
  field(`${p}-tags`, s.tags || '');
  f[`${p}-note`] = { innerHTML: s.note || '' };
  if (p === 'bk') {
    field('bk-repeat-weeks', s.repeatWeeks != null ? String(s.repeatWeeks) : '1');
    field('bk-repeat-until', s.repeatUntil || '');
  }
  const tokens = {
    owner: (s.ownerIds || []).map((id) => ({ dataset: { id: String(id) } })),
    inst: (s.instIds || []).map((id) => ({ dataset: { id: String(id) } })),
    staff: (s.staffIds || []).map((id) => ({ dataset: { id: String(id) } }))
  };
  return {
    _bom: Object.assign({ instrAmounts: {}, staffWindows: {}, manualPct: 0, groupPct: 0, groupOrg: s.groupOrg || '' }, s.bom || {}),
    querySelector(sel) {
      const m = sel.match(/^#([a-zA-Z0-9_-]+)$/);
      return m ? (f[m[1]] || null) : null;
    },
    querySelectorAll(sel) {
      const m = sel.match(/^\.token-picker\[data-kind="([a-z]+)"\] \.token-list \.token$/);
      return m ? (tokens[m[1]] || []) : [];
    },
    closest() { return null; }
  };
}
// The savers read their form off UI.topModal(); present the fake through exactly that lookup.
function mountModal(app, modal) {
  const dim = { querySelector: (sel) => (sel === '.modal' ? modal : null) };
  app.document.querySelectorAll = (sel) => (sel === '.modal-dim' ? [dim] : []);
  app.document.querySelector = (sel) => (sel === '.modal' ? modal : null);
}
// The old functions read the wall clock through Date.now(); pin it to NOW for their duration.
async function atNow(fn) {
  const real = Date.now;
  Date.now = () => NOW.getTime();
  try { return await fn(); } finally { Date.now = real; }
}

/* What the New Booking dialog holds after a person has filled it, in the dialog's own terms
   (the shape the rewire will read). `dialogState` → (a) the fake dialog for the old save and
   (b) the command input the rewire should send — the mapping the report's table states. */
function newDialog(DB, st) {
  const groupOrg = st.groupOrg || '';
  const bom = {
    groupOrg,
    // applyProjectDrivenGroup / offerGroupDiscount: the lab's standing discount, unless an admin
    // pressed Revoke (0) — Apply puts the standing one back.
    groupPct: st.revoked ? 0 : DB.getGroupDiscount(groupOrg),
    manualPct: st.manualPct || 0,
    instrAmounts: Object.assign({}, st.amounts || {}),
    staffWindows: Object.assign({}, st.windows || {})
  };
  return richModal(Object.assign({ prefix: 'bk' }, st, { bom, tags: (st.tags || []).join(', ') }));
}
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
// The Edit Booking dialog as editBooking mounts it from the stored row, then the person's changes.
function editDialog(DB, id, changes) {
  const mt = DB.row('SELECT * FROM meetings WHERE id=?', [id]);
  const insts = DB.rows('SELECT instrument_id, amount FROM meeting_instruments WHERE meeting_id=? ORDER BY instrument_id', [id]);
  const staff = DB.rows('SELECT person_id, start_time, end_time FROM meeting_staff WHERE meeting_id=? ORDER BY person_id', [id]);
  const st = {
    title: mt.title, date: mt.date, start: mt.start_time, end: mt.end_time, projectId: mt.project_id, grantId: mt.grant_id,
    groupOrg: mt.group_org || '', category: mt.category || '', note: mt.note || '', actions: mt.actions || '',
    tags: mt.tags ? mt.tags.split(', ') : [],
    ownerIds: DB.rows('SELECT person_id FROM meeting_people WHERE meeting_id=? ORDER BY person_id', [id]).map((r) => r.person_id),
    instIds: insts.map((r) => r.instrument_id), staffIds: staff.map((r) => r.person_id),
    amounts: Object.fromEntries(insts.map((r) => [r.instrument_id, r.amount || 0])),
    windows: Object.fromEntries(staff.map((r) => [r.person_id, { start: r.start_time || '', end: r.end_time || '' }])),
    storedManualPct: mt.discount_pct || 0, groupPct: mt.group_discount_pct || 0
  };
  const after = Object.assign({}, st, changes);
  // Changing the Group select (or the Project) re-offers the new lab's CURRENT standing discount.
  let groupPct = after.groupOrg !== st.groupOrg ? DB.getGroupDiscount(after.groupOrg) : st.groupPct;
  if (changes.revoked) groupPct = 0;
  if (changes.reapplied) groupPct = DB.getGroupDiscount(after.groupOrg);
  const bom = {
    groupOrg: after.groupOrg, groupPct,
    manualPct: changes.manualPct != null ? changes.manualPct : st.storedManualPct,
    instrAmounts: Object.assign({}, after.amounts), staffWindows: Object.assign({}, after.windows)
  };
  const modal = richModal(Object.assign({ prefix: 'bke' }, after, { bom, tags: (after.tags || []).join(', ') }));
  // The rewire sends the dialog's whole state; the two discount controls only when touched.
  const input = Object.assign({ id }, createInputFor(Object.assign({}, after, { manualPct: 0, revoked: false, repeatUntil: '' })));
  if (changes.manualPct != null) input.manualDiscountPct = changes.manualPct;
  if (changes.revoked) input.groupDiscount = 'revoke';
  if (changes.reapplied) input.groupDiscount = 'apply';
  return { modal, input };
}

/* Run `scenario` twice, on two identically seeded databases: once through the old app.js
   function (`old(app, ids)`), once through the command (`neu(Commands, ids)`). Both return
   nothing; the rows they leave must match. `setup(app, ids)` runs on both before either path. */
async function parity({ setup, old, neu, storage = {} }) {
  const a = await freshAppIsolated();
  const aIds = seed(a.DB);
  Object.assign(a.store, storage);
  if (setup) await setup(a, aIds, globalThis.Commands);
  await atNow(() => old(a, aIds));
  const before = tables(a.DB);

  const b = await freshAppIsolated();
  const bIds = seed(b.DB);
  if (setup) await setup(b, bIds, globalThis.Commands);
  const res = await neu(globalThis.Commands, bIds, b);
  const after = tables(b.DB);
  return { oldRows: before, newRows: after, res, a, b };
}
const ctxNow = (extra) => Object.assign({ now: NOW }, extra || {});

/* ---------------- Command-only tests: a fresh database per test ---------------- */
let Commands; let DB; let ids;
const run = (name, input, ctx) => Commands.run(name, input, ctxNow(ctx));
const meeting = (id) => DB.row('SELECT * FROM meetings WHERE id=?', [id]);
const count = (sql, params) => DB.row(`SELECT COUNT(*) AS c FROM ${sql}`, params || []).c;
const lines = (id) => ({
  inst: DB.rows('SELECT instrument_id, amount, line_cost FROM meeting_instruments WHERE meeting_id=? ORDER BY instrument_id', [id]),
  staff: DB.rows('SELECT person_id, start_time, end_time, line_cost FROM meeting_staff WHERE meeting_id=? ORDER BY person_id', [id])
});

async function boot() {
  const app = await freshCommandsIsolated();
  installNoteSanitizerStubs();
  Commands = app.Commands;
  DB = app.DB;
  ids = seed(DB);
}

// A plain valid booking to build variations on.
const basic = (extra) => Object.assign({ title: 'Session', date: FUTURE, start: '09:00', end: '10:00' }, extra || {});

/* =====================================================================================
   PART 1 — PARITY with the old dialog code
   ===================================================================================== */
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

describe('parity: bookings.create leaves the same rows as the New Booking dialog', () => {
  const createParity = async (state, ctx, opts) => {
    const out = await parity(Object.assign({
      old: async (app, ids) => { mountModal(app, newDialog(app.DB, state(ids))); await app.internals.bookingSave(); },
      neu: (C, ids) => C.run('bookings.create', createInputFor(state(ids)), ctxNow(ctx))
    }, opts || {}));
    assert.equal(out.res.ok, true, JSON.stringify(out.res));
    assert.ok(out.oldRows.meetings.length > 0, 'the old dialog must have saved something, or the comparison is empty');
    assert.deepEqual(out.newRows, out.oldRows);
    return out;
  };

  test('instruments with amounts, staff with a window, a lab discount, a pricing tier and a category policy', async () => {
    const { newRows } = await createParity(RICH);
    // And the money is what it should be, not merely the same in both.
    const m = newRows.meetings[0];
    assert.deepEqual([m.subtotal, m.group_discount_pct, m.tier_overhead_pct, m.category_staff_pct], [675, 10, 15, 50]);
    // Scope A at the tier's 180/h × 2.5h = 450; Prep B 15 × 4 = 60; Sam 90 × 3h × 50% = 135, Dana 60 × 1h × 50% = 30.
    assert.deepEqual(newRows.meeting_instruments.map((r) => r.line_cost), [450, 60]);
    assert.deepEqual(newRows.meeting_staff.map((r) => [r.start_time, r.end_time, r.line_cost]), [['', '', 45 * 3], ['09:30', '10:30', 30]]);
  });

  test('a repeating booking: every occurrence, with the same price', async () => {
    const { newRows, res } = await createParity((ids) => Object.assign(RICH(ids), { repeatWeeks: 2, repeatUntil: '2026-08-12' }));
    assert.deepEqual(newRows.meetings.map((m) => m.date), ['2026-07-01', '2026-07-15', '2026-07-29', '2026-08-12']);
    assert.equal(res.message, '4 bookings created');
    assert.deepEqual(res.data.ids, [1, 2, 3, 4]);
  });

  test('a repeat across the end of daylight saving time lands on the same local days', async () => {
    const { newRows } = await createParity((ids) => ({ title: 'Weekly', date: '2026-10-14', start: '09:00', end: '10:00', instIds: [ids.scope], repeatUntil: '2026-11-11' }));
    assert.deepEqual(newRows.meetings.map((m) => m.date), ['2026-10-14', '2026-10-21', '2026-10-28', '2026-11-04', '2026-11-11']);
  });

  test('an admin revoking the lab discount and typing a manual discount', async () => {
    const { newRows } = await createParity((ids) => Object.assign(RICH(ids), { revoked: true, manualPct: 25 }), { admin: true });
    assert.deepEqual([newRows.meetings[0].group_discount_pct, newRows.meetings[0].discount_pct], [0, 25]);
  });

  test('a booking on an instrument marked Down, confirmed', async () => {
    await createParity((ids) => ({ title: 'Repair test', date: FUTURE, start: '13:00', end: '14:00', instIds: [ids.down] }), { confirmed: ['instrument-unavailable'] });
  });

  test('a time-less, facility-wide note with attendees only', async () => {
    await createParity((ids) => ({ title: 'Planning chat', date: PAST, ownerIds: [ids.alice] }));
  });

  test('a lab with no tier prices with the legacy overhead and stores no tier', async () => {
    const { newRows } = await createParity((ids) => ({ title: 'Chem', date: FUTURE, start: '09:00', end: '10:00', groupOrg: 'Chem Lab', instIds: [ids.scope] }));
    assert.deepEqual([newRows.meetings[0].tier_id, newRows.meetings[0].tier_overhead_pct, newRows.meetings[0].group_discount_pct], [null, null, 5]);
  });
});

describe('parity: the repeat dates are computeRecurringDates\' dates', () => {
  const cases = [
    ['2026-01-05', 1, '2026-01-26'],
    ['2026-01-05', 2, '2026-02-02'],
    ['2026-03-20', 1, '2026-04-17'],   // across the start of daylight saving time (27 March)
    ['2026-10-20', 1, '2026-11-10'],   // across its end (25 October)
    ['2026-01-31', 1, '2026-03-07'],   // month ends
    ['2026-02-28', 3, '2027-02-27'],
    ['2026-01-01', 1, '2026-12-24'],   // exactly 52
    ['2026-05-05', 4, '2026-05-05']    // until = date
  ];
  test('for weekly, every-N-weeks, month ends, both DST changes, and exactly 52', async () => {
    const app = await freshAppIsolated();
    seed(app.DB);
    for (const [date, weeks, until] of cases) {
      const expected = app.internals.computeRecurringDates(date, weeks, until);
      const res = globalThis.Commands.run('bookings.create', { title: 'R', date, repeatWeeks: weeks, repeatUntil: until }, { now: NOW, dryRun: true });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.deepEqual(res.data.dates, expected, `${date} every ${weeks} until ${until}`);
    }
  });
});

describe('parity: bookings.update leaves the same rows as the Edit Booking dialog', () => {
  // Both databases start with the same rich booking (made by the command, identically in both);
  // then rates move, so a re-price is visible as a different number.
  const setupRich = (ctx) => (app, ids, C) => {
    const r = C.run('bookings.create', createInputFor(RICH(ids)), ctxNow(ctx));
    assert.equal(r.ok, true, JSON.stringify(r));
    app.DB.run('UPDATE instruments SET cost=300 WHERE id=?', [ids.prep]);
    app.DB.run('UPDATE people SET rate=200 WHERE id=?', [ids.sam]);
    app.DB.setConfig('tax_pct', 0);
  };
  const editParity = async (changes, ctx, opts) => {
    const o = Object.assign({ setup: setupRich(ctx) }, opts || {});
    let input;
    const out = await parity({
      setup: o.setup,
      storage: o.storage,
      old: async (app) => { const d = editDialog(app.DB, 1, changes); mountModal(app, d.modal); await app.internals.bookingEditSave(1); },
      neu: (C, ids, app) => { input = editDialog(app.DB, 1, changes).input; return C.run('bookings.update', input, ctxNow(ctx)); }
    });
    assert.equal(out.res.ok, true, JSON.stringify(out.res));
    assert.deepEqual(out.newRows, out.oldRows);
    return Object.assign(out, { input });
  };

  test('title, date, attendees, tags and note only: the saved money and lines are frozen', async () => {
    const { newRows, res } = await editParity({ title: 'Renamed', date: '2026-07-02', ownerIds: [1], tags: ['moved'], note: 'Rescheduled' });
    assert.equal(res.data.repriced, false);
    assert.equal(newRows.meetings[0].subtotal, 675, 'rates moved, but nothing priced on this booking did');
    assert.deepEqual(newRows.meeting_instruments.map((r) => r.line_cost), [450, 60]);
  });

  test('a longer session re-prices the whole booking at today\'s rates', async () => {
    const { newRows, res } = await editParity({ end: '12:00' });
    assert.equal(res.data.repriced, true);
    assert.notEqual(newRows.meetings[0].subtotal, 675);
  });

  test('a staff member\'s window changes', async () => {
    await editParity({ windows: { 3: { start: '10:00', end: '11:00' } } });
  });

  test('an instrument amount changes', async () => {
    await editParity({ amounts: { 2: 7 } });
  });

  test('an instrument and a staff member are removed', async () => {
    await editParity({ instIds: [1], staffIds: [2], amounts: {}, windows: {} });
  });

  test('a different lab brings its own standing discount and its own (absent) tier', async () => {
    const { newRows } = await editParity({ groupOrg: 'Chem Lab' });
    assert.deepEqual([newRows.meetings[0].group_org, newRows.meetings[0].group_discount_pct, newRows.meetings[0].tier_id], ['Chem Lab', 5, null]);
  });

  test('an admin revokes the lab discount on an edit', async () => {
    const { newRows } = await editParity({ revoked: true }, { admin: true }, { storage: { 'admin-mode': '1' } });
    assert.equal(newRows.meetings[0].group_discount_pct, 0);
  });

  test('an admin re-applies a discount whose standing rate has changed', async () => {
    const setup = (app, ids, C) => {
      const r = C.run('bookings.create', Object.assign(createInputFor(RICH(ids)), { groupDiscount: 'revoke' }), ctxNow({ admin: true }));
      assert.equal(r.ok, true, JSON.stringify(r));
      app.DB.setGroupDiscount('Bio Lab', 20);
    };
    const { newRows } = await editParity({ reapplied: true }, { admin: true }, { setup });
    assert.equal(newRows.meetings[0].group_discount_pct, 20);
  });

  test('an admin changes the manual discount', async () => {
    await editParity({ manualPct: 30 }, { admin: true });
  });

  test('a retired attendee already on the booking stays on it', async () => {
    const setup = (app, ids, C) => {
      const r = C.run('bookings.create', Object.assign(createInputFor(RICH(ids)), { attendeeIds: [ids.alice] }), ctxNow());
      assert.equal(r.ok, true, JSON.stringify(r));
      app.DB.setRetired('people', ids.alice, true);
    };
    const { newRows } = await editParity({ title: 'Kept' }, undefined, { setup });
    assert.deepEqual(newRows.meeting_people.map((r) => r.person_id), [1]);
  });

  test('a cancelled booking: notes, title and date still save, and the money stays put', async () => {
    const setup = (app, ids, C) => {
      setupRich()(app, ids, C);
      app.DB.setBookingCancelled(1, true, true);
    };
    await editParity({ title: 'Cancelled but annotated', date: '2026-07-03', note: 'Client ill' }, undefined, { setup });
  });
});

describe('parity: bookings.cancel and bookings.reinstate do what the dialog does', () => {
  // A booking with an attendee and a cost, on `date`.
  const booked = (date) => (app, ids, C) => {
    const r = C.run('bookings.create', { title: 'Session', date, start: '09:00', end: '10:00', attendeeIds: [ids.alice], instruments: [{ id: ids.scope }] }, ctxNow());
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const cancelParity = async ({ date, storage, setup, ctx, billing, click }) => {
    const out = await parity({
      setup: setup || booked(date),
      storage,
      old: async (app) => {
        if (click) {
          // chooseCancelBilling wires its three buttons by hand; answer it like a person would.
          const buttons = {};
          app.UI.openModal = () => ({ closest: () => null, querySelector: (sel) => { const k = sel.match(/data-act="(\w+)"/)[1]; return (buttons[k] = buttons[k] || {}); } });
          const p = app.internals.cancelBooking(1);
          buttons[click].onclick();
          await p;
        } else {
          await app.internals.cancelBooking(1);
        }
      },
      neu: (C) => {
        let res = C.run('bookings.cancel', billing ? { id: 1, billing } : { id: 1 }, ctxNow(ctx));
        if (res.confirm) res = C.run('bookings.cancel', billing ? { id: 1, billing } : { id: 1 }, ctxNow(Object.assign({}, ctx, { confirmed: [res.confirm.code] })));
        return res;
      }
    });
    assert.equal(out.res.ok, true, JSON.stringify(out.res));
    assert.deepEqual(out.newRows, out.oldRows);
    return out;
  };

  test('before the start time the charge is dropped', async () => {
    const { newRows, res } = await cancelParity({ date: FUTURE });
    assert.deepEqual([newRows.meetings[0].is_cancelled, newRows.meetings[0].billing_retained], [1, 0]);
    assert.deepEqual(res.data, { outcome: 'cancelled', billingRetained: false });
  });

  test('after the start time, without Admin Mode, the charge is kept', async () => {
    const { newRows, res } = await cancelParity({ date: PAST });
    assert.equal(newRows.meetings[0].billing_retained, 1);
    assert.equal(res.message, 'Booking cancelled — charge kept');
  });

  test('after the start time, with the facility\'s after-start rule set to drop it, the charge is dropped', async () => {
    const setup = (app, ids, C) => { booked(PAST)(app, ids, C); app.DB.setConfig('cancel_after_start_charge', 0); };
    const { newRows } = await cancelParity({ setup });
    assert.equal(newRows.meetings[0].billing_retained, 0);
  });

  test('before the start time, with the before-start rule set to keep it, the charge is kept', async () => {
    const setup = (app, ids, C) => { booked(FUTURE)(app, ids, C); app.DB.setConfig('cancel_before_start_charge', 1); };
    const { newRows } = await cancelParity({ setup });
    assert.equal(newRows.meetings[0].billing_retained, 1);
  });

  test('after the start time, an admin keeps the charge', async () => {
    const { newRows } = await cancelParity({ date: PAST, storage: { 'admin-mode': '1' }, ctx: { admin: true }, billing: 'keep', click: 'keep' });
    assert.equal(newRows.meetings[0].billing_retained, 1);
  });

  test('after the start time, an admin waives the charge', async () => {
    const { newRows } = await cancelParity({ date: PAST, storage: { 'admin-mode': '1' }, ctx: { admin: true }, billing: 'waive', click: 'waive' });
    assert.equal(newRows.meetings[0].billing_retained, 0);
  });

  test('an empty booking is deleted, with its child rows', async () => {
    const setup = (app, ids, C) => { assert.equal(C.run('bookings.create', { title: 'Empty', date: FUTURE }, ctxNow()).ok, true); };
    const { newRows, res } = await cancelParity({ setup });
    assert.deepEqual(newRows.meetings, []);
    assert.deepEqual(res.data, { outcome: 'deleted', billingRetained: false });
  });

  test('reinstating clears the flag and the retained charge', async () => {
    const setup = (app, ids, C) => { booked(PAST)(app, ids, C); app.DB.setBookingCancelled(1, true, true); };
    const out = await parity({
      setup,
      old: (app) => app.internals.reinstateBooking(1),
      neu: (C) => C.run('bookings.reinstate', { id: 1 }, ctxNow())
    });
    assert.equal(out.res.ok, true);
    assert.deepEqual(out.newRows, out.oldRows);
    assert.deepEqual([out.newRows.meetings[0].is_cancelled, out.newRows.meetings[0].billing_retained, out.newRows.meetings[0].cancelled_at], [0, 0, '']);
  });

  test('reinstating into a slot someone else has since taken is refused with the dialog\'s words', async () => {
    const setup = (app, ids, C) => {
      booked(FUTURE)(app, ids, C);
      app.DB.setBookingCancelled(1, true, false);
      assert.equal(C.run('bookings.create', { title: 'Taker', date: FUTURE, start: '09:30', end: '10:30', instruments: [{ id: ids.scope }] }, ctxNow()).ok, true);
    };
    let toast = '';
    const out = await parity({
      setup,
      old: (app) => { app.UI.toast = (msg) => { toast = msg; }; return app.internals.reinstateBooking(1); },
      neu: (C) => C.run('bookings.reinstate', { id: 1 }, ctxNow())
    });
    assert.deepEqual(out.newRows, out.oldRows, 'neither path wrote anything');
    assert.equal(out.newRows.meetings[0].is_cancelled, 1);
    assert.deepEqual(out.res.errors, [{ code: 'conflict', message: toast }]);
    assert.equal(toast, 'Cannot reinstate — Scope A is already booked 09:30–10:30 on "Taker"');
  });
});

describe('parity: bookings.conflicts returns findBookingConflicts\' list, item for item', () => {
  test('over every constraint findBookingConflicts applies', async () => {
    const app = await freshAppIsolated();
    const i = seed(app.DB);
    const C = globalThis.Commands;
    const add = (title, date, start, end, inst, staff, cancelled) => {
      app.DB.run('INSERT INTO meetings (title, date, start_time, end_time) VALUES (?,?,?,?)', [title, date, start, end]);
      const id = app.DB.row('SELECT last_insert_rowid() AS id').id;
      (inst || []).forEach((x) => app.DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id) VALUES (?,?)', [id, x]));
      (staff || []).forEach((x) => app.DB.run('INSERT INTO meeting_staff (meeting_id, person_id) VALUES (?,?)', [id, x]));
      if (cancelled) app.DB.setBookingCancelled(id, true, false);
      return id;
    };
    const existing = add('Existing', '2026-03-10', '09:00', '10:00', [i.scope], [i.sam]);
    add('Gone', '2026-03-10', '12:00', '13:00', [i.scope], [i.sam], true);
    add('Prep run', '2026-03-10', '14:00', '15:00', [i.prep], []);
    add('Untimed', '2026-03-10', '', '', [i.scope], [i.sam]);
    app.DB.run('UPDATE instruments SET min_duration_mins=30, max_duration_mins=180, min_gap_mins=30 WHERE id=?', [i.scope]);
    app.DB.run('UPDATE instruments SET min_notice_hours=48 WHERE id=?', [i.prep]);
    const cases = [
      { date: '2026-03-10', start: '10:00', end: '11:00', instrumentIds: [i.scope], staffIds: [] },          // adjacent, inside the gap
      { date: '2026-03-10', start: '10:30', end: '11:00', instrumentIds: [i.scope], staffIds: [] },          // exactly the gap
      { date: '2026-03-10', start: '09:30', end: '10:30', instrumentIds: [i.scope], staffIds: [i.sam] },     // overlap, both
      { date: '2026-03-10', start: '09:30', end: '10:30', instrumentIds: [], staffIds: [i.sam, i.dana] },     // staff only
      { date: '2026-03-10', start: '12:00', end: '13:00', instrumentIds: [i.scope], staffIds: [i.sam] },     // the cancelled one
      { date: '2026-03-10', start: '09:00', end: '10:00', instrumentIds: [i.scope], staffIds: [i.sam], excludeId: existing },
      { date: '2026-03-10', start: '16:00', end: '16:10', instrumentIds: [i.scope], staffIds: [] },          // too short
      { date: '2026-03-10', start: '16:00', end: '20:00', instrumentIds: [i.scope], staffIds: [] },          // too long
      { date: '2026-03-10', start: '11:00', end: '10:00', instrumentIds: [i.scope], staffIds: [] },          // inverted
      { date: '2026-03-10', start: '10:00', end: '10:00', instrumentIds: [], staffIds: [] },                 // zero length
      { date: '2026-03-10', start: '09:00', end: '', instrumentIds: [i.scope], staffIds: [] },               // no end
      { date: '', start: '09:30', end: '10:30', instrumentIds: [i.scope], staffIds: [] },                    // no date
      { date: '2026-06-16', start: '09:00', end: '10:00', instrumentIds: [i.prep], staffIds: [] },           // inside 48h notice
      { date: '2026-06-16', start: '09:00', end: '10:00', instrumentIds: [i.prep], staffIds: [], skipNotice: true },
      { date: '2026-06-18', start: '09:00', end: '10:00', instrumentIds: [i.prep], staffIds: [] },           // outside notice
      { date: '2026-06-17', start: '09:59', end: '11:00', instrumentIds: [i.prep], staffIds: [] },           // 47h59m
      { date: '2026-06-17', start: '10:00', end: '11:00', instrumentIds: [i.prep], staffIds: [] },           // exactly 48h
      { date: '2026-06-16', start: '', end: '', instrumentIds: [i.prep], staffIds: [] }
    ];
    await atNow(() => {
      cases.forEach((c, n) => {
        const expected = app.internals.findBookingConflicts(c);
        const input = Object.assign({}, c);
        if (input.skipNotice === undefined) input.skipNotice = false; // the old function's default
        const res = C.run('bookings.conflicts', input, { now: NOW });
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.deepEqual(res.data.conflicts, expected, `case ${n}: ${JSON.stringify(c)}`);
      });
    });
    // The fixture really does exercise each rule (a parity of empty lists would prove nothing).
    const all = cases.map((c) => C.run('bookings.conflicts', Object.assign({ skipNotice: false }, c), { now: NOW }).data.conflicts.join(' ')).join(' | ');
    ['already booked', 'minimum booking duration', 'maximum booking duration', 'between bookings', 'advance notice', 'End time must be after'].forEach((s) => assert.match(all, new RegExp(s)));
  });
});
