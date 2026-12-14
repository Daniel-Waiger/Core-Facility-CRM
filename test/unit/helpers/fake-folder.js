/* fake-folder.js — a folder on a pretend disk, with the browser's folder access over it, for the Device Sync folder tests.
 *
 * js/sync-folder.js uses the browser's folder access (a folder handle from showDirectoryPicker, file handles, writable streams).
 * None of that exists under Node, so this file builds the same objects over a Map, behaving as Chrome was seen to behave
 * (docs/tools/folder-access-test.html, its self-test):
 *   • getFileHandle(name, { create: true }) makes an EMPTY file under that name at once;
 *   • while a writable stream is open, the bytes go to a second file, "<name>.crswap", which is visible in the listing, and the
 *     real name stays empty until close() puts them there in one step; abort() drops the .crswap file;
 *   • move(newName) renames a file in one step (switched off with `move: false`, as in a browser that does not offer it);
 *   • errors are DOMExceptions with the browser's names (NotFoundError, NotAllowedError, ...).
 *
 *   const disk = createDisk('Sync');           // one folder
 *   const dir = disk.handle();                 // a folder handle onto it (as the folder window would give)
 *   disk.permission = 'prompt';                // what queryPermission answers ('granted' | 'prompt' | 'denied')
 *   disk.grant = 'granted';                    // what requestPermission answers
 *   disk.gone = true;                          // the folder cannot be reached (a removed drive)
 *   disk.write(name, bytes) / read / remove / names() / sizeOf(name)   look at and change the folder directly
 *
 * carry(from, to, plan) copies what one folder holds to another the way a file-sync program does (see its comment).
 */
'use strict';

const err = (name, message) => new DOMException(message || name, name);

let tick = 1700000000000;
const nextTime = () => (tick += 1000);

function createDisk(folderName = 'Sync', { move = true } = {}) {
  const files = new Map();   // name → { bytes, modified }
  const disk = {
    name: folderName,
    files,
    permission: 'granted',
    grant: 'granted',
    gone: false,
    move,
    // Every write that went straight under a final name of the engine's, for the tests that look at how files are written.
    log: [],
    requests: 0,             // how many times requestPermission was asked
    write(name, bytes, modified) { files.set(name, { bytes: Uint8Array.from(bytes), modified: modified || nextTime() }); },
    read(name) { const f = files.get(name); return f ? f.bytes.slice() : null; },
    remove(name) { return files.delete(name); },
    names: () => Array.from(files.keys()).sort(),
    sizeOf(name) { const f = files.get(name); return f ? f.bytes.length : null; },
    handle: () => dirHandle(disk),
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

function fileObject(entry) {
  const bytes = entry.bytes.slice();
  return {
    size: bytes.length,
    lastModified: entry.modified,
    async arrayBuffer() { return bytes.slice().buffer; },
    async text() { return new TextDecoder().decode(bytes); },
    stream() {
      let at = 0;
      return {
        getReader() {
          return {
            async read() {
              if (at >= bytes.length) return { done: true, value: undefined };
              const piece = bytes.slice(at, Math.min(bytes.length, at + 100000));
              at += piece.length;
              return { done: false, value: piece };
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
      const f = disk.files.get(name);
      if (!f) throw err('NotFoundError');
      return fileObject(f);
    },
    async createWritable() {
      checkPerm(disk);
      if (!disk.files.has(name)) throw err('NotFoundError');
      const swap = name + '.crswap';
      disk.files.set(swap, { bytes: new Uint8Array(0), modified: nextTime() });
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
          disk.files.set(swap, { bytes: all, modified: nextTime() });
        },
        async close() {
          if (!open) throw err('InvalidStateError');
          checkPerm(disk);
          open = false;
          const s = disk.files.get(swap);
          disk.files.delete(swap);
          disk.files.set(name, { bytes: s ? s.bytes : new Uint8Array(0), modified: nextTime() });
          disk.log.push(name);
        },
        async abort() { open = false; disk.files.delete(swap); },
      };
    },
  };
  if (disk.move) {
    h.move = async (newName) => {
      checkPerm(disk);
      const f = disk.files.get(name);
      if (!f) throw err('NotFoundError');
      if (typeof newName !== 'string') throw new TypeError('not supported');
      disk.files.delete(name);
      disk.files.set(newName, { bytes: f.bytes, modified: nextTime() });
      name = newName;
    };
  }
  return h;
}

function dirHandle(disk) {
  async function* values() {
    checkPerm(disk);
    for (const name of Array.from(disk.files.keys())) {
      if (!disk.files.has(name)) continue;
      yield fileHandle(disk, name);
    }
  }
  return {
    kind: 'directory',
    name: disk.name,
    disk,
    async queryPermission() { if (disk.gone) throw err('NotFoundError'); return disk.permission; },
    async requestPermission() {
      disk.requests += 1;
      if (disk.gone) throw err('NotFoundError');
      disk.permission = disk.grant;
      return disk.permission;
    },
    async getFileHandle(name, opts) {
      checkPerm(disk);
      if (!disk.files.has(name)) {
        if (!(opts && opts.create)) throw err('NotFoundError');
        disk.files.set(name, { bytes: new Uint8Array(0), modified: nextTime() });
      }
      return fileHandle(disk, name);
    },
    async removeEntry(name) {
      checkPerm(disk);
      if (!disk.files.delete(name)) throw err('NotFoundError');
    },
    values,
    async* entries() { for await (const h of values()) yield [h.name, h]; },
  };
}

/* carry(from, to, plan): one pass of a file-sync program over two folders (what Google Drive for desktop, FolderSync or
   Syncthing do between a device and the cloud and on to another device, folded into one step).
   It copies every file `from` has and `to` lacks or holds at another size, and removes from `to` what `from` removed since the
   last pass (`seen`, a Set the caller keeps per direction). `plan` changes how:
     skip(name)       → true leaves that file for a later pass (a file that arrives late)
     pieces(name)     → a list of fractions: the file arrives in that many passes, at each fraction of its size ([0, 0.5, 1]:
                        empty, then half, then whole)
     leftovers        → also leaves a "<name>.crswap" file and a "snap-…(1).cft"-style conflict copy beside each file
     keepDeleted      → never removes anything (a program that brings deletions late)
   Files whose name starts with "cft-part-" (the app's own temporary files) are carried like any other: a sync program does not
   know them. Answers the names that changed in `to`. */
function carry(from, to, plan = {}) {
  const state = plan.state || (plan.state = { seen: new Set(), stage: new Map() });
  const changed = [];
  for (const [name, f] of from.files) {
    if (name.endsWith('.crswap')) continue;
    if (plan.skip && plan.skip(name)) continue;
    const have = to.files.get(name);
    const fractions = plan.pieces ? plan.pieces(name) : null;
    let bytes = f.bytes;
    if (fractions && fractions.length) {
      const key = name + '\u0000' + f.bytes.length;
      const k = state.stage.has(key) ? state.stage.get(key) : 0;
      const fr = fractions[Math.min(k, fractions.length - 1)];
      state.stage.set(key, k + 1);
      bytes = f.bytes.slice(0, Math.floor(f.bytes.length * fr));
    }
    if (have && have.bytes.length === bytes.length && Buffer.compare(Buffer.from(have.bytes), Buffer.from(bytes)) === 0) { state.seen.add(name); continue; }
    to.files.set(name, { bytes: Uint8Array.from(bytes), modified: nextTime() });
    changed.push(name);
    state.seen.add(name);
    if (plan.leftovers) {
      to.files.set(name + '.crswap', { bytes: Uint8Array.from(bytes.slice(0, 3)), modified: nextTime() });
      const dot = name.lastIndexOf('.');
      to.files.set(name.slice(0, dot) + ' (1)' + name.slice(dot), { bytes: Uint8Array.from(bytes), modified: nextTime() });
    }
  }
  if (!plan.keepDeleted) {
    for (const name of Array.from(state.seen)) {
      if (!from.files.has(name) && to.files.has(name)) { to.files.delete(name); changed.push('-' + name); state.seen.delete(name); }
    }
  }
  return changed;
}

module.exports = { createDisk, carry, err };
