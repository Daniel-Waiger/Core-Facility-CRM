/* review2-db-turns.test.js — second independent review of the device sync port in js/db.js.
 *
 * FINDING (whole-database turns defeat the deadlines): wholeDatabaseTurn() waits for the operation that
 * holds the turn with no bound. A receive whose attachment pass stalls in IndexedDB (the "stuck, not
 * merely slow" store every other path in db.js is written to survive: SAVE_IDLE_TIMEOUT_MS,
 * withDeadline, waitForSaveIdle) therefore holds the turn for ever, and every later whole-database
 * operation waits behind it without its own deadline ever starting:
 *   - DB.snapshot() is documented "Rejects instead of waiting for ever: ... 'save-timeout' when it does
 *     not answer" — it never settles, so device sync's engine chain stops for good (and with it Turn
 *     Off, which Clear All Data awaits first);
 *   - DB.restoreBackup() used to report "Restoring timed out while saving to this browser" after 5 s;
 *     now it never settles, so the person who clicked Restore is told nothing at all.
 * These tests FAIL against the code under review (they time out waiting); each would pass if a waiter
 * gave up (or the holder's attachment pass had a deadline) within a bound.
 */
'use strict';

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadApp, REPO } = require('./helpers/load-module');
const { makeFakeIndexedDB } = require('./helpers/fake-idb');
const { installFileReaderStub } = require('./helpers/app-harness');

const SQL_ASM = path.join(REPO, 'libs', 'sql-asm.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let restoreGlobals = [];
afterEach(() => { for (const fn of restoreGlobals.reverse()) fn(); restoreGlobals = []; });

const toasts = [];
async function openOn(fake) {
  const savedBC = globalThis.BroadcastChannel;
  delete globalThis.BroadcastChannel;
  restoreGlobals.push(() => { if (savedBC) globalThis.BroadcastChannel = savedBC; });
  globalThis.indexedDB = fake.api;
  restoreGlobals.push(() => { delete globalThis.indexedDB; });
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
  }
}

// Settles within `ms`? Resolves to { settled, how } (how: 'resolved' | 'rejected: <message>').
function within(promise, ms) {
  return Promise.race([
    promise.then(() => ({ settled: true, how: 'resolved' }), (e) => ({ settled: true, how: 'rejected: ' + (e && e.message) })),
    wait(ms).then(() => ({ settled: false, how: 'still waiting after ' + ms + ' ms' })),
  ]);
}

describe('review2: a receive whose attachment pass stalls holds the whole-database turn for ever', () => {
  test('DB.snapshot() settles within its documented bound (save-timeout) while a stalled receive holds the turn', { timeout: 20000 }, async () => {
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    DB.run("INSERT INTO projects (title, code, status) VALUES ('Mine','P-MINE','Active')");
    DB.run("INSERT INTO files (project_id, name, kind, path) VALUES (1, 'other.pdf', 'upload', 'other.pdf')");
    await DB.flushNow();
    const bytes = DB.currentBytes();
    // The attachment write of the receive never completes (a stuck store).
    fake.holdOnce((writes) => writes.some((w) => w.key === 'uploads:other.pdf'), new Promise(() => {}));
    const receiving = DB.replaceDatabase(bytes, { uploadNames: ['other.pdf'], addUploads: new Map([['other.pdf', new Blob(['o'])]]) });
    receiving.catch(() => {});
    await wait(50);
    // The engine's very next step at every check (settleStore / send) is a snapshot.
    const r = await within(DB.snapshot(), 8000);
    assert.ok(r.settled, 'DB.snapshot() says it "rejects instead of waiting for ever", but it ' + r.how + ': device sync can never check again, and Turn Off (which Clear All Data awaits) queues behind it');
  });

  test('Restore Backup still reports a stuck store to the person (it used to time out after 5 s)', { timeout: 20000 }, async () => {
    installFileReaderStub();
    const fake = makeFakeIndexedDB();
    const DB = await openOn(fake);
    DB.run("INSERT INTO projects (title, code, status) VALUES ('Mine','P-MINE','Active')");
    await DB.flushNow();
    const backup = await DB.buildBackup();
    const bytes = DB.currentBytes();
    fake.holdOnce((writes) => writes.some((w) => w.key === 'uploads:other.pdf'), new Promise(() => {}));
    const receiving = DB.replaceDatabase(bytes, { uploadNames: ['other.pdf'], addUploads: new Map([['other.pdf', new Blob(['o'])]]) });
    receiving.catch(() => {});
    await wait(50);
    const r = await within(DB.restoreBackup(backup), 9000);
    assert.ok(r.settled, 'Restore Backup ' + r.how + ': its own 5-second deadline never starts, so the person is never told anything');
  });
});
