/* commands-people.spec.js — the People dialogs, driven through a real browser.
 *
 * The rules themselves are proven in test/unit/commands-people.test.js. What only a browser can
 * show is the other half: that the dialog hands the command the right fields, that a refusal
 * leaves the dialog open with the field marked, that a confirmation the command asks for really
 * appears (with the red button on Cancel for a delete), and that a name is escaped exactly once.
 */
'use strict';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, setFlagScript, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('People dialogs save through the command layer', { skip }, () => {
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
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => window.UI.closeAllModals());
    await page.evaluate(() => App.route('people'));
    await page.waitForTimeout(150);
  });

  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });
  const personByName = (name) => page.evaluate((n) => DB.row('SELECT * FROM people WHERE name=?', [n]), name);
  const modalCount = () => page.evaluate(() => document.querySelectorAll('.modal').length);

  test('a blank name is refused: toast, field marked, dialog stays open, nothing stored', async () => {
    const before = await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM people').c);
    await page.click('[data-act="add-person"]');
    await page.click('.modal [data-act="p-save"]');
    assert.equal(await lastToast(), 'Name required');
    assert.equal(await page.evaluate(() => document.querySelector('.modal #p-name').classList.contains('is-invalid')), true);
    assert.equal(await modalCount(), 1);
    assert.equal(await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM people').c), before);
    assert.deepEqual(errors, []);
  });

  test('add: every field of the dialog reaches the database, and the change is logged', async () => {
    await page.click('[data-act="add-person"]');
    await page.fill('.modal #p-name', "  Zed O'Tester <b> ");
    await page.selectOption('.modal #p-type', 'PhD');
    await page.fill('.modal #p-email', 'zed@example.org');
    await page.fill('.modal #p-mobile', '050-0000000');
    await page.fill('.modal #p-campus', 'North');
    await page.fill('.modal #p-note', 'light sheet');
    await page.check('.modal #p-is-staff');
    await page.fill('.modal #p-rate', '75.5');
    await page.click('.modal [data-act="p-save"]');

    assert.equal(await lastToast(), "Registered Zed O'Tester <b>");
    assert.equal(await modalCount(), 0);
    const p = await personByName("Zed O'Tester <b>");
    assert.deepEqual(
      [p.type, p.email, p.mobile, p.campus, p.note, p.is_staff, p.rate],
      ['PhD', 'zed@example.org', '050-0000000', 'North', 'light sheet', 1, 75.5]
    );
    const log = await page.evaluate(() => DB.row('SELECT actor, command, entity_id FROM change_log ORDER BY id DESC LIMIT 1'));
    assert.deepEqual(log, { actor: 'ui', command: 'people.create', entity_id: p.id });
    // The new row is on screen, so the list re-rendered after the save.
    assert.equal(await page.locator(`[data-act="edit-person"][data-id="${p.id}"]`).count() > 0, true);
    assert.deepEqual(errors, []);
  });

  test('edit: the dialog opens with the stored values and saves a change', async () => {
    const p = await personByName("Zed O'Tester <b>");
    await page.click(`tr [data-act="edit-person"][data-id="${p.id}"]`);
    assert.equal(await page.inputValue('.modal #pe-name'), "Zed O'Tester <b>");
    assert.equal(await page.inputValue('.modal #pe-rate'), '75.5');
    await page.fill('.modal #pe-rate', '-1');
    await page.click('.modal [data-act="p-edit-save"]');
    assert.equal(await lastToast(), 'Rate cannot be negative');
    assert.equal(await modalCount(), 1);

    await page.fill('.modal #pe-rate', '80');
    await page.fill('.modal #pe-name', 'Zed Tester');
    await page.click('.modal [data-act="p-edit-save"]');
    assert.equal(await lastToast(), 'Person updated');
    assert.equal(await modalCount(), 0);
    const after = await page.evaluate((id) => DB.row('SELECT name, rate, type, email FROM people WHERE id=?', [id]), p.id);
    assert.deepEqual(after, { name: 'Zed Tester', rate: 80, type: 'PhD', email: 'zed@example.org' });
    assert.deepEqual(errors, []);
  });

  test('a person nothing refers to: a Delete confirmation with the red button on Cancel; Cancel keeps them, Delete removes them', async () => {
    await page.evaluate(() => { DB.run("INSERT INTO people (name, type) VALUES ('Ann O''Hara <i>', 'PhD')"); App.route('dashboard'); App.route('people'); });
    await page.waitForTimeout(200);
    const p = await personByName("Ann O'Hara <i>");
    const retire = `tr [data-act="retire-person"][data-id="${p.id}"]`;

    await page.click(retire);
    assert.equal(await page.textContent('.modal .head'), 'Delete Person');
    const body = await page.textContent('.modal .body');
    // Escaped exactly once: the quote and the angle brackets read as typed, not as &#39; or as a tag.
    assert.match(body, /^"Ann O'Hara <i>" isn't referenced by any project, milestone, booking or training record/);
    assert.equal(await page.evaluate(() => document.querySelector('.modal [data-act="no"]').classList.contains('btn-danger')), true);
    assert.equal(await page.textContent('.modal [data-act="yes"]'), 'Delete');
    await page.click('.modal [data-act="no"]');
    assert.ok(await personByName("Ann O'Hara <i>"), 'Cancel must keep the person');

    await page.click(retire);
    await page.click('.modal [data-act="yes"]');
    assert.equal(await lastToast(), 'Person deleted');
    assert.equal(await personByName("Ann O'Hara <i>"), null);
    assert.equal(await page.locator(retire).count(), 0);
    assert.deepEqual(errors, []);
  });

  test('leaving the screen with a confirmation open counts as Cancel, and saving still works afterwards', async () => {
    const id = await page.evaluate(() => DB.row('SELECT person_id AS id FROM meeting_people LIMIT 1').id);
    const retire = `tr [data-act="retire-person"][data-id="${id}"]`;
    await page.click(retire);
    assert.equal(await page.textContent('.modal .head'), 'Retire Person');
    // Navigate away and back while the confirmation is open: the app closes every dialog on a
    // route change. That has to settle the confirmation as "no" — otherwise the command that
    // asked is never finished, and every later save in this tab silently does nothing.
    await page.evaluate(() => { location.hash = '#/dashboard'; });
    await page.waitForTimeout(200);
    await page.evaluate(() => { location.hash = '#/people'; });
    await page.waitForTimeout(300);
    assert.equal(await modalCount(), 0);
    assert.equal(await page.evaluate((i) => DB.row('SELECT is_retired FROM people WHERE id=?', [i]).is_retired, id), 0, 'nothing was retired');

    await page.click(retire);
    assert.equal(await page.textContent('.modal .head'), 'Retire Person', 'the same button asks again');
    await page.click('.modal [data-act="no"]');

    await page.click('[data-act="add-person"]');
    await page.fill('.modal #p-name', 'After Navigation');
    await page.click('.modal [data-act="p-save"]');
    assert.equal(await lastToast(), 'Registered After Navigation');
    assert.ok(await personByName('After Navigation'));
    assert.deepEqual(errors, []);
  });

  test('a person with history: a Retire confirmation, then the flag is set and Restore clears it', async () => {
    const id = await page.evaluate(() => DB.row('SELECT person_id AS id FROM meeting_people LIMIT 1').id);
    const links = await page.evaluate((i) => DB.row('SELECT COUNT(*) AS c FROM meeting_people WHERE person_id=?', [i]).c, id);
    await page.click(`tr [data-act="retire-person"][data-id="${id}"]`);
    assert.equal(await page.textContent('.modal .head'), 'Retire Person');
    assert.equal(await page.textContent('.modal [data-act="yes"]'), 'Retire');
    assert.equal(await page.evaluate(() => document.querySelector('.modal [data-act="no"]').classList.contains('btn-danger')), false);
    await page.click('.modal [data-act="yes"]');
    assert.match(await lastToast(), / retired$/);
    assert.equal(await page.evaluate((i) => DB.row('SELECT is_retired FROM people WHERE id=?', [i]).is_retired, id), 1);
    assert.equal(await page.evaluate((i) => DB.row('SELECT COUNT(*) AS c FROM meeting_people WHERE person_id=?', [i]).c, id), links);

    await page.check('#people-retired-filter');
    await page.waitForTimeout(200);
    await page.click(`tr [data-act="restore-person"][data-id="${id}"]`);
    assert.match(await lastToast(), / restored$/);
    assert.equal(await page.evaluate((i) => DB.row('SELECT is_retired FROM people WHERE id=?', [i]).is_retired, id), 0);
    assert.deepEqual(errors, []);
  });
});
