/* dialog-asks-like-save.spec.js — the booking dialog asks the way Save will see the booking, and shows stored odd text safely (1.16.1, third review).
 *
 *  F3  the Calendar's month cell lists its chips by the time of day, and shows the time padded (09:00, never 9:00).
 *  F4  a stored "time" holding a direction override is shown as a marker, inside <bdi>, so it cannot reverse the words around it; two labs that
 *      differ only by a character at the edge are told apart in the Group / Lab list and in the person's lab list.
 *  F7  the "Cancelled" badge of a service entry is the same on the project and on the Reports screen.
 *  F8  the live clash line and the live price ask about the booking the way Save does: a date or time the dialog cannot show is LEFT OUT of the
 *      question (the command then takes the stored value), never sent as a blank.
 *  F9  the person picks the lab that differs only by an edge character and the dialog sends that option's exact text.
 *
 * Assertions marked (needs the command change) read what the COMMAND answers for a left-out field or for a lab with an edge character; they hold
 * once the matching change in js/commands-bookings.js is merged. Every other assertion reads the REQUEST the dialog sends or what the page shows.
 */
'use strict';

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, setFlagScript, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('The booking dialog asks the way Save will see the booking', { skip }, () => {
  let browser, srv, page, F;
  const errors = [];
  const T = '.modal-dim:last-child';
  let n = 0;

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    await ctx.addInitScript(setFlagScript('admin-mode', '1'));
    page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
    F = await page.evaluate(() => {
      const lastId = () => DB.row('SELECT last_insert_rowid() AS id').id;
      DB.run("INSERT INTO instruments (name, status, cost, cost_unit) VALUES ('Ask Scope', 'Available', 200, 'time')");
      const scope = lastId();
      DB.run("INSERT INTO people (name, type, organization, is_staff, rate) VALUES ('Ann Ask', 'PhD', 'BioLab', 0, 0)");
      DB.run("INSERT INTO people (name, type, organization, is_staff, rate) VALUES ('Nia Nbsp', 'PhD', 'BioLab ', 0, 0)");
      DB.setGroupDiscount('BioLab', 20);
      DB.setGroupDiscount('BioLab ', 7);
      DB.run("INSERT INTO people (name, type, organization, is_staff, rate) VALUES ('Cy Cr', 'PhD', 'CrLab', 0, 0)");
      DB.run('INSERT INTO people (name, type, organization, is_staff, rate) VALUES (?, ?, ?, 0, 0)', ['Cora Cr', 'PhD', 'CrLab\r']);
      return { scope };
    });
  });
  after(async () => { if (browser) await browser.close(); if (srv) await srv.close(); });
  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => { UI.closeAllModals(); UI.storage.setItem('admin-mode', '1'); UI.storage.setItem('skip-single-instrument-prompt', '1'); App.route('dashboard'); });
    await page.waitForTimeout(80);
  });
  afterEach(() => assert.deepEqual(errors, [], 'no JavaScript error may reach the page'));

  const day = (k) => page.evaluate((x) => UI.todayPlusDays(x), k);
  const sql = (q, p) => page.evaluate(([s, a]) => DB.run(s, a || []), [q, p || []]);
  const text = (sel) => page.evaluate((s) => { const e = document.querySelector(s); return e ? e.textContent.replace(/\s+/g, ' ').trim() : null; }, sel);
  async function make(o) {
    n += 1;
    return page.evaluate(([o, k, F]) => {
      const r = Commands.run('bookings.create', Object.assign({ title: 'Ask ' + k, date: UI.todayPlusDays(300 + k), start: '10:00', end: '12:00', instruments: [{ id: F.scope }] }, o), { actor: 'ui', admin: true, confirmed: ['conflict'] });
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.id;
    }, [o, n, F]);
  }
  async function openEdit(id) {
    await page.evaluate((i) => { UI.closeAllModals(); document.body.insertAdjacentHTML('beforeend', `<button id="spec-open" data-act="edit-booking" data-id="${i}"></button>`); document.getElementById('spec-open').click(); document.getElementById('spec-open').remove(); }, id);
    await page.waitForSelector(`${T} #bke-title`);
    await page.waitForTimeout(150);
  }
  const spy = () => page.evaluate(() => {
    window.__calls = [];
    if (!window.__origRun) window.__origRun = Commands.run;
    Commands.run = function (name, input, ctx) {
      if (name === 'bookings.conflicts' || name === 'bookings.price') window.__calls.push([name, JSON.parse(JSON.stringify(input))]);
      return window.__origRun.apply(this, arguments);
    };
  });
  const calls = (name) => page.evaluate((nm) => window.__calls.filter((c) => c[0] === nm).map((c) => c[1]), name);
  const unspy = () => page.evaluate(() => { if (window.__origRun) Commands.run = window.__origRun; });

  /* ---------------- F8 ---------------- */
  test('F8: a booking stored with the date "2026/06/10": the live questions leave the date OUT, as Save does', async () => {
    const a = await make({});
    const b = await make({ title: 'Ask Neighbour', start: '11:00', end: '13:00', date: await day(302) });
    await sql("UPDATE meetings SET date='2026/06/10' WHERE id IN (?, ?)", [a, b]);
    await spy();
    try {
      await openEdit(a);
      assert.equal(await page.inputValue(`${T} #bke-date`), '', 'the box cannot show the stored date');
      await page.fill(`${T} #bke-start`, '10:30');
      await page.waitForTimeout(150);
      for (const name of ['bookings.conflicts', 'bookings.price']) {
        const asked = await calls(name);
        assert.ok(asked.length > 0, name + ' was asked');
        for (const input of asked) assert.equal('date' in input, false, `${name}: no date is sent for a stored date the box cannot show`);
      }
      assert.equal((await calls('bookings.conflicts')).slice(-1)[0].start, '10:30');
    } finally { await unspy(); }
  });

  test('F8 (needs the command change): the clash line of a booking stored with the date "2026/06/11" shows the clash that Save would refuse', async () => {
    const a = await make({});
    const b = await make({ title: 'Ask Neighbour 3', start: '11:00', end: '13:00' });
    await sql("UPDATE meetings SET date='2026/06/11' WHERE id IN (?, ?)", [a, b]);
    await openEdit(a);
    await page.fill(`${T} #bke-start`, '10:30');
    await page.waitForTimeout(150);
    assert.match(await text(`${T} #bke-conflicts`), /Conflict/);
  });

  test('F8: a booking stored with the start "9:7": the live questions leave the start OUT, keep the end, and a typed start is sent', async () => {
    const a = await make({});
    const b = await make({ title: 'Ask Neighbour 2', start: '11:00', end: '13:00' });
    await sql("UPDATE meetings SET date=(SELECT date FROM meetings WHERE id=?) WHERE id=?", [a, b]);
    await sql("UPDATE meetings SET start_time='9:7' WHERE id=?", [a]);
    await spy();
    try {
      await openEdit(a);
      await page.fill(`${T} #bke-title`, 'Ask renamed');
      await page.waitForTimeout(100);
      let asked = await calls('bookings.conflicts');
      assert.ok(asked.length > 0);
      for (const input of asked) { assert.equal('start' in input, false, 'a stored start the box cannot show is left out'); assert.equal(input.end, '12:00'); assert.equal(input.date, await page.inputValue(`${T} #bke-date`)); }
      for (const input of await calls('bookings.price')) assert.equal('start' in input, false, 'the price is asked the same way');
      await page.fill(`${T} #bke-start`, '10:30');
      await page.waitForTimeout(100);
      asked = await calls('bookings.conflicts');
      assert.equal(asked[asked.length - 1].start, '10:30');
    } finally { await unspy(); }
  });

  /* The stored start "9:7" is not a time, so the slot of this booking was never comparable with its neighbour's. What the dialog must do is
     agree with Save: a rename keeps the slot (no clash line, and Save stores it, the start untouched); a change of the end re-reads the times,
     so the dialog names the stored start under the total and Save refuses with the same sentence. */
  test('F8: a booking stored with the start "9:7": the dialog says what Save says, for a rename and for a changed end', async () => {
    const a = await make({});
    const b = await make({ title: 'Ask Neighbour 4', start: '11:00', end: '13:00' });
    await sql('UPDATE meetings SET date=(SELECT date FROM meetings WHERE id=?) WHERE id=?', [a, b]);
    await sql("UPDATE meetings SET start_time='9:7' WHERE id=?", [a]);
    const stored = () => page.evaluate((i) => DB.row('SELECT title, start_time, end_time FROM meetings WHERE id=?', [i]), a);
    const SAYS = 'The booking\'s start is stored as "9:7", which is not a time. Type a start time first.';

    await openEdit(a);
    await page.fill(`${T} #bke-title`, 'Ask renamed again');
    await page.waitForTimeout(150);
    assert.doesNotMatch(await text(`${T} #bke-conflicts`), /Conflict/);
    assert.equal(await text(`${T} #bke-bom-problems`), '');
    await page.click(`${T} [data-act="booking-edit-save"]`);
    await page.waitForTimeout(250);
    assert.deepEqual(await stored(), { title: 'Ask renamed again', start_time: '9:7', end_time: '12:00' });

    await openEdit(a);
    await page.fill(`${T} #bke-end`, '12:30');
    await page.waitForTimeout(150);
    assert.ok((await text(`${T} #bke-bom-problems`)).includes(SAYS), 'the dialog names the stored start before Save');
    await page.click(`${T} [data-act="booking-edit-save"]`);
    await page.waitForTimeout(250);
    assert.ok(await page.$(`${T} #bke-title`), 'the refused save leaves the dialog open');
    assert.deepEqual(await stored(), { title: 'Ask renamed again', start_time: '9:7', end_time: '12:00' });
  });

  test('F8: a stored start "9:7" with the End box cleared is asked as both blank, the way Save sends it', async () => {
    const a = await make({ instruments: [], start: '10:00', end: '12:00' });
    await sql("UPDATE meetings SET start_time='9:7' WHERE id=?", [a]);
    await spy();
    try {
      await openEdit(a);
      await page.fill(`${T} #bke-end`, '');
      await page.waitForTimeout(100);
      const last = (await calls('bookings.conflicts')).slice(-1)[0];
      assert.equal(last.start, '');
      assert.equal(last.end, '');
    } finally { await unspy(); }
  });

  /* ---------------- F4 ---------------- */
  test('F4: a stored time with a direction override shows as a marker inside <bdi>; it cannot reverse the hint', async () => {
    const a = await make({ instruments: [], start: '10:00', end: '12:00' });
    await sql("UPDATE meetings SET start_time=? WHERE id=?", ['9:7‮x', a]);
    await openEdit(a);
    const hint = await page.evaluate(() => { const h = document.querySelector('#bke-start').parentElement.querySelector('.stored-time-hint'); return { text: h.textContent, bdi: !!h.querySelector('bdi'), html: h.innerHTML }; });
    assert.equal(hint.text, 'Stored: 9:7[RLO]x — not a time; type a time to replace it.');
    assert.equal(hint.bdi, true);
    assert.doesNotMatch(hint.html, /‮/);
  });

  test('F4: "CrLab\\r" and "CrLab" are told apart in the Group / Lab list, and the option values stay exact', async () => {
    await openNew();
    const opts = await page.evaluate(() => [...document.querySelectorAll('#bk-group option')].map((o) => [o.value, o.textContent]));
    const cr = opts.find(([v]) => v === 'CrLab\r');
    const plain = opts.find(([v]) => v === 'CrLab');
    assert.ok(cr && plain, 'both labs are offered');
    assert.equal(plain[1], 'CrLab');
    assert.equal(cr[1], 'CrLab[CR]');
  });

  test('F9: "BioLab" and "BioLab<NBSP>" are two options with their own labels, and the person\'s lab list tells them apart too', async () => {
    await openNew();
    const opts = await page.evaluate(() => [...document.querySelectorAll('#bk-group option')].map((o) => [o.value, o.textContent]));
    assert.ok(opts.some(([v, t]) => v === 'BioLab' && t === 'BioLab'));
    assert.ok(opts.some(([v, t]) => v === 'BioLab ' && t === 'BioLab[U+00A0]'));
    await page.evaluate(() => { UI.closeAllModals(); document.body.insertAdjacentHTML('beforeend', '<button id="spec-open" data-act="add-person"></button>'); document.getElementById('spec-open').click(); document.getElementById('spec-open').remove(); });
    await page.waitForSelector(`${T} #p-org`);
    const orgs = await page.evaluate(() => [...document.querySelectorAll('#p-org option')].map((o) => [o.value, o.textContent]));
    assert.ok(orgs.some(([v, t]) => v === 'BioLab' && t === 'BioLab'));
    assert.ok(orgs.some(([v, t]) => v === 'BioLab ' && t === 'BioLab[U+00A0]'));
  });

  async function openNew() {
    await page.evaluate((d) => { UI.closeAllModals(); document.body.insertAdjacentHTML('beforeend', `<button id="spec-open" data-act="new-booking" data-date="${d}"></button>`); document.getElementById('spec-open').click(); document.getElementById('spec-open').remove(); }, await day(5));
    await page.waitForSelector(`${T} #bk-group`);
    await page.waitForTimeout(150);
  }

  test('F9: picking "BioLab<NBSP>" in New Booking sends that exact text and asks the price with it (the figures need the command change)', async () => {
    await openNew();
    await spy();
    try {
      await page.selectOption(`${T} #bk-group`, { value: 'BioLab ' });
      await page.waitForTimeout(150);
      const last = (await calls('bookings.price')).slice(-1)[0];
      assert.equal(last.groupOrg, 'BioLab ');
      await page.selectOption(`${T} #bk-group`, { value: 'BioLab' });
      await page.waitForTimeout(150);
      assert.equal((await calls('bookings.price')).slice(-1)[0].groupOrg, 'BioLab');
    } finally { await unspy(); }
  });

  test('F9: Edit Booking on a booking of "BioLab": picking "BioLab<NBSP>" asks the price with that exact text', async () => {
    const id = await make({ groupOrg: 'BioLab' });
    await openEdit(id);
    await spy();
    try {
      await page.selectOption(`${T} #bke-group`, { value: 'BioLab ' });
      await page.waitForTimeout(150);
      assert.equal((await calls('bookings.price')).slice(-1)[0].groupOrg, 'BioLab ');
    } finally { await unspy(); }
  });

  test('F9 (needs the command change): the cost panel shows the figures of "BioLab<NBSP>" before Save, and Save stores that lab', async () => {
    const id = await make({ groupOrg: 'BioLab' });
    await openEdit(id);
    await page.selectOption(`${T} #bke-group`, { value: 'BioLab ' });
    await page.waitForTimeout(150);
    assert.match(await text(`${T} #bke-bom-summary`), /Group discount \(BioLab\[U\+00A0\], 7%\)/);
    await page.click(`${T} [data-act="booking-edit-save"]`);
    await page.waitForTimeout(250);
    const m = await page.evaluate((i) => DB.row('SELECT group_org, group_discount_pct FROM meetings WHERE id=?', [i]), id);
    assert.deepEqual([m.group_org, m.group_discount_pct], ['BioLab ', 7]);
  });

  /* ---------------- F3 ---------------- */
  test('F3: the Calendar month cell lists 8:30, 9:00, 10:00 and 23:30 in that order, padded', async () => {
    const d = await day(0);
    const ids = {};
    for (const [t, s, e] of [['Cal Late', '23:00', '23:45'], ['Cal Ten', '10:00', '10:30'], ['Cal Nine', '09:00', '09:30'], ['Cal Half', '08:00', '08:45']]) ids[t] = await make({ title: t, date: d, start: s, end: e, instruments: [] });
    await sql("UPDATE meetings SET start_time='8:30', end_time='8:45' WHERE id=?", [ids['Cal Half']]);
    await sql("UPDATE meetings SET start_time='9:00' WHERE id=?", [ids['Cal Nine']]);
    await sql("UPDATE meetings SET start_time='23:30', end_time='23:45' WHERE id=?", [ids['Cal Late']]);
    await page.evaluate(() => { App.route('calendar'); Views.setCalMode('month'); Views.calToday(); });
    await page.waitForTimeout(300);
    const chips = await page.evaluate(() => [...document.querySelectorAll('.cal-cell.today .ev')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()).filter((t) => /Cal (Late|Ten|Nine|Half)/.test(t)));
    assert.deepEqual(chips.map((t) => t.replace(/^\S+\s+/, '')), ['08:30 Cal Half', '09:00 Cal Nine', '10:00 Cal Ten', '23:30 Cal Late']);
    const title = await page.evaluate(() => [...document.querySelectorAll('.cal-cell.today .ev')].find((e) => e.textContent.includes('Cal Nine')).getAttribute('title'));
    assert.match(title, /^09:00–09:30 Cal Nine/);
  });

  /* ---------------- F7 ---------------- */
  test('F7: a cancelled service entry carries the same badge (label, class, tooltip) on the project and on the Reports screen, charged or not', async () => {
    const pid = await page.evaluate(() => DB.row('SELECT id FROM projects ORDER BY id LIMIT 1').id);
    for (const retained of [1, 0]) {
      const desc = 'Badge entry ' + retained;
      await sql("INSERT INTO service_entries (project_id, description, date, qty, unit, rate, total_cost, is_cancelled, billing_retained) VALUES (?, ?, ?, 1, 'hour', 10, 10, 1, ?)", [pid, desc, await day(0), retained]);
      const badge = async (route, id) => {
        await page.evaluate(([r, i]) => { UI.closeAllModals(); App.route(r, i); }, [route, id]);
        await page.waitForTimeout(350);
        return page.evaluate((d) => { const row = [...document.querySelectorAll('#view tr')].find((r) => r.textContent.includes(d)); const b = row && row.querySelector('.cancelled-badge'); return b ? b.outerHTML : null; }, desc);
      };
      const onProject = await badge('project', pid);
      await page.evaluate(() => { Reports.setPreset && Reports.setPreset('year'); });
      const onReports = await badge('reports');
      assert.ok(onProject, 'the project shows the badge');
      assert.ok(onReports, 'the Reports screen shows the badge');
      assert.equal(onReports, onProject, 'one badge in both places');
      assert.match(onProject, retained ? /Cancelled · charged/ : />Cancelled</);
    }
  });
});
