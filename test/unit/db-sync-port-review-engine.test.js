/* db-sync-port-review-engine.test.js — REVIEW 4 and REVIEW 5 of the independent review, end to end: the app's own DB
 * (sql.js, the save counter, replaceDatabase, clearAllData) on helpers/fake-idb.js, and the real engine (js/sync.js) on
 * helpers/sync-memory-adapter.js. Ported from the review's own file, with the two assertions that described the defect
 * ("the counter reads 0", "nothing says the database changed yet") turned round. db-sync-port-review.test.js holds the
 * same two stories on the port alone, with device sync's decisions played by the test.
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
  if (savedBroadcastChannel) globalThis.BroadcastChannel = savedBroadcastChannel;
});

const codes = (DB) => DB.rows('SELECT code FROM projects ORDER BY code').map((r) => r.code);
const addProject = (DB, code) => DB.run('INSERT INTO projects (title, code, status) VALUES (?,?,?)', ['Project ' + code, code, 'Active']);
const state = (DB) => DB.syncStore.get('sync:state');
const engineOn = (tab, cloud, name, extra = {}) => tab.Sync.createEngine({ db: tab.DB, adapter: cloud.device({ name }), appVersion: tab.APP_VERSION, timers: manualTimers(), ...extra });

// What a save by a version of the app from before device sync leaves in storage: the record is { k, v } and nothing else.
function asAnOlderVersionSavedIt(storage) {
  const rec = storage.records.get('core.db');
  storage.records.set('core.db', { k: 'core.db', v: rec.v });
}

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
  return { A: pc.DB, ea, B: tablet.DB, eb, tabletGate };
}

describe('REVIEW 4 (engine): a change saved by an older-version tab is never taken for "nothing changed"', () => {
  test('the PC\'s change is kept, or a person is asked; it is not replaced by the other device\'s copy', async () => {
    const cloud = createCloud();
    const storageA = makeFakeIndexedDB(); const storageB = makeFakeIndexedDB();

    // The PC as 1.16.2 left it: data, saved, no counter.
    let pc = await openOn(storageA);
    addProject(pc.DB, 'P-OLD');
    await pc.DB.flushNow();
    asAnOlderVersionSavedIt(storageA);

    // The updated app opens and sync is set up straight away; the tablet joins.
    const { A, B, eb } = await pair(cloud, storageA, storageB);
    const recorded = (await state(A)).syncedRev;
    assert.notEqual(recorded, 0, 'what sync records is not 0: the record with no counter read as a fresh number');
    assert.equal(A.localRev(), recorded);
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
    assert.notEqual(pc.DB.localRev(), recorded, 'and it reads as changed');
    const ea2 = engineOn(pc, cloud, 'PC');
    const s = await ea2.syncNow();
    assert.ok(codes(pc.DB).includes('P-FROM-THE-OLD-TAB') || s.state === 'conflict',
      `the PC's change was replaced without a question: it now holds ${JSON.stringify(codes(pc.DB))}, state "${s.state}"`);
  });
});

describe('REVIEW 5 (engine): a receive cannot land inside Clear All Data', () => {
  test('the clear wins whole, or the received copy wins whole with its files; the PC never loses a file it has a record for unasked', async () => {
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
    assert.equal(B.hasUnsavedChanges(), true, '…and the database reads as changed at once');

    // The dialog is gone, so the waiting copy may be applied; the check runs now.
    tabletGate.open = true;
    const syncing = eb.syncNow();
    for (let i = 0; i < 40 && !codes(B).includes('P-A2'); i++) await new Promise((r) => setTimeout(r, 5));
    release();
    await clearing;
    await syncing;
    await B.flushNow();

    const tabletCodes = codes(B);
    const tabletFiles = (await B.listUploadNames()).sort();
    await eb.syncNow();
    const s = await ea.syncNow();
    const pcFiles = (await A.listUploadNames()).sort();
    const pcRows = A.rows("SELECT path FROM files WHERE kind='upload' ORDER BY path").map((r) => r.path);
    const told = `After Clear All Data resolved, the tablet holds the projects ${JSON.stringify(tabletCodes)} and the attachments ${JSON.stringify(tabletFiles)}; `
      + `after the next sync the PC (state "${s.state}") lists the attachments ${JSON.stringify(pcRows)} and holds ${JSON.stringify(pcFiles)}.`;
    assert.ok(tabletCodes.length === 0 || [X1, X2].every((f) => tabletFiles.includes(f)), told);
    assert.ok(s.state === 'conflict' || pcRows.every((p) => pcFiles.includes(p)), told);
  });
});
