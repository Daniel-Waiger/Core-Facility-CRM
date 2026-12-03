/* commands-bookings.spec.js — the New / Edit Booking dialogs, cancel and reinstate, driven through
 * a real browser.
 *
 * The rules themselves are proven in test/unit/commands-bookings.test.js. What only a browser can
 * show is the other half: that each dialog hands bookings.create / .update / .cancel / .reinstate
 * the right fields; that the live Cost & Time Breakdown — painted from bookings.price — shows the
 * very total a save stores; that a refusal leaves the dialog open with the field marked and nothing
 * stored; that every question (archived project, an instrument marked Down, cancel, delete, keep or
 * waive) is asked with its name escaped exactly once and the red button where it belongs; that a
 * cancelled booking's form is locked for money (B11); and that every screen that opens a booking
 * still does. Any `pageerror` fails the test it happened in.
 */
'use strict';

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('Booking dialogs save through the command layer', { skip }, () => {
  let browser, srv, page;
  const errors = [];
  let F; // fixture ids

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
    // Fixtures that differ from each other in one way each. Names carry ' and <b> so every
    // message that quotes one proves it is escaped exactly once.
    F = await page.evaluate(() => {
      const lastId = () => DB.row('SELECT last_insert_rowid() AS id').id;
      const demoBookings = DB.rows('SELECT id FROM meetings ORDER BY id').map((r) => r.id); // the demo's own, before any fixture
      const person = (name, org, staff, rate) => {
        DB.run('INSERT INTO people (name, type, organization, is_staff, rate) VALUES (?,?,?,?,?)', [name, staff ? 'Facility Staff' : 'PhD', org, staff ? 1 : 0, rate || 0]);
        return lastId();
      };
      const inst = (name, cost, unit, status) => {
        DB.run('INSERT INTO instruments (name, status, cost, cost_unit) VALUES (?,?,?,?)', [name, status || 'Available', cost, unit]);
        return lastId();
      };
      const f = {
        demoBookings,
        ann: person("Ann O'Lab <b>", 'Spec Lab'), ben: person('Ben Bench', 'Spec Lab'), rhea: person('Rhea Later', 'Spec Lab'),
        otto: person('Otto Other', 'Other Spec Lab'),
        stan: person('Stan Staff', 'Spec Core', true, 100), sue: person('Sue Staff', 'Spec Core', true, 60),
        scope: inst('Spec Scope', 200, 'time'), prep: inst('Spec Prep', 15, 'sample'),
        down: inst("Down O'Scope <b>", 100, 'time', 'Down'), later: inst('Later Scope', 50, 'time')
      };
      DB.run("INSERT INTO projects (code, title, status, pi_id) VALUES ('SPEC-1','Spec Live Project','Active',?)", [f.ann]);
      f.live = lastId();
      DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Principal Investigator')", [f.live, f.ann]);
      DB.run("INSERT INTO projects (code, title, status, is_archived) VALUES ('SPEC-A','Arch O''Proj <i>','Active',1)");
      f.arch = lastId();
      DB.run("INSERT INTO grants (name, number) VALUES ('Spec Grant','SG-1')");
      f.grant = lastId();
      DB.setGroupDiscount('Spec Lab', 10);
      DB.setGroupDiscount('Future Spec Lab', 20);
      DB.addVocab('ORG', 'Future Spec Lab');
      DB.setCategoryPolicy('consult', { staff_pct: 50, requires_staff: false, follow_assisted: false });
      return f;
    });
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => {
      UI.closeAllModals();
      UI.storage.setItem('admin-mode', '0');
      UI.storage.setItem('skip-single-instrument-prompt', '1');
      App.route('dashboard');
    });
    await page.waitForTimeout(100);
  });

  afterEach(() => {
    assert.deepEqual(errors, [], 'no JavaScript error may reach the page');
  });

  /* ------------------------------ helpers ------------------------------ */
  const T = '.modal-dim:last-child';           // the dialog on top
  const day = (n) => page.evaluate((k) => UI.todayPlusDays(k), n);
  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });
  const modalCount = () => page.evaluate(() => document.querySelectorAll('.modal').length);
  const count = (sql, params) => page.evaluate(([s, p]) => DB.row(`SELECT COUNT(*) AS c FROM ${s}`, p || []).c, [sql, params || []]);
  const logCount = () => count('change_log');
  const lastLog = () => page.evaluate(() => DB.row('SELECT actor, command, entity_id FROM change_log ORDER BY id DESC LIMIT 1'));
  const meeting = (id) => page.evaluate((i) => DB.row('SELECT * FROM meetings WHERE id=?', [i]), id);
  const meetingByTitle = (t) => page.evaluate((x) => DB.row('SELECT * FROM meetings WHERE title=? ORDER BY id DESC LIMIT 1', [x]), t);
  const lines = (id) => page.evaluate((i) => ({
    inst: DB.rows('SELECT instrument_id, amount, line_cost FROM meeting_instruments WHERE meeting_id=? ORDER BY instrument_id', [i]),
    staff: DB.rows('SELECT person_id, start_time, end_time, line_cost FROM meeting_staff WHERE meeting_id=? ORDER BY person_id', [i]),
    people: DB.rows('SELECT person_id FROM meeting_people WHERE meeting_id=? ORDER BY person_id', [i]).map((r) => r.person_id)
  }), id);
  const money = (n) => page.evaluate((x) => UI.fmtMoney(x), n);
  const invalid = (sel) => page.evaluate((s) => document.querySelector(s).classList.contains('is-invalid'), sel);
  const isDanger = (sel) => page.evaluate((s) => document.querySelector(s).classList.contains('btn-danger'), sel);
  const text = (sel) => page.evaluate((s) => { const e = document.querySelector(s); return e ? e.textContent.replace(/\s+/g, ' ').trim() : null; }, sel);
  const admin = (on) => page.evaluate((v) => UI.storage.setItem('admin-mode', v ? '1' : '0'), on);
  // A booking made directly by the command (as the dialog would), for tests that start from one.
  const make = (input) => page.evaluate((x) => {
    const r = Commands.run('bookings.create', x, { actor: 'ui', admin: true, confirmed: ['instrument-unavailable', 'archived-project'] });
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.id;
  }, input);

  async function openNewFromCalendar() {
    await page.evaluate(() => App.route('calendar'));
    await page.waitForTimeout(150);
    await page.click('.cal-cell[data-act="new-booking"] .cal-cell-head');
    await page.waitForSelector(`${T} #bk-title`);
  }
  async function openProject(id) {
    await page.evaluate((i) => { UI.closeAllModals(); App.route('dashboard'); App.route('project', i); }, id);
    await page.waitForTimeout(200);
  }
  // Edit Booking from the Project Detail bookings list — a real screen.
  async function openEditFromProject(projectId, id) {
    await openProject(projectId);
    await page.click(`.meeting-box [data-act="edit-booking"][data-id="${id}"]`);
    await page.waitForSelector(`${T} #bke-title`);
  }
  const pick = (kind, id) => page.selectOption(`${T} .token-picker[data-kind="${kind}"] .token-select`, String(id));
  const liveTotal = (prefix) => text(`${T} #${prefix}-bom-total`);
  const save = (prefix) => page.click(`${T} [data-act="${prefix === 'bk' ? 'booking-save' : 'booking-edit-save'}"]`);
  const setNote = (prefix, html) => page.evaluate(([s, h]) => { document.querySelector(s).innerHTML = h; }, [`${T} #${prefix}-note`, html]);
  const confirmShown = () => page.evaluate(() => {
    const m = document.querySelector('.modal-dim:last-child .modal');
    return {
      title: m.querySelector('.head').textContent.trim(),
      body: m.querySelector('.body').textContent.replace(/\s+/g, ' ').trim(),
      buttons: [...m.querySelectorAll('.foot button')].map((b) => ({ act: b.dataset.act, text: b.textContent.trim(), danger: b.classList.contains('btn-danger') }))
    };
  });
  // A real click on the rendered element, through the app's own delegated handler — for calendar
  // items a crowded day cell may clip, where a pointer click could land on a neighbour.
  const clickEl = (sel) => page.evaluate((x) => { const e = document.querySelector(x); if (!e) throw new Error('not rendered: ' + x); e.click(); }, sel);
  const answer = (act) => page.click(`${T} .foot [data-act="${act}"]`);

  /* ------------------------------ New Booking ------------------------------ */

  test('new booking: a blank title is refused; toast, field marked, dialog stays open, nothing stored', async () => {
    const before = await count('meetings'); const logs = await logCount();
    await openNewFromCalendar();
    await save('bk');
    assert.equal(await lastToast(), 'Booking title required');
    assert.equal(await invalid(`${T} #bk-title`), true);
    assert.equal(await modalCount(), 1);
    assert.equal(await count('meetings'), before);
    assert.equal(await logCount(), logs);
  });

  test('new booking with nothing but a title and a date: stored as such, logged once, dialog closed, calendar re-rendered', async () => {
    const d = await day(0);
    const logs = await logCount();
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, '  Spec Just A Note  ');
    await page.fill(`${T} #bk-date`, d);
    assert.equal(await liveTotal('bk'), '$0.00');
    await save('bk');
    assert.equal(await lastToast(), 'Booking saved');
    assert.equal(await modalCount(), 0);
    const m = await meetingByTitle('Spec Just A Note');
    assert.ok(m, 'stored with its title trimmed');
    assert.deepEqual([m.date, m.start_time, m.end_time, m.project_id, m.group_org, m.total_cost, m.attendees, m.tags, m.is_cancelled], [d, '', '', null, '', 0, '', '', 0]);
    assert.equal(await logCount(), logs + 1);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'bookings.create', entity_id: m.id });
    assert.ok(await page.$(`.cal-grid [data-act="edit-booking"][data-id="${m.id}"]`), 'the calendar shows the new booking');
  });

  test('new booking with everything: lab discount, attendees, time-billed and per-amount instruments, staff with and without a window, tags, a formatted note — the live total is the stored total', async () => {
    const d = await day(40);
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Rich Session');
    await page.fill(`${T} #bk-date`, d);
    await page.fill(`${T} #bk-start`, '09:00');
    await page.fill(`${T} #bk-end`, '11:30');
    await page.selectOption(`${T} #bk-project`, String(F.live)); // fills the lab from the PI: Spec Lab
    assert.equal(await page.inputValue(`${T} #bk-group`), 'Spec Lab');
    await page.selectOption(`${T} #bk-grant`, String(F.grant));
    await page.selectOption(`${T} #bk-category`, 'consult');
    // The attendee list is narrowed to the lab, and never offers a retired person.
    const offered = await page.evaluate((s) => [...document.querySelectorAll(s + ' .token-picker[data-kind="owner"] .token-select option')].map((o) => o.textContent), T);
    assert.ok(offered.some((o) => o.startsWith("Ann O'Lab <b>")) && !offered.some((o) => o.startsWith('Otto Other')), offered.join(' | '));
    await pick('owner', F.ann);
    await pick('owner', F.ben);
    await pick('inst', F.scope);
    await pick('inst', F.prep);
    await page.fill(`${T} #bk-bom-instruments .bom-amount[data-id="${F.prep}"]`, '4');
    await pick('staff', F.stan);
    await pick('staff', F.sue);
    await page.fill(`${T} #bk-bom-staff .bom-staff-start[data-id="${F.sue}"]`, '09:30');
    await page.fill(`${T} #bk-bom-staff .bom-staff-end[data-id="${F.sue}"]`, '10:00');
    for (const tag of ['spec-live', 'Spec Confocal']) {
      await page.fill(`${T} .tag-picker[data-for="bk-tags"] .tag-search`, tag);
      await page.press(`${T} .tag-picker[data-for="bk-tags"] .tag-search`, 'Enter');
    }
    const note = '<ul><li>Bring <b>samples</b> on ice</li></ul><div>Second line</div>';
    await setNote('bk', note);
    await page.fill(`${T} #bk-act`, ' Send the data ');

    // What the breakdown shows, row by row, before saving.
    assert.equal(await text(`${T} #bk-bom-staff .bom-billhours[data-id="${F.sue}"]`), '1 hr (1hr floor) (× 50%)');
    assert.equal(await text(`${T} #bk-bom-instruments .bom-hours[data-id="${F.scope}"]`), '2.50 hrs');
    assert.match(await text(`${T} #bk-bom-summary`), /Group discount \(Spec Lab, 10%\)/);
    const shown = await liveTotal('bk');
    await save('bk');

    // Admin Mode is off here, so both new tags are one-off tags (ruling B18) and the toast says so.
    assert.equal(await lastToast(), 'Booking saved The new tags "spec-live" and "Spec Confocal" are one-off tags: kept on this booking only and not added to the tag list, because only Admin Mode can add a tag to the list.');
    assert.equal(await modalCount(), 0);
    const m = await meetingByTitle('Spec Rich Session');
    assert.equal(shown, await money(m.total_cost), 'the total on screen is the total stored');
    assert.deepEqual(
      [m.date, m.start_time, m.end_time, m.project_id, m.grant_id, m.group_org, m.group_discount_pct, m.discount_pct, m.category, m.category_staff_pct, m.tags, m.actions, m.attendees],
      [d, '09:00', '11:30', F.live, F.grant, 'Spec Lab', 10, 0, 'consult', 50, 'spec-live, Spec Confocal', 'Send the data', "Ann O'Lab <b>, Ben Bench"]
    );
    assert.equal(m.note, await page.evaluate((h) => UI.sanitizeHtml(h), note));
    assert.match(m.note, /<ul><li>Bring <b>samples<\/b> on ice<\/li><\/ul>/);
    const l = await lines(m.id);
    assert.deepEqual(l.people, [F.ann, F.ben]);
    assert.deepEqual(l.inst.map((r) => [r.instrument_id, r.amount]), [[F.scope, 0], [F.prep, 4]]);
    assert.deepEqual(l.staff.map((r) => [r.person_id, r.start_time, r.end_time]), [[F.stan, '', ''], [F.sue, '09:30', '10:00']]);
    assert.deepEqual(l.staff.map((r) => r.line_cost), [150, 30], 'Stan 3 h × 100 × 50%, Sue 1 h (floor) × 60 × 50%');
    assert.equal(l.inst.find((r) => r.instrument_id === F.prep).line_cost, 60);
    assert.equal(await page.evaluate(() => DB.vocabList('BOOKING_TAG').includes('Spec Confocal')), false, 'without Admin Mode a new tag does not join the tag list');
    assert.equal(await page.evaluate(() => DB.row("SELECT one_off FROM vocab WHERE category='BOOKING_TAG' AND value='Spec Confocal'").one_off), 1, '... it is flagged one-off in the database');
  });

  test('B3: a negative amount is shown in place of the totals and refused on save, naming and marking the amount', async () => {
    const before = await count('meetings');
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Negative');
    await page.fill(`${T} #bk-date`, await day(41));
    await page.fill(`${T} #bk-start`, '09:00');
    await page.fill(`${T} #bk-end`, '10:00');
    await pick('inst', F.prep);
    await page.fill(`${T} .bom-amount[data-id="${F.prep}"]`, '-5');
    assert.equal(await text(`${T} #bk-bom-summary`), 'Amount for Spec Prep cannot be negative');
    assert.equal(await page.$(`${T} #bk-bom-total`), null, 'no total is shown for a booking that cannot be saved');
    await save('bk');
    assert.equal(await lastToast(), 'Amount for Spec Prep cannot be negative');
    assert.equal(await invalid(`${T} .bom-amount[data-id="${F.prep}"]`), true);
    assert.equal(await modalCount(), 1);
    assert.equal(await count('meetings'), before);
  });

  test('B1: start and end go together, and a booking with an instrument or staff needs both', async () => {
    const before = await count('meetings');
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Times');
    await page.fill(`${T} #bk-date`, await day(42));
    await page.fill(`${T} #bk-start`, '09:00');
    await save('bk');
    assert.equal(await lastToast(), 'Give both a start and an end time, or neither');
    assert.equal(await invalid(`${T} #bk-end`), true);

    await page.fill(`${T} #bk-start`, '');
    await pick('inst', F.scope);
    await save('bk');
    assert.equal(await lastToast(), 'A booking with instruments or facility staff needs a start and an end time');
    assert.equal(await invalid(`${T} #bk-start`), true);

    await page.fill(`${T} #bk-start`, '10:00');
    await page.fill(`${T} #bk-end`, '09:00');
    await save('bk');
    assert.equal(await lastToast(), 'End time must be after the start time');
    assert.equal(await invalid(`${T} #bk-end`), true);
    assert.equal(await modalCount(), 1);
    assert.equal(await count('meetings'), before);
  });

  test('B2: a staff member\'s billing window needs both ends, in order, inside the booking\'s hours', async () => {
    const before = await count('meetings');
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Windows');
    await page.fill(`${T} #bk-date`, await day(43));
    await page.fill(`${T} #bk-start`, '09:00');
    await page.fill(`${T} #bk-end`, '10:00');
    await pick('staff', F.stan);
    const start = `${T} .bom-staff-start[data-id="${F.stan}"]`; const end = `${T} .bom-staff-end[data-id="${F.stan}"]`;
    await page.fill(start, '09:15');
    await save('bk');
    assert.equal(await lastToast(), "Stan Staff's billing window needs both a start and an end time, or neither to bill the whole booking");
    assert.deepEqual([await invalid(start), await invalid(end)], [true, true]);

    await page.fill(end, '09:10');
    await save('bk');
    assert.equal(await lastToast(), "Stan Staff's billing window must end after it starts");
    assert.equal(await invalid(end), true);

    await page.fill(end, '10:30');
    await save('bk');
    assert.equal(await lastToast(), "Stan Staff's billing window must lie inside the booking's 09:00–10:00");
    assert.equal(await count('meetings'), before);
  });

  test('B9: too many repeats is refused with the true count and marks "until"', async () => {
    const before = await count('meetings');
    const d = '2027-01-04';
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Forever');
    await page.fill(`${T} #bk-date`, d);
    await page.fill(`${T} #bk-repeat-until`, '2031-01-01');
    await save('bk');
    assert.equal(await lastToast(), 'That repeat schedule would create 209 bookings — the max is 52. Choose a shorter "until" date.');
    assert.equal(await invalid(`${T} #bk-repeat-until`), true);
    assert.equal(await count('meetings'), before);
  });

  test('a repeat series: one booking per occurrence, each priced as the live total showed', async () => {
    const d = await day(50); const until = await day(64);
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Weekly');
    await page.fill(`${T} #bk-date`, d);
    await page.fill(`${T} #bk-start`, '13:00');
    await page.fill(`${T} #bk-end`, '14:00');
    await pick('inst', F.scope);
    await page.fill(`${T} #bk-repeat-weeks`, '1');
    await page.fill(`${T} #bk-repeat-until`, until);
    const shown = await liveTotal('bk');
    await save('bk');
    assert.equal(await lastToast(), '3 bookings created');
    const rows = await page.evaluate(() => DB.rows("SELECT date, total_cost FROM meetings WHERE title='Spec Weekly' ORDER BY date"));
    assert.deepEqual(rows.map((r) => r.date), [d, await day(57), until]);
    for (const r of rows) assert.equal(await money(r.total_cost), shown);
  });

  test('a clash is shown live with the exact words, then refused with the same words', async () => {
    const d = await day(44);
    await make({ title: "Spec O'Holder <b>", date: d, start: '09:00', end: '10:00', instruments: [{ id: F.scope }] });
    const before = await count('meetings');
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Clash');
    await page.fill(`${T} #bk-date`, d);
    await page.fill(`${T} #bk-start`, '09:30');
    await page.fill(`${T} #bk-end`, '10:30');
    await pick('inst', F.scope);
    const words = 'Spec Scope is already booked 09:00–10:00 on "Spec O\'Holder <b>"';
    assert.equal(await text(`${T} #bk-conflicts`), 'Conflict: ' + words);
    await save('bk');
    assert.equal(await lastToast(), words);
    assert.equal(await modalCount(), 1);
    assert.equal(await count('meetings'), before);
    // Moving clear of it: the advisory says so, and it saves.
    await page.fill(`${T} #bk-start`, '10:00');
    await page.fill(`${T} #bk-end`, '11:00');
    assert.equal(await text(`${T} #bk-conflicts`), 'No conflicts with existing bookings.');
    await save('bk');
    assert.equal(await lastToast(), 'Booking saved');
  });

  test('B10: an instrument marked Down is advised live, then asked about once — Cancel keeps the dialog, Book Anyway saves', async () => {
    const before = await count('meetings');
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Down Booking');
    await page.fill(`${T} #bk-date`, await day(45));
    await page.fill(`${T} #bk-start`, '09:00');
    await page.fill(`${T} #bk-end`, '10:00');
    await pick('inst', F.down);
    assert.equal(await text(`${T} #bk-conflicts`), 'No conflicts with existing bookings. Down O\'Scope <b> is currently marked "Down"');
    await save('bk');
    const c = await confirmShown();
    assert.equal(c.title, 'Instrument Not Available');
    assert.equal(c.body, 'Down O\'Scope <b> is currently marked "Down". Book it anyway?');
    assert.deepEqual(c.buttons, [{ act: 'no', text: 'Cancel', danger: false }, { act: 'yes', text: 'Book Anyway', danger: false }]);
    await answer('no');
    assert.equal(await modalCount(), 1, 'back to the booking dialog');
    assert.equal(await count('meetings'), before);
    await save('bk');
    await answer('yes');
    assert.equal(await lastToast(), 'Booking saved');
    const m = await meetingByTitle('Spec Down Booking');
    assert.deepEqual((await lines(m.id)).inst.map((r) => r.instrument_id), [F.down]);
  });

  test('G8: a new booking on an archived project asks first; an edit of a booking already on it does not', async () => {
    const before = await count('meetings');
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Archived Booking');
    await page.fill(`${T} #bk-date`, await day(46));
    await page.selectOption(`${T} #bk-project`, String(F.arch));
    await save('bk');
    const c = await confirmShown();
    assert.equal(c.title, 'Project Archived');
    assert.equal(c.body, '"Arch O\'Proj <i>" is archived. Add this to it anyway?');
    assert.deepEqual(c.buttons.map((b) => [b.text, b.danger]), [['Cancel', false], ['Add Anyway', false]]);
    await answer('no');
    assert.equal(await count('meetings'), before);
    await save('bk');
    await answer('yes');
    const m = await meetingByTitle('Spec Archived Booking');
    assert.equal(m.project_id, F.arch);

    await openEditFromProject(F.arch, m.id);
    await page.fill(`${T} #bke-title`, 'Spec Archived Booking (edited)');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated', 'no question for a booking already on the archived project');
    assert.equal((await meeting(m.id)).title, 'Spec Archived Booking (edited)');
  });

  test('B14: a note with a script tag and an onclick attribute is stored sanitised', async () => {
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Hostile Note');
    await page.fill(`${T} #bk-date`, await day(47));
    await setNote('bk', '<p onclick="window.__pwned=1">Hi</p><script>window.__pwned=2</script><b>kept</b>');
    await save('bk');
    const m = await meetingByTitle('Spec Hostile Note');
    assert.doesNotMatch(m.note, /script|onclick|pwned/i);
    assert.match(m.note, /Hi/);
    assert.match(m.note, /<b>kept<\/b>/);
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
  });

  test('a double click on Save creates one booking (runCommand\'s one-at-a-time guard; bookingSaveBusy is gone)', async () => {
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Twice Same Turn');
    await page.fill(`${T} #bk-date`, await day(48));
    // Two clicks handled in one turn, before the first save has closed the dialog.
    await page.evaluate((s) => { const b = document.querySelector(s); b.click(); b.click(); }, `${T} [data-act="booking-save"]`);
    await page.waitForTimeout(200);
    assert.equal(await count("meetings WHERE title='Spec Twice Same Turn'"), 1);

    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Twice Dblclick');
    await page.fill(`${T} #bk-date`, await day(48));
    await page.dblclick(`${T} [data-act="booking-save"]`);
    await page.waitForTimeout(300);
    assert.equal(await count("meetings WHERE title='Spec Twice Dblclick'"), 1);
  });

  test('the single-instrument question still belongs to the dialog and still appears', async () => {
    await page.evaluate(() => UI.storage.setItem('skip-single-instrument-prompt', '0'));
    await openNewFromCalendar();
    await pick('inst', F.scope);
    await page.waitForSelector(`${T} #skip-single-inst-prompt`);
    assert.equal(await text(`${T} .head`), 'Single Instrument Booking?');
    await answer('no');
    assert.equal(await modalCount(), 1);
  });

  /* ------------------------------ Edit Booking ------------------------------ */

  test('edit changing only the title keeps every money column and line after a rate change elsewhere — and the dialog shows that saved total', async () => {
    const id = await make({
      title: 'Spec Frozen', date: await day(60), start: '09:00', end: '11:00', projectId: F.live, groupOrg: 'Spec Lab',
      attendeeIds: [F.ann], instruments: [{ id: F.scope }, { id: F.prep, amount: 3 }], staff: [{ id: F.sue, start: '09:00', end: '10:00' }]
    });
    const before = await meeting(id); const beforeLines = await lines(id);
    await page.evaluate((f) => { DB.run('UPDATE instruments SET cost=999 WHERE id=?', [f.scope]); DB.run('UPDATE people SET rate=500 WHERE id=?', [f.sue]); }, F);
    try {
      await openEditFromProject(F.live, id);
      assert.equal(await liveTotal('bke'), await money(before.total_cost), 'the dialog shows the total it will keep, not today\'s re-price');
      assert.match(await text(`${T} #bke-bom-summary`), /Saved total .* would be kept: nothing that affects the price has changed/);
      assert.equal(await page.inputValue(`${T} .bom-amount[data-id="${F.prep}"]`), '3', 'the stored amount is shown');
      assert.equal(await page.inputValue(`${T} .bom-staff-start[data-id="${F.sue}"]`), '09:00', 'the stored window is shown');
      const logs = await logCount();
      await page.fill(`${T} #bke-title`, 'Spec Frozen (renamed)');
      await save('bke');
      assert.equal(await lastToast(), 'Booking updated');
      assert.equal(await modalCount(), 0);
      const after = await meeting(id);
      for (const k of ['subtotal', 'total_before_tax', 'total_cost', 'group_discount_pct', 'discount_pct', 'tier_id', 'tier_overhead_pct', 'category_staff_pct']) {
        assert.equal(after[k], before[k], k + ' is untouched');
      }
      assert.equal(after.title, 'Spec Frozen (renamed)');
      assert.deepEqual(await lines(id), beforeLines);
      assert.equal(await logCount(), logs + 1);
      assert.deepEqual(await lastLog(), { actor: 'ui', command: 'bookings.update', entity_id: id });
      assert.match(await page.textContent('.meeting-box:has-text("Spec Frozen (renamed)")'), /Spec Frozen \(renamed\)/, 'the project screen re-rendered');

      // Changing the end time re-prices at today's rates — and the dialog shows that new total first.
      await openEditFromProject(F.live, id);
      await page.fill(`${T} #bke-end`, '12:00');
      const shown = await liveTotal('bke');
      assert.notEqual(shown, await money(before.total_cost));
      await save('bke');
      const repriced = await meeting(id);
      assert.equal(await money(repriced.total_cost), shown);
      assert.equal((await lines(id)).inst.find((r) => r.instrument_id === F.scope).line_cost, 999 * 3);
    } finally {
      await page.evaluate((f) => { DB.run('UPDATE instruments SET cost=200 WHERE id=?', [f.scope]); DB.run('UPDATE people SET rate=60 WHERE id=?', [f.sue]); }, F);
    }
  });

  test('B4: a lab no longer on the Group / Lab list round-trips through an unrelated edit', async () => {
    const id = await page.evaluate((f) => {
      DB.run("INSERT INTO meetings (project_id, title, date, start_time, end_time, attendees, group_org, group_discount_pct, subtotal, total_before_tax, total_cost) VALUES (?, 'Spec Gone Lab', ?, '09:00', '10:00', 'Ben Bench', 'Gone Spec Lab', 15, 100, 110, 123.45)", [f.live, UI.todayPlusDays(61)]);
      const mid = DB.row('SELECT last_insert_rowid() AS id').id;
      DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?,?)', [mid, f.ben]);
      return mid;
    }, F);
    await openEditFromProject(F.live, id);
    assert.equal(await page.inputValue(`${T} #bke-group`), 'Gone Spec Lab');
    assert.equal(await liveTotal('bke'), '$123.45');
    await setNote('bke', 'Only the note changes');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');
    const m = await meeting(id);
    assert.deepEqual([m.group_org, m.group_discount_pct, m.total_cost, m.note], ['Gone Spec Lab', 15, 123.45, 'Only the note changes']);
  });

  test('a retired attendee and a retired instrument stay on the booking through an unrelated edit, and are not offered anew', async () => {
    const id = await make({ title: 'Spec Retirees', date: await day(62), start: '09:00', end: '10:00', projectId: F.live, groupOrg: 'Spec Lab', attendeeIds: [F.rhea, F.ben], instruments: [{ id: F.later }] });
    await page.evaluate((f) => { DB.setRetired('people', f.rhea, true); DB.setRetired('instruments', f.later, true); }, F);
    try {
      await openEditFromProject(F.live, id);
      const badges = await page.evaluate((s) => [...document.querySelectorAll(s + ' .token-list .token')].map((t) => t.textContent.replace('×', '').trim()), T);
      assert.ok(badges.includes('Rhea Later (Retired)') && badges.includes('Later Scope (Retired)'), badges.join(' | '));
      const offered = await page.evaluate((s) => [...document.querySelectorAll(s + ' .token-select option')].map((o) => o.textContent).join(' | '), T);
      assert.doesNotMatch(offered, /Rhea Later|Later Scope/);
      await page.fill(`${T} #bke-act`, 'Unrelated');
      await save('bke');
      assert.equal(await lastToast(), 'Booking updated');
      const l = await lines(id);
      assert.deepEqual(l.people, [F.ben, F.rhea].sort((a, b) => a - b));
      assert.deepEqual(l.inst.map((r) => r.instrument_id), [F.later]);
    } finally {
      await page.evaluate((f) => { DB.setRetired('people', f.rhea, false); DB.setRetired('instruments', f.later, false); }, F);
    }
  });

  test('a booking stored by 1.13.0 in a shape B1, B2 or B3 now refuse opens in Edit Booking and saves a title change with nothing else moved; changing the part it concerns is refused, naming and marking the field, until it is put right', async () => {
    const ids = await page.evaluate((f) => {
      const ins = (title, start, end) => {
        DB.run("INSERT INTO meetings (project_id, title, date, start_time, end_time, attendees, subtotal, total_before_tax, total_cost) VALUES (?,?,?,?,?, 'Ben Bench', 50, 55, 77.5)", [f.live, title, UI.todayPlusDays(63), start, end]);
        const mid = DB.row('SELECT last_insert_rowid() AS id').id;
        DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?,?)', [mid, f.ben]);
        return mid;
      };
      const noEnd = ins('Spec Legacy No End', '09:00', '');
      const oneSided = ins('Spec Legacy Window', '13:00', '14:00');
      DB.run("INSERT INTO meeting_staff (meeting_id, person_id, start_time, end_time, line_cost) VALUES (?,?, '13:30', '', 11)", [oneSided, f.stan]);
      const negative = ins('Spec Legacy Negative', '15:00', '16:00');
      DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id, amount, line_cost) VALUES (?,?,-5,0)', [negative, f.prep]);
      return { noEnd, oneSided, negative };
    }, F);
    const snap = async (id) => { const m = await meeting(id); delete m.updated_at; return { m, l: await lines(id) }; };

    // A start with no end: nothing is listed under the breakdown; a title change saves; only the title moved.
    await openEditFromProject(F.live, ids.noEnd);
    assert.equal(await text(`${T} #bke-bom-problems`), '', 'an untouched old booking shows no problem');
    const noEndBefore = await snap(ids.noEnd);
    await page.fill(`${T} #bke-title`, 'Spec Legacy No End (renamed)');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');
    const noEndAfter = await snap(ids.noEnd);
    assert.deepEqual(noEndAfter.m, Object.assign({}, noEndBefore.m, { title: 'Spec Legacy No End (renamed)' }), 'nothing but the title moved');
    assert.deepEqual(noEndAfter.l, noEndBefore.l);
    // Touching the times without fixing them is refused, with the field marked and nothing stored.
    await openEditFromProject(F.live, ids.noEnd);
    await page.fill(`${T} #bke-start`, '09:30');
    assert.equal(await text(`${T} #bke-bom-problems`), 'Give both a start and an end time, or neither', 'the problem appears as soon as the times are touched');
    await save('bke');
    assert.equal(await lastToast(), 'Give both a start and an end time, or neither');
    assert.equal(await invalid(`${T} #bke-end`), true);
    assert.equal((await meeting(ids.noEnd)).start_time, '09:00', 'nothing saved');
    await page.fill(`${T} #bke-end`, '10:00');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');

    // A staff window with one end.
    await openEditFromProject(F.live, ids.oneSided);
    assert.equal(await text(`${T} #bke-bom-problems`), '');
    const windowBefore = await snap(ids.oneSided);
    await page.fill(`${T} #bke-act`, 'Next steps edited');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');
    const windowAfter = await snap(ids.oneSided);
    assert.deepEqual(windowAfter.m, Object.assign({}, windowBefore.m, { actions: 'Next steps edited' }));
    assert.deepEqual(windowAfter.l, windowBefore.l, 'the one-sided window and its charge are as they were');
    await openEditFromProject(F.live, ids.oneSided);
    await page.fill(`${T} .bom-staff-start[data-id="${F.stan}"]`, '13:20');
    await save('bke');
    assert.equal(await lastToast(), "Stan Staff's billing window needs both a start and an end time, or neither to bill the whole booking");
    assert.equal(await invalid(`${T} .bom-staff-end[data-id="${F.stan}"]`), true);

    // A negative amount: the total shows (no refusal in its place); a title change saves; changing the amount is refused.
    await openEditFromProject(F.live, ids.negative);
    assert.equal(await liveTotal('bke'), '$77.50', 'the saved total, not a refusal');
    const negBefore = await snap(ids.negative);
    await page.fill(`${T} #bke-title`, 'Spec Legacy Negative (renamed)');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');
    const negAfter = await snap(ids.negative);
    assert.deepEqual(negAfter.m, Object.assign({}, negBefore.m, { title: 'Spec Legacy Negative (renamed)' }));
    assert.deepEqual(negAfter.l, negBefore.l, 'the -5 is still stored');
    await openEditFromProject(F.live, ids.negative);
    await page.fill(`${T} .bom-amount[data-id="${F.prep}"]`, '-6');
    assert.equal(await text(`${T} #bke-bom-summary`), 'Amount for Spec Prep cannot be negative');
    await save('bke');
    assert.equal(await lastToast(), 'Amount for Spec Prep cannot be negative');
    assert.equal(await invalid(`${T} .bom-amount[data-id="${F.prep}"]`), true);
    await page.fill(`${T} .bom-amount[data-id="${F.prep}"]`, '2');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');
    assert.equal((await lines(ids.negative)).inst[0].amount, 2);
  });

  test('upgrade check: every booking the demo carries opens in Edit Booking and saves a one-word change to its title, with no refusal and no other change', async () => {
    assert.ok(F.demoBookings.length >= 10, 'the demo has its bookings');
    const refused = [];
    for (const id of F.demoBookings) {
      const before = await page.evaluate((i) => { const m = DB.row('SELECT * FROM meetings WHERE id=?', [i]); delete m.updated_at; return { m, inst: DB.rows('SELECT * FROM meeting_instruments WHERE meeting_id=? ORDER BY instrument_id', [i]), staff: DB.rows('SELECT * FROM meeting_staff WHERE meeting_id=? ORDER BY person_id', [i]), people: DB.rows('SELECT person_id FROM meeting_people WHERE meeting_id=? ORDER BY person_id', [i]) }; }, id);
      await page.evaluate((i) => {
        UI.closeAllModals();
        const b = document.createElement('button');
        b.dataset.act = 'edit-booking'; b.dataset.id = String(i);
        document.body.appendChild(b); b.click(); b.remove();
      }, id);
      await page.waitForSelector(`${T} #bke-title`);
      const title = before.m.title + ' ok';
      await page.fill(`${T} #bke-title`, title);
      await save('bke');
      await page.waitForTimeout(60);
      // A question (an instrument marked Down, an archived project) is not a refusal: say yes.
      if (await page.locator(`${T} .foot [data-act="yes"]`).count()) await answer('yes');
      const toast = await lastToast();
      const after = await page.evaluate((i) => { const m = DB.row('SELECT * FROM meetings WHERE id=?', [i]); delete m.updated_at; return { m, inst: DB.rows('SELECT * FROM meeting_instruments WHERE meeting_id=? ORDER BY instrument_id', [i]), staff: DB.rows('SELECT * FROM meeting_staff WHERE meeting_id=? ORDER BY person_id', [i]), people: DB.rows('SELECT person_id FROM meeting_people WHERE meeting_id=? ORDER BY person_id', [i]) }; }, id);
      if (toast !== 'Booking updated') { refused.push(`#${id} "${before.m.title}": ${toast}`); continue; }
      // title (trimmed, one line) is the only column that moved: every money column and line is as it was
      assert.deepEqual(after, Object.assign({}, before, { m: Object.assign({}, before.m, { title: title.trim() }) }), `#${id}: only the title moved`);
    }
    assert.deepEqual(refused, []);
    await page.evaluate(() => UI.closeAllModals());
  });

  /* ------------------------------ Started bookings (B17) and stored dates ------------------------------ */

  test('Edit Booking: a booking that has started shows the Admin Mode hint (not with Admin Mode, not for one that has not started); the command still refuses lowering it or moving it forward', async () => {
    const started = await make({ title: 'Spec Started', date: await day(-4), start: '04:00', end: '05:00', projectId: F.live, attendeeIds: [F.ben], instruments: [{ id: F.scope, amount: 0 }] });
    const future = await make({ title: 'Spec Not Started', date: await day(70), start: '04:00', end: '05:00', projectId: F.live, attendeeIds: [F.ben], instruments: [{ id: F.scope, amount: 0 }] });
    const hint = `${T} #bke-admin-hint`;
    // The hint is bookings.price's `started` answer — the dialog keeps no second copy of the rule.
    const startedAnswer = (id) => page.evaluate((i) => Commands.run('bookings.price', { id: i }, { actor: 'ui' }).data.started, id);
    assert.deepEqual([await startedAnswer(started), await startedAnswer(future)], [true, false]);
    await openEditFromProject(F.live, future);
    assert.equal(await page.locator(hint).count(), 0, 'not started: nothing to say');

    await openEditFromProject(F.live, started);
    assert.equal(await text(hint), 'This booking has started. Lowering its charge, or moving it to a time that has not started yet, needs Admin Mode.');
    assert.equal(await page.locator(hint).count(), 1, 'shown once');
    // What it says follows what the command answers for the stored booking, not what is typed into the form.
    await page.fill(`${T} #bke-date`, await day(5));
    assert.equal(await startedAnswer(started), true);
    await page.fill(`${T} #bke-date`, await day(-4));
    const before = await meeting(started);
    // Lowering the charge (one hour of the scope, cut to half an hour).
    await page.fill(`${T} #bke-end`, '04:30');
    await save('bke');
    assert.equal(await lastToast(), 'Only Admin Mode can lower the charge of a booking that has already started. Turn on Admin Mode with the switch in the top bar.');
    assert.equal(await modalCount(), 1, 'the dialog stays open');
    assert.deepEqual(await meeting(started), before, 'nothing stored');
    // Moving it to a day that has not arrived.
    await page.fill(`${T} #bke-end`, '05:00');
    await page.fill(`${T} #bke-date`, await day(5));
    await save('bke');
    assert.equal(await lastToast(), 'Only Admin Mode can move a booking that has already started to a time that has not started yet. Turn on Admin Mode with the switch in the top bar.');
    assert.equal(await modalCount(), 1);
    assert.deepEqual(await meeting(started), before, 'nothing stored');
    // An unrelated edit is not blocked.
    await page.fill(`${T} #bke-date`, await day(-4));
    await page.fill(`${T} #bke-title`, 'Spec Started, renamed');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');

    await admin(true);
    await openEditFromProject(F.live, started);
    assert.equal(await page.locator(hint).count(), 0, 'with Admin Mode on there is nothing to say');
    // These two must not hold the scope's slots for the tests that follow.
    await page.evaluate((x) => x.forEach((i) => {
      ['meeting_people', 'meeting_instruments', 'meeting_staff'].forEach((t) => DB.run(`DELETE FROM ${t} WHERE meeting_id=?`, [i]));
      DB.run('DELETE FROM meetings WHERE id=?', [i]);
    }), [started, future]);
  });

  test('Edit Booking: a date stored as 2026/11/05 is not overwritten by an edit of the title; a blank one still asks for a date; a shown date that is cleared is refused', async () => {
    const ids = await page.evaluate((f) => {
      const ins = (title, date) => {
        DB.run("INSERT INTO meetings (project_id, title, date, start_time, end_time, attendees) VALUES (?,?,?,?,?, 'Ben Bench')", [f.live, title, date, '', '']);
        const mid = DB.row('SELECT last_insert_rowid() AS id').id;
        DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?,?)', [mid, f.ben]);
        return mid;
      };
      return { odd: ins('Spec Odd Date', '2026/11/05'), blank: ins('Spec Blank Date', '') };
    }, F);
    await openEditFromProject(F.live, ids.odd);
    assert.equal(await page.inputValue(`${T} #bke-date`), '');
    await page.fill(`${T} #bke-title`, 'Spec Odd Date, renamed');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');
    const m = await meeting(ids.odd);
    assert.deepEqual([m.title, m.date], ['Spec Odd Date, renamed', '2026/11/05']);

    await openEditFromProject(F.live, ids.blank);
    await page.fill(`${T} #bke-title`, 'Spec Blank Date, renamed');
    await save('bke');
    assert.equal(await lastToast(), 'Date is required', 'a blank stored date is still asked for');
    assert.equal(await invalid(`${T} #bke-date`), true);
    assert.equal((await meeting(ids.blank)).title, 'Spec Blank Date');

    await page.fill(`${T} #bke-date`, await day(80));
    await page.fill(`${T} #bke-date`, '');
    await save('bke');
    assert.equal(await lastToast(), 'Date is required', 'a date the person cleared is refused');
  });

  /* ------------------------------ Admin Mode: discounts ------------------------------ */

  test('Admin Mode: a manual discount is priced live and stored; the edit dialog then shows it (LB-01) and an untouched save keeps it', async () => {
    await admin(true);
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Manual Discount');
    await page.fill(`${T} #bk-date`, await day(65));
    await page.fill(`${T} #bk-start`, '09:00');
    await page.fill(`${T} #bk-end`, '10:00');
    await pick('inst', F.scope);
    await page.fill(`${T} #bk-discount`, '25');
    assert.match(await text(`${T} #bk-bom-summary`), /Manual discount \(25%\)\s*−\$50\.00/);
    const shown = await liveTotal('bk');
    await save('bk');
    const m = await meetingByTitle('Spec Manual Discount');
    assert.deepEqual([m.discount_pct, await money(m.total_cost)], [25, shown]);

    // Out of range is refused, never clamped.
    await page.evaluate((id) => { document.body.insertAdjacentHTML('beforeend', `<button id="spec-open" data-act="edit-booking" data-id="${id}"></button>`); document.getElementById('spec-open').click(); document.getElementById('spec-open').remove(); }, m.id);
    await page.waitForSelector(`${T} #bke-discount`);
    assert.equal(await page.inputValue(`${T} #bke-discount`), '25', 'LB-01: the stored discount is shown, not 0');
    await page.fill(`${T} #bke-discount`, '150');
    await save('bke');
    assert.equal(await lastToast(), 'Manual discount must be between 0 and 100');
    assert.equal(await invalid(`${T} #bke-discount`), true);
    await page.evaluate(() => UI.closeAllModals());

    // Outside Admin Mode there is no discount input, and an unrelated edit keeps the 25%.
    await admin(false);
    await page.evaluate((id) => { document.body.insertAdjacentHTML('beforeend', `<button id="spec-open" data-act="edit-booking" data-id="${id}"></button>`); document.getElementById('spec-open').click(); document.getElementById('spec-open').remove(); }, m.id);
    await page.waitForSelector(`${T} #bke-title`);
    assert.equal(await page.$(`${T} #bke-discount`), null);
    assert.equal(await page.$(`${T} [data-act="bom-group-revoke"], ${T} [data-act="bom-group-apply"]`), null);
    await page.fill(`${T} #bke-title`, 'Spec Manual Discount (renamed)');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');
    assert.equal((await meeting(m.id)).discount_pct, 25);
  });

  test('Admin Mode: Revoke "Just This Booking", then Apply on the edit; "Apply to Future Too" also zeroes the lab\'s standing discount', async () => {
    await admin(true);
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Revoked');
    await page.fill(`${T} #bk-date`, await day(66));
    await page.fill(`${T} #bk-start`, '09:00');
    await page.fill(`${T} #bk-end`, '10:00');
    await page.selectOption(`${T} #bk-group`, 'Spec Lab');
    await pick('inst', F.scope);
    assert.match(await text(`${T} #bk-bom-summary`), /Group discount \(Spec Lab, 10%\)\s*Revoke\s*−\$20\.00/);
    await page.click(`${T} [data-act="bom-group-revoke"]`);
    assert.deepEqual((await confirmShown()).buttons.map((b) => [b.text, b.danger]), [['Cancel', false], ['Just This Booking', false], ['Apply to Future Too', true]]);
    await answer('once');
    assert.equal(await lastToast(), 'Discount removed for this booking');
    assert.match(await text(`${T} #bk-bom-summary`), /Group discount \(Spec Lab, 0%\)\s*Apply\s*−\$0\.00/);
    const shown = await liveTotal('bk');
    await save('bk');
    const m = await meetingByTitle('Spec Revoked');
    assert.deepEqual([m.group_org, m.group_discount_pct, await money(m.total_cost)], ['Spec Lab', 0, shown]);
    assert.equal(await page.evaluate(() => DB.getGroupDiscount('Spec Lab')), 10, 'the lab keeps its standing discount');

    await page.evaluate((id) => { document.body.insertAdjacentHTML('beforeend', `<button id="spec-open" data-act="edit-booking" data-id="${id}"></button>`); document.getElementById('spec-open').click(); document.getElementById('spec-open').remove(); }, m.id);
    await page.waitForSelector(`${T} [data-act="bom-group-apply"]`);
    await page.click(`${T} [data-act="bom-group-apply"]`);
    assert.match(await text(`${T} #bke-bom-summary`), /Group discount \(Spec Lab, 10%\)\s*Revoke/);
    await save('bke');
    assert.equal((await meeting(m.id)).group_discount_pct, 10);

    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Revoked Future');
    await page.fill(`${T} #bk-date`, await day(66));
    await page.fill(`${T} #bk-start`, '11:00');
    await page.fill(`${T} #bk-end`, '12:00');
    await page.selectOption(`${T} #bk-group`, 'Future Spec Lab');
    await pick('inst', F.scope);
    await page.click(`${T} [data-act="bom-group-revoke"]`);
    await answer('future');
    assert.equal(await page.evaluate(() => DB.getGroupDiscount('Future Spec Lab')), 0);
    await save('bk');
    assert.equal((await meetingByTitle('Spec Revoked Future')).group_discount_pct, 0);
  });

  test('"Apply to Future Too" with Admin Mode switched off meanwhile is refused: the lab keeps its standing discount and the dialog is left as it was', async () => {
    await page.evaluate(() => { DB.setGroupDiscount('Refused Spec Lab', 30); DB.addVocab('ORG', 'Refused Spec Lab'); });
    await admin(true);
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Refused Future');
    await page.fill(`${T} #bk-date`, await day(67));
    await page.fill(`${T} #bk-start`, '13:00');
    await page.fill(`${T} #bk-end`, '14:00');
    await page.selectOption(`${T} #bk-group`, 'Refused Spec Lab');
    await pick('inst', F.scope);
    const before = await text(`${T} #bk-bom-summary`);
    assert.match(before, /Group discount \(Refused Spec Lab, 30%\)\s*Revoke/);
    await page.click(`${T} [data-act="bom-group-revoke"]`);
    await admin(false);                                          // the person (or anything else) switches it off while the question is open
    await answer('future');
    assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to change a lab\u2019s standing discount.');
    assert.equal(await page.evaluate(() => DB.getGroupDiscount('Refused Spec Lab')), 30, 'the lab keeps its standing discount');
    assert.equal(await page.evaluate(() => document.querySelector('.modal')._bom.groupDiscount === 'revoke'), false, 'the dialog was not marked as having its discount revoked');
    assert.equal(await text(`${T} #bk-bom-summary`), before, 'and the totals were not redrawn without the discount');
    await admin(true);
    await page.evaluate(() => UI.closeAllModals());
    await admin(false);
  });

  /* ------------------------------ Cancel, delete, reinstate ------------------------------ */

  test('cancel before the start time: the question names the booking once, Keep Booking leaves it, Cancel Booking drops the charge; the list then offers only Reinstate', async () => {
    const id = await make({ title: "Spec O'Cancel <b>", date: await day(70), start: '04:00', end: '05:00', projectId: F.live, attendeeIds: [F.ben], instruments: [{ id: F.scope }] });
    const total = await money((await meeting(id)).total_cost);
    await openProject(F.live);
    await page.click(`.meeting-box [data-act="meeting-cancel"][data-id="${id}"]`);
    const c = await confirmShown();
    assert.equal(c.title, 'Cancel Booking');
    assert.equal(c.body, `Cancel "Spec O'Cancel <b>"? It hasn't started yet, so its ${total} charge is dropped from Project Costs. The booking stays logged with its line items, and its instrument and staff time is freed up for other bookings.`);
    assert.deepEqual(c.buttons, [{ act: 'no', text: 'Keep Booking', danger: false }, { act: 'yes', text: 'Cancel Booking', danger: false }]);
    await answer('no');
    assert.equal((await meeting(id)).is_cancelled, 0);
    await page.click(`.meeting-box [data-act="meeting-cancel"][data-id="${id}"]`);
    await answer('yes');
    assert.equal(await lastToast(), 'Booking cancelled');
    const m = await meeting(id);
    assert.deepEqual([m.is_cancelled, m.billing_retained], [1, 0]);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'bookings.cancel', entity_id: id });
    // G6: nothing offers cancelling it again.
    assert.equal(await page.$(`.meeting-box [data-act="meeting-cancel"][data-id="${id}"]`), null);
    assert.ok(await page.$(`.meeting-box [data-act="booking-reinstate"][data-id="${id}"]`));
  });

  test('cancel after the start time without Admin Mode: the charge stands, and the question says only Admin Mode can waive it', async () => {
    const id = await make({ title: 'Spec Late Cancel', date: await day(-3), start: '09:00', end: '10:00', projectId: F.live, attendeeIds: [F.ben], instruments: [{ id: F.scope }] });
    const total = await money((await meeting(id)).total_cost);
    await openProject(F.live);
    await page.click(`.meeting-box [data-act="meeting-cancel"][data-id="${id}"]`);
    assert.equal((await confirmShown()).body, `Cancel "Spec Late Cancel"? Its start time has passed, so the slot was held and its ${total} charge still counts toward Project Costs. Only Admin Mode can waive it. The booking stays logged with its line items, and its instrument and staff time is freed up for other bookings.`);
    await answer('yes');
    assert.equal(await lastToast(), 'Booking cancelled — charge kept');
    const m = await meeting(id);
    assert.deepEqual([m.is_cancelled, m.billing_retained], [1, 1]);
  });

  test('cancel after the start time in Admin Mode: keep or waive, with Keep Booking (red) backing out', async () => {
    await admin(true);
    const keep = await make({ title: 'Spec Admin Keep', date: await day(-4), start: '09:00', end: '10:00', projectId: F.live, attendeeIds: [F.ben], instruments: [{ id: F.scope }] });
    const waive = await make({ title: 'Spec Admin Waive', date: await day(-4), start: '11:00', end: '12:00', projectId: F.live, attendeeIds: [F.ben], instruments: [{ id: F.scope }] });
    const total = await money((await meeting(keep)).total_cost);
    await openProject(F.live);
    await page.click(`.meeting-box [data-act="meeting-cancel"][data-id="${keep}"]`);
    const c = await confirmShown();
    assert.equal(c.title, 'Cancel Booking');
    assert.equal(c.body, `"Spec Admin Keep" has already passed its start time, so the facility held that slot. The booking stays on the record either way — does its ${total} charge still count toward Project Costs?`);
    assert.deepEqual(c.buttons, [
      { act: 'cancel', text: 'Keep Booking', danger: true },
      { act: 'waive', text: 'Cancel & Waive Charge', danger: false },
      { act: 'keep', text: 'Cancel & Keep Charge', danger: false }
    ]);
    await answer('cancel');
    assert.equal((await meeting(keep)).is_cancelled, 0, 'Keep Booking backs out');
    await page.click(`.meeting-box [data-act="meeting-cancel"][data-id="${keep}"]`);
    await answer('keep');
    assert.equal(await lastToast(), 'Booking cancelled — charge kept');
    await page.click(`.meeting-box [data-act="meeting-cancel"][data-id="${waive}"]`);
    await answer('waive');
    assert.equal(await lastToast(), 'Booking cancelled');
    const k = await meeting(keep); const w = await meeting(waive);
    assert.deepEqual([k.is_cancelled, k.billing_retained, w.is_cancelled, w.billing_retained], [1, 1, 1, 0]);
  });

  test('an empty booking\'s Cancel Booking button asks to delete it (red Cancel); Cancel keeps it, Delete removes it and closes the dialog', async () => {
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, "Spec Empty O'Note <b>");
    await page.fill(`${T} #bk-date`, await day(0));
    await page.selectOption(`${T} #bk-project`, String(F.live));
    await save('bk');
    const m = await meetingByTitle("Spec Empty O'Note <b>");
    await openEditFromProject(F.live, m.id);
    await page.click(`${T} [data-act="booking-del"]`);
    const c = await confirmShown();
    assert.equal(c.title, 'Delete Booking');
    assert.equal(c.body, '"Spec Empty O\'Note <b>" has no attendees, instruments, staff or cost recorded against it, so there\'s no record to keep. Delete permanently?');
    assert.deepEqual(c.buttons, [{ act: 'no', text: 'Cancel', danger: true }, { act: 'yes', text: 'Delete', danger: false }]);
    await answer('no');
    assert.equal(await modalCount(), 1, 'the edit dialog is still open');
    assert.ok(await meeting(m.id));
    await page.click(`${T} [data-act="booking-del"]`);
    await answer('yes');
    assert.equal(await lastToast(), 'Booking deleted');
    assert.equal(await modalCount(), 0, 'the edit dialog closed itself');
    assert.equal(await meeting(m.id), null);
    assert.equal(await page.evaluate((id) => DB.row("SELECT input FROM change_log WHERE command='bookings.cancel' AND entity_id=? ORDER BY id DESC LIMIT 1", [id]).input, m.id), '', 'what was typed into a deleted booking is not kept in the log');
  });

  test('reinstate from the list; and reinstate refused when the slot has since been taken', async () => {
    const d = await day(71);
    const a = await make({ title: 'Spec Reinstate Me', date: d, start: '09:00', end: '10:00', projectId: F.live, attendeeIds: [F.ben], instruments: [{ id: F.scope }] });
    await page.evaluate((id) => DB.setBookingCancelled(id, true, false), a);
    await openProject(F.live);
    await page.click(`.meeting-box [data-act="booking-reinstate"][data-id="${a}"]`);
    assert.equal(await lastToast(), 'Booking reinstated');
    assert.equal((await meeting(a)).is_cancelled, 0);
    assert.ok(await page.$(`.meeting-box [data-act="meeting-cancel"][data-id="${a}"]`), 'the list offers Cancel again');

    await page.evaluate((id) => DB.setBookingCancelled(id, true, false), a);
    await make({ title: "Spec O'Taker <b>", date: d, start: '09:30', end: '10:30', projectId: F.live, instruments: [{ id: F.scope }] });
    await openProject(F.live);
    await page.click(`.meeting-box [data-act="booking-reinstate"][data-id="${a}"]`);
    assert.equal(await lastToast(), 'Cannot reinstate — Spec Scope is already booked 09:30–10:30 on "Spec O\'Taker <b>"');
    assert.equal((await meeting(a)).is_cancelled, 1);
  });

  test('B11: a cancelled booking\'s form is locked for money, everything else still saves, and Reinstate in the dialog unlocks it', async () => {
    await admin(true);
    const id = await make({
      title: 'Spec Locked', date: await day(72), start: '09:00', end: '10:00', projectId: F.live, groupOrg: 'Spec Lab', category: 'consult',
      attendeeIds: [F.ben], instruments: [{ id: F.scope }, { id: F.prep, amount: 2 }], staff: [{ id: F.stan, start: '09:00', end: '09:30' }]
    });
    await page.evaluate((i) => DB.setBookingCancelled(i, true, true), id);
    const before = await meeting(id); const beforeLines = await lines(id);
    await openEditFromProject(F.live, id);
    assert.equal(await text(`${T} #bke-locked-hint`), 'This booking is cancelled. Reinstate it to change its times, instruments, staff or billing.');
    const state = await page.evaluate((s) => {
      const q = (x) => document.querySelector(s + ' ' + x);
      return {
        disabled: ['#bke-start', '#bke-end', '#bke-category', '#bke-group', '#bke-discount', '.token-picker[data-kind="inst"] .token-select', '.token-picker[data-kind="staff"] .token-select', '.bom-amount', '.bom-staff-start', '.bom-staff-end'].map((x) => q(x).disabled),
        removable: document.querySelectorAll(s + ' .token-picker[data-kind="inst"] .token-x, ' + s + ' .token-picker[data-kind="staff"] .token-x').length,
        attendeeRemovable: document.querySelectorAll(s + ' .token-picker[data-kind="owner"] .token-x').length,
        open: ['#bke-title', '#bke-date', '#bke-project', '#bke-grant', '#bke-act'].map((x) => q(x).disabled),
        revoke: !!q('[data-act="bom-group-revoke"]') || !!q('[data-act="bom-group-apply"]'),
        footer: [...document.querySelectorAll(s + ' .foot [data-act]')].map((b) => b.dataset.act)
      };
    }, T);
    assert.deepEqual(state.disabled, Array(10).fill(true));
    assert.equal(state.removable, 0, 'no instrument or staff badge can be removed');
    assert.equal(state.attendeeRemovable, 1, 'attendees stay editable');
    assert.deepEqual(state.open, [false, false, false, false, false]);
    assert.equal(state.revoke, false);
    assert.ok(state.footer.includes('booking-reinstate') && !state.footer.includes('booking-del'), 'G6: only Reinstate is offered');
    assert.equal(await liveTotal('bke'), await money(before.total_cost), 'the saved total is shown');

    await page.fill(`${T} #bke-title`, 'Spec Locked (annotated)');
    await page.fill(`${T} #bke-date`, await day(73));
    await page.fill(`${T} #bke-act`, 'Client was ill');
    await setNote('bke', 'Rebook next month');
    await page.fill(`${T} .tag-picker[data-for="bke-tags"] .tag-search`, 'spec-cancelled');
    await page.press(`${T} .tag-picker[data-for="bke-tags"] .tag-search`, 'Enter');
    await page.check(`${T} #bke-all-labs`);
    await pick('owner', F.otto);
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');
    const after = await meeting(id);
    assert.deepEqual([after.title, after.date, after.actions, after.note, after.tags], ['Spec Locked (annotated)', await day(73), 'Client was ill', 'Rebook next month', 'spec-cancelled']);
    for (const k of ['start_time', 'end_time', 'group_org', 'group_discount_pct', 'discount_pct', 'category', 'subtotal', 'total_before_tax', 'total_cost', 'is_cancelled', 'billing_retained']) {
      assert.equal(after[k], before[k], k + ' is locked');
    }
    const afterLines = await lines(id);
    assert.deepEqual([afterLines.inst, afterLines.staff], [beforeLines.inst, beforeLines.staff]);
    assert.deepEqual(afterLines.people, [F.ben, F.otto].sort((a, b) => a - b));

    // Reinstate from inside the dialog: the form unlocks in place.
    await openEditFromProject(F.live, id);
    await page.click(`${T} [data-act="booking-reinstate"]`);
    assert.equal(await lastToast(), 'Booking reinstated');
    assert.equal(await page.$(`${T} #bke-locked-hint`), null);
    assert.deepEqual(await page.evaluate((s) => ['#bke-start', '#bke-category', '.token-picker[data-kind="inst"] .token-select', '.bom-amount'].map((x) => document.querySelector(s + ' ' + x).disabled), T), [false, false, false, false]);
    assert.ok(await page.$(`${T} .foot [data-act="booking-del"]`));
    await page.fill(`${T} #bke-end`, '10:30');
    await save('bke');
    assert.equal((await meeting(id)).end_time, '10:30');
  });

  /* ------------------------------ Every screen that opens a booking ------------------------------ */

  test('entry points: calendar booking click, week-view hour slot, timeline instrument slot', async () => {
    const today = await day(0);
    const id = await make({ title: 'Spec Calendar Chip', date: today, start: '06:00', end: '06:30' });
    await page.evaluate(() => App.route('calendar'));
    await clickEl(`.cal-grid [data-act="edit-booking"][data-id="${id}"]`);
    await page.waitForSelector(`${T} #bke-title`);
    assert.equal(await page.inputValue(`${T} #bke-title`), 'Spec Calendar Chip');
    await page.evaluate(() => UI.closeAllModals());

    await page.click('[data-act="cal-mode"][data-mode="week"]');
    try {
      await clickEl(`.cal-hour-slot[data-date="${today}"][data-start="20:00"]`);
      await page.waitForSelector(`${T} #bk-title`);
      assert.deepEqual([await page.inputValue(`${T} #bk-date`), await page.inputValue(`${T} #bk-start`), await page.inputValue(`${T} #bk-end`)], [today, '20:00', '21:00']);
      await page.fill(`${T} #bk-title`, 'Spec Week Slot');
      await save('bk');
      const m = await meetingByTitle('Spec Week Slot');
      assert.deepEqual([m.date, m.start_time, m.end_time], [today, '20:00', '21:00']);

      await page.click('[data-act="cal-mode"][data-mode="timeline"]');
      await clickEl(`.cal-tl-hour-slot[data-inst="${F.later}"][data-date="${today}"][data-start="21:00"]`);
      await page.waitForSelector(`${T} #bk-title`);
      const badges = await page.evaluate((s) => [...document.querySelectorAll(s + ' .token-picker[data-kind="inst"] .token')].map((t) => Number(t.dataset.id)), T);
      assert.deepEqual(badges, [F.later]);
      await page.fill(`${T} #bk-title`, 'Spec Timeline Slot');
      const shown = await liveTotal('bk');
      await save('bk');
      const t = await meetingByTitle('Spec Timeline Slot');
      assert.equal(await money(t.total_cost), shown);
      assert.deepEqual((await lines(t.id)).inst.map((r) => r.instrument_id), [F.later]);
    } finally {
      await page.evaluate(() => UI.closeAllModals());
      await page.click('[data-act="cal-mode"][data-mode="month"]');
    }
  });

  test('entry points: Today\'s Agenda — edit and cancel from a dialog stacked on the agenda close only that dialog; Log Booking saves on top of it', async () => {
    const today = await day(0);
    const id = await make({ title: 'Spec Agenda Booking', date: today, start: '07:00', end: '07:30', attendeeIds: [F.ben] });
    await page.evaluate(() => App.route('calendar'));
    await page.click('[data-act="open-today-modal"]');
    await page.click(`.modal-dim [data-act="edit-booking"][data-id="${id}"]`);
    await page.waitForSelector(`${T} #bke-title`);
    await page.fill(`${T} #bke-title`, 'Spec Agenda Booking (edited)');
    await save('bke');
    assert.equal((await meeting(id)).title, 'Spec Agenda Booking (edited)');
    assert.equal(await page.evaluate(() => document.querySelectorAll('.modal-dim').length), 1, 'the agenda is still open');

    await page.click(`.modal-dim [data-act="edit-booking"][data-id="${id}"]`);
    await page.waitForSelector(`${T} #bke-title`);
    await page.click(`${T} [data-act="booking-del"]`);
    await answer('yes');
    assert.equal((await meeting(id)).is_cancelled, 1);
    assert.equal(await page.evaluate(() => document.querySelectorAll('.modal-dim').length), 1, 'only the edit dialog closed');
    assert.match(await text('.modal-dim .modal'), /Today's Agenda/);

    await page.click('.modal-dim [data-act="add-meeting"]');
    await page.waitForSelector(`${T} #bk-title`);
    await page.fill(`${T} #bk-title`, 'Spec Agenda Logged');
    await save('bk');
    assert.ok(await meetingByTitle('Spec Agenda Logged'));
    assert.equal(await page.evaluate(() => document.querySelectorAll('.modal-dim').length), 1);
  });

  test('entry points: the dashboard\'s agenda row, Instrument Profile (New Booking and a booking row), Project Detail\'s Add Booking', async () => {
    const today = await day(0);
    const id = await make({ title: 'Spec Dashboard Row', date: today, start: '05:00', end: '05:30', instruments: [{ id: F.later }] });
    await page.evaluate(() => App.route('dashboard'));
    await page.click(`.milestone-quick-row[data-act="edit-booking"][data-id="${id}"]`);
    await page.waitForSelector(`${T} #bke-title`);
    assert.equal(await page.inputValue(`${T} #bke-title`), 'Spec Dashboard Row');
    await page.evaluate(() => UI.closeAllModals());

    // The profile lists the next 14 days.
    const future = await make({ title: 'Spec Profile Row', date: await day(10), start: '09:00', end: '10:00', instruments: [{ id: F.later }] });
    await page.evaluate((i) => { App.route('dashboard'); App.route('instrument', i); }, F.later);
    await page.waitForTimeout(200);
    await page.click(`tr[data-act="edit-booking"][data-id="${future}"]`);
    await page.waitForSelector(`${T} #bke-title`);
    assert.equal(await page.inputValue(`${T} #bke-title`), 'Spec Profile Row');
    await page.evaluate(() => UI.closeAllModals());
    await page.click(`[data-act="new-booking"][data-inst="${F.later}"]`);
    await page.waitForSelector(`${T} #bk-title`);
    assert.equal(await page.inputValue(`${T} #bk-project`), '', 'no stray project from the instrument route');
    assert.deepEqual(await page.evaluate((s) => [...document.querySelectorAll(s + ' .token-picker[data-kind="inst"] .token')].map((t) => Number(t.dataset.id)), T), [F.later]);
    await page.fill(`${T} #bk-title`, 'Spec From Profile');
    await page.fill(`${T} #bk-date`, await day(81));
    await page.fill(`${T} #bk-start`, '09:00');
    await page.fill(`${T} #bk-end`, '10:00');
    await save('bk');
    const p = await meetingByTitle('Spec From Profile');
    assert.deepEqual([p.project_id, (await lines(p.id)).inst.map((r) => r.instrument_id)], [null, [F.later]]);

    await openProject(F.live);
    await page.click('[data-act="add-meeting"]');
    await page.waitForSelector(`${T} #bk-title`);
    assert.deepEqual([await page.inputValue(`${T} #bk-project`), await page.inputValue(`${T} #bk-group`)], [String(F.live), 'Spec Lab']);
    await page.fill(`${T} #bk-title`, 'Spec From Project');
    await save('bk');
    const q = await meetingByTitle('Spec From Project');
    assert.deepEqual([q.project_id, q.group_org, q.group_discount_pct], [F.live, 'Spec Lab', 10]);
    assert.ok(await page.$(`.meeting-box [data-act="edit-booking"][data-id="${q.id}"]`), 'the project screen re-rendered with it');
  });

  /* ------------------------------ third round: the dialogs say what a save will say ------------------------------ */

  test('a repeat whose third date clashes: the advisory shows the clash before Save, and Save refuses with the same sentence', async () => {
    const d = await day(200); const third = await day(214); const until = await day(228);
    await make({ title: "Spec O'Series <b>", date: third, start: '09:00', end: '10:00', instruments: [{ id: F.scope }] });
    const before = await count('meetings');
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Series Clash');
    await page.fill(`${T} #bk-date`, d);
    await page.fill(`${T} #bk-start`, '09:30');
    await page.fill(`${T} #bk-end`, '10:30');
    await pick('inst', F.scope);
    assert.equal(await text(`${T} #bk-conflicts`), 'No conflicts with existing bookings.', 'the first date alone is free');
    await page.fill(`${T} #bk-repeat-weeks`, '1');
    await page.fill(`${T} #bk-repeat-until`, until);
    const words = `Conflicts on 1 date(s) — ${third}: Spec Scope is already booked 09:00–10:00 on "Spec O'Series <b>"`;
    assert.equal(await text(`${T} #bk-conflicts`), words, 'the clash on occurrence 3 is shown before Save');
    await save('bk');
    assert.equal(await lastToast(), words, 'and Save refuses with the same sentence');
    assert.equal(await modalCount(), 1);
    assert.equal(await count('meetings'), before);
    // Shorten the series so it stops before the clash: the advisory clears and it saves.
    await page.fill(`${T} #bk-repeat-until`, await day(207));
    assert.equal(await text(`${T} #bk-conflicts`), 'No conflicts with existing bookings.');
    await save('bk');
    assert.equal(await lastToast(), '2 bookings created');
  });

  test('a repeat that cannot be created is advised in the words Save refuses with', async () => {
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Forever Advice');
    await page.fill(`${T} #bk-date`, '2027-01-04');
    await page.fill(`${T} #bk-start`, '09:00');
    await page.fill(`${T} #bk-end`, '10:00');
    await page.fill(`${T} #bk-repeat-until`, '2031-01-01');
    const words = 'That repeat schedule would create 209 bookings — the max is 52. Choose a shorter "until" date.';
    assert.match(await text(`${T} #bk-conflicts`), new RegExp(words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await save('bk');
    assert.equal(await lastToast(), words);
  });

  test('an edit sends the note only when the person changed it: a legacy plain-text note survives an edit of the title byte for byte', async () => {
    const legacy = 'a < b & c\nsecond line after it';
    const id = await page.evaluate(([pid, n]) => {
      DB.run("INSERT INTO meetings (project_id, title, date, note) VALUES (?, 'Spec Legacy Note', '2026-01-05', ?)", [pid, n]);
      return DB.row('SELECT last_insert_rowid() AS id').id;
    }, [F.live, legacy]);
    await openEditFromProject(F.live, id);
    await page.fill(`${T} #bke-title`, 'Spec Legacy Note (renamed)');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');
    const after = await meeting(id);
    assert.equal(after.title, 'Spec Legacy Note (renamed)');
    assert.equal(after.note, legacy, 'not rewritten as a &lt; b &amp; c');
    // Shown on the project screen as the person wrote it.
    assert.match(await page.textContent(`.meeting-box:has-text("Spec Legacy Note (renamed)")`), /a < b & c/);
  });

  test('an edit that changes the note stores the edited note, sanitised; a formatted note still round-trips', async () => {
    const formatted = '<ul><li>Bring <b>samples</b> on ice</li></ul><div>Second line</div>';
    const id = await make({ title: 'Spec Formatted Note', date: await day(61), projectId: F.live, note: formatted });
    const stored = (await meeting(id)).note;
    assert.match(stored, /<ul><li>Bring <b>samples<\/b> on ice<\/li><\/ul>/);
    // An unrelated edit keeps the formatted note exactly.
    await openEditFromProject(F.live, id);
    await page.fill(`${T} #bke-title`, 'Spec Formatted Note 2');
    await save('bke');
    assert.equal((await meeting(id)).note, stored);
    // Editing the note itself stores what was typed, through the sanitiser.
    await openEditFromProject(F.live, id);
    await setNote('bke', '<p onclick="window.__pwned=1">Edited</p><script>window.__pwned=2</script><b>kept</b> a < b');
    await save('bke');
    const edited = (await meeting(id)).note;
    assert.notEqual(edited, stored);
    assert.doesNotMatch(edited, /script|onclick|pwned/i);
    assert.match(edited, /Edited/);
    assert.match(edited, /<b>kept<\/b>/);
    assert.match(edited, /a &lt; b/, 'what was typed is stored escaped, once');
    // A note emptied by the person is stored empty.
    await openEditFromProject(F.live, id);
    await setNote('bke', '');
    await save('bke');
    assert.equal((await meeting(id)).note, '');
  });

  test('a kept (frozen) price shows each line\'s saved amount and the saved total after a rate changed elsewhere; the rate cells stay dashes', async () => {
    const id = await make({
      title: 'Spec Kept Lines', date: await day(62), start: '09:00', end: '11:00', projectId: F.live, groupOrg: 'Spec Lab',
      instruments: [{ id: F.scope }, { id: F.prep, amount: 3 }], staff: [{ id: F.stan }, { id: F.sue, start: '09:00', end: '10:00' }]
    });
    const stored = await lines(id); const m = await meeting(id);
    await page.evaluate((f) => { DB.run('UPDATE instruments SET cost=999 WHERE id=?', [f.scope]); DB.run('UPDATE instruments SET cost=77 WHERE id=?', [f.prep]); DB.run('UPDATE people SET rate=500 WHERE id=?', [f.sue]); }, F);
    try {
      await openEditFromProject(F.live, id);
      assert.equal(await liveTotal('bke'), await money(m.total_cost));
      assert.match(await text(`${T} #bke-bom-summary`), /would be kept/);
      for (const r of stored.inst) {
        assert.equal(await text(`${T} #bke-bom-instruments .bom-line[data-id="${r.instrument_id}"]`), await money(r.line_cost), `instrument ${r.instrument_id}: the saved amount`);
        assert.equal(await text(`${T} #bke-bom-instruments .bom-rate[data-id="${r.instrument_id}"]`), '—', 'today\'s rate is not shown as if it produced the saved line');
      }
      for (const r of stored.staff) {
        assert.equal(await text(`${T} #bke-bom-staff .bom-line[data-id="${r.person_id}"]`), await money(r.line_cost), `staff ${r.person_id}: the saved amount`);
        assert.equal(await text(`${T} #bke-bom-staff .bom-rate[data-id="${r.person_id}"]`), '—');
      }
      assert.equal(await page.inputValue(`${T} #bke-bom-instruments .bom-amount[data-id="${F.prep}"]`), '3');
      assert.equal(await page.inputValue(`${T} .bom-staff-start[data-id="${F.sue}"]`), '09:00');
      // Changing something priced re-prices: today's rates appear with today's lines.
      await page.fill(`${T} #bke-end`, '12:00');
      assert.equal(await text(`${T} #bke-bom-instruments .bom-rate[data-id="${F.scope}"]`), '$999.00/hr');
    } finally {
      await page.evaluate((f) => { DB.run('UPDATE instruments SET cost=200 WHERE id=?', [f.scope]); DB.run('UPDATE instruments SET cost=15 WHERE id=?', [f.prep]); DB.run('UPDATE people SET rate=60 WHERE id=?', [f.sue]); }, F);
    }
  });

  test('a start with no end is listed under the breakdown before Save — with the text Save refuses with — and a staff window problem too', async () => {
    const before = await count('meetings');
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Problems Listed');
    await page.fill(`${T} #bk-date`, await day(63));
    assert.equal(await text(`${T} #bk-bom-problems`), '', 'nothing to say yet');
    await page.fill(`${T} #bk-start`, '09:00');
    const noEnd = 'Give both a start and an end time, or neither';
    assert.equal(await text(`${T} #bk-bom-problems`), noEnd);
    assert.equal(await liveTotal('bk'), '$0.00', 'the half-filled form is still priced');
    await save('bk');
    assert.equal(await lastToast(), noEnd, 'Save says the same');
    await page.fill(`${T} #bk-end`, '10:00');
    assert.equal(await text(`${T} #bk-bom-problems`), '');
    await pick('staff', F.stan);
    await page.fill(`${T} .bom-staff-start[data-id="${F.stan}"]`, '09:15');
    const oneSided = "Stan Staff's billing window needs both a start and an end time, or neither to bill the whole booking";
    assert.equal(await text(`${T} #bk-bom-problems`), oneSided);
    await page.fill(`${T} .bom-staff-end[data-id="${F.stan}"]`, '10:30');
    assert.equal(await text(`${T} #bk-bom-problems`), "Stan Staff's billing window must lie inside the booking's 09:00–10:00");
    await save('bk');
    assert.equal(await lastToast(), "Stan Staff's billing window must lie inside the booking's 09:00–10:00");
    await page.fill(`${T} .bom-staff-end[data-id="${F.stan}"]`, '10:00');
    assert.equal(await text(`${T} #bk-bom-problems`), '');
    assert.equal(await count('meetings'), before);
  });

  test('a milestone status holding markup is printed as text on Today\'s Agenda and on Project Detail, and a category holding markup as text in its removal question', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const dialogs = [];
    const onDialog = (d) => { dialogs.push(d.message()); d.dismiss().catch(() => {}); };
    page.on('dialog', onDialog);
    try {
      const today = await day(0);
      await page.evaluate(([pid, st, d]) => {
        DB.run('INSERT INTO milestones (project_id, name, due_date, status) VALUES (?,?,?,?)', [pid, 'Spec Hostile Status', d, st]);
      }, [F.live, hostile, today]);
      // Today's Agenda.
      await page.evaluate(() => App.route('calendar'));
      await page.click('[data-act="open-today-modal"]');
      await page.waitForSelector('.modal[data-agenda="today"]');
      assert.equal(await page.evaluate(() => document.querySelectorAll('.modal[data-agenda="today"] img').length), 0, 'no element was injected');
      assert.match(await text('.modal[data-agenda="today"]'), /<img src=x onerror=alert\(1\)>/, 'shown as text');
      // Project Detail.
      await page.evaluate(() => UI.closeAllModals());
      await openProject(F.live);
      assert.equal(await page.evaluate(() => document.querySelectorAll('.ms img').length), 0);
      assert.match(await page.textContent('.ms:has-text("Spec Hostile Status")'), /<img src=x onerror=alert\(1\)>/);
      // A booking category that holds markup, in the question asked before it is removed.
      // Removing a category needs Admin Mode (owner's ruling A1); the dialogs of this file otherwise run without it.
      await page.evaluate((c) => { UI.storage.setItem('admin-mode', '1'); DB.addVocab('BOOKING_CATEGORY', c); App.route('settings'); }, hostile);
      await page.waitForSelector('[data-act="category-remove"]');
      await page.evaluate((c) => { document.querySelector(`[data-act="category-remove"][data-category="${CSS.escape(c)}"]`).click(); }, hostile);
      await page.waitForSelector(`${T} .modal .body`);
      assert.equal(await page.evaluate(() => document.querySelectorAll('.modal-dim:last-child img').length), 0);
      assert.match(await text(`${T} .modal .body`), /Remove "<img src=x onerror=alert\(1\)>" from the category list\?/);
      await page.waitForTimeout(300);
      assert.deepEqual(dialogs, [], 'no alert fired');
    } finally {
      page.off('dialog', onDialog);
      await page.evaluate((c) => { DB.run("DELETE FROM milestones WHERE name='Spec Hostile Status'"); DB.removeBookingCategory(c); }, hostile);
    }
  });

  test('the demo\'s own bookings open on their stored totals (frozen) and save unchanged', async () => {
    const rows = await page.evaluate(() => DB.rows("SELECT id FROM meetings WHERE title NOT LIKE 'Spec %' ORDER BY id LIMIT 31"));
    assert.ok(rows.length >= 20, 'the demo has bookings');
    for (const { id } of rows) {
      const before = await meeting(id); const beforeLines = await lines(id);
      await page.evaluate((i) => { UI.closeAllModals(); document.body.insertAdjacentHTML('beforeend', `<button id="spec-open" data-act="edit-booking" data-id="${i}"></button>`); document.getElementById('spec-open').click(); document.getElementById('spec-open').remove(); }, id);
      await page.waitForSelector(`${T} #bke-title`);
      assert.equal(await liveTotal('bke'), await money(before.total_cost), `demo booking ${id} shows its stored total`);
      await save('bke');
      // An upcoming booking on an instrument marked Maintenance or Down is asked about, as it
      // always was (B10); answering yes saves it unchanged.
      if (await page.evaluate(() => /Instrument Not Available/.test((document.querySelector('.modal-dim:last-child .head') || {}).textContent || ''))) await answer('yes');
      assert.equal(await lastToast(), 'Booking updated', `demo booking ${id} saves unchanged`);
      const after = await meeting(id);
      for (const k of ['subtotal', 'total_before_tax', 'total_cost', 'start_time', 'end_time', 'group_org', 'group_discount_pct', 'discount_pct', 'category']) {
        assert.equal(after[k], before[k], `demo booking ${id}: ${k}`);
      }
      assert.deepEqual(await lines(id), beforeLines, `demo booking ${id}: lines`);
    }
  });

  /* ---- Owner's ruling B18: a new tag typed without Admin Mode is a one-off tag ---- */
  const typeTag = async (prefix, tag) => {
    await page.fill(`${T} .tag-picker[data-for="${prefix}-tags"] .tag-search`, tag);
    await page.press(`${T} .tag-picker[data-for="${prefix}-tags"] .tag-search`, 'Enter');
  };
  const offered = (prefix) => page.evaluate(([s, p]) => {
    const search = document.querySelector(`${s} .tag-picker[data-for="${p}-tags"] .tag-search`);
    search.focus(); search.dispatchEvent(new Event('input'));
    return [...document.querySelectorAll(`${s} .tag-picker[data-for="${p}-tags"] .tag-option:not(.tag-create)`)].map((o) => o.dataset.tag);
  }, [T, prefix]);
  const oneOff = () => page.evaluate(() => DB.rows("SELECT value, one_off FROM vocab WHERE category='BOOKING_TAG' ORDER BY value").map((r) => [r.value, r.one_off]));
  // A booking made as a person WITHOUT Admin Mode would make it (a new tag is then one-off).
  const makeNoAdmin = (input) => page.evaluate((x) => {
    const r = Commands.run('bookings.create', x, { actor: 'ui', admin: false });
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.id;
  }, input);

  test('B18: without Admin Mode the form says a new tag stays on this booking; with it, that hint is gone', async () => {
    await openNewFromCalendar();
    assert.equal(await text(`${T} [data-tag-hint]`), 'A new tag you type here is kept on this booking only. Only Admin Mode can add a tag to the list.');
    await page.evaluate(() => UI.closeAllModals());
    await admin(true);
    await openNewFromCalendar();
    assert.equal(await page.evaluate((s) => !!document.querySelector(`${s} [data-tag-hint]`), T), false);
  });

  test('B18: a new tag saved without Admin Mode is one-off: the toast says so, no tag picker offers it, and the booking keeps it through an edit', async () => {
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec One-Off Session');
    await page.fill(`${T} #bk-date`, await day(60));
    await typeTag('bk', 'one-off-spec');
    await save('bk');
    assert.equal(await lastToast(), 'Booking saved The new tag "one-off-spec" is a one-off tag: kept on this booking only and not added to the tag list, because only Admin Mode can add a tag to the list.');
    const m = await meetingByTitle('Spec One-Off Session');
    assert.equal(m.tags, 'one-off-spec');
    assert.equal((await oneOff()).filter((r) => r[0] === 'one-off-spec').map((r) => r[1]).join(), '1');
    // Not offered by any picker: a fresh New Booking does not list it.
    await openNewFromCalendar();
    assert.equal((await offered('bk')).includes('one-off-spec'), false);
    await page.evaluate(() => UI.closeAllModals());
    // The booking that holds it still shows it, and keeps it when something else is edited.
    const holderId = await page.evaluate((live) => {
      const r = Commands.run('bookings.create', { title: 'Spec Holder', date: UI.todayPlusDays(61), projectId: live, tags: ['holder-oneoff'] }, { actor: 'ui', admin: false });
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.id;
    }, F.live);
    await openEditFromProject(F.live, holderId);
    assert.match(await text(`${T} .tag-picker[data-for="bke-tags"] .token-list`), /holder-oneoff/);
    await page.fill(`${T} #bke-title`, 'Spec Holder, renamed');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated', 'the tag is not new to this booking, so nothing is said');
    const holder = await meetingByTitle('Spec Holder, renamed');
    assert.equal(holder.tags, 'holder-oneoff');
    assert.deepEqual((await oneOff()).filter((r) => r[0] === 'holder-oneoff'), [['holder-oneoff', 1]]);
  });

  test('B18: with Admin Mode a new tag joins the list and is offered', async () => {
    await admin(true);
    await openNewFromCalendar();
    await page.fill(`${T} #bk-title`, 'Spec Listed Session');
    await page.fill(`${T} #bk-date`, await day(62));
    await typeTag('bk', 'listed-spec');
    await save('bk');
    assert.equal(await lastToast(), 'Booking saved');
    assert.equal((await oneOff()).filter((r) => r[0] === 'listed-spec').map((r) => r[1]).join(), '0');
    await openNewFromCalendar();
    assert.equal((await offered('bk')).includes('listed-spec'), true);
  });

  test('B18: Settings lists one-off tags under "One-Off Tags" with their booking counts; Keep in List needs Admin Mode and makes the tag offered', async () => {
    await makeNoAdmin({ title: 'Spec Keep A', date: await day(70), tags: ['keepable'] });
    await makeNoAdmin({ title: 'Spec Keep B', date: await day(71), tags: ['keepable'] });
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '0'); App.route('settings'); });
    await page.waitForSelector('#booking-tags-card');
    const card = await text('#booking-tags-card');
    assert.match(card, /One-Off Tags/);
    const rows = await page.evaluate(() => [...document.querySelectorAll('#booking-tags-oneoff .ar-row')].map((r) => r.textContent.replace(/\s+/g, ' ').trim()));
    assert.ok(rows.some((r) => /^keepable\s*2 bookings\s*Keep in List$/.test(r)), rows.join(' | '));
    const keep = '[data-act="keep-tag"][data-tag="keepable"]';
    assert.equal(await page.isDisabled(keep), true);
    assert.match(await page.getAttribute(keep, 'title'), /^Turn on Admin Mode \(the switch in the top bar\) to keep a one-off tag in the list\.$/);
    // Switched back on from the page, it is still refused.
    await page.evaluate((k) => { const b = document.querySelector(k); b.disabled = false; b.click(); }, keep);
    await page.waitForTimeout(200);
    assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to keep a one-off tag in the list.');
    assert.equal((await oneOff()).filter((r) => r[0] === 'keepable').map((r) => r[1]).join(), '1');
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '1'); App.route('settings'); });
    await page.waitForSelector('[data-act="keep-tag"][data-tag="keepable"]:not([disabled])');
    await page.click('[data-act="keep-tag"][data-tag="keepable"]');
    assert.equal(await lastToast(), '"keepable" is now in the tag list');
    assert.equal((await oneOff()).filter((r) => r[0] === 'keepable').map((r) => r[1]).join(), '0');
    assert.match(await text('#booking-tags-listed'), /keepable ×2/);
    assert.equal((await page.evaluate(() => DB.oneOffTags())).some((t) => t.tag === 'keepable'), false);
  });

  /* Second review of ruling H1 (N2): the Edit Booking dialog sends the whole tag list back. */
  test('edit booking: an untouched save keeps a stored tag that holds a hidden character, listing nothing and flagging nobody', async () => {
    await admin(true);
    const id = await make({ title: 'Spec Odd Tag', date: await day(70) });
    await page.evaluate((i) => { DB.run('UPDATE meetings SET tags=? WHERE id=?', ['plain, Old\u202ETag', i]); DB.run('DELETE FROM security_flags'); DB.run("DELETE FROM vocab WHERE category='BOOKING_TAG'"); }, id);
    await page.evaluate((i) => { document.body.insertAdjacentHTML('beforeend', `<button id="spec-open" data-act="edit-booking" data-id="${i}"></button>`); document.getElementById('spec-open').click(); document.getElementById('spec-open').remove(); }, id);
    await page.waitForSelector(`${T} #bke-title`);
    await page.fill(`${T} #bke-title`, 'Spec Odd Tag (renamed)');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');
    assert.equal((await meeting(id)).tags, 'plain, Old\u202ETag', 'not stored as Old_Tag');
    assert.equal(await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM security_flags').c), 0);
    assert.equal(await page.evaluate(() => DB.row("SELECT COUNT(*) AS c FROM vocab WHERE category='BOOKING_TAG'").c), 0, 'with Admin Mode too, the stored tag joined no list');
    await admin(false);
  });

});
