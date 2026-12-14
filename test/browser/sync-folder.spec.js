/* sync-folder.spec.js — Device Sync through a folder (js/sync-folder.js), end to end, on two devices.
 *
 * Two devices are two browser CONTEXTS (separate storage, like a PC and a tablet). Each has a folder of its own, held here in the Node
 * test process (test/unit/helpers/fake-folder.js: a pretend disk that behaves as Chrome's folder access was seen to behave, with the
 * ".crswap" file and the empty file under the real name while a write is open). The real folder window cannot be driven, so each page
 * gets, before the app's scripts load, a stand-in for the browser's folder access: `showDirectoryPicker` and folder and file handles
 * whose every call is forwarded here (exposeFunction). Everything in the page is the app's own: the card, the dialogs, the engine and
 * the folder connection. Between the devices' folders, the test plays the person's file-sync program (`carry`): it brings files late,
 * in pieces, with its own leftovers, or not at all.
 *
 * The tests run in order and build on each other (A sets up, B joins, ...).
 */
'use strict';

const { test: nodeTest, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');
const { createDisk, carry } = require('../unit/helpers/fake-folder');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';
const test = (name, fn) => nodeTest(name, { timeout: 120000 }, fn);

const PASS = 'correct horse battery staple';
const hint = (what) => `Turn on Admin Mode (the switch in the top bar) to ${what}.`;
const PERMISSION = 'The app needs your permission to use the sync folder again. Click Reconnect and allow it; nothing is lost meanwhile.';
const WAITING = 'Waiting for the sync folder to settle: files from another device may still be arriving. Sync looks again by itself and asks you anything only once the folder has stayed the same for 10 minutes.';
const UNSUPPORTED = 'This browser cannot keep a folder in step with the app. Use Chrome or Edge, on a PC or an Android tablet, for this connection.';
const ANDROID = 'On an Android tablet: in the folder window, open the side menu and look for Google Drive. If Google Drive cannot be picked there, pick a folder on the tablet that a sync app keeps in step with Google Drive.';
const SETTLE_MS = 2500;

/* The folders, by id, and what the folder window gives each device next. */
function createFolders() {
  const disks = new Map();      // id → disk
  const nextPick = new Map();   // device → disk id | 'cancel'
  const picks = [];             // { device, opts }
  const writables = new Map();
  let nextW = 1;
  const add = (id, name, opts) => { const d = createDisk(name, opts); d.id = id; disks.set(id, d); return d; };
  const errorOf = (e) => ({ error: { name: e && e.name ? e.name : 'Error', message: String(e && e.message) } });
  async function handle(device, op, args) {
    try {
      if (op === 'pick') {
        picks.push({ device, opts: args[0] });
        const id = nextPick.get(device);
        if (!id || id === 'cancel') return { error: { name: 'AbortError', message: 'The user aborted a request.' } };
        const d = disks.get(id);
        return { value: { id, name: d.name } };
      }
      const d = disks.get(args[0]);
      if (!d) return { error: { name: 'NotFoundError', message: 'No such folder.' } };
      const dir = d.handle();
      switch (op) {
        case 'queryPermission': return { value: await dir.queryPermission() };
        case 'requestPermission': return { value: await dir.requestPermission() };
        case 'values': { const out = []; for await (const h of dir.values()) out.push(h.name); return { value: out }; }
        case 'getFileHandle': await dir.getFileHandle(args[1], { create: !!args[2] }); return { value: true };
        case 'removeEntry': await dir.removeEntry(args[1]); return { value: true };
        case 'getFile': {
          const f = await (await dir.getFileHandle(args[1])).getFile();
          return { value: { b64: Buffer.from(await f.arrayBuffer()).toString('base64'), lastModified: f.lastModified } };
        }
        case 'createWritable': { const w = await (await dir.getFileHandle(args[1])).createWritable(); const id = nextW++; writables.set(id, w); return { value: id }; }
        case 'move': {
          if (!d.move) return { error: { name: 'NotSupportedError', message: 'not here' } };
          await (await dir.getFileHandle(args[1])).move(args[2]); return { value: true };
        }
        default: return { error: { name: 'TypeError', message: 'unknown ' + op } };
      }
    } catch (e) { return errorOf(e); }
  }
  async function handleWritable(op, id, b64) {
    const w = writables.get(id);
    if (!w) return { error: { name: 'InvalidStateError', message: 'closed' } };
    try {
      if (op === 'write') await w.write(Buffer.from(b64, 'base64'));
      else if (op === 'close') { await w.close(); writables.delete(id); }
      else { await w.abort(); writables.delete(id); }
      return { value: true };
    } catch (e) { return errorOf(e); }
  }
  return { disks, nextPick, picks, add, handle, handleWritable };
}

/* Runs in the page before any script: the test hooks, a short wait for the folder to settle, and the browser's folder access, every
   call of which is forwarded to the folders above. A handle the app stores is kept by the browser as plain data (the methods are on
   the class, not the object), and __CFT_SYNC_FOLDER_REVIVE__ turns it back into a handle after a reload. */
function pageFolders(opts) {
  window.__CFT_TEST_HOOKS__ = true;
  const settle = sessionStorage.getItem('cft-test-settle');
  window.__CFT_SYNC_FOLDER_SETTLE_MS__ = settle === null ? opts.settleMs : Number(settle);
  if (opts.noFolderAccess) return;
  const device = opts.device;
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = (t) => { const s = atob(t); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
  const call = async (op, ...args) => {
    const r = await window.__folderFs(device, op, args);
    if (r && r.error) throw new DOMException(r.error.message, r.error.name);
    return r ? r.value : undefined;
  };
  const wcall = async (op, id, data) => {
    const r = await window.__folderWritable(op, id, data);
    if (r && r.error) throw new DOMException(r.error.message, r.error.name);
  };
  class FakeFile {
    constructor(fid, name) { this.kind = 'file'; this.name = name; this.fid = fid; }
    async getFile() { const f = await call('getFile', this.fid, this.name); return new File([unb64(f.b64)], this.name, { lastModified: f.lastModified }); }
    async createWritable() {
      const id = await call('createWritable', this.fid, this.name);
      return {
        write: (chunk) => wcall('write', id, b64(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))),
        close: () => wcall('close', id),
        abort: () => wcall('abort', id),
      };
    }
    async move(newName) { await call('move', this.fid, this.name, newName); this.name = newName; }
  }
  class FakeDir {
    constructor(fid, name) { this.kind = 'directory'; this.name = name; this.fid = fid; }
    queryPermission() { return call('queryPermission', this.fid); }
    requestPermission() { return call('requestPermission', this.fid); }
    async getFileHandle(name, o) { await call('getFileHandle', this.fid, name, !!(o && o.create)); return new FakeFile(this.fid, name); }
    removeEntry(name) { return call('removeEntry', this.fid, name); }
    async* values() { for (const n of await call('values', this.fid)) yield new FakeFile(this.fid, n); }
    async* entries() { for await (const h of this.values()) yield [h.name, h]; }
  }
  window.showDirectoryPicker = async (o) => { const r = await call('pick', o); return new FakeDir(r.id, r.name); };
  window.__CFT_SYNC_FOLDER_REVIVE__ = (v) => (v && v.handle && v.handle.fid ? Object.assign({}, v, { handle: new FakeDir(v.handle.fid, v.handle.name) }) : v);
}

describe('device sync through a folder, on two devices whose folders a sync program keeps in step', { skip }, () => {
  let browser; let srv; let folders;
  const devices = {};
  const errors = [];
  const foreign = [];          // every request to a host other than the app's own

  async function device(label, { settleMs = SETTLE_MS, userAgent = null, noFolderAccess = false } = {}) {
    const ctx = await browser.newContext(Object.assign({ timezoneId: 'Asia/Jerusalem', acceptDownloads: true }, userAgent ? { userAgent } : {}));
    await ctx.addInitScript(QUIET_FIRST_RUN);
    await ctx.exposeFunction('__folderFs', (dev, op, args) => folders.handle(dev, op, args));
    await ctx.exposeFunction('__folderWritable', (op, id, data) => folders.handleWritable(op, id, data));
    await ctx.addInitScript(pageFolders, { device: label, settleMs, noFolderAccess });
    if (noFolderAccess) await ctx.addInitScript(() => { delete window.showDirectoryPicker; window.showDirectoryPicker = undefined; });
    ctx.on('request', (r) => { if (!r.url().startsWith(srv.base)) foreign.push(r.url()); });
    const page = await ctx.newPage();
    page.setDefaultTimeout(30000);
    page.on('pageerror', (e) => errors.push(label + ': ' + e.message));
    await page.goto(srv.base + '/index.html');
    await waitForAppReady(page);
    const d = { label, ctx, page };
    devices[label] = d;
    return d;
  }

  const admin = (page, on) => page.evaluate((v) => { UI.storage.setItem('admin-mode', v ? '1' : '0'); App.refresh(); }, on);
  const settings = (page) => page.evaluate(() => App.route('settings'));
  const status = (page) => page.evaluate(() => Sync.status());
  const syncNow = (page) => page.evaluate(() => Sync.syncNow());
  const lastToast = (page) => page.evaluate(() => { const all = document.querySelectorAll('#toasts .toast span:last-child'); return all.length ? all[all.length - 1].textContent : ''; });
  const clearToasts = (page) => page.evaluate(() => { document.getElementById('toasts').innerHTML = ''; });
  const addProject = (page, code, title) => page.evaluate(([c, t]) => DB.run("INSERT INTO projects (code, title, status) VALUES (?, ?, 'Active')", [c, t]), [code, title]);
  const setTitle = (page, code, title) => page.evaluate(([c, t]) => DB.run('UPDATE projects SET title = ? WHERE code = ?', [t, c]), [code, title]);
  const titleOf = (page, code) => page.evaluate((c) => { const r = DB.row('SELECT title FROM projects WHERE code = ?', [c]); return r ? r.title : null; }, code);
  const indicator = (page) => page.evaluate(() => { const el = document.getElementById('sync-indicator'); return el ? el.querySelector('.txt').textContent : null; });
  const stateLine = (page) => page.evaluate(() => { const el = document.querySelector('#sync-state .sync-state-text'); return el ? el.textContent : null; });
  const waitState = (page, state) => page.waitForFunction((s) => Sync.status().state === s, state);
  async function clickSetUp(page) {
    await clearToasts(page);
    await page.click('#device-sync-card [data-act="sync-setup"]');
    await page.waitForFunction(() => document.querySelector('.modal') || document.querySelectorAll('#toasts .toast').length > 0, null, { timeout: 30000 });
  }
  const sync = (from, to, state, plan = {}) => carry(folders.disks.get(from), folders.disks.get(to), Object.assign({}, plan, { state }));
  const AB = { seen: new Set(), stage: new Map() }; const BA = { seen: new Set(), stage: new Map() };
  const toB = (plan) => sync('A', 'B', AB, plan);
  const toA = (plan) => sync('B', 'A', BA, plan);

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    folders = createFolders();
    folders.add('A', 'Facility Sync');
    folders.add('B', 'Facility Sync');
    folders.add('X', 'Some Other Folder');
  });
  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  test('the card offers the choice: Use a Folder first and chosen, Use Google Drive Directly with the Client ID box only when chosen', async () => {
    const A = (await device('A')).page;
    await settings(A);
    assert.deepEqual((await A.evaluate(() => Sync.adapters())).map((a) => a.id), ['folder', 'gdrive']);
    const choice = await A.evaluate(() => Array.from(document.querySelectorAll('#sync-choices [data-sync-choice]'), (el) => ({
      id: el.dataset.syncChoice, label: el.querySelector('strong').textContent, checked: el.querySelector('input').checked, disabled: el.querySelector('input').disabled,
      help: (el.querySelector('.faint') || {}).textContent,
    })));
    assert.deepEqual(choice, [
      { id: 'folder', label: 'Use a Folder', checked: true, disabled: false, help: 'Recommended. No registration and no account in this app: pick a folder inside your Google Drive folder, or another folder that your file-sync program keeps in step, and pick that same folder on each device.' },
      { id: 'gdrive', label: 'Use Google Drive Directly', checked: false, disabled: false, help: 'For advanced use: needs your own Google Client ID, and its use counts against your own Google project.' },
    ]);
    assert.match(await A.textContent('#sync-intro'), /through a folder you choose on each device/);
    assert.equal(await A.locator('#sync-gdrive-client-id').count(), 0, 'no Google Client ID box for the folder');
    assert.equal(await A.locator('#sync-choice-folder-android').count(), 0, 'the Android line only on Android');
    // Without Admin Mode, Set Up is held back with the usual hint; the choice itself is open.
    assert.deepEqual(await A.evaluate(() => { const b = document.querySelector('[data-act="sync-setup"]'); return { disabled: b.disabled, title: b.title }; }), { disabled: true, title: hint('set up or join device sync') });
    await A.click('#sync-choices input[value="gdrive"]');
    assert.equal(await A.locator('#sync-choices input[value="gdrive"]:checked').count(), 1);
    assert.equal(await A.locator('#sync-gdrive-client-id').count(), 1, 'the Client ID box appears for Google Drive directly');
    assert.match(await A.textContent('#sync-intro'), /Google’s sign-in page/);
    await admin(A, true);
    assert.equal(await A.getAttribute('[data-act="sync-setup"]', 'title'), 'Save a Google Client ID above first.');
    await A.click('#sync-choices input[value="folder"]');
    assert.equal(await A.locator('#sync-gdrive-client-id').count(), 0);
    assert.equal(await A.isDisabled('[data-act="sync-setup"]'), false, 'the folder needs nothing before Set Up');
    assert.equal(await A.evaluate(() => UI.storage.getItem('sync-connection')), 'folder', 'the choice is remembered in this browser');
    assert.deepEqual(foreign, [], 'nothing contacted');
    assert.deepEqual(folders.picks, [], 'no folder window opened without Set Up');
  });

  test('a browser without folder access is told to use Chrome or Edge, and the folder cannot be chosen; Android gets a line of help', async () => {
    const F = (await device('Firefox-like', { noFolderAccess: true })).page;
    await settings(F);
    const folder = await F.evaluate(() => { const i = document.querySelector('#sync-choices input[value="folder"]'); return { disabled: i.disabled, title: i.title, checked: i.checked }; });
    assert.deepEqual(folder, { disabled: true, title: UNSUPPORTED, checked: false });
    assert.equal(await F.textContent('#sync-choice-folder-unavailable'), UNSUPPORTED);
    assert.equal(await F.locator('#sync-choices input[value="gdrive"]:checked').count(), 1, 'Google Drive directly is the one left');
    await devices['Firefox-like'].ctx.close();
    const T = (await device('Android', { userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' })).page;
    await settings(T);
    assert.equal(await T.textContent('#sync-choice-folder-android'), ANDROID);
    await devices.Android.ctx.close();
  });

  test('set up on A: the folder window opens once, the dialog names the folder, and the folder holds the key, the first copy and the marker', async () => {
    const A = devices.A.page;
    folders.nextPick.set('A', 'cancel');
    await clickSetUp(A);
    assert.equal(await lastToast(A), 'No folder was chosen, so nothing was changed.');
    assert.equal((await status(A)).enabled, false);
    folders.nextPick.set('A', 'A');
    await clickSetUp(A);
    await A.waitForSelector('#sync-setup-form');
    assert.equal(await A.textContent('#sync-signed-in-as'), 'The folder chosen is Facility Sync. If that is not the folder your devices are to share, click Cancel and choose again.');
    assert.match(await A.textContent('#sync-folder-empty-note'), /This folder holds no synced copy yet\. If Device Sync is already set up on another device, click Cancel/);
    assert.deepEqual(folders.picks.map((p) => p.opts), [{ mode: 'readwrite', id: 'cft-sync-folder' }, { mode: 'readwrite', id: 'cft-sync-folder' }]);
    await A.fill('#sync-device-name', 'Office PC');
    await A.fill('#sync-pass', PASS);
    await A.fill('#sync-pass-again', PASS);
    await A.click('[data-act="sync-setup-save"]');
    await A.waitForFunction(() => Sync.status().enabled && Sync.status().state === 'synced' && !document.querySelector('.modal'));
    const names = folders.disks.get('A').names();
    assert.ok(names.includes('cft-folder.json'), names.join(', '));
    assert.ok(names.some((n) => /^key-\d{4}-[a-z0-9]{8}\.json$/.test(n)) && names.some((n) => n.startsWith('snap-')), names.join(', '));
    assert.deepEqual(names.filter((n) => n.startsWith('cft-part-') || n.endsWith('.crswap')), [], 'no temporary file left');
    const rows = await A.evaluate(() => Array.from(document.querySelectorAll('#sync-details .ar-row'), (r) => [r.querySelector('.ar-k').textContent, r.querySelector('.ar-v').textContent]));
    assert.deepEqual(rows.slice(0, 3), [['Connection', 'A Folder on This Device'], ['Folder', 'Facility Sync'], ['This Device', 'Office PC']]);
    assert.equal(await indicator(A), 'Synced');
    assert.deepEqual(foreign, [], 'the folder route contacts nothing');
  });

  test('join on B through the card; an edit and an attachment travel both ways through the sync program', async () => {
    const A = devices.A.page;
    await addProject(A, 'ALPHA', 'Alpha');
    await syncNow(A);
    toB();
    const B = (await device('B')).page;
    await admin(B, true);
    await settings(B);
    folders.nextPick.set('B', 'B');
    await clickSetUp(B);
    await B.waitForSelector('#sync-join-form');
    await B.fill('#sync-device-name', 'Lab Tablet');
    await B.fill('#sync-join-pass', PASS);
    await B.click('[data-act="sync-join-save"]');
    await B.waitForFunction(() => Sync.status().enabled && Sync.status().state === 'synced' && !document.querySelector('.modal'));
    assert.equal(await titleOf(B, 'ALPHA'), 'Alpha');
    // B to A.
    await setTitle(B, 'ALPHA', 'Alpha from the tablet');
    await syncNow(B);
    toA();
    await syncNow(A);
    assert.equal(await titleOf(A, 'ALPHA'), 'Alpha from the tablet');
    // An attachment from A.
    const key = await A.evaluate(async () => {
      const pid = DB.row("SELECT id FROM projects WHERE code = 'ALPHA'").id;
      const k = `${pid}_${Date.now()}_scan.pdf`;
      DB.run('INSERT INTO files (project_id, name, kind, path) VALUES (?,?,?,?)', [pid, 'scan.pdf', 'upload', k]);
      await DB.saveUpload(k, new Blob([new Uint8Array(300000).fill(42)], { type: 'application/pdf' }));
      return k;
    });
    await syncNow(A);
    toB();
    await syncNow(B);
    const got = await B.evaluate(async (k) => { const b = await DB.getUpload(k); return b ? Array.from(new Uint8Array(await b.arrayBuffer()).slice(0, 3)).concat([b.size]) : null; }, key);
    assert.deepEqual(got, [42, 42, 42, 300000]);
    assert.deepEqual(errors, []);
    assert.deepEqual(foreign, []);
  });

  test('a sync program that delivers late, empty, then half, then whole, with its own leftovers: no question, no error, nothing lost', async () => {
    const A = devices.A.page; const B = devices.B.page;
    // A wait longer than the test, so that the folder never stays the same long enough for a question here.
    await B.evaluate(() => sessionStorage.setItem('cft-test-settle', '600000'));
    await B.reload();
    await waitForAppReady(B);
    await settings(B);
    await waitState(B, 'synced');
    await addProject(A, 'BETA', 'Beta from the PC');
    await syncNow(A);
    const diskA = folders.disks.get('A');
    const newest = diskA.names().filter((n) => n.startsWith('snap-')).sort().pop();
    // Late: nothing yet.
    toB({ skip: (n) => n === newest });
    assert.equal((await syncNow(B)).state, 'synced');
    assert.equal(await titleOf(B, 'BETA'), null);
    // Empty, then half, with a .crswap file and a "(1)" conflict copy left beside it.
    const plan = { pieces: (n) => (n === newest ? [0, 0.5, 1] : [1]), leftovers: true };
    for (const part of ['empty', 'half']) {
      toB(plan);
      const s = await syncNow(B);
      assert.equal(s.state, 'synced', part);
      assert.equal(s.waiting, 'arriving', part);
      assert.equal(await titleOf(B, 'BETA'), null, part + ': nothing received');
    }
    await settings(B);
    assert.equal(await stateLine(B), WAITING);
    assert.equal(await indicator(B), 'Waiting for Files');
    const left = folders.disks.get('B').names().filter((n) => n.endsWith('.crswap') || n.includes(' (1)'));
    assert.ok(left.length >= 2, left.join(', '));
    toB(plan);
    const s = await syncNow(B);
    assert.equal(s.state, 'synced');
    assert.equal(s.waiting, undefined);
    assert.equal(await titleOf(B, 'BETA'), 'Beta from the PC');
    assert.equal(await titleOf(B, 'ALPHA'), 'Alpha from the tablet', 'nothing lost');
    for (const n of left) assert.ok(folders.disks.get('B').names().includes(n), 'never deleted: ' + n);
    assert.equal(await indicator(B), 'Synced');
    await B.evaluate(() => sessionStorage.removeItem('cft-test-settle'));
    await B.reload();
    await waitForAppReady(B);
    assert.deepEqual(errors, []);
  });

  test('both devices change the same project: the question comes once the folder has stayed the same, and keeping one side reaches the other', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await setTitle(A, 'ALPHA', 'Alpha typed on PC');
    await syncNow(A);
    await setTitle(B, 'ALPHA', 'Alpha typed on Tablet');
    await syncNow(B);
    toB(); toA();
    const first = await syncNow(B);
    assert.notEqual(first.state, 'conflict', 'not at the first look: the folder has just changed');
    // The folder stays the same; the device looks again by itself and then asks.
    await B.waitForFunction(() => Sync.status().state === 'conflict', null, { timeout: 20000 });
    await settings(B);
    await B.click('#device-sync-card [data-act="sync-resolve"]');
    await B.waitForSelector('#sync-conflict');
    await B.click('.modal [data-act="sync-keep-mine"]');
    await B.waitForSelector('#sync-conflict', { state: 'detached' });
    await waitState(B, 'synced');
    toA();
    await syncNow(A);
    await A.waitForFunction(() => DB.row("SELECT title FROM projects WHERE code = 'ALPHA'").title === 'Alpha typed on Tablet', null, { timeout: 20000 });
    assert.deepEqual(errors, []);
  });

  test('after the browser is closed, the folder needs one Reconnect click: no folder window, the same folder', async () => {
    const A = devices.A.page;
    folders.disks.get('A').permission = 'prompt';
    const picksBefore = folders.picks.length;
    await A.reload();
    await waitForAppReady(A);
    await settings(A);
    await waitState(A, 'needs-sign-in');
    assert.equal(await stateLine(A), PERMISSION);
    assert.equal(await indicator(A), 'Reconnect to Sync');
    assert.equal(await A.getAttribute('#sync-indicator', 'title'), 'The sync folder needs your permission again. Click to reconnect.');
    assert.equal(folders.disks.get('A').requests, 0, 'no permission prompt without a click');
    await clearToasts(A);
    await A.click('#device-sync-card [data-act="sync-reconnect"]');
    await waitState(A, 'synced');
    assert.equal(await lastToast(A), 'Reconnected to the sync folder.');
    assert.equal(folders.picks.length, picksBefore, 'no folder window: the remembered folder was asked about');
    assert.equal(folders.disks.get('A').requests, 1);
  });

  test('a different folder picked at Reconnect is refused, nothing is written to it, and the right one is accepted', async () => {
    const A = devices.A.page;
    const diskA = folders.disks.get('A');
    diskA.gone = true;                      // the folder was moved: the remembered one cannot be found
    await syncNow(A);
    await settings(A);
    assert.equal((await status(A)).state, 'offline');
    assert.match(await stateLine(A), /The sync folder cannot be reached right now/);
    // Reconnect: the folder window opens (the remembered folder is gone), and the person picks another folder.
    folders.nextPick.set('A', 'X');
    await clearToasts(A);
    await A.evaluate(() => Sync.reconnect());
    const st = await status(A);
    assert.equal(st.state, 'needs-sign-in');
    assert.equal(st.error.code, 'wrong-account');
    assert.equal(st.error.message, 'This device syncs through the folder “Facility Sync”, but the folder chosen now (“Some Other Folder”) is a different one. Nothing was changed. Click Reconnect and choose the folder “Facility Sync”.');
    await settings(A);
    assert.equal(await stateLine(A), st.error.message);
    assert.deepEqual(folders.disks.get('X').names().filter((n) => n !== 'cft-folder.json'), [], 'no copy or key written to the other folder');
    // The folder is back where it was, and the person picks it.
    diskA.gone = false;
    folders.nextPick.set('A', 'A');
    await A.click('#device-sync-card [data-act="sync-reconnect"]');
    await waitState(A, 'synced');
    assert.deepEqual(errors, []);
    assert.deepEqual(foreign, []);
  });

  test('turning off forgets the folder on this device and deletes nothing in it', async () => {
    const A = devices.A.page;
    const before = folders.disks.get('A').names();
    await settings(A);
    await A.click('#device-sync-card [data-act="sync-off"]');
    await A.click('.modal [data-act="yes"]');
    await A.waitForFunction(() => !Sync.status().enabled);
    assert.equal(await A.evaluate(() => DB.syncStore.get('sync:folder')), undefined);
    assert.deepEqual(folders.disks.get('A').names(), before);
  });
});
