/* sync-engine-realdb.test.js — device sync: the engine (js/sync.js) over the REAL database (js/db.js), two devices.
 *
 * sync-engine.test.js and sync-engine-random.test.js run the engine over a pretend database, because only a pretend one can be
 * made to die between two steps or fail on demand. This file is the other half: the same engine over the app's own DB object
 * (sql.js, the save counter, replaceDatabase, the sync store, the attachments), so that what the engine assumes of the database
 * is what the database does. Storage is helpers/fake-idb.js (several writes in one transaction, values copied, key objects
 * included), the cloud is helpers/sync-memory-adapter.js.
 *
 * Kept short on purpose: every DB.boot() keeps an sql.js heap for the life of the process (see helpers/commands.js), so there
 * are seven boots in the whole file, and the scenarios of the first test follow one another on the same two devices.
 */
'use strict';

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadApp, REPO } = require('./helpers/load-module');
const { makeFakeIndexedDB, writesPrefix } = require('./helpers/fake-idb');
const { createCloud } = require('./helpers/sync-memory-adapter');
const { manualTimers, realPort, PASS, FAST } = require('./helpers/sync-world');

const SQL_ASM = path.join(REPO, 'libs', 'sql-asm.js');
const savedBroadcastChannel = globalThis.BroadcastChannel;

/* Opens the app on `fake`, as a tab opening on that device's storage (again on the same fake: a reload). The multi-tab guard is
   left out, as in the other storage tests: a real BroadcastChannel keeps the Node process alive. Returns that tab's DB and the
   Sync loaded with it. */
async function openOn(fake) {
  delete globalThis.BroadcastChannel;
  globalThis.indexedDB = fake.api;
  const app = loadApp(['consts', 'db', 'ui', 'sync']);
  globalThis.initSqlJs = require(SQL_ASM);
  globalThis.App = { onSaving() {}, onSaved() {}, onSaveFailed() {}, onMultiTabState() {} };
  const status = await app.DB.boot();
  assert.equal(status.persistent, true, 'the device runs on the (fake) IndexedDB, not the in-memory fallback');
  return { DB: app.DB, Sync: globalThis.Sync, APP_VERSION: app.APP_VERSION };
}

after(() => {
  delete globalThis.indexedDB;
  globalThis.BroadcastChannel = savedBroadcastChannel;
});

const codes = (DB) => DB.rows('SELECT code FROM projects ORDER BY code').map((r) => r.code);
const addProject = (DB, code) => DB.run('INSERT INTO projects (title, code, status) VALUES (?,?,?)', ['Project ' + code, code, 'Active']);
const state = (DB) => DB.syncStore.get('sync:state');
const isSnap = (Sync) => (name) => !!Sync.names.parseSnap(name);
// An attachment as the app stores one: the file, and the record that refers to it (a copy lists what its database refers to).
async function attach(DB, key, blob, projectId = 1) {
  DB.run('INSERT INTO files (project_id, name, kind, path) VALUES (?,?,?,?)', [projectId, key, 'upload', key]);
  await DB.saveUpload(key, blob);
}
async function detach(DB, key) {
  DB.run("DELETE FROM files WHERE kind='upload' AND path=?", [key]);
  await DB.deleteUpload(key);
}

describe('the engine over the real database', () => {
  test('set up, join, send and receive with an attachment, a conflict settled each way, a reload, and Sync.start()', async () => {
    const cloud = createCloud();
    const storageA = makeFakeIndexedDB(); const storageB = makeFakeIndexedDB();

    /* ---- the PC: data, an attachment, and sync set up ---- */
    const pc = await openOn(storageA);
    const A = pc.DB;
    const engine = (tab, DB, name, timers) => tab.Sync.createEngine({ db: realPort(DB), adapter: cloud.device({ name }), appVersion: tab.APP_VERSION, timers: timers || manualTimers(), iterations: FAST });
    addProject(A, 'P-A1');
    await attach(A, 'p1/1700000000-notes.txt', new Blob(['hello from the PC'], { type: 'text/plain' }));
    const ea = engine(pc, A, 'PC');
    assert.equal((await ea.connect()).vaultExists, false);
    assert.deepEqual(await ea.setUp({ passphrase: PASS, deviceName: 'PC' }), { ok: true, state: 'synced' });
    assert.equal(cloud.names().filter(isSnap(pc.Sync)).length, 1);
    assert.equal(cloud.names().filter((n) => pc.Sync.names.parseFile(n)).length, 1);
    let sa = await state(A);
    assert.equal(sa.syncedRev, A.localRev(), '"sent" is the counter of the copy that went up');
    assert.equal(A.hasUnsavedChanges(), false);

    /* ---- the tablet: a first boot (its own first save may still be waiting), joins empty, receives ---- */
    const tablet = await openOn(storageB);
    const B = tablet.DB;
    const eb = engine(tablet, B, 'Tablet');
    const applied = [];
    eb.onApplied((info) => applied.push(info));
    assert.equal((await eb.connect()).vaultExists, true);
    assert.deepEqual(await eb.join({ passphrase: PASS, deviceName: 'Tablet' }), { ok: true, state: 'synced' });
    assert.deepEqual(codes(B), ['P-A1']);
    const got = await B.getUpload('p1/1700000000-notes.txt');
    assert.equal(await got.text(), 'hello from the PC');
    assert.equal(got.type, 'text/plain');
    assert.deepEqual(await B.listUploadNames(), ['p1/1700000000-notes.txt']);
    assert.deepEqual(applied.map((x) => [x.deviceName, x.ok]), [['PC', true]]);
    let sb = await state(B);
    assert.equal(sb.base, sa.base);
    assert.equal(sb.syncedRev, B.localRev(), 'the counter the replace stored is the one written down with it');
    // A check with nothing to do: nothing uploaded, nothing downloaded, the counter where it was.
    const uploads = cloud.uploads.length; const downloads = cloud.downloads.length; const rev = B.localRev();
    assert.equal((await eb.syncNow()).state, 'synced');
    assert.equal(cloud.uploads.length, uploads); assert.equal(cloud.downloads.length, downloads); assert.equal(B.localRev(), rev);

    /* ---- back and forth: a change still unsaved when the check starts is saved and sent ---- */
    addProject(B, 'P-B1');
    assert.equal(B.hasUnsavedChanges(), true);
    assert.equal((await eb.syncNow()).state, 'synced');
    assert.equal(cloud.uploads.filter((u) => isSnap(pc.Sync)(u.name)).length, 2);
    assert.equal(cloud.uploads.filter((u) => pc.Sync.names.parseFile(u.name)).length, 1, 'the attachment is not uploaded again');
    assert.equal((await ea.syncNow()).state, 'synced');
    assert.deepEqual(codes(A), ['P-A1', 'P-B1']);
    assert.equal((await state(A)).syncedRev, A.localRev());

    /* ---- both change: the tablet is asked, with the counts the dialog shows; "theirs" replaces, "mine" sends ---- */
    addProject(A, 'P-A2');
    await ea.syncNow();
    addProject(B, 'P-B2');
    let s = await eb.syncNow();
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'both-changed');
    assert.equal(s.conflict.mine.counts.projects, 3); assert.equal(s.conflict.theirs.counts.projects, 3);
    assert.equal(s.conflict.theirs.deviceName, 'PC'); assert.equal(s.conflict.canUseTheirs, true);
    assert.deepEqual(codes(B), ['P-A1', 'P-B1', 'P-B2'], 'nothing is replaced while the question stands');
    assert.deepEqual(await eb.resolveConflict('theirs'), { ok: true, state: 'synced' });
    assert.deepEqual(codes(B), ['P-A1', 'P-A2', 'P-B1']);
    assert.equal((await state(B)).syncedRev, B.localRev());

    addProject(A, 'P-A3');
    await ea.syncNow();
    addProject(B, 'P-B3');
    s = await eb.syncNow();
    assert.equal(s.state, 'conflict');
    assert.deepEqual(await eb.resolveConflict('mine'), { ok: true, state: 'synced' });
    assert.equal((await ea.syncNow()).state, 'synced', 'the PC is not asked');
    assert.deepEqual(codes(A), ['P-A1', 'P-A2', 'P-B1', 'P-B3']);
    assert.deepEqual(codes(B), ['P-A1', 'P-A2', 'P-B1', 'P-B3']);

    /* ---- an attachment removed on one device goes from the other; one added arrives ---- */
    await detach(A, 'p1/1700000000-notes.txt');
    await attach(A, 'p1/1700000001-image.bin', new Blob([Uint8Array.from([1, 2, 3, 4])]));
    addProject(A, 'P-A4');
    await ea.syncNow();
    assert.equal((await eb.syncNow()).state, 'synced');
    assert.deepEqual(await B.listUploadNames(), ['p1/1700000001-image.bin']);
    assert.deepEqual(Array.from(new Uint8Array(await (await B.getUpload('p1/1700000001-image.bin')).arrayBuffer())), [1, 2, 3, 4]);

    /* ---- the tablet is reloaded: state and keys come back out of storage, and nothing is asked or sent ---- */
    const before = cloud.uploads.length;
    const tablet2 = await openOn(storageB);
    const B2 = tablet2.DB;
    assert.deepEqual(codes(B2), ['P-A1', 'P-A2', 'P-A4', 'P-B1', 'P-B3']);
    const eb2 = engine(tablet2, B2, 'Tablet');
    s = await eb2.checkAtBoot(3000);
    assert.equal(s.state, 'synced'); assert.equal(s.enabled, true); assert.equal(s.deviceName, 'Tablet');
    assert.equal(cloud.uploads.length, before);

    /* ---- the app's own engine: Sync.start() over window.DB (the tablet's reloaded tab is the one loaded last) ---- */
    assert.equal(globalThis.DB, B2);
    const S = tablet2.Sync;
    S.registerAdapter(cloud.device({ name: 'Tablet' }));
    const timers = manualTimers();
    const started = await S.start({ timers });
    assert.equal(started.available, true); assert.equal(started.enabled, true); assert.equal(started.state, 'synced');
    addProject(B2, 'P-B4');
    await B2.flushNow();
    assert.deepEqual(timers.delays(), [3000], 'a save that moved the counter starts the 3-second wait');
    timers.fire();
    assert.equal((await S.syncNow()).state, 'synced');
    assert.equal(cloud.uploads.length, before + 1);
    assert.equal((await ea.syncNow()).state, 'synced');
    assert.deepEqual(codes(A), ['P-A1', 'P-A2', 'P-A4', 'P-B1', 'P-B3', 'P-B4']);
    // The receive on the PC was announced as a save; the announcement is only a hint, and nothing is sent back.
    const uploadsNow = cloud.uploads.length;
    assert.equal((await ea.syncNow()).state, 'synced');
    assert.equal(cloud.uploads.length, uploadsNow);
    assert.deepEqual(await S.turnOff(), { ok: true });
    assert.equal(await B2.syncStore.get('sync:state'), undefined);
    assert.equal(await B2.syncStore.get('sync:key'), undefined);
    assert.deepEqual(codes(B2), ['P-A1', 'P-A2', 'P-A4', 'P-B1', 'P-B3', 'P-B4'], 'turning sync off leaves the data');
    S.stop();
  });

  test('a device that holds only a grant is not "empty": it is asked before anything is replaced', async () => {
    const cloud = createCloud();
    const pc = await openOn(makeFakeIndexedDB());
    addProject(pc.DB, 'P-A1');
    const ea = pc.Sync.createEngine({ db: realPort(pc.DB), adapter: cloud.device({ name: 'PC' }), appVersion: pc.APP_VERSION, timers: manualTimers(), iterations: FAST });
    await ea.connect();
    assert.equal((await ea.setUp({ passphrase: PASS, deviceName: 'PC' })).ok, true);

    // The five counts the restore preview shows are all zero on this device; a grant is the one record they do not count.
    const tablet = await openOn(makeFakeIndexedDB());
    const B = tablet.DB;
    B.run("INSERT INTO grants (name) VALUES ('A grant and nothing else')");
    assert.ok(Object.values(B.liveSummary().counts).every((n) => n === 0));
    const eb = tablet.Sync.createEngine({ db: realPort(B), adapter: cloud.device({ name: 'Tablet' }), appVersion: tablet.APP_VERSION, timers: manualTimers(), iterations: FAST });
    await eb.connect();
    assert.deepEqual(await eb.join({ passphrase: PASS, deviceName: 'Tablet' }), { ok: true, state: 'conflict' });
    assert.equal(eb.status().conflict.reason, 'unrelated');
    assert.equal(Number(B.row('SELECT COUNT(*) AS c FROM grants').c), 1, 'the grant is still there');
    assert.deepEqual(codes(B), []);
    // The person chooses the cloud copy: now it is replaced.
    assert.deepEqual(await eb.resolveConflict('theirs'), { ok: true, state: 'synced' });
    assert.deepEqual(codes(B), ['P-A1']);
    assert.equal(Number(B.row('SELECT COUNT(*) AS c FROM grants').c), 0);
  });

  test('a receive whose attachment cannot be stored, and whose undoing cannot be saved at once: the state left in storage is never acted on', async () => {
    const cloud = createCloud();
    const pc = await openOn(makeFakeIndexedDB());
    const A = pc.DB;
    addProject(A, 'P-A1');
    const ea = pc.Sync.createEngine({ db: realPort(A), adapter: cloud.device({ name: 'PC' }), appVersion: pc.APP_VERSION, timers: manualTimers(), iterations: FAST });
    await ea.connect();
    assert.equal((await ea.setUp({ passphrase: PASS, deviceName: 'PC' })).ok, true);
    const storageB = makeFakeIndexedDB();
    const tablet = await openOn(storageB);
    const B = tablet.DB;
    const eb = tablet.Sync.createEngine({ db: realPort(B), adapter: cloud.device({ name: 'Tablet' }), appVersion: tablet.APP_VERSION, timers: manualTimers(), iterations: FAST });
    await eb.connect();
    assert.deepEqual(await eb.join({ passphrase: PASS, deviceName: 'Tablet' }), { ok: true, state: 'synced' });
    const baseBefore = (await state(B)).base;

    // The PC sends a change with an attachment.
    await attach(A, 'p1/1700000000-scan.bin', new Blob([Uint8Array.from([9, 8, 7])]));
    addProject(A, 'P-A2');
    assert.equal((await ea.syncNow()).state, 'synced');
    const pcBase = (await state(A)).base;

    // On the tablet the attachment cannot be written, so the database puts the old data back in memory; and the save that
    // puts storage back fails too (the second write of the database from now on).
    let dbWrites = 0;
    storageB.failOnce(writesPrefix('uploads:'));
    storageB.failOnce((writes) => writes.some((w) => w.key === 'core.db') && ++dbWrites === 2);
    const uploads = cloud.uploads.length;
    let s = await eb.syncNow();
    assert.equal(s.state, 'error');
    assert.deepEqual(codes(B), ['P-A1'], 'the app is back on its own data');
    assert.equal(B.hasUnsavedChanges(), true, 'and the save that puts storage back is still waiting');
    // This is the trap the engine must not fall into: storage still names the copy that was NOT kept as this device's base.
    assert.equal((await state(B)).base, pcBase);
    assert.notEqual(pcBase, baseBefore);

    // The next check first lets that save through, and only then reads its state: it receives properly, and sends nothing.
    s = await eb.syncNow();
    assert.equal(s.state, 'synced');
    assert.equal(cloud.uploads.length, uploads, 'the tablet uploaded nothing');
    assert.deepEqual(codes(B), ['P-A1', 'P-A2']);
    assert.deepEqual(await B.listUploadNames(), ['p1/1700000000-scan.bin']);
    assert.equal((await state(B)).base, pcBase);
    assert.equal((await state(B)).syncedRev, B.localRev());
    assert.equal((await ea.syncNow()).state, 'synced');
    assert.deepEqual(codes(A), ['P-A1', 'P-A2'], 'the PC\'s change stands');
  });
});
