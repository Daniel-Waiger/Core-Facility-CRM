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
    for (const f of ['signIn', 'signOut', 'account', 'accountKey', 'list', 'get', 'put', 'remove', 'unavailable']) assert.equal(typeof a[f], 'function', f);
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

  test('the two test seams (a shorter settle wait, reviving a stored pretend folder) work only under the test hooks', () => {
    const plain = load({ __CFT_SYNC_FOLDER_SETTLE_MS__: 5, __CFT_SYNC_FOLDER_REVIVE__: () => null, showDirectoryPicker: () => {} });
    assert.equal(plain.registered[0].settleMs, 10 * 60 * 1000, 'the app\'s own 10 minutes without the hooks');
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
    await adapter.signIn({ interactive: true });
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
    await adapter.signIn({ interactive: true });
    assert.deepEqual(opened, [{ mode: 'readwrite', id: 'cft-sync-folder' }]);
    assert.equal(store.m.get('sync:folder').handle.name, 'Facility Sync');
    assert.equal(await adapter.account(), 'Facility Sync');
    disk.permission = 'prompt';
    await adapter.signIn({ interactive: true });   // Reconnect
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
    await s3.adapter.signIn({ interactive: true });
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
    await adapter.signIn({ interactive: true });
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
    await s.adapter.signIn({ interactive: true });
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

describe('which folder this is: the marker file', () => {
  test('choosing an empty folder writes nothing; the marker is written with the first key file (set-up), before it, with a random id that stays', async () => {
    const { adapter, disk } = setup();
    await adapter.signIn({ interactive: true });
    assert.equal(await adapter.accountKey(), 'folder:unmarked', 'an empty folder just picked in the window: a name no device stores, so a device that syncs refuses it');
    assert.deepEqual(disk.names(), [], 'choosing a folder writes nothing into it: on a device whose folder has not yet received the other device\'s files, a marker of its own would clash with the one on its way');
    await adapter.put(snap(1), bytes(5));
    assert.equal(disk.sizeOf('cft-folder.json'), null, 'not with a copy');
    disk.remove(snap(1));
    await adapter.put(KEY, bytes(40));
    const k = await adapter.accountKey();
    assert.match(k, /^folder:[0-9a-f]{32}$/);
    assert.equal(await adapter.accountKey(), k);
    assert.equal(F.readMarkerText(new TextDecoder().decode(disk.read('cft-folder.json'))), k.slice(7));
    assert.deepEqual((await adapter.list('')).map((e) => e.name), [KEY], 'the marker is not one of the sync files');
  });

  test('the folder this device remembers, found empty without the window, is unknown (never "a different folder")', async () => {
    const { adapter, disk } = setup();
    await adapter.signIn({ interactive: true });
    await adapter.put(KEY, bytes(40));
    const k = await adapter.accountKey();
    for (const n of disk.names()) disk.remove(n);
    await adapter.signIn({ interactive: false });
    assert.equal(await adapter.accountKey(), null);
    disk.permission = 'prompt';
    await adapter.signIn({ interactive: true });   // Reconnect: the remembered folder, no window
    assert.equal(await adapter.accountKey(), null);
    assert.deepEqual(disk.names(), [], 'nothing written');
    assert.ok(k);
  });

  test('a key file written into a folder that already holds sync files (a passphrase change, a reset) never writes a marker', async () => {
    const { adapter, disk } = setup();
    disk.write(snap(1), bytes(5));
    await adapter.signIn({ interactive: true });
    await adapter.put(Sync.names.key(2, 'secondky'), bytes(40));
    assert.equal(disk.sizeOf('cft-folder.json'), null);
    assert.equal(await adapter.accountKey(), null);
  });

  test('two devices on one shared folder read the same id; another folder has another', async () => {
    const shared = createDisk('Shared');
    const a = setup({ disk: shared }); const b = setup({ disk: shared });
    await a.adapter.signIn({ interactive: true }); await b.adapter.signIn({ interactive: true });
    await a.adapter.put(KEY, bytes(40));
    assert.ok(await a.adapter.accountKey());
    assert.equal(await a.adapter.accountKey(), await b.adapter.accountKey());
    const c = setup({ disk: createDisk('Shared') });
    await c.adapter.signIn({ interactive: true });
    await c.adapter.put(KEY, bytes(40));
    assert.notEqual(await c.adapter.accountKey(), await a.adapter.accountKey(), 'the same name, another folder');
  });

  test('no marker in a folder that already holds sync files: unknown, and nothing is written (the other device\'s may be on its way)', async () => {
    const { adapter, disk } = setup();
    disk.write(KEY, bytes(40));
    await adapter.signIn({ interactive: true });
    assert.equal(await adapter.accountKey(), null);
    assert.equal(disk.sizeOf('cft-folder.json'), null, 'no marker written');
    // A marker this app cannot read is not replaced either.
    disk.write('cft-folder.json', new TextEncoder().encode('{ "kind": "something else" }'));
    assert.equal(await adapter.accountKey(), null);
    assert.equal(new TextDecoder().decode(disk.read('cft-folder.json')), '{ "kind": "something else" }');
    // Once the other device's marker arrives, it is read.
    disk.write('cft-folder.json', new TextEncoder().encode(JSON.stringify({ kind: 'core-facility-sync-folder', id: 'a'.repeat(32) })));
    assert.equal(await adapter.accountKey(), 'folder:' + 'a'.repeat(32));
  });

  test('the account is the folder\'s name; nothing is known before a folder is chosen', async () => {
    const { adapter } = setup();
    assert.equal(await adapter.account(), null);
    assert.equal(await adapter.accountKey(), null);
    await adapter.signIn({ interactive: true });
    assert.equal(await adapter.account(), 'Facility Sync');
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
  test('RULING: the app never ships a Google Client ID of its own (DEFAULT_CLIENT_ID stays empty)', () => {
    const gdrive = readSource('sync-gdrive');
    const m = /const DEFAULT_CLIENT_ID = '([^']*)';/.exec(gdrive);
    assert.ok(m, 'js/sync-gdrive.js declares DEFAULT_CLIENT_ID as a plain text');
    assert.equal(m[1], '', 'The owner\'s ruling (2026-12-14): the owner will never pay Google usage for other people, so the app must never ship a default Google Client ID. DEFAULT_CLIENT_ID in js/sync-gdrive.js must stay \'\'; a person who wants Google Drive directly saves their own Client ID on the card.');
    assert.equal((gdrive.match(/DEFAULT_CLIENT_ID\s*=/g) || []).length, 1, 'set in one place only');
    assert.doesNotMatch(gdrive.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, ''), /\d{6,}-[a-z0-9]+\.apps\.googleusercontent\.com/, 'no Client ID written anywhere in the code');
  });

  test('RULING: the folder is the default connection: registered before Google Drive, so it is offered first', () => {
    const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'index.html'), 'utf8');
    const folder = html.indexOf('js/sync-folder.js'); const gdrive = html.indexOf('js/sync-gdrive.js');
    assert.ok(folder > 0 && gdrive > 0 && folder < gdrive, 'index.html loads sync-folder.js before sync-gdrive.js');
  });
});
