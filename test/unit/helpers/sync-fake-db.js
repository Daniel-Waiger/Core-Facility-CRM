/* sync-fake-db.js — an in-memory stand-in for the database port the device-sync engine talks to.
 *
 * docs/plans/device-sync-architecture.md, section 14.3, is the contract; js/db.js implements it for the real app (phase 2).
 * This file implements the SAME contract over plain objects, so the engine can be run under Node, twice or three times over one
 * pretend cloud, with no browser and no IndexedDB. It behaves as the real one was reported to behave, including the awkward
 * parts:
 *
 *   • The save counter moves by one on every save of a person's change and never otherwise. A save that holds only the app's
 *     own upgrade writes does not move it, although hasUnsavedChanges() is true while such a save is waiting.
 *   • snapshot() saves anything pending and returns { bytes, rev, uploads }, where `uploads` is the list of attachments THE
 *     DATABASE REFERS TO (its file records), whether or not each file is stored on this device. referencedUploadNames() gives
 *     the same list at any moment (synchronously); listUploadNames() lists the files STORED on this device.
 *   • replaceDatabase checks the bytes before touching anything (code 'bad-database'). With `expectRev` it first saves anything
 *     pending and then refuses (code 'local-changed') unless the counter is that number. `allow`, when given, is called once in
 *     the same synchronous step as that check and the swap: unless it returns exactly true, nothing is touched and the call
 *     rejects with code 'not-allowed'. `alsoSet` may be an object or a function of the counter the replace will store (the old
 *     counter plus one), called once, synchronously, before the swap; its keys must start with "sync:" (code 'bad-key').
 *     `onSwap` is called in that step right after the swap; `onRevert` if the replace is then put back.
 *     IT WORKS IN TWO STEPS: the bytes, the counter and the `alsoSet` keys are stored together; only AFTER that are attachments
 *     removed (those not on `uploadNames` or in `addUploads`; none when `uploadNames` is left out) and written (`addUploads`).
 *     A tab can die between the two: storage then holds the new data and state without the attachment changes.
 *     If the second step FAILS, everything is put back as it was (onRevert is called) and the error is thrown. Memory is put
 *     back at once; storage is put back by a save, which normally follows immediately but can itself be held up. Until that save
 *     lands, syncStore.get still returns the state of the replace that failed, while localRev() and the live data are the old
 *     ones and hasUnsavedChanges() is true.
 *   • A read-only tab refuses snapshot, replaceDatabase and every syncStore write with an error carrying dbReadOnly: true. The
 *     replace asks again in the synchronous step of the swap, as the real one does: a tab that lost its place while the replace
 *     was preparing does not swap.
 *   • snapshot and replaceDatabase take TURNS, as the real ones do (wholeDatabaseTurn in js/db.js): one waits until the other has
 *     completely finished, its attachments and any put-back included, and with nothing running it starts in the caller's own step.
 *     A waiter gives up after `turnWaitMs` (option; 6000 like the real one) with code 'busy' and wholeBusy: true, touching nothing.
 *     `fake.turnsOverlapped` counts any moment two of them ran at once (it must stay 0).
 *   • liveSummary() gives the five counts the restore preview shows (projects = records; the others 0), and row() answers the one
 *     question the engine asks of a real database, the number of grants (`grants`, option or addGrant(): a record the five counts
 *     do not see).
 *   • syncStore copies what it is given (as IndexedDB does), so an engine that changes an object after storing it is caught.
 *   • onPersisted listeners are told of every save that moved the counter, the engine's own replace included.
 *
 * What is stored outlives a tab: `fake.open()` gives one tab's view (the port itself, plus what only a test uses: edit, flush,
 * addUpload …). Opening again after killing the first is "the tab died and the app was opened again": unsaved changes are gone,
 * everything stored is as it was left.
 *
 * `fake.problems` collects things no engine may ever do (it must stay empty); `fake.replaces` records every replace.
 */
'use strict';

const KIND = 'fake-core-db';

function encode(content) {
  return new TextEncoder().encode(JSON.stringify(content));
}

function coded(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function readOnlyError() {
  const e = new Error('This tab is read-only: another tab is the one that saves.');
  e.dbReadOnly = true;
  return e;
}

// Reads database bytes; throws code 'bad-database' for anything that is not one.
function decode(bytes) {
  let content = null;
  try { content = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch (_) { content = null; }
  if (!content || content.kind !== KIND || !Array.isArray(content.records) || !Array.isArray(content.files)) {
    throw coded('bad-database', 'Not a valid backup file — its database could not be opened.');
  }
  return content;
}

const isCryptoKey = (v) => Object.prototype.toString.call(v) === '[object CryptoKey]';
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// What IndexedDB does to a value it stores: a deep copy. Key objects are kept (they can be stored, not read); a function cannot
// be stored at all.
function cloneStored(v) {
  if (typeof v === 'function') throw new Error('DataCloneError: a function cannot be stored.');
  if (v === null || typeof v !== 'object') return v;
  if (isCryptoKey(v)) return v;
  if (v instanceof Uint8Array) return v.slice();
  if (Array.isArray(v)) return v.map(cloneStored);
  const out = {};
  for (const k of Object.keys(v)) out[k] = cloneStored(v[k]);
  return out;
}

function summarize(content) {
  return {
    counts: { projects: content.records.length, people: 0, instruments: 0, meetings: 0, milestones: 0 },
    newestBooking: content.newest || '',
  };
}

function createFakeDb(options = {}) {
  const stored = {
    bytes: encode({ kind: KIND, schema: 1, records: (options.records || []).slice(), files: [], newest: options.newest || '', grants: options.grants || 0 }),
    rev: 0,
    uploads: new Map(),     // storage key → Blob
    sync: new Map(),        // 'sync:…' → value
  };
  const fake = {
    stored,
    problems: [],
    replaces: [],           // one entry per replace whose first step (the data) went through
    memoryOnly: !!options.memoryOnly,
    turnWaitMs: Number.isFinite(options.turnWaitMs) ? options.turnWaitMs : 6000,
    turnsOverlapped: 0,
    // Called synchronously at the instant of every replace, before anything is swapped:
    // { expectRev, rev, state, before, after } (the counter and the sync state as stored at that instant).
    onReplace: null,
    records: () => decode(stored.bytes).records.slice(),
    files: () => decode(stored.bytes).files.slice(),
    uploadNames: () => Array.from(stored.uploads.keys()),
    state: () => cloneStored(stored.sync.get('sync:state')),
    open,
  };

  function open({ tab = null, readOnly = false } = {}) {
    let mem = decode(stored.bytes);
    let dirty = false;          // a person's change is waiting to be saved
    let upgradeDirty = false;   // only the app's own upgrade writes are waiting
    let putBack = null;         // a failed replace was put back in memory; storage still has to follow: { rev, sync }
    let savesBlocked = false;   // storage refuses every save for now
    let ro = !!readOnly;
    const listeners = new Set();
    const faults = [];       // { op, error, left }
    const tick = (text) => { if (tab) tab.tick(text); };
    const dead = () => !!(tab && tab.dead);

    // The whole-database turn (see the top of this file). `held` is true while one runs.
    let turn = null; let held = false;
    async function withTurn(fn) {
      if (turn) {
        const giveUpAt = Date.now() + fake.turnWaitMs;
        while (turn) {
          const left = giveUpAt - Date.now();
          let timer;
          const ended = left > 0 && await Promise.race([turn.then(() => true), new Promise((r) => { timer = setTimeout(() => r(false), left); })]);
          clearTimeout(timer);
          if (!ended && turn) { const e = coded('busy', 'Another change to the whole database is still running.'); e.wholeBusy = true; throw e; }
        }
      }
      if (held) fake.turnsOverlapped += 1;
      let release;
      turn = new Promise((r) => { release = r; });
      held = true;
      try { return await fn(); } finally { held = false; turn = null; release(); }
    }

    function takeFault(op) {
      for (let i = 0; i < faults.length; i++) {
        const f = faults[i];
        if (f.op !== op) continue;
        f.left -= 1;
        if (f.left > 0) continue;
        faults.splice(i, 1);
        return f;
      }
      return null;
    }

    async function run(op, perform) {
      tick('db.' + op + ':before');
      const f = takeFault(op);
      if (f) throw f.error;
      await Promise.resolve();
      if (dead()) tick('db.' + op);
      const out = perform();
      tick('db.' + op + ':after');
      return out;
    }

    function notify(rev) {
      if (dead()) return;
      for (const fn of Array.from(listeners)) fn(rev);
    }

    // A save. A person's change: the bytes and the counter go to storage together, the counter moves by one, and the listeners
    // are told. Only upgrade writes: the bytes are stored, the counter stays, nobody is told.
    function flush() {
      if (!dirty && !upgradeDirty && !putBack) return false;
      if (ro) { fake.problems.push('a read-only tab tried to save'); return false; }
      if (savesBlocked) return false;
      stored.bytes = encode(mem);
      const moved = dirty; const restored = !!putBack;
      if (putBack) {
        // The save that puts a failed replace back: the old data under its old counter, and the old sync keys, together.
        stored.rev = putBack.rev;
        for (const [key, was] of putBack.sync) { if (was.has) stored.sync.set(key, was.value); else stored.sync.delete(key); }
        putBack = null;
      }
      dirty = false; upgradeDirty = false;
      if (moved) stored.rev += 1;
      if (moved || restored) notify(stored.rev);
      return true;
    }

    function needSyncKey(key) {
      if (typeof key !== 'string' || !key.startsWith('sync:')) throw coded('bad-key', 'syncStore keys start with "sync:".');
    }

    const session = {
      /* ------------------------------------------------ the port (plan section 14.3, plus what today's DB already has) */
      localRev: () => (putBack ? putBack.rev : stored.rev),
      hasUnsavedChanges: () => dirty || upgradeDirty || !!putBack,
      snapshot: () => withTurn(() => run('snapshot', () => {
        if (ro) throw readOnlyError();
        flush();
        if (dirty || upgradeDirty || putBack) throw coded('save-failed', 'Could not save to this browser.');
        return { bytes: stored.bytes.slice(), rev: stored.rev, uploads: decode(stored.bytes).files.slice() };
      })),

      replaceDatabase(bytes, opts = {}) { return withTurn(() => session._replaceNow(bytes, opts)); },
      // The replace itself; it takes its turn (replaceDatabase, above).
      async _replaceNow(bytes, opts = {}) {
        tick('db.replaceDatabase:before');
        const f = takeFault('replaceDatabase');
        if (f) throw f.error;
        if (ro) throw readOnlyError();
        // Everything is checked before anything is touched.
        const content = decode(bytes);
        const { uploadNames, addUploads, alsoSet, expectRev, allow, onSwap, onRevert } = opts;
        if (uploadNames !== undefined && (!Array.isArray(uploadNames) || !uploadNames.every((n) => typeof n === 'string' && n))) throw new Error('uploadNames must be a list of names.');
        const adds = addUploads === undefined ? new Map() : addUploads;
        if (!(adds instanceof Map)) throw new Error('addUploads must be a Map.');
        for (const [name, blob] of adds) if (typeof name !== 'string' || !(blob instanceof Blob)) throw new Error('addUploads maps a name to a Blob.');
        // With expectRev, anything pending is saved first; then the counter is compared.
        const conditional = expectRev !== undefined && expectRev !== null;
        if (conditional) flush();
        await Promise.resolve();
        if (dead()) tick('db.replaceDatabase');

        // ---- step one: the data, the counter and the sync keys, in one synchronous step ----
        // The tab may have lost its place to another tab while the replace prepared: asked again here, in the step that swaps.
        if (ro) throw readOnlyError();
        // "Only if the counter is this number and nothing is unsaved" (something can still be unsaved after the attempt
        // above when storage is refusing saves).
        if (conditional && (stored.rev !== expectRev || dirty || upgradeDirty || putBack)) throw coded('local-changed', 'The database changed since the copy was fetched.');
        // "Only if the app says so at this instant": asked once, here, in the step that swaps.
        if (typeof allow === 'function' && allow() !== true) throw coded('not-allowed', 'The app said "not now".');
        const rev = stored.rev + 1;
        let extra = {};
        if (typeof alsoSet === 'function') extra = alsoSet(rev);
        else if (alsoSet !== undefined && alsoSet !== null) extra = alsoSet;
        if (!isPlain(extra)) throw coded('bad-key', 'alsoSet must give an object.');
        if (typeof extra.then === 'function') throw coded('bad-key', 'alsoSet must answer at once, not later.');
        for (const k of Object.keys(extra)) needSyncKey(k);
        const extraCopy = cloneStored(extra);
        const record = {
          expectRev: conditional ? expectRev : null, discardedUnsaved: dirty, removed: [], kept: [], added: [], rewritten: [],
          before: mem.records.slice(), after: content.records.slice(), attachmentsDone: false, putBack: false,
        };
        // What a failure of the second step puts back.
        const was = { mem, dirty, upgradeDirty, rev: stored.rev, sync: new Map(Object.keys(extraCopy).map((k) => [k, stored.sync.has(k) ? { has: true, value: stored.sync.get(k) } : { has: false }])) };
        if (fake.onReplace) fake.onReplace({ expectRev: record.expectRev, rev: stored.rev, state: cloneStored(stored.sync.get('sync:state')), before: record.before, after: record.after });
        stored.bytes = Uint8Array.from(bytes);
        stored.rev = rev;
        for (const k of Object.keys(extraCopy)) stored.sync.set(k, extraCopy[k]);
        mem = content;
        dirty = false; upgradeDirty = false;
        fake.replaces.push(record);
        if (typeof onSwap === 'function') onSwap();
        notify(rev);

        // ---- step two, afterwards: the attachments. The tab can die here, and this step can fail by itself. ----
        tick('db.replaceDatabase:stored');
        const stuck = takeFault('replaceDatabase.attachments+stuck');
        const f2 = stuck || takeFault('replaceDatabase.attachments');
        if (f2) {
          // Memory is put back at once; storage by the save that follows (held up when "stuck").
          mem = was.mem; dirty = was.dirty; upgradeDirty = was.upgradeDirty;
          putBack = { rev: was.rev, sync: was.sync };
          record.putBack = true;
          if (typeof onRevert === 'function') onRevert();
          if (!stuck) flush();
          throw f2.error;
        }
        if (uploadNames !== undefined) {
          const wanted = new Set(uploadNames.concat(Array.from(adds.keys())));
          for (const name of Array.from(stored.uploads.keys())) {
            if (wanted.has(name)) record.kept.push(name);
            else { stored.uploads.delete(name); record.removed.push(name); }
          }
        }
        for (const [name, blob] of adds) {
          if (stored.uploads.has(name)) record.rewritten.push(name);
          stored.uploads.set(name, blob);
          record.added.push(name);
        }
        if (record.rewritten.length) fake.problems.push('a replace rewrote attachments that were already stored: ' + record.rewritten.join(', '));
        if (uploadNames === undefined) fake.problems.push('a replace did not say which attachments the new database needs');
        // Never delete a file the new database refers to (a file the new database refers to may be missing: it is fetched later).
        for (const name of record.removed) if (content.files.includes(name)) fake.problems.push('a replace deleted an attachment the new database refers to: ' + name);
        record.attachmentsDone = true;
        tick('db.replaceDatabase:after');
        return { rev };
      },

      onPersisted(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },

      syncStore: {
        get: (key) => run('syncStore.get', () => { needSyncKey(key); return cloneStored(stored.sync.get(key)); }),
        // A key written while a put-back is waiting is no longer put back (the newer write wins), as in the real one.
        set: (key, value) => run('syncStore.set', () => {
          needSyncKey(key);
          if (ro) throw readOnlyError();
          if (putBack) putBack.sync.delete(key);
          stored.sync.set(key, cloneStored(value));
        }),
        del: (key) => run('syncStore.del', () => {
          needSyncKey(key);
          if (ro) throw readOnlyError();
          if (putBack) putBack.sync.delete(key);
          stored.sync.delete(key);
        }),
      },

      inspectBytes: (bytes) => run('inspectBytes', () => summarize(decode(bytes))),
      isMemoryOnly: () => fake.memoryOnly,
      listUploadNames: () => run('listUploadNames', () => Array.from(stored.uploads.keys())),
      getUpload: (name) => run('getUpload', () => stored.uploads.get(name)),
      saveUpload: (name, blob) => run('saveUpload', () => {
        if (typeof name !== 'string' || !(blob instanceof Blob)) throw new Error('saveUpload takes a name and a Blob.');
        stored.uploads.set(name, blob);
      }),
      deleteUpload: (name) => run('deleteUpload', () => { stored.uploads.delete(name); }),
      liveSummary: () => summarize(mem),
      // The one question the engine asks of a real database besides the summary (holdsData): the number of grants.
      row(sql) {
        if (/FROM grants/i.test(String(sql))) return { c: mem.grants || 0 };
        throw new Error('The stand-in database answers only the grant count, not: ' + sql);
      },
      referencedUploadNames: () => mem.files.slice(),
      get isReadOnly() { return ro; },

      /* ------------------------------------------------ what only a test uses */
      tab,
      // A person's change: one more record. Saved at once unless told otherwise (then it sits "unsaved" until flush()).
      edit(tag, { save = true } = {}) { mem.records.push(tag); dirty = true; if (save) flush(); },
      flush,
      records: () => mem.records.slice(),
      // The app's own upgrade writes, waiting to be saved: hasUnsavedChanges() is true, and saving them will not move the counter.
      upgradeWrite() { mem.schema += 1; upgradeDirty = true; },
      // The same, already saved.
      migrate() { mem.schema += 1; stored.bytes = encode(mem); },
      // An attachment: the stored file, and the record that refers to it.
      addUpload(name, bytes, type = 'application/octet-stream') {
        stored.uploads.set(name, new Blob([bytes], { type }));
        mem.files.push(name);
        dirty = true;
        flush();
      },
      // Clear All Data: no records, no attachment records, no stored attachments; a change like any other (the counter moves).
      clearAll() {
        mem.records = []; mem.files = [];
        stored.uploads.clear();
        dirty = true;
        flush();
      },
      // The records become exactly these (a restored backup, say): a change like any other.
      restore(records) {
        mem.records = records.slice();
        dirty = true;
        flush();
      },
      // An attachment's record, saved WITHOUT its file (the file is stored later, or never: storeUpload).
      addRecordOnly(name) {
        mem.files.push(name);
        dirty = true;
        flush();
      },
      // An attachment's file, stored with no change to the database (its record came first): the counter does not move.
      storeUpload(name, bytes, type = 'application/octet-stream') {
        stored.uploads.set(name, new Blob([bytes], { type }));
      },
      removeUpload(name) {
        stored.uploads.delete(name);
        mem.files = mem.files.filter((n) => n !== name);
        dirty = true;
        flush();
      },
      files: () => mem.files.slice(),
      // A grant: a record the five counts of the summary do not see. A change like any other.
      addGrant() { mem.grants = (mem.grants || 0) + 1; dirty = true; flush(); },
      setReadOnly(v) { ro = !!v; },
      // Storage refuses every save until this is switched off again (changes stay "unsaved").
      blockSaves(v) { savesBlocked = !!v; },
      // The nth coming call of `op` throws `error`. op: snapshot, replaceDatabase (before anything is stored),
      // replaceDatabase.attachments (the second step fails: everything is put back, storage included),
      // replaceDatabase.attachments+stuck (the same, but the save that puts storage back has not happened yet),
      // syncStore.get, syncStore.set, syncStore.del, inspectBytes, listUploadNames, getUpload, saveUpload, deleteUpload.
      // (replaceDatabase.allow is not a fault: a test closes the gate it hands the engine.)
      fail(op, error, { nth = 1 } = {}) { faults.push({ op, error, left: nth }); },
      clearFaults() { faults.length = 0; },
    };
    return session;
  }

  return fake;
}

module.exports = { createFakeDb, encode, decode, cloneStored, coded, KIND };
