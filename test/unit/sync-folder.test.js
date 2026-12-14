/* sync-folder.test.js — the folder connection (js/sync-folder.js) against a folder on a pretend disk (helpers/fake-folder.js).
 *
 * What a facility manager is promised by this connection, and what these tests hold it to:
 *   • Nothing is opened and nothing is asked without a click; a folder the browser stopped allowing is one Reconnect away.
 *   • A file the app writes never stands half-written under its real name (with "move": the name appears only when the file is
 *     whole; without it: the name holds an empty file until the end, never one of the full size).
 *   • Only the app's own sync files are listed, read, written or removed: the person's files, a sync program's temporary files
 *     and conflict copies are never touched.
 *   • A different folder can be told from the one a device was set up with (the marker file), and the marker is never written
 *     where it could clash with another device's.
 *   • Every failure has one of the three kinds the engine acts on, in a sentence of the app's own.
 * And the owner's ruling about Google: the app never ships a Google Client ID of its own.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, readSource } = require('./helpers/load-module');
const { createDisk, err } = require('./helpers/fake-folder');

loadApp(['consts', 'sync']);
const Sync = globalThis.Sync;
const SRC = readSource('sync-folder');

/* Loads js/sync-folder.js against a window of our own. Every browser tool that could reach a folder, the network, storage or the
   page is a trap that records its use. */
function load(win = {}) {
  const touched = [];
  const trap = (name) => new Proxy(function () {}, {
    apply() { touched.push(name); throw new Error(name + ' used'); },
    construct() { touched.push(name); throw new Error(name + ' used'); },
    get(_, k) { touched.push(name + '.' + String(k)); return undefined; },
  });
  const registered = [];
  const w = Object.assign({
    Sync: { registerAdapter: (a) => registered.push(a), names: Sync.names },
    showDirectoryPicker: trap('showDirectoryPicker'), DB: trap('DB'), fetch: trap('fetch'), XMLHttpRequest: trap('XMLHttpRequest'),
    document: trap('document'), indexedDB: trap('indexedDB'), localStorage: trap('localStorage'),
  }, win);
  new Function('window', SRC)(w);
  return { w, registered, touched, F: w.__CFT_SYNC_FOLDER__ };
}
const F = load({ __CFT_TEST_HOOKS__: true, crypto: globalThis.crypto }).F;

// A store like DB.syncStore, in memory (what is stored is copied, as IndexedDB does, except a folder handle, kept as it is).
function memoryStore() {
  const m = new Map();
  return {
    m,
    async get(k) { return m.get(k); },
    async set(k, v) { m.set(k, v); },
    async del(k) { m.delete(k); },
  };
}

// An adapter over one disk. `picks` lists the folders the folder window gives, in turn (a person choosing); `picked` counts.
function setup({ disk = createDisk('Facility Sync'), picks = null, available = true } = {}) {
  const store = memoryStore();
  const queue = picks ? picks.slice() : null;
  const opened = [];
  const pick = async (o) => {
    opened.push(o);
    const next = queue ? queue.shift() : disk;
    if (next === 'cancel') throw err('AbortError', 'The user aborted a request.');
    return next.handle();
  };
  const adapter = F.createAdapter({ store, pick, available: () => available });
  return { disk, store, adapter, opened };
}

const snap = (seq, id = 'abcdefgh') => Sync.names.snap({ seq, id, parents: ['0'] });
const KEY = Sync.names.key(1, 'keykeyke');
const FILE = Sync.names.file('0123456789abcdef0123456789abcdef');
const bytes = (n, v = 7) => new Uint8Array(n).fill(v);
const kindOf = async (p) => { try { await p; return 'ok'; } catch (e) { return e.kind + ':' + e.code; } };

describe('loading the file', () => {
  test('registers one adapter, the folder, and touches no folder, storage, page or network', () => {
    const { registered, touched, w } = load();
    assert.equal(registered.length, 1);
    const a = registered[0];
    assert.equal(a.id, 'folder');
    assert.equal(a.label, 'A Folder on This Device');
    assert.equal(a.noun, 'the sync folder');
    assert.equal(a.settleMs, 10 * 60 * 1000);
    for (const f of ['signIn', 'signOut', 'keepPlace', 'dropPlace', 'account', 'list', 'get', 'put', 'remove', 'unavailable']) assert.equal(typeof a[f], 'function', f);
    assert.equal(a.accountKey, undefined, 'no id of its own names a folder: the folder is the one the browser remembers, and one chosen again is checked by what it holds');
    assert.deepEqual(touched, [], 'nothing used at load');
    assert.deepEqual(Object.keys(w).sort(), ['DB', 'Sync', 'XMLHttpRequest', 'document', 'fetch', 'indexedDB', 'localStorage', 'showDirectoryPicker'], 'nothing attached to window');
  });

  test('registers nothing in the demo sandbox, and nothing beside a stand-in a test hands over', () => {
    assert.equal(load({ IS_DEMO: true }).registered.length, 0);
    assert.equal(load({ __CFT_TEST_HOOKS__: true, __CFT_SYNC_TEST_ADAPTER__: {} }).registered.length, 0);
    assert.equal(load({ __CFT_SYNC_TEST_ADAPTER__: {} }).registered.length, 1, 'the stand-in counts only under the test hooks');
    assert.equal(load().w.__CFT_SYNC_FOLDER__, undefined, 'the helpers exist only under the hooks');
    assert.equal(load({ __CFT_TEST_HOOKS__: 'true' }).w.__CFT_SYNC_FOLDER__, undefined);
  });

  test('a browser without folder access is told so, in one sentence, and the connection says why it cannot be used', async () => {
    const none = load({ showDirectoryPicker: undefined }).registered[0];
    assert.equal(none.unavailable(), 'This browser cannot keep a folder in step with the app. Use Chrome or Edge, on a PC or an Android tablet, for this connection.');
    assert.equal(load({ showDirectoryPicker: () => {} }).registered[0].unavailable(), '');
    const { adapter } = setup({ available: false });
    assert.equal(await kindOf(adapter.signIn({ interactive: true })), 'other:unsupported');
  });

  test('the test seams (a shorter settle wait, a shorter time before a folder is gone for good, reviving a stored pretend folder) work only under the test hooks', () => {
    const plain = load({ __CFT_SYNC_FOLDER_SETTLE_MS__: 5, __CFT_SYNC_FOLDER_GONE_MS__: 0, __CFT_SYNC_FOLDER_REVIVE__: () => null, showDirectoryPicker: () => {} });
    assert.equal(plain.registered[0].settleMs, 10 * 60 * 1000, 'the app\'s own 10 minutes without the hooks');
    assert.match(SRC, /const testGoneMs = HOOKS && /);
    const hooked = load({ __CFT_TEST_HOOKS__: true, __CFT_SYNC_FOLDER_SETTLE_MS__: 5, crypto: globalThis.crypto });
    assert.equal(hooked.F.adapter.settleMs, 5);
    assert.match(SRC, /const revive = HOOKS && typeof global\.__CFT_SYNC_FOLDER_REVIVE__ === 'function'/);
    assert.match(SRC, /const testSettleMs = HOOKS && /);
  });

  test('it makes no network request of any kind: no fetch, no XMLHttpRequest, no address in the file', () => {
    const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(code, /fetch\(|XMLHttpRequest|https?:\/\/|sendBeacon|WebSocket|EventSource/);
    assert.doesNotMatch(code, /console\.|innerHTML|insertAdjacentHTML/);
  });

  test('the registration is the last thing in the file, never in the demo, never beside a stand-in', () => {
    assert.match(SRC, /if \(global\.IS_DEMO\) return;\s*if \(HOOKS && global\.__CFT_SYNC_TEST_ADAPTER__\) return;\s*if \(!global\.Sync[^\n]*\n\s*global\.Sync\.registerAdapter\(adapter\);\s*\}\)\(window\);\s*$/);
  });
});

describe('choosing the folder and the browser\'s permission', () => {
  test('without a click nothing is opened or asked: no folder chosen, or a folder the browser no longer allows, is "Reconnect"', async () => {
    const { adapter, disk, store, opened } = setup();
    assert.equal(await kindOf(adapter.signIn({ interactive: false })), 'auth:no-folder');
    await adapter.signIn({ interactive: true, choose: true });
    assert.equal(opened.length, 1);
    disk.permission = 'prompt';   // the browser was closed and opened again
    const asked = disk.requests;
    assert.equal(await kindOf(adapter.signIn({ interactive: false })), 'auth:permission');
    assert.equal(disk.requests, asked, 'no permission prompt without a click');
    assert.equal(opened.length, 1, 'no folder window without a click');
    assert.ok(store.m.has('sync:folder'), 'the folder is still remembered');
    disk.permission = 'granted';
    assert.equal(await kindOf(adapter.signIn({ interactive: false })), 'ok');
  });

  test('a click opens the folder window once; later a click only asks permission again on the folder remembered', async () => {
    const { adapter, disk, store, opened } = setup();
    assert.deepEqual(await adapter.signIn({ interactive: true, choose: true }), { picked: true });
    assert.deepEqual(opened, [{ mode: 'readwrite', id: 'cft-sync-folder' }]);
    assert.equal(store.m.get('sync:folder').handle.name, 'Facility Sync');
    assert.equal(await adapter.account(), 'Facility Sync');
    disk.permission = 'prompt';
    assert.deepEqual(await adapter.signIn({ interactive: true }), { picked: false });   // Reconnect
    assert.equal(opened.length, 1, 'no folder window: the remembered folder is asked about');
    assert.equal(disk.permission, 'granted');
    // Setting up a device that does not sync yet chooses again.
    await adapter.signIn({ interactive: true, choose: true });
    assert.equal(opened.length, 2);
  });

  test('a person who closes the folder window, or does not allow changes, changes nothing and is told so', async () => {
    const s1 = setup({ picks: ['cancel'] });
    assert.equal(await kindOf(s1.adapter.signIn({ interactive: true })), 'auth:not-chosen');
    assert.equal(s1.store.m.has('sync:folder'), false);
    const readOnlyDisk = createDisk('Read Only');
    readOnlyDisk.permission = 'prompt'; readOnlyDisk.grant = 'denied';
    const s2 = setup({ picks: [readOnlyDisk] });
    assert.equal(await kindOf(s2.adapter.signIn({ interactive: true })), 'auth:denied');
    assert.equal(s2.store.m.has('sync:folder'), false, 'a folder that cannot be changed is not remembered');
    // A remembered folder whose permission is refused at Reconnect.
    const s3 = setup();
    await s3.adapter.signIn({ interactive: true, choose: true });
    s3.disk.permission = 'prompt'; s3.disk.grant = 'denied';
    assert.equal(await kindOf(s3.adapter.signIn({ interactive: true })), 'auth:denied');
  });

  test('a browser that wants a click first is answered "click again"', async () => {
    const store = memoryStore();
    const adapter = F.createAdapter({ store, pick: async () => { throw err('SecurityError', 'Must be handling a user gesture.'); } });
    assert.equal(await kindOf(adapter.signIn({ interactive: true })), 'auth:click-again');
  });

  test('a remembered folder that is gone (moved or deleted) is chosen again at the click', async () => {
    const first = createDisk('Facility Sync');
    const other = createDisk('Moved Here');
    const { adapter, opened } = setup({ picks: [first, other] });
    await adapter.signIn({ interactive: true, choose: true });
    first.gone = true;
    assert.equal(await kindOf(adapter.signIn({ interactive: false })), 'ok', 'without a click the folder is not looked at: the listing says it is gone');
    assert.equal(await kindOf(adapter.list('')), 'offline:gone');
    await adapter.signIn({ interactive: true });
    assert.equal(opened.length, 2, 'the folder window opened again');
    assert.equal(await adapter.account(), 'Moved Here');
  });

  test('turning off forgets the folder on this device and deletes no file', async () => {
    const { adapter, disk, store } = setup();
    disk.write(snap(1), bytes(50));
    disk.write('notes.txt', bytes(5));
    await adapter.signIn({ interactive: true });
    await adapter.signOut();
    assert.equal(store.m.has('sync:folder'), false);
    assert.deepEqual(disk.names(), ['notes.txt', snap(1)].sort());
    assert.equal(await kindOf(adapter.list('')), 'auth:no-folder');
  });
});

describe('listing, reading, writing and removing', () => {
  async function ready(opts) {
    const s = setup(opts);
    await s.adapter.signIn({ interactive: true, choose: true });
    return s;
  }

  test('the listing holds the sync files only, each with its size; everything else in the folder is left out', async () => {
    const { adapter, disk } = await ready();
    disk.write(snap(1), bytes(100));
    disk.write(KEY, bytes(30));
    disk.write(FILE, bytes(70));
    for (const other of ['notes.txt', 'cft-folder.json', 'cft-part-abcd1234.tmp', snap(2) + '.crswap', snap(1).replace('.cft', ' (1).cft'), 'snap-broken.cft', 'desktop.ini']) disk.write(other, bytes(9));
    const listed = await adapter.list('');
    assert.deepEqual(listed.map((e) => [e.name, e.size]).sort(), [[FILE, 70], [KEY, 30], [snap(1), 100]].sort());
    for (const e of listed) assert.equal(F.nameOfRef(e.ref), e.name);
  });

  test('a file that changes gets another reference (so a copy that did not open is read again once it has grown)', async () => {
    const { adapter, disk } = await ready();
    disk.write(snap(1), bytes(10));
    const a = (await adapter.list(''))[0].ref;
    assert.equal((await adapter.list(''))[0].ref, a, 'the same file, the same reference');
    disk.write(snap(1), bytes(20));
    assert.notEqual((await adapter.list(''))[0].ref, a);
  });

  test('with "move": the real name appears only when the file is whole, from a temporary name nobody lists', async () => {
    const { adapter, disk } = await ready();
    const big = bytes(F.CHUNK * 2 + 123, 3);
    const seen = [];
    const progress = [];
    const ref = await adapter.put(snap(1), big, {
      onProgress: (n) => { progress.push(n); seen.push([disk.sizeOf(snap(1)), disk.names().filter((x) => x.startsWith('cft-part-') && !x.endsWith('.crswap')).length]); },
    });
    for (const [size, temps] of seen) { assert.equal(size, null, 'the real name does not exist while the file is written'); assert.equal(temps, 1); }
    assert.deepEqual(progress, [F.CHUNK, F.CHUNK * 2, big.length]);
    assert.equal(disk.sizeOf(snap(1)), big.length);
    assert.deepEqual(disk.names().filter((x) => x.startsWith('cft-part-') || x.endsWith('.crswap')), [], 'no temporary file is left');
    assert.equal(F.nameOfRef(ref), snap(1));
    assert.deepEqual(new Uint8Array(await adapter.get(ref)), big);
  });

  test('without "move": the real name holds an EMPTY file while it is written, never one of the full size; a stopped write leaves nothing', async () => {
    const disk = createDisk('No Move', { move: false });
    const { adapter } = await ready({ disk });
    const big = bytes(F.CHUNK + 5, 4);
    const sizes = [];
    await adapter.put(snap(1), big, { onProgress: () => sizes.push(disk.sizeOf(snap(1))) });
    assert.deepEqual(sizes, [0, 0], 'empty until the end');
    assert.equal(disk.sizeOf(snap(1)), big.length);
    // A write stopped half-way (sync turned off): the half-made file is removed again.
    const ctl = new AbortController();
    const r = await kindOf(adapter.put(snap(2), big, { signal: ctl.signal, onProgress: () => ctl.abort() }));
    assert.equal(r, 'other:cancelled');
    assert.deepEqual(disk.names().filter((n) => n.includes(snap(2))), [], 'neither the file nor the browser\'s .crswap is left');
  });

  test('with "move": a write stopped half-way leaves no temporary file behind', async () => {
    const { adapter, disk } = await ready();
    const ctl = new AbortController();
    const r = await kindOf(adapter.put(snap(1), bytes(F.CHUNK * 2), { signal: ctl.signal, onProgress: () => ctl.abort() }));
    assert.equal(r, 'other:cancelled');
    assert.deepEqual(disk.names(), [], 'neither the temporary file, its .crswap, nor the real name');
  });

  test('a browser whose "move" refuses is used without it from then on', async () => {
    const disk = createDisk('Refusing Move');
    const dir = disk.handle();
    const real = dir.getFileHandle;
    let calls = 0;
    dir.getFileHandle = async (name, o) => {
      const fh = await real.call(dir, name, o);
      fh.move = async () => { calls++; throw err('NotSupportedError'); };
      return fh;
    };
    const adapter = F.createAdapter({ store: memoryStore(), pick: async () => dir });
    await adapter.signIn({ interactive: true });
    await adapter.put(snap(1), bytes(10));
    await adapter.put(snap(2), bytes(12));
    assert.equal(calls, 1, 'tried once, then written straight under the real name');
    assert.equal(disk.sizeOf(snap(1)), 10);
    assert.equal(disk.sizeOf(snap(2)), 12);
    assert.deepEqual(disk.names().filter((x) => x.startsWith('cft-part-')), [], 'the temporary file is removed');
  });

  test('a name already in the folder is never written over', async () => {
    const { adapter, disk } = await ready();
    disk.write(FILE, bytes(5, 1));
    assert.equal(await kindOf(adapter.put(FILE, bytes(9, 2))), 'other:exists');
    assert.deepEqual(disk.read(FILE), bytes(5, 1));
  });

  test('only the engine\'s own names are written, read or removed', async () => {
    const { adapter, disk } = await ready();
    disk.write('notes.txt', bytes(3));
    assert.equal(await kindOf(adapter.put('notes.txt', bytes(3))), 'other:internal');
    assert.equal(await kindOf(adapter.get(F.refOf('notes.txt', 3, 1))), 'other:internal');
    assert.equal(await kindOf(adapter.remove(F.refOf('notes.txt', 3, 1))), 'other:internal');
    assert.equal(await kindOf(adapter.remove('nonsense')), 'other:internal');
    assert.deepEqual(disk.read('notes.txt'), bytes(3));
  });

  test('reading reports progress and returns the file as it is now; a file gone is "not-found", a folder gone is "offline"', async () => {
    const { adapter, disk } = await ready();
    disk.write(snap(1), bytes(250000, 9));
    const [e] = await adapter.list('');
    const seen = [];
    const got = new Uint8Array(await adapter.get(e.ref, { expectedSize: 10, onProgress: (n) => seen.push(n) }));
    assert.equal(got.length, 250000, 'what is there now, whatever the listing said');
    assert.deepEqual(seen, [100000, 200000, 250000]);
    disk.remove(snap(1));
    assert.equal(await kindOf(adapter.get(e.ref)), 'other:not-found');
    disk.gone = true;
    assert.equal(await kindOf(adapter.get(e.ref)), 'offline:gone');
    assert.equal(await kindOf(adapter.list('')), 'offline:gone');
    assert.equal(await kindOf(adapter.put(snap(3), bytes(3))), 'offline:gone');
  });

  test('a folder the browser stopped allowing is "auth" for every operation', async () => {
    const { adapter, disk } = await ready();
    disk.write(snap(1), bytes(3));
    const [e] = await adapter.list('');
    disk.permission = 'prompt';
    for (const p of [adapter.list(''), adapter.get(e.ref), adapter.put(snap(2), bytes(3)), adapter.remove(e.ref)]) assert.equal(await kindOf(p), 'auth:permission');
  });

  test('removing a file that is already gone counts as removed', async () => {
    const { adapter, disk } = await ready();
    disk.write(snap(1), bytes(3));
    const [e] = await adapter.list('');
    await adapter.remove(e.ref);
    await adapter.remove(e.ref);
    assert.equal(disk.sizeOf(snap(1)), null);
  });
});

describe('which folder this is: the folder the browser remembers, and one chosen again is held until it is checked', () => {
  test('no file of the app\'s names the folder: setting up, writing the first key file and every other write leave no marker', async () => {
    const { adapter, disk } = setup();
    await adapter.signIn({ interactive: true, choose: true });
    assert.deepEqual(disk.names(), [], 'choosing a folder writes nothing into it');
    await adapter.put(KEY, bytes(40));
    await adapter.put(snap(1), bytes(5));
    assert.deepEqual(disk.names(), [KEY, snap(1)].sort(), 'only the sync files themselves: no cft-folder.json, no other file');
  });

  test('a folder a device that syncs chooses again is HELD: used now, remembered only at keepPlace', async () => {
    const first = createDisk('Facility Sync');
    const moved = createDisk('Facility Sync (moved)');
    const { adapter, store, opened } = setup({ picks: [first, moved] });
    await adapter.signIn({ interactive: true, choose: true });
    assert.equal(store.m.get('sync:folder').handle.disk, first);
    first.gone = true;
    assert.deepEqual(await adapter.signIn({ interactive: true }), { picked: true }, 'the remembered folder is gone: the window opened');
    assert.equal(opened.length, 2);
    assert.equal(await adapter.account(), 'Facility Sync (moved)', 'in use for this sign-in');
    assert.equal(store.m.get('sync:folder').handle.disk, first, 'not remembered yet');
    await adapter.keepPlace();
    assert.equal(store.m.get('sync:folder').handle.disk, moved, 'remembered once the engine has checked it');
    await adapter.keepPlace();
    assert.equal(store.m.get('sync:folder').handle.disk, moved, 'a second keepPlace changes nothing');
  });

  test('RULE (item 16): a folder refused after it was chosen again never makes the device forget the folder it remembers', async () => {
    const right = createDisk('Facility Sync');
    const wrong = createDisk('Some Other Folder');
    const { adapter, store } = setup({ picks: [right, wrong, wrong] });
    await adapter.signIn({ interactive: true, choose: true });
    right.gone = true;
    await adapter.signIn({ interactive: true });
    assert.equal(await adapter.account(), 'Some Other Folder');
    await adapter.dropPlace();
    assert.equal(store.m.get('sync:folder').handle.disk, right, 'the right folder is still remembered');
    assert.equal(await adapter.account(), 'Facility Sync', 'and in use again');
    right.gone = false;
    assert.equal(await kindOf(adapter.signIn({ interactive: false })), 'ok', 'the next check reaches it without a click');
    assert.deepEqual(wrong.names(), [], 'nothing was written to the other folder');
    // A reload before the engine answered: the held folder is simply not remembered.
    right.gone = true;
    await adapter.signIn({ interactive: true });
    const again = F.createAdapter({ store, pick: async () => { throw new Error('no window'); } });
    await again.signIn({ interactive: false });
    assert.equal(await again.account(), 'Facility Sync');
  });

  test('the very folder remembered, chosen again in the window (the browser says it is the same entry), is not held', async () => {
    const disk = createDisk('Facility Sync');
    const { adapter, store } = setup({ picks: [disk, disk] });
    await adapter.signIn({ interactive: true, choose: true });
    // The remembered handle cannot reach the folder (as after a drive letter changed and back), and the window gives the folder.
    const real = store.m.get('sync:folder').handle;
    real.requestPermission = async () => { throw err('NotFoundError'); };
    const r = await adapter.signIn({ interactive: true });
    assert.deepEqual(r, { picked: false }, 'the same entry is the folder remembered, not a new choice');
    assert.equal(store.m.get('sync:folder').handle.disk, disk);
  });

  test('with no folder remembered any more (site data cleared), a folder chosen without "choose" is held too', async () => {
    const { adapter, store } = setup();
    assert.deepEqual(await adapter.signIn({ interactive: true }), { picked: true });
    assert.equal(store.m.has('sync:folder'), false);
    await adapter.dropPlace();
    assert.equal(await kindOf(adapter.list('')), 'auth:no-folder', 'dropped: no folder is in use');
  });

  test('a "cft-folder.json" an earlier build wrote is ignored: never listed, read, written or removed', async () => {
    const { adapter, disk } = setup();
    disk.write('cft-folder.json', new TextEncoder().encode('{"kind":"core-facility-sync-folder","id":"' + 'a'.repeat(32) + '"}'));
    await adapter.signIn({ interactive: true, choose: true });
    assert.deepEqual(await adapter.list(''), []);
    assert.equal(await kindOf(adapter.remove(F.refOf('cft-folder.json', 1, 1))), 'other:internal');
    assert.ok(disk.names().includes('cft-folder.json'));
  });

  test('the account is the folder\'s name; nothing is known before a folder is chosen', async () => {
    const { adapter } = setup();
    assert.equal(await adapter.account(), null);
    await adapter.signIn({ interactive: true, choose: true });
    assert.equal(await adapter.account(), 'Facility Sync');
  });
});

describe('a folder that cannot be found', () => {
  test('missing for a moment is "offline"; missing at every look for 5 minutes is gone for good ("auth", placeGone): Reconnect', async () => {
    let t = Date.UTC(2026, 11, 14, 9, 0, 0);
    const disk = createDisk('Facility Sync');
    const store = memoryStore();
    const adapter = F.createAdapter({ store, pick: async () => disk.handle(), now: () => t });
    await adapter.signIn({ interactive: true, choose: true });
    disk.write(snap(1), bytes(3));
    disk.gone = true;
    assert.equal(await kindOf(adapter.list('')), 'offline:gone');
    t += F.GONE_FOR_GOOD_MS - 1;
    assert.equal(await kindOf(adapter.list('')), 'offline:gone', 'not yet');
    t += 1;
    let e; try { await adapter.list(''); } catch (x) { e = x; }
    assert.equal(e.kind + ':' + e.code, 'auth:moved');
    assert.equal(e.placeGone, true);
    assert.equal(e.message, F.SAYS.moved);
    assert.equal(await kindOf(adapter.put(snap(2), bytes(3))), 'auth:moved', 'every operation says so');
    // It comes back: an ordinary check carries on, and the count starts again.
    disk.gone = false;
    assert.equal((await adapter.list('')).length, 1);
    disk.gone = true;
    assert.equal(await kindOf(adapter.list('')), 'offline:gone');
  });

  test('RULE: a NotFoundError while writing into a folder that can still be reached is about a file, never "the folder is gone"', async () => {
    const disk = createDisk('Facility Sync');
    const dir = disk.handle();
    const real = dir.getFileHandle;
    dir.getFileHandle = async (name, o) => {
      const fh = await real.call(dir, name, o);
      if (name.startsWith('cft-part-')) fh.createWritable = async () => { throw err('NotFoundError'); };   // another program removed it
      return fh;
    };
    const adapter = F.createAdapter({ store: memoryStore(), pick: async () => dir });
    await adapter.signIn({ interactive: true, choose: true });
    assert.equal(await kindOf(adapter.put(snap(1), bytes(5))), 'other:not-found');
    disk.gone = true;
    assert.equal(await kindOf(adapter.put(snap(2), bytes(5))), 'offline:gone');
  });
});

describe('what real disks do (review 3, items 13 and 14)', () => {
  async function ready(opts) {
    const s = setup(opts);
    await s.adapter.signIn({ interactive: true, choose: true });
    return s;
  }

  test('a sub-folder, even one named like a sync file, is never listed, read or removed', async () => {
    const { adapter, disk } = await ready();
    disk.mkdir(snap(5));
    disk.mkdir(KEY);
    disk.write(snap(1), bytes(10));
    assert.deepEqual((await adapter.list('')).map((e) => e.name), [snap(1)]);
    assert.ok(disk.dirs.has(snap(5)) && disk.dirs.has(KEY));
  });

  test('the listing is not in the order the files were written in, and nothing depends on that order', async () => {
    const { adapter, disk } = await ready();
    const names = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => snap(n));
    for (const n of names) disk.write(n, bytes(3));
    const listed = (await adapter.list('')).map((e) => e.name);
    assert.notDeepEqual(listed, names, 'scrambled');
    assert.deepEqual(listed.slice().sort(), names);
  });

  test('RULE: a file read short (an online-only file whose download stopped) is "not-readable", never the bytes that came', async () => {
    const { adapter, disk } = await ready();
    disk.write(snap(1), bytes(50000, 5));
    disk.cloudOnly(snap(1), { stops: 1 });
    const [e] = await adapter.list('');
    assert.equal(await kindOf(adapter.get(e.ref)), 'other:not-readable');
    const again = new Uint8Array(await adapter.get(e.ref));   // the download finished this time (slowly, in small pieces)
    assert.deepEqual(again, bytes(50000, 5));
  });

  test('a file held by another program for a moment is listed with no size, and read once it is free', async () => {
    const { adapter, disk } = await ready();
    disk.write(snap(1), bytes(12));
    disk.lock(snap(1), 2);
    assert.deepEqual((await adapter.list('')).map((e) => [e.name, e.size]), [[snap(1), null]]);
    const [e] = await adapter.list('').catch(() => [null]);
    assert.equal(e.size, null);
    assert.equal((await adapter.list(''))[0].size, 12);
    assert.deepEqual(new Uint8Array(await adapter.get(e.ref)), bytes(12));
  });

  test('RULE: a written file that is not there at its full size afterwards is removed again, and the write fails', async () => {
    const disk = createDisk('Short Writes');
    const dir = disk.handle();
    const real = dir.getFileHandle;
    dir.getFileHandle = async (name, o) => {
      const fh = await real.call(dir, name, o);
      const make = fh.createWritable;
      fh.createWritable = async () => {
        const wr = await make.call(fh);
        const write = wr.write;
        let first = true;
        wr.write = async (chunk) => { if (first) { first = false; return write(chunk.subarray(0, chunk.length - 1)); } return write(chunk); };   // a byte lost
        return wr;
      };
      return fh;
    };
    const adapter = F.createAdapter({ store: memoryStore(), pick: async () => dir });
    await adapter.signIn({ interactive: true, choose: true });
    assert.equal(await kindOf(adapter.put(snap(1), bytes(20))), 'other:write-failed');
    assert.equal(disk.sizeOf(snap(1)), null, 'the short file is removed again');
  });

  test('on a disk that ignores letter case, a name that differs only in case is the same file, and is never written over', async () => {
    const disk = createDisk('Windows Folder', { caseInsensitive: true });
    const { adapter } = await ready({ disk });
    disk.write(snap(1).toUpperCase(), bytes(7, 1));
    assert.deepEqual(await adapter.list(''), [], 'not one of the app\'s names as it stands');
    assert.equal(await kindOf(adapter.put(snap(1), bytes(9, 2))), 'other:exists');
    assert.deepEqual(disk.read(snap(1).toUpperCase()), bytes(7, 1));
  });
});

describe('what a failure means (classify)', () => {
  const rows = [
    ['NotAllowedError', 'folder', 'auth', 'permission'],
    ['SecurityError', 'file', 'auth', 'permission'],
    ['NotFoundError', 'folder', 'offline', 'gone'],
    ['NotFoundError', 'file', 'other', 'not-found'],
    ['NoModificationAllowedError', 'file', 'other', 'busy'],
    ['QuotaExceededError', 'file', 'other', 'full'],
    ['NotReadableError', 'file', 'other', 'not-readable'],
    ['InvalidStateError', 'file', 'other', 'not-readable'],
    ['AbortError', 'file', 'other', 'cancelled'],
    ['TypeMismatchError', 'file', 'other', 'failed'],
  ];
  for (const [name, where, kind, code] of rows) {
    test(`${name} on a ${where} is ${kind} (${code}), in the app's own words`, () => {
      const e = F.classify(err(name, 'raw browser words <b>'), where);
      assert.equal(e.kind, kind);
      assert.equal(e.code, code);
      assert.equal(e.message, F.SAYS[code]);
      assert.doesNotMatch(e.message, /raw browser words/);
    });
  }
  test('every sentence is plain text and ends with a full stop', () => {
    for (const [code, s] of Object.entries(F.SAYS)) assert.match(s, /^[A-Z][^<>]*\.$/, code);
  });
});

describe('the owner\'s rulings', () => {
  // Every place a Client ID could be shipped from: anything shaped like one anywhere in the text (comments included, so no
  // comment stripping can break on a "//" inside a string), and any non-empty default where the stored Client ID is read or
  // written. The two documentation examples on the card are the only shapes allowed. Answers what it found, as text.
  const EXAMPLE_IDS = new Set(['123456789012-abc123def456.apps.googleusercontent.com', '123456789012-abc123.apps.googleusercontent.com']);
  const KEY_REFS = String.raw`(?:[\w$]+\.)*(?:'sync-gdrive-client-id'|"sync-gdrive-client-id"|\x60sync-gdrive-client-id\x60|CLIENT_ID_KEY|GOOGLE_CLIENT_ID_KEY)`;
  function clientIdFindings(files) {
    const out = [];
    for (const { path: where, text } of files) {
      for (const m of text.matchAll(/[0-9]{4,}-[A-Za-z0-9_]+\.apps\.googleusercontent\.com/g)) {
        if (!EXAMPLE_IDS.has(m[0])) out.push(where + ': a Google Client ID: ' + m[0]);
      }
      // A read of the stored Client ID with a non-empty default after it ("|| 'x'", "?? 'x'"), on the same statement.
      const read = new RegExp(String.raw`(?:getItem\(\s*${KEY_REFS}\s*\)|storedClientId\(\))[^;\n]*?(?:\|\||\?\?)\s*(['"\x60])(?!\1)`, 'g');
      for (const m of text.matchAll(read)) out.push(where + ': a default where the Client ID is read: ' + m[0]);
      // A write of a fixed, non-empty text as the stored Client ID.
      const write = new RegExp(String.raw`setItem\(\s*${KEY_REFS}\s*,\s*(['"\x60])(?!\1)`, 'g');
      for (const m of text.matchAll(write)) out.push(where + ': a fixed Client ID stored: ' + m[0]);
      for (const m of text.matchAll(/DEFAULT_CLIENT_ID\s*=\s*(['"`])([^'"`]*)\1/g)) if (m[2] !== '') out.push(where + ': DEFAULT_CLIENT_ID is not empty');
    }
    return out;
  }
  const fs = require('node:fs');
  const path = require('node:path');
  const ROOT = path.join(__dirname, '..', '..');
  const shipped = () => fs.readdirSync(path.join(ROOT, 'js')).filter((f) => f.endsWith('.js')).map((f) => 'js/' + f).concat(['index.html', 'sw.js'])
    .map((rel) => ({ path: rel, text: fs.readFileSync(path.join(ROOT, rel), 'utf8') }));

  test('RULING: the app never ships a Google Client ID of its own: nothing shaped like one in any file the app is made of, and no default', () => {
    const files = shipped();
    assert.ok(files.length > 20 && files.some((f) => f.path === 'js/app.js') && files.some((f) => f.path === 'sw.js'), 'every file is read');
    assert.deepEqual(clientIdFindings(files), [], 'The owner\'s ruling (2026-12-14): the owner will never pay Google usage for other people, so the app must never ship a default Google Client ID. DEFAULT_CLIENT_ID in js/sync-gdrive.js must stay \'\'; a person who wants Google Drive directly saves their own Client ID on the card.');
    const gdrive = readSource('sync-gdrive');
    assert.match(gdrive, /const DEFAULT_CLIENT_ID = '';/, 'js/sync-gdrive.js declares DEFAULT_CLIENT_ID as an empty text');
    assert.equal((gdrive.match(/DEFAULT_CLIENT_ID\s*=/g) || []).length, 1, 'set in one place only');
  });

  test('the Client ID check catches what an earlier version of it missed (a planted ID, and a "//" inside a string before one)', () => {
    const app = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');
    const plant = (line) => clientIdFindings([{ path: 'js/app.js', text: app + '\n' + line + '\n' }]);
    // The reviewer's case: a Client ID as a localStorage default in js/app.js.
    assert.equal(plant("  const pre = localStorage.getItem('sync-gdrive-client-id') || '987654321098-qwertyuiopasdfghjklzxcvbnm123456.apps.googleusercontent.com';").length, 2);
    // A default that is not shaped like an ID, where the stored one is read or written.
    assert.equal(plant("  const id = UI.storage.getItem(GOOGLE_CLIENT_ID_KEY) ?? `some-default`;").length, 1);
    assert.equal(plant("  UI.storage.setItem(Views.GOOGLE_CLIENT_ID_KEY, 'x');").length, 1);
    assert.equal(plant("  UI.storage.setItem(GOOGLE_CLIENT_ID_KEY, 'shipped-id');").length, 1);
    // An earlier check stripped "//" comments, and so everything after a web address in a string: the ID after it went unseen.
    assert.equal(plant("  const where = 'https://accounts.google.com'; const cid = '555555555555-abcdefg.apps.googleusercontent.com';").length, 1);
    assert.equal(plant("  const DEFAULT_CLIENT_ID = 'x';").length, 1);
    assert.equal(plant("  // e.g. 123456789012-abc123.apps.googleusercontent.com").length, 0, 'the card\'s documentation example');
  });

  test('RULING: the folder is the default connection: registered before Google Drive, so it is offered first', () => {
    const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'index.html'), 'utf8');
    const folder = html.indexOf('js/sync-folder.js'); const gdrive = html.indexOf('js/sync-gdrive.js');
    assert.ok(folder > 0 && gdrive > 0 && folder < gdrive, 'index.html loads sync-folder.js before sync-gdrive.js');
  });
});
