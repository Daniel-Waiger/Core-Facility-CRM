/* folder-world.js — devices that sync through folders kept in step by a pretend file-sync program, for the folder tests that
 * need more than one device (sync-folder-identity.test.js, sync-folder-waiting.test.js).
 *
 * Everything is real except the folders (helpers/fake-folder.js), the database (helpers/sync-fake-db.js) and the clock: the
 * engine (js/sync.js), the folder connection (js/sync-folder.js), the names, the encryption.
 *
 *   const w = world();                  a clock the test moves (w.now, w.advance)
 *   const d = w.device('PC', { records: ['a0'] })
 *     d.disk                            the device's own folder; d.pickDisk is what the folder window gives next
 *     d.engine / d.adapter / d.timers   the live tab
 *     d.reload()                        the app opened again on this device (a new engine and connection over what it stored)
 *     d.sync() / d.status() / d.records() / d.edit(tag)
 *   pcAndTablet()                       the PC sets up, the program brings its files to the tablet, the tablet joins
 *   watch(w, d, minutes)                the device looks again every minute (the app's own one-minute check)
 */
'use strict';

const assert = require('node:assert/strict');
const { loadApp, readSource } = require('./load-module');
const { createDisk, carry } = require('./fake-folder');
const { createFakeDb } = require('./sync-fake-db');
const { manualTimers, PASS, FAST } = require('./sync-world');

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
  w.device = (name, { records = [], settleMs, diskOptions = {} } = {}) => {
    const disk = createDisk(name + ' Sync', Object.assign({ now: w.now }, diskOptions));
    const fake = createFakeDb({ records });
    const db = fake.open();
    const store = memoryStore();
    const d = { name, disk, fake, db, store, pickDisk: disk, conflicts: 0, errors: [] };
    d.build = () => {
      d.adapter = F.createAdapter({ store, pick: async () => d.pickDisk.handle(), available: () => true, now: w.now, settleMs });
      d.timers = manualTimers();
      d.engine = Sync.createEngine({ db, adapter: d.adapter, appVersion: '1.20.0', now: w.now, gate: () => true, timers: d.timers, iterations: FAST });
      d.engine.onChange((s) => {
        if (s.state === 'conflict') d.conflicts += 1;
        if (s.state === 'error' || s.state === 'needs-rejoin' || s.state === 'offline') d.errors.push(s.state + ': ' + (s.error && s.error.message));
      });
    };
    d.build();
    d.reload = async () => { d.engine.stop(); d.build(); await d.engine.load(); };
    d.sync = () => d.engine.syncNow();
    d.status = () => d.engine.status();
    d.records = () => db.records();
    d.edit = (tag) => db.edit(tag);
    return d;
  };
  return w;
}

async function pcAndTablet(opts = {}) {
  const w = world();
  const a = w.device('PC', { records: ['a0'], ...(opts.pc || {}) });
  const b = w.device('Tablet', { ...(opts.tablet || {}) });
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

const snapNames = (disk) => disk.names().filter((n) => N.parseSnap(n));
const fileNames = (disk) => disk.names().filter((n) => N.parseFile(n));
const keyNames = (disk) => disk.names().filter((n) => N.parseKey(n));

module.exports = { Sync, N, F, MIN, PASS, FAST, world, pcAndTablet, watch, memoryStore, carry, createDisk, snapNames, fileNames, keyNames };
