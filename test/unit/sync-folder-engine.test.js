/* sync-folder-engine.test.js — the engine (js/sync.js) and the folder connection (js/sync-folder.js) together, on two devices
 * whose folders are kept in step by a pretend file-sync program (helpers/fake-folder.js, carry).
 *
 * On this route the other device's files arrive through a program the app does not control. It may bring a file late, bring it
 * in pieces (empty, then half, then whole), bring the copies of a chain out of order, remove old copies before the newer ones
 * arrive, and leave its own temporary files and conflict copies in the folder. What these tests hold the two to:
 *   • A copy that is still arriving never causes a question, an error, a receive or a loss: the device waits and looks again,
 *     and receives the copy once it is whole.
 *   • A copy that stays unreadable becomes the "cannot be used" question only once the folder has stayed exactly the same for
 *     10 minutes of watching (a gap in the watching starts the wait again).
 *   • A sync program's temporary files and conflict copies are ignored and never deleted.
 *   • A lag of minutes (deletions arriving before new copies, copies out of order) asks nothing and loses nothing.
 * Everything is real except the two folders and the database: the decision rule, the names, the encryption, the connection.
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

// Two devices, each with its own folder, and a clock the test moves.
function world() {
  let t = Date.UTC(2026, 11, 14, 8, 0, 0);
  const w = { now: () => t, advance: (ms) => { t += ms; }, devices: [] };
  w.device = (name, { records = [] } = {}) => {
    const disk = createDisk(name + ' Sync', { now: w.now });
    const fake = createFakeDb({ records });
    const db = fake.open();
    const store = memoryStore();
    const adapter = F.createAdapter({ store, pick: async () => disk.handle(), available: () => true, now: w.now });
    const timers = manualTimers();
    const engine = Sync.createEngine({ db, adapter, appVersion: '1.20.0', now: w.now, gate: () => true, timers, iterations: FAST });
    const d = { name, disk, store, fake, db, adapter, timers, engine, states: [], conflicts: 0, errors: [] };
    engine.onChange((s) => {
      d.states.push(s.state);
      if (s.state === 'conflict') d.conflicts += 1;
      if (s.state === 'error' || s.state === 'needs-rejoin' || s.state === 'offline') d.errors.push(s.state + ': ' + (s.error && s.error.message));
    });
    d.sync = () => engine.syncNow();
    d.status = () => engine.status();
    d.records = () => db.records();
    d.edit = (tag) => db.edit(tag);
    w.devices.push(d);
    return d;
  };
  return w;
}

// The PC sets up; the program brings its files to the tablet's folder; the tablet joins and receives.
async function pcAndTablet() {
  const w = world();
  const a = w.device('PC', { records: ['a0'] });
  const b = w.device('Tablet');
  // One pass of the program in each direction; what it has carried before is remembered per direction (to bring removals).
  const ab = { seen: new Set(), stage: new Map() }; const ba = { seen: new Set(), stage: new Map() };
  w.toB = (plan = {}) => carry(a.disk, b.disk, Object.assign({}, plan, { state: ab }));
  w.toA = (plan = {}) => carry(b.disk, a.disk, Object.assign({}, plan, { state: ba }));
  await a.engine.connect();
  assert.equal((await a.engine.setUp({ passphrase: PASS, deviceName: 'PC' })).ok, true);
  w.toB();
  const c = await b.engine.connect();
  assert.equal(c.vaultExists, true);
  assert.equal((await b.engine.join({ passphrase: PASS, deviceName: 'Tablet' })).ok, true);
  assert.deepEqual(b.records(), ['a0']);
  return { w, a, b };
}

// The device looks again every minute for `minutes` minutes (what the app's own one-minute check does while it is open).
async function watch(w, d, minutes) {
  let s;
  for (let i = 0; i < minutes; i++) { w.advance(MIN); d.timers.fire(); s = await d.sync(); }
  return s;
}

const syncFiles = (disk) => disk.names().filter((n) => N.parseSnap(n) || N.parseKey(n) || N.parseFile(n));
const leftovers = (disk) => disk.names().filter((n) => n.endsWith('.crswap') || n.includes(' (1)'));

describe('everyday use through a folder', () => {
  test('a change travels both ways; the sync program\'s own files are ignored and never deleted', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1');
    await a.sync();
    w.toB({ leftovers: true });
    const left = leftovers(b.disk);
    assert.ok(left.length >= 2, 'the program left a .crswap file and a conflict copy: ' + left);
    assert.equal((await b.sync()).state, 'synced');
    assert.deepEqual(b.records(), ['a0', 'a1']);
    b.edit('b1');
    await b.sync();
    w.toA();
    await a.sync();
    assert.deepEqual(a.records(), ['a0', 'a1', 'b1']);
    // Many more rounds, so that cleanup runs on both sides: the leftovers stay. (A ".crswap" file of one of the app's own names is
    // removed once it is a day old, as a leftover of the app's own writing: sync-folder-waiting.test.js. No time passes here.)
    for (let i = 0; i < 25; i++) { a.edit('x' + i); await a.sync(); w.toB(); await b.sync(); }
    for (const n of left) assert.ok(b.disk.names().includes(n), 'still there: ' + n);
    assert.equal(b.records().length, a.records().length);
    assert.equal(a.conflicts + b.conflicts, 0);
    assert.deepEqual(a.errors.concat(b.errors), []);
  });

  test('the connection says which folder: the card names it; no file names the folder, and no id of one is remembered', async () => {
    const { a, b } = await pcAndTablet();
    assert.equal(a.status().account, 'PC Sync');
    assert.equal(b.status().account, 'Tablet Sync');
    // Changed deliberately (review 3): the folder's identity is the synced copy it holds (the vault of its key file in force),
    // checked when a folder is chosen again; a marker file of its own raced the key file and locked devices out.
    assert.equal(a.disk.read('cft-folder.json'), null, 'no marker file is written');
    const stateA = await a.fake.state(); const stateB = await b.fake.state();
    assert.equal(stateA.accountKey, null);
    assert.equal(stateB.accountKey, null);
    assert.equal(stateA.vaultId, stateB.vaultId, 'what both know the folder by: the synced copy in it');
  });
});

describe('a copy that is still arriving', () => {
  test('empty, then half, then whole: no question, no error, no receive until it is whole, then it is received', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1');
    await a.sync();
    const newest = Sync.tips(a.disk.names())[0];
    const before = syncFiles(b.disk).length;
    for (const part of ['empty', 'half']) {
      w.toB({ pieces: (n) => (n === newest ? [0, 0.5, 1] : [1]) });
      assert.equal(b.disk.sizeOf(newest), part === 'empty' ? 0 : Math.floor(a.disk.sizeOf(newest) * 0.5), part);
      w.advance(MIN);
      const s = await b.sync();
      assert.equal(s.state, 'synced', part + ': no question, no error');
      assert.equal(s.waiting, 'arriving', part + ': the card says it waits for files');
      assert.deepEqual(b.records(), ['a0'], part + ': nothing received');
    }
    assert.equal(syncFiles(b.disk).length, before + 1, 'the tablet sent nothing meanwhile');
    w.toB({ pieces: (n) => (n === newest ? [0, 0.5, 1] : [1]) });
    assert.equal(b.disk.sizeOf(newest), a.disk.sizeOf(newest));
    const s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.equal(s.waiting, undefined);
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.equal(b.conflicts, 0);
    assert.deepEqual(b.errors, []);
  });

  test('a copy the folder will not let be read right now (being written) is waited for, not an error', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1');
    await a.sync();
    const newest = Sync.tips(a.disk.names())[0];
    w.toB();
    // While the program writes the file, reading it fails (the browser's NotReadableError).
    const dir = b.adapter;
    assert.ok(dir);
    const entry = b.disk.files.get(newest);
    let busy = true;
    Object.defineProperty(entry, 'bytes', { configurable: true, get() { if (busy) throw new DOMException('busy', 'NotReadableError'); return this._b; }, set(v) { this._b = v; } });
    entry.bytes = a.disk.read(newest);
    let s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.equal(s.waiting, 'arriving');
    assert.deepEqual(b.errors, []);
    assert.deepEqual(b.records(), ['a0']);
    busy = false;
    w.advance(MIN);
    s = await b.sync();
    assert.deepEqual(b.records(), ['a0', 'a1']);
  });

  test('the device\'s own change made while a copy arrives is kept: the real question comes once the folder has stayed the same', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1');
    await a.sync();
    const newest = Sync.tips(a.disk.names())[0];
    w.toB({ pieces: (n) => (n === newest ? [0.3, 1] : [1]) });
    b.edit('b1');
    let s = await b.sync();
    assert.equal(s.state, 'synced', 'nothing asked while the copy arrives');
    assert.deepEqual(b.records(), ['a0', 'b1'], 'the tablet\'s change is kept');
    w.advance(MIN);
    w.toB({ pieces: (n) => (n === newest ? [0.3, 1] : [1]) });
    s = await b.sync();
    assert.equal(s.state, 'synced', 'the copy is whole now, but the folder only just changed: still nothing asked');
    assert.equal(s.waiting, 'arriving');
    s = await watch(w, b, 9);
    assert.equal(s.state, 'synced', '9 minutes of a still folder: not yet');
    s = await watch(w, b, 1);
    assert.equal(s.state, 'conflict', 'after 10 minutes: both devices changed the data, and the person is asked');
    assert.equal(s.conflict.reason, 'both-changed');
    assert.ok(s.conflict.mine, 'this device\'s side is offered');
    assert.equal(s.conflict.theirs.unreadable, false, 'the other copy is whole by now');
    assert.deepEqual(b.records(), ['a0', 'b1']);
  });

  test('a copy stuck half-way becomes the "cannot be used" question after 10 minutes of a still folder, not before', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1');
    await a.sync();
    const newest = Sync.tips(a.disk.names())[0];
    w.toB({ pieces: (n) => (n === newest ? [0.5] : [1]) });
    let s = await b.sync();       // the first look at the folder as it now is
    assert.equal(s.state, 'synced');
    s = await watch(w, b, 9);
    assert.equal(s.state, 'synced');
    assert.equal(b.conflicts, 0);
    s = await watch(w, b, 1);
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'unreadable');
    assert.ok(s.conflict.mine, 'keeping this device\'s data is offered');
    assert.deepEqual(b.records(), ['a0'], 'nothing replaced');
    // The program finishes the file after all: the question goes, and the copy is received.
    b.disk.write(newest, a.disk.read(newest));
    s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.deepEqual(b.records(), ['a0', 'a1']);
  });

  test('only watched time counts: a gap of more than 3 minutes between two looks starts the wait again', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1');
    await a.sync();
    const newest = Sync.tips(a.disk.names())[0];
    w.toB({ pieces: (n) => (n === newest ? [0.5] : [1]) });
    assert.equal((await b.sync()).state, 'synced');
    w.advance(11 * MIN);          // the tablet slept: nobody watched the folder
    assert.equal((await b.sync()).state, 'synced', 'no question straight after a gap');
    assert.equal((await watch(w, b, 9)).state, 'synced');
    assert.equal((await watch(w, b, 1)).state, 'conflict');
  });

  test('while it waits the device looks again by itself, at least once a minute', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1');
    await a.sync();
    const newest = Sync.tips(a.disk.names())[0];
    w.toB({ pieces: (n) => (n === newest ? [0.5] : [1]) });
    await b.sync();
    const waits = b.timers.delays();
    assert.ok(waits.length >= 1 && waits.every((ms) => ms <= MIN), 'a look within a minute: ' + waits);
    assert.equal(w.now() > 0, true);
  });

  test('a key file still arriving: joining says to wait, and works once it is whole', async () => {
    const w = world();
    const a = w.device('PC', { records: ['a0'] });
    const b = w.device('Tablet');
    await a.engine.connect();
    await a.engine.setUp({ passphrase: PASS, deviceName: 'PC' });
    const keyName = N.currentKey(a.disk.names());
    const plan = { pieces: (n) => (n === keyName ? [0.5, 1] : [1]) };
    carry(a.disk, b.disk, plan);
    await b.engine.connect();
    const r = await b.engine.join({ passphrase: PASS, deviceName: 'Tablet' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'still-arriving');
    assert.equal(r.message, 'Files from another device are still arriving in the sync folder: the program that keeps the folder in step may still be copying them. Wait a few minutes, then try again.');
    carry(a.disk, b.disk, plan);
    assert.equal((await b.engine.join({ passphrase: PASS, deviceName: 'Tablet' })).ok, true);
    assert.deepEqual(b.records(), ['a0']);
    // A wrong passphrase is still said to be wrong.
    const c = w.device('Laptop');
    carry(a.disk, c.disk);
    await c.engine.connect();
    assert.equal((await c.engine.join({ passphrase: 'not the passphrase at all', deviceName: 'Laptop' })).code, 'wrong-passphrase');
  });
});

describe('a lag of minutes', () => {
  test('old copies removed before the new ones arrive (the base is gone, the folder empty of copies): nothing asked, then received', async () => {
    const { w, a, b } = await pcAndTablet();
    for (let i = 1; i <= 25; i++) { a.edit('a' + i); await a.sync(); }
    const baseB = (await b.fake.state()).base;
    assert.ok(!a.disk.names().some((n) => { const s = N.parseSnap(n); return s && s.id === baseB; }), 'the PC\'s cleanup removed the tablet\'s base');
    // The program brings the removals first, and the new copies only 5 minutes later.
    w.toB({ skip: (n) => !b.disk.files.has(n) });
    assert.equal(b.disk.names().filter((n) => N.parseSnap(n)).length, 0, 'the tablet\'s folder holds no copy at all for now');
    let s = await b.sync();
    assert.notEqual(s.state, 'conflict');
    s = await watch(w, b, 5);
    assert.equal(s.state, 'synced', 'five minutes of a folder with no copy: nothing asked');
    w.toB({ skip: () => false });
    s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.equal(b.records().length, 26);
    assert.equal(b.conflicts, 0);
    assert.deepEqual(b.errors, []);
  });

  test('copies that arrive out of order (a copy before the one it was made from): no question, the newest is received', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    a.edit('a2'); await a.sync();
    a.edit('a3'); await a.sync();
    const newest = Sync.tips(a.disk.names())[0];
    w.toB({ skip: (n) => !!N.parseSnap(n) && n !== newest });
    assert.equal(Sync.tips(b.disk.names()).length, 2, 'to the tablet the folder looks like two newest copies');
    let s = await b.sync();
    assert.equal(s.state, 'synced');
    s = await watch(w, b, 3);
    assert.equal(s.state, 'synced');
    w.toB({ skip: () => false });
    s = await b.sync();
    assert.deepEqual(b.records(), ['a0', 'a1', 'a2', 'a3']);
    assert.equal(b.conflicts, 0);
  });

  test('a folder whose key file is missing for a while says nothing, and carries on when it is back', async () => {
    const { w, a, b } = await pcAndTablet();
    const keyName = N.currentKey(b.disk.names());
    const keyBytes = b.disk.read(keyName);
    b.disk.remove(keyName);
    let s = await watch(w, b, 5);
    assert.equal(s.state, 'synced', 'not "no synced copy here" while the folder may still be filling');
    b.disk.write(keyName, keyBytes);
    a.edit('a1'); await a.sync(); w.toB();
    s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.deepEqual(b.records(), ['a0', 'a1']);
    // Gone for good (10 minutes of a still folder): now it is said.
    b.disk.remove(keyName);
    s = await watch(w, b, 11);
    assert.equal(s.state, 'needs-rejoin');
    assert.equal(s.error.message, F.WORDS['no-copy-here']);
  });

  test('an attachment that arrives in pieces is received once it is whole, and nothing is lost', async () => {
    const { w, a, b } = await pcAndTablet();
    const PNG = Uint8Array.from([137, 80, 78, 71, 1, 2, 3, 4, 5, 6, 7, 8]);
    a.db.addUpload('p1/scan.png', PNG, 'image/png');
    await a.sync();
    const fileName = a.disk.names().find((n) => N.parseFile(n));
    assert.ok(fileName);
    w.toB({ pieces: (n) => (n === fileName ? [0.5, 1] : [1]) });
    await b.sync();
    assert.equal(b.fake.uploadNames().includes('p1/scan.png'), false, 'not yet: the file is half there');
    w.advance(MIN);
    w.toB({ pieces: (n) => (n === fileName ? [0.5, 1] : [1]) });
    // The half-file failed once; the engine tries it again (its retry wait, or the next change of the file).
    for (let i = 0; i < 4 && !b.fake.uploadNames().includes('p1/scan.png'); i++) { w.advance(2 * MIN); b.timers.fire(); await b.sync(); }
    assert.ok(b.fake.uploadNames().includes('p1/scan.png'), 'received once whole');
    assert.deepEqual(new Uint8Array(await b.fake.stored.uploads.get('p1/scan.png').arrayBuffer()), PNG);
    assert.equal(b.conflicts, 0);
  });
});

describe('the folder that is not the one this device was set up with', () => {
  test('setting up a device that does not sync yet opens the folder window again, even with a folder remembered', async () => {
    const w = world();
    const a = w.device('PC', { records: ['a0'] });
    let opened = 0;
    const adapter = F.createAdapter({ store: memoryStore(), pick: async () => { opened++; return a.disk.handle(); }, available: () => true });
    const engine = Sync.createEngine({ db: a.db, adapter, appVersion: '1.20.0', now: w.now, gate: () => true, timers: manualTimers(), iterations: FAST });
    await engine.connect();
    await engine.connect();      // the person cancelled the Set Up dialog and clicks Set Up again: they may choose another folder
    assert.equal(opened, 2);
    await engine.setUp({ passphrase: PASS, deviceName: 'PC' });
    a.disk.permission = 'prompt';
    await engine.reconnect();    // a device that syncs: the remembered folder is asked about, no folder window
    assert.equal(opened, 2);
    assert.equal(engine.status().state, 'synced');
  });

  test('a different folder chosen at Reconnect is refused before anything in it is used', async () => {
    const { a } = await pcAndTablet();
    const otherDisk = createDisk('PC Sync');      // the same name, another folder
    a.disk.permission = 'prompt';
    a.disk.gone = true;                            // the remembered folder cannot be found: the folder window opens
    const adapterPick = otherDisk.handle();
    // The person picks another folder in the folder window.
    const pickWas = a.adapter;
    assert.ok(pickWas);
    const store = memoryStore();
    const adapter = F.createAdapter({ store, pick: async () => adapterPick, available: () => true });
    const engine = Sync.createEngine({ db: a.db, adapter, appVersion: '1.20.0', now: () => Date.now(), gate: () => true, timers: manualTimers(), iterations: FAST });
    await engine.load();
    const r = await engine.reconnect();
    assert.equal(r.ok, false);
    const s = engine.status();
    assert.equal(s.state, 'needs-sign-in');
    assert.equal(s.error.code, 'wrong-account');
    assert.equal(s.error.message, 'This device syncs through the folder “PC Sync”, but the folder chosen now (“PC Sync”) is a different one. Nothing was changed. Click Reconnect and choose the folder “PC Sync”.');
    assert.deepEqual(otherDisk.names(), [], 'nothing at all was written to the other folder, not even a marker');
    assert.equal(store.m.has('sync:folder'), false, 'the other folder is forgotten again');
  });

  test('the device\'s own folder, emptied, is never taken for a different folder: it is said to hold no synced copy, and stays remembered', async () => {
    const { w, a } = await pcAndTablet();
    for (const n of a.disk.names()) a.disk.remove(n);
    const s = await watch(w, a, 11);
    assert.equal(s.state, 'needs-rejoin');
    assert.equal(s.error.code, 'no-vault');
    assert.notEqual(s.error.code, 'wrong-account');
    assert.deepEqual(a.disk.names(), [], 'nothing written into it');
    assert.ok(a.store.m.has('sync:folder'), 'the folder is still the one this device remembers');
  });
});
