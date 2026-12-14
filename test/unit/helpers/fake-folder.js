/* fake-folder.js — a folder on a pretend disk, with the browser's folder access over it, for the Device Sync folder tests.
 *
 * js/sync-folder.js uses the browser's folder access (a folder handle from showDirectoryPicker, file handles, writable streams).
 * None of that exists under Node, so this file builds the same objects over a Map, behaving as Chrome was seen to behave
 * (docs/tools/folder-access-test.html, its self-test):
 *   • getFileHandle(name, { create: true }) makes an EMPTY file under that name at once;
 *   • while a writable stream is open, the bytes go to a second file, "<name>.crswap", which is visible in the listing, and the
 *     real name stays empty until close() puts them there in one step; abort() drops the .crswap file;
 *   • move(newName) renames a file in one step (switched off with `move: false`, as in a browser that does not offer it);
 *   • isSameEntry(other) is true only for a handle onto the same folder (a copy of a folder is another folder);
 *   • errors are DOMExceptions with the browser's names (NotFoundError, NotAllowedError, ...).
 * And as real disks and sync programs behave, which the app must not assume away:
 *   • the listing order is NOT the order the files were written in (a fixed scramble of the names);
 *   • a folder can hold sub-folders (`disk.mkdir(name)`), listed with kind 'directory', possibly with a sync file's name;
 *   • a file can be held by another program for a moment (`disk.lock(name, reads)`: that many reads fail NotReadableError);
 *   • an online-only file (not downloaded yet) can read slowly, in small pieces, and its download can stop part-way
 *     (`disk.cloudOnly(name, { stops })`: that many reads end early, giving fewer bytes than the file's size);
 *   • a removed file can come back (`disk.restore(name)`: a sync program bringing back what was deleted, from its bin);
 *   • a disk can ignore letter case (`caseInsensitive: true`): "SNAP-…" and "snap-…" are then one file.
 *
 *   const disk = createDisk('Sync', { now });  // one folder; file times from `now` (a test's clock) when given
 *   const dir = disk.handle();                 // a folder handle onto it (as the folder window would give)
 *   disk.permission = 'prompt';                // what queryPermission answers ('granted' | 'prompt' | 'denied')
 *   disk.grant = 'granted';                    // what requestPermission answers
 *   disk.gone = true;                          // the folder cannot be reached (a removed drive, a moved folder)
 *   disk.write(name, bytes) / read / remove / names() / sizeOf(name) / timeOf(name)   look at and change the folder directly
 *
 * carry(from, to, plan) copies what one folder holds to another the way a file-sync program does (see its comment), including
 * the conflict copies real programs make when two different files of one name meet.
 */
'use strict';

const err = (name, message) => new DOMException(message || name, name);

// File times for a disk with no clock of its own: close to now, one second apart, always moving forward.
let tick = Date.now();
const nextTime = () => (tick += 1000);

// A fixed scramble of names (FNV-1a of the name), so that a listing is never in the order the files were written in.
function scramble(name) {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) { h ^= name.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}

function createDisk(folderName = 'Sync', { move = true, now = null, caseInsensitive = false } = {}) {
  const files = new Map();   // name → { bytes, modified }
  const trashed = new Map(); // name → what was removed (so a sync program can bring it back)
  const dirs = new Set();    // sub-folders
  const locks = new Map();   // name → reads that still fail
  const cloud = new Map();   // name → { stops }: an online-only file
  let last = 0;
  // The time a file gets when written: the test's clock where one is given, always later than the last.
  const time = () => { const t = now ? Math.max(now(), last + 1) : nextTime(); last = t; return t; };
  // The name a file is kept under: on a disk that ignores case, the name it was first written with.
  const keyOf = (name) => {
    if (!caseInsensitive || files.has(name)) return name;
    const low = String(name).toLowerCase();
    for (const k of files.keys()) if (k.toLowerCase() === low) return k;
    return name;
  };
  const disk = {
    name: folderName,
    files,
    dirs,
    caseInsensitive,
    permission: 'granted',
    grant: 'granted',
    gone: false,
    move,
    // Every write that went straight under a final name of the engine's, for the tests that look at how files are written.
    log: [],
    requests: 0,             // how many times requestPermission was asked
    now: time,
    keyOf,
    write(name, bytes, modified) { files.set(keyOf(name), { bytes: Uint8Array.from(bytes), modified: modified || time() }); },
    read(name) { const f = files.get(keyOf(name)); return f ? f.bytes.slice() : null; },
    remove(name) { const k = keyOf(name); const f = files.get(k); if (f) trashed.set(k, f); return files.delete(k); },
    trashedNames: () => Array.from(trashed.keys()).sort(),
    restore(name) { const f = trashed.get(name); if (!f) return false; trashed.delete(name); files.set(keyOf(name), f); return true; },
    names: () => Array.from(files.keys()).sort(),
    sizeOf(name) { const f = files.get(keyOf(name)); return f ? f.bytes.length : null; },
    timeOf(name) { const f = files.get(keyOf(name)); return f ? f.modified : null; },
    mkdir(name) { dirs.add(name); },
    lock(name, reads = Infinity) { locks.set(keyOf(name), reads); },
    unlock(name) { locks.delete(keyOf(name)); },
    cloudOnly(name, { stops = 0 } = {}) { cloud.set(keyOf(name), { stops }); },
    handle: () => dirHandle(disk),
    // Internal: one read of a file's content (a lock or an online-only file can fail it, or cut it short).
    _readOf(name) {
      const k = keyOf(name);
      const n = locks.get(k);
      if (n !== undefined) {
        if (n <= 1) locks.delete(k); else locks.set(k, n - 1);
        if (n > 0) throw err('NotReadableError', 'The file is in use by another program.');
      }
      const c = cloud.get(k);
      // Whether this read of the content stops part-way (decided when the content is read, not when the file is looked at).
      const stops = () => { if (c && c.stops > 0) { c.stops -= 1; return true; } return false; };
      return { online: !!c, stops };
    },
  };
  return disk;
}

function checkReach(disk) {
  if (disk.gone) throw err('NotFoundError', 'A requested file or directory could not be found.');
}
function checkPerm(disk) {
  checkReach(disk);
  if (disk.permission !== 'granted') throw err('NotAllowedError', 'Permission was not granted.');
}

function fileObject(entry, how = {}) {
  const bytes = entry.bytes.slice();
  const piece = how.online ? 7000 : 100000;
  const cut = () => (how.stops && how.stops() ? Math.floor(bytes.length / 2) : bytes.length);
  return {
    size: bytes.length,
    lastModified: entry.modified,
    async arrayBuffer() { return bytes.slice(0, cut()).buffer; },
    async text() { return new TextDecoder().decode(bytes.slice(0, cut())); },
    stream() {
      let at = 0;
      const end = cut();
      return {
        getReader() {
          return {
            async read() {
              if (how.online) await new Promise((r) => setImmediate(r));   // an online-only file arrives slowly
              if (at >= end) return { done: true, value: undefined };
              const p = bytes.slice(at, Math.min(end, at + piece));
              at += p.length;
              return { done: false, value: p };
            },
          };
        },
      };
    },
  };
}

function fileHandle(disk, name) {
  const h = {
    kind: 'file',
    get name() { return name; },
    async getFile() {
      checkPerm(disk);
      const f = disk.files.get(disk.keyOf(name));
      if (!f) throw err('NotFoundError');
      const how = disk._readOf(name);
      return fileObject(f, how);
    },
    async createWritable() {
      checkPerm(disk);
      if (!disk.files.has(disk.keyOf(name))) throw err('NotFoundError');
      const swap = name + '.crswap';
      disk.files.set(swap, { bytes: new Uint8Array(0), modified: disk.now() });
      const parts = [];
      let open = true;
      return {
        async write(chunk) {
          if (!open) throw err('InvalidStateError');
          checkPerm(disk);
          parts.push(Uint8Array.from(chunk));
          const total = parts.reduce((n, p) => n + p.length, 0);
          const all = new Uint8Array(total);
          let at = 0;
          for (const p of parts) { all.set(p, at); at += p.length; }
          disk.files.set(swap, { bytes: all, modified: disk.now() });
        },
        async close() {
          if (!open) throw err('InvalidStateError');
          checkPerm(disk);
          open = false;
          const s = disk.files.get(swap);
          disk.files.delete(swap);
          disk.files.set(disk.keyOf(name), { bytes: s ? s.bytes : new Uint8Array(0), modified: disk.now() });
          disk.log.push(name);
        },
        async abort() { open = false; disk.files.delete(swap); },
      };
    },
  };
  if (disk.move) {
    h.move = async (newName) => {
      checkPerm(disk);
      const k = disk.keyOf(name);
      const f = disk.files.get(k);
      if (!f) throw err('NotFoundError');
      if (typeof newName !== 'string') throw new TypeError('not supported');
      disk.files.delete(k);
      disk.files.set(disk.keyOf(newName), { bytes: f.bytes, modified: disk.now() });
      name = newName;
    };
  }
  return h;
}

function dirHandle(disk) {
  async function* values() {
    checkPerm(disk);
    const all = Array.from(disk.files.keys()).map((n) => ({ n, dir: false }))
      .concat(Array.from(disk.dirs, (n) => ({ n, dir: true })))
      .sort((a, b) => scramble(a.n) - scramble(b.n) || (a.n < b.n ? -1 : 1));
    for (const { n, dir } of all) {
      if (dir) { if (disk.dirs.has(n)) yield { kind: 'directory', name: n }; continue; }
      if (!disk.files.has(n)) continue;
      yield fileHandle(disk, n);
    }
  }
  return {
    kind: 'directory',
    name: disk.name,
    disk,
    async isSameEntry(other) { return !!other && other.disk === disk; },
    async queryPermission() { if (disk.gone) throw err('NotFoundError'); return disk.permission; },
    async requestPermission() {
      disk.requests += 1;
      if (disk.gone) throw err('NotFoundError');
      disk.permission = disk.grant;
      return disk.permission;
    },
    async getFileHandle(name, opts) {
      checkPerm(disk);
      if (disk.dirs.has(name)) throw err('TypeMismatchError', 'A directory of that name exists.');
      if (!disk.files.has(disk.keyOf(name))) {
        if (!(opts && opts.create)) throw err('NotFoundError');
        disk.files.set(name, { bytes: new Uint8Array(0), modified: disk.now() });
      }
      return fileHandle(disk, name);
    },
    async removeEntry(name) {
      checkPerm(disk);
      if (!disk.remove(name)) throw err('NotFoundError');
    },
    values,
    async* entries() { for await (const h of values()) yield [h.name, h]; },
  };
}

// The name a sync program gives the losing file when two different files of one name meet. `device` is the folder whose file
// it is (its disk name, as a program names the computer).
const CONFLICT_NAMES = {
  drive: (name) => insertBeforeExt(name, ' (1)'),                                                           // Google Drive for desktop
  dropbox: (name, device) => insertBeforeExt(name, ' (' + device + '’s conflicted copy 2026-12-14)'), // Dropbox
  onedrive: (name, device) => insertBeforeExt(name, '-' + device.replace(/\s+/g, '')),                     // OneDrive
};
function insertBeforeExt(name, text) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) + text + name.slice(dot) : name + text;
}
const sameBytes = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
const signature = (bytes) => bytes.length + ':' + Buffer.from(bytes).toString('base64').slice(0, 64) + ':' + Buffer.from(bytes.slice(-48)).toString('base64');

/* carry(from, to, plan): one pass of a file-sync program over two folders (what Google Drive for desktop, FolderSync or
   Syncthing do between a device and the cloud and on to another device, folded into one step).
   It copies every file `from` has and `to` lacks or holds at another content, and removes from `to` what `from` removed since
   the last pass (`seen`, a Set the caller keeps per direction). `plan` changes how:
     skip(name)       → true leaves that file for a later pass (a file that arrives late)
     pieces(name)     → a list of fractions: the file arrives in that many passes, at each fraction of its size ([0, 0.5, 1]:
                        empty, then half, then whole)
     leftovers        → also leaves a "<name>.crswap" file and a "snap-…(1).cft"-style conflict copy beside each file
     keepDeleted      → never removes anything (a program that brings deletions late)
     conflict         → { style: 'drive' | 'dropbox' | 'onedrive', keep: 'to' | 'from' }: when `to` holds a DIFFERENT file of
                        the same name that this program did not bring there (each device wrote its own), the two are not
                        merged: one keeps the name (`keep`, by default the one already in `to`) and the other is written beside
                        it under the program's conflict name (by default Google Drive's "name (1).ext")
   Files whose name starts with "cft-part-" (the app's own temporary files) are carried like any other: a sync program does not
   know them. Answers the names that changed in `to`. */
function carry(from, to, plan = {}) {
  const state = plan.state || (plan.state = { seen: new Set(), stage: new Map() });
  if (!state.carried) state.carried = new Map();
  const style = (plan.conflict && plan.conflict.style) || 'drive';
  const keep = (plan.conflict && plan.conflict.keep) || 'to';
  const changed = [];
  for (const [name, f] of from.files) {
    if (name.endsWith('.crswap')) continue;
    if (plan.skip && plan.skip(name)) continue;
    const have = to.files.get(to.keyOf(name));
    const fractions = plan.pieces ? plan.pieces(name) : null;
    let bytes = f.bytes;
    if (fractions && fractions.length) {
      const key = name + '\u0000' + f.bytes.length;
      const k = state.stage.has(key) ? state.stage.get(key) : 0;
      const fr = fractions[Math.min(k, fractions.length - 1)];
      state.stage.set(key, k + 1);
      bytes = f.bytes.slice(0, Math.floor(f.bytes.length * fr));
    }
    if (have && sameBytes(have.bytes, bytes)) { state.seen.add(name); continue; }
    // Two different files of one name, the one in `to` written there by its own device (not brought by this program): a
    // conflict copy, never a silent overwrite.
    const whole = !fractions || bytes.length === f.bytes.length;
    if (have && whole && have.bytes.length > 0 && state.carried.get(name) !== signature(have.bytes)) {
      const name2 = CONFLICT_NAMES[style](name, keep === 'to' ? from.name : to.name);
      if (keep === 'to') {
        to.files.set(name2, { bytes: Uint8Array.from(bytes), modified: to.now() });
        changed.push(name2);
      } else {
        to.files.set(name2, have);
        to.files.set(to.keyOf(name), { bytes: Uint8Array.from(bytes), modified: to.now() });
        state.carried.set(name, signature(bytes));
        changed.push(name, name2);
      }
      state.seen.add(name);
      continue;
    }
    to.files.set(to.keyOf(name), { bytes: Uint8Array.from(bytes), modified: to.now() });
    state.carried.set(name, signature(bytes));
    changed.push(name);
    state.seen.add(name);
    if (plan.leftovers) {
      to.files.set(name + '.crswap', { bytes: Uint8Array.from(bytes.slice(0, 3)), modified: to.now() });
      to.files.set(insertBeforeExt(name, ' (1)'), { bytes: Uint8Array.from(bytes), modified: to.now() });
    }
  }
  if (!plan.keepDeleted) {
    for (const name of Array.from(state.seen)) {
      if (!from.files.has(name) && to.files.has(to.keyOf(name))) { to.remove(name); changed.push('-' + name); state.seen.delete(name); }
    }
  }
  return changed;
}

module.exports = { createDisk, carry, err, CONFLICT_NAMES };
