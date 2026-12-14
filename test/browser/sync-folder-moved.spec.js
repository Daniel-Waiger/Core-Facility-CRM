/* sync-folder-moved.spec.js — a sync folder that was moved, renamed or deleted, and the questions asked while files may still be
 * arriving, in the real page (js/sync-folder.js, js/sync.js, the card in js/views.js, the indicator and the dialogs in js/app.js).
 *
 * Began as an independent review's failing test (review 3, item 3): a device whose folder could not be found stayed "Offline" with
 * no button that reached the folder window, while the manual said to click Reconnect. What a person can now count on:
 *   • While the folder cannot be found, the card offers Reconnect; picking the folder in its new place works.
 *   • A folder that stays missing for a while is gone for good: the indicator says "Reconnect to Sync", with its own tooltip, and
 *     the card says how to choose the folder again. A folder that comes back carries on by itself.
 *   • The card shows when a change from another device last arrived (a folder nothing reaches any more is noticed by it).
 *   • A question asked because the folder kept changing for an hour says that files may still be arriving.
 * The folders and the stand-in for the browser's folder access are test/browser/helpers/folders.js.
 */
'use strict';

const { test: nodeTest, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');
const { createFolders, pageFolders } = require('./helpers/folders');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';
const test = (name, fn) => nodeTest(name, { timeout: 120000 }, fn);
const PASS = 'correct horse battery staple';
const MOVED = 'The sync folder cannot be found: it was moved, renamed or deleted, or the drive that holds it was removed. If it comes back, sync carries on by itself. If it moved for good, click Reconnect and choose it in its new place. Changes stay on this device meanwhile.';

describe('a sync folder moved for good', { skip }, () => {
  let browser; let srv; let folders;
  const errors = [];
  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    folders = createFolders();
  });
  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  // One device: its own browser context, its folder access forwarded to `folders`, Admin Mode on, set up on the folder `id`.
  async function device(label, id, extra = {}) {
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    await ctx.exposeFunction('__folderFs', (dev, op, args) => folders.handle(dev, op, args));
    await ctx.exposeFunction('__folderWritable', (op, id2, data) => folders.handleWritable(op, id2, data));
    await ctx.addInitScript(pageFolders, Object.assign({ device: label, settleMs: 2500, noFolderAccess: false }, extra));
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(label + ': ' + e.message));
    await page.goto(srv.base + '/index.html');
    await waitForAppReady(page);
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '1'); App.refresh(); App.route('settings'); });
    folders.nextPick.set(label, id);
    const r = await page.evaluate(async (p) => { const c = await Sync.connect('folder'); return c.ok ? Sync.setUp({ passphrase: p, deviceName: 'Office PC' }) : c; }, PASS);
    assert.equal(r.ok, true, JSON.stringify(r));
    return { ctx, page };
  }
  const acts = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#device-sync-card [data-act]'), (b) => b.dataset.act));
  const stateLine = (page) => page.evaluate(() => { const el = document.querySelector('#sync-state .sync-state-text'); return el ? el.textContent : null; });

  test('the card offers a way to pick the folder in its new place (the manual: "click Reconnect and pick it in its new place")', async () => {
    folders.add('A', 'Facility Sync');
    folders.add('A2', 'Facility Sync');
    const { ctx, page } = await device('A', 'A');
    // The person moves the sync folder to another place (its files go with it): the folder this device remembers is gone.
    const A = folders.disks.get('A'); const A2 = folders.disks.get('A2');
    for (const n of A.names()) A2.write(n, A.read(n));
    A.gone = true;
    const s = await page.evaluate(() => Sync.syncNow());
    assert.equal(s.state, 'offline', JSON.stringify(s.error));
    await page.evaluate(() => App.route('settings'));
    assert.ok((await acts(page)).includes('sync-reconnect'), 'the card in the "offline" state offers Reconnect: ' + (await acts(page)).join(', '));
    // Reconnect opens the folder window (the remembered folder cannot be found); the folder in its new place holds this device's
    // synced copy, so it is taken, and remembered from now on.
    folders.nextPick.set('A', 'A2');
    const picksBefore = folders.picks.length;
    await page.click('#device-sync-card [data-act="sync-reconnect"]');
    await page.waitForFunction(() => Sync.status().state === 'synced');
    assert.equal(folders.picks.length, picksBefore + 1, 'the folder window opened');
    assert.equal(await page.evaluate(async () => (await DB.syncStore.get('sync:folder')).handle.fid), 'A2');
    // The card names the folder and when a change from another device last arrived (none yet on a first device).
    const rows = await page.evaluate(() => Array.from(document.querySelectorAll('#sync-details .ar-row'), (r) => [r.querySelector('.ar-k').textContent, r.querySelector('.ar-v').textContent]));
    assert.deepEqual(rows.map((r) => r[0]), ['Connection', 'Folder', 'This Device', 'Last Synced', 'Last Change Received']);
    assert.equal(rows[4][1], 'Not yet');
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  test('a folder missing at every look for a while is gone for good: "Reconnect to Sync", its own tooltip, and the card says how', async () => {
    folders.add('B', 'Lab Sync');
    // The time before a missing folder counts as gone for good, shortened to nothing for the test (5 minutes in the app).
    const { ctx, page } = await device('B', 'B', { goneMs: 0 });
    folders.disks.get('B').gone = true;
    const s = await page.evaluate(() => Sync.syncNow());
    assert.equal(s.state, 'needs-sign-in');
    assert.equal(s.error.code, 'place-gone');
    assert.equal(s.error.message, MOVED);
    await page.evaluate(() => App.route('settings'));
    assert.equal(await stateLine(page), MOVED);
    assert.ok((await acts(page)).includes('sync-reconnect'));
    assert.equal(await page.evaluate(() => document.querySelector('#sync-indicator .txt').textContent), 'Reconnect to Sync');
    assert.equal(await page.getAttribute('#sync-indicator', 'title'), 'The sync folder cannot be found. Click to choose it again.');
    // The folder comes back (the drive is plugged in again): the next check carries on with no click.
    folders.disks.get('B').gone = false;
    assert.equal((await page.evaluate(() => Sync.syncNow())).state, 'synced');
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  test('a question asked because the folder kept changing says that files may still be arriving', async () => {
    folders.add('C', 'Third Sync');
    const { ctx, page } = await device('C', 'C');
    // The engine's answer is shown as it comes; the dialog's line is what is under test here (the wait itself is in
    // test/unit/sync-folder-waiting.test.js).
    await page.evaluate(() => {
      const real = Sync.status;
      const other = { id: 'abcdefgh', deviceName: 'Lab Tablet', at: new Date().toISOString(), app: '1.20.0', counts: { projects: 1, people: 0, instruments: 0, meetings: 0, milestones: 0 }, newestBooking: '', needsAppUpdate: false, unreadable: false };
      Sync.status = () => Object.assign({}, real(), { state: 'conflict', conflict: { reason: 'both-changed', arriving: true, mine: { deviceName: 'Office PC', counts: null, newestBooking: '' }, others: [other], theirs: other, canUseTheirs: true } });
      App.refresh(); App.route('settings');
    });
    await page.click('#device-sync-card [data-act="sync-resolve"]');
    await page.waitForSelector('#sync-conflict');
    assert.equal(await page.textContent('#sync-conflict-arriving'), 'The sync folder kept changing for an hour, so files from another device may still be arriving and the other side may not be complete yet. If you are not sure, click Cancel and choose later: the question stays until you answer it.');
    assert.deepEqual(errors, []);
    await ctx.close();
  });
});
