/* commands-slot-agreement.test.js — the live clash line and Save never disagree (1.16.1, third review, finding 1).
 *
 * The Edit Booking dialog asks bookings.conflicts on every change and then bookings.update on Save. A field the dialog cannot show
 * (a date stored "2026/06/10", a start stored "9:7") is LEFT OUT of what it sends, and an edit means "the stored one" by a field that is
 * missing; the line used to read it as blank and said "No conflicts" about a slot Save then refused. Both commands now read the slot
 * through one function (slotOf in js/commands-bookings.js).
 *
 * The matrix: every stored shape × every situation × every edit, each sent AS THE DIALOG SENDS IT (a field it cannot show is left out).
 * Whenever Save refuses for a clash, the line lists the very same sentence(s); whenever Save would not, the line lists none.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

const NOW = new Date('2026-06-09T12:00:00+03:00');
let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });

// Stored shapes (what an older version could hold). `sw` is the staff window of person 3.
const SHAPES = {
  'unpadded 9:00': { date: '2026-06-10', s: '9:00', e: '10:00' },
  'padded 09:00': { date: '2026-06-10', s: '09:00', e: '10:00' },
  'bad start 9:7': { date: '2026-06-10', s: '9:7', e: '10:00' },
  'blank times': { date: '2026-06-10', s: '', e: '' },
  'slash date': { date: '2026/06/10', s: '09:00', e: '10:00' },
  'blank date': { date: '', s: '09:00', e: '10:00' },
  'blank end': { date: '2026-06-10', s: '09:00', e: '' },
  'unpadded end 9:45': { date: '2026-06-10', s: '9:00', e: '9:45' },
  'staff window unpadded': { date: '2026-06-10', s: '09:00', e: '10:00', sw: ['9:00', '9:30'] },
  'staff window one-ended': { date: '2026-06-10', s: '09:00', e: '10:00', sw: ['09:00', ''] }
};
function other(DB, s, e, o, inst, staff) {
  DB.run("INSERT INTO meetings (id,project_id,title,date,start_time,end_time,total_cost,category,attendees) VALUES (2,NULL,'Other',?,?,?,0,'consult','')", [o.date, s, e]);
  if (inst) DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (2,?,0,0)', [inst]);
  if (staff) DB.run("INSERT INTO meeting_staff (meeting_id,person_id,start_time,end_time,line_cost) VALUES (2,?,'','',0)", [staff]);
}
const SITUATIONS = {
  none: () => {},
  overlap: (DB, o) => other(DB, '09:30', '11:00', o, 1),
  'overlap, other unpadded': (DB, o) => other(DB, '9:30', '11:00', o, 1),
  'gap after': (DB, o) => { DB.run('UPDATE instruments SET min_gap_mins=60 WHERE id=1'); other(DB, '10:30', '11:00', o, 1); },
  'gap before': (DB, o) => { DB.run('UPDATE instruments SET min_gap_mins=60 WHERE id=1'); other(DB, '8:00', '8:30', o, 1); },
  'minimum duration': (DB) => DB.run('UPDATE instruments SET min_duration_mins=120 WHERE id=1'),
  'maximum duration': (DB) => DB.run('UPDATE instruments SET max_duration_mins=30 WHERE id=1'),
  'advance notice': (DB) => DB.run('UPDATE instruments SET min_notice_hours=48 WHERE id=1'),
  'staff clash': (DB, o) => other(DB, '09:30', '11:00', o, null, 2)
};
// What a box can show of a stored time: H:MM or HH:MM padded; anything else is blank (and the dialog leaves it out).
const timeShown = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ''); return m ? m[1].padStart(2, '0') + ':' + m[2] : ''; };
const dateShown = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? d : '');
const EDITS = {
  nothing: () => ({}),
  title: () => ({ title: 'New title' }),
  instruments: () => ({ instruments: [1, 3] }),
  staff: () => ({ staff: [3, 2] }),
  'date moved': () => ({ date: '2026-06-11' }),
  'start moved': () => ({ start: '09:15' }),
  'end moved': () => ({ end: '10:30' }),
  'both times moved': () => ({ start: '09:15', end: '11:00' }),
  'staff dropped': () => ({ staff: [] })
};

function build(DB, o) {
  DB.run("INSERT INTO people (id,name,type,is_staff,rate,email) VALUES (1,'A','PhD',0,0,'a@x.org'),(2,'Ben','Facility Staff',1,50,'b@x.org'),(3,'Cy','Facility Staff',1,50,'c@x.org')");
  DB.run("INSERT INTO instruments (id,name,kind,status,cost,cost_unit) VALUES (1,'Scope','Confocal','Available',100,'time'),(3,'Scope3','Confocal','Available',100,'time')");
  DB.run("INSERT INTO meetings (id,project_id,title,date,start_time,end_time,total_cost,category,attendees) VALUES (1,NULL,'Mine',?,?,?,100,'consult','')", [o.date, o.s, o.e]);
  DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (1,1,0,100)');
  DB.run('INSERT INTO meeting_staff (meeting_id,person_id,start_time,end_time,line_cost) VALUES (1,3,?,?,0)', o.sw || ['', '']);
}

// The two requests the dialog makes for the same state of its form: the line (bookings.conflicts) and Save (bookings.update).
function asTheDialogSends(o, e) {
  const date = e.date || dateShown(o.date);
  const start = e.start || timeShown(o.s);
  const end = e.end || timeShown(o.e);
  const inst = e.instruments || [1];
  const staff = e.staff || [3];
  const line = { instrumentIds: inst, staffIds: staff, category: 'consult', excludeId: 1 };
  const save = { id: 1, title: e.title || 'Mine', instruments: inst.map((id) => ({ id })) };
  // a field its box cannot show is left out of both
  if (date) { line.date = date; save.date = date; }
  if (start) { line.start = start; save.start = start; }
  if (end) { line.end = end; save.end = end; }
  save.staff = staff.map((id) => {
    if (id !== 3 || !o.sw) return id === 3 ? { id } : { id, start: '', end: '' };
    const w = {}; const a = timeShown(o.sw[0]); const b = timeShown(o.sw[1]);
    if (a) w.start = a;
    if (b) w.end = b;
    return Object.assign({ id }, w);
  });
  return { line, save };
}

const OPEN = ['admin-decision', 'started', 'past', 'confirm', 'instrument-unavailable', 'archived-project', 'retired'];
// Save's own refusals that come BEFORE the clash check (a time rule): the clash is not what stops it, so the line may say either.
const BEFORE_CLASH = new Set(['times-incomplete', 'times-required', 'invalid-time-range', 'window-incomplete', 'invalid-window', 'window-outside-booking', 'stored-time-invalid']);

describe('the live clash line and Save agree', () => {
  test('matrix: stored shape × situation × edit, sent as the dialog sends it — no disagreement', () => {
    const disagreements = []; let cases = 0; let clashes = 0;
    for (const [sn, o] of Object.entries(SHAPES)) {
      for (const [cn, situation] of Object.entries(SITUATIONS)) {
        for (const [en, edit] of Object.entries(EDITS)) {
          const { Commands, DB } = shared.reset();
          build(DB, o); situation(DB, o);
          const { line, save } = asTheDialogSends(o, edit());
          const live = Commands.run('bookings.conflicts', line, { actor: 'ui', now: NOW });
          const saved = Commands.run('bookings.update', save, { actor: 'ui', admin: true, dryRun: true, now: NOW, confirmed: OPEN });
          cases++;
          const tag = `${sn} | ${cn} | ${en}`;
          assert.equal(live.ok, true, `${tag}: ${JSON.stringify(live)}`);
          const liveList = live.data.conflicts;
          const first = !saved.ok && saved.errors ? saved.errors[0] : null;
          if (first && first.code === 'conflict') {
            clashes++;
            if (liveList.join('; ') !== first.message) disagreements.push(`${tag} | save refuses "${first.message}" | line ${JSON.stringify(liveList)}`);
          } else if (first && BEFORE_CLASH.has(first.code)) {
            // Save never reaches the clash check; nothing to compare.
          } else if (liveList.length) {
            disagreements.push(`${tag} | save ${saved.ok ? 'ok' : JSON.stringify(first)} | line says ${JSON.stringify(liveList)}`);
          }
        }
      }
    }
    assert.ok(clashes > 40, `the matrix has to contain real clashes (found ${clashes})`);
    assert.deepEqual(disagreements, [], `${disagreements.length} of ${cases} cases disagree`);
  });

  describe('a field left out of the request is the stored one', () => {
    let Commands; let DB;
    beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; });
    const line = (input) => Commands.run('bookings.conflicts', Object.assign({ excludeId: 1, instrumentIds: [1], staffIds: [] }, input), { actor: 'ui', now: NOW });

    test('a date stored "2026/06/10": sent without it, the line meets the booking Save meets', () => {
      build(DB, SHAPES['slash date']); other(DB, '09:30', '11:00', SHAPES['slash date'], 1);
      const r = line({ start: '09:00', end: '10:00' });
      assert.deepEqual(r.data.conflicts, ['Scope is already booked 09:30–11:00 on "Other"']);
      const saved = Commands.run('bookings.update', { id: 1, start: '09:15', instruments: [{ id: 1 }] }, { actor: 'ui', now: NOW, dryRun: true });
      assert.equal(saved.errors[0].message, 'Scope is already booked 09:30–11:00 on "Other"');
    });
    test('a start stored "9:7": the line reads it as stored, not as no start', () => {
      build(DB, SHAPES['bad start 9:7']);
      const r = line({ date: '2026-06-10', end: '10:30' });
      assert.equal(r.data.timesGiven, true);
    });
    test('a field that IS sent blank is blank (no times given), not the stored one', () => {
      build(DB, SHAPES['padded 09:00']); other(DB, '09:30', '11:00', SHAPES['padded 09:00'], 1);
      const r = line({ date: '2026-06-10', start: '', end: '', instrumentIds: [1, 3] });
      assert.equal(r.data.timesGiven, false);
      assert.deepEqual(r.data.conflicts, []);
      const n = line({ date: null, start: null, end: null, instrumentIds: [1, 3] });
      assert.equal(n.data.timesGiven, false);
    });
    test('a new booking (no excludeId): a missing field is blank, as always', () => {
      build(DB, SHAPES['padded 09:00']); other(DB, '09:30', '11:00', SHAPES['padded 09:00'], 1);
      const r = Commands.run('bookings.conflicts', { date: '2026-06-10', instrumentIds: [1] }, { actor: 'ui', now: NOW });
      assert.equal(r.data.timesGiven, false);
    });
    test('finding 4: no date, no slot — two bookings with no date never clash, on the line or on a save', () => {
      build(DB, SHAPES['blank date']); other(DB, '09:30', '11:00', SHAPES['blank date'], 1);
      const r = Commands.run('bookings.conflicts', { date: '', start: '09:00', end: '10:00', instrumentIds: [1] }, { actor: 'ui', now: NOW });
      assert.deepEqual(r.data.conflicts, []);
      const edit = line({ start: '09:15', end: '10:15' });
      assert.deepEqual(edit.data.conflicts, []);
      const save = Commands.run('bookings.update', { id: 1, start: '09:15', end: '10:15', instruments: [{ id: 1 }] }, { actor: 'ui', now: NOW, dryRun: true });
      assert.equal(save.errors[0].message, 'Date is required');
    });
  });
});

/* Finding 11 (third review of 1.16.1): a booking's own start stored as a text that is not a time ("9:7") is said so, in plain words, before any
   other time rule judges the time that is not there ("must lie inside the booking's 9:7–10:00" blamed the staff window). */
describe('a time stored on the booking that is not a time is named', () => {
  let Commands; let DB;
  beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; build(DB, SHAPES['bad start 9:7']); });
  const MESSAGE = 'The booking\'s start is stored as "9:7", which is not a time. Type a start time first.';
  const edit = (input) => Commands.run('bookings.update', Object.assign({ id: 1 }, input), { actor: 'ui', admin: true, now: NOW, dryRun: true, confirmed: OPEN });

  test('a staff window typed against it: the refusal names the stored start, first', () => {
    const r = edit({ staff: [{ id: 3, start: '10:00', end: '10:45' }] });
    assert.equal(r.ok, false);
    assert.deepEqual(r.errors[0], { code: 'stored-time-invalid', message: MESSAGE, field: 'start' });
  });
  test('typing a start (the box was blank) is the way out; an edit that leaves the times and the price alone still saves', () => {
    assert.equal(edit({ start: '09:00', staff: [{ id: 3, start: '09:00', end: '09:45' }] }).ok, true);
    assert.equal(edit({ title: 'Renamed' }).ok, true);
  });
  test('a change of the end only, or of the lab (a re-price), meets the same sentence', () => {
    assert.equal(edit({ end: '10:30' }).errors[0].code, 'stored-time-invalid');
    DB.run("INSERT INTO people (name, organization, type) VALUES ('Lab One', 'LabX', 'PhD')");
    assert.equal(edit({ groupOrg: 'LabX' }).errors[0].code, 'stored-time-invalid');
  });
  test('a stored END that is not a time is named as the end', () => {
    DB.run("UPDATE meetings SET start_time='09:00', end_time='noon' WHERE id=1");
    assert.equal(edit({ start: '09:30' }).errors[0].message, 'The booking\'s end is stored as "noon", which is not a time. Type an end time first.');
  });
  test('bookings.price lists it as a problem of the field, instead of a knock-on about the staff window', () => {
    const q = Commands.run('bookings.price', { id: 1, end: '10:30', staff: [{ id: 3, start: '10:00', end: '10:45' }] }, { actor: 'ui', now: NOW });
    assert.equal(q.ok, true, JSON.stringify(q));
    assert.deepEqual(q.data.problems, [{ field: 'start', message: MESSAGE }]);
  });
  test('the assistant is told one fixed sentence that quotes nothing stored', async () => {
    const r = await Commands.runExternal('bookings.update', { id: 1, staff: [{ id: 3, start: '10:00', end: '10:45' }] }, { dryRun: true }, { admin: true, approve: async () => true });
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].code, 'stored-time-invalid');
    assert.equal(r.errors[0].message, Commands.ASSISTANT_SAYS.errors['stored-time-invalid']);
    assert.ok(!r.errors[0].message.includes('9:7'));
    assert.equal(Commands.forPerson(r).errors[0].message, MESSAGE);
  });
});
