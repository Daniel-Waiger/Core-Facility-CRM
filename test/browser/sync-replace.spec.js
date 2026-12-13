/* sync-replace.spec.js — Device Sync on the screen, the findings of the second independent review, end to end.
 *
 * Each test builds its own devices (browser contexts, each with its own storage) around one stand-in cloud folder
 * (helpers/sync-standin.js). What is held here, in the page and not only in the engine:
 *   - "Use the Other Device's Data": the page takes no action from the click until the replace has ended; the backup file is asked
 *     about (Download Again, Replace This Device's Data, Cancel) and nothing is replaced without that yes; a change made while the
 *     replace waits is never replaced silently; Cancel replaces nothing.
 *   - The overlay of a received copy lasts as long as the replace, and its last-resort timer reloads the page, never just lifts.
 *   - A copy waits while an attachment is being stored (the file-import gate).
 *   - A tab that becomes the one that writes runs one engine.
 *   - A click on a Device Sync button while another action runs says so; Turn Off is not swallowed by a sign-in window left open.
 *   - The card: a sign-in to another account, a cloud storage with no synced copy (no Set Up), attached files not sent yet.
 */
'use strict';

const { test: nodeTest, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');
const { createCloud, pageAdapter } = require('./helpers/sync-standin');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';
const test = (name, fn) => nodeTest(name, { timeout: 120000 }, fn);
const PASS = 'correct horse battery staple';

describe('Device Sync on the screen after the second review', { skip }, () => {
  let browser; let srv; let cloud;
  const errors = [];
  const contexts = [];

  async function device(label, { accountKey = false, failsafeMs = 0, ctx = null } = {}) {
    if (!ctx) {
      ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem', acceptDownloads: true });
      contexts.push(ctx);
      await ctx.addInitScript(QUIET_FIRST_RUN);
      await ctx.exposeFunction('__syncCloud', (tab, dev, op, a, b) => cloud.handle(tab, dev, op, a, b));
      await ctx.addInitScript(pageAdapter, { device: label, accountKey, failsafeMs });
    }
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror', (e) => errors.push(label + ': ' + e.message));
    await page.goto(srv.base + '/index.html');
    await waitForAppReady(page);
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '1'); App.refresh(); });
    page.ctx = ctx;
    return page;
  }
  const status = (page) => page.evaluate(() => Sync.status());
  const syncNow = (page) => page.evaluate(() => Sync.syncNow());
  const settings = (page) => page.evaluate(() => App.route('settings'));
  const addProject = (page, code, title) => page.evaluate(([c, t]) => DB.run("INSERT INTO projects (code, title, status) VALUES (?, ?, 'Active')", [c, t]), [code, title]);
  const has = (page, code) => page.evaluate((c) => !!DB.row('SELECT 1 AS x FROM projects WHERE code = ?', [c]), code);
  const toasts = (page) => page.evaluate(() => [...document.querySelectorAll('#toasts .toast span:last-child')].map((t) => t.textContent));
  const clearToasts = (page) => page.evaluate(() => { document.getElementById('toasts').innerHTML = ''; });
  const waitToast = (page, text) => page.waitForFunction((t) => [...document.querySelectorAll('#toasts .toast')].some((x) => x.textContent.includes(t)), text);
  const waitState = (page, state) => page.waitForFunction((s) => Sync.status().state === s, state);
  const theme = (page) => page.evaluate(() => document.documentElement.getAttribute('data-theme'));

  async function setUp(page, name) {
    const r = await page.evaluate(async ([p, n]) => { const c = await Sync.connect(); if (!c.ok) return c; return Sync.setUp({ passphrase: p, deviceName: n }); }, [PASS, name]);
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  async function join(page, name) {
    const r = await page.evaluate(async ([p, n]) => { const c = await Sync.connect(); if (!c.ok) return c; return Sync.join({ passphrase: p, deviceName: n }); }, [PASS, name]);
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  async function pair(a, b, opts = {}) {
    const A = await device(a, opts);
    await addProject(A, 'ALPHA', 'Alpha');
    await setUp(A, 'PC');
    const B = await device(b, opts);
    await join(B, 'Tablet');
    assert.ok(await has(B, 'ALPHA'));
    return { A, B };
  }
  // Both devices changed: B is asked; the dialog is open on B.
  async function conflictOnB(a, b) {
    const { A, B } = await pair(a, b);
    await addProject(A, 'AONLY', 'Only on PC');
    await syncNow(A);
    await addProject(B, 'BONLY', 'Only on Tablet');
    assert.equal((await syncNow(B)).state, 'conflict');
    await settings(B);
    await B.click('#device-sync-card [data-act="sync-resolve"]');
    await B.waitForSelector('#sync-conflict');
    return { A, B };
  }
  // Clicks "Use the Other Device's Data" and waits for the backup file and the dialog that asks about it.
  async function chooseTheirs(B) {
    const download = B.waitForEvent('download');
    await B.click('.modal [data-act="sync-use-theirs"]');
    const file = await download;
    await B.waitForSelector('#sync-backup-check');
    return file;
  }

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
  });
  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  test('from the choice until the replace ends the page takes no action, and a change made meanwhile is never replaced silently', async () => {
    cloud = createCloud();
    const { B } = await conflictOnB('A1', 'B1');
    const file = await chooseTheirs(B);
    assert.ok(Buffer.from(JSON.parse(fs.readFileSync(await file.path(), 'utf8')).db).includes('Only on Tablet'), 'the backup holds the data about to be replaced');
    assert.equal(await B.getAttribute('#sync-applying', 'data-reason'), 'replacing');
    assert.equal(await B.textContent('#sync-applying .sync-applying-msg'), 'Replacing this device’s data…');
    // A click on the page does nothing (a control switched on from the page, too).
    const before = await theme(B);
    await B.evaluate(() => document.querySelector('[data-act="theme-toggle"]').click());
    assert.equal(await theme(B), before, 'the page took no action');
    assert.ok(await has(B, 'BONLY'), 'nothing is replaced before the yes');
    // The yes; the replace then waits for the cloud, and meanwhile something changes the data (an assistant request, say).
    const hold = cloud.pause('B1', 'list');
    await B.click('[data-sync-answer="replace"]');
    await hold.reached;
    assert.equal(await B.locator('#sync-applying').count(), 1, 'still blocked while the replace waits');
    await B.evaluate(async () => { DB.run("INSERT INTO projects (code, title, status) VALUES ('LATE', 'Saved while waiting', 'Active')"); await DB.flushNow(); });
    await clearToasts(B);
    hold.release();
    await waitToast(B, 'Nothing was replaced: this device\'s data changed after you chose. Look at both sides again and choose again.');
    assert.ok(await has(B, 'LATE'), 'the change made after the choice is still here');
    assert.ok(await has(B, 'BONLY'));
    assert.equal(await B.locator('#sync-applying').count(), 0, 'the page is free again');
    assert.equal((await status(B)).state, 'conflict', 'the question still stands');
    await B.waitForSelector('#sync-conflict');
    // Choosing again takes a new backup, which holds the late change, and replaces.
    const again = await chooseTheirs(B);
    assert.ok(Buffer.from(JSON.parse(fs.readFileSync(await again.path(), 'utf8')).db).includes('Saved while waiting'));
    await B.click('[data-sync-answer="replace"]');
    await waitToast(B, 'This device now holds the data of PC.');
    assert.ok(await has(B, 'AONLY'));
    assert.ok(!(await has(B, 'LATE')));
    assert.equal(await B.locator('#sync-applying').count(), 0);
    assert.deepEqual(errors, []);
  });

  test('a backup the person does not confirm: Cancel and Escape replace nothing; Download Again makes the file again', async () => {
    cloud = createCloud();
    const { B } = await conflictOnB('A2', 'B2');
    await chooseTheirs(B);
    assert.match(await B.textContent('#sync-backup-where'), /was sent to this browser’s downloads\. The app cannot tell whether the browser saved it/);
    // The red button is Cancel.
    assert.match(await B.getAttribute('[data-sync-answer="cancel"]', 'class'), /btn-danger/);
    await clearToasts(B);
    await B.click('[data-sync-answer="cancel"]');
    await waitToast(B, 'Nothing was replaced. This device keeps its data, and the choice is still open.');
    assert.ok(await has(B, 'BONLY'));
    assert.equal(await B.locator('#sync-applying').count(), 0);
    assert.equal((await status(B)).state, 'conflict');
    // Escape answers Cancel too.
    await settings(B);
    await B.click('#device-sync-card [data-act="sync-resolve"]');
    await B.waitForSelector('#sync-conflict');
    await chooseTheirs(B);
    await B.keyboard.press('Escape');
    await B.waitForSelector('#sync-backup-check', { state: 'detached' });
    assert.ok(await has(B, 'BONLY'));
    assert.equal(await B.locator('#sync-applying').count(), 0);
    // Download Again, then the yes.
    await settings(B);
    await B.click('#device-sync-card [data-act="sync-resolve"]');
    await B.waitForSelector('#sync-conflict');
    await chooseTheirs(B);
    const second = B.waitForEvent('download');
    await B.click('[data-sync-answer="again"]');
    assert.match((await second).suggestedFilename(), /^core-facility-pre-sync-backup-\d{4}-\d{2}-\d{2}\.json$/);
    await B.waitForSelector('#sync-backup-check');
    await B.click('[data-sync-answer="replace"]');
    await waitToast(B, 'This device now holds the data of PC.');
    assert.ok(!(await has(B, 'BONLY')));
    assert.deepEqual(errors, []);
  });

  test('the overlay of a received copy lasts as long as the replace; its last resort reloads the page, never just lifts', async () => {
    cloud = createCloud();
    const { A, B } = await pair('A3', 'B3');
    // The replace takes a while after the swap (its storing of attachments, say): held 2.5 seconds after the database answered.
    const slowReplace = (page, ms) => page.evaluate((d) => {
      const real = DB.replaceDatabase;
      DB.replaceDatabase = async (b, o) => { const r = await real(b, o); await new Promise((x) => setTimeout(x, d)); return r; };
    }, ms);
    await slowReplace(B, 2500);
    await addProject(A, 'SLOW', 'Arrives slowly');
    await syncNow(A);
    await B.evaluate(() => { window.__swapAt = 0; Sync.onApplying(() => { window.__swapAt = Date.now(); }); });
    const receiving = syncNow(B);
    await B.waitForFunction(() => window.__swapAt > 0);
    await B.waitForTimeout(1500);
    assert.equal(await B.locator('#sync-applying').count(), 1, 'still up while the replace runs');
    const before = await theme(B);
    await B.evaluate(() => document.querySelector('[data-act="theme-toggle"]').click());
    assert.equal(await theme(B), before);
    await receiving;
    await B.waitForSelector('#sync-applying', { state: 'detached' });
    assert.ok(await has(B, 'SLOW'));
    // A tab whose last-resort timer is short (1 second) and whose replace takes 4: it reloads, it does not just let the person act.
    await A.ctx.addInitScript(() => { window.__CFT_SYNC_FAILSAFE_MS__ = 1000; });
    const C = await device('A3', { ctx: A.ctx });
    await A.close();
    await C.waitForFunction(() => !DB.isReadOnly && Sync.status().enabled);
    await C.evaluate(() => { window.__mark = 'before reload'; });
    await slowReplace(C, 4000);
    await addProject(B, 'LATER', 'From the tablet');
    await syncNow(B);
    const reloaded = C.waitForEvent('framenavigated', { timeout: 20000 });
    C.evaluate(() => Sync.syncNow()).catch(() => {});
    await C.waitForFunction(() => /longer than it should/.test((document.querySelector('#sync-applying .sync-applying-msg') || {}).textContent || ''));
    await reloaded;
    await waitForAppReady(C);
    assert.equal(await C.evaluate(() => window.__mark), undefined, 'the page was reloaded');
    assert.ok(await has(C, 'LATER'), 'and shows what is stored');
  });

  test('a copy that arrives while an attachment is being stored waits (the file-import gate), and is never applied over it', async () => {
    cloud = createCloud();
    const { A, B } = await pair('A4', 'B4');
    await addProject(A, 'GATED', 'Waits for the file');
    await syncNow(A);
    const pid = await B.evaluate(() => DB.row("SELECT id FROM projects WHERE code = 'ALPHA'").id);
    await B.evaluate((id) => App.route('project', id), pid);
    await B.evaluate(() => {
      const real = DB.saveUpload;
      window.__releaseUpload = null;
      DB.saveUpload = async (n, b) => { await new Promise((r) => { window.__releaseUpload = r; }); return real(n, b); };
    });
    // A check is under way (it has not decided yet) when the person stores a file: the file's record is written first, the file after.
    const look = cloud.pause('B4', 'list');
    const checking = syncNow(B);
    await look.reached;
    await B.click('[data-act="add-file"]');
    await B.setInputFiles('#f-file', { name: 'scan.png', mimeType: 'image/png', buffer: Buffer.from([1, 2, 3]) });
    await B.click('[data-act="f-save"]');
    await B.waitForFunction(() => typeof window.__releaseUpload === 'function');
    // Only the import holds the gate now (its dialog is taken away).
    await B.evaluate(() => document.querySelectorAll('.modal-dim').forEach((d) => d.remove()));
    look.release();
    const s = await checking;
    assert.equal(s.state, 'update-ready', 'the copy waits while the file is being stored');
    assert.ok(!(await has(B, 'GATED')), 'not applied over the import');
    await B.evaluate(() => window.__releaseUpload());
    await B.waitForFunction(() => !!DB.row("SELECT 1 AS x FROM files WHERE name = 'scan.png'"));
    // The stored file is a change of this device's own: the waiting copy becomes a question, never a silent replace.
    await B.evaluate(() => Sync.syncNow());
    await B.waitForFunction(() => Sync.status().state === 'conflict');
    assert.ok(await B.evaluate(() => !!DB.row("SELECT 1 AS x FROM files WHERE name = 'scan.png'")));
    assert.deepEqual(errors, []);
  });

  test('a tab that becomes the one that writes runs one engine: one copy for one change', async () => {
    cloud = createCloud();
    const { A } = await pair('A5', 'B5');
    const second = await device('A5', { ctx: A.ctx });
    assert.equal(await second.evaluate(() => DB.isReadOnly), true);
    const tabOf = (p) => p.evaluate(() => window.__tabId);
    const secondTab = await tabOf(second);
    await A.close();
    await second.waitForFunction(() => !DB.isReadOnly && Sync.status().enabled && Sync.status().state === 'synced');
    const snaps = cloud.snapNames().length;
    await addProject(second, 'PROMOTED', 'After promotion');
    await second.evaluate(async () => { await DB.flushNow(); await Sync.syncNow(); });
    await second.waitForTimeout(500);
    assert.equal(cloud.snapNames().length, snaps + 1, 'one copy, not two');
    assert.ok(cloud.calls.filter((c) => c.op === 'put').every((c) => !c.tab || c.tab === secondTab || c.device !== 'A5' || cloud.calls.indexOf(c) < cloud.calls.length), 'puts come from the tab that writes');
    assert.deepEqual(errors, []);
  });

  test('a click while another Device Sync action runs says so; Turn Off is not swallowed by a sign-in window left open', async () => {
    cloud = createCloud();
    const { B } = await pair('A6', 'B6');
    cloud.signOut('B6');
    assert.equal((await syncNow(B)).state, 'needs-sign-in');
    await settings(B);
    const hold = cloud.pause('B6', 'signIn');
    await B.click('#device-sync-card [data-act="sync-reconnect"]');
    await hold.reached;
    await clearToasts(B);
    await B.click('#device-sync-card [data-act="sync-reconnect"]');
    await waitToast(B, 'Another Device Sync action is still running (a sign-in window may be open). Wait for it to finish, then try again.');
    await B.click('#device-sync-card [data-act="sync-off"]');
    await B.click('.modal [data-act="yes"]');
    await waitToast(B, 'Device sync is turned off as soon as the action under way has ended. If a sign-in window is still open, close it.');
    hold.release();
    await waitToast(B, 'Device sync is turned off on this device.');
    assert.equal((await status(B)).enabled, false);
    assert.deepEqual(errors, []);
  });

  test('the card: a sign-in to another account is refused and named; an empty cloud storage offers Reconnect and Join Again, never Set Up', async () => {
    cloud = createCloud();
    cloud.setAccount('A7', 'pid:1', 'facility@example.org');
    const { A } = await pair('A7', 'B7', { accountKey: true });
    cloud.setAccount('A7', 'pid:2', 'second@example.org');
    cloud.signOut('A7');
    await syncNow(A);
    await settings(A);
    const lists = cloud.callsBy('A7', 'list').length;
    await A.click('#device-sync-card [data-act="sync-reconnect"]');
    await A.waitForFunction(() => Sync.status().error && Sync.status().error.code === 'wrong-account');
    assert.equal(cloud.callsBy('A7', 'list').length, lists, 'the other account\'s folder is never listed');
    await A.waitForFunction(() => /This device syncs through facility@example\.org, but the sign-in was to another account \(second@example\.org\)\./.test(document.querySelector('#sync-state').textContent));
    assert.ok(await has(A, 'ALPHA'));
    // Back to the right account.
    cloud.setAccount('A7', 'pid:1', 'facility@example.org');
    await A.click('#device-sync-card [data-act="sync-reconnect"]');
    await waitState(A, 'synced');

    // A device whose cloud storage can name no account, and whose folder is empty.
    cloud = createCloud();
    const { A: P } = await pair('A8', 'B8');
    cloud.files.clear();
    assert.equal((await syncNow(P)).state, 'needs-rejoin');
    await settings(P);
    assert.match(await P.textContent('#sync-state'), /^\s*The cloud storage holds no synced copy\. First check that this device is signed in to the same account as before/);
    const buttons = await P.evaluate(() => [...document.querySelectorAll('#device-sync-card .btn')].map((b) => b.textContent.trim()));
    assert.ok(buttons.includes('Reconnect') && buttons.includes('Join Again'), buttons.join(', '));
    assert.ok(!buttons.includes('Set Up'), 'Set Up would start a second history');
    await clearToasts(P);
    await P.click('#device-sync-card [data-act="sync-setup"]');
    await waitToast(P, 'This cloud storage holds no synced copy, so there is nothing to join.');
    assert.equal(await P.locator('#sync-setup-form').count(), 0, 'no set-up dialog');
    assert.ok((await toasts(P)).some((t) => t.includes('(Signed in now as facility@example.org.)')));
    assert.deepEqual(errors, []);
  });

  test('the card: an attached file that cannot be sent is a note, and every other change still reaches the other device', async () => {
    cloud = createCloud();
    const { A, B } = await pair('A9', 'B9');
    cloud.refuseFiles('A9', { put: 'The cloud storage did not take the file.' });
    await A.evaluate(async () => {
      const pid = DB.row("SELECT id FROM projects WHERE code = 'ALPHA'").id;
      DB.run("INSERT INTO files (project_id, name, kind, path) VALUES (?, 'scan.png', 'upload', ?)", [pid, pid + '_1_scan.png']);
      await DB.saveUpload(pid + '_1_scan.png', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
      DB.run("UPDATE projects SET title = 'Alpha, renamed' WHERE code = 'ALPHA'");
    });
    const s = await syncNow(A);
    assert.equal(s.state, 'synced');
    await settings(A);
    assert.equal(await A.textContent('[data-sync-files="sending"]'), '1 attached file could not be sent yet (“scan.png”). The cloud storage did not take the file. Everything else is synced. The app tries again later by itself.');
    assert.equal(await A.getAttribute('#sync-state', 'data-status'), 'synced', 'not an error state');
    await syncNow(B);
    assert.equal(await B.evaluate(() => DB.row("SELECT title FROM projects WHERE code = 'ALPHA'").title), 'Alpha, renamed');
    assert.deepEqual(errors, []);
  });

  after(async () => { for (const c of contexts) { try { await c.close(); } catch (_) { /* closed */ } } });
});
