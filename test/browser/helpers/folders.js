/* folders.js — the folders of the Device Sync folder specs, held in the Node test process, and the stand-in for the browser's folder
 * access that each page gets before the app's scripts load (every call forwarded to those folders through exposeFunction).
 *
 * The folders are test/unit/helpers/fake-folder.js disks: a pretend disk that behaves as Chrome's folder access was seen to behave
 * (the ".crswap" file, the empty file under the real name while a write is open), lists in an order that is not the order of
 * writing, may hold sub-folders, and tells a folder from a copy of it (isSameEntry).
 *
 *   const folders = createFolders();
 *   folders.add('A', 'Facility Sync')           a folder, by id
 *   folders.nextPick.set('A', 'A' | 'cancel')   what the folder window gives the device 'A' next
 *   folders.picks                               every time the folder window opened
 *   ctx.exposeFunction('__folderFs', (dev, op, args) => folders.handle(dev, op, args));
 *   ctx.exposeFunction('__folderWritable', (op, id, data) => folders.handleWritable(op, id, data));
 *   ctx.addInitScript(pageFolders, { device: 'A', settleMs, noFolderAccess, goneMs })
 */
'use strict';

const { createDisk } = require('../../unit/helpers/fake-folder');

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
        case 'values': { const out = []; for await (const h of dir.values()) out.push({ name: h.name, kind: h.kind }); return { value: out }; }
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
  if (opts.goneMs !== undefined) window.__CFT_SYNC_FOLDER_GONE_MS__ = opts.goneMs;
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
    // The same folder on the disk: the same folder id (a copy of a folder is another folder).
    async isSameEntry(other) { return !!other && other.kind === 'directory' && other.fid === this.fid; }
    async* values() {
      for (const e of await call('values', this.fid)) yield e.kind === 'directory' ? { kind: 'directory', name: e.name } : new FakeFile(this.fid, e.name);
    }
    async* entries() { for await (const h of this.values()) yield [h.name, h]; }
  }
  window.showDirectoryPicker = async (o) => { const r = await call('pick', o); return new FakeDir(r.id, r.name); };
  window.__CFT_SYNC_FOLDER_REVIVE__ = (v) => (v && v.handle && v.handle.fid ? Object.assign({}, v, { handle: new FakeDir(v.handle.fid, v.handle.name) }) : v);
}

module.exports = { createFolders, pageFolders };
