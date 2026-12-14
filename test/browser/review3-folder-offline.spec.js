/* review3-folder-offline.spec.js — independent review of the folder connection: a sync folder that was moved or renamed for good.
 *
 * EXPECTED TO FAIL on the reviewed commit. The manual (docs/manual/device-sync.html, the indicator table) says for the folder way's
 * "Offline" line: "If the folder moved for good, click Reconnect and pick it in its new place." The engine puts a device whose folder
 * cannot be found in the state "offline" (js/sync-folder.js classify: NotFoundError on the folder), and the card draws Reconnect only
 * for "needs-sign-in" and "needs-rejoin" (js/views.js deviceSyncCard); the indicator reconnects only in "needs-sign-in" (js/app.js
 * syncIndicatorClicked). So there is no button that reaches the folder window: the device stays "Offline" for good, and the only
 * way out is Turn Off Device Sync and joining again (Admin Mode).
 * The page helpers are copied from test/browser/sync-folder.spec.js (the folder window and handles forwarded to a pretend disk).
 */
'use strict';

const { test: nodeTest, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');
const { createDisk } = require('../unit/helpers/fake-folder');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';
const test = (name, fn) => nodeTest(name, { timeout: 120000 }, fn);
const PASS = 'correct horse battery staple';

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

describe('review 3: a sync folder moved for good', { skip }, () => {
  let browser; let srv; let folders;
  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    folders = createFolders();
    folders.add('A', 'Facility Sync');
    folders.add('A2', 'Facility Sync');
  });
  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  test('the card offers a way to pick the folder in its new place (the manual: "click Reconnect and pick it in its new place")', async () => {
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    await ctx.exposeFunction('__folderFs', (dev, op, args) => folders.handle(dev, op, args));
    await ctx.exposeFunction('__folderWritable', (op, id, data) => folders.handleWritable(op, id, data));
    await ctx.addInitScript(pageFolders, { device: 'A', settleMs: 2500, noFolderAccess: false });
    const page = await ctx.newPage();
    await page.goto(srv.base + '/index.html');
    await waitForAppReady(page);
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '1'); App.refresh(); App.route('settings'); });
    folders.nextPick.set('A', 'A');
    const r = await page.evaluate(async (p) => { const c = await Sync.connect('folder'); return c.ok ? Sync.setUp({ passphrase: p, deviceName: 'Office PC' }) : c; }, PASS);
    assert.equal(r.ok, true, JSON.stringify(r));
    // The person moves the sync folder to another place (its files go with it): the folder this device remembers is gone.
    const A = folders.disks.get('A'); const A2 = folders.disks.get('A2');
    for (const n of A.names()) A2.write(n, A.read(n));
    A.gone = true;
    const s = await page.evaluate(() => Sync.syncNow());
    assert.equal(s.state, 'offline', JSON.stringify(s.error));
    await page.evaluate(() => App.route('settings'));
    const acts = await page.evaluate(() => Array.from(document.querySelectorAll('#device-sync-card [data-act]'), (b) => b.dataset.act));
    // The engine itself would let the person pick the moved folder (Reconnect opens the folder window when the folder is gone):
    folders.nextPick.set('A', 'A2');
    const picksBefore = folders.picks.length;
    const can = await page.evaluate(() => Sync.reconnect());
    assert.ok(folders.picks.length > picksBefore && can.ok, 'Sync.reconnect() would have worked: ' + JSON.stringify(can));
    assert.ok(acts.includes('sync-reconnect'), 'the card in the "offline" state offers only: ' + acts.join(', ') + ' — no Reconnect, so the folder window can never be opened');
    await ctx.close();
  });
});
