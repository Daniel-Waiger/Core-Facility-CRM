/* sync-folder.js — Device Sync through a folder on this device: the connection everyone gets by default.
 *
 * This file registers ONE adapter with the sync engine (js/sync.js, `Sync.registerAdapter`) and holds no rule of sync: the engine
 * decides what to send, what to receive and when to ask a person. What lives here is only how to use a folder:
 *
 *   The person picks an ordinary folder on the device (the browser's own folder window). The app writes its encrypted sync files
 *   into it and reads the other devices' files from it. Getting the files from one device to another is NOT this app's work:
 *   a file-sync program of the person's own does it (Google Drive for desktop on a PC, with the folder inside the Drive folder;
 *   on an Android tablet a Google Drive folder picked directly, where the browser offers one, or a folder on the tablet that a
 *   sync app keeps in step with Drive). OneDrive, Dropbox, Syncthing or a USB stick work the same way: the app only sees a folder.
 *   So the app calls no Google service on this route, needs no Client ID, no account and no registration, and makes no network
 *   request of any kind.
 *
 *   signIn({ interactive, choose })  see signIn below: a click may open the folder window or ask the browser's permission again;
 *                                    without a click nothing is ever opened or asked.
 *   list / get / put / remove        the sync files in that folder (only names the engine uses; nothing else is ever touched).
 *   account()                        the folder's name, for the card.
 *   accountKey()                     "folder:" and the id written in the folder's marker file (cft-folder.json), so that a
 *                                    different folder chosen later is caught as a different Google account is (see accountKey).
 *   settleMs                         10 minutes: the files of the other devices arrive through another program, which may bring
 *                                    a file late or in pieces; the engine asks nothing until the folder has stayed the same that
 *                                    long (js/sync.js, "A FOLDER THAT ANOTHER PROGRAM FILLS").
 *
 * WHAT IT NEVER DOES
 *   • Open the folder window or a permission prompt without a person's click (a check that runs by itself only reads what the
 *     browser already allows, and otherwise says "Reconnect").
 *   • Touch a file whose name is not one the engine uses (its listing leaves every other file out, and remove refuses one).
 *     The marker file and its own temporary files are the only other files it writes.
 *   • Delete a file it did not write: a temporary file of the folder's sync program, a conflict copy such as
 *     "snap-…(1).cft", a ".crswap" file of the browser: none of them is listed, so none is ever removed.
 *   • Register anything in the demo sandbox (window.IS_DEMO), or beside a stand-in a test handed over.
 *   • Contact anything at all. Loading this file touches no folder, no storage and no page.
 *   • Show text from the file system as HTML: every message is one of the sentences below, and the folder's name is handed on
 *     as plain text (the screen escapes it).
 *
 * Errors carry `kind` ('auth' | 'offline' | 'other', what the engine acts on), a `code` of this file's own and a plain sentence.
 *
 * Under window.__CFT_TEST_HOOKS__ === true (set by a test harness before the scripts load, never by the app) the pure helpers and a
 * way to build an adapter over a pretend folder are put on window.__CFT_SYNC_FOLDER__; nothing else is attached to window.
 */
(function (global) {
  'use strict';

  const HOOKS = global.__CFT_TEST_HOOKS__ === true;

  const ID = 'folder';
  const LABEL = 'A Folder on This Device';
  const NOUN = 'the sync folder';
  const STORE_KEY = 'sync:folder';            // DB.syncStore: the folder this device uses (a folder handle the browser can keep)
  const MARKER = 'cft-folder.json';           // the file that says which folder this is (see accountKey)
  const MARKER_KIND = 'core-facility-sync-folder';
  const TEMP_PREFIX = 'cft-part-';            // a file being written, before it gets its real name (see put)
  const TEMP_SUFFIX = '.tmp';
  const PICKER_ID = 'cft-sync-folder';        // the browser opens its folder window where it was last opened for this id
  const SETTLE_MS = 10 * 60 * 1000;           // see settleMs above
  const CHUNK = 1024 * 1024;                  // bytes written or read at a time (progress is reported after each)

  const SAYS = {
    unsupported: 'This browser cannot keep a folder in step with the app. Use Chrome or Edge, on a PC or an Android tablet, for this connection.',
    'no-folder': 'This device no longer knows which folder it syncs through. Click Reconnect and choose the sync folder.',
    'not-chosen': 'No folder was chosen, so nothing was changed.',
    permission: 'The app needs your permission to use the sync folder again. Click Reconnect and allow it; nothing is lost meanwhile.',
    denied: 'The browser did not allow the app to change files in that folder, so nothing was changed. Try again and allow changes to the folder.',
    'click-again': 'The browser lets the app use a folder only straight after a click. Click the button again.',
    gone: 'The sync folder cannot be reached right now (a drive that was removed, or a folder that was moved, renamed or deleted). Changes stay on this device and are sent when the folder is back.',
    'not-found': 'A file in the sync folder is no longer there.',
    busy: 'Another program is using a file in the sync folder. Sync tries again at the next check.',
    full: 'The disk that holds the sync folder is full, so nothing could be written. Free up space, then sync again. Nothing was lost: the changes stay on this device.',
    'not-readable': 'A file in the sync folder could not be read just now (the program that keeps the folder in step may be writing it). Sync tries again at the next check.',
    'write-failed': 'A file could not be written whole to the sync folder, so it was removed again. Sync tries again at the next check.',
    exists: 'A file of that name is already in the sync folder.',
    cancelled: 'The transfer to the sync folder was stopped because sync was stopped on this device.',
    failed: 'The sync folder did not answer as expected. Sync tries again at the next check.',
    internal: 'Something went wrong inside the app while it was using the sync folder, so nothing was changed. Sync tries again at the next check.',
  };

  // The engine's sentences that name the cloud storage, said for a folder (see "words" in the engine's adapter contract).
  const WORDS = {
    'no-copy-here': 'The sync folder holds no synced copy: its files may have been deleted. If they come back, sync carries on by itself. Otherwise start the synced copy again from this device with Reset Cloud Copy, or join again from a device that still syncs.',
    'folder-not-empty': 'This folder holds synced copies but no key file for them. If Device Sync was set up on another device a moment ago, its files may still be arriving: wait a few minutes and try again. Otherwise choose another folder.',
    // A folder this device was not set up with. Built from the two folder names (plain text, the screen escapes them).
    wrongAccount(known, other) {
      const them = other ? ' (“' + other + '”)' : '';
      return known
        ? 'This device syncs through the folder “' + known + '”, but the folder chosen now' + them + ' is a different one. Nothing was changed. Click Reconnect and choose the folder “' + known + '”.'
        : 'The folder chosen now' + them + ' is not the one this device syncs through. Nothing was changed. Click Reconnect and choose the folder this device was set up with.';
    },
  };

  function failure(kind, code) {
    const e = new Error(SAYS[code] || SAYS.failed);
    e.kind = kind;
    e.code = code;
    return e;
  }

  /* ================================================================================================
   * Pure helpers (each exported to the tests under the hooks)
   * ============================================================================================== */

  // Whether a name is one of the engine's own (a copy of the database, a key file, an attached file). Asked of the engine's own
  // name rules (Sync.names), so the two can never disagree. Everything else in the folder is somebody else's and is left alone:
  // the person's own files, the marker, a temporary file, a ".crswap" file, a sync program's "(1)" conflict copy.
  function isSyncName(name) {
    const N = global.Sync && global.Sync.names;
    if (!N || typeof name !== 'string') return false;
    return !!(N.parseSnap(name) || N.parseKey(name) || N.parseFile(name));
  }

  // A file's reference, as the engine keeps it: the name, and the size and time the file had when it was listed. The engine uses
  // the reference to fetch and remove the file (only the name counts for that), and also to tell a file that changed from one
  // that did not: a copy still arriving gets a new reference each time it grows, so one that would not open before is read again.
  const refOf = (name, size, modified) => JSON.stringify([name, Number.isFinite(size) ? size : null, Number.isFinite(modified) ? modified : null]);
  function nameOfRef(ref) {
    try {
      const v = JSON.parse(String(ref));
      return Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null;
    } catch (_) { return null; }
  }

  /* classify: what a failure of the browser's folder access means, as one of the three kinds the engine acts on.
     WHAT GOES IN: the exception the browser threw (its `name` is what is read; its text never is), and where it happened:
       'folder' (the folder itself: listing it, opening a file in it) or 'file' (a file in it).
     WHAT COMES OUT: an error with kind and code, never the browser's own words.
     THE RULES
       NotAllowedError, SecurityError         auth: the browser no longer lets the app use the folder; the person reconnects
       NotFoundError on the folder             offline: the folder cannot be reached (a removed drive, a moved folder)
       NotFoundError on a file                 other: the file is gone
       NoModificationAllowedError              other: another program holds the file
       QuotaExceededError                      other: the disk is full
       NotReadableError, InvalidStateError     other: the file changed or is being written while it was read
       AbortError                              the transfer was stopped (code 'cancelled')
       anything else                           other */
  function classify(e, where) {
    const name = e && typeof e.name === 'string' ? e.name : '';
    if (name === 'NotAllowedError' || name === 'SecurityError') return failure('auth', 'permission');
    if (name === 'NotFoundError') return where === 'folder' ? failure('offline', 'gone') : failure('other', 'not-found');
    if (name === 'NoModificationAllowedError') return failure('other', 'busy');
    if (name === 'QuotaExceededError') return failure('other', 'full');
    if (name === 'NotReadableError' || name === 'InvalidStateError') return failure('other', 'not-readable');
    if (name === 'AbortError') return failure('other', 'cancelled');
    return failure('other', 'failed');
  }

  // A random id: 32 lowercase hex characters from the browser's own random numbers.
  function randomHex(bytes) {
    const b = new Uint8Array(bytes);
    global.crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  }

  // Bytes from a Uint8Array, an ArrayBuffer or another view of one; null for anything else.
  function toBytes(v) {
    if (v instanceof Uint8Array) return v;
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    return null;
  }

  // The marker's content: the id that names this folder, or null when the text is not a marker this app wrote.
  function readMarkerText(text) {
    try {
      const v = JSON.parse(text);
      return v && v.kind === MARKER_KIND && typeof v.id === 'string' && /^[0-9a-f]{32}$/.test(v.id) ? v.id : null;
    } catch (_) { return null; }
  }

  /* ================================================================================================
   * The adapter, over a folder store and a folder window handed to it (the app's own: below)
   * ============================================================================================== */

  /* createAdapter({ store, pick, available })
       store       { get(key), set(key, value), del(key) }: where the chosen folder is remembered on this device (the app's own
                   is DB.syncStore, under "sync:folder"; a folder handle is something the browser can keep there)
       pick        (options) → a folder handle: the browser's folder window (window.showDirectoryPicker)
       available   () → true when this browser has folder access at all */
  function createAdapter(opts) {
    const store = opts.store;
    const pick = opts.pick;
    const available = typeof opts.available === 'function' ? opts.available : () => true;
    const revive = typeof opts.revive === 'function' ? opts.revive : (v) => v;
    const settleMs = Number.isFinite(opts.settleMs) && opts.settleMs > 0 ? opts.settleMs : SETTLE_MS;
    let current = null;       // the folder in use, once signIn has made sure the browser allows it
    let pickedNow = false;    // `current` was picked in the folder window by the last sign-in (not the folder remembered here)
    // Whether the browser can give a written file its real name in one step (FileSystemFileHandle.move). Unknown until tried.
    let moveWorks = null;

    async function remembered() {
      let rec = null;
      try { rec = revive(await store.get(STORE_KEY)); } catch (_) { rec = null; }
      return rec && rec.handle && typeof rec.handle.getFileHandle === 'function' ? rec : null;
    }

    // What the browser allows for a folder now; 'gone' when the folder itself cannot be found (the listing then says "offline").
    async function permissionOf(handle) {
      try { return await handle.queryPermission({ mode: 'readwrite' }); }
      catch (e) { return e && e.name === 'NotFoundError' ? 'gone' : 'unknown'; }
    }

    // Whether a folder can be reached: one step into its listing. NotFoundError means it is gone.
    async function reachable(dir) {
      try {
        const it = typeof dir.entries === 'function' ? dir.entries() : dir.values();
        await it.next();
        if (typeof it.return === 'function') { try { await it.return(); } catch (_) { /* nothing to close */ } }
        return true;
      } catch (e) {
        if (e && e.name === 'NotFoundError') return false;
        throw classify(e, 'folder');
      }
    }

    function need() {
      if (!current) throw failure('auth', 'no-folder');
      return current;
    }

    // Stops a transfer when the engine's signal fires (sync turned off on this device).
    function guardFor(o) {
      const signal = o && o.signal;
      return { check() { if (signal && signal.aborted) throw failure('other', 'cancelled'); } };
    }

    /* signIn({ interactive, choose })
         not interactive  never opens a window or a prompt: succeeds only when a folder is remembered on this device AND the
                          browser still allows the app to change it. Otherwise it fails with kind 'auth', and the screen shows
                          "Reconnect to Sync" (after the browser was closed, most browsers ask again: one click).
         interactive      (a person's click) with a folder remembered and `choose` not set: the browser is asked again for
                          permission on that folder (no folder window). With no folder remembered, a remembered folder that is
                          gone, or `choose` set (setting up a device that does not sync yet): the folder window opens. A folder
                          the browser will not let the app change is refused. */
    async function signIn(o) {
      const interactive = !!(o && o.interactive);
      const choose = !!(o && o.choose);
      if (!available()) throw failure('other', 'unsupported');
      const rec = await remembered();
      if (!interactive) {
        if (!rec) throw failure('auth', 'no-folder');
        const p = await permissionOf(rec.handle);
        if (p !== 'granted' && p !== 'gone') throw failure('auth', 'permission');
        current = rec.handle; pickedNow = false;
        return;
      }
      if (rec && !choose) {
        let p = null;
        try { p = await rec.handle.requestPermission({ mode: 'readwrite' }); }
        catch (e) { if (!e || e.name !== 'NotFoundError') throw activationOr(e); }
        if (p !== null && p !== 'granted') throw failure('auth', 'denied');
        if (p === 'granted' && (await reachable(rec.handle))) { current = rec.handle; pickedNow = false; return; }
        // The remembered folder is gone (moved or deleted): the person chooses it again.
      }
      let h;
      try { h = await pick({ mode: 'readwrite', id: PICKER_ID }); }
      catch (e) {
        if (e && e.name === 'AbortError') throw failure('auth', 'not-chosen');
        throw activationOr(e);
      }
      if (!h || typeof h.getFileHandle !== 'function') throw failure('auth', 'not-chosen');
      let p = await permissionOf(h);
      if (p !== 'granted') {
        try { p = await h.requestPermission({ mode: 'readwrite' }); } catch (e) { throw activationOr(e); }
      }
      if (p !== 'granted') throw failure('auth', 'denied');
      try { await store.set(STORE_KEY, { v: 1, handle: h }); } catch (_) { /* remembered only in this tab: a reload asks again */ }
      current = h; pickedNow = true;
    }
    // A browser that refuses because no click came first says SecurityError: the person clicks again.
    function activationOr(e) {
      if (e && e.name === 'SecurityError') return failure('auth', 'click-again');
      return classify(e, 'folder');
    }

    // Forgets the folder on this device (turning Device Sync off). Never deletes a file.
    async function signOut() {
      current = null; pickedNow = false;
      try { await store.del(STORE_KEY); } catch (_) { /* nothing remembered, or a tab that may not write: nothing to forget */ }
    }

    async function account() {
      return current && typeof current.name === 'string' && current.name ? current.name : null;
    }

    /* accountKey: which folder this is, so that the engine notices when a device is pointed at a DIFFERENT folder later (the folder
       window at Reconnect lets a person pick any folder). "folder:" and the id in the folder's marker file, cft-folder.json.
       THE MARKER IS WRITTEN ONCE, WITH THE FIRST KEY FILE (set-up), and only into a folder that holds none of the sync files (see
       writeMarkerFirst). Never when a folder is merely chosen: a device whose folder has not yet received the other device's files
       looks at an empty folder, and a marker of its own would travel to the shared folder and clash with the one on its way.
       THE ANSWERS
         • The marker is there and is one this app wrote: its id.
         • No marker in a folder that holds sync files (or a marker this app cannot read): unknown (null). That is a device
           joining before the marker arrived, a marker that was deleted, a marker damaged by hand. A new id written there could put
           two different markers into one shared folder, and the device whose id lost would be refused as "a different folder"
           for good. Unknown is safe: the engine then compares nothing, and still checks that the folder holds this device's key
           file (another synced copy's folder is "reset from another device", an empty one "holds no synced copy"). A device that
           did not learn the id at set-up learns it once the marker is there.
         • An empty folder (no marker, no sync files) that the person has just picked in the folder window: "folder:unmarked",
           which no device ever stores, so a device that syncs refuses it as a different folder before anything is written
           (the person picked the wrong folder at Reconnect). The same empty folder reached without the window (the folder this
           device remembers, emptied) is unknown, as above: the device is told the folder holds no synced copy, and is never
           made to forget its own folder.
       Never fails: anything unexpected is null. */
    async function accountKey() {
      const dir = current;
      if (!dir) return null;
      try {
        const id = await readMarker(dir);
        if (id) return 'folder:' + id;
        if (id === null && pickedNow && !(await holdsSyncFiles(dir))) return 'folder:unmarked';
        return null;
      } catch (_) { return null; }
    }

    // The id in the folder's marker: the id, null when there is no marker, '' when there is one this app cannot read.
    async function readMarker(dir) {
      let text;
      try { text = await (await (await dir.getFileHandle(MARKER)).getFile()).text(); }
      catch (e) { if (e && e.name === 'NotFoundError') return null; throw e; }
      return readMarkerText(text) || '';
    }

    // Before the first key file goes into a folder that holds nothing of the app's (set-up): the marker, with a new random id.
    // A folder that already holds a marker, or any sync file, is left as it is (see accountKey).
    async function writeMarkerFirst(dir, guard) {
      if ((await readMarker(dir)) !== null) return;
      if (await holdsSyncFiles(dir)) return;
      const id = randomHex(16);
      await writeFile(dir, MARKER, new TextEncoder().encode(JSON.stringify({ kind: MARKER_KIND, id }) + '\n'), null, guard);
    }

    async function holdsSyncFiles(dir) {
      for await (const h of (typeof dir.values === 'function' ? dir.values() : entriesAsValues(dir))) {
        if (h && h.kind === 'file' && isSyncName(h.name)) return true;
      }
      return false;
    }
    async function* entriesAsValues(dir) { for await (const [, h] of dir.entries()) yield h; }

    /* list: every sync file in the folder (sub-folders and every other file left out), with its size and a reference that also
       holds its time. A file that vanished between the listing and the look at its size is left out (it is no longer there); a
       file whose size cannot be read right now (being written) is listed with no size. A folder that cannot be read at all is a
       failure, never a shorter list. */
    async function list(prefix, o) {
      const dir = need();
      const guard = guardFor(o);
      const out = [];
      try {
        for await (const h of (typeof dir.values === 'function' ? dir.values() : entriesAsValues(dir))) {
          guard.check();
          if (!h || h.kind !== 'file' || !isSyncName(h.name)) continue;
          let f;
          try { f = await h.getFile(); }
          catch (e) {
            if (e && e.name === 'NotFoundError') continue;
            if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) throw e;
            out.push({ name: h.name, ref: refOf(h.name, null, null), size: null });
            continue;
          }
          out.push({ name: h.name, ref: refOf(h.name, f.size, f.lastModified), size: f.size, modified: f.lastModified });
        }
      } catch (e) {
        if (e && e.kind) throw e;
        throw classify(e, 'folder');
      }
      return out;
    }

    // Opens a file of the folder by name. A file that is not there: the folder itself gone is "offline", the file alone "not-found".
    async function fileHandle(dir, name) {
      try { return await dir.getFileHandle(name); }
      catch (e) {
        if (e && e.name === 'NotFoundError') throw (await reachable(dir)) ? failure('other', 'not-found') : failure('offline', 'gone');
        throw classify(e, 'folder');
      }
    }

    /* get: the bytes of one file, read in pieces (progress after each). What is read is the file as it is NOW: the size the listing
       gave (expectedSize) is not insisted on, because in this folder a file that was still arriving at the listing may be whole a
       moment later, and the engine checks every file it reads anyway (a copy cut short does not open). A file that changes while
       it is read is "not-readable" and is read again at the next check. */
    async function get(ref, o) {
      const name = nameOfRef(ref);
      if (!name || !isSyncName(name)) throw failure('other', 'internal');
      const dir = need();
      const guard = guardFor(o);
      const onProgress = o && typeof o.onProgress === 'function' ? o.onProgress : null;
      guard.check();
      const fh = await fileHandle(dir, name);
      try {
        const file = await fh.getFile();
        const out = new Uint8Array(file.size);
        let at = 0;
        if (typeof file.stream === 'function') {
          const reader = file.stream().getReader();
          for (;;) {
            guard.check();
            const { done, value } = await reader.read();
            if (done) break;
            if (at + value.length > out.length) throw failure('other', 'not-readable');
            out.set(value, at);
            at += value.length;
            if (onProgress) { try { onProgress(at); } catch (_) { /* only shown */ } }
          }
        } else {
          const all = new Uint8Array(await file.arrayBuffer());
          if (all.length !== out.length) throw failure('other', 'not-readable');
          out.set(all, 0);
          at = all.length;
          if (onProgress) { try { onProgress(at); } catch (_) { /* only shown */ } }
        }
        if (at !== out.length) throw failure('other', 'not-readable');
        return out.buffer;
      } catch (e) {
        if (e && e.kind) throw e;
        throw classify(e, 'file');
      }
    }

    // Writes all the bytes into a file handle, in pieces, and closes it; on any failure the writing is abandoned (the browser then
    // drops what it was writing).
    async function writeAll(fh, bytes, onProgress, guard) {
      const w = await fh.createWritable();
      try {
        for (let at = 0; at < bytes.length; at += CHUNK) {
          guard.check();
          const end = Math.min(bytes.length, at + CHUNK);
          await w.write(bytes.subarray(at, end));
          if (onProgress) { try { onProgress(end); } catch (_) { /* only shown */ } }
        }
        guard.check();
        await w.close();
      } catch (e) {
        try { await w.abort(); } catch (_) { /* already closed or abandoned */ }
        throw e;
      }
    }

    async function exists(dir, name) {
      try { await dir.getFileHandle(name); return true; }
      catch (e) { if (e && e.name === 'NotFoundError') return false; throw e; }
    }

    async function removeQuietly(dir, name) {
      try { await dir.removeEntry(name); } catch (_) { /* already gone, or will be found later */ }
    }

    /* writeFile: puts a whole file into the folder under `name`, so that the name never holds part of it.
       HOW
         1. The bytes are written to a temporary file ("cft-part-<random>.tmp"), a name the engine and every other device ignore.
         2. The temporary file is given its real name in one step (the browser's "move"). Until then the real name does not exist.
       WHERE THE BROWSER CANNOT DO STEP 2 (no "move", or it refuses it), the file is written straight under its real name. While a
       browser writes a file it keeps the new bytes in a file of its own (Chrome: "<name>.crswap") and the real name holds an EMPTY
       file until the last byte is written; a file the app writes is never empty, so its listed size during the write can never be
       the full size, which is what the engine relies on (an unfinished copy is never taken for a whole one). If such a write fails,
       the half-made file is removed again.
       A name that is already in the folder is never written over ("exists"): the engine then looks again and finds the file there.
       Answers the file's reference. */
    async function writeFile(dir, name, bytes, onProgress, guard) {
      if (await exists(dir, name)) throw failure('other', 'exists');
      if (moveWorks !== false) {
        const temp = TEMP_PREFIX + randomHex(8) + TEMP_SUFFIX;
        const th = await dir.getFileHandle(temp, { create: true });
        if (typeof th.move !== 'function') {
          moveWorks = false;
          await removeQuietly(dir, temp);
        } else {
          try { await writeAll(th, bytes, onProgress, guard); }
          catch (e) { await removeQuietly(dir, temp); throw e; }
          try {
            await th.move(name);
            moveWorks = true;
          } catch (e) {
            await removeQuietly(dir, temp);
            if (e && (e.name === 'NotSupportedError' || e.name === 'TypeError' || e instanceof TypeError)) moveWorks = false;
            else throw e;
          }
          if (moveWorks) return checkWritten(dir, name, bytes.length);
        }
      }
      if (await exists(dir, name)) throw failure('other', 'exists');
      const fh = await dir.getFileHandle(name, { create: true });
      try { await writeAll(fh, bytes, onProgress, guard); }
      catch (e) { await removeQuietly(dir, name); throw e; }
      return checkWritten(dir, name, bytes.length);
    }

    // The file just written must be there at its full size; otherwise it is removed and the write counts as failed.
    async function checkWritten(dir, name, size) {
      const f = await (await dir.getFileHandle(name)).getFile();
      if (f.size !== size) { await removeQuietly(dir, name); throw failure('other', 'write-failed'); }
      return refOf(name, f.size, f.lastModified);
    }

    async function put(name, raw, o) {
      if (!isSyncName(name)) throw failure('other', 'internal');
      const bytes = toBytes(raw);
      if (!bytes) throw failure('other', 'internal');
      const dir = need();
      const guard = guardFor(o);
      guard.check();
      const onProgress = o && typeof o.onProgress === 'function' ? o.onProgress : null;
      try {
        const N = global.Sync.names;
        if (N.parseKey(name)) await writeMarkerFirst(dir, guard);
        return await writeFile(dir, name, bytes, onProgress, guard);
      }
      catch (e) {
        if (e && e.kind) throw e;
        if (e && e.name === 'NotFoundError' && !(await reachable(dir).catch(() => true))) throw failure('offline', 'gone');
        throw classify(e, e && e.name === 'NotFoundError' ? 'folder' : 'file');
      }
    }

    // Removes one sync file. One that is already gone counts as removed; the folder itself gone is "offline".
    async function remove(ref) {
      const name = nameOfRef(ref);
      if (!name || !isSyncName(name)) throw failure('other', 'internal');
      const dir = need();
      try { await dir.removeEntry(name); }
      catch (e) {
        if (e && e.name === 'NotFoundError') {
          if (await reachable(dir)) return;
          throw failure('offline', 'gone');
        }
        throw classify(e, 'file');
      }
    }

    return {
      id: ID, label: LABEL, noun: NOUN, settleMs, words: WORDS,
      unavailable: () => (available() ? '' : SAYS.unsupported),
      signIn, signOut, account, accountKey, list, get, put, remove,
    };
  }

  /* ================================================================================================
   * The app's own adapter
   * ============================================================================================== */

  // Folder access is there when the browser offers its folder window (Chrome and Edge on a computer, Chrome on Android from
  // version 132). Firefox, Safari, Samsung Internet and older Chrome on Android do not.
  const hasFolderAccess = () => typeof global.showDirectoryPicker === 'function';

  // Under the test hooks only: a test page may hand over a way to turn what was stored back into its pretend folder (a real folder
  // handle needs none), and a shorter wait for a folder to settle (so a browser test need not wait 10 minutes). The app never sets
  // either; without the hooks both are ignored.
  const revive = HOOKS && typeof global.__CFT_SYNC_FOLDER_REVIVE__ === 'function' ? global.__CFT_SYNC_FOLDER_REVIVE__ : null;
  const testSettleMs = HOOKS && Number(global.__CFT_SYNC_FOLDER_SETTLE_MS__) > 0 ? Number(global.__CFT_SYNC_FOLDER_SETTLE_MS__) : undefined;

  const adapter = createAdapter({
    store: {
      get: (k) => global.DB.syncStore.get(k),
      set: (k, v) => global.DB.syncStore.set(k, v),
      del: (k) => global.DB.syncStore.del(k),
    },
    pick: (o) => global.showDirectoryPicker(o),
    available: hasFolderAccess,
    revive: revive || undefined,
    settleMs: testSettleMs,
  });

  if (HOOKS) {
    global.__CFT_SYNC_FOLDER__ = Object.freeze({
      createAdapter, classify, isSyncName, refOf, nameOfRef, readMarkerText,
      SAYS, WORDS, STORE_KEY, MARKER, MARKER_KIND, TEMP_PREFIX, TEMP_SUFFIX, SETTLE_MS, CHUNK, LABEL, NOUN,
      adapter,
    });
  }

  // Nothing is registered in the demo sandbox, and nothing when a test harness hands over a stand-in cloud of its own
  // (test/browser/sync.spec.js): the engine takes the first cloud registered, and the stand-in must be that one.
  if (global.IS_DEMO) return;
  if (HOOKS && global.__CFT_SYNC_TEST_ADAPTER__) return;
  if (!global.Sync || typeof global.Sync.registerAdapter !== 'function') return;
  global.Sync.registerAdapter(adapter);
})(window);
