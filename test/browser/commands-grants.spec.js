/* commands-grants.spec.js — the Grant and Service Entry dialogs, driven through a real browser.
 *
 * The rules themselves are proven in test/unit/commands-grants.test.js. What only a browser can
 * show is the other half: that each dialog hands its command the right fields, that a refusal
 * leaves the dialog open with nothing stored, that a confirmation appears (red button on Cancel
 * for a destructive one) with a name escaped exactly once, and that the refusals the owner added
 * (Admin Mode alone waives a charge, a cancelled entry's quantity and rate are locked, archived
 * projects and namesake grants ask first) are the ones a person actually meets.
 */
'use strict';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, setFlagScript, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('Grant and service entry dialogs save through the command layer', { skip }, () => {
  let browser, srv, page;
  const errors = [];

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    // The facility's side needs Admin Mode (owner's ruling A1); a test about it being off turns it off itself.
    await ctx.addInitScript(setFlagScript('admin-mode', '1'));
    page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
    // Fixtures that differ from each other in exactly one way.
    await page.evaluate(() => {
      DB.run("INSERT INTO people (name, type, is_staff, rate, is_retired) VALUES ('Sue Staff','Facility Staff',1,80,0)");
      DB.run("INSERT INTO people (name, type, is_staff, rate, is_retired) VALUES ('Rex Retired','Facility Staff',1,60,1)");
      DB.run("INSERT INTO people (name, type, is_staff, rate, is_retired) VALUES ('Nora Nonstaff','PhD',0,0,0)");
      DB.run("INSERT INTO instruments (name, status, is_retired) VALUES ('Old Spec Scope','Available',1)");
      DB.run("INSERT INTO grants (name, number, is_retired) VALUES ('Old Spec Grant','OS-1',1)");
      DB.run("INSERT INTO grants (name, number) VALUES ('Live Spec Grant','LS-1')");
      DB.run("INSERT INTO projects (code, title, status, is_archived) VALUES ('ARCH-1','Arch O''Proj <i>','Active',1)");
    });
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '1'); UI.closeAllModals(); });
    await page.evaluate(() => App.route('settings'));
    await page.waitForTimeout(150);
  });

  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });
  const modalCount = () => page.evaluate(() => document.querySelectorAll('.modal').length);
  const countRows = (table) => page.evaluate((t) => DB.row(`SELECT COUNT(*) AS c FROM ${t}`).c, table);
  const lastLog = () => page.evaluate(() => DB.row('SELECT actor, command, entity_id FROM change_log ORDER BY id DESC LIMIT 1'));
  const logCount = () => countRows('change_log');
  const grantByName = (name) => page.evaluate((n) => DB.row('SELECT * FROM grants WHERE name=?', [n]), name);
  const entryByDesc = (d) => page.evaluate((n) => DB.row('SELECT * FROM service_entries WHERE description=?', [n]), d);
  const personId = (name) => page.evaluate((n) => DB.row('SELECT id FROM people WHERE name=?', [n]).id, name);
  const projectId = (title) => page.evaluate((n) => DB.row('SELECT id FROM projects WHERE title=?', [n]).id, title);
  const grantUsers = (id) => page.evaluate((g) => DB.rows('SELECT person_id FROM grant_users WHERE grant_id=? ORDER BY person_id', [g]).map((r) => r.person_id), id);
  const setUsers = (ids) => page.evaluate((v) => document.querySelector('.modal .token-picker[data-kind="grant-users"]')._setSelected(v), ids);
  const isDanger = (sel) => page.evaluate((s) => document.querySelector(s).classList.contains('btn-danger'), sel);
  const top = '.modal-dim:last-child';
  const reopenSettings = async () => { await page.evaluate(() => { App.route('dashboard'); App.route('settings'); }); await page.waitForTimeout(200); };
  const openProject = async (id) => { await page.evaluate((i) => { App.route('dashboard'); App.route('project', i); }, id); await page.waitForTimeout(250); };
  const optionsOf = (sel) => page.evaluate((s) => [...document.querySelectorAll(`${s} option`)].map((o) => o.textContent.trim()), sel);

  /* ------------------------------ Add Grant ------------------------------ */

  test('add grant: a blank name is refused; the dialog stays open and nothing is stored', async () => {
    const before = await countRows('grants'); const logs = await logCount();
    await page.click('[data-act="add-grant"]');
    await page.click('.modal [data-act="g-save"]');
    assert.equal(await lastToast(), 'Grant name required');
    assert.equal(await modalCount(), 1);
    assert.equal(await countRows('grants'), before);
    assert.equal(await logCount(), logs);
    assert.deepEqual(errors, []);
  });

  test('add grant: the Allowed Users picker offers active people, retired ones are not offered', async () => {
    await page.click('[data-act="add-grant"]');
    const joined = (await optionsOf('.modal .token-picker[data-kind="grant-users"] .token-select')).join('|');
    assert.match(joined, /Sue Staff/);
    assert.match(joined, /Nora Nonstaff/, 'any active person, staff or not');
    assert.doesNotMatch(joined, /Rex Retired/);
  });

  test('add grant: every field reaches the database, users are linked, the change is logged', async () => {
    const sue = await personId('Sue Staff'); const nora = await personId('Nora Nonstaff');
    await page.click('[data-act="add-grant"]');
    await page.fill('.modal #g-name', "  Spec O'Grant <b> ");
    await page.fill('.modal #g-number', ' NIH-9 ');
    await page.fill('.modal #g-note', ' for the spec ');
    await setUsers([sue, nora]);
    await page.click('.modal [data-act="g-save"]');

    assert.equal(await lastToast(), 'Grant added');
    assert.equal(await modalCount(), 0);
    const g = await grantByName("Spec O'Grant <b>");
    assert.ok(g, 'the name is stored trimmed and unescaped');
    assert.deepEqual([g.number, g.note, g.is_retired], ['NIH-9', 'for the spec', 0]);
    assert.deepEqual(await grantUsers(g.id), [sue, nora].sort((a, b) => a - b));
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'grants.create', entity_id: g.id });
    assert.equal(await page.locator(`[data-act="edit-grant"][data-id="${g.id}"]`).count(), 1, 'the list re-rendered');
    assert.deepEqual(errors, []);
  });

  test('add grant: a namesake asks "Duplicate Name" first; Cancel adds nothing and keeps the dialog, Continue adds it', async () => {
    const before = await countRows('grants');
    await page.click('[data-act="add-grant"]');
    await page.fill('.modal #g-name', "spec o'grant <B>");
    await page.click('.modal [data-act="g-save"]');
    assert.equal(await page.textContent(`${top} .head`), 'Duplicate Name');
    assert.match(await page.textContent(`${top} .body`), /^There is already a grant named "Spec O'Grant <b>"\. Continue anyway\?/);
    assert.equal(await page.textContent(`${top} [data-act="yes"]`), 'Continue');
    await page.click(`${top} [data-act="no"]`);
    assert.equal(await countRows('grants'), before);
    assert.equal(await modalCount(), 1, 'the add dialog stays open');

    await page.click('.modal [data-act="g-save"]');
    await page.click(`${top} [data-act="yes"]`);
    assert.equal(await lastToast(), 'Grant added');
    assert.equal(await countRows('grants'), before + 1);
    assert.equal(await modalCount(), 0);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Edit Grant ------------------------------ */

  test('edit grant: opens with stored values; a blank name is refused; a change saves and replaces the users', async () => {
    const g = await grantByName('Live Spec Grant');
    const sue = await personId('Sue Staff'); const nora = await personId('Nora Nonstaff');
    await page.evaluate(([id, p]) => DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (?,?)', [id, p]), [g.id, sue]);
    await reopenSettings();
    await page.click(`[data-act="edit-grant"][data-id="${g.id}"]`);
    assert.equal(await page.inputValue('.modal #ge-name'), 'Live Spec Grant');
    assert.equal(await page.inputValue('.modal #ge-number'), 'LS-1');

    await page.fill('.modal #ge-name', '');
    await page.click('.modal [data-act="g-edit-save"]');
    assert.equal(await lastToast(), 'Grant name required');
    assert.equal(await modalCount(), 1);
    assert.equal((await grantByName('Live Spec Grant')).number, 'LS-1', 'nothing was stored');

    await page.fill('.modal #ge-name', 'Live Spec Grant');
    await page.fill('.modal #ge-number', 'LS-2');
    await page.fill('.modal #ge-note', 'edited');
    await setUsers([nora]);
    await page.click('.modal [data-act="g-edit-save"]');
    assert.equal(await lastToast(), 'Grant updated');
    assert.equal(await modalCount(), 0);
    const after = await grantByName('Live Spec Grant');
    assert.deepEqual([after.number, after.note], ['LS-2', 'edited']);
    assert.deepEqual(await grantUsers(g.id), [nora], 'the list the picker showed replaced the stored one');
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'grants.update', entity_id: g.id });
    assert.deepEqual(errors, []);
  });

  test('edit grant: an allowed user who has since retired stays on the grant when other fields are saved', async () => {
    const rex = await personId('Rex Retired');
    const gid = await page.evaluate((r) => {
      DB.run("INSERT INTO grants (name) VALUES ('Rex Grant')");
      const id = DB.row("SELECT id FROM grants WHERE name='Rex Grant'").id;
      DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (?,?)', [id, r]);
      return id;
    }, rex);
    await reopenSettings();
    await page.click(`[data-act="edit-grant"][data-id="${gid}"]`);
    await page.fill('.modal #ge-note', 'only the note changed');
    await page.click('.modal [data-act="g-edit-save"]');
    assert.equal(await lastToast(), 'Grant updated');
    assert.deepEqual(await grantUsers(gid), [rex]);
    assert.deepEqual(errors, []);
  });

  test('edit grant: renaming onto another grant\'s name asks first; an edit that keeps the name does not', async () => {
    const g = await grantByName('Rex Grant');
    await page.click(`[data-act="edit-grant"][data-id="${g.id}"]`);
    await page.fill('.modal #ge-name', 'live spec grant');
    await page.click('.modal [data-act="g-edit-save"]');
    assert.equal(await page.textContent(`${top} .head`), 'Duplicate Name');
    await page.click(`${top} [data-act="no"]`);
    assert.equal((await grantByName('Rex Grant')).id, g.id, 'Cancel leaves the old name');
    assert.equal(await modalCount(), 1);

    await page.fill('.modal #ge-name', 'Rex Grant');
    await page.fill('.modal #ge-note', 'no question asked');
    await page.click('.modal [data-act="g-edit-save"]');
    assert.equal(await lastToast(), 'Grant updated');
    assert.equal(await modalCount(), 0);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Retire, delete, restore ------------------------------ */

  test('a grant nothing refers to: a Delete confirmation, red button on Cancel, name escaped once; Cancel keeps, Delete removes', async () => {
    const sue = await personId('Sue Staff');
    const gid = await page.evaluate((p) => {
      DB.run("INSERT INTO grants (name) VALUES ('Del O''Hara <i>')");
      const id = DB.row("SELECT id FROM grants WHERE name='Del O''Hara <i>'").id;
      DB.run('INSERT INTO grant_users (grant_id, person_id) VALUES (?,?)', [id, p]);
      return id;
    }, sue);
    await reopenSettings();
    const btn = `[data-act="retire-grant"][data-id="${gid}"]`;

    await page.click(btn);
    assert.equal(await page.textContent(`${top} .head`), 'Delete Grant');
    assert.equal(await page.textContent(`${top} .body`), `"Del O'Hara <i>" isn't referenced by any project or booking, so there's no history to keep. Deleting it also removes its 1 allowed user. Delete permanently?`);
    assert.equal(await isDanger(`${top} [data-act="no"]`), true);
    assert.equal(await isDanger(`${top} [data-act="yes"]`), false);
    assert.equal(await page.textContent(`${top} [data-act="yes"]`), 'Delete');
    await page.click(`${top} [data-act="no"]`);
    assert.ok(await grantByName("Del O'Hara <i>"), 'Cancel must keep it');

    await page.click(btn);
    await page.click(`${top} [data-act="yes"]`);
    assert.equal(await lastToast(), 'Grant deleted');
    assert.equal(await grantByName("Del O'Hara <i>"), null);
    assert.deepEqual(await grantUsers(gid), [], 'its allowed users went with it');
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'grants.retire', entity_id: gid });
    assert.equal(await page.locator(btn).count(), 0, 'the list re-rendered');
    assert.deepEqual(errors, []);
  });

  test('a grant with history: a Retire confirmation (neutral Cancel), then Restore; the records keep their grant', async () => {
    const gid = await page.evaluate(() => {
      DB.run("INSERT INTO grants (name) VALUES ('Billed O''Grant <b>')");
      const id = DB.row("SELECT id FROM grants WHERE name='Billed O''Grant <b>'").id;
      DB.run('UPDATE projects SET grant_id=? WHERE id=1', [id]);
      DB.run("INSERT INTO service_entries (grant_id, date, description, qty, unit, rate, total_cost) VALUES (?, '2026-03-05', 'Billed entry', 1, 'hour', 10, 10)", [id]);
      return id;
    });
    await reopenSettings();
    const retire = `[data-act="retire-grant"][data-id="${gid}"]`;
    const restore = `[data-act="restore-grant"][data-id="${gid}"]`;
    assert.equal(await page.locator(restore).count(), 0);

    await page.click(retire);
    assert.equal(await page.textContent(`${top} .head`), 'Retire Grant');
    assert.match(await page.textContent(`${top} .body`), /^"Billed O'Grant <b>" is billed on 1 project, billed on 1 service entry\. Those records are history/);
    assert.equal(await page.textContent(`${top} [data-act="yes"]`), 'Retire');
    assert.equal(await isDanger(`${top} [data-act="no"]`), false);
    await page.click(`${top} [data-act="no"]`);
    assert.equal((await grantByName("Billed O'Grant <b>")).is_retired, 0, 'Cancel leaves it');

    await page.click(retire);
    await page.click(`${top} [data-act="yes"]`);
    assert.equal(await lastToast(), "Billed O'Grant <b> retired");
    assert.equal((await grantByName("Billed O'Grant <b>")).is_retired, 1);
    assert.equal(await page.evaluate((g) => DB.row('SELECT grant_id FROM projects WHERE id=1').grant_id === g, gid), true, 'the project keeps it');
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'grants.retire', entity_id: gid });
    assert.equal(await page.locator(retire).count(), 0);

    await page.click(restore);
    assert.equal(await lastToast(), "Billed O'Grant <b> restored");
    assert.equal((await grantByName("Billed O'Grant <b>")).is_retired, 0);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'grants.restore', entity_id: gid });
    assert.equal(await page.locator(retire).count(), 1);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ New Service Entry ------------------------------ */

  test('new entry: a blank description, then a negative quantity, are refused; nothing is stored', async () => {
    const before = await countRows('service_entries'); const logs = await logCount();
    await openProject(1);
    await page.click('[data-act="add-service-entry"]');
    await page.click('.modal [data-act="se-save"]');
    assert.equal(await lastToast(), 'Description required');
    assert.equal(await modalCount(), 1);

    await page.fill('.modal #se-desc', 'Never saved');
    await page.fill('.modal #se-qty', '-2');
    await page.click('.modal [data-act="se-save"]');
    assert.equal(await lastToast(), 'Quantity cannot be negative');
    await page.fill('.modal #se-qty', '2');
    await page.fill('.modal #se-rate', '-1');
    await page.click('.modal [data-act="se-save"]');
    assert.equal(await lastToast(), 'Rate cannot be negative');
    assert.equal(await modalCount(), 1);
    assert.equal(await countRows('service_entries'), before);
    assert.equal(await logCount(), logs);
    assert.deepEqual(errors, []);
  });

  test('new entry: the selects offer only what the command accepts (active staff, live instruments and grants)', async () => {
    await openProject(1);
    await page.click('[data-act="add-service-entry"]');
    const staff = (await optionsOf('.modal #se-staff')).join('|');
    assert.match(staff, /Sue Staff/);
    assert.doesNotMatch(staff, /Rex Retired/);
    assert.doesNotMatch(staff, /Nora Nonstaff/);
    assert.doesNotMatch((await optionsOf('.modal #se-inst')).join('|'), /Old Spec Scope/);
    const grants = (await optionsOf('.modal #se-grant')).join('|');
    assert.match(grants, /Live Spec Grant/);
    assert.doesNotMatch(grants, /Old Spec Grant/);
    assert.equal(await page.inputValue('.modal #se-project'), '1', 'the project the button sat on is preselected');
  });

  test('new entry: picking staff prefills the rate; every field reaches the database; the total is quantity x rate', async () => {
    const sue = await personId('Sue Staff'); const grant = (await grantByName('Live Spec Grant')).id;
    const inst = await page.evaluate(() => DB.row('SELECT id FROM instruments WHERE is_retired=0 LIMIT 1').id);
    await openProject(1);
    await page.click('[data-act="add-service-entry"]');
    await page.fill('.modal #se-desc', "  Prep O'Neil <b>x</b> ");
    await page.fill('.modal #se-date', '2026-04-02');
    await page.selectOption('.modal #se-staff', String(sue));
    assert.equal(await page.inputValue('.modal #se-rate'), '80', 'the staff member\'s own rate');
    await page.selectOption('.modal #se-grant', String(grant));
    await page.selectOption('.modal #se-inst', String(inst));
    await page.fill('.modal #se-qty', '2.5');
    await page.selectOption('.modal #se-unit', 'sample');
    assert.match(await page.textContent('.modal #se-total'), /200\.00/, 'the live total');
    await page.click('.modal [data-act="se-save"]');

    assert.equal(await lastToast(), 'Service entry saved');
    assert.equal(await modalCount(), 0);
    const e = await entryByDesc("Prep O'Neil <b>x</b>");
    assert.ok(e, 'the description is stored trimmed and unescaped');
    assert.deepEqual(
      [e.project_id, e.grant_id, e.person_id, e.instrument_id, e.date, e.qty, e.unit, e.rate, e.total_cost, e.is_cancelled],
      [1, grant, sue, inst, '2026-04-02', 2.5, 'sample', 80, 200, 0]
    );
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'serviceEntries.create', entity_id: e.id });
    assert.equal(await page.locator(`[data-act="edit-service-entry"][data-id="${e.id}"]`).count(), 1, 'the project page re-rendered');
    assert.deepEqual(errors, []);
  });

  test('new entry: a facility-wide entry (no project, no staff) is saved with nulls, not zeros or empty strings', async () => {
    await openProject(1);
    await page.click('[data-act="add-service-entry"]');
    await page.fill('.modal #se-desc', 'Facility wide');
    await page.selectOption('.modal #se-project', '');
    await page.click('.modal [data-act="se-save"]');
    assert.equal(await lastToast(), 'Service entry saved');
    const e = await entryByDesc('Facility wide');
    assert.deepEqual([e.project_id, e.grant_id, e.person_id, e.instrument_id, e.qty, e.rate, e.total_cost], [null, null, null, null, 1, 0, 0]);
    assert.deepEqual(errors, []);
  });

  test('new entry on an archived project asks "Project Archived" first; Cancel stores nothing, Add Anyway stores it', async () => {
    const arch = await projectId("Arch O'Proj <i>");
    const before = await countRows('service_entries');
    await openProject(arch);
    await page.click('[data-act="add-service-entry"]');
    await page.fill('.modal #se-desc', 'On archive');
    await page.click('.modal [data-act="se-save"]');
    assert.equal(await page.textContent(`${top} .head`), 'Project Archived');
    assert.equal(await page.textContent(`${top} .body`), `"Arch O'Proj <i>" is archived. Add this to it anyway?`);
    assert.equal(await page.textContent(`${top} [data-act="yes"]`), 'Add Anyway');
    await page.click(`${top} [data-act="no"]`);
    assert.equal(await countRows('service_entries'), before);
    assert.equal(await modalCount(), 1, 'the dialog stays open');

    await page.click('.modal [data-act="se-save"]');
    await page.click(`${top} [data-act="yes"]`);
    assert.equal(await lastToast(), 'Service entry saved');
    assert.equal((await entryByDesc('On archive')).project_id, arch);
    assert.equal(await modalCount(), 0);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Edit Service Entry ------------------------------ */

  const LOCKED_HINT = 'Quantity, rate and exact hours are locked while this entry is cancelled, and so is a change to how it is billed (adding or removing the staff member of staff time in hours, or changing the unit to or from hour). Reinstate it to change them.';
  const makeEntry = (o) => page.evaluate((x) => {
    DB.run(`INSERT INTO service_entries (project_id, grant_id, person_id, instrument_id, date, description, qty, unit, rate, total_cost, is_cancelled, cancelled_at, billing_retained)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [x.project_id == null ? null : x.project_id, x.grant_id || null, x.person_id || null, x.instrument_id || null, x.date !== undefined ? x.date : '2026-03-05', x.description, x.qty, 'hour', x.rate, x.total, x.cancelled ? 1 : 0, x.cancelled ? '2026-03-06 10:00:00' : '', x.retained ? 1 : 0]);
    return DB.row('SELECT last_insert_rowid() AS id').id;
  }, o);

  test('edit entry: a legacy row (2 x 10, stored total 999) opens showing 999, keeps it through a description-only save, and re-prices once quantity changes (S4: lowering needs Admin Mode)', async () => {
    const id = await makeEntry({ project_id: 1, description: 'Legacy total', qty: 2, rate: 10, total: 999 });
    await openProject(1);
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    assert.equal(await page.textContent('.modal #see-total'), '$999.00', 'the STORED total, not 2 x 10');
    await page.fill('.modal #see-desc', 'Legacy total, renamed');
    assert.equal(await page.textContent('.modal #see-total'), '$999.00', 'editing the description moves nothing');
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Service entry updated');
    assert.equal((await entryByDesc('Legacy total, renamed')).total_cost, 999);

    await page.evaluate(() => UI.storage.setItem('admin-mode', '1'));
    await openProject(1);
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    assert.equal(await page.textContent('.modal #see-total'), '$999.00');
    await page.fill('.modal #see-qty', '3');
    assert.equal(await page.textContent('.modal #see-total'), '$30.00', 'the live quantity x rate once quantity is edited');
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Service entry updated');
    const e = await entryByDesc('Legacy total, renamed');
    assert.deepEqual([e.qty, e.rate, e.total_cost], [3, 10, 30]);
    assert.deepEqual(errors, []);
  });

  test('edit entry: with Admin Mode on there is no "lowering needs Admin Mode" hint any more, and lowering a charge works; with it off the row button is disabled (ruling A1)', async () => {
    const id = await makeEntry({ project_id: 1, description: 'Lowered entry', qty: 2, rate: 50, total: 100 });
    await openProject(1);
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    assert.equal(await page.locator('.modal #see-admin-hint').count(), 0, 'the whole entry needs Admin Mode, so there is nothing to say about lowering');
    await page.fill('.modal #see-qty', '1');
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Service entry updated');
    assert.equal((await entryByDesc('Lowered entry')).total_cost, 50);
    await page.evaluate(() => UI.storage.setItem('admin-mode', '0'));
    await openProject(1);
    const btn = page.locator(`[data-act="edit-service-entry"][data-id="${id}"]`);
    assert.equal(await btn.isDisabled(), true);
    assert.match(await btn.getAttribute('title'), /^Turn on Admin Mode/);
    assert.deepEqual(errors, []);
  });

  test('edit entry: a date stored as 2026/11/05 or blank is not overwritten by an edit of another field; a shown date that is cleared becomes today (the command\'s rule)', async () => {
    const bad = await makeEntry({ project_id: 1, description: 'Odd date', qty: 1, rate: 5, total: 5, date: '2026/11/05' });
    const blank = await makeEntry({ project_id: 1, description: 'Blank date', qty: 1, rate: 5, total: 5, date: '' });
    const good = await makeEntry({ project_id: 1, description: 'Good date', qty: 1, rate: 5, total: 5, date: '2026-03-05' });
    await openProject(1);
    for (const [id, was] of [[bad, '2026/11/05'], [blank, '']]) {
      await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
      assert.equal(await page.inputValue('.modal #see-date'), '', 'the input cannot show it');
      await page.fill('.modal #see-desc', `Renamed ${id}`);
      await page.click('.modal [data-act="se-edit-save"]');
      assert.equal(await lastToast(), 'Service entry updated');
      assert.equal(await page.evaluate((i) => DB.row('SELECT date FROM service_entries WHERE id=?', [i]).date, id), was);
    }
    await page.click(`[data-act="edit-service-entry"][data-id="${good}"]`);
    assert.equal(await page.inputValue('.modal #see-date'), '2026-03-05');
    await page.fill('.modal #see-date', '');
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Service entry updated');
    assert.equal(await page.evaluate((i) => DB.row('SELECT date FROM service_entries WHERE id=?', [i]).date, good), await page.evaluate(() => UI.today()));
    assert.deepEqual(errors, []);
  });

  test('edit entry: opens with stored values, refuses a bad change, then saves and re-prices', async () => {
    const id = await makeEntry({ project_id: 1, description: 'To edit', qty: 2, rate: 50, total: 100 });
    await openProject(1);
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    assert.equal(await page.inputValue('.modal #see-desc'), 'To edit');
    assert.equal(await page.inputValue('.modal #see-qty'), '2');

    await page.fill('.modal #see-desc', '');
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Description required');
    await page.fill('.modal #see-desc', 'To edit');
    await page.fill('.modal #see-rate', '-3');
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Rate cannot be negative');
    assert.equal(await modalCount(), 1);
    assert.equal((await entryByDesc('To edit')).rate, 50, 'nothing was stored');

    // A dialog can outlive the switch: with Admin Mode turned off while it is open, Save is
    // refused by the command (ruling A1) with the reason and where the switch is, and nothing moves.
    await page.fill('.modal #see-desc', 'Edited entry');
    await page.fill('.modal #see-qty', '3');
    await page.fill('.modal #see-rate', '12.5');
    await page.evaluate(() => UI.storage.setItem('admin-mode', '0'));
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Only Admin Mode can edit a service entry. Turn on Admin Mode with the switch in the top bar.');
    assert.equal(await modalCount(), 1);
    assert.equal((await entryByDesc('To edit')).total_cost, 100, 'nothing was stored');
    // With Admin Mode on, lowering the charge (2 x 50 = 100 → 3 x 12.5 = 37.50) is allowed.
    await page.evaluate(() => UI.storage.setItem('admin-mode', '1'));
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Service entry updated');
    assert.equal((await entryByDesc('Edited entry')).total_cost, 37.5);
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    await page.fill('.modal #see-rate', '40');
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Service entry updated');
    assert.equal(await modalCount(), 0);
    const e = await entryByDesc('Edited entry');
    assert.deepEqual([e.id, e.qty, e.rate, e.total_cost, e.project_id], [id, 3, 40, 120, 1]);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'serviceEntries.update', entity_id: id });
    assert.deepEqual(errors, []);
  });

  test('edit entry: a staff member who has since retired stays on the entry and in the list; other fields save', async () => {
    const rex = await personId('Rex Retired');
    const id = await makeEntry({ project_id: 1, person_id: rex, description: 'Rex did this', qty: 1, rate: 60, total: 60 });
    await openProject(1);
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    assert.match((await optionsOf('.modal #see-staff')).join('|'), /Rex Retired \(Retired\)/);
    assert.equal(await page.inputValue('.modal #see-staff'), String(rex));
    await page.fill('.modal #see-desc', 'Rex did this, noted');
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Service entry updated');
    assert.equal((await entryByDesc('Rex did this, noted')).person_id, rex);
    assert.deepEqual(errors, []);
  });

  test('edit entry: moving onto an archived project asks first; an entry already on it is not asked', async () => {
    const arch = await projectId("Arch O'Proj <i>");
    const id = await makeEntry({ project_id: 1, description: 'Mover', qty: 1, rate: 5, total: 5 });
    await openProject(1);
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    await page.selectOption('.modal #see-project', String(arch));
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await page.textContent(`${top} .head`), 'Project Archived');
    await page.click(`${top} [data-act="no"]`);
    assert.equal((await entryByDesc('Mover')).project_id, 1, 'Cancel leaves it where it was');
    assert.equal(await modalCount(), 1);
    await page.click('.modal [data-act="se-edit-save"]');
    await page.click(`${top} [data-act="yes"]`);
    assert.equal(await lastToast(), 'Service entry updated');
    assert.equal((await entryByDesc('Mover')).project_id, arch);

    // Now it is on the archived project: editing it (even re-saving the same project) does not ask.
    await openProject(arch);
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    await page.fill('.modal #see-desc', 'Mover, renamed');
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Service entry updated');
    assert.equal(await modalCount(), 0, 'no question was asked');
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Cancel and reinstate ------------------------------ */

  test('cancel without Admin Mode: the row button is disabled and, switched back on from the page, is refused with the toast; nothing is cancelled (ruling A1)', async () => {
    const id = await makeEntry({ project_id: 1, description: "Charged O'Neil <b>", qty: 2, rate: 50, total: 100 });
    await page.evaluate(() => UI.storage.setItem('admin-mode', '0'));
    await openProject(1);
    const btn = `[data-act="se-cancel"][data-id="${id}"]`;
    assert.equal(await page.locator(btn).isDisabled(), true);
    await page.evaluate((sel) => document.querySelector(sel).removeAttribute('disabled'), btn);
    const logs = await logCount();
    await page.click(btn);
    assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to cancel a service entry.');
    assert.equal(await modalCount(), 0, 'no confirmation was asked');
    assert.equal((await entryByDesc("Charged O'Neil <b>")).is_cancelled, 0);
    assert.equal(await logCount(), logs);
    assert.deepEqual(errors, []);
  });

  test('cancel in Admin Mode: the three-button dialog; Keep Entry leaves, Waive drops the charge, Keep keeps it', async () => {
    const a = await makeEntry({ project_id: 1, description: "Waive O'Neil <b>", qty: 2, rate: 50, total: 100 });
    const b = await makeEntry({ project_id: 1, description: 'Keep me', qty: 1, rate: 30, total: 30 });
    await page.evaluate(() => UI.storage.setItem('admin-mode', '1'));
    await openProject(1);

    await page.click(`[data-act="se-cancel"][data-id="${a}"]`);
    assert.equal(await page.textContent(`${top} .head`), 'Cancel Service Entry');
    assert.equal(await page.textContent(`${top} .body`), `"Waive O'Neil <b>" stays on the record either way — does its $100.00 charge still count toward Project Costs?`);
    assert.equal(await page.textContent(`${top} [data-act="abort"]`), 'Keep Entry');
    assert.equal(await isDanger(`${top} [data-act="abort"]`), true, 'the red button is the way out');
    assert.equal(await page.textContent(`${top} [data-act="waive"]`), 'Cancel & Waive Charge');
    assert.equal(await page.textContent(`${top} [data-act="keep"]`), 'Cancel & Keep Charge');
    await page.click(`${top} [data-act="abort"]`);
    assert.equal((await entryByDesc("Waive O'Neil <b>")).is_cancelled, 0);
    assert.equal(await modalCount(), 0);

    await page.click(`[data-act="se-cancel"][data-id="${a}"]`);
    await page.click(`${top} [data-act="waive"]`);
    await page.waitForTimeout(100);
    assert.equal(await lastToast(), 'Service entry cancelled');
    let e = await entryByDesc("Waive O'Neil <b>");
    assert.deepEqual([e.is_cancelled, e.billing_retained], [1, 0]);

    await page.click(`[data-act="se-cancel"][data-id="${b}"]`);
    await page.click(`${top} [data-act="keep"]`);
    await page.waitForTimeout(100);
    assert.equal(await lastToast(), 'Service entry cancelled — charge kept');
    e = await entryByDesc('Keep me');
    assert.deepEqual([e.is_cancelled, e.billing_retained], [1, 1]);
    assert.deepEqual(errors, []);
  });

  test('cancel an entry with no charge: a plain confirmation, charge-free wording', async () => {
    await page.evaluate(() => UI.storage.setItem('admin-mode', '1'));
    const id = await makeEntry({ project_id: 1, description: 'Free of charge', qty: 0, rate: 0, total: 0 });
    await openProject(1);
    await page.click(`[data-act="se-cancel"][data-id="${id}"]`);
    assert.equal(await page.textContent(`${top} .body`), `Cancel "Free of charge"? It stays on the record; there's no charge to reconcile.`);
    assert.equal(await page.textContent(`${top} [data-act="yes"]`), 'Cancel Entry');
    await page.click(`${top} [data-act="yes"]`);
    assert.equal(await lastToast(), 'Service entry cancelled');
    const e = await entryByDesc('Free of charge');
    assert.deepEqual([e.is_cancelled, e.billing_retained], [1, 0]);
    assert.deepEqual(errors, []);
  });

  test('cancel from inside the edit dialog closes the dialog and refreshes the page', async () => {
    const id = await makeEntry({ project_id: 1, description: 'Cancel from dialog', qty: 1, rate: 20, total: 20 });
    await openProject(1);
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    assert.equal(await page.locator('.modal [data-act="se-reinstate"]').count(), 0);
    await page.click('.modal [data-act="se-cancel"]');
    await page.click(`${top} [data-act="keep"]`);
    await page.waitForTimeout(100);
    assert.equal(await lastToast(), 'Service entry cancelled — charge kept');
    assert.equal(await modalCount(), 0, 'both the confirmation and the edit dialog are gone');
    assert.equal(await page.locator(`[data-act="se-reinstate"][data-id="${id}"]`).count(), 1);
    assert.deepEqual(errors, []);
  });

  test('a cancelled entry: quantity and rate are disabled with a hint, everything else still saves, and only Reinstate is offered', async () => {
    const sue = await personId('Sue Staff'); const rex = await personId('Rex Retired');
    // Issue #72 review: the entry holds a staff member (Rex), so picking Sue is one staff member for another, which a cancelled
    // entry still allows; adding a staff member to an entry in hours would switch the hour rule and is refused (next test).
    const id = await makeEntry({ project_id: 1, person_id: rex, description: 'Cancelled one', qty: 2, rate: 50, total: 100, cancelled: true, retained: true });
    await openProject(1);
    assert.equal(await page.locator(`[data-act="se-cancel"][data-id="${id}"]`).count(), 0, 'no row button routes a cancelled entry to cancel');
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    assert.equal(await page.locator('.modal #see-qty').isDisabled(), true);
    assert.equal(await page.locator('.modal #see-rate').isDisabled(), true);
    assert.equal(await page.locator('.modal #see-desc').isDisabled(), false);
    assert.equal(await page.locator('.modal #see-exact').isDisabled(), true, 'the exact-hours opt-out is locked with them (issue #72)');
    assert.equal(await page.textContent('.modal #see-locked-hint'), LOCKED_HINT);
    assert.equal(await page.locator('.modal [data-act="se-cancel"]').count(), 0);
    assert.equal(await page.locator('.modal [data-act="se-reinstate"]').count(), 1);

    // Picking another staff member must not repaint the locked rate.
    await page.selectOption('.modal #see-staff', String(sue));
    assert.equal(await page.inputValue('.modal #see-rate'), '50');
    await page.fill('.modal #see-desc', 'Cancelled one, renamed');
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Service entry updated');
    assert.equal(await modalCount(), 0);
    const e = await entryByDesc('Cancelled one, renamed');
    assert.deepEqual([e.person_id, e.qty, e.rate, e.total_cost, e.is_cancelled, e.billing_retained], [sue, 2, 50, 100, 1, 1], 'money and cancellation are untouched');
    assert.equal(e.billed_hours, null, 'another staff member on a cancelled entry does not bill it again');
    assert.deepEqual(errors, []);
  });

  test('(issue #72 review) a cancelled entry: removing the staff member or moving the unit off hour is shown refused live, Save refuses with the field marked, and Reinstate unlocks it', async () => {
    const sue = await personId('Sue Staff');
    const id = await makeEntry({ project_id: 1, person_id: sue, description: 'Locked mode', qty: 0.4, rate: 100, total: 100, cancelled: true, retained: true });
    await page.evaluate((x) => DB.run('UPDATE service_entries SET billed_hours = 1 WHERE id = ?', [x]), id);
    const stored = async () => { const e = await entryByDesc('Locked mode'); return [e.person_id, e.unit, e.total_cost, e.billed_hours, e.is_cancelled]; };
    await openProject(1);
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    assert.equal(await page.textContent('.modal #see-hours'), 'worked 0.4 h · billed 1 h');
    const staffMsg = 'This service entry is cancelled. Reinstate it to add or remove its staff member: on staff time in hours that changes how it is billed.';
    const unitMsg = 'This service entry is cancelled. Reinstate it to change its unit to or from hour: with a staff member that changes how it is billed.';

    await page.selectOption('.modal #see-staff', '');
    assert.equal(await page.textContent('.modal #see-hours'), staffMsg, 'the live line gives the refusal Save would');
    assert.equal(await page.textContent('.modal #see-total'), '—');
    assert.equal(await page.locator('.modal #see-staff.is-invalid').count(), 1);
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), staffMsg);
    assert.equal(await modalCount(), 1, 'the dialog stays open');
    assert.equal(await page.locator('.modal #see-staff.is-invalid').count(), 1);
    assert.deepEqual(await stored(), [sue, 'hour', 100, 1, 1], 'nothing is stored');

    await page.selectOption('.modal #see-staff', String(sue));
    assert.equal(await page.textContent('.modal #see-hours'), 'worked 0.4 h · billed 1 h');
    assert.equal(await page.locator('.modal #see-staff.is-invalid').count(), 0, 'putting it back clears the mark');
    await page.selectOption('.modal #see-unit', 'sample');
    assert.equal(await page.textContent('.modal #see-hours'), unitMsg);
    assert.equal(await page.locator('.modal #see-unit.is-invalid').count(), 1);
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), unitMsg);
    assert.deepEqual(await stored(), [sue, 'hour', 100, 1, 1]);

    // Reinstating from inside the dialog unlocks it: the same change then saves and bills the entry by the rule it ends up under.
    await page.click('.modal [data-act="se-reinstate"]');
    assert.equal(await lastToast(), 'Service entry reinstated');
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    assert.equal(await page.locator('.modal #see-locked-hint').count(), 0);
    await page.selectOption('.modal #see-unit', 'sample');
    assert.equal(await page.textContent('.modal #see-total'), '$40.00');
    assert.equal(await page.locator('.modal #see-unit.is-invalid').count(), 0);
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Service entry updated');
    assert.deepEqual(await stored(), [sue, 'sample', 40, null, 0]);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Issue #72: staff hours billed like a booking ------------------------------ */

  test('(issue #72) new entry: staff time in hours shows "worked 0.4 h · billed 1 h" live, from the command, and saves both figures', async () => {
    const sue = await personId('Sue Staff');
    await openProject(1);
    await page.click('[data-act="add-service-entry"]');
    await page.fill('.modal #se-desc', 'Staff hours 72');
    await page.selectOption('.modal #se-staff', String(sue));
    await page.selectOption('.modal #se-unit', 'hour');
    await page.fill('.modal #se-rate', '100');
    await page.fill('.modal #se-qty', '0.4');
    assert.equal(await page.textContent('.modal #se-total'), '$100.00');
    assert.equal(await page.textContent('.modal #se-hours'), 'worked 0.4 h · billed 1 h');
    await page.fill('.modal #se-qty', '1.1');
    assert.equal(await page.textContent('.modal #se-total'), '$200.00');
    assert.equal(await page.textContent('.modal #se-hours'), 'worked 1.1 h · billed 2 h');
    // The opt-out bills the hours as worked; a unit that is not hour, or no staff member, is quantity x rate with no hours line.
    await page.check('.modal #se-exact');
    assert.equal(await page.textContent('.modal #se-total'), '$110.00');
    assert.equal(await page.textContent('.modal #se-hours'), 'worked 1.1 h · billed 1.1 h (exact)');
    await page.uncheck('.modal #se-exact');
    await page.selectOption('.modal #se-unit', 'sample');
    assert.equal(await page.textContent('.modal #se-total'), '$110.00');
    assert.equal(await page.textContent('.modal #se-hours'), '');
    await page.selectOption('.modal #se-unit', 'hour');
    await page.selectOption('.modal #se-staff', '');
    await page.fill('.modal #se-rate', '100');
    assert.equal(await page.textContent('.modal #se-total'), '$110.00');
    assert.equal(await page.textContent('.modal #se-hours'), '');
    await page.selectOption('.modal #se-staff', String(sue));
    await page.fill('.modal #se-rate', '100');
    await page.fill('.modal #se-qty', '0.4');
    await page.click('.modal [data-act="se-save"]');
    assert.equal(await lastToast(), 'Service entry saved');
    const e = await entryByDesc('Staff hours 72');
    assert.deepEqual([e.person_id, e.qty, e.unit, e.rate, e.billed_hours, e.exact_hours, e.total_cost], [sue, 0.4, 'hour', 100, 1, 0, 100]);
    // The Project Costs card shows both figures under the quantity.
    await openProject(1);
    const cell = page.locator(`tr:has([data-act="edit-service-entry"][data-id="${e.id}"]) .service-hours`);
    assert.equal(await cell.textContent(), 'worked 0.4 h · billed 1 h');
    assert.deepEqual(errors, []);
  });

  test('(issue #72) edit entry: an entry saved before the rule keeps its total through an unrelated save; the opt-out and a new quantity bill it again', async () => {
    const sue = await personId('Sue Staff');
    const id = await makeEntry({ project_id: 1, person_id: sue, description: 'Old staff hours 72', qty: 0.4, rate: 100, total: 40 });
    await openProject(1);
    assert.equal(await page.locator(`tr:has([data-act="edit-service-entry"][data-id="${id}"]) .service-hours`).count(), 0, 'no billed hours are stored, so none are shown');
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    assert.equal(await page.textContent('.modal #see-total'), '$40.00', 'the saved total, kept by the command');
    assert.equal(await page.textContent('.modal #see-hours'), '');
    await page.fill('.modal #see-desc', 'Old staff hours 72, renamed');
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal(await lastToast(), 'Service entry updated');
    let e = await entryByDesc('Old staff hours 72, renamed');
    assert.deepEqual([e.total_cost, e.billed_hours, e.exact_hours], [40, null, 0]);

    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    await page.fill('.modal #see-qty', '0.5');
    assert.equal(await page.textContent('.modal #see-total'), '$100.00');
    assert.equal(await page.textContent('.modal #see-hours'), 'worked 0.5 h · billed 1 h');
    await page.check('.modal #see-exact');
    assert.equal(await page.textContent('.modal #see-total'), '$50.00');
    await page.click('.modal [data-act="se-edit-save"]');
    e = await entryByDesc('Old staff hours 72, renamed');
    assert.deepEqual([e.qty, e.total_cost, e.billed_hours, e.exact_hours], [0.5, 50, 0.5, 1]);
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    assert.equal(await page.isChecked('.modal #see-exact'), true, 'the stored opt-out is shown');
    assert.equal(await page.textContent('.modal #see-hours'), 'worked 0.5 h · billed 0.5 h (exact)');
    assert.deepEqual(errors, []);
  });

  test('reinstate: closes the dialog, the entry is active again, and its quantity and rate are editable', async () => {
    const id = await makeEntry({ project_id: 1, description: 'Bring me back', qty: 2, rate: 50, total: 100, cancelled: true, retained: true });
    await openProject(1);
    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    await page.click('.modal [data-act="se-reinstate"]');
    assert.equal(await lastToast(), 'Service entry reinstated');
    assert.equal(await modalCount(), 0);
    const e = await entryByDesc('Bring me back');
    assert.deepEqual([e.is_cancelled, e.billing_retained], [0, 0]);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'serviceEntries.reinstate', entity_id: id });
    assert.equal(await page.locator(`[data-act="se-cancel"][data-id="${id}"]`).count(), 1, 'the row re-rendered');

    await page.click(`[data-act="edit-service-entry"][data-id="${id}"]`);
    assert.equal(await page.locator('.modal #see-qty').isDisabled(), false);
    assert.equal(await page.locator('.modal #see-locked-hint').count(), 0);
    await page.fill('.modal #see-qty', '4');
    await page.click('.modal [data-act="se-edit-save"]');
    assert.equal((await entryByDesc('Bring me back')).total_cost, 200);
    assert.deepEqual(errors, []);
  });
});
