/* booking-leftovers.spec.js — the booking dialog and the agenda, for bookings stored in a shape an older version allowed (1.16.1, W-D).
 *
 *  D1  Edit Booking on a booking whose lab is stored with a stray space ("BioLab "): a title change keeps the lab and the total;
 *      picking the listed lab shows the new figures before Save and stores that lab with its discount.
 *  D2  the live clash line of an unmoved booking that already overlaps another one is a neutral note, not a conflict.
 *  D3  a stored time without its zero ("9:00") is shown as 09:00 and an unrelated edit leaves it, the price and the clash check alone.
 *  D4  Today's Agenda (the dialog and the Dashboard card) marks a cancelled booking.
 *  X1  a stored lab an HTML attribute cannot carry (CR, NUL, ...) survives four unrelated edits; X4 the agenda is in time order;
 *  X5  a stored time that is not a time has a hint and can be cleared; X8 one badge for a cancelled booking.
 */
'use strict';

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('Booking leftovers: old stored shapes in the dialog and the agenda', { skip }, () => {
  let browser, srv, page;
  const errors = [];
  let F;
  const T = '.modal-dim:last-child';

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
      DB.run("INSERT INTO people (name, type, organization, is_staff, rate) VALUES ('Bea Bio', 'PhD', 'BioLab', 0, 0)");
      const bea = lastId();
      DB.run("INSERT INTO people (name, type, organization, is_staff, rate) VALUES ('Sid Staff', 'Facility Staff', 'Leftover Core', 1, 100)");
      const sid = lastId();
      DB.run("INSERT INTO instruments (name, status, cost, cost_unit) VALUES ('Leftover Scope', 'Available', 200, 'time')");
      const scope = lastId();
      DB.setGroupDiscount('BioLab', 20);
      DB.setGroupDiscount('BioLab ', 5);
      return { bea, sid, scope };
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
  afterEach(() => assert.deepEqual(errors, [], 'no JavaScript error may reach the page'));

  const day = (n) => page.evaluate((k) => UI.todayPlusDays(k), n);
  const meeting = (id) => page.evaluate((i) => DB.row('SELECT * FROM meetings WHERE id=?', [i]), id);
  const text = (sel) => page.evaluate((s) => { const e = document.querySelector(s); return e ? e.textContent.replace(/\s+/g, ' ').trim() : null; }, sel);
  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });
  const make = (input) => page.evaluate((x) => {
    const r = Commands.run('bookings.create', x, { actor: 'ui', admin: true, confirmed: ['instrument-unavailable', 'archived-project'] });
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.id;
  }, input);
  const sql = (q, p) => page.evaluate(([s, a]) => DB.run(s, a || []), [q, p || []]);
  async function openEdit(id) {
    await page.evaluate((i) => { UI.closeAllModals(); document.body.insertAdjacentHTML('beforeend', `<button id="spec-open" data-act="edit-booking" data-id="${i}"></button>`); document.getElementById('spec-open').click(); document.getElementById('spec-open').remove(); }, id);
    await page.waitForSelector(`${T} #bke-title`);
    await page.waitForTimeout(150);
  }
  const save = () => page.click(`${T} [data-act="booking-edit-save"]`);

  test('D1: a lab stored as "BioLab " — a title change keeps it; picking the listed "BioLab" shows the new figures and stores that lab', async () => {
    const id = await make({ title: 'Leftover Lab', date: await day(80), start: '10:00', end: '12:00', instruments: [{ id: F.scope }], groupOrg: 'BioLab' });
    await sql("UPDATE meetings SET group_org='BioLab ', group_discount_pct=5, total_cost=380 WHERE id=?", [id]);

    await openEdit(id);
    await page.fill(`${T} #bke-title`, 'Leftover Lab (renamed)');
    await save();
    assert.equal(await lastToast(), 'Booking updated');
    let m = await meeting(id);
    assert.deepEqual([m.title, m.group_org, m.group_discount_pct, m.total_cost], ['Leftover Lab (renamed)', 'BioLab ', 5, 380], 'lab, discount and total as stored');

    await openEdit(id);
    const before = await text(`${T} #bke-bom-total`);
    assert.equal(before, '$380.00', 'the saved total while the lab box still shows what it opened with');
    await page.selectOption(`${T} #bke-group`, { value: 'BioLab' });
    await page.waitForTimeout(150);
    const after = await text(`${T} #bke-bom-total`);
    assert.notEqual(after, before, 'the breakdown shows the listed lab\'s figures before Save');
    assert.match(await text(`${T} #bke-bom-summary`), /Group discount \(BioLab, 20%\)/);
    await save();
    assert.equal(await lastToast(), 'Booking updated');
    m = await meeting(id);
    assert.deepEqual([m.group_org, m.group_discount_pct], ['BioLab', 20]);
    assert.notEqual(m.total_cost, 380);
  });

  test('D2: an unmoved booking that already overlaps another shows a neutral note, not a conflict; moving it shows the conflict', async () => {
    const d = await day(81);
    await make({ title: 'Leftover A', date: d, start: '10:00', end: '12:00', instruments: [{ id: F.scope }] });
    const b = await make({ title: 'Leftover B', date: d, start: '13:00', end: '14:00', instruments: [{ id: F.scope }] });
    await sql("UPDATE meetings SET start_time='11:00', end_time='12:30' WHERE id=?", [b]);
    await openEdit(b);
    const line = await text(`${T} #bke-conflicts`);
    assert.match(line, /This booking already overlaps another one\. It was saved that way\./);
    assert.doesNotMatch(line, /Conflict/);
    assert.doesNotMatch(line, /No conflicts/);
    await page.fill(`${T} #bke-title`, 'Leftover B (renamed)');
    await save();
    assert.equal(await lastToast(), 'Booking updated', 'Save agrees: it does not refuse a slot that has not moved');
    await openEdit(b);
    await page.fill(`${T} #bke-start`, '11:30');
    await page.waitForTimeout(100);
    assert.match(await text(`${T} #bke-conflicts`), /Conflict: Leftover Scope is already booked/);
    assert.doesNotMatch(await text(`${T} #bke-conflicts`), /already overlaps another one/);
  });

  test('D3: a stored time "9:00" is shown as 09:00; an unrelated edit keeps the stored times, the staff window and the total', async () => {
    const id = await make({ title: 'Leftover Times', date: await day(82), start: '09:00', end: '10:30', instruments: [{ id: F.scope }], staff: [{ id: F.sid, start: '09:00', end: '10:00' }] });
    await sql("UPDATE meetings SET start_time='9:00' WHERE id=?", [id]);
    await sql("UPDATE meeting_staff SET start_time='9:00' WHERE meeting_id=?", [id]);
    const before = await meeting(id);
    await openEdit(id);
    assert.equal(await page.inputValue(`${T} #bke-start`), '09:00');
    assert.equal(await page.inputValue(`${T} .bom-staff-start[data-id="${F.sid}"]`), '09:00');
    await page.fill(`${T} #bke-title`, 'Leftover Times (renamed)');
    await save();
    assert.equal(await lastToast(), 'Booking updated');
    const after = await meeting(id);
    assert.deepEqual([after.start_time, after.end_time, after.total_cost], ['9:00', '10:30', before.total_cost]);
    assert.equal(await page.evaluate((i) => DB.row('SELECT start_time FROM meeting_staff WHERE meeting_id=?', [i]).start_time, id), '9:00');
    // A time the person changes is stored zero-padded.
    await openEdit(id);
    await page.fill(`${T} #bke-end`, '10:45');
    await save();
    assert.equal(await lastToast(), 'Booking updated');
    assert.equal((await meeting(id)).end_time, '10:45');
  });

  test('L2: a staff window time that is not a time ("9:7") is shown blank, marked with what is stored, and an unrelated edit leaves it as stored', async () => {
    const id = await make({ title: 'Leftover Window', date: await day(84), start: '09:00', end: '11:00', instruments: [{ id: F.scope }], staff: [{ id: F.sid, start: '09:00', end: '10:00' }] });
    await sql("UPDATE meeting_staff SET start_time='9:7' WHERE meeting_id=?", [id]);
    const before = await meeting(id);
    await openEdit(id);
    assert.equal(await page.inputValue(`${T} .bom-staff-start[data-id="${F.sid}"]`), '');
    assert.equal(await page.getAttribute(`${T} .bom-staff-start[data-id="${F.sid}"]`, 'data-stored'), '9:7');
    await page.fill(`${T} #bke-title`, 'Leftover Window (renamed)');
    await save();
    assert.equal(await lastToast(), 'Booking updated');
    assert.equal(await page.evaluate((i) => DB.row('SELECT start_time FROM meeting_staff WHERE meeting_id=?', [i]).start_time, id), '9:7');
    assert.equal((await meeting(id)).total_cost, before.total_cost);
    // typing a time into the box is a change, and is stored as typed
    await openEdit(id);
    await page.fill(`${T} .bom-staff-start[data-id="${F.sid}"]`, '09:30');
    await save();
    assert.equal(await lastToast(), 'Booking updated');
    assert.equal(await page.evaluate((i) => DB.row('SELECT start_time FROM meeting_staff WHERE meeting_id=?', [i]).start_time, id), '09:30');
  });

  test('D5: a booking holding a grant that is gone keeps it on an unrelated edit; the project list marks an archived project', async () => {
    const id = await make({ title: 'Leftover Grant', date: await day(83) });
    await sql('UPDATE meetings SET grant_id=99999 WHERE id=?', [id]);
    await sql("INSERT INTO projects (code, title, status, is_archived) VALUES ('LEFT-A','Leftover Archived','Active',1)");
    await openEdit(id);
    assert.equal(await page.inputValue(`${T} #bke-grant`), '99999');
    assert.match(await text(`${T} #bke-grant`), /Grant no longer on record/);
    assert.match(await text(`${T} #bke-project`), /Leftover Archived \(Archived\)/);
    await page.fill(`${T} #bke-title`, 'Leftover Grant (renamed)');
    await save();
    assert.equal(await lastToast(), 'Booking updated');
    assert.equal((await meeting(id)).grant_id, 99999);
  });

  test('D4: Today\'s Agenda marks a cancelled booking, in the dialog and on the Dashboard card', async () => {
    const id = await make({ title: 'Leftover Cancelled', date: await day(0), start: '08:00', end: '09:00', instruments: [{ id: F.scope }] });
    await sql('UPDATE meetings SET is_cancelled=1, billing_retained=1 WHERE id=?', [id]);
    await page.evaluate(() => { App.route('dashboard'); });
    await page.waitForTimeout(200);
    const card = await page.evaluate(() => [...document.querySelectorAll('.milestone-quick-row')].map((r) => r.textContent.replace(/\s+/g, ' ').trim()).find((t) => t.includes('Leftover Cancelled')));
    assert.match(card, /Cancelled · charged/);
    await page.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<button id="spec-agenda" data-act="open-today-modal"></button>'); document.getElementById('spec-agenda').click(); document.getElementById('spec-agenda').remove(); });
    await page.waitForSelector('.modal[data-agenda="today"]');
    const html = await page.evaluate(() => [...document.querySelectorAll('.modal[data-agenda="today"] .meeting-box')].find((b) => b.textContent.includes('Leftover Cancelled')).outerHTML);
    assert.match(html, /row-retired/);
    assert.match(html, /Cancelled · charged/);
  });

  /* ---- 1.16.1, third review (X2) ---- */
  const snapshot = (id) => page.evaluate((i) => {
    const m = DB.row('SELECT * FROM meetings WHERE id=?', [i]);
    delete m.updated_at;
    return JSON.stringify({ m, inst: DB.rows('SELECT * FROM meeting_instruments WHERE meeting_id=? ORDER BY instrument_id', [i]), staff: DB.rows('SELECT * FROM meeting_staff WHERE meeting_id=? ORDER BY person_id', [i]) });
  }, id);
  const KEEP = ['group_org', 'group_discount_pct', 'discount_pct', 'tier_id', 'tier_overhead_pct', 'category_staff_pct', 'subtotal', 'total_before_tax', 'total_cost'];
  const priced = (snap) => { const o = JSON.parse(snap); return JSON.stringify({ k: KEEP.map((k) => o.m[k]), inst: o.inst, staff: o.staff }); };

  // A lab text an HTML attribute cannot carry (CR, a NUL, a lone surrogate) or a select does not show whole.
  const LABS = [
    ['a carriage return', 'BioLab\r'], ['a line feed', 'BioLab\n'], ['CR LF', 'BioLab\r\n'], ['a NUL byte', 'BioLab\u0000'],
    ['a leading space', ' BioLab'], ['a trailing tab', 'BioLab\t'], ['a no-break space', 'BioLab '],
    ['a lone surrogate', 'Bio\uD800Lab'], ['a very long text', 'BioLab ' + 'x'.repeat(400)]
  ];
  LABS.forEach(([label, lab], idx) => {
    test(`X1: a booking whose stored lab holds ${label} keeps its lab, discount and total on four unrelated edits through the dialog`, async () => {
      const id = await make({ title: 'Lab Round Trip', date: await day(100 + idx), start: '10:00', end: '12:00', instruments: [{ id: F.scope }], staff: [{ id: F.sid, start: '10:00', end: '11:00' }], groupOrg: 'BioLab' });
      await page.evaluate(([i, t]) => { DB.setGroupDiscount(t, 6); DB.run('UPDATE meetings SET group_org=?, group_discount_pct=6 WHERE id=?', [t, i]); }, [id, lab]);
      const stored = (await meeting(id)).group_org;
      const before = priced(await snapshot(id));
      const edits = {
        'untouched': async () => {},
        'title only': async () => { await page.fill(`${T} #bke-title`, 'Lab Round Trip (renamed)'); },
        'note only': async () => { await page.evaluate(() => { document.querySelector('#bke-note').innerHTML = '<p>a note</p>'; }); },
        'attendees only': async () => { await page.evaluate((b) => { document.querySelector('.modal .token-picker[data-kind="owner"]')._setSelected([b]); }, F.bea); }
      };
      for (const [name, edit] of Object.entries(edits)) {
        await openEdit(id);
        assert.equal(await page.evaluate(() => document.querySelector('#bke-group').selectedIndex > 0), true, `${name}: the stored lab is the selected option`);
        await edit();
        await save();
        assert.equal(await lastToast(), 'Booking updated', name);
        assert.equal(priced(await snapshot(id)), before, `${name}: lab, percents, tier, line costs and total are as stored`);
        assert.equal((await meeting(id)).group_org, stored, name);
      }
    });
  });

  test('X1: picking another lab and then the stored lab again sends the stored text (the stored option is chosen by its mark)', async () => {
    const id = await make({ title: 'Lab Back', date: await day(91), start: '10:00', end: '12:00', instruments: [{ id: F.scope }], groupOrg: 'BioLab' });
    await sql("UPDATE meetings SET group_org='BioLab\r', group_discount_pct=6 WHERE id=?", [id]);
    await openEdit(id);
    await page.selectOption(`${T} #bke-group`, { value: 'BioLab' });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => document.querySelector('#bke-group').selectedOptions[0].hasAttribute('data-stored')), false);
    await page.evaluate(() => { const s = document.querySelector('#bke-group'); s.querySelector('option[data-stored]').selected = true; s.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => document.querySelector('#bke-group').selectedOptions[0].hasAttribute('data-stored')), true);
    await save();
    assert.equal(await lastToast(), 'Booking updated');
    assert.equal((await meeting(id)).group_org, 'BioLab\r');
  });

  test('X1 audit: a text area holding carriage returns keeps what is stored on an unrelated edit (project notes)', async () => {
    await sql("INSERT INTO projects (code, title, status, notes) VALUES ('X1-A', 'Audit Project', 'Active', 'line one\r\nline two\rthree')");
    const pid = await page.evaluate(() => DB.row("SELECT id FROM projects WHERE code='X1-A'").id);
    await page.evaluate((i) => { UI.closeAllModals(); document.body.insertAdjacentHTML('beforeend', `<button id="spec-open" data-act="edit-project" data-id="${i}"></button>`); document.getElementById('spec-open').click(); document.getElementById('spec-open').remove(); }, pid);
    await page.waitForSelector(`${T} #ep-title`);
    await page.fill(`${T} #ep-tags`, 'audit');
    await page.click(`${T} [data-act="ep-save"]`);
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate((i) => DB.row('SELECT notes FROM projects WHERE id=?', [i]).notes, pid), 'line one\r\nline two\rthree');
  });

  test('X5: a booking start stored as "9:7" shows a hint beside the box, is left alone while untouched, and is cleared by typing in the box and clearing it', async () => {
    const id = await make({ title: 'Not A Time', date: await day(92), start: '09:00', end: '10:00' });
    await sql("UPDATE meetings SET start_time='9:7', end_time='' WHERE id=?", [id]);
    await openEdit(id);
    assert.equal(await page.inputValue(`${T} #bke-start`), '');
    const hint = await page.evaluate(() => document.querySelector('#bke-start').parentElement.querySelector('.stored-time-hint').textContent);
    assert.equal(hint, 'Stored: 9:7 — not a time; type a time to replace it.');
    assert.equal(await page.evaluate(() => !!document.querySelector('#bke-end').parentElement.querySelector('.stored-time-hint')), false, 'a blank stored end has no hint');
    await page.fill(`${T} #bke-title`, 'Not A Time (renamed)');
    await save();
    assert.equal(await lastToast(), 'Booking updated');
    assert.equal((await meeting(id)).start_time, '9:7', 'untouched: as stored');
    // type a time, then clear the box: that is a decision to clear
    await openEdit(id);
    await page.fill(`${T} #bke-start`, '09:30');
    assert.equal(await page.evaluate(() => document.querySelector('#bke-start').parentElement.querySelector('.stored-time-hint').hidden), true, 'the hint goes once there is a time');
    await page.fill(`${T} #bke-start`, '');
    await save();
    assert.equal(await lastToast(), 'Booking updated');
    assert.equal((await meeting(id)).start_time, '');
  });

  test('X5: a staff window stored "9:7"-"11:00": clearing only the End box clears the whole window; the hint names the stored text', async () => {
    const id = await make({ title: 'Window Clear', date: await day(93), start: '09:00', end: '12:00', instruments: [{ id: F.scope }], staff: [{ id: F.sid, start: '09:00', end: '11:00' }] });
    await sql("UPDATE meeting_staff SET start_time='9:7', end_time='11:00' WHERE meeting_id=?", [id]);
    await openEdit(id);
    const hint = await text(`${T} #bke-bom-staff .stored-time-hint`);
    assert.equal(hint, 'Start time. Stored: 9:7 — not a time; type a time to replace it.');
    await page.fill(`${T} .bom-staff-end[data-id="${F.sid}"]`, '');
    await page.waitForTimeout(100);
    await save();
    assert.equal(await lastToast(), 'Booking updated');
    assert.deepEqual(await page.evaluate((i) => { const r = DB.row('SELECT start_time, end_time FROM meeting_staff WHERE meeting_id=?', [i]); return [r.start_time, r.end_time]; }, id), ['', '']);
  });

  test('X5: the other way round (End stored "9:7", Start cleared) clears the window too', async () => {
    const id = await make({ title: 'Window Clear 2', date: await day(94), start: '09:00', end: '12:00', instruments: [{ id: F.scope }], staff: [{ id: F.sid, start: '09:00', end: '11:00' }] });
    await sql("UPDATE meeting_staff SET end_time='9:7' WHERE meeting_id=?", [id]);
    await openEdit(id);
    await page.fill(`${T} .bom-staff-start[data-id="${F.sid}"]`, '');
    await page.waitForTimeout(100);
    await save();
    assert.equal(await lastToast(), 'Booking updated');
    assert.deepEqual(await page.evaluate((i) => { const r = DB.row('SELECT start_time, end_time FROM meeting_staff WHERE meeting_id=?', [i]); return [r.start_time, r.end_time]; }, id), ['', '']);
  });

  test('X4: Today\'s Agenda lists "9:00", "10:00" and "23:30" in time order on the Dashboard card', async () => {
    const d = await day(0);
    const a = await make({ title: 'Agenda Late', date: d, start: '23:00', end: '23:30' });
    const b = await make({ title: 'Agenda Nine', date: d, start: '09:00', end: '09:30' });
    await make({ title: 'Agenda Ten', date: d, start: '10:00', end: '10:30' });
    await sql("UPDATE meetings SET start_time='9:00' WHERE id=?", [b]);
    await sql("UPDATE meetings SET start_time='23:30', end_time='23:45' WHERE id=?", [a]);
    await page.evaluate(() => { App.route('dashboard'); });
    await page.waitForTimeout(250);
    const order = await page.evaluate(() => [...document.querySelectorAll('.milestone-quick-row')].map((r) => (r.querySelector('.font-medium') || {}).textContent).filter((t) => /^Agenda /.test(t)));
    assert.deepEqual(order, ['Agenda Nine', 'Agenda Ten', 'Agenda Late']);
  });

  test('X8: a cancelled booking carries the same badge (label, class, tooltip) on the Dashboard card and in Today\'s Agenda, charged or not', async () => {
    for (const retained of [1, 0]) {
      const id = await make({ title: `Badge ${retained}`, date: await day(0), start: '07:00', end: '07:30', instruments: [{ id: F.scope }] });
      await sql('UPDATE meetings SET is_cancelled=1, billing_retained=? WHERE id=?', [retained, id]);
    }
    await page.evaluate(() => { App.route('dashboard'); });
    await page.waitForTimeout(250);
    const badge = (rootSel, title) => page.evaluate(([root, t]) => {
      const row = [...document.querySelectorAll(root)].find((r) => r.textContent.includes(t));
      const b = row.querySelector('.badge');
      return { label: b.textContent.trim(), cls: b.className, tip: b.getAttribute('data-tooltip'), dim: /row-retired/.test(row.className) };
    }, [rootSel, title]);
    const card = {}; const dialog = {};
    for (const r of [1, 0]) card[r] = await badge('.milestone-quick-row', `Badge ${r}`);
    await page.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<button id="spec-agenda" data-act="open-today-modal"></button>'); document.getElementById('spec-agenda').click(); document.getElementById('spec-agenda').remove(); });
    await page.waitForSelector('.modal[data-agenda="today"]');
    for (const r of [1, 0]) dialog[r] = await badge('.modal[data-agenda="today"] .meeting-box', `Badge ${r}`);
    for (const r of [1, 0]) {
      assert.equal(card[r].label, dialog[r].label);
      assert.equal(card[r].cls, dialog[r].cls);
      assert.equal(card[r].tip, dialog[r].tip);
      assert.equal(card[r].dim, dialog[r].dim, 'both dim the row');
    }
    assert.equal(card[1].label, 'Cancelled · charged');
    assert.equal(card[0].label, 'Cancelled');
    assert.notEqual(card[1].tip, card[0].tip);
  });
});
