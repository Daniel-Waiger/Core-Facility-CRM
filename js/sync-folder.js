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
 *   keepPlace() / dropPlace()        a folder chosen again in the folder window by a device that already syncs is held until
 *                                    the engine has checked that it holds this device's synced copy (see signIn).
 *   account()                        the folder's name, for the card.
 *   settleMs                         10 minutes: the files of the other devices arrive through another program, which may bring
 *                                    a file late or in pieces; the engine asks nothing until the folder has stayed the same that
 *                                    long (js/sync.js, "A FOLDER THAT ANOTHER PROGRAM FILLS").
 *
 * WHAT IT NEVER DOES
 *   • Open the folder window or a permission prompt without a person's click (a check that runs by itself only reads what the
 *     browser already allows, and otherwise says "Reconnect").
 *   • Touch a file whose name is not one the engine uses (its listing leaves every other file out, and remove refuses one).
 *     Its own temporary files ("cft-part-<random>.tmp") are the only other files it writes.
 *   • Delete a file it did not write: a temporary file of the folder's sync program, a conflict copy such as
 *     "snap-…(1).cft": none of them is listed, so none is ever removed. The one exception is a leftover of this app's own
 *     writing: a "cft-part-<random>.tmp" file, or the browser's ".crswap" file of one of the app's own names, that a tab
 *     which closed mid-write left behind; it is removed once it is a day old (see list).
 *   • Write a file that says which folder this is. Which folder a device syncs through is the folder the browser remembers
 *     for it; a folder chosen again is checked by what it holds (this device's synced copy), never by a name or id of its own
 *     (see signIn). An earlier build wrote "cft-folder.json"; it is now ignored, never read and never removed.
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
  const TEMP_PREFIX = 'cft-part-';            // a file being written, before it gets its real name (see put)
  const TEMP_SUFFIX = '.tmp';
  const SWAP_SUFFIX = '.crswap';              // the file Chrome writes the new bytes into while a file is being written
  // A leftover of the app's own writing (a tab closed mid-write) is removed once it is this old: no write lasts a day.
  const LEFTOVER_AGE_MS = 24 * 3600 * 1000;
  const LEFTOVERS_PER_LOOK = 20;              // at most this many removed at one look (the rest at the next)
  // A folder that cannot be found for this long (several checks in a row) is gone for good, not a hiccup: see goneError.
  const GONE_FOR_GOOD_MS = 5 * 60 * 1000;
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
    moved: 'The sync folder cannot be found: it was moved, renamed or deleted, or the drive that holds it was removed. If it comes back, sync carries on by itself. If it moved for good, click Reconnect and choose it in its new place. Changes stay on this device meanwhile.',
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
    'vault-reset': 'The sync folder now holds a synced copy that was started on another device (with Reset Cloud Copy there, or by setting up Device Sync there at about the same time as here). Join it again on this device with its passphrase.',
    'bad-key-file': 'The key file in the sync folder is damaged, so this device cannot tell which synced copy is in force. Nothing was changed. If your file-sync program does not put it right, start the synced copy again from the device whose data is right with Reset Cloud Copy.',
    'bad-key-join': 'The key file in the sync folder is damaged, so this device cannot join. On a device where Device Sync is set up, use Reset Cloud Copy. If no device is set up any more, empty the sync folder, then set up Device Sync again.',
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
  // the person's own files, an old "cft-folder.json", a temporary file, a ".crswap" file, a sync program's "(1)" conflict copy.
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

  // Whether a name is a leftover of the app's own writing: one of its temporary files ("cft-part-<random>.tmp"), or the file
  // the browser writes the new bytes into while one of the app's own files is written ("<name>.crswap"). Only these are ever
  // removed besides the sync files themselves, and only once they are old (see list).
  const LEFTOVER_TEMP_RE = /^cft-part-[0-9a-f]{16}\.tmp(?:\.crswap)?$/;
  function isLeftoverName(name) {
    if (typeof name !== 'string') return false;
    if (LEFTOVER_TEMP_RE.test(name)) return true;
    return name.endsWith(SWAP_SUFFIX) && isSyncName(name.slice(0, -SWAP_SUFFIX.length));
  }

  /* ================================================================================================
   * The adapter, over a folder store and a folder window handed to it (the app's own: below)
   * ============================================================================================== */

  /* createAdapter({ store, pick, available, now })
       store       { get(key), set(key, value), del(key) }: where the chosen folder is remembered on this device (the app's own
                   is DB.syncStore, under "sync:folder"; a folder handle is something the browser can keep there)
       pick        (options) → a folder handle: the browser's folder window (window.showDirectoryPicker)
       available   () → true when this browser has folder access at all
       now         () → the time in milliseconds (a test passes its own clock); used only to tell a folder that is gone for
                   good from one gone for a moment, and to tell an old leftover file from one being written */
  function createAdapter(opts) {
    const store = opts.store;
    const pick = opts.pick;
    const available = typeof opts.available === 'function' ? opts.available : () => true;
    const revive = typeof opts.revive === 'function' ? opts.revive : (v) => v;
    const clock = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const settleMs = Number.isFinite(opts.settleMs) && opts.settleMs > 0 ? opts.settleMs : SETTLE_MS;
    const goneForGoodMs = Number.isFinite(opts.goneForGoodMs) && opts.goneForGoodMs >= 0 ? opts.goneForGoodMs : GONE_FOR_GOOD_MS;
    let current = null;       // the folder in use, once signIn has made sure the browser allows it
    // A folder a device that already syncs chose again in the folder window: in use for this sign-in, but not remembered until
    // the engine has checked it (keepPlace), and forgotten again if the engine refuses it (dropPlace). See signIn.
    let held = null;
    let goneSince = null;     // when the folder in use was first found missing (null: it was found at the last look)
    // Whether the browser can give a written file its real name in one step (FileSystemFileHandle.move). Unknown until tried.
    let moveWorks = null;

    async function remembered() {
      let rec = null;
      try { rec = revive(await store.get(STORE_KEY)); } catch (_) { rec = null; }
      return rec && rec.handle && typeof rec.handle.getFileHandle === 'function' ? rec : null;
    }
    async function rememberFolder(h) {
      try { await store.set(STORE_KEY, { v: 1, handle: h }); } catch (_) { /* remembered only in this tab: a reload asks again */ }
    }

    // What the browser allows for a folder now; 'gone' when the folder itself cannot be found (the listing then says so).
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

    // Whether the browser says two folder handles are the same folder on the disk (FileSystemHandle.isSameEntry). False when
    // it cannot say (an older browser, a folder that is gone).
    async function sameEntry(a, b) {
      try { return !!a && !!b && typeof a.isSameEntry === 'function' && (await a.isSameEntry(b)) === true; } catch (_) { return false; }
    }

    /* goneError: the folder in use cannot be found. For a moment (a drive being plugged back in, a sync program replacing the
       folder) that is "offline": changes wait and the next check looks again. Once it has been missing at every look for
       GONE_FOR_GOOD_MS, it is gone for good (moved, renamed, deleted): kind 'auth' with placeGone, so the screen offers
       Reconnect, which lets the person choose the folder in its new place. A folder that comes back clears this at once. */
    function goneError() {
      const t = clock();
      if (goneSince === null || t < goneSince) goneSince = t;
      if (t - goneSince >= goneForGoodMs) {
        const e = failure('auth', 'moved');
        e.placeGone = true;
        return e;
      }
      return failure('offline', 'gone');
    }
    // classify, with "the folder itself is gone" counted by goneError.
    function folderFailure(e, where) {
      const f = classify(e, where);
      return f.code === 'gone' ? goneError() : f;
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

    /* signIn({ interactive, choose }) → { picked }
         not interactive  never opens a window or a prompt: succeeds only when a folder is remembered on this device AND the
                          browser still allows the app to change it. Otherwise it fails with kind 'auth', and the screen shows
                          "Reconnect to Sync" (after the browser was closed, most browsers ask again: one click).
         interactive      (a person's click) with a folder remembered and `choose` not set: the browser is asked again for
                          permission on that folder (no folder window). With no folder remembered, a remembered folder that is
                          gone, or `choose` set (setting up a device that does not sync yet): the folder window opens. A folder
                          the browser will not let the app change is refused.
       WHICH FOLDER IS REMEMBERED
         • A folder chosen while choosing anew (`choose`: a device that does not sync yet, setting up or joining) is remembered at
           once: nothing that syncs could be replaced by it.
         • A folder chosen in the window without `choose` is a device that syncs choosing its folder again (the remembered one
           could not be found, or none is remembered any more). If the browser says it is the very folder remembered (the same
           entry on the disk), it is that folder. Otherwise it is HELD: used for this sign-in only, and answered { picked: true },
           so that the engine checks it holds this device's synced copy before anything is written to it. keepPlace() then
           remembers it; dropPlace() forgets it and goes back to the folder remembered, which is never forgotten because a wrong
           folder was chosen. A reload before either also goes back to the remembered folder. */
    async function signIn(o) {
      const interactive = !!(o && o.interactive);
      const choose = !!(o && o.choose);
      if (!available()) throw failure('other', 'unsupported');
      held = null;
      const rec = await remembered();
      if (!interactive) {
        if (!rec) throw failure('auth', 'no-folder');
        const p = await permissionOf(rec.handle);
        if (p !== 'granted' && p !== 'gone') throw failure('auth', 'permission');
        current = rec.handle;
        return { picked: false };
      }
      if (rec && !choose) {
        let p = null;
        try { p = await rec.handle.requestPermission({ mode: 'readwrite' }); }
        catch (e) { if (!e || e.name !== 'NotFoundError') throw activationOr(e); }
        if (p !== null && p !== 'granted') throw failure('auth', 'denied');
        if (p === 'granted' && (await reachable(rec.handle))) { current = rec.handle; goneSince = null; return { picked: false }; }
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
      goneSince = null;
      const same = !!rec && (await sameEntry(h, rec.handle));
      if (!choose && !same) {
        current = h; held = h;
        return { picked: true };
      }
      await rememberFolder(h);
      current = h;
      return { picked: !same };
    }
    // A browser that refuses because no click came first says SecurityError: the person clicks again.
    function activationOr(e) {
      if (e && e.name === 'SecurityError') return failure('auth', 'click-again');
      return classify(e, 'folder');
    }

    // The engine checked a folder held by signIn and found this device's synced copy in it: from now on it is the folder.
    async function keepPlace() {
      if (!held) return;
      const h = held;
      held = null;
      if (current === h) await rememberFolder(h);
    }
    // The engine refused a folder held by signIn: forget it, and use the folder remembered again (nothing stored is touched).
    async function dropPlace() {
      if (!held) return;
      held = null;
      const rec = await remembered();
      current = rec ? rec.handle : null;
    }

    // Forgets the folder on this device (turning Device Sync off). Never deletes a file.
    async function signOut() {
      current = null; held = null; goneSince = null;
      try { await store.del(STORE_KEY); } catch (_) { /* nothing remembered, or a tab that may not write: nothing to forget */ }
    }

    async function account() {
      return current && typeof current.name === 'string' && current.name ? current.name : null;
    }

    async function* entriesAsValues(dir) { for await (const [, h] of dir.entries()) yield h; }

    /* list: every sync file in the folder (sub-folders and every other file left out), with its size and a reference that also
       holds its time. A file that vanished between the listing and the look at its size is left out (it is no longer there); a
       file whose size cannot be read right now (another program holds it, or it is still being written) is listed with no size,
       which the engine treats as unknown, never as "another size". A folder that cannot be read at all is a failure, never a
       shorter list.
       LEFTOVERS: a leftover of the app's own writing (see isLeftoverName) whose time is more than LEFTOVER_AGE_MS ago is removed
       after the listing (at most LEFTOVERS_PER_LOOK at one look). A tab that closed in the middle of a write leaves one behind,
       and the sync program would otherwise carry it to every device for ever. A younger one may be a write in progress (here or
       on another device) and is left alone; a file whose time cannot be read is left alone. */
    async function list(prefix, o) {
      const dir = need();
      const guard = guardFor(o);
      const out = [];
      const old = [];
      try {
        for await (const h of (typeof dir.values === 'function' ? dir.values() : entriesAsValues(dir))) {
          guard.check();
          if (!h || h.kind !== 'file') continue;
          if (old.length < LEFTOVERS_PER_LOOK && isLeftoverName(h.name)) {
            try {
              const f = await h.getFile();
              if (Number.isFinite(f.lastModified) && clock() - f.lastModified >= LEFTOVER_AGE_MS) old.push(h.name);
            } catch (_) { /* cannot be looked at now: left for a later look */ }
            continue;
          }
          if (!isSyncName(h.name)) continue;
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
        throw folderFailure(e, 'folder');
      }
      goneSince = null;
      for (const name of old) { guard.check(); await removeQuietly(dir, name); }
      return out;
    }

    // Opens a file of the folder by name. A file that is not there: the folder itself gone is "offline", the file alone "not-found".
    async function fileHandle(dir, name) {
      try { return await dir.getFileHandle(name); }
      catch (e) {
        if (e && e.name === 'NotFoundError') throw (await reachable(dir)) ? failure('other', 'not-found') : goneError();
        throw classify(e, 'folder');
      }
    }

    /* get: the bytes of one file, read in pieces (progress after each). What is read is the file as it is NOW: the size the listing
       gave (expectedSize) is not insisted on, because in this folder a file that was still arriving at the listing may be whole a
       moment later, and the engine checks every file it reads anyway (a copy cut short does not open). But the file must be read
       WHOLE: fewer or more bytes than the file says it holds (another program writing it while it is read, an online-only file
       whose download stopped) is "not-readable", and it is read again at the next check. */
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

    // The file just written must be there at its full size; otherwise it is removed and the write counts as failed. (A file that
    // cannot be looked at right now, held by another program, is left where it is: "not-readable", and the engine finds it at
    // its next look, where an unknown size is waited for and never taken for another size.)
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
      try { return await writeFile(dir, name, bytes, onProgress, guard); }
      catch (e) {
        if (e && e.kind) throw e;
        // What failed decides what it means: a NotFoundError while the folder can still be reached is about a file (a temporary
        // file another program removed, say), not the folder; only a folder that cannot be reached is the folder gone.
        if (e && e.name === 'NotFoundError') {
          let there = true;
          try { there = await reachable(dir); } catch (_) { there = true; }
          throw there ? classify(e, 'file') : goneError();
        }
        throw classify(e, 'file');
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
          throw goneError();
        }
        throw classify(e, 'file');
      }
    }

    return {
      id: ID, label: LABEL, noun: NOUN, settleMs, words: WORDS,
      unavailable: () => (available() ? '' : SAYS.unsupported),
      signIn, signOut, keepPlace, dropPlace, account, list, get, put, remove,
    };
  }

  /* ================================================================================================
   * The app's own adapter
   * ============================================================================================== */

  // Folder access is there when the browser offers its folder window (Chrome and Edge on a computer, Chrome on Android from
  // version 132). Firefox, Safari, Samsung Internet and older Chrome on Android do not.
  const hasFolderAccess = () => typeof global.showDirectoryPicker === 'function';

  // Under the test hooks only: a test page may hand over a way to turn what was stored back into its pretend folder (a real folder
  // handle needs none), a shorter wait for a folder to settle (so a browser test need not wait 10 minutes), and a shorter time
  // before a folder that cannot be found counts as gone for good. The app never sets any of them; without the hooks all are ignored.
  const revive = HOOKS && typeof global.__CFT_SYNC_FOLDER_REVIVE__ === 'function' ? global.__CFT_SYNC_FOLDER_REVIVE__ : null;
  const testSettleMs = HOOKS && Number(global.__CFT_SYNC_FOLDER_SETTLE_MS__) > 0 ? Number(global.__CFT_SYNC_FOLDER_SETTLE_MS__) : undefined;
  const testGoneMs = HOOKS && Number(global.__CFT_SYNC_FOLDER_GONE_MS__) >= 0 && global.__CFT_SYNC_FOLDER_GONE_MS__ !== undefined ? Number(global.__CFT_SYNC_FOLDER_GONE_MS__) : undefined;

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
    goneForGoodMs: testGoneMs,
  });

  if (HOOKS) {
    global.__CFT_SYNC_FOLDER__ = Object.freeze({
      createAdapter, classify, isSyncName, isLeftoverName, refOf, nameOfRef,
      SAYS, WORDS, STORE_KEY, TEMP_PREFIX, TEMP_SUFFIX, SETTLE_MS, CHUNK, LABEL, NOUN, GONE_FOR_GOOD_MS, LEFTOVER_AGE_MS,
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
