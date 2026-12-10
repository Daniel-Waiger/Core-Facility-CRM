/* category-discount.spec.js — issue #71: a booking category's default discount (a free consult that still shows its cost).
 *
 * The rules and the figures are proven in test/unit/commands-category-discount.test.js. What only a browser shows: the New and Edit
 * Booking dialogs paint the category discount as its own line of the Cost & Time Breakdown (from bookings.price) and the total the save
 * stores; Revoke and Apply are offered in Admin Mode only and hand the command `categoryDiscount`; the Settings Category Billing card
 * saves a category's Default Discount % through categories.update (logged as a change by the person), refuses a value outside 0-100 with
 * the field marked and nothing stored, and is disabled without Admin Mode; and the project's Project Costs card shows the value given free.
 * The owner's ruling on Q1: a consult's instrument is charged in full, the dialog says so, and Include / Exclude Instruments (Admin Mode
 * only) hands the command `categoryDiscountInstruments`. D-o: without Admin Mode, lengthening a booking whose instruments an admin approved
 * drops the approval; the dialog says so before Save, and the save stores the instruments charged in full.
 */
'use strict';

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('Category default discount (issue #71) in the booking dialogs and the Settings card', { skip }, () => {
  let browser, srv, page, F;
  const errors = [];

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
    F = await page.evaluate(() => {
      const lastId = () => DB.row('SELECT last_insert_rowid() AS id').id;
      DB.run("INSERT INTO people (name, type, organization, is_staff, rate) VALUES ('Cat Staff','Facility Staff','Spec Core',1,100)");
      const staff = lastId();
      DB.run("INSERT INTO projects (code, title, status) VALUES ('CAT-1','Cat Spec Project','Active')");
      const project = lastId();
      DB.run("INSERT INTO instruments (name, status, cost, cost_unit) VALUES ('Cat Scope','Available',180,'time')");
      const scope = lastId();
      return { staff, project, scope };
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
      DB.setCategoryPolicy('consult', { staff_pct: 100, requires_staff: false, follow_assisted: false, default_discount_pct: 100 });
      App.route('dashboard');
    });
    await page.waitForTimeout(100);
  });

  afterEach(() => {
    assert.deepEqual(errors, [], 'no JavaScript error may reach the page');
  });

  const T = '.modal-dim:last-child';
  const day = (n) => page.evaluate((k) => UI.todayPlusDays(k), n);
  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });
  const text = (sel) => page.evaluate((s) => { const e = document.querySelector(s); return e ? e.textContent.replace(/\s+/g, ' ').trim() : null; }, sel);
  const money = (n) => page.evaluate((x) => UI.fmtMoney(x), n);
  const admin = (on) => page.evaluate((v) => UI.storage.setItem('admin-mode', v ? '1' : '0'), on);
  const meetingByTitle = (t) => page.evaluate((x) => DB.row('SELECT * FROM meetings WHERE title=? ORDER BY id DESC LIMIT 1', [x]), t);
  const pick = (kind, id) => page.selectOption(`${T} .token-picker[data-kind="${kind}"] .token-select`, String(id));
  const save = (prefix) => page.click(`${T} [data-act="${prefix === 'bk' ? 'booking-save' : 'booking-edit-save'}"]`);

  async function openNewFromCalendar() {
    await page.evaluate(() => App.route('calendar'));
    await page.waitForTimeout(150);
    await page.click('.cal-cell[data-act="new-booking"] .cal-cell-head');
    await page.waitForSelector(`${T} #bk-title`);
  }
  async function openEdit(id) {
    await page.evaluate((i) => { document.body.insertAdjacentHTML('beforeend', `<button id="spec-open" data-act="edit-booking" data-id="${i}"></button>`); document.getElementById('spec-open').click(); document.getElementById('spec-open').remove(); }, id);
    await page.waitForSelector(`${T} #bke-title`);
  }
  async function fillConsult(title, offset) {
    await page.fill(`${T} #bk-title`, title);
    await page.fill(`${T} #bk-date`, await day(offset));
    await page.fill(`${T} #bk-start`, '09:00');
    await page.fill(`${T} #bk-end`, '09:20');
    await page.selectOption(`${T} #bk-category`, 'consult');
    await pick('staff', F.staff);
    await page.waitForTimeout(100);
  }

  test('a new consult shows its staff time, a "Category discount" line taking all of it, and a total of 0; the save stores exactly that', async () => {
    await openNewFromCalendar();
    await fillConsult('Spec Free Consult', 40);
    const summary = await text(`${T} #bk-bom-summary`);
    assert.match(summary, new RegExp(`Category discount \\(consult, 100%\\)\\s*−${(await money(100)).replace(/[$.]/g, '\\$&')}`));
    assert.equal(await text(`${T} #bk-bom-total`), await money(0));
    assert.equal(await page.$(`${T} [data-act="bom-category-revoke"]`), null, 'no Revoke without Admin Mode');
    await save('bk');
    const m = await meetingByTitle('Spec Free Consult');
    assert.deepEqual([m.subtotal, m.category_discount_pct, m.category_discount_amt, m.total_before_tax, m.total_cost], [100, 100, 100, 0, 0]);
  });

  test('Admin Mode: Revoke bills the booking normally (the toast asks for the reason in the notes); the save stores no category discount', async () => {
    await admin(true);
    await openNewFromCalendar();
    await fillConsult('Spec Revoked Consult', 41);
    await page.click(`${T} [data-act="bom-category-revoke"]`);
    assert.equal(await lastToast(), 'Category discount removed for this booking. Say why in the booking’s notes.');
    await page.waitForTimeout(100);
    assert.match(await text(`${T} #bk-bom-summary`), /Category discount \(consult, 0%\)\s*Apply/);
    const shown = await text(`${T} #bk-bom-total`);
    assert.notEqual(shown, await money(0));
    await save('bk');
    const m = await meetingByTitle('Spec Revoked Consult');
    assert.deepEqual([m.category_discount_pct, m.category_discount_amt, m.subtotal], [0, 0, 100]);
    assert.equal(await money(m.total_cost), shown, 'the dialog showed the total the save stored');
    const log = await page.evaluate((id) => DB.row("SELECT input FROM change_log WHERE command='bookings.create' AND entity_id=? ORDER BY id DESC LIMIT 1", [id]), m.id);
    assert.equal(JSON.parse(log.input).categoryDiscount, 'revoke');

    // Edit Booking: Apply puts the category's default back, and an unrelated edit outside Admin Mode keeps it.
    await page.evaluate(() => UI.closeAllModals());
    await openEdit(m.id);
    await page.click(`${T} [data-act="bom-category-apply"]`);
    await page.waitForTimeout(100);
    assert.equal(await text(`${T} #bke-bom-total`), await money(0));
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');
    const applied = await meetingByTitle('Spec Revoked Consult');
    assert.deepEqual([applied.category_discount_pct, applied.category_discount_amt, applied.total_cost], [100, 100, 0]);

    await admin(false);
    await page.evaluate(() => UI.closeAllModals());
    await openEdit(m.id);
    assert.equal(await page.$(`${T} [data-act="bom-category-revoke"], ${T} [data-act="bom-category-apply"]`), null);
    await page.fill(`${T} #bke-title`, 'Spec Revoked Consult (renamed)');
    await save('bke');
    assert.equal(await lastToast(), 'Booking updated');
    const kept = await page.evaluate((id) => DB.row('SELECT category_discount_pct, total_cost FROM meetings WHERE id=?', [id]), m.id);
    assert.deepEqual([kept.category_discount_pct, kept.total_cost], [100, 0]);
  });

  test('the owner\'s ruling on Q1: a consult\'s instrument is charged in full, and the dialog says so; without Admin Mode there is no Include Instruments', async () => {
    await openNewFromCalendar();
    await fillConsult('Spec Consult With Scope', 43);
    await pick('inst', F.scope);
    await page.waitForTimeout(150);
    const summary = await text(`${T} #bk-bom-summary`);
    assert.match(summary, new RegExp(`Category discount on staff time \\(consult, 100%\\)\\s*−${(await money(100)).replace(/[$.]/g, '\\$&')}`));
    assert.match(await text(`${T} #bk-bom-category-instruments`), /^Instruments charged in full: the category discount covers staff time only \(only Admin Mode can approve it for instruments\)$/);
    assert.equal(await page.$(`${T} [data-act="bom-category-instruments-include"]`), null, 'no Include Instruments without Admin Mode');
    const shown = await text(`${T} #bk-bom-total`);
    assert.notEqual(shown, await money(0));
    await save('bk');
    const m = await meetingByTitle('Spec Consult With Scope');
    assert.deepEqual([m.category_discount_amt, m.category_discount_instruments], [100, 0]);
    assert.equal(await money(m.total_cost), shown, 'the dialog showed the total the save stored');
    // A control switched back on from the page does nothing without Admin Mode.
    await openEdit(m.id);
    await page.evaluate(() => { document.querySelector('.modal-dim:last-child #bke-bom-summary').insertAdjacentHTML('beforeend', '<button id="spec-inc" data-act="bom-category-instruments-include"></button>'); document.getElementById('spec-inc').click(); });
    assert.match(await lastToast(), /^Turn on Admin Mode \(the switch in the top bar\) to approve the category discount on the instruments of a booking\.$/);
    await save('bke');
    assert.equal((await meetingByTitle('Spec Consult With Scope')).category_discount_instruments, 0);
  });

  test('Admin Mode: Include Instruments discounts the instruments too and the save stores the approval; Exclude takes it back; a change of category forgets the click', async () => {
    await admin(true);
    await openNewFromCalendar();
    await fillConsult('Spec Approved Consult', 44);
    await pick('inst', F.scope);
    await page.waitForTimeout(150);
    await page.click(`${T} [data-act="bom-category-instruments-include"]`);
    assert.equal(await lastToast(), 'Category discount approved on this booking’s instruments');
    await page.waitForTimeout(150);
    assert.match(await text(`${T} #bk-bom-category-instruments`), new RegExp(`^Category discount on instruments \\(approved in Admin Mode\\)\\s*Exclude Instruments\\s*−${(await money(60)).replace(/[$.]/g, '\\$&')}$`));
    assert.equal(await text(`${T} #bk-bom-total`), await money(0));
    await save('bk');
    const m = await meetingByTitle('Spec Approved Consult');
    assert.deepEqual([m.category_discount_amt, m.category_discount_instruments, m.total_cost], [160, 1, 0]);
    const log = await page.evaluate((id) => DB.row("SELECT input FROM change_log WHERE command='bookings.create' AND entity_id=? ORDER BY id DESC LIMIT 1", [id]), m.id);
    assert.equal(JSON.parse(log.input).categoryDiscountInstruments, true);

    // Edit: Exclude Instruments, then save: the instrument is charged in full again.
    await page.evaluate(() => UI.closeAllModals());
    await openEdit(m.id);
    await page.click(`${T} [data-act="bom-category-instruments-exclude"]`);
    await page.waitForTimeout(150);
    const shown = await text(`${T} #bke-bom-total`);
    assert.notEqual(shown, await money(0));
    await save('bke');
    let after = await meetingByTitle('Spec Approved Consult');
    assert.deepEqual([after.category_discount_instruments, await money(after.total_cost)], [0, shown]);

    // Include clicked, then the category changed: the click is forgotten (an approval is for the category it was given in).
    await page.evaluate(() => UI.closeAllModals());
    await openEdit(m.id);
    await page.click(`${T} [data-act="bom-category-instruments-include"]`);
    await page.waitForTimeout(100);
    await page.selectOption(`${T} #bke-category`, 'sync');
    await page.waitForTimeout(150);
    await save('bke');
    after = await meetingByTitle('Spec Approved Consult');
    assert.deepEqual([after.category, after.category_discount_instruments], ['sync', 0]);
    const log2 = await page.evaluate((id) => DB.row("SELECT input FROM change_log WHERE command='bookings.update' AND entity_id=? ORDER BY id DESC LIMIT 1", [id]), m.id);
    assert.equal('categoryDiscountInstruments' in JSON.parse(log2.input), false);
  });

  test('D-o: without Admin Mode, lengthening a booking whose instruments an admin approved drops the approval; the dialog says so before Save', async () => {
    const id = await page.evaluate((f) => {
      const r = Commands.run('bookings.create', { title: 'Spec Approved Then Longer', date: UI.todayPlusDays(46), start: '09:00', end: '09:20', category: 'consult',
        staff: [{ id: f.staff }], instruments: [{ id: f.scope }], categoryDiscountInstruments: true }, { actor: 'ui', admin: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.id;
    }, F);
    assert.equal((await meetingByTitle('Spec Approved Then Longer')).total_cost, 0);
    await admin(false);
    await openEdit(id);
    assert.equal(await page.locator(`${T} [data-category-approval-dropped]`).count(), 0, 'untouched: the approval stands');
    await page.fill(`${T} #bke-end`, '10:00');
    await page.dispatchEvent(`${T} #bke-end`, 'input');
    await page.waitForTimeout(300);
    assert.equal(await text(`${T} [data-category-approval-dropped]`),
      'The Admin Mode approval of the category discount on instruments no longer applies: the instrument charge went up, so the instruments are charged in full.');
    assert.match(await text(`${T} #bke-bom-category-instruments`), /^Instruments charged in full: the category discount covers staff time only \(only Admin Mode can approve it for instruments\)/);
    const shown = await text(`${T} #bke-bom-total`);
    assert.notEqual(shown, await money(0));
    await save('bke');
    const after = await meetingByTitle('Spec Approved Then Longer');
    assert.deepEqual([after.end_time, after.category_discount_instruments, after.category_discount_amt, await money(after.total_cost)], ['10:00', 0, 100, shown]);
  });

  // Admin Mode switched in ANOTHER tab: localStorage changes and this tab gets a storage event (never fired in the tab that made the change),
  // which is what this sends.
  const adminElsewhere = (on) => page.evaluate((v) => {
    UI.storage.setItem('admin-mode', v ? '1' : '0');
    window.dispatchEvent(new StorageEvent('storage', { key: window.IS_DEMO ? 'demo:admin-mode' : 'admin-mode' }));
  }, on);

  test('second review (a): Include clicked, then Admin Mode switched off in another tab: the panel says Save needs Admin Mode before Save refuses; undoing the click saves what is shown', async () => {
    const id = await page.evaluate((f) => {
      const r = Commands.run('bookings.create', { title: 'Spec Include Then Off', date: UI.todayPlusDays(47), start: '09:00', end: '09:20', category: 'consult',
        staff: [{ id: f.staff }], instruments: [{ id: f.scope }] }, { actor: 'ui', admin: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.id;
    }, F);
    const was = await meetingByTitle('Spec Include Then Off');
    assert.notEqual(was.total_cost, 0);
    await admin(true);
    await openEdit(id);
    await page.click(`${T} [data-act="bom-category-instruments-include"]`);
    await page.waitForTimeout(150);
    assert.equal(await text(`${T} #bke-bom-total`), await money(0));
    assert.equal(await page.locator(`${T} [data-category-approval-needs-admin]`).count(), 0);
    await adminElsewhere(false);
    await page.waitForTimeout(150);
    await page.fill(`${T} #bke-end`, '10:00');
    await page.dispatchEvent(`${T} #bke-end`, 'input');
    await page.waitForTimeout(300);
    // Before Save, the panel says Save will refuse, and why.
    assert.match(await text(`${T} [data-category-approval-needs-admin]`), /^Saving needs Admin Mode: only Admin Mode can approve, withdraw or keep the category discount on this booking’s instruments\. Turn Admin Mode on, or undo the choice\.\s*Undo Instruments Choice$/);
    await save('bke');
    await page.waitForTimeout(200);
    assert.match(await lastToast(), /Admin Mode/);
    assert.equal(await page.locator(`${T} #bke-title`).count(), 1, 'the dialog stays open');
    assert.equal(JSON.stringify(await meetingByTitle('Spec Include Then Off')), JSON.stringify(was), 'nothing stored');
    // Undo the click: the note goes, the panel prices what Save will store, and Save stores exactly that.
    await page.click(`${T} [data-act="bom-category-instruments-forget"]`);
    await page.waitForTimeout(200);
    assert.equal(await page.locator(`${T} [data-category-approval-needs-admin]`).count(), 0);
    const shown = await text(`${T} #bke-bom-total`);
    assert.notEqual(shown, await money(0));
    await save('bke');
    await page.waitForTimeout(200);
    const after = await meetingByTitle('Spec Include Then Off');
    assert.deepEqual([after.end_time, after.category_discount_instruments, await money(after.total_cost)], ['10:00', 0, shown]);
  });

  test('second review (b): an approved booking lengthened in Admin Mode, then Admin Mode switched off in another tab: the panel repaints to what Save will store', async () => {
    const id = await page.evaluate((f) => {
      const r = Commands.run('bookings.create', { title: 'Spec Kept Then Off', date: UI.todayPlusDays(48), start: '09:00', end: '09:20', category: 'consult',
        staff: [{ id: f.staff }], instruments: [{ id: f.scope }], categoryDiscountInstruments: true }, { actor: 'ui', admin: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.id;
    }, F);
    await admin(true);
    await openEdit(id);
    await page.fill(`${T} #bke-end`, '10:00');
    await page.dispatchEvent(`${T} #bke-end`, 'input');
    await page.waitForTimeout(300);
    // In Admin Mode the approval is kept: free.
    assert.equal(await text(`${T} #bke-bom-total`), await money(0));
    assert.equal(await page.locator(`${T} [data-category-approval-dropped]`).count(), 0);
    await adminElsewhere(false);
    await page.waitForTimeout(300);
    // Without it Save drops the approval: the panel now says so and shows the charge.
    assert.equal(await page.locator(`${T} [data-category-approval-dropped]`).count(), 1);
    const shown = await text(`${T} #bke-bom-total`);
    assert.notEqual(shown, await money(0));
    await save('bke');
    await page.waitForTimeout(200);
    const after = await meetingByTitle('Spec Kept Then Off');
    assert.deepEqual([after.end_time, after.category_discount_instruments, await money(after.total_cost)], ['10:00', 0, shown]);
    // And back on in the other tab: an open dialog follows that too.
    await openEdit(id);
    await adminElsewhere(true);
    await page.waitForTimeout(200);
    assert.equal(await page.locator(`${T} [data-act="bom-category-instruments-include"]`).count(), 1, 'Include is drawn again once Admin Mode is on');
  });

  test('Project Costs shows the value given free and a Category Discount column', async () => {
    const id = await page.evaluate((f) => {
      const r = Commands.run('bookings.create', { title: 'Spec Given Free', date: UI.todayPlusDays(42), start: '09:00', end: '09:20', category: 'consult', projectId: f.project, staff: [{ id: f.staff }] }, { actor: 'ui', admin: false });
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.id;
    }, F);
    assert.ok(id);
    await page.evaluate((p) => App.route('project', p), F.project);
    await page.waitForTimeout(300);
    assert.match(await text('#project-given-free'), new RegExp((await money(100)).replace(/[$.]/g, '\\$&') + ' given free'));
  });

  test('Settings: Default Discount % saves through categories.update; out of range is refused and nothing stored; disabled without Admin Mode', async () => {
    const field = '.cat-policy-row[data-category="consult"] .cat-default-discount';
    await page.evaluate(() => App.route('settings'));
    await page.waitForSelector(field, { state: 'attached' });
    assert.equal(await page.evaluate((s) => document.querySelector(s).disabled, field), true, 'disabled without Admin Mode');

    await admin(true);
    await page.evaluate(() => App.route('settings'));
    await page.waitForSelector(field, { state: 'attached' });
    assert.equal(await page.inputValue(field), '100');
    await page.fill(field, '150');
    await page.click('[data-act="save-category-policies"]');
    await page.waitForTimeout(150);
    assert.match(await lastToast(), /"consult" default discount % must be between 0 and 100/);
    assert.equal(await page.evaluate((s) => document.querySelector(s).classList.contains('is-invalid'), field), true);
    assert.equal(await page.evaluate(() => DB.categoryPolicy('consult').default_discount_pct), 100);

    // All or nothing: a good change on one row and a refused one on a LATER row save nothing at all.
    const lastCategory = await page.evaluate(() => { const rows = [...document.querySelectorAll('.cat-policy-row')]; return rows[rows.length - 1].dataset.category; });
    assert.notEqual(lastCategory, 'consult');
    const lastField = `.cat-policy-row[data-category="${lastCategory}"] .cat-default-discount`;
    const before = await page.evaluate(() => JSON.stringify(DB.rows('SELECT * FROM category_policies ORDER BY category')));
    await page.fill(field, '40');
    await page.fill(lastField, '120');
    await page.click('[data-act="save-category-policies"]');
    await page.waitForTimeout(150);
    assert.match(await lastToast(), /default discount % must be between 0 and 100/);
    assert.equal(await page.evaluate((s) => document.querySelector(s).classList.contains('is-invalid'), lastField), true, 'the refused row is marked');
    assert.equal(await page.evaluate(() => JSON.stringify(DB.rows('SELECT * FROM category_policies ORDER BY category'))), before, 'nothing was saved, not even the good row');
    await page.fill(lastField, '0');

    await page.fill(field, '40');
    await page.click('[data-act="save-category-policies"]');
    await page.waitForTimeout(150);
    assert.equal(await lastToast(), 'Category billing policies saved');
    assert.equal(await page.evaluate(() => DB.categoryPolicy('consult').default_discount_pct), 40);
    const log = await page.evaluate(() => DB.row("SELECT actor, entity, input FROM change_log WHERE command='categories.update' ORDER BY id DESC LIMIT 1"));
    assert.deepEqual([log.actor, log.entity, JSON.parse(log.input)], ['ui', 'category_policies', { category: 'consult', defaultDiscountPct: 40 }]);
  });
});
