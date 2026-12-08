/* review-sync-realdb.test.js — INDEPENDENT REVIEW of device sync over the REAL database (js/db.js). These tests FAIL on purpose.
 *
 * Each test reproduces one defect the review found, with the app's own DB object (sql.js, the save counter, replaceDatabase,
 * restoreBackup, clearAllData) on helpers/fake-idb.js and the real engine on helpers/sync-memory-adapter.js. A test goes green
 * when the defect it describes is fixed. None of them changes production code. Ten DB.boot() calls in the whole file.
 */
'use strict';

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadApp, REPO } = require('./helpers/load-module');
const { makeFakeIndexedDB } = require('./helpers/fake-idb');
const { createCloud } = require('./helpers/sync-memory-adapter');
const { manualTimers, PASS, FAST } = require('./helpers/sync-world');

const SQL_ASM = path.join(REPO, 'libs', 'sql-asm.js');
const savedBroadcastChannel = globalThis.BroadcastChannel;

async function openOn(fake) {
  delete globalThis.BroadcastChannel;
  globalThis.indexedDB = fake.api;
  const app = loadApp(['consts', 'db', 'ui', 'sync']);
  globalThis.initSqlJs = require(SQL_ASM);
  globalThis.App = { onSaving() {}, onSaved() {}, onSaveFailed() {}, onMultiTabState() {} };
  const status = await app.DB.boot();
  assert.equal(status.persistent, true);
  return { DB: app.DB, Sync: globalThis.Sync, APP_VERSION: app.APP_VERSION };
}

after(() => {
  delete globalThis.indexedDB;
  globalThis.BroadcastChannel = savedBroadcastChannel;
});

const codes = (DB) => DB.rows('SELECT code FROM projects ORDER BY code').map((r) => r.code);
const addProject = (DB, code) => DB.run('INSERT INTO projects (title, code, status) VALUES (?,?,?)', ['Project ' + code, code, 'Active']);
const state = (DB) => DB.syncStore.get('sync:state');
const engineOn = (tab, cloud, name, extra = {}) => tab.Sync.createEngine({ db: tab.DB, adapter: cloud.device({ name }), appVersion: tab.APP_VERSION, timers: manualTimers(), ...extra });

// What a save by a version of the app from before device sync leaves in storage: the record is { k, v } and nothing else
// (idbSet in js/db.js still writes exactly that shape; 1.16.2's autosave was idbSet('core.db', bytes)).
function asAnOlderVersionSavedIt(storage) {
  const rec = storage.records.get('core.db');
  storage.records.set('core.db', { k: 'core.db', v: rec.v });
}

// A PC that set sync up and a tablet that joined empty, both on the real database.
async function pair(cloud, storageA, storageB, { setUpPc = null } = {}) {
  const pc = await openOn(storageA);
  if (setUpPc) await setUpPc(pc.DB);
  const ea = engineOn(pc, cloud, 'PC');
  await ea.connect();
  assert.deepEqual(await ea.setUp({ passphrase: PASS, deviceName: 'PC', iterations: FAST }), { ok: true, state: 'synced' });
  const tablet = await openOn(storageB);
  const tabletGate = { open: true };
  const eb = engineOn(tablet, cloud, 'Tablet', { gate: () => tabletGate.open });
  await eb.connect();
  assert.deepEqual(await eb.join({ passphrase: PASS, deviceName: 'Tablet' }), { ok: true, state: 'synced' });
  return { A: pc.DB, ea, B: tablet.DB, eb, tabletGate, pc, tablet };
}

describe('REVIEW 4: the save counter reads 0 after a save by an older version of the app, and 0 is a number sync compares', () => {
  /* js/db.js (the comment at REV_KEY) says a writer that knows nothing of the counter "replaces the whole record, so it cannot
     leave an old counter beside new bytes (the counter then reads 0, never a number that was already compared)". But 0 IS
     compared: an installation that existed before this version has no counter (it reads 0), and if sync is set up on it before
     anything is changed, the engine records syncedRev 0. From then on every save made by a tab that still runs the older code
     (a tab left open across the update is the tab that saves: "the tab that was already there keeps writing") puts the counter
     back to 0, which reads as "nothing changed since the last sync". Those changes are never sent, and the next copy from
     another device replaces them without a question. The same happens after ANY sync that follows an older-version save with no
     newer-version save in between, because that sync records the 0 it read. */
  test('a change saved by an older-version tab after sync was set up is replaced by the other device\'s copy, and nobody is asked', async () => {
    const cloud = createCloud();
    const storageA = makeFakeIndexedDB(); const storageB = makeFakeIndexedDB();

    // The PC as 1.16.2 left it: data, saved, no counter.
    let pc = await openOn(storageA);
    addProject(pc.DB, 'P-OLD');
    await pc.DB.flushNow();
    asAnOlderVersionSavedIt(storageA);

    // The updated app opens and sync is set up straight away; the tablet joins.
    const { A, B, eb } = await pair(cloud, storageA, storageB);
    assert.equal(A.localRev(), 0);
    assert.equal((await state(A)).syncedRev, 0, '"sent" is recorded as counter 0');
    assert.deepEqual(codes(B), ['P-OLD']);

    // A tab on the PC that still runs the version from before the update saves a change.
    addProject(A, 'P-FROM-THE-OLD-TAB');
    await A.flushNow();
    asAnOlderVersionSavedIt(storageA);

    // The tablet changes something and sends it.
    addProject(B, 'P-TABLET');
    assert.equal((await eb.syncNow()).state, 'synced');

    // The PC is opened again on the updated app.
    pc = await openOn(storageA);
    assert.deepEqual(codes(pc.DB), ['P-FROM-THE-OLD-TAB', 'P-OLD'], 'the change is on the PC when it opens');
    const ea2 = engineOn(pc, cloud, 'PC');
    const s = await ea2.syncNow();
    assert.ok(codes(pc.DB).includes('P-FROM-THE-OLD-TAB') || s.state === 'conflict',
      `the PC's change was replaced without a question: it now holds ${JSON.stringify(codes(pc.DB))}, state "${s.state}"`);
  });
});

describe('REVIEW 5: Clear All Data clears first and marks the database changed only after its attachments are deleted', () => {
  /* clearAllData() (js/db.js) empties every table with db.exec, then AWAITS the deletion of every attachment, one IndexedDB
     transaction each, and only then calls markDirty(). In between, the database in memory is empty while the save counter and
     hasUnsavedChanges() say "nothing changed". A receive that reaches its swap in that window passes the expectRev check, puts
     the received copy in place of the emptied database, and then the clear goes on deleting attachments and marks THE RECEIVED
     COPY as changed. Result: Clear All Data cleared nothing but the attachments, and the next send tells every other device
     those attachments no longer exist, so they delete theirs. (Before device sync the same gap could only lose the clear itself
     if the tab was closed in it.) Marking the database changed BEFORE the await closes it.
     How wide the gap is: deleteAllUploads() first LOADS every attachment (idbGetAllWithPrefix) and then deletes them one by one,
     so it grows with the attachments held. How likely a check is to fall in it: the story below is the likely one. A copy is
     waiting for the gate ("Update Ready"), the person confirms Clear All Data, the confirmation dialog closes, the gate opens,
     and the screen is meant to poke the engine at exactly that moment (plan 14.4, Sync.poke). The test holds the first
     attachment deletion back only to make that order certain under Node. */
  test('a receive that lands inside Clear All Data: the clear is undone, and the attachments are then deleted on the OTHER device too', async () => {
    const cloud = createCloud();
    const storageA = makeFakeIndexedDB(); const storageB = makeFakeIndexedDB();
    const X1 = '1_1700000000000_protocol.pdf'; const X2 = '1_1700000000001_image.png';
    const { A, ea, B, eb, tabletGate } = await pair(cloud, storageA, storageB, {
      setUpPc: async (DB) => {
        addProject(DB, 'P-A1');
        for (const key of [X1, X2]) {
          DB.run('INSERT INTO files (project_id, name, kind, path) VALUES (?,?,?,?)', [1, key, 'upload', key]);
          await DB.saveUpload(key, new Blob(['content of ' + key]));
        }
      },
    });
    assert.deepEqual((await B.listUploadNames()).sort(), [X1, X2]);

    // The PC sends one more change. The tablet downloads it while a dialog is open, so the copy waits ("Update Ready").
    addProject(A, 'P-A2');
    assert.equal((await ea.syncNow()).state, 'synced');
    tabletGate.open = false;
    assert.equal((await eb.syncNow()).state, 'update-ready');

    // On the tablet the person confirms Clear All Data. Its first attachment deletion is slow.
    let release;
    const slow = new Promise((r) => { release = r; });
    storageB.holdOnce((writes) => writes.some((w) => w.type === 'delete' && String(w.key).startsWith('uploads:')), slow);
    const clearing = B.clearAllData();
    assert.deepEqual(codes(B), [], 'the tables are empty at once');
    assert.equal(B.hasUnsavedChanges(), false, '…but nothing says the database changed yet');

    // The dialog is gone, so the waiting copy may be applied; the check runs now.
    tabletGate.open = true;
    const syncing = eb.syncNow();
    for (let i = 0; i < 200 && !codes(B).includes('P-A2'); i++) await new Promise((r) => setTimeout(r, 5));
    release();
    await clearing;
    await syncing;
    await B.flushNow();

    const tabletCodes = codes(B);
    const tabletFiles = (await B.listUploadNames()).sort();
    // The tablet tells the PC what it now holds, and the PC takes it (the PC has nothing unsent, so it is not asked).
    await eb.syncNow();
    const s = await ea.syncNow();
    const pcFiles = (await A.listUploadNames()).sort();
    const pcRows = A.rows("SELECT path FROM files WHERE kind='upload' ORDER BY path").map((r) => r.path);
    const told = `After Clear All Data resolved, the tablet holds the projects ${JSON.stringify(tabletCodes)} and the attachments ${JSON.stringify(tabletFiles)}; `
      + `after the next sync the PC (state "${s.state}") lists the attachments ${JSON.stringify(pcRows)} and holds ${JSON.stringify(pcFiles)}.`;
    // Either the clear won (the tablet is empty), or the received copy won and is whole. Never the copy's records without its files.
    assert.ok(tabletCodes.length === 0 || [X1, X2].every((f) => tabletFiles.includes(f)), told);
    // And the PC never loses a file it still has a record for unless a person was asked.
    assert.ok(s.state === 'conflict' || pcRows.every((p) => pcFiles.includes(p)), told);
  });
});

describe('REVIEW 2 (on the real database): the gate is asked before the replace starts, and the swap is several awaits later', () => {
  /* See REVIEW 2 in review-sync-engine.test.js. Here the same thing over js/db.js itself: between the engine's gate() call and
     the synchronous block that swaps the database, replaceDatabase() awaits the sql.js engine (twice), opens the received bytes
     in a throwaway database, reads each sync key from storage, saves what is pending and waits for a save in flight. In a
     browser every one of those is a point where a click can open a dialog. `alsoSet` is called inside the swap's synchronous
     block, so wrapping it shows what the app would have answered at the instant that counts. */
  test('a dialog that opens while the received copy is being prepared is not noticed: the swap goes ahead under it', async () => {
    const cloud = createCloud();
    const pc = await openOn(makeFakeIndexedDB());
    addProject(pc.DB, 'P-A1');
    const ea = engineOn(pc, cloud, 'PC');
    await ea.connect();
    assert.equal((await ea.setUp({ passphrase: PASS, deviceName: 'PC', iterations: FAST })).ok, true);

    const tablet = await openOn(makeFakeIndexedDB());
    const B = tablet.DB;
    let dialogOpen = false; let armed = false; let dialogOpenAtSwap = null;
    const port = {};
    for (const k of ['localRev', 'hasUnsavedChanges', 'snapshot', 'onPersisted', 'inspectBytes', 'isMemoryOnly', 'listUploadNames', 'getUpload', 'saveUpload', 'deleteUpload', 'liveSummary', 'row']) port[k] = (...args) => B[k](...args);
    port.syncStore = B.syncStore;
    port.isReadOnly = () => !!B.isReadOnly;
    port.replaceDatabase = (bytes, opts) => {
      const inner = opts.alsoSet;
      return B.replaceDatabase(bytes, { ...opts, alsoSet: (rev) => { dialogOpenAtSwap = dialogOpen; return inner(rev); } });
    };
    // The app's answer to "may the database be replaced this instant?": not while a dialog is open. The first time it is
    // asked after `armed`, the person opens a dialog a moment later (the very next microtask; in a browser, the next click).
    const gate = () => {
      if (armed) { armed = false; queueMicrotask(() => { dialogOpen = true; }); }
      return !dialogOpen;
    };
    const eb = tablet.Sync.createEngine({ db: port, adapter: cloud.device({ name: 'Tablet' }), appVersion: tablet.APP_VERSION, timers: manualTimers(), gate });
    await eb.connect();
    assert.deepEqual(await eb.join({ passphrase: PASS, deviceName: 'Tablet' }), { ok: true, state: 'synced' });

    addProject(pc.DB, 'P-A2');
    assert.equal((await ea.syncNow()).state, 'synced');
    armed = true; dialogOpenAtSwap = null;
    await eb.syncNow();
    assert.equal(dialogOpen, true, '(the dialog did open during the check)');
    assert.notEqual(dialogOpenAtSwap, true, `the database was swapped while a dialog was open; the tablet now holds ${JSON.stringify(codes(B))}`);
  });
});

describe('REVIEW 8 (a decision for the owner): Clear All Data on one device empties every device, and nobody else is asked', () => {
  /* Clear All Data moves the save counter like any other change and leaves the sync state alone (js/db.js says so on purpose:
     "left alone by Clear All Data"). So three seconds after the tablet is cleared, an empty database is the newest copy; the PC
     has nothing unsent, receives it without a question, and deletes every attachment it holds, because the empty copy lists
     none. The dialog that asked on the tablet speaks of "the data already in this browser". The same is true of Load Sample
     Data (it clears first) and of Restore Backup. The cloud keeps 20 older copies, and nothing in the app can bring one back.
     Whether that is wanted is not for a reviewer to say, but it is not written down anywhere, and nothing in the engine or in
     the plan treats "replace everything" differently from "edit one booking". The least that seems needed: the screen says so
     before clearing, or the clear turns sync off on that device first. */
  test('the tablet is cleared; the PC then loses its projects and its attachment without being asked', async () => {
    const cloud = createCloud();
    const X = '1_1700000000000_protocol.pdf';
    const { A, ea, B, eb } = await pair(cloud, makeFakeIndexedDB(), makeFakeIndexedDB(), {
      setUpPc: async (DB) => {
        addProject(DB, 'P-A1');
        DB.run('INSERT INTO files (project_id, name, kind, path) VALUES (?,?,?,?)', [1, X, 'upload', X]);
        await DB.saveUpload(X, new Blob(['the protocol']));
      },
    });
    assert.deepEqual(codes(B), ['P-A1']);
    await B.clearAllData();
    assert.equal((await eb.syncNow()).state, 'synced');
    const s = await ea.syncNow();
    assert.ok(s.state === 'conflict' || codes(A).includes('P-A1'),
      `the PC (state "${s.state}") now holds the projects ${JSON.stringify(codes(A))} and the attachments ${JSON.stringify(await A.listUploadNames())}; nobody at the PC was asked`);
  });
});
