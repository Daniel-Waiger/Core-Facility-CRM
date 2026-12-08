/* sync-world.js — several pretend devices around one pretend cloud folder, for the device-sync engine tests.
 *
 * A "world" is one memory cloud (sync-memory-adapter.js) and any number of devices. A device is a fake database
 * (sync-fake-db.js), and at any moment one live tab on it: a tab's life, the database port for that tab, that tab's adapter and
 * the engine built over the two. `device.reopen()` kills the tab and opens the app again on the same stored data, which is how
 * "the tab died" is tested: the old engine can no longer read or write anything, the new one starts from what was stored.
 *
 * Both sync-engine.test.js (scenarios) and sync-engine-random.test.js (the seeded simulation) build on this.
 */
'use strict';

const { createCloud, createTab, AdapterError, TabDied } = require('./sync-memory-adapter');
const { createFakeDb, decode } = require('./sync-fake-db');

const PASS = 'correct horse battery staple';
const FAST = 1000;       // PBKDF2 rounds in tests (the app's default is 600,000)

// A small seeded generator (mulberry32): the same seed gives the same run.
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Timers that only run when the test says so.
function manualTimers() {
  let next = 1;
  const pending = new Map();
  return {
    set(fn, ms) { const id = next++; pending.set(id, { fn, ms }); return id; },
    clear(id) { pending.delete(id); },
    delays: () => Array.from(pending.values(), (t) => t.ms),
    // Runs every timer now waiting (not the ones they start).
    fire() { const all = Array.from(pending.values()); pending.clear(); for (const t of all) t.fn(); return all.length; },
  };
}

function createWorld(Sync, { seed } = {}) {
  const cloud = createCloud();
  let clock = Date.UTC(2026, 11, 7, 8, 0, 0);
  const now = () => (clock += 1000);
  const random = seed === undefined ? undefined : seeded(seed);
  const devices = [];
  const vaults = new Map();     // key file name → opened keys (for reading copies in assertions)

  function device(name, { records = [], app = '1.16.2', db = {} } = {}) {
    const fake = createFakeDb({ records, ...db });
    const session = { silentOk: true };
    const d = {
      name, fake, app,
      gateOpen: true,
      applied: [],          // every onApplied call
      applying: [],         // every onApplying call
      states: [],           // every state the screen was told, in order
      conflictsSeen: 0,     // how many times a check ended in the conflict state
      timers: manualTimers(),
      tab: null, db: null, adapter: null, engine: null,
    };
    d.boot = () => {
      if (d.tab) d.tab.kill();
      d.tab = createTab();
      d.db = fake.open({ tab: d.tab });
      d.adapter = cloud.device({ tab: d.tab, name, session });
      // `iterations` is an engine option for tests only (the app's engine never gets one): key files made here are quick to open.
      d.engine = Sync.createEngine({ db: d.db, adapter: d.adapter, appVersion: d.app, now, gate: () => d.gateOpen, random, timers: d.timers, iterations: FAST });
      d.engine.onApplied((info) => d.applied.push(info));
      d.engine.onApplying((info) => d.applying.push(info));
      d.engine.onChange((s) => d.states.push(s.state));
      return d;
    };
    // The tab died (or was closed) and the app is opened again on the same device.
    d.reopen = d.boot;
    d.sync = async () => {
      const s = await d.engine.syncNow();
      if (s.state === 'conflict') d.conflictsSeen += 1;
      return s;
    };
    // A check, after every wait the engine has started has run out (the second look for a missing base, a send after a save):
    // what a device that was left alone for a while would show.
    d.syncLater = async () => {
      d.timers.fire();
      const s = await d.engine.syncNow();
      if (s.state === 'conflict') d.conflictsSeen += 1;
      return s;
    };
    d.status = () => d.engine.status();
    d.state = () => d.engine.status().state;
    d.records = () => d.db.records();
    d.stored = () => fake.state();
    d.edit = (tag, opts) => d.db.edit(tag, opts);
    d.setUp = (extra = {}) => d.engine.setUp({ passphrase: PASS, deviceName: name, ...extra });
    d.join = (extra = {}) => d.engine.join({ passphrase: PASS, deviceName: name, ...extra });
    d.boot();
    devices.push(d);
    return d;
  }

  const snapNames = () => cloud.names().filter((n) => Sync.names.parseSnap(n));
  const tips = () => Sync.tips(cloud.names());

  // Opens a copy in the folder the way a device would, for assertions: { header, records, files }.
  async function readCopy(name, passphrase = PASS) {
    const keyName = Sync.names.currentKey(cloud.names());
    if (!vaults.has(keyName + passphrase)) {
      vaults.set(keyName + passphrase, await Sync.crypto.openVault(new TextDecoder().decode(cloud.read(keyName)), passphrase));
    }
    const { header, payload } = await Sync.crypto.open(vaults.get(keyName + passphrase), name, cloud.read(name));
    const content = decode(header.gzip ? await Sync.crypto.decompress(payload) : payload);
    return { header, records: content.records, files: content.files };
  }

  // The name an attachment has in the folder under the key file now in force (null when the folder has no key file).
  async function fileNameOf(storageKey, passphrase = PASS) {
    const keyName = Sync.names.currentKey(cloud.names());
    if (!keyName) return null;
    if (!vaults.has(keyName + passphrase)) {
      vaults.set(keyName + passphrase, await Sync.crypto.openVault(new TextDecoder().decode(cloud.read(keyName)), passphrase));
    }
    return Sync.names.file(await Sync.crypto.fileCode(vaults.get(keyName + passphrase), storageKey));
  }

  // Whether every device listed holds the single newest copy and nothing unsent.
  function converged(list = devices) {
    const t = tips();
    if (t.length !== 1) return false;
    const tip = Sync.names.parseSnap(t[0]);
    return list.every((d) => {
      const s = d.stored();
      return s && s.base === tip.id && s.pending === null && s.syncedRev === d.fake.stored.rev && !d.db.hasUnsavedChanges() && d.state() === 'synced';
    });
  }

  // Everyone syncs, in turn, until all hold the one newest copy. A standing conflict is answered by `answer(device, conflict)`
  // ('mine' or 'theirs'); with no `answer`, a conflict is a failure. `resolve(device, choice, conflict)` may carry the answer
  // out itself (the simulation does, to keep its books). Returns the number of questions answered.
  async function settle({ answer = null, list = devices, rounds = 12, resolve = null } = {}) {
    let questions = 0;
    for (let i = 0; i < rounds; i++) {
      for (const d of list) {
        let s = await d.syncLater();
        if (s.state === 'conflict') {
          if (!answer) throw new Error(`${d.name} was asked to settle a conflict (${s.conflict.reason}) where none was expected`);
          let choice = answer(d, s.conflict);
          if (choice === 'theirs' && !s.conflict.canUseTheirs) choice = 'mine';
          if (choice === 'mine' && !s.conflict.mine) choice = { use: s.conflict.others.find((o) => !o.unreadable && !o.needsAppUpdate).id };
          questions += 1;
          if (resolve) await resolve(d, choice, s.conflict);
          else await d.engine.resolveConflict(choice);
        }
        s = d.status();
        if (s.state === 'update-ready') { d.gateOpen = true; d.engine.poke(); await d.sync(); }
      }
      if (converged(list)) return questions;
    }
    const where = list.map((d) => `${d.name}: ${d.state()} ${JSON.stringify(d.status().error)} base=${d.stored() && d.stored().base}`).join('; ');
    throw new Error(`the devices did not settle. ${where}. tips: ${tips().join(', ')}`);
  }

  // The usual start: the first device sets sync up, every other one joins.
  async function pair(first, ...others) {
    await first.engine.connect();
    const a = await first.setUp();
    if (!a.ok) throw new Error('set-up failed: ' + JSON.stringify(a));
    for (const d of others) {
      await d.engine.connect();
      const r = await d.join();
      if (!r.ok) throw new Error('join failed: ' + JSON.stringify(r));
    }
  }

  function problems() {
    return devices.flatMap((d) => d.fake.problems.map((p) => `${d.name}: ${p}`));
  }

  return { cloud, devices, device, now, snapNames, tips, readCopy, fileNameOf, converged, settle, pair, problems };
}

// The app's real DB (js/db.js) as the engine's port. The engine needs DB.referencedUploadNames (the attachments the database
// refers to); until js/db.js offers it, the same question is asked with SQL here, as Sync.start()'s own port does.
function realPort(DB) {
  if (typeof DB.referencedUploadNames === 'function') return DB;
  const referencedUploadNames = () => DB.rows("SELECT path FROM files WHERE kind='upload' AND path IS NOT NULL AND path != ''").map((r) => String(r.path));
  return new Proxy(DB, { get: (target, key) => (key === 'referencedUploadNames' ? referencedUploadNames : target[key]) });
}

module.exports = { createWorld, seeded, manualTimers, realPort, PASS, FAST, AdapterError, TabDied };
