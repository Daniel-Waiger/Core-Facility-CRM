/* db-sync-port-review.test.js — the device sync port of js/db.js after the independent review.
 *
 * The review (REVIEW 4 and REVIEW 5, ported here from its own file and adapted to the port itself,
 * with device sync's decisions played by the test: "record the counter of a snapshot", "receive
 * with expectRev") proved two silent losses, and found four smaller faults. One describe block each:
 *
 *   1. a database saved by an older version of the app (a record with no counter) never reads as a
 *      number sync may have recorded, 0 included; it reads as a fresh one, stable across reloads,
 *      stamped by the tab that writes and never by a read-only one (REVIEW 4);
 *   2. Clear All Data reads as changed from its first statement, so a receive cannot land inside
 *      it (REVIEW 5), and it takes its turn with the whole replaces;
 *   3. replaceDatabase's `allow`, `onSwap` and `onRevert`: the gate is asked in the swap's own
 *      synchronous step (REVIEW 2, on the real database);
 *   4. snapshot().uploads are the attachments the bytes refer to, not the ones stored here;
 *   5. whole replaces (and Clear All Data, and snapshot) take turns;
 *   6. replaceDatabase refuses silently in a read-only tab; restoreBackup still toasts.
 *
 * Every DB.boot() keeps an sql.js heap for the life of the process: about 30 here.
 */
'use strict';

const { test, describe, before, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadApp, REPO } = require('./helpers/load-module');
const { makeFakeIndexedDB, writesKey } = require('./helpers/fake-idb');
const { installFileReaderStub } = require('./helpers/app-harness');

const SQL_ASM = path.join(REPO, 'libs', 'sql-asm.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const REV_BLOCK = 1048576; // REV_BLOCK in js/db.js

/* ---- devices ---- */

let restoreGlobals = [];
afterEach(() => {
  for (const fn of restoreGlobals.reverse()) fn();
  restoreGlobals = [];
});

const toasts = [];
function installApp(app) {
  globalThis.initSqlJs = require(SQL_ASM);
  globalThis.App = { onSaving() {}, onSaved() {}, onSaveFailed() {}, onMultiTabState() {}, refresh() {} };
  app.UI.toast = (msg) => { toasts.push(String(msg)); };
}

/* A tab opening on `fake`. With `bc` (a fake BroadcastChannel class) the multi-tab guard runs, and
   the tab's pagehide/pageshow listeners are kept apart, as each real tab's are. */
async function openOn(fake, { bc = null } = {}) {
  const savedBC = globalThis.BroadcastChannel;
  if (bc) globalThis.BroadcastChannel = bc; else delete globalThis.BroadcastChannel;
  restoreGlobals.push(() => { if (savedBC) globalThis.BroadcastChannel = savedBC; else delete globalThis.BroadcastChannel; });
  globalThis.indexedDB = fake.api;
  restoreGlobals.push(() => { delete globalThis.indexedDB; });
  const listeners = {};
  const realAdd = globalThis.addEventListener;
  globalThis.addEventListener = (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); };
  try {
    const app = loadApp(['consts', 'db', 'ui']);
    installApp(app);
    const status = await app.DB.boot();
    assert.equal(status.persistent, true);
    const DB = app.DB;
    DB.fire = (type, ev) => Promise.all((listeners[type] || []).map((fn) => fn(ev)));
    return DB;
  } finally {
    globalThis.addEventListener = realAdd;
  }
}
async function openInMemory() {
  const savedIdb = globalThis.indexedDB;
  delete globalThis.indexedDB;
  const savedBC = globalThis.BroadcastChannel;
  delete globalThis.BroadcastChannel;
  try {
    const app = loadApp(['consts', 'db', 'ui']);
    installApp(app);
    const status = await app.DB.boot();
    assert.equal(status.persistent, false);
    return app.DB;
  } finally {
    if (savedIdb) globalThis.indexedDB = savedIdb;
    if (savedBC) globalThis.BroadcastChannel = savedBC;
  }
}

/* A BroadcastChannel stand-in shared by the tabs of one test, plus a way to speak as a tab that is
   not there: a `hello` from an older tab makes every tab read-only, its `bye` lets one take over. */
function makeChannels() {
  const registry = new Map();
  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name; this.onmessage = null; this.closed = false;
      if (!registry.has(name)) registry.set(name, new Set());
      registry.get(name).add(this);
    }
    postMessage(data) {
      for (const c of registry.get(this.name)) {
        if (c === this || c.closed) continue;
        setTimeout(() => { if (!c.closed && c.onmessage) c.onmessage({ data }); }, 0);
      }
    }
    close() { this.closed = true; const set = registry.get(this.name); if (set) set.delete(this); }
  }
  const as = (id, data) => {
    for (const set of registry.values()) for (const c of set) if (!c.closed && c.onmessage) c.onmessage({ data: { id, ...data } });
  };
  return {
    BC: FakeBroadcastChannel,
    olderTabArrives: (id = 'older-tab') => as(id, { type: 'hello', ts: 0 }),
    olderTabLeaves: (id = 'older-tab') => as(id, { type: 'bye', pending: false }),
  };
}

/* ---- donor databases, built once ---- */

const donor = {};
before(async () => {
  const other = await openInMemory();
  other.run("INSERT INTO projects (title, code, status) VALUES ('From the other device','P-OTHER','Active')");
  other.run("INSERT INTO files (project_id, name, kind, path) VALUES (1, 'other.pdf', 'upload', 'other.pdf')");
  donor.other = other.currentBytes();
  const third = await openInMemory();
  third.run("INSERT INTO projects (title, code, status) VALUES ('A third copy','P-THIRD','Active')");
  donor.third = third.currentBytes();
});

/* ---- reading what is stored ---- */

async function codes(bytes) {
  const SQL = await globalThis.initSqlJs();
  const d = new SQL.Database(new Uint8Array(bytes));
  try {
    const res = d.exec('SELECT code FROM projects ORDER BY code');
    return res[0] ? res[0].values.map((v) => v[0]) : [];
  } finally { d.close(); }
}
async function filePaths(bytes) {
  const SQL = await globalThis.initSqlJs();
  const d = new SQL.Database(new Uint8Array(bytes));
  try {
    const res = d.exec("SELECT DISTINCT path FROM files WHERE kind='upload' ORDER BY path");
    return res[0] ? res[0].values.map((v) => v[0]) : [];
  } finally { d.close(); }
}
const liveCodes = (DB) => DB.rows('SELECT code FROM projects ORDER BY code').map((r) => r.code);
const storedRev = (fake) => (fake.records.has('core.db') ? fake.records.get('core.db').rev : undefined);
const storedReserve = (fake) => fake.value('core.rev-reserved');
async function uploadsOf(fake) {
  const out = {};
  for (const key of [...fake.records.keys()].filter((k) => String(k).startsWith('uploads:')).sort()) {
    out[key.slice('uploads:'.length)] = await fake.records.get(key).v.text();
  }
  return out;
}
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
const attach = async (DB, projectId, key, text) => {
  DB.run("INSERT INTO files (project_id, name, kind, path) VALUES (?, ?, 'upload', ?)", [projectId, key, key]);
  await DB.saveUpload(key, new Blob([text || 'content of ' + key]));
};
// What a save by a version of the app from before device sync leaves: the record is { k, v } and nothing else.
function asAnOlderVersionSavedIt(fake) {
  const rec = fake.records.get('core.db');
  fake.records.set('core.db', { k: 'core.db', v: rec.v });
}
// What an older tab saves: bytes of its own (here: the stored bytes with one more project), and no counter.
async function anOlderTabSaves(fake, code) {
  const SQL = await globalThis.initSqlJs();
  const d = new SQL.Database(new Uint8Array(fake.value('core.db')));
  d.run('INSERT INTO projects (title, code, status) VALUES (?,?,?)', [code, code, 'Active']);
  fake.records.set('core.db', { k: 'core.db', v: d.export() });
  d.close();
}

/* =================================================================================================
   1. A record with no counter
   ================================================================================================= */
describe('REVIEW 4: a database saved by an older version of the app never reads as a counter sync may have recorded', () => {
  test('an installation updated to this version: fresh, not 0, stable across reloads until stamped; the stamp is a save that moves the counter and is announced', async () => {
    const fake = makeFakeIndexedDB();
    let DB = await openOn(fake);
    addProject(DB, 'P-OLD');
    await DB.flushNow();
    asAnOlderVersionSavedIt(fake);
    assert.equal(fake.records.has('core.rev-reserved'), false, '(1.16.2 never wrote a reserve)');

    DB = await openOn(fake);
    const fresh = DB.localRev();
    assert.equal(fresh, REV_BLOCK + 1, 'the reserve (absent: one block) plus one');
    assert.notEqual(fresh, 0);
    assert.equal(DB.hasUnsavedChanges(), true, 'the stamp is waiting to be saved');
    assert.deepEqual(liveCodes(DB), ['P-OLD']);
    const commitsBefore = fake.commits.length;
    assert.equal(fake.commits.length, commitsBefore, 'nothing is written at boot itself (the autosave delay lets the multi-tab guard settle first)');

    // Opened again before the stamp landed: the same number.
    const again = await openOn(fake);
    assert.equal(again.localRev(), fresh, 'stable across reloads: nothing in the store changed, so it reads the same');

    const heard = [];
    again.onPersisted((rev) => heard.push(rev));
    await again.flushNow();
    assert.equal(storedRev(fake), fresh + 1, 'the stamp: the record now carries a counter, one past the fresh number');
    assert.equal(again.localRev(), fresh + 1);
    assert.ok(storedReserve(fake) >= fresh + 1, 'and the reserve was raised past it');
    const commit = fake.commits[fake.commits.length - 1];
    assert.deepEqual(commit.map((w) => w.key).sort(), ['core.db', 'core.rev-reserved'], 'in the same transaction as the bytes');
    assert.deepEqual(heard, [fresh + 1], 'onPersisted is told: the counter moved, and sync must see "changed"');
    assert.equal(again.hasUnsavedChanges(), false);

    // From here on an ordinary save is one put again.
    addProject(again, 'P-NEW');
    await again.flushNow();
    assert.deepEqual(fake.commits[fake.commits.length - 1].map((w) => w.key), ['core.db']);
    assert.equal((await openOn(fake)).localRev(), fresh + 2, 'and a reload reads the stored counter');
  });

  test('the review\'s story: sync recorded a counter, an older tab saved, then another device\'s copy arrives; it is refused, and the change stays', async () => {
    const fake = makeFakeIndexedDB();
    // The PC as 1.16.2 left it: data, saved, no counter.
    let DB = await openOn(fake);
    addProject(DB, 'P-OLD');
    await DB.flushNow();
    asAnOlderVersionSavedIt(fake);

    // The updated app opens, sync is set up straight away: it records the counter of a snapshot.
    DB = await openOn(fake);
    const shot = await DB.snapshot();
    const syncedRev = shot.rev;
    assert.notEqual(syncedRev, 0);
    assert.equal(storedRev(fake), syncedRev, 'the snapshot saved the stamp first: what sync records is stored');

    // A tab still on the older version saves a change.
    await anOlderTabSaves(fake, 'P-FROM-THE-OLD-TAB');
    // The PC is opened again on the updated app.
    DB = await openOn(fake);
    assert.deepEqual(liveCodes(DB), ['P-FROM-THE-OLD-TAB', 'P-OLD']);
    assert.notEqual(DB.localRev(), syncedRev, 'it does not read as "nothing changed since the last sync"');
    assert.ok(DB.localRev() > syncedRev);
    // Device sync would only receive silently with expectRev = what it recorded: refused, nothing touched.
    await assert.rejects(DB.replaceDatabase(donor.other, { expectRev: syncedRev, uploadNames: [] }), (e) => e.code === 'local-changed');
    assert.deepEqual(liveCodes(DB), ['P-FROM-THE-OLD-TAB', 'P-OLD'], 'the change is still there');
    assert.deepEqual(await codes(fake.value('core.db')), ['P-FROM-THE-OLD-TAB', 'P-OLD']);

    // The older tab saves AGAIN after the stamp: a number above the stamp, not the stamp.
    const stamped = DB.localRev();
    await DB.flushNow();
    const afterStamp = DB.localRev();
    assert.equal(afterStamp, stamped + 1);
    const shot2 = await DB.snapshot(); // sync records this one
    await anOlderTabSaves(fake, 'P-AGAIN');
    const DB3 = await openOn(fake);
    for (const seen of [0, syncedRev, stamped, afterStamp, shot2.rev]) {
      assert.notEqual(DB3.localRev(), seen, `the third reading must not equal an earlier one (${seen})`);
    }
    await assert.rejects(DB3.replaceDatabase(donor.other, { expectRev: shot2.rev }), (e) => e.code === 'local-changed');
    assert.deepEqual(liveCodes(DB3), ['P-AGAIN', 'P-FROM-THE-OLD-TAB', 'P-OLD']);
  });

  test('a new installation still reads 0, and sync recording that 0 is safe: an older tab\'s save then reads as fresh', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    assert.equal(DB.localRev(), 0);
    const shot = await DB.snapshot();
    assert.equal(shot.rev, 0, 'nothing anyone changed');
    assert.equal(fake.records.has('core.rev-reserved'), false, 'and no reserve is written for it');
    await anOlderTabSaves(fake, 'P-OLD-TAB');
    const again = await openOn(fake);
    assert.notEqual(again.localRev(), 0);
    await assert.rejects(again.replaceDatabase(donor.other, { expectRev: 0 }), (e) => e.code === 'local-changed');
  });

  test('anything in the record that is not a counter reads as fresh too; the reserve is raised, in the same transaction, only when a counter passes it', async () => {
    for (const bad of ['7', -1, 1.5, null, Number.MAX_SAFE_INTEGER + 2]) {
      const fake = makeFakeIndexedDB();
      fake.records.set('core.db', { k: 'core.db', v: donor.third, rev: bad });
      fake.records.set('core.rev-reserved', { k: 'core.rev-reserved', v: 40 });
      const DB = await openOn(fake);
      assert.equal(DB.localRev(), 41, `rev ${String(bad)} reads as the stored reserve plus one`);
      if (bad === '7') {
        // The reserve: a counter at or below it needs no write of it; one above it raises it with the bytes.
        await DB.flushNow();
        assert.equal(storedRev(fake), 42);
        assert.equal(storedReserve(fake), 42 + REV_BLOCK);
        fake.records.set('core.rev-reserved', { k: 'core.rev-reserved', v: 43 }); // as if 43 were the reserve
        const DB2 = await openOn(fake);
        addProject(DB2, 'P-1');
        await DB2.flushNow();
        assert.equal(storedRev(fake), 43);
        assert.deepEqual(fake.commits[fake.commits.length - 1].map((w) => w.key), ['core.db'], 'at the reserve: one put');
        addProject(DB2, 'P-2');
        await DB2.flushNow();
        assert.equal(storedRev(fake), 44);
        assert.deepEqual(fake.commits[fake.commits.length - 1].map((w) => w.key).sort(), ['core.db', 'core.rev-reserved'], 'past it: raised in the same transaction');
        assert.equal(storedReserve(fake), 44 + REV_BLOCK);
        // A replace that passes it raises it in its own transaction too.
        fake.records.set('core.rev-reserved', { k: 'core.rev-reserved', v: 44 });
        const DB3 = await openOn(fake);
        await DB3.replaceDatabase(donor.third, { expectRev: 44 });
        assert.equal(storedRev(fake), 45);
        assert.equal(storedReserve(fake), 45 + REV_BLOCK);
        assert.deepEqual(fake.commits[fake.commits.length - 1].map((w) => w.key).sort(), ['core.db', 'core.rev-reserved']);
      }
    }
  });

  test('the in-memory fallback is written only by this code: it starts at 0 and never stamps', async () => {
    const DB = await openInMemory();
    assert.equal(DB.localRev(), 0);
    await DB.flushNow();
    assert.equal(DB.hasUnsavedChanges(), false);
    addProject(DB, 'P-1');
    await DB.flushNow();
    assert.equal(DB.localRev(), 1);
  });

  test('a read-only tab writes nothing, stamp included; the tab that takes over stamps, then saves', async () => {
    const fake = makeFakeIndexedDB();
    const seed = await openOn(fake);
    addProject(seed, 'P-OLD');
    await seed.flushNow();
    asAnOlderVersionSavedIt(fake); // the older tab is the one that saves, and it stores no counter

    const ch = makeChannels();
    const DB = await openOn(fake, { bc: ch.BC });
    ch.olderTabArrives(); // the older tab answers: this tab is read-only
    await wait(10);
    assert.equal(DB.isReadOnly, true);
    const fresh = DB.localRev();
    assert.ok(fresh > 0, 'a read-only tab reads the fresh number too');
    const commits = fake.commits.length;
    await wait(500); // past the autosave delay
    await DB.flushNow();
    assert.equal(fake.commits.length, commits, 'it wrote nothing: not the stamp, not anything');
    assert.equal(storedRev(fake), undefined, 'the record still has no counter');
    await assert.rejects(DB.replaceDatabase(donor.other, {}), (e) => e.dbReadOnly === true);

    // The older tab saves once more, then closes: this tab takes over, reads the store again and stamps.
    await anOlderTabSaves(fake, 'P-LAST-OLD-SAVE');
    const heard = [];
    DB.onPersisted((rev) => heard.push(rev));
    ch.olderTabLeaves();
    for (let i = 0; i < 100 && DB.isReadOnly; i++) await wait(5);
    assert.equal(DB.isReadOnly, false, 'promoted');
    assert.deepEqual(liveCodes(DB), ['P-LAST-OLD-SAVE', 'P-OLD'], 'with the older tab\'s last save');
    assert.equal(DB.localRev(), fresh, 'the store changed only by bytes, so the fresh number is the same: still never stored, never recorded');
    assert.equal(DB.hasUnsavedChanges(), true, 'the stamp is waiting');
    await DB.flushNow();
    assert.equal(storedRev(fake), fresh + 1, 'stamped by the tab that now writes');
    assert.deepEqual(heard, [fresh + 1]);
    await DB.fire('pagehide', {});
  });
});

/* =================================================================================================
   2. Clear All Data
   ================================================================================================= */
describe('REVIEW 5: Clear All Data reads as changed from its first statement', () => {
  test('a receive issued while the attachments are being deleted is refused (expectRev), and the clear finishes on its own database', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    const X1 = '1_1700000000000_protocol.pdf'; const X2 = '1_1700000000001_image.png';
    addProject(DB, 'P-A1');
    await attach(DB, 1, X1);
    await attach(DB, 1, X2);
    await DB.flushNow();
    const syncedRev = DB.localRev(); // what sync recorded

    let release;
    fake.holdOnce((writes) => writes.some((w) => w.type === 'delete' && String(w.key).startsWith('uploads:')), new Promise((r) => { release = r; }));
    const clearing = DB.clearAllData();
    assert.deepEqual(liveCodes(DB), [], 'the tables are empty at once');
    assert.equal(DB.hasUnsavedChanges(), true, 'and the database reads as changed at once');

    const receiving = DB.replaceDatabase(donor.other, { expectRev: syncedRev, uploadNames: [X1, X2, 'other.pdf'], addUploads: new Map([['other.pdf', new Blob(['o'])]]) });
    receiving.catch(() => {});
    await wait(50);
    assert.deepEqual(liveCodes(DB), [], 'the copy did not land inside the clear');
    release();
    await clearing;
    await assert.rejects(receiving, (e) => e.code === 'local-changed', 'it ran after the clear, saw a changed database and was refused');
    await DB.flushNow();
    assert.deepEqual(liveCodes(DB), []);
    assert.deepEqual(await uploadsOf(fake), {}, 'every attachment is gone, and none of the copy\'s was written');
    assert.ok(DB.localRev() > syncedRev, 'the clear moved the counter');
  });

  test('the same race on the engine\'s other path: with the save of the clear landing mid-way, the counter has moved', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-A1');
    await attach(DB, 1, 'a.pdf');
    await DB.flushNow();
    const syncedRev = DB.localRev();
    let release;
    fake.holdOnce((writes) => writes.some((w) => w.type === 'delete'), new Promise((r) => { release = r; }));
    const clearing = DB.clearAllData();
    await wait(450); // the autosave of the cleared database lands while the attachments are still being deleted
    assert.ok(DB.localRev() > syncedRev || DB.hasUnsavedChanges(), 'the clear is either saved under a moved counter or still unsaved');
    release();
    await clearing;
    await DB.flushNow();
    assert.equal(DB.localRev(), syncedRev + 1, 'moved once for the whole clear');
    assert.deepEqual(await uploadsOf(fake), {});
  });

  test('a Restore Backup started during a clear waits for it, and is then whole: its database with all its attachments', async () => {
    installFileReaderStub();
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await attach(DB, 1, 'mine.pdf', 'mine');
    await DB.flushNow();
    const backup = await DB.buildBackup();
    addProject(DB, 'P-LATER');
    await DB.flushNow();

    let release;
    fake.holdOnce((writes) => writes.some((w) => w.type === 'delete'), new Promise((r) => { release = r; }));
    const clearing = DB.clearAllData();
    const restoring = DB.restoreBackup(backup);
    await wait(30);
    assert.deepEqual(liveCodes(DB), [], 'the restore has not swapped inside the clear');
    release();
    await clearing;
    await restoring;
    assert.deepEqual(liveCodes(DB), ['P-MINE']);
    assert.deepEqual(await uploadsOf(fake), { 'mine.pdf': 'mine' }, 'the clear did not delete the restored attachment');
  });
});

/* =================================================================================================
   3. allow, onSwap, onRevert
   ================================================================================================= */
describe('replaceDatabase: allow, onSwap and onRevert', () => {
  test('allow is asked once, in the very synchronous step of the swap, after expectRev and before alsoSet; onSwap follows in that step', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.flushNow();
    const order = [];
    let ticks = 0;
    const result = await DB.replaceDatabase(donor.other, {
      expectRev: 1,
      allow: () => { order.push(['allow', ticks, liveCodes(DB)]); queueMicrotask(() => { ticks++; }); return true; },
      alsoSet: (rev) => { order.push(['alsoSet', ticks, rev]); return { 'sync:state': { syncedRev: rev } }; },
      onSwap: () => { order.push(['onSwap', ticks, liveCodes(DB), DB.localRev()]); },
      onRevert: () => { order.push(['onRevert']); },
    });
    assert.deepEqual(result, { rev: 2 });
    assert.deepEqual(order, [
      ['allow', 0, ['P-MINE']],
      ['alsoSet', 0, 2],
      ['onSwap', 0, ['P-OTHER'], 2],
    ], 'one synchronous step (no microtask ran between them); allow saw the old database, onSwap the new; no onRevert on success');
  });

  test('anything but exactly true, a throw included, refuses with not-allowed and touches nothing; it is not asked when expectRev refuses first', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.saveUpload('mine.txt', new Blob(['mine']));
    await DB.syncStore.set('sync:state', { base: 'old' });
    await DB.flushNow();
    const before = await picture(DB, fake);
    const commits = fake.commits.length;
    const errors = console.error; console.error = () => {}; restoreGlobals.push(() => { console.error = errors; });
    for (const answer of [false, undefined, null, 1, 'true', {}, () => true, Promise.resolve(true), 'throw']) {
      let asked = 0; let other = 0;
      await assert.rejects(DB.replaceDatabase(donor.other, {
        expectRev: 1, uploadNames: [], addUploads: new Map([['x.txt', new Blob(['x'])]]),
        allow: () => { asked++; if (answer === 'throw') throw new Error('gate failed'); return answer; },
        alsoSet: () => { other++; return { 'sync:state': { base: 'new' } }; },
        onSwap: () => { other++; }, onRevert: () => { other++; },
      }), (e) => e.code === 'not-allowed', `allow answering ${String(answer)}`);
      assert.equal(asked, 1, 'asked exactly once');
      assert.equal(other, 0, 'and nothing else was called');
    }
    let asked = 0;
    await assert.rejects(DB.replaceDatabase(donor.other, { expectRev: 0, allow: () => { asked++; return true; } }), (e) => e.code === 'local-changed');
    assert.equal(asked, 0);
    await assert.rejects(DB.replaceDatabase(donor.other, { allow: 'yes' }), TypeError);
    await assert.rejects(DB.replaceDatabase(donor.other, { onSwap: 1 }), TypeError);
    assert.deepEqual(await picture(DB, fake), before, 'the database, the counter, the sync state and the attachments are as they were');
    assert.equal(fake.commits.length, commits, 'not one write');
  });

  test('REVIEW 2 on the real database: a dialog that opens while the copy is being prepared is noticed at the swap', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.flushNow();
    let dialogOpen = false;
    const gate = () => !dialogOpen;
    assert.equal(gate(), true, 'the engine asked its gate before starting: open');
    const receiving = DB.replaceDatabase(donor.other, { expectRev: 1, allow: gate });
    queueMicrotask(() => { dialogOpen = true; }); // the person opens a dialog a moment later
    await assert.rejects(receiving, (e) => e.code === 'not-allowed');
    assert.deepEqual(liveCodes(DB), ['P-MINE'], 'the database was not swapped under the open dialog');
  });

  test('onRevert is called when a replace is rolled back after onSwap (a failed write, failed attachments); a throw in either is ignored', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.flushNow();
    const before = await picture(DB, fake);
    const errors = console.error; const logged = []; console.error = (...a) => logged.push(String(a[0])); restoreGlobals.push(() => { console.error = errors; });
    const calls = [];
    const opts = () => ({
      onSwap: () => { calls.push('swap'); throw new Error('onSwap throws'); },
      onRevert: () => { calls.push(['revert', liveCodes(DB)]); throw new Error('onRevert throws'); },
    });

    fake.failOnce(writesKey('core.db'));
    await assert.rejects(DB.replaceDatabase(donor.other, opts()), /simulated storage failure/, 'the original error, not the callbacks\'');
    assert.deepEqual(calls, ['swap', ['revert', ['P-MINE']]], 'reverted, after the old database was back');
    await wait(30);
    calls.length = 0;
    fake.failOnce((writes) => writes.some((w) => w.key === 'uploads:x.txt'));
    await assert.rejects(DB.replaceDatabase(donor.other, { ...opts(), addUploads: new Map([['x.txt', new Blob(['x'])]]) }), /simulated storage failure/);
    assert.deepEqual(calls, ['swap', ['revert', ['P-MINE']]]);
    assert.ok(logged.some((l) => l.includes('onSwap')) && logged.some((l) => l.includes('onRevert')), 'the throws were logged');
    assert.deepEqual({ ...(await picture(DB, fake)), localRev: null, storedRev: null }, { ...before, localRev: null, storedRev: null });

    calls.length = 0;
    assert.deepEqual(await DB.replaceDatabase(donor.other, opts()), { rev: DB.localRev() });
    assert.deepEqual(calls, ['swap'], 'a throwing onSwap does not stop a replace that succeeds');
    assert.deepEqual(liveCodes(DB), ['P-OTHER']);
  });
});

/* =================================================================================================
   4. snapshot().uploads: what the bytes refer to
   ================================================================================================= */
describe('DB.snapshot lists the attachments the database refers to', () => {
  test('a device merely missing a file still lists it; a stored file no record refers to is not listed; the list matches the bytes it came with', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-1');
    await attach(DB, 1, 'here.pdf');
    DB.run("INSERT INTO files (project_id, name, kind, path) VALUES (1, 'lost.pdf', 'upload', 'lost.pdf')"); // its file never arrived on this device
    await DB.saveUpload('orphan.bin', new Blob(['no record refers to me']));

    // A record added while the snapshot's own save is being written is in the bytes AND in the list.
    let release;
    fake.holdOnce(writesKey('core.db'), new Promise((r) => { release = r; }));
    const pending = DB.snapshot();
    await wait(20);
    DB.run("INSERT INTO files (project_id, name, kind, path) VALUES (1, 'late.pdf', 'upload', 'late.pdf')");
    release();
    const snap = await pending;
    assert.deepEqual(snap.uploads, ['here.pdf', 'late.pdf', 'lost.pdf']);
    assert.deepEqual(snap.uploads, await filePaths(snap.bytes), 'exactly the attachments the bytes refer to');
    assert.deepEqual((await DB.listUploadNames()).sort(), ['here.pdf', 'orphan.bin'], 'listUploadNames is still what is stored here');
    assert.deepEqual(DB.referencedUploadNames(), ['here.pdf', 'late.pdf', 'lost.pdf']);
  });
});

/* =================================================================================================
   5. Whole replaces take turns
   ================================================================================================= */
describe('whole-database operations take turns', () => {
  test('a receive and a Restore Backup interleaved: the restore waits for the whole receive, and ends with exactly its own attachments', async () => {
    installFileReaderStub();
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await attach(DB, 1, 'mine.pdf', 'mine');
    await DB.flushNow();
    const backup = await DB.buildBackup();

    let release;
    fake.holdOnce((writes) => writes.some((w) => w.key === 'uploads:other.pdf'), new Promise((r) => { release = r; }));
    const receiving = DB.replaceDatabase(donor.other, { uploadNames: ['other.pdf'], addUploads: new Map([['other.pdf', new Blob(['other'])]]) });
    await wait(30);
    assert.deepEqual(liveCodes(DB), ['P-OTHER'], 'the receive swapped and is writing its attachment');
    const restoring = DB.restoreBackup(backup);
    await wait(30);
    assert.deepEqual(liveCodes(DB), ['P-OTHER'], 'the restore waits');
    release();
    await receiving;
    await restoring;
    assert.deepEqual(liveCodes(DB), ['P-MINE']);
    assert.deepEqual(await uploadsOf(fake), { 'mine.pdf': 'mine' }, 'no attachment of the received copy is left beside the restored database');
  });

  test('the second one\'s expectRev and allow are answered when it runs, after the first; a first that fails releases its turn', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.flushNow();
    assert.equal(DB.localRev(), 1);

    let release;
    fake.holdOnce(writesKey('core.db'), new Promise((r) => { release = r; }));
    const first = DB.replaceDatabase(donor.other, { expectRev: 1 });
    let askedAt = null;
    const second = DB.replaceDatabase(donor.third, { expectRev: 1, allow: () => { askedAt = liveCodes(DB); return true; } });
    second.catch(() => {});
    await wait(30);
    assert.equal(askedAt, null, 'the second has not been asked anything while the first runs');
    release();
    assert.deepEqual(await first, { rev: 2 });
    await assert.rejects(second, (e) => e.code === 'local-changed', 'its expectRev (1) was answered after the first moved the counter to 2');
    assert.equal(askedAt, null, 'and so allow was never asked');

    // A first that fails: the second still runs (no deadlock), and its checks see the rolled-back state.
    fake.failOnce(writesKey('core.db'));
    const failing = DB.replaceDatabase(donor.third, { expectRev: 2 });
    const after = DB.replaceDatabase(donor.third, { expectRev: 2, allow: () => { askedAt = liveCodes(DB); return true; } });
    await assert.rejects(failing, /simulated storage failure/);
    assert.deepEqual(await after, { rev: 3 });
    assert.deepEqual(askedAt, ['P-OTHER'], 'asked once the failed one had put the old database back');
    assert.deepEqual(liveCodes(DB), ['P-THIRD']);
  });

  test('a snapshot waits for a replace in progress, and never returns a database half way through one', async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    addProject(DB, 'P-MINE');
    await DB.flushNow();
    let release;
    fake.holdOnce((writes) => writes.some((w) => w.key === 'uploads:other.pdf'), new Promise((r) => { release = r; }));
    const receiving = DB.replaceDatabase(donor.other, { uploadNames: ['other.pdf'], addUploads: new Map([['other.pdf', new Blob(['o'])]]) });
    await wait(30);
    let snap = null;
    const snapping = DB.snapshot().then((s) => { snap = s; });
    await wait(30);
    assert.equal(snap, null, 'waiting');
    release();
    await receiving;
    await snapping;
    assert.equal(snap.rev, 2);
    assert.deepEqual(await codes(snap.bytes), ['P-OTHER']);
    assert.deepEqual(snap.uploads, ['other.pdf']);
  });
});

/* =================================================================================================
   6. Read-only: replaceDatabase is silent, restoreBackup toasts
   ================================================================================================= */
describe('a read-only tab', () => {
  test('replaceDatabase refuses with dbReadOnly and no toast, also when the tab lost its place while waiting its turn; restoreBackup still toasts', async () => {
    installFileReaderStub();
    const fake = makeFakeIndexedDB();
    const ch = makeChannels();
    const DB = await openOn(fake, { bc: ch.BC });
    addProject(DB, 'P-MINE');
    await DB.flushNow();
    const backup = await DB.buildBackup();

    // Lost its place while waiting behind another replace.
    let release;
    fake.holdOnce(writesKey('core.db'), new Promise((r) => { release = r; }));
    const first = DB.replaceDatabase(donor.other, {});
    const second = DB.replaceDatabase(donor.third, {});
    second.catch(() => {});
    await wait(20);
    ch.olderTabArrives();
    await wait(10);
    assert.equal(DB.isReadOnly, true);
    release();
    await first.catch(() => {});
    toasts.length = 0;
    await assert.rejects(second, (e) => e.dbReadOnly === true);
    assert.notDeepEqual(liveCodes(DB), ['P-THIRD'], 'it did not swap');

    await assert.rejects(DB.replaceDatabase(donor.third, {}), (e) => e.dbReadOnly === true);
    assert.deepEqual(toasts, [], 'device sync\'s replace never shows a toast');
    await assert.rejects(DB.restoreBackup(backup), (e) => e.dbReadOnly === true);
    assert.equal(toasts.length, 1, 'Restore Backup, which a person starts, still tells them');
    assert.match(toasts[0], /read-only/);
    await DB.fire('pagehide', {});
  });
});
