/* time-clearing.spec.js — clearing a stored time that is not a time, through the real Edit Booking dialog (1.16.1, third review, finding 1).
 *
 * A booking an older version saved can hold a start or an end that is not a time ("9:7"). The box cannot show it, so it is blank and a line
 * beside it says what is stored. The rule these tests pin down, for the booking's own start and end and for a staff member's window:
 *   - untouched, the stored text stays (nothing stored is lost without touching its box);
 *   - the BOTH-BLANK rule: a booking needs both times or neither, so when one end is such a text and the person clears the OTHER end, both
 *     are sent blank. For a staff window it applies when the window holds such a text, EITHER end was cleared and BOTH boxes are blank:
 *     blank in both means the whole booking. A box that holds a time is always sent as it reads, so a typed time is never thrown away
 *     (a window left with one end is refused by the command, and nothing stored changes);
 *   - a booking with instruments or staff needs times: the dialog says so under the total before Save and marks both boxes, and Save refuses.
 * The expectations below are written out from that rule; they are not read back from the app. The few combinations that depend on how the
 * command treats a stored text beside a typed time (it may keep or refuse) assert only that nothing stored was lost.
 */
'use strict';

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('Clearing a stored time that is not a time', { skip }, () => {
  let browser, srv, page;
  const errors = [];
  let F;
  const T = '.modal-dim:last-child';
  let n = 0;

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
      DB.run("INSERT INTO people (name, type, organization, is_staff, rate) VALUES ('Tia Staff', 'Facility Staff', 'Clear Core', 1, 100)");
      const staff = lastId();
      DB.run("INSERT INTO instruments (name, status, cost, cost_unit) VALUES ('Clear Scope', 'Available', 200, 'time')");
      return { staff, scope: lastId() };
    });
  });
  after(async () => { if (browser) await browser.close(); if (srv) await srv.close(); });
  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => { UI.closeAllModals(); UI.storage.setItem('admin-mode', '0'); UI.storage.setItem('skip-single-instrument-prompt', '1'); App.route('dashboard'); });
    await page.waitForTimeout(80);
  });
  afterEach(() => assert.deepEqual(errors, [], 'no JavaScript error may reach the page'));

  const lastToast = () => page.evaluate(() => { const all = document.querySelectorAll('#toasts .toast span:last-child'); const t = all.length ? all[all.length - 1].textContent : ''; document.querySelectorAll('#toasts .toast').forEach((x) => x.remove()); return t; });
  const text = (sel) => page.evaluate((s) => { const e = document.querySelector(s); return e ? e.textContent.replace(/\s+/g, ' ').trim() : null; }, sel);
  async function make(opts) {
    n += 1;
    return page.evaluate(([o, k, F]) => {
      const r = Commands.run('bookings.create', {
        title: 'Clearing ' + k, date: UI.todayPlusDays(200 + k), start: o.start || '', end: o.end || '',
        instruments: o.inst ? [{ id: F.scope }] : [], staff: o.staff ? [{ id: F.staff, start: '10:00', end: '12:00' }] : []
      }, { actor: 'ui', admin: true, confirmed: ['instrument-unavailable'] });
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.id;
    }, [opts, n, F]);
  }
  const sql = (q, p) => page.evaluate(([s, a]) => DB.run(s, a || []), [q, p || []]);
  const times = (id) => page.evaluate((i) => { const r = DB.row('SELECT start_time, end_time FROM meetings WHERE id=?', [i]); return [r.start_time, r.end_time]; }, id);
  const window = (id) => page.evaluate((i) => { const r = DB.row('SELECT start_time, end_time FROM meeting_staff WHERE meeting_id=?', [i]); return [r.start_time, r.end_time]; }, id);
  async function openEdit(id) {
    await page.evaluate((i) => { UI.closeAllModals(); document.body.insertAdjacentHTML('beforeend', `<button id="spec-open" data-act="edit-booking" data-id="${i}"></button>`); document.getElementById('spec-open').click(); document.getElementById('spec-open').remove(); }, id);
    await page.waitForSelector(`${T} #bke-title`);
    await page.waitForTimeout(120);
  }
  const save = async () => { await page.click(`${T} [data-act="booking-edit-save"]`); await page.waitForTimeout(220); };

  // Act on one box: nothing, empty it (a box that shows no time is first typed in, then emptied: the person's decision to clear it), or type a time.
  async function act(sel, stored, action, typed) {
    if (action === 'untouched') return;
    if (action === 'typed') { await page.fill(sel, typed); return; }
    const showable = /^\d{2}:\d{2}$/.test(stored);
    if (!showable) await page.fill(sel, '10:00');
    await page.fill(sel, '');
  }

  const STORED = { start: { ok: '10:00', odd: '9:7' }, end: { ok: '12:00', odd: '25:99' } };
  const TYPED = { start: '08:30', end: '13:30' };
  const ACTIONS = ['untouched', 'cleared', 'typed'];

  /* What one side holds after the person's action, before the both-blank rule: its value, and whether it is a kept stored text. */
  function side(which, kind, action) {
    const stored = STORED[which][kind];
    if (action === 'untouched') return { val: stored, kept: kind === 'odd', cleared: false };
    if (action === 'cleared') return { val: '', kept: false, cleared: true };
    return { val: TYPED[which], kept: false, cleared: false };
  }

  describe('the booking\'s own start and end (no instruments)', () => {
    for (const sk of ['ok', 'odd']) for (const sa of ACTIONS) for (const ek of ['ok', 'odd']) for (const ea of ACTIONS) {
      test(`start ${sk === 'ok' ? 'a time' : '"9:7"'} ${sa}, end ${ek === 'ok' ? 'a time' : '"25:99"'} ${ea}`, async () => {
        const id = await make({ start: '10:00', end: '12:00' });
        await sql('UPDATE meetings SET start_time=?, end_time=? WHERE id=?', [STORED.start[sk], STORED.end[ek], id]);
        await openEdit(id);
        await act(`${T} #bke-start`, STORED.start[sk], sa, TYPED.start);
        await act(`${T} #bke-end`, STORED.end[ek], ea, TYPED.end);
        await save();
        const s = side('start', sk, sa); const e = side('end', ek, ea);
        // The both-blank rule: one end is a kept stored text and the other was cleared: both are cleared.
        const both = (s.kept && e.cleared) || (e.kept && s.cleared);
        const want = both ? ['', ''] : [s.val, e.val];
        const before = [STORED.start[sk], STORED.end[ek]];
        const after = await times(id);
        if ((want[0] === '') !== (want[1] === '')) {
          assert.deepEqual(after, before, 'a start without an end (or the reverse) is refused and nothing stored changes');
          assert.match(await lastToast(), /Give both a start and an end time, or neither/);
        } else if ((s.kept && !e.cleared && want[1] !== '' && ea === 'typed') || (e.kept && sa === 'typed')) {
          // A stored text beside a typed time: the command may keep the text or refuse the save. Either way nothing stored is lost.
          if (s.kept) assert.equal(after[0], STORED.start[sk], 'the kept start text is not lost');
          if (e.kept) assert.equal(after[1], STORED.end[ek], 'the kept end text is not lost');
        } else {
          assert.deepEqual(after, want);
        }
      });
    }
  });

  describe('a booking with instruments needs both times', () => {
    test('start "9:7", end 12:00: clearing the End box says so under the total, marks both boxes and Save refuses; nothing stored is lost', async () => {
      const id = await make({ start: '10:00', end: '12:00', inst: true });
      await sql("UPDATE meetings SET start_time='9:7', end_time='12:00' WHERE id=?", [id]);
      await openEdit(id);
      assert.equal(await text(`${T} #bke-bom-problems`), '', 'no complaint about the booking as it was stored');
      await page.fill(`${T} #bke-end`, '');
      await page.waitForTimeout(120);
      assert.match(await text(`${T} #bke-bom-problems`), /A booking with instruments or facility staff needs a start and an end time/);
      assert.equal(await page.evaluate(() => [...document.querySelectorAll('#bke-start, #bke-end')].map((b) => b.classList.contains('is-invalid')).join()), 'true,true');
      await save();
      assert.match(await lastToast(), /needs a start and an end time/);
      assert.deepEqual(await times(id), ['9:7', '12:00']);
      // typing a time back removes the complaint and the marks
      await page.fill(`${T} #bke-end`, '12:00');
      await page.waitForTimeout(120);
      assert.equal(await text(`${T} #bke-bom-problems`), '');
      assert.equal(await page.evaluate(() => document.querySelectorAll('#bke-start.is-invalid, #bke-end.is-invalid').length), 0);
    });
    test('both stored as text: clearing a box the person typed in asks for times too, and both stored texts stay', async () => {
      const id = await make({ start: '10:00', end: '12:00', inst: true });
      await sql("UPDATE meetings SET start_time='9:7', end_time='25:99' WHERE id=?", [id]);
      await openEdit(id);
      await page.fill(`${T} #bke-start`, '09:00');
      await page.fill(`${T} #bke-start`, '');
      await page.waitForTimeout(120);
      assert.match(await text(`${T} #bke-bom-problems`), /needs a start and an end time/);
      await save();
      assert.deepEqual(await times(id), ['9:7', '25:99']);
    });
    test('type a time in both boxes and the booking saves', async () => {
      const id = await make({ start: '10:00', end: '12:00', inst: true });
      await sql("UPDATE meetings SET start_time='9:7', end_time='12:00' WHERE id=?", [id]);
      await openEdit(id);
      await page.fill(`${T} #bke-start`, '09:30');
      await save();
      assert.equal(await lastToast(), 'Booking updated');
      assert.deepEqual(await times(id), ['09:30', '12:00']);
    });
  });

  describe('a staff member\'s window', () => {
    const WS = { start: { ok: '10:00', odd: '9:7' }, end: { ok: '11:00', odd: '25:99' } };
    const WT = { start: '10:30', end: '11:30' };
    const wside = (which, kind, action) => {
      if (action === 'untouched') return { val: WS[which][kind], kept: kind === 'odd', cleared: false };
      if (action === 'cleared') return { val: '', kept: false, cleared: true };
      return { val: WT[which], kept: false, cleared: false };
    };
    for (const sk of ['ok', 'odd']) for (const sa of ACTIONS) for (const ek of ['ok', 'odd']) for (const ea of ACTIONS) {
      test(`start ${sk === 'ok' ? 'a time' : '"9:7"'} ${sa}, end ${ek === 'ok' ? 'a time' : '"25:99"'} ${ea}`, async () => {
        const id = await make({ start: '09:00', end: '17:00', inst: true, staff: true });
        await sql('UPDATE meeting_staff SET start_time=?, end_time=? WHERE meeting_id=?', [WS.start[sk], WS.end[ek], id]);
        await openEdit(id);
        await act(`${T} .bom-staff-start[data-id="${F.staff}"]`, WS.start[sk], sa, WT.start);
        await act(`${T} .bom-staff-end[data-id="${F.staff}"]`, WS.end[ek], ea, WT.end);
        await save();
        const s = wside('start', sk, sa); const e = wside('end', ek, ea);
        // Both boxes blank, either end cleared, and the window holds a stored text the boxes cannot show: the whole booking window, both blank.
        // A box that holds a time (shown or typed) is sent as it reads.
        const odd = sk === 'odd' || ek === 'odd';
        const blank = (side) => side.kept || side.cleared;
        const both = odd && (s.cleared || e.cleared) && blank(s) && blank(e);
        const want = both ? ['', ''] : [s.val, e.val];
        const before = [WS.start[sk], WS.end[ek]];
        const after = await window(id);
        if ((want[0] === '') !== (want[1] === '')) {
          assert.deepEqual(after, before, 'a window with one end is refused and nothing stored changes');
        } else if ((s.kept && ea === 'typed') || (e.kept && sa === 'typed')) {
          if (s.kept) assert.equal(after[0], WS.start[sk], 'the kept start text is not lost');
          if (e.kept) assert.equal(after[1], WS.end[ek], 'the kept end text is not lost');
        } else {
          assert.deepEqual(after, want);
        }
      });
    }
  });

  /* The hint beside a stored text never promises it is kept when Save will clear it (1.16.1, fourth review). The wording is what Save will do:
     "type a time to replace it" while the end is left out of what is sent, "saving will clear it" when it is sent blank. */
  describe('the hint says what Save will do', () => {
    const KEPT = (t) => `Stored: ${t} — not a time; type a time to replace it.`;
    const CLEARS = (t) => `Stored: ${t} — not a time; saving will clear it.`;
    const hints = () => page.evaluate(() => ['#bke-start', '#bke-end'].map((s) => { const h = document.querySelector(s).parentElement.querySelector('.stored-time-hint'); return h ? { text: h.textContent, hidden: h.hidden, bdi: !!h.querySelector('bdi') } : null; }));
    test('two stored texts: type a time in End, clear it again: both hints say saving clears, and Save does', async () => {
      const id = await make({ start: '10:00', end: '12:00' });
      await sql("UPDATE meetings SET start_time='9:7', end_time='x1' WHERE id=?", [id]);
      await openEdit(id);
      let h = await hints();
      assert.equal(h[0].text, KEPT('9:7')); assert.equal(h[1].text, KEPT('x1'));
      await page.fill(`${T} #bke-end`, '11:00');
      h = await hints();
      assert.equal(h[1].hidden, true, 'a typed time hides its own hint');
      assert.equal(h[0].text, KEPT('9:7'), 'the start text is still kept while the end holds a time');
      await page.fill(`${T} #bke-end`, '');
      h = await hints();
      assert.equal(h[0].hidden, false); assert.equal(h[1].hidden, false);
      assert.equal(h[0].text, CLEARS('9:7')); assert.equal(h[1].text, CLEARS('x1'));
      assert.ok(h[0].bdi && h[1].bdi, 'the text stays in a bdi');
      await save();
      assert.deepEqual(await times(id), ['', '']);
    });
    test('one kept text and the other box cleared: the kept text\'s hint says saving clears it, and Save does', async () => {
      const id = await make({ start: '10:00', end: '12:00' });
      await sql("UPDATE meetings SET start_time='9:7', end_time='12:00' WHERE id=?", [id]);
      await openEdit(id);
      assert.equal((await hints())[0].text, KEPT('9:7'));
      await page.fill(`${T} #bke-end`, '');
      const h = await hints();
      assert.equal(h[0].text, CLEARS('9:7'));
      await save();
      assert.deepEqual(await times(id), ['', '']);
    });
    test('typing the cleared box back restores the kept wording, and Save keeps the text', async () => {
      const id = await make({ start: '10:00', end: '12:00' });
      await sql("UPDATE meetings SET start_time='9:7', end_time='12:00' WHERE id=?", [id]);
      await openEdit(id);
      await page.fill(`${T} #bke-end`, '');
      assert.equal((await hints())[0].text, CLEARS('9:7'));
      await page.fill(`${T} #bke-end`, '12:00');
      assert.equal((await hints())[0].text, KEPT('9:7'));
      await save();
      assert.equal((await times(id))[0], '9:7', 'the text the hint said was kept is kept');
    });
    test('a staff window: clearing the shown end makes the start text\'s hint say saving clears it, and Save does', async () => {
      const id = await make({ start: '09:00', end: '17:00', inst: true, staff: true });
      await sql("UPDATE meeting_staff SET start_time='9:7', end_time='11:00' WHERE meeting_id=?", [id]);
      await openEdit(id);
      const sh = () => text(`${T} #bke-bom-staff .stored-time-hint`);
      assert.equal(await sh(), 'Start time. ' + KEPT('9:7'));
      await page.fill(`${T} .bom-staff-end[data-id="${F.staff}"]`, '');
      assert.equal(await sh(), 'Start time. ' + CLEARS('9:7'));
      assert.equal(await page.evaluate(() => document.querySelector('#bke-bom-staff .stored-time-hint').hidden), false);
      await save();
      assert.deepEqual(await window(id), ['', '']);
    });
    test('a staff window: a typed start beside a cleared end is never thrown away: the dialog says the window needs both, and Save refuses', async () => {
      const id = await make({ start: '09:00', end: '17:00', inst: true, staff: true });
      await sql("UPDATE meeting_staff SET start_time='9:7', end_time='11:00' WHERE meeting_id=?", [id]);
      await openEdit(id);
      await page.fill(`${T} .bom-staff-start[data-id="${F.staff}"]`, '10:30');
      await page.fill(`${T} .bom-staff-end[data-id="${F.staff}"]`, '');
      await page.waitForTimeout(150);
      assert.equal(await page.inputValue(`${T} .bom-staff-start[data-id="${F.staff}"]`), '10:30');
      assert.match(await text(`${T} #bke-bom-problems`), /billing window needs both a start and an end time, or neither to bill the whole booking/);
      await save();
      assert.ok(await page.$(`${T} #bke-title`), 'the refused save leaves the dialog open');
      assert.deepEqual(await window(id), ['9:7', '11:00']);
    });
    test('a staff window left alone: the hint says kept, and the text stays', async () => {
      const id = await make({ start: '09:00', end: '17:00', inst: true, staff: true });
      await sql("UPDATE meeting_staff SET start_time='9:7', end_time='11:00' WHERE meeting_id=?", [id]);
      await openEdit(id);
      assert.equal(await text(`${T} #bke-bom-staff .stored-time-hint`), 'Start time. ' + KEPT('9:7'));
      await save();
      assert.deepEqual(await window(id), ['9:7', '11:00']);
    });
  });
});
