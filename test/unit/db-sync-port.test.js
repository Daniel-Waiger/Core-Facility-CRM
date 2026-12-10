/* db-sync-port.test.js — what device sync is given by js/db.js (docs/plans/device-sync-architecture.md, 14.3).
 *
 * Device sync asks this file one question, "has anything changed on this device since the copy
 * it last sent or received?", and answers it by comparing a number. Everything here guards that
 * number and the two operations built round it:
 *
 *   - the save counter (DB.localRev): starts at 0, is stored in the SAME record as the database
 *     bytes, moves once per save that holds a person's change, does not move for the writes the
 *     app makes to bring a database up to date, and is still what the store holds after a save
 *     that failed;
 *   - DB.snapshot: the bytes and the counter it returns describe the same state even while a
 *     person keeps typing;
 *   - DB.replaceDatabase: checks everything before it touches anything, stores the database, its
 *     counter and the sync state in ONE transaction, keeps / adds / deletes attachments, and on a
 *     failure at any step leaves the database, the counter, the sync state and the attachments
 *     exactly as they were;
 *   - DB.restoreBackup, which now shares that body, behaves as it did (the existing restore tests
 *     run unchanged; here: what it returns, and what it does to the counter);
 *   - a backup never contains sync state or the counter, and Clear All Data leaves sync state alone;
 *   - DB.onPersisted and DB.syncStore.
 *
 * Most of it needs a store in which several writes are one transaction, which the in-memory
 * fallback (what db.js runs on under Node) is not, so it uses helpers/fake-idb.js. What only a
 * real browser can show (two tabs, a CryptoKey) is in test/browser/db-sync-port.spec.js.
 *
 * Every DB.boot() keeps an sql.js heap for the life of the process (see helpers/commands.js), so
 * the donor databases are built once and a test boots as few devices as it can.
 */
'use strict';

const { test, describe, before, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadApp, readSource, REPO } = require('./helpers/load-module');
const { makeFakeIndexedDB, writesKey } = require('./helpers/fake-idb');
const { installFileReaderStub } = require('./helpers/app-harness');

const SQL_ASM = path.join(REPO, 'libs', 'sql-asm.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---- devices ---- */

let restoreGlobals = [];
afterEach(() => {
  for (const fn of restoreGlobals) fn();
  restoreGlobals = [];
});

const saveEvents = [];
function installApp() {
  globalThis.initSqlJs = require(SQL_ASM);
  globalThis.App = {
    onSaving() {},
    onSaved() { saveEvents.push('saved'); },
    onSaveFailed() { saveEvents.push('failed'); },
    onMultiTabState() {},
  };
}

/* Open the app on `fake`, as a tab opening on that device's storage. Calling it again on the same
   fake is a reload. The multi-tab guard is left out (no BroadcastChannel), as in the other storage
   tests: a real one keeps the Node process alive. */
async function openOn(fake, { search = '' } = {}) {
  const savedBC = globalThis.BroadcastChannel;
  delete globalThis.BroadcastChannel;
  restoreGlobals.push(() => { globalThis.BroadcastChannel = savedBC; });
  globalThis.indexedDB = fake.api;
  restoreGlobals.push(() => { delete globalThis.indexedDB; });
  const app = loadApp(['consts', 'db', 'ui'], { search });
  installApp();
  const status = await app.DB.boot();
  assert.equal(status.persistent, true, 'the device must be running on the (fake) IndexedDB, not the in-memory fallback');
  return app.DB;
}

/* The app on the in-memory fallback, which is what Node gives it with no IndexedDB at all. */
async function openInMemory({ search = '' } = {}) {
  const savedIdb = globalThis.indexedDB;
  delete globalThis.indexedDB;
  try {
    const app = loadApp(['consts', 'db', 'ui'], { search });
    installApp();
    const status = await app.DB.boot();
    assert.equal(status.persistent, false);
    return app.DB;
  } finally {
    if (savedIdb) globalThis.indexedDB = savedIdb;
  }
}

/* ---- donor databases, built once ---- */

const donor = {};
before(async () => {
  // A copy of the database from "another device": one project, P-OTHER.
  const other = await openInMemory();
  other.run("INSERT INTO projects (title, code, status) VALUES ('From the other device','P-OTHER','Active')");
  donor.other = other.currentBytes();

  /* A database in a shape an older version left behind, on which migrate() really writes through
     run(): the pricing-tier seed (see migrate()) runs when 'pricing_tiers_seeded' is unset, no tier
     exists or ever existed, and one of the two legacy overhead settings is set. */
  const old = await openInMemory();
  old.run("DELETE FROM app_config WHERE key = 'pricing_tiers_seeded'");
  old.run("INSERT INTO app_config (key, value) VALUES ('overhead_internal', '12')");
  old.run("INSERT INTO projects (title, code, status) VALUES ('Kept from the old version','P-OLD','Active')");
  assert.equal(old.row('SELECT COUNT(*) AS c FROM pricing_tiers').c, 0);
  donor.oldShape = old.currentBytes();

  // Bytes that open as a database but are not this app's.
  const SQL = await globalThis.initSqlJs();
  const foreign = new SQL.Database();
  foreign.exec('CREATE TABLE something_else (id INTEGER PRIMARY KEY)');
  donor.foreign = foreign.export();
  foreign.close();
});

/* ---- reading what is stored ---- */

async function scalar(bytes, sql) {
  const SQL = await globalThis.initSqlJs();
  const d = new SQL.Database(new Uint8Array(bytes));
  try {
    const res = d.exec(sql);
    return res[0] ? res[0].values[0][0] : null;
  } finally { d.close(); }
}
async function codes(bytes) {
  const SQL = await globalThis.initSqlJs();
  const d = new SQL.Database(new Uint8Array(bytes));
  try {
    const res = d.exec('SELECT code FROM projects ORDER BY code');
    return res[0] ? res[0].values.map((v) => v[0]) : [];
  } finally { d.close(); }
}
const liveCodes = (DB) => DB.rows('SELECT code FROM projects ORDER BY code').map((r) => r.code);
const storedRev = (fake) => (fake.records.has('core.db') ? fake.records.get('core.db').rev : undefined);
async function uploadsOf(fake) {
  const out = {};
  for (const key of [...fake.records.keys()].filter((k) => String(k).startsWith('uploads:')).sort()) {
    out[key.slice('uploads:'.length)] = await fake.records.get(key).v.text();
  }
  return out;
}
/* Everything a failed replace must leave as it was, read from memory AND from the store. */
async function picture(DB, fake) {
  return {
    localRev: DB.localRev(),
    storedRev: storedRev(fake),
    live: liveCodes(DB),
    stored: await codes(fake.value('core.db')),
    syncKeys: [...fake.records.keys()].filter((k) => String(k).startsWith('sync:')).sort().map((k) => [k, fake.value(k)]),
    uploads: await uploadsOf(fake),
    unsaved: DB.hasUnsavedChanges(),
  };
}
const addProject = (DB, code) => DB.run('INSERT INTO projects (title, code, status) VALUES (?,?,?)', [code, code, 'Active']);

describe('the save counter', () => {
  test('a new installation nobody has touched is at 0, before its first save, after it, and after a reload', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    assert.equal(DB.isMemoryOnly(), false);
    assert.equal(DB.localRev(), 0, 'a database that was just created has no local changes');
    assert.equal(DB.hasUnsavedChanges(), true, 'the new database itself is not stored yet (the first-run defaults are waiting to be saved)');

    await DB.flushNow();
    assert.equal(DB.hasUnsavedChanges(), false);
    assert.equal(DB.localRev(), 0, 'saving the first-run defaults is the app\'s own write: the counter stays at 0');
    assert.equal(storedRev(fake), 0, 'and 0 is what is stored, in the database\'s own record');
    assert.ok(fake.value('core.db') instanceof Uint8Array, 'the same record still holds the bytes under `v`, as every earlier version stored them');
    assert.equal(fake.commits.length, 1, 'one save');
    assert.deepEqual(fake.commits[0].map((w) => w.key), ['core.db'], 'which is ONE put of ONE record: the bytes and their counter cannot be stored apart');
    assert.equal(fake.records.has('core.rev'), false, 'there is no second key for the counter in IndexedDB');

    const again = await openOn(fake); // a reload
    assert.equal(again.localRev(), 0, 'an untouched installation is still at 0 after a reload');
    assert.equal(again.hasUnsavedChanges(), false, 'and opening it again wrote nothing');
    await wait(450);
    assert.equal(fake.commits.length, 1, 'no save follows a reload that changed nothing');
  });

  test('it moves once per save, not once per statement; a reload reads it back; a failed save leaves it where the stored one is', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    await DB.flushNow();

    addProject(DB, 'P-1');
    addProject(DB, 'P-2');
    DB.transaction(() => { addProject(DB, 'P-3'); addProject(DB, 'P-4'); });
    assert.equal(DB.localRev(), 0, 'nothing is stored yet, so the counter of what is stored has not moved');
    await DB.flushNow();
    assert.equal(DB.localRev(), 1, 'four statements, one save: the counter moved by one');
    assert.equal(storedRev(fake), 1);

    // A save that holds nothing new does not move it (the saved indicator may re-save the same bytes).
    DB.preview(() => addProject(DB, 'P-NEVER'));
    await DB.flushNow();
    assert.equal(DB.localRev(), 1, 'a dry run writes nothing and moves nothing');

    // A failed save: memory must not get ahead of the store.
    addProject(DB, 'P-5');
    fake.failOnce(writesKey('core.db'));
    saveEvents.length = 0;
    await DB.flushNow();
    assert.deepEqual(saveEvents, ['failed']);
    assert.equal(DB.localRev(), 1, 'the save failed: the counter in memory is still the stored one');
    assert.equal(storedRev(fake), 1);
    assert.equal(DB.hasUnsavedChanges(), true);
    assert.deepEqual(await codes(fake.value('core.db')), ['P-1', 'P-2', 'P-3', 'P-4'], 'and nothing of the failed save is stored');
    await DB.flushNow(); // the retry
    assert.equal(DB.localRev(), 2, 'the retry stores the change and moves the counter once');
    assert.equal(storedRev(fake), 2);
    assert.equal(DB.hasUnsavedChanges(), false);

    const again = await openOn(fake);
    assert.equal(again.localRev(), 2, 'a reload reads the counter back with the bytes');
    assert.deepEqual(liveCodes(again), ['P-1', 'P-2', 'P-3', 'P-4', 'P-5']);
    addProject(again, 'P-6');
    await again.flushNow();
    assert.equal(storedRev(fake), 3, 'and goes on from there');
  });

  test('opening a database that only needs bringing up to date saves it WITHOUT moving the counter; a person\'s change in the same save moves it', async () => {
    // Stored by "an older version": no counter in the record at all, and a shape migrate() writes to.
    const fake = makeFakeIndexedDB();
    fake.records.set('core.db', { k: 'core.db', v: donor.oldShape, rev: 7 });
    const heard = [];
    const DB = await openOn(fake);
    DB.onPersisted((rev) => heard.push(rev));
    assert.equal(DB.localRev(), 7, 'the stored counter is read at boot');
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM pricing_tiers').c, 2, 'migrate() really wrote (the pricing-tier seed, through run())');
    assert.equal(DB.hasUnsavedChanges(), true, 'and that write is waiting to be saved');
    await DB.flushNow();
    assert.equal(await scalar(fake.value('core.db'), 'SELECT COUNT(*) FROM pricing_tiers'), 2, 'the upgrade is saved');
    assert.equal(DB.localRev(), 7, 'but it is not a change a person made: the counter stays');
    assert.equal(storedRev(fake), 7);
    assert.deepEqual(heard, [], 'and nobody is told that the data changed');

    // The same boot, but a person changes something before the save happens: one save, one move.
    const fake2 = makeFakeIndexedDB();
    fake2.records.set('core.db', { k: 'core.db', v: donor.oldShape }); // no `rev` field: an older version saved it
    const DB2 = await openOn(fake2);
    const fresh = DB2.localRev();
    assert.ok(fresh > 1, 'a record written before the counter existed reads as a number no save stored, never 0 (see db-sync-port-legacy.test.js)');
    addProject(DB2, 'P-NEW');
    await DB2.flushNow();
    assert.equal(DB2.localRev(), fresh + 1, 'the save holds a person\'s change as well as the upgrade, so it moves the counter (once)');
    assert.equal(fake2.commits.length, 1, 'in one save');
    assert.equal(storedRev(fake2), fresh + 1);
  });

  test('the in-memory fallback keeps the same counter and says it is memory only', async () => {
    const DB = await openInMemory();
    assert.equal(DB.isMemoryOnly(), true);
    assert.equal(DB.localRev(), 0);
    await DB.flushNow();
    assert.equal(DB.localRev(), 0, 'the first-run defaults do not move it here either');
    addProject(DB, 'P-1');
    addProject(DB, 'P-2');
    assert.equal(DB.hasUnsavedChanges(), true);
    await DB.flushNow();
    assert.equal(DB.localRev(), 1);
    assert.equal(DB.hasUnsavedChanges(), false);

    // The whole port works there too (two simulated devices in one process are built on this).
    const snap = await DB.snapshot();
    assert.equal(snap.rev, 1);
    assert.deepEqual(await codes(snap.bytes), ['P-1', 'P-2']);
    const { rev } = await DB.replaceDatabase(donor.other, { expectRev: 1, alsoSet: { 'sync:state': { base: 'x' } } });
    assert.equal(rev, 2);
    assert.deepEqual(liveCodes(DB), ['P-OTHER']);
    assert.deepEqual(await DB.syncStore.get('sync:state'), { base: 'x' });
  });

  test('in the demo sandbox the seeding is an ordinary write and moves the counter (device sync never runs there)', async () => {
    const DB = await openInMemory({ search: '?demo=1' });
    assert.equal(DB.localRev(), 0);
    assert.equal(await DB.seedSampleData(), true);
    await DB.flushNow();
    assert.equal(DB.localRev(), 1, 'one save holds the whole seed');
  });
});

describe('DB.onPersisted', () => {
  test('is called once after each save that moved the counter, with the new counter, and never for a failed save; a listener that throws breaks nothing', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    const heard = [];
    const unsavedWhenTold = [];
    DB.onPersisted(() => { throw new Error('a listener that throws'); });
    const stop = DB.onPersisted((rev) => { heard.push(rev); unsavedWhenTold.push(DB.hasUnsavedChanges()); });
    assert.equal(typeof stop, 'function');
    assert.throws(() => DB.onPersisted('not a function'), TypeError);

    const realError = console.error;
    const logged = [];
    console.error = (...a) => { logged.push(String(a[0])); };
    restoreGlobals.push(() => { console.error = realError; });

    await DB.flushNow(); // the first-run defaults: saved, counter not moved
    assert.deepEqual(heard, [], 'a save that did not move the counter is not announced');

    addProject(DB, 'P-1');
    assert.deepEqual(heard, [], 'nothing is announced before the save has reached the store');
    saveEvents.length = 0;
    await DB.flushNow();
    assert.deepEqual(heard, [1]);
    assert.deepEqual(unsavedWhenTold, [false], 'by the time a listener is told, the save is over');
    assert.equal(storedRev(fake), 1, 'and the change really is in the store');
    assert.deepEqual(saveEvents, ['saved'], 'the listener that threw did not turn the save into a failed one');
    assert.ok(logged.some((l) => l.includes('onPersisted')), 'the throw is reported, not swallowed silently');

    addProject(DB, 'P-2');
    fake.failOnce(writesKey('core.db'));
    await DB.flushNow();
    assert.deepEqual(heard, [1], 'a save that failed is not announced');
    await DB.flushNow();
    assert.deepEqual(heard, [1, 2], 'its retry is, once');

    stop();
    stop(); // removing twice is harmless
    addProject(DB, 'P-3');
    await DB.flushNow();
    assert.deepEqual(heard, [1, 2], 'a removed listener hears nothing more');
    assert.equal(DB.localRev(), 3);
  });
});

describe('DB.snapshot', () => {
  test('saves what is pending, and its bytes and counter describe the same state even when a person types while it runs', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    await DB.flushNow();
    await DB.saveUpload('scan.tif', new Blob(['pixels']));
    await DB.saveUpload('notes.txt', new Blob(['words']));
    await DB.saveUpload('stray.bin', new Blob(['stored, but no record refers to it']));

    addProject(DB, 'P-A');
    // The records that refer to two of them; one record refers to a file that is not stored here.
    for (const key of ['scan.tif', 'notes.txt', 'missing-here.pdf']) DB.run("INSERT INTO files (project_id, name, kind, path) VALUES (1, ?, 'upload', ?)", [key, key]);
    DB.run("INSERT INTO files (project_id, name, kind, path) VALUES (1, 'a link', 'link', 'https://example.org/x')");
    let release;
    fake.holdOnce(writesKey('core.db'), new Promise((r) => { release = r; }));
    const pending = DB.snapshot(); // starts the save of P-A, which is now held in the store
    await wait(20);
    addProject(DB, 'P-B'); // typed while that save is being written: not in its bytes
    release();
    const snap = await pending;

    assert.deepEqual(await codes(snap.bytes), ['P-A', 'P-B'], 'the snapshot holds what was typed while it ran: it did not return the first save\'s bytes');
    assert.equal(snap.rev, 2, 'two saves were needed, and the counter is the one of the second');
    assert.equal(snap.rev, DB.localRev());
    assert.equal(storedRev(fake), snap.rev, 'the store holds that counter');
    assert.deepEqual(Buffer.from(fake.value('core.db')), Buffer.from(snap.bytes), 'beside exactly those bytes');
    assert.equal(DB.hasUnsavedChanges(), false);
    assert.deepEqual(snap.uploads.slice().sort(), ['missing-here.pdf', 'notes.txt', 'scan.tif'],
      'the attachments the bytes refer to are listed by name: a stored file no record refers to is not, a referred-to file not stored here is, a link is not');
    assert.deepEqual(DB.referencedUploadNames(), ['missing-here.pdf', 'notes.txt', 'scan.tif'], 'DB.referencedUploadNames is the same list outside a snapshot (sorted)');
    assert.deepEqual((await DB.listUploadNames()).sort(), ['notes.txt', 'scan.tif', 'stray.bin'], 'DB.listUploadNames still lists what is stored on this device');

    // What is typed after the snapshot is in neither part of it, and moves the counter past it.
    addProject(DB, 'P-C');
    assert.deepEqual(await codes(snap.bytes), ['P-A', 'P-B']);
    await DB.flushNow();
    assert.equal(DB.localRev(), snap.rev + 1, 'so "has this device changed since that snapshot" is answered by the counter');

    // With nothing pending it writes nothing.
    const commitsBefore = fake.commits.length;
    const quiet = await DB.snapshot();
    assert.equal(fake.commits.length, commitsBefore);
    assert.equal(quiet.rev, 3);
    assert.deepEqual(await codes(quiet.bytes), ['P-A', 'P-B', 'P-C']);
  });

  test('lists attachments without loading them, and rejects instead of returning unsaved bytes when the save fails', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    await DB.flushNow();
    await DB.saveUpload('big.bin', new Blob(['x'.repeat(1000)]));
    addProject(DB, 'P-0');
    DB.run("INSERT INTO files (project_id, name, kind, path) VALUES (1, 'big.bin', 'upload', 'big.bin')");
    await DB.flushNow();

    // The fake notes every record whose value it hands out. Listing must hand out none.
    fake.reads.length = 0;
    const snap = await DB.snapshot();
    assert.deepEqual(snap.uploads, ['big.bin']);
    assert.deepEqual(await DB.listUploadNames(), ['big.bin'], 'DB.listUploadNames is the same listing, on its own');
    assert.deepEqual(fake.reads, [], 'neither read a single stored value: not an attachment, not the database');
    await DB.getUpload('big.bin');
    assert.deepEqual(fake.reads, ['uploads:big.bin'], '(a read of the attachment itself is noticed)');
    await DB.saveUpload('second.bin', new Blob(['y']));
    assert.deepEqual((await DB.listUploadNames()).sort(), ['big.bin', 'second.bin']);
    await DB.deleteUpload('second.bin');
    const mem = await openInMemory();
    await mem.saveUpload('in-memory.bin', new Blob(['z']));
    assert.deepEqual(await mem.listUploadNames(), ['in-memory.bin'], 'and on the in-memory fallback it lists attachments only, not the database or the counter');

    addProject(DB, 'P-1');
    fake.failOnce(writesKey('core.db'));
    await assert.rejects(DB.snapshot(), (e) => e.code === 'save-failed');
    assert.equal(DB.localRev(), 1, 'nothing was stored, and the counter says so');
    const later = await DB.snapshot(); // the store works again
    assert.equal(later.rev, 2);
    assert.deepEqual(await codes(later.bytes), ['P-0', 'P-1']);
  });
});

describe('DB.syncStore, backups and Clear All Data', () => {
  test('holds any storable value under a "sync:" key and refuses every other key', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    await DB.flushNow();

    assert.equal(await DB.syncStore.get('sync:state'), undefined);
    const state = { v: 1, base: 'k3f9x2ab', syncedRev: 4, nested: { list: [1, 2] } };
    await DB.syncStore.set('sync:state', state);
    state.base = 'changed after it was stored';
    assert.deepEqual(await DB.syncStore.get('sync:state'), { v: 1, base: 'k3f9x2ab', syncedRev: 4, nested: { list: [1, 2] } }, 'the store keeps a copy, not the object it was given');
    await DB.syncStore.set('sync:bytes', new Uint8Array([1, 2, 3]));
    assert.deepEqual(Array.from(await DB.syncStore.get('sync:bytes')), [1, 2, 3]);
    await DB.syncStore.del('sync:bytes');
    assert.equal(await DB.syncStore.get('sync:bytes'), undefined);

    for (const key of ['core.db', 'core.rev', 'uploads:x', 'auto-backup-dir-handle', 'sync', 'sync:', 'Sync:state', ' sync:state', '', null, undefined, 7]) {
      await assert.rejects(DB.syncStore.set(key, 1), (e) => e.code === 'bad-key', `set(${String(key)}) must be refused`);
      await assert.rejects(DB.syncStore.get(key), (e) => e.code === 'bad-key', `get(${String(key)}) must be refused`);
      await assert.rejects(DB.syncStore.del(key), (e) => e.code === 'bad-key', `del(${String(key)}) must be refused`);
    }
    await assert.rejects(DB.syncStore.set('sync:fn', () => 1), 'a value IndexedDB cannot store is refused');
    assert.ok(fake.value('core.db') instanceof Uint8Array, 'the database record was never touched through it');
    assert.equal(DB.localRev(), 0, 'and storing sync state is not a change to the data');

    // The same copy semantics on the in-memory fallback.
    const mem = await openInMemory();
    const obj = { a: 1 };
    await mem.syncStore.set('sync:state', obj);
    obj.a = 2;
    const read = await mem.syncStore.get('sync:state');
    assert.deepEqual(read, { a: 1 });
    read.a = 3;
    assert.deepEqual(await mem.syncStore.get('sync:state'), { a: 1 }, 'what is read back is a copy too');
  });

  test('a backup holds neither sync state nor the counter; restoring it and clearing all data leave sync state alone and move the counter', async () => {
    installFileReaderStub();
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.saveUpload('kept.txt', new Blob(['attached'], { type: 'text/plain' }));
    await DB.syncStore.set('sync:state', { base: 'SECRETBASE', syncedRev: 1 });
    await DB.syncStore.set('sync:key', { wrapped: 'SECRETKEY' });
    await DB.flushNow();
    assert.equal(DB.localRev(), 1);

    const backup = await DB.buildBackup();
    assert.deepEqual(Object.keys(backup).sort(), ['created', 'db', 'demo', 'kind', 'uploads', 'version'], 'a backup is the same six parts as before');
    assert.deepEqual(Object.keys(backup.uploads), ['kept.txt'], 'its attachments are the attachments, nothing else from the store');
    const text = JSON.stringify({ ...backup, db: null });
    assert.equal(/sync:|SECRETBASE|SECRETKEY|"rev"/.test(text), false, 'no sync state and no counter in the file');
    assert.equal(Buffer.from(backup.db).includes(Buffer.from('SECRETBASE')), false, 'nor inside the database bytes');

    // Restore it over a changed database.
    addProject(DB, 'P-LATER');
    await DB.saveUpload('extra.txt', new Blob(['not in the backup']));
    await DB.flushNow();
    assert.equal(DB.localRev(), 2);
    const heard = [];
    DB.onPersisted((rev) => heard.push(rev));
    const expected = await DB.inspectBackupCandidate(backup);
    const returned = await DB.restoreBackup(backup);
    assert.deepEqual(returned, expected, 'restoreBackup still returns the preview inspectBackupCandidate gives');
    assert.deepEqual(Object.keys(returned).sort(), ['counts', 'created', 'demo', 'newestBooking', 'version']);
    assert.deepEqual(liveCodes(DB), ['P-MINE']);
    assert.deepEqual(await uploadsOf(fake), { 'kept.txt': 'attached' }, 'a restore still replaces the whole attachment set');
    assert.equal(DB.localRev(), 3, 'a restore changes this device\'s data: the counter moves by one');
    assert.equal(storedRev(fake), 3);
    assert.deepEqual(heard, [3], 'and listeners are told');
    assert.deepEqual(fake.value('sync:state'), { base: 'SECRETBASE', syncedRev: 1 }, 'the sync state is not part of a backup and is not touched by a restore');
    assert.deepEqual(fake.value('sync:key'), { wrapped: 'SECRETKEY' });
    const restoreCommit = fake.commits.find((c) => c.some((w) => w.key === 'core.db' && w.record.rev === 3));
    assert.deepEqual(restoreCommit.map((w) => w.key), ['core.db'], 'the restore\'s own write is still one put of the database record');

    // Clear All Data.
    await DB.clearAllData();
    await DB.flushNow();
    assert.deepEqual(liveCodes(DB), []);
    assert.deepEqual(await uploadsOf(fake), {}, 'the attachments are gone with the data');
    assert.deepEqual(fake.value('sync:state'), { base: 'SECRETBASE', syncedRev: 1 }, 'Clear All Data leaves the sync state alone');
    assert.deepEqual(fake.value('sync:key'), { wrapped: 'SECRETKEY' });
    assert.equal(DB.localRev(), 4, 'and it is a change like any other');
  });

  test('restoreBackup and replaceDatabase share one body: the swap, the generation bump and the rollback are written once', () => {
    const src = readSource('db');
    const bodyOf = (name) => {
      const start = src.indexOf(`  async function ${name}(`);
      assert.ok(start !== -1, `${name} must exist`);
      const end = src.indexOf('\n  }\n', start);
      return src.slice(start, end);
    };
    for (const name of ['restoreBackup', 'replaceDatabase']) {
      const body = bodyOf(name);
      assert.ok(body.includes('swapInDatabase('), `${name} must hand over to the shared body`);
      // A person starts a restore and is told (assertWritable toasts); device sync's replace is refused silently.
      if (name === 'restoreBackup') assert.ok(body.includes('assertWritable()') && body.includes('refuse: assertWritable'), `${name} must refuse in a read-only tab, with its toast`);
      else assert.ok(body.includes('refuseIfReadOnly()') && body.includes('refuse: refuseIfReadOnly') && !body.includes('assertWritable'), `${name} must refuse in a read-only tab, silently`);
      for (const own of ['dbGeneration', 'migrate(', 'waitForSaveIdle', 'idbWriteDb', 'idbSet(', 'idbDelete(']) {
        assert.equal(body.includes(own), false, `${name} must not have its own copy of ${own}`);
      }
    }
    const shared = bodyOf('swapInDatabaseNow');
    assert.equal(src.split('dbGeneration++').length - 1, 2, 'the generation is bumped in two places only');
    assert.equal(shared.split('dbGeneration++').length - 1, 2, 'both in the shared body: the swap and its rollback');
    assert.equal(src.split('asUpgrade(migrate)').length - 1, 2, 'migrate() runs at boot and in the shared body, both times as the app\'s own upgrade');
    assert.equal(/[^.\w]migrate\(\);/.test(src), false, 'and never bare, where its writes would count as a person\'s');
  });
});

describe('DB.replaceDatabase', () => {
  test('replaces the database, moves the counter by one and stores the sync state in the same transaction', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.flushNow();
    await DB.syncStore.set('sync:state', { base: 'old', syncedRev: 0 });
    const heard = [];
    DB.onPersisted((rev) => heard.push(rev));
    const commitsBefore = fake.commits.length;

    const result = await DB.replaceDatabase(donor.other, {
      expectRev: 1,
      alsoSet: { 'sync:state': { base: 'tip', syncedRev: 2 }, 'sync:extra': [1, 2, 3] },
    });
    assert.deepEqual(result, { rev: 2 }, 'the counter after the replace: expectRev + 1, which is what the caller put in its sync state');
    assert.equal(DB.localRev(), 2);
    assert.deepEqual(liveCodes(DB), ['P-OTHER'], 'the live database is the received one');
    assert.deepEqual(heard, [2], 'listeners are told once');
    assert.equal(DB.hasUnsavedChanges(), false);

    const commit = fake.commits[commitsBefore];
    assert.deepEqual(commit.map((w) => `${w.type} ${w.key}`).sort(), ['put core.db', 'put sync:extra', 'put sync:state'], 'ONE transaction holds the database and both sync keys');
    assert.equal(commit.find((w) => w.key === 'core.db').record.rev, 2, 'and the counter, inside the database record');
    assert.deepEqual(await codes(commit.find((w) => w.key === 'core.db').record.v), ['P-OTHER']);
    assert.equal(fake.commits.length, commitsBefore + 1, 'nothing else was written');
    assert.deepEqual(await DB.syncStore.get('sync:state'), { base: 'tip', syncedRev: 2 });

    // The device works on from there: a reload reads the received database and its counter, and the next change moves it.
    const again = await openOn(fake);
    assert.equal(again.localRev(), 2);
    assert.deepEqual(liveCodes(again), ['P-OTHER']);
    addProject(again, 'P-AFTER');
    await again.flushNow();
    assert.equal(again.localRev(), 3);
    assert.deepEqual(await again.inspectBytes(fake.value('core.db')), { counts: { projects: 2, people: 0, instruments: 0, meetings: 0, milestones: 0 }, newestBooking: '' });
  });

  test('alsoSet may be a function of the counter the replace will store: called once, at once, and what it returns is checked before anything is touched', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.flushNow();
    await DB.syncStore.set('sync:state', { base: 'old', syncedRev: 1 });
    const before = await picture(DB, fake);
    let commits = fake.commits.length;
    const calls = [];

    // The caller cannot know the number beforehand: here it does not pass expectRev, and a change
    // is still unsaved, so the counter the replace stores is not "what localRev() says, plus one"
    // in any way the caller could have relied on without being told.
    const result = await DB.replaceDatabase(donor.other, {
      alsoSet: (rev) => {
        calls.push({ rev, liveAtCall: liveCodes(DB), localRevAtCall: DB.localRev() });
        return { 'sync:state': { base: 'tip', syncedRev: rev } };
      },
    });
    assert.equal(calls.length, 1, 'called exactly once');
    assert.equal(calls[0].rev, result.rev, 'with the counter the replace then stored and returned');
    assert.equal(result.rev, 2);
    assert.deepEqual(calls[0].liveAtCall, ['P-MINE'], 'and before the swap: the live database was still the old one');
    assert.equal(calls[0].localRevAtCall, 1);
    const commit = fake.commits[commits];
    assert.deepEqual(commit.map((w) => w.key).sort(), ['core.db', 'sync:state'], 'its result is stored in the same transaction as the database');
    assert.equal(commit.find((w) => w.key === 'core.db').record.rev, 2);
    assert.deepEqual(commit.find((w) => w.key === 'sync:state').record.v, { base: 'tip', syncedRev: 2 }, 'so the stored sync state names the very counter stored beside it');
    assert.equal(DB.localRev(), fake.value('sync:state').syncedRev, 'and "no local changes" is true the moment the replace is done');

    // From here on every call must be refused with nothing touched.
    const now = await picture(DB, fake);
    commits = fake.commits.length;
    let called = 0;
    const boom = new Error('the caller\'s own function failed');
    await assert.rejects(DB.replaceDatabase(donor.oldShape, { expectRev: 2, alsoSet: () => { throw boom; } }), (e) => e === boom, 'its own error comes back');
    await assert.rejects(DB.replaceDatabase(donor.oldShape, { expectRev: 2, alsoSet: () => ({ 'sync:state': 1, 'core.db': 2 }) }), (e) => e.code === 'bad-key');
    await assert.rejects(DB.replaceDatabase(donor.oldShape, { expectRev: 2, alsoSet: () => ({ 'uploads:x': 1 }) }), (e) => e.code === 'bad-key');
    await assert.rejects(DB.replaceDatabase(donor.oldShape, { expectRev: 2, alsoSet: async () => ({ 'sync:state': 1 }) }), (e) => e.code === 'bad-key', 'it must answer at once, not with a promise');
    await assert.rejects(DB.replaceDatabase(donor.oldShape, { expectRev: 2, alsoSet: () => null }), (e) => e.code === 'bad-key');
    await assert.rejects(DB.replaceDatabase(donor.oldShape, { expectRev: 2, alsoSet: () => ({ 'sync:state': () => 1 }) }), 'a value that cannot be stored');
    // It is not even asked when the replace is refused for another reason.
    await assert.rejects(DB.replaceDatabase(donor.oldShape, { expectRev: 1, alsoSet: () => { called++; return {}; } }), (e) => e.code === 'local-changed');
    await assert.rejects(DB.replaceDatabase(donor.foreign, { expectRev: 2, alsoSet: () => { called++; return {}; } }), (e) => e.code === 'bad-database');
    assert.equal(called, 0);
    assert.deepEqual(await picture(DB, fake), now, 'after every one of them the database, the counter, the sync state and the attachments are as they were');
    assert.equal(fake.commits.length, commits, 'and nothing was written');
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM pricing_tiers').c, 0, 'the refused database was never live (it would have been migrated)');
    assert.notDeepEqual(now, before);

    // An empty answer is allowed: the database is replaced and no sync key is written.
    assert.deepEqual(await DB.replaceDatabase(donor.other, { expectRev: 2, alsoSet: () => ({}) }), { rev: 3 });
    assert.deepEqual(fake.commits[fake.commits.length - 1].map((w) => w.key), ['core.db']);
  });

  test('a received database in an older shape is brought up to date as part of the replace: still one move, one announcement', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    await DB.flushNow();
    const heard = [];
    DB.onPersisted((rev) => heard.push(rev));

    const { rev } = await DB.replaceDatabase(donor.oldShape, { expectRev: 0 });
    assert.equal(rev, 1);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM pricing_tiers').c, 2, 'migrate() ran on the received database');
    assert.equal(await scalar(fake.value('core.db'), 'SELECT COUNT(*) FROM pricing_tiers'), 2, 'and what it wrote was stored by the replace itself');
    await DB.flushNow();
    await wait(450); // the save migrate()'s own write armed
    assert.equal(DB.localRev(), 1, 'the upgrade did not move the counter a second time');
    assert.equal(storedRev(fake), 1);
    assert.deepEqual(heard, [1]);
    assert.equal(DB.hasUnsavedChanges(), false);
  });

  test('with expectRev it refuses, touching nothing, when the counter has moved or a change is unsaved; the app\'s own unsaved upgrade does not count', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.flushNow();
    assert.equal(DB.localRev(), 1);
    const refused = (e) => e.code === 'local-changed';
    const options = (expectRev) => ({ expectRev, alsoSet: { 'sync:state': { base: 'tip' } }, uploadNames: [] });

    // 1. The counter is not the one the caller decided on.
    await DB.saveUpload('mine.txt', new Blob(['mine']));
    let before = await picture(DB, fake);
    const commitsBefore = fake.commits.length;
    await assert.rejects(DB.replaceDatabase(donor.other, options(0)), refused);
    assert.deepEqual(await picture(DB, fake), before);
    assert.equal(fake.commits.length, commitsBefore, 'not one write');

    // 2. A person changed something that is not saved yet. It is saved (it would have been anyway),
    //    which moves the counter, and the replace is refused: the change is not lost.
    addProject(DB, 'P-TYPED');
    await assert.rejects(DB.replaceDatabase(donor.other, options(1)), refused);
    assert.deepEqual(liveCodes(DB), ['P-MINE', 'P-TYPED']);
    assert.equal(DB.localRev(), 2, 'the typed change was saved and counted');
    assert.deepEqual(await codes(fake.value('core.db')), ['P-MINE', 'P-TYPED']);
    assert.equal(fake.records.has('sync:state'), false);
    assert.deepEqual(await uploadsOf(fake), { 'mine.txt': 'mine' });

    // 3. A change typed while the replace is already preparing (after its first, early check).
    const racing = DB.replaceDatabase(donor.other, options(2));
    addProject(DB, 'P-RACE');
    await assert.rejects(racing, refused);
    assert.deepEqual(liveCodes(DB), ['P-MINE', 'P-RACE', 'P-TYPED']);
    assert.equal(DB.localRev(), 3);

    // 4. A change that CANNOT be saved: the counter still equals expectRev, and it is refused all the same.
    addProject(DB, 'P-STUCK');
    fake.failOnce(writesKey('core.db'));
    await assert.rejects(DB.replaceDatabase(donor.other, options(3)), refused);
    assert.equal(DB.localRev(), 3, 'the counter did not move (the save failed)');
    assert.deepEqual(liveCodes(DB), ['P-MINE', 'P-RACE', 'P-STUCK', 'P-TYPED'], 'and the unsaved change is still there');
    assert.equal(fake.records.has('sync:state'), false);
    await DB.flushNow();
    assert.equal(DB.localRev(), 4);

    // 5. Only the app's own upgrade is unsaved: that is not a local change, and the replace goes through.
    const fake2 = makeFakeIndexedDB();
    fake2.records.set('core.db', { k: 'core.db', v: donor.oldShape, rev: 7 });
    const DB2 = await openOn(fake2);
    assert.equal(DB2.hasUnsavedChanges(), true);
    assert.deepEqual(await DB2.replaceDatabase(donor.other, { expectRev: 7 }), { rev: 8 });
    assert.deepEqual(liveCodes(DB2), ['P-OTHER']);
  });

  test('checks the bytes, the sync keys and its other arguments before anything is touched', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.saveUpload('mine.txt', new Blob(['mine']));
    await DB.syncStore.set('sync:state', { base: 'old' });
    await DB.flushNow();
    const before = await picture(DB, fake);
    const commitsBefore = fake.commits.length;
    const good = { uploadNames: [], addUploads: new Map([['new.txt', new Blob(['new'])]]), alsoSet: { 'sync:state': { base: 'tip' } } };
    const bad = (code) => (e) => e.code === code;

    // Bytes that are not this app's database.
    for (const bytes of [null, undefined, 'a string', new Uint8Array(0), [], new Uint8Array([1, 2, 3, 4, 5]), Buffer.from('not a database at all, just text'), donor.foreign]) {
      await assert.rejects(DB.replaceDatabase(bytes, good), bad('bad-database'));
    }
    await assert.rejects(DB.inspectBytes(donor.foreign), bad('bad-database'));
    await assert.rejects(DB.inspectBytes(null), bad('bad-database'));

    // A key that is not sync's own: even one, even beside good ones.
    for (const alsoSet of [{ 'core.db': new Uint8Array(1) }, { 'sync:state': 1, 'uploads:x': 2 }, { 'sync:state': 1, 'auto-backup-dir-handle': null }, { 'sync:': 1 }, ['sync:state'], 'sync:state']) {
      await assert.rejects(DB.replaceDatabase(donor.other, { ...good, alsoSet }), bad('bad-key'));
    }
    // A value that cannot be stored.
    await assert.rejects(DB.replaceDatabase(donor.other, { ...good, alsoSet: { 'sync:state': () => 1 } }));
    // Malformed arguments.
    await assert.rejects(DB.replaceDatabase(donor.other, { ...good, addUploads: { 'new.txt': new Blob(['new']) } }), TypeError);
    await assert.rejects(DB.replaceDatabase(donor.other, { ...good, addUploads: new Map([['', new Blob(['x'])]]) }), TypeError);
    await assert.rejects(DB.replaceDatabase(donor.other, { ...good, uploadNames: 'mine.txt' }), TypeError);
    await assert.rejects(DB.replaceDatabase(donor.other, { ...good, expectRev: '1' }), TypeError);

    assert.deepEqual(await picture(DB, fake), before, 'after every refusal: the database, the counter, the sync state and the attachments are as they were');
    assert.equal(fake.commits.length, commitsBefore, 'and nothing at all was written');

    // The same arguments with good bytes go through (and bytes may arrive in the usual other forms).
    assert.deepEqual(await DB.replaceDatabase(donor.other.buffer.slice(donor.other.byteOffset, donor.other.byteOffset + donor.other.byteLength), good), { rev: 2 });
    assert.deepEqual(await DB.replaceDatabase(Array.from(donor.other)), { rev: 3 }, 'with no options at all: nothing is deleted, nothing else is stored');
    assert.deepEqual(await uploadsOf(fake), { 'new.txt': 'new' });
  });

  test('attachments: those wanted and already stored are kept untouched, addUploads are written, the rest are deleted', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    await DB.flushNow();
    await DB.saveUpload('keep.txt', new Blob(['kept as it is']));
    await DB.saveUpload('drop-1.txt', new Blob(['gone']));
    await DB.saveUpload('drop-2.txt', new Blob(['gone too']));
    const keptRecord = fake.records.get('uploads:keep.txt');
    const commitsBefore = fake.commits.length;

    await DB.replaceDatabase(donor.other, {
      expectRev: 0,
      uploadNames: ['keep.txt', 'new.txt'],
      addUploads: new Map([['new.txt', new Blob(['fetched from the cloud'])]]),
    });
    assert.deepEqual(await uploadsOf(fake), { 'keep.txt': 'kept as it is', 'new.txt': 'fetched from the cloud' });
    const written = fake.commits.slice(commitsBefore).flat();
    assert.equal(written.some((w) => w.key === 'uploads:keep.txt'), false, 'the attachment that was already stored was not rewritten');
    assert.equal(fake.records.get('uploads:keep.txt'), keptRecord, 'it is the very record that was there');
    assert.deepEqual(written.filter((w) => w.type === 'delete').map((w) => w.key).sort(), ['uploads:drop-1.txt', 'uploads:drop-2.txt']);

    // A set is accepted as the list; a name only in addUploads counts as needed.
    await DB.replaceDatabase(donor.other, { uploadNames: new Set(['keep.txt']), addUploads: new Map([['also.txt', new Blob(['added'])]]) });
    assert.deepEqual(await uploadsOf(fake), { 'also.txt': 'added', 'keep.txt': 'kept as it is' });

    // No list at all: nothing is deleted.
    await DB.replaceDatabase(donor.other, { addUploads: new Map([['third.txt', new Blob(['3'])]]) });
    assert.deepEqual(Object.keys(await uploadsOf(fake)), ['also.txt', 'keep.txt', 'third.txt']);

    // An empty list: every attachment goes.
    await DB.replaceDatabase(donor.other, { uploadNames: [] });
    assert.deepEqual(await uploadsOf(fake), {});
    assert.equal(DB.localRev(), 4, 'four replaces, four moves');
  });

  test('a failure at any step leaves the database, the counter, the sync state and the attachments exactly as they were', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.saveUpload('a.txt', new Blob(['old-a']));
    await DB.saveUpload('b.txt', new Blob(['old-b']));
    await DB.syncStore.set('sync:state', { base: 'old', syncedRev: 1 });
    await DB.flushNow();
    const heard = [];
    DB.onPersisted((rev) => heard.push(rev));
    const before = await picture(DB, fake);
    assert.equal(before.localRev, 1);

    // One request that exercises every part: it overwrites a.txt, deletes b.txt, adds c.txt,
    // changes one sync key and creates another.
    const attempt = () => DB.replaceDatabase(donor.other, {
      expectRev: DB.localRev(),
      uploadNames: ['a.txt', 'c.txt'],
      addUploads: new Map([['a.txt', new Blob(['new-a'])], ['c.txt', new Blob(['new-c'])]]),
      // The function form: the sync state records the counter the replace will store.
      alsoSet: (rev) => ({ 'sync:state': { base: 'tip', syncedRev: rev }, 'sync:created': 'new' }),
    });
    const failure = /simulated (storage|read) failure/;
    const untouched = async (step) => {
      assert.deepEqual(await picture(DB, fake), before, `${step}: everything is as it was`);
      assert.deepEqual(heard, [], `${step}: nobody was told the data changed`);
      assert.equal(DB.row("SELECT COUNT(*) AS c FROM projects WHERE code = 'P-MINE'").c, 1, `${step}: the live database answers queries`);
    };

    // Step 1: reading the sync state that would be replaced fails. Nothing has been touched yet.
    let commits = fake.commits.length;
    fake.failReadOnce('sync:state');
    await assert.rejects(attempt(), failure);
    assert.equal(fake.commits.length, commits, 'step 1: nothing was written');
    await untouched('step 1');

    // Step 2: the write of the database (with its counter and the sync state) fails. It is one
    // transaction, so none of it is stored.
    fake.failOnce(writesKey('sync:created'));
    await assert.rejects(attempt(), failure);
    await wait(30); // the old database is saved again by the rollback itself; this path does not wait for that save
    await untouched('step 2');

    // Step 3: the database is stored, then deleting an attachment fails.
    fake.failOnce((writes) => writes.some((w) => w.type === 'delete' && w.key === 'uploads:b.txt'));
    await assert.rejects(attempt(), failure);
    await untouched('step 3');

    // Step 4: the database is stored, b.txt is deleted, a.txt is overwritten, then writing c.txt fails.
    fake.failOnce((writes) => writes.some((w) => w.type === 'put' && w.key === 'uploads:c.txt'));
    await assert.rejects(attempt(), failure);
    await untouched('step 4');

    // Step 5: the same, and the first attachment write fails.
    fake.failOnce((writes) => writes.some((w) => w.type === 'put' && w.key === 'uploads:a.txt'));
    await assert.rejects(attempt(), failure);
    await untouched('step 5');

    // After five failures the same request still goes through, and the device carries on.
    assert.deepEqual(await attempt(), { rev: 2 });
    assert.deepEqual(await picture(DB, fake), {
      localRev: 2,
      storedRev: 2,
      live: ['P-OTHER'],
      stored: ['P-OTHER'],
      syncKeys: [['sync:created', 'new'], ['sync:state', { base: 'tip', syncedRev: 2 }]],
      uploads: { 'a.txt': 'new-a', 'c.txt': 'new-c' },
      unsaved: false,
    });
    assert.deepEqual(heard, [2]);
  });

  test('a rollback keeps a change the person had not saved yet, stores it, and counts it', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.flushNow();
    await DB.syncStore.set('sync:state', { base: 'old' });
    const heard = [];
    DB.onPersisted((rev) => heard.push(rev));

    addProject(DB, 'P-UNSAVED'); // typed, still inside the autosave delay
    fake.failOnce((writes) => writes.some((w) => w.key === 'uploads:x.txt'));
    // No expectRev: the caller asked for the replace whatever this device holds (as Restore Backup does).
    await assert.rejects(DB.replaceDatabase(donor.other, {
      addUploads: new Map([['x.txt', new Blob(['x'])]]),
      alsoSet: { 'sync:state': { base: 'tip' } },
    }), /simulated storage failure/);

    assert.deepEqual(liveCodes(DB), ['P-MINE', 'P-UNSAVED'], 'the unsaved change is back with the database it belonged to');
    assert.deepEqual(await codes(fake.value('core.db')), ['P-MINE', 'P-UNSAVED'], 'and the rollback stored it');
    assert.equal(DB.localRev(), 2, 'under a counter that moved: it is a change by a person and must not look synced');
    assert.equal(storedRev(fake), 2);
    assert.deepEqual(heard, [2]);
    assert.deepEqual(fake.value('sync:state'), { base: 'old' }, 'the sync state is the old one again');
    assert.deepEqual(await uploadsOf(fake), {});
    assert.equal(DB.hasUnsavedChanges(), false);
    await wait(450);
    assert.equal(DB.localRev(), 2, 'no later save moves it again for the same change');
  });

  test('a rollback still counts a change whose save was in flight, and never confirmed, when the replace began', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    await DB.flushNow();
    assert.equal(DB.localRev(), 0);
    const heard = [];
    DB.onPersisted((rev) => heard.push(rev));

    // A person's change whose save the store accepts and then sits on.
    addProject(DB, 'P-TYPED');
    let release;
    fake.holdOnce(writesKey('core.db'), new Promise((r) => { release = r; }));
    const stuckSave = DB.flushNow();
    await wait(20);
    assert.equal(DB.hasUnsavedChanges(), true);

    // A replace with no expectRev (what Restore Backup does) waits for that save, gives up after its
    // bound and swaps anyway. Its own write then fails, so it is rolled back.
    fake.failOnce(writesKey('sync:mark'));
    const replacing = DB.replaceDatabase(donor.other, { alsoSet: { 'sync:mark': 1 } });
    replacing.catch(() => {});
    await wait(5400); // past the bound: the swap has happened, the replace's write is queued behind the stuck save
    assert.deepEqual(liveCodes(DB), ['P-OTHER'], 'the swap went ahead');
    release(); // the stuck save lands now, while the NEW database is live: it is never confirmed
    await assert.rejects(replacing, /simulated storage failure/);
    await stuckSave;
    await wait(50);

    assert.deepEqual(liveCodes(DB), ['P-TYPED'], 'the old database is back, with the change');
    assert.deepEqual(await codes(fake.value('core.db')), ['P-TYPED'], 'and it is stored');
    assert.equal(DB.localRev(), 1, 'under a moved counter: the save that took the change with it was never confirmed, so the rollback had to count it');
    assert.equal(storedRev(fake), 1);
    assert.deepEqual(heard, [1]);
    assert.equal(fake.records.has('sync:mark'), false);
    assert.equal(DB.hasUnsavedChanges(), false);
  });

  test('a write that times out is undone even if the store completes it afterwards', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.syncStore.set('sync:state', { base: 'old', syncedRev: 1 });
    await DB.flushNow();
    const before = await picture(DB, fake);

    // The store accepts the replace's write and then does not answer for longer than the bound.
    let release;
    fake.holdOnce(writesKey('sync:created'), new Promise((r) => { release = r; }));
    const startedAt = Date.now();
    await assert.rejects(
      DB.replaceDatabase(donor.other, { expectRev: 1, alsoSet: { 'sync:state': { base: 'tip', syncedRev: 2 }, 'sync:created': 'new' } }),
      (e) => e.dbSaveTimedOut === true,
    );
    assert.ok(Date.now() - startedAt < 9000, 'it gives up within a bound instead of hanging');
    assert.deepEqual(liveCodes(DB), ['P-MINE'], 'the live database is the old one again');
    assert.equal(DB.localRev(), 1);

    // The store wakes up: the timed-out write lands after all, carrying the NEW database and the
    // NEW sync state. The save of the old database that was queued behind it must land after it.
    // Nothing here saves on the test's behalf: the rollback queued that save itself.
    release();
    await wait(50);
    assert.deepEqual(await picture(DB, fake), before, 'the store ends up exactly as memory is: old database, old counter, old sync state');
    const order = fake.commits.slice(-2).map((c) => c.find((w) => w.key === 'core.db').record.rev);
    assert.deepEqual(order, [2, 1], 'the late write did land (counter 2), and was then put right (counter 1)');
  });
});
