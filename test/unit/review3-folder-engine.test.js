/* review3-folder-engine.test.js — an independent review of the folder connection (js/sync-folder.js) with the engine (js/sync.js).
 *
 * Each test states what a person should be able to count on and is EXPECTED TO FAIL on the reviewed commit: it reproduces a defect
 * found in review. Same pretend world as sync-folder-engine.test.js (two folders, a pretend file-sync program `carry`), plus
 * `reload()`, the app opened again on the same device (a new engine and a new connection over what the device stored).
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, readSource } = require('./helpers/load-module');
const { createDisk, carry } = require('./helpers/fake-folder');
const { createFakeDb } = require('./helpers/sync-fake-db');
const { manualTimers, PASS, FAST } = require('./helpers/sync-world');

loadApp(['consts', 'sync']);
const Sync = globalThis.Sync;
const N = Sync.names;
const W = { __CFT_TEST_HOOKS__: true, crypto: globalThis.crypto, Sync: { registerAdapter() {}, names: N } };
new Function('window', readSource('sync-folder'))(W);
const F = W.__CFT_SYNC_FOLDER__;

const MIN = 60 * 1000;

function memoryStore() {
  const m = new Map();
  return { m, get: async (k) => m.get(k), set: async (k, v) => { m.set(k, v); }, del: async (k) => { m.delete(k); } };
}

function world() {
  let t = Date.UTC(2026, 11, 14, 8, 0, 0);
  const w = { now: () => t, advance: (ms) => { t += ms; } };
  w.device = (name, { records = [] } = {}) => {
    const disk = createDisk(name + ' Sync');
    const fake = createFakeDb({ records });
    const db = fake.open();
    const store = memoryStore();
    const d = { name, disk, fake, db, store, pickDisk: disk };
    d.build = () => {
      d.adapter = F.createAdapter({ store, pick: async () => d.pickDisk.handle(), available: () => true });
      d.timers = manualTimers();
      d.engine = Sync.createEngine({ db, adapter: d.adapter, appVersion: '1.20.0', now: w.now, gate: () => true, timers: d.timers, iterations: FAST });
    };
    d.build();
    // The app opened again on this device: the folder handle and the state are what the device stored.
    d.reload = async () => { d.engine.stop(); d.build(); await d.engine.load(); };
    d.sync = () => d.engine.syncNow();
    d.status = () => d.engine.status();
    d.records = () => db.records();
    d.edit = (tag) => db.edit(tag);
    return d;
  };
  return w;
}

async function pcAndTablet() {
  const w = world();
  const a = w.device('PC', { records: ['a0'] });
  const b = w.device('Tablet');
  const ab = { seen: new Set(), stage: new Map() }; const ba = { seen: new Set(), stage: new Map() };
  w.toB = (plan = {}) => carry(a.disk, b.disk, Object.assign({}, plan, { state: ab }));
  w.toA = (plan = {}) => carry(b.disk, a.disk, Object.assign({}, plan, { state: ba }));
  await a.engine.connect();
  assert.equal((await a.engine.setUp({ passphrase: PASS, deviceName: 'PC' })).ok, true);
  w.toB();
  assert.equal((await b.engine.connect()).vaultExists, true);
  assert.equal((await b.engine.join({ passphrase: PASS, deviceName: 'Tablet' })).ok, true);
  return { w, a, b };
}

async function watch(w, d, minutes) {
  let s;
  for (let i = 0; i < minutes; i++) { w.advance(MIN); d.timers.fire(); s = await d.sync(); }
  return s;
}

describe('review 3: the folder marker', () => {
  test('two devices set up before each other\'s files arrived: after the program keeps ONE marker, neither device is refused its own folder for good', async () => {
    // The PC sets up. The tablet's folder has not received anything yet (its sync app has not run), so the tablet is offered Set Up
    // and the person sets up there too (the dialog warns, but the window for this is minutes to hours on a folder, not seconds).
    const w = world();
    const a = w.device('PC', { records: ['a0'] });
    const b = w.device('Tablet', { records: ['b0'] });
    await a.engine.connect();
    assert.equal((await a.engine.setUp({ passphrase: PASS, deviceName: 'PC' })).ok, true);
    assert.equal((await b.engine.connect()).vaultExists, false);
    assert.equal((await b.engine.setUp({ passphrase: PASS, deviceName: 'Tablet' })).ok, true);
    const markerA = a.disk.read('cft-folder.json'); const markerB = b.disk.read('cft-folder.json');
    assert.notDeepEqual(markerA, markerB, 'two markers were written, one in each folder');
    // The sync program meets two files named cft-folder.json and keeps one of them under that name (which one depends on the
    // program: last writer, first uploader, a "(conflicted copy)" for the other). Here the PC's wins in both folders.
    const ab = { seen: new Set(), stage: new Map() }; const ba = { seen: new Set(), stage: new Map() };
    carry(a.disk, b.disk, { state: ab });
    carry(b.disk, a.disk, { state: ba });
    assert.deepEqual(b.disk.read('cft-folder.json'), markerA);
    // The tablet is opened again (any reload: the engine reads the marker only at a sign-in).
    await b.reload();
    await b.sync();
    // The person does what the card says: Reconnect, and choose the folder (the tablet's own, the only one it ever used).
    await b.engine.reconnect();
    const s = b.status();
    assert.notEqual(s.error && s.error.code, 'wrong-account',
      'the tablet is told its own folder is "a different one" and Reconnect can never fix it: ' + (s.error && s.error.message));
  });
});

describe('review 3: a copy of the sync folder', () => {
  test('a COPY of the sync folder picked at Reconnect is refused (the manual: "If you pick a different folder, the app refuses it")', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync(); w.toB(); await b.sync();
    assert.deepEqual(b.records(), ['a0', 'a1']);
    // Earlier, the person copied the tablet's sync folder (a backup, or it was copied to a new place before the old one was removed).
    const copy = createDisk('Tablet Sync');
    for (const n of b.disk.names()) copy.write(n, b.disk.read(n));
    // Now the folder the tablet uses cannot be found (moved), and at Reconnect the folder window opens; the person picks the copy.
    b.disk.gone = true;
    b.pickDisk = copy;
    const r = await b.engine.reconnect();
    // What happens instead: accepted, and from now on the tablet syncs with a folder no sync program carries. Both say "Synced".
    b.edit('b1'); await b.sync();
    a.edit('a2'); await a.sync(); w.toB();
    await b.sync();
    const silent = b.status().state === 'synced' && a.status().state === 'synced' && !b.records().includes('a2') && !a.records().includes('b1');
    assert.equal(r.ok, false, 'the copy is accepted as the sync folder' + (silent ? ' and both devices say Synced while neither receives the other\'s changes' : ''));
  });
});

describe('review 3: waiting for the folder to settle', () => {
  test('a waiting question is asked within a bounded time even when the sync program keeps touching one file', async () => {
    const { w, a, b } = await pcAndTablet();
    const PNG = Uint8Array.from([137, 80, 78, 71, 1, 2, 3, 4]);
    a.db.addUpload('p1/scan.png', PNG, 'image/png');
    await a.sync(); w.toB(); await b.sync();
    a.edit('a1'); await a.sync();
    const newest = Sync.tips(a.disk.names())[0];
    // The newest copy is stuck half-way in the tablet's folder, and the tablet has a change of its own.
    w.toB({ pieces: (n) => (n === newest ? [0.5] : [1]) });
    b.edit('b1');
    // The sync program re-writes the attachment's file every 5 minutes with the same bytes and a new time (a sync app that cannot
    // keep a time to the second on the tablet's storage, and so thinks the file changed at every pass).
    const fileName = b.disk.names().find((n) => N.parseFile(n));
    let s;
    for (let minute = 1; minute <= 24 * 60; minute++) {
      w.advance(MIN);
      if (minute % 5 === 0) b.disk.write(fileName, b.disk.read(fileName));
      b.timers.fire();
      s = await b.sync();
      if (s.state === 'conflict') break;
    }
    assert.equal(s.state, 'conflict',
      'after a whole day the tablet still says "' + s.waiting + '": the question never comes, and the tablet\'s change was never sent: ' + JSON.stringify(b.records()));
  });
});

describe('review 3: this device\'s own copy', () => {
  test('its own whole copy whose size cannot be read for a moment is not deleted from the folder', async () => {
    const { w, a, b } = await pcAndTablet();
    // The tablet sends; the file lands whole, but the look straight after (and the next listing) cannot read the file: another
    // program holds it (the sync program uploading it, an antivirus scan).
    let locked = null;
    const origWrite = b.disk.files.set.bind(b.disk.files);
    b.disk.files.set = (name, entry) => {
      origWrite(name, entry);
      if (N.parseSnap(name) && locked === null && !name.startsWith('cft-part-')) {
        locked = name;
        const real = entry.bytes;
        Object.defineProperty(entry, 'bytes', { configurable: true, get() { if (locked) throw new DOMException('in use', 'NotReadableError'); return real; } });
      }
      return b.disk.files;
    };
    b.edit('b1');
    await b.sync();
    assert.ok(locked, 'the tablet wrote a copy');
    // Meanwhile the sync program has already carried that whole copy to the PC, which received it.
    const bytes = (() => { const was = locked; locked = false; const v = b.disk.read(was); locked = was; return v; })();
    a.disk.write(locked, bytes);
    await a.sync();
    assert.deepEqual(a.records(), ['a0', 'b1'], 'the PC received the tablet\'s copy');
    // The tablet checks again while the file is still held.
    w.advance(MIN);
    await b.sync();
    const name = locked; locked = false;
    assert.ok(b.disk.files.has(name), 'the tablet deleted its own whole copy, which the PC had already received and built on');
  });
});

describe('review 3: Reset Cloud Copy in an emptied folder', () => {
  test('a folder emptied by hand (the marker too), then Reset Cloud Copy as the card advises: the device keeps syncing through it after a reload', async () => {
    const { w, a, b } = await pcAndTablet();
    // Every file of the folder is deleted (by hand, or the folder emptied and made again in place). The card then says, in the
    // folder's words: "... Otherwise start the synced copy again from this device with Reset Cloud Copy ...".
    for (const n of b.disk.names()) b.disk.remove(n);
    let s = await watch(w, b, 11);
    assert.equal(s.state, 'needs-rejoin');
    assert.equal(s.error.message, F.WORDS['no-copy-here']);
    const r = await b.engine.resetCloud({ passphrase: 'a brand new passphrase', deviceName: 'Tablet' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(b.status().state, 'synced');
    assert.ok(b.disk.names().includes('cft-folder.json'), 'the reset wrote a NEW marker into the emptied folder');
    // The tablet is opened again later.
    await b.reload();
    s = await b.sync();
    assert.notEqual(s.error && s.error.code, 'wrong-account',
      'the tablet is refused the very folder it has just reset: ' + (s.error && s.error.message) + ' | stored: ' + (await b.fake.state()).accountKey);
  });
});
