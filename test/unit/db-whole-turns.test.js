/* db-whole-turns.test.js — operations on the whole database never wait for ever (js/db.js, wholeDatabaseTurn).
 *
 * A replace (Restore Backup, a copy received by Device Sync), Clear All Data and DB.snapshot() take turns: a second one waits until
 * the first has completely finished. Found by the second independent review of Device Sync: that wait had no bound, and the
 * attachment pass of a replace had no deadline, so ONE stalled write to the browser's storage held the turn for ever, and every
 * later snapshot (so every Device Sync check, and Turn Off), restore and clear waited behind it without a word to anybody.
 *
 * What is held here:
 *   1. A waiter gives up after 6 seconds (WHOLE_TIMING.turnWaitMs) with code 'busy' and `wholeBusy: true`, touching nothing: the
 *      two tests the reviewer wrote (snapshot, Restore Backup) and a fast one with a short bound.
 *   2. The operation holding the turn ends by itself: each step of its attachment pass has a deadline (attachmentOpMs); a write
 *      that runs out is given up, the database and the attachments are put back, and the turn is given back.
 *   3. DB.snapshot() really takes its turn (it waits for a replace that is storing its attachments, and copies the new database):
 *      a snapshot taken outside the turn is caught by an assertion, not by the process running out of memory.
 *   4. The read-only check is made again in the synchronous step of the swap: a tab that lost its place to another tab while a
 *      replace was preparing does not swap.
 *   5. Clear All Data ends with an error the person is shown when the storage stalls.
 * Timings are shortened through the test hook (window.__CFT_DB_TIMING__, read only when __CFT_TEST_HOOKS__ is set), except in the
 * reviewer's two tests, which use the real bounds.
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
const never = () => new Promise(() => {});

let restoreGlobals = [];
afterEach(() => { for (const fn of restoreGlobals.reverse()) fn(); restoreGlobals = []; });

const toasts = [];
/* A tab opening on `fake`. `timing` shortens the bounds (the test hook); `bc` (a fake BroadcastChannel class) runs the multi-tab guard. */
async function openOn(fake, { timing = null, bc = null } = {}) {
  const savedBC = globalThis.BroadcastChannel;
  if (bc) globalThis.BroadcastChannel = bc; else delete globalThis.BroadcastChannel;
  restoreGlobals.push(() => { if (savedBC) globalThis.BroadcastChannel = savedBC; else delete globalThis.BroadcastChannel; });
  globalThis.indexedDB = fake.api;
  restoreGlobals.push(() => { delete globalThis.indexedDB; });
  if (timing) {
    globalThis.__CFT_TEST_HOOKS__ = true;
    globalThis.__CFT_DB_TIMING__ = timing;
  }
  const realAdd = globalThis.addEventListener;
  globalThis.addEventListener = () => {};
  try {
    const app = loadApp(['consts', 'db', 'ui']);
    globalThis.initSqlJs = require(SQL_ASM);
    globalThis.App = { onSaving() {}, onSaved() {}, onSaveFailed() {}, onMultiTabState() {}, refresh() {} };
    app.UI.toast = (msg) => { toasts.push(String(msg)); };
    const status = await app.DB.boot();
    assert.equal(status.persistent, true);
    return app.DB;
  } finally {
    globalThis.addEventListener = realAdd;
    delete globalThis.__CFT_TEST_HOOKS__;
    delete globalThis.__CFT_DB_TIMING__;
  }
}
async function openInMemory() {
  const savedIdb = globalThis.indexedDB;
  delete globalThis.indexedDB;
  const savedBC = globalThis.BroadcastChannel;
  delete globalThis.BroadcastChannel;
  try {
    const app = loadApp(['consts', 'db', 'ui']);
    globalThis.initSqlJs = require(SQL_ASM);
    globalThis.App = { onSaving() {}, onSaved() {}, onSaveFailed() {}, onMultiTabState() {}, refresh() {} };
    await app.DB.boot();
    return app.DB;
  } finally {
    if (savedIdb) globalThis.indexedDB = savedIdb;
    if (savedBC) globalThis.BroadcastChannel = savedBC;
  }
}
/* A BroadcastChannel stand-in, and a way to speak as an older tab: its `hello` makes this tab read-only. */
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
  const as = (id, data) => { for (const set of registry.values()) for (const c of set) if (!c.closed && c.onmessage) c.onmessage({ data: { id, ...data } }); };
  return { BC: FakeBroadcastChannel, olderTabArrives: (id = 'older-tab') => as(id, { type: 'hello', ts: 0 }) };
}

// Settles within `ms`? Resolves to { settled, how, at } (how: 'resolved' | 'rejected: <message>'; at: milliseconds it took).
function within(promise, ms) {
  const t0 = Date.now();
  return Promise.race([
    promise.then(() => ({ settled: true, how: 'resolved', at: Date.now() - t0 }), (e) => ({ settled: true, how: 'rejected: ' + (e && e.message), error: e, at: Date.now() - t0 })),
    wait(ms).then(() => ({ settled: false, how: 'still waiting after ' + ms + ' ms' })),
  ]);
}
const liveCodes = (DB) => DB.rows('SELECT code FROM projects ORDER BY code').map((r) => r.code);
async function storedCodes(fake) {
  const SQL = await globalThis.initSqlJs();
  const d = new SQL.Database(new Uint8Array(fake.value('core.db')));
  try { const res = d.exec('SELECT code FROM projects ORDER BY code'); return res[0] ? res[0].values.map((v) => v[0]) : []; } finally { d.close(); }
}

const donor = {};
before(async () => {
  const other = await openInMemory();
  other.run("INSERT INTO projects (title, code, status) VALUES ('From the other device','P-OTHER','Active')");
  other.run("INSERT INTO files (project_id, name, kind, path) VALUES (1, 'other.pdf', 'upload', 'other.pdf')");
  donor.other = other.currentBytes();
});

const addMine = async (DB) => {
  DB.run("INSERT INTO projects (title, code, status) VALUES ('Mine','P-MINE','Active')");
  await DB.flushNow();
};
// A receive whose attachment write the store holds (until `release`, or for ever).
function stalledReceive(DB, fake, hold = never()) {
  fake.holdOnce((writes) => writes.some((w) => w.key === 'uploads:other.pdf'), hold);
  const p = DB.replaceDatabase(donor.other, { uploadNames: ['other.pdf'], addUploads: new Map([['other.pdf', new Blob(['o'])]]) });
  p.catch(() => {});
  return p;
}

describe('a stalled whole-database operation never makes the next one wait for ever (review 2)', () => {
  // The reviewer's two tests, with the real bounds.
  test('DB.snapshot() settles within its documented bound while a stalled receive holds the turn', { timeout: 20000 }, async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    await addMine(DB);
    stalledReceive(DB, fake);
    await wait(50);
    const r = await within(DB.snapshot(), 8000);
    assert.ok(r.settled, 'DB.snapshot() ' + r.how + ': device sync could never check again, and Turn Off (which Clear All Data awaits) would queue behind it');
    assert.equal(r.error.code, 'busy');
    assert.equal(r.error.wholeBusy, true);
  });

  test('Restore Backup still reports a stuck store to the person', { timeout: 20000 }, async () => {
    installFileReaderStub();
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    await addMine(DB);
    const backup = await DB.buildBackup();
    stalledReceive(DB, fake);
    await wait(50);
    const r = await within(DB.restoreBackup(backup), 9000);
    assert.ok(r.settled, 'Restore Backup ' + r.how + ': the person would never be told anything');
    assert.match(r.error.message, /still running on this device/);
  });

  test('a waiter gives up after the bound with code busy, and touches nothing', { timeout: 20000 }, async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake, { timing: { turnWaitMs: 200, attachmentOpMs: 60000 } });
    await addMine(DB);
    stalledReceive(DB, fake);
    await wait(30);
    const before = { rev: DB.localRev(), live: liveCodes(DB) };
    const r = await within(DB.replaceDatabase(donor.other, {}), 3000);
    assert.ok(r.settled && r.at < 1500, 'gave up at about 200 ms, not ' + r.how);
    assert.equal(r.error.code, 'busy');
    assert.equal(r.error.wholeBusy, true);
    assert.deepEqual({ rev: DB.localRev(), live: liveCodes(DB) }, before, 'nothing was touched');
  });

  test('the operation holding the turn ends by itself: a write that runs out of time is given up, everything is put back, the turn is free', { timeout: 20000 }, async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake, { timing: { turnWaitMs: 5000, attachmentOpMs: 300 } });
    await addMine(DB);
    const revBefore = DB.localRev();
    const receiving = stalledReceive(DB, fake);
    // The write is given up after 300 ms; the save that puts the old database back then has its own bound (5 seconds) on this stuck store.
    const r = await within(receiving, 7000);
    assert.ok(r.settled, 'the receive ' + r.how);
    assert.equal(r.error.dbSaveTimedOut, true, 'it failed because the store did not finish in time');
    assert.deepEqual(liveCodes(DB), ['P-MINE'], 'the old database is back in memory');
    assert.equal(DB.localRev(), revBefore, 'and its counter');
    // The turn is free again: a snapshot runs (its own save may fail on this stuck store, but it is not left waiting for the turn).
    const s = await within(DB.snapshot().then((x) => x, (e) => { if (e && e.wholeBusy) throw e; return null; }), 7000);
    assert.ok(s.settled && s.how === 'resolved', 'the next operation had its turn: ' + s.how);
  });
});

describe('DB.snapshot() takes its turn with the replaces (review 2: a mutation that took it outside survived)', () => {
  test('a snapshot asked for while a replace stores its attachments waits for it, then copies the new database', { timeout: 20000 }, async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    await addMine(DB);
    let release;
    const receiving = stalledReceive(DB, fake, new Promise((r) => { release = r; }));
    await wait(50);
    let settled = false;
    const shot = DB.snapshot().then((x) => { settled = true; return x; });
    await wait(300);
    assert.equal(settled, false, 'the snapshot must not run while the replace holds the turn (it would copy a database whose attachments are half stored)');
    release();
    await receiving;
    const s = await shot;
    const SQL = await globalThis.initSqlJs();
    const d = new SQL.Database(new Uint8Array(s.bytes));
    try { assert.deepEqual(d.exec('SELECT code FROM projects')[0].values.map((v) => v[0]), ['P-OTHER'], 'the copy is the new database, whole'); } finally { d.close(); }
    assert.deepEqual(s.uploads, ['other.pdf']);
  });
});

describe('a tab that lost its place while a replace prepared does not swap (review 2: the second read-only check)', () => {
  test('read-only by the time of the swap: refused with dbReadOnly, the live database untouched', { timeout: 20000 }, async () => {
    const fake = makeFakeIndexedDB();
    const ch = makeChannels();
    const DB = await openOn(fake, { bc: ch.BC });
    await addMine(DB);
    // An autosave is in flight (held by the store): the replace waits for it (waitForSaveIdle), after its first read-only check.
    DB.run("INSERT INTO projects (title, code, status) VALUES ('Typed','P-TYPED','Active')");
    let release;
    fake.holdOnce(writesKey('core.db'), new Promise((r) => { release = r; }));
    const saving = DB.flushNow();
    await wait(20);
    const replacing = DB.replaceDatabase(donor.other, {});
    replacing.catch(() => {});
    await wait(50);
    ch.olderTabArrives();
    await wait(20);
    assert.equal(DB.isReadOnly, true);
    release();
    await saving.catch(() => {});
    const r = await within(replacing, 8000);
    assert.ok(r.settled, r.how);
    assert.equal(r.error && r.error.dbReadOnly, true, 'refused because the tab is read-only now: ' + r.how);
    assert.deepEqual(liveCodes(DB), ['P-MINE', 'P-TYPED'], 'not swapped');
    assert.deepEqual(await storedCodes(fake), ['P-MINE', 'P-TYPED']);
  });
});

describe('Clear All Data tells the person when the storage stalls', () => {
  test('a removal that does not finish ends the clear with an error, and the turn is given back', { timeout: 20000 }, async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake, { timing: { turnWaitMs: 5000, attachmentOpMs: 300 } });
    await addMine(DB);
    await DB.saveUpload('probe.bin', new Blob(['x']));
    fake.holdOnce((writes) => writes.some((w) => w.key === 'uploads:probe.bin' && w.type === 'delete'), never());
    const r = await within(DB.clearAllData(), 4000);
    assert.ok(r.settled, 'Clear All Data ' + r.how);
    assert.match(r.error.message, /did not finish removing a file in time/);
    const s = await within(DB.snapshot().then((x) => x, (e) => { if (e && e.wholeBusy) throw e; return null; }), 7000);
    assert.ok(s.settled && s.how === 'resolved', 'the turn is free again: ' + s.how);
  });
});
