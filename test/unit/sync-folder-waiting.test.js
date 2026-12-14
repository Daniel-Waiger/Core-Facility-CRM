/* sync-folder-waiting.test.js — waiting for a folder that another program fills, and the ways real programs and disks behave.
 *
 * The folder connection (js/sync-folder.js) with the engine (js/sync.js), on devices whose folders a pretend file-sync program
 * keeps in step (helpers/folder-world.js). Several began as an independent review's failing tests (review 3, items 5, 6, 13, 14);
 * what a person can count on:
 *   • The wait for the folder to settle has an end: a question that has been held back for an hour of watching is asked anyway,
 *     and says that files may still be arriving. A change of a file's time alone (same name, same size) counts as a change.
 *   • A file whose size cannot be read for a moment is unknown, never "another size": this device's own whole copy is never
 *     removed because of it.
 *   • A key file that arrives in pieces, or is held by another program, is waited for, never an error.
 *   • A question shown about one state of the folder is withdrawn when the folder changes under it.
 *   • The wait a connection asks for is capped at a day.
 *   • A leftover of the app's own writing is removed once it is a day old; a sync program's conflict copies, sub-folders and
 *     the person's own files are never touched; two devices' files of one name meeting in the cloud (a conflict copy) lose
 *     nothing; a removed file that the program brings back asks nothing.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { Sync, N, F, MIN, PASS, world, pcAndTablet, watch, carry, createDisk, snapNames, fileNames } = require('./helpers/folder-world');

const PNG = Uint8Array.from([137, 80, 78, 71, 1, 2, 3, 4]);

describe('the wait for the folder to settle has an end (review 3, item 5)', () => {
  test('a waiting question is asked within a bounded time even when the sync program keeps touching one file, and says files may still be arriving', async () => {
    const { w, a, b } = await pcAndTablet();
    a.db.addUpload('p1/scan.png', PNG, 'image/png');
    await a.sync(); w.toB(); await b.sync();
    a.edit('a1'); await a.sync();
    const newest = Sync.tips(a.disk.names())[0];
    // The newest copy is stuck half-way in the tablet's folder, and the tablet has a change of its own.
    w.toB({ pieces: (n) => (n === newest ? [0.5] : [1]) });
    b.edit('b1');
    // The sync program re-writes the attachment's file every 5 minutes with the same bytes and a new time.
    const fileName = fileNames(b.disk)[0];
    let s; let minute = 0;
    for (minute = 1; minute <= 24 * 60; minute++) {
      w.advance(MIN);
      if (minute % 5 === 0) b.disk.write(fileName, b.disk.read(fileName));
      b.timers.fire();
      s = await b.sync();
      if (s.state === 'conflict') break;
    }
    assert.equal(s.state, 'conflict', 'after a whole day the tablet still says "' + s.waiting + '"');
    assert.ok(minute >= 60 && minute <= 62, 'asked after an hour of watching, not before and not much after: minute ' + minute);
    assert.equal(s.conflict.arriving, true, 'the question says files may still be arriving');
    assert.ok(s.conflict.mine, 'this device\'s data can be kept');
    assert.deepEqual(b.records(), ['a0', 'b1'], 'nothing replaced');
  });

  test('a question asked because the folder stayed the same does not say files may still be arriving', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    const newest = Sync.tips(a.disk.names())[0];
    w.toB({ pieces: (n) => (n === newest ? [0.5] : [1]) });
    await b.sync();
    const s = await watch(w, b, 10);
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.arriving, undefined);
  });

  test('only watched time counts towards the end of the wait: the hour does not pass while the device sleeps', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    const newest = Sync.tips(a.disk.names())[0];
    w.toB({ pieces: (n) => (n === newest ? [0.5] : [1]) });
    const fileTouch = () => b.disk.write(newest, b.disk.read(newest));
    // Looked at for 30 minutes (the file touched every 5), then the tablet sleeps for two hours.
    for (let m = 1; m <= 30; m++) { w.advance(MIN); if (m % 5 === 0) fileTouch(); b.timers.fire(); await b.sync(); }
    w.advance(120 * MIN);
    fileTouch();
    assert.notEqual((await b.sync()).state, 'conflict', 'not straight after waking');
    let s;
    for (let m = 1; m <= 29; m++) { w.advance(MIN); if (m % 5 === 0) fileTouch(); b.timers.fire(); s = await b.sync(); }
    assert.notEqual(s.state, 'conflict', 'under an hour watched in all');
    let extra = 0;
    while (s.state !== 'conflict' && extra < 10) { extra++; w.advance(MIN); if (extra % 5 === 0) fileTouch(); b.timers.fire(); s = await b.sync(); }
    assert.equal(s.state, 'conflict');
    assert.ok(extra <= 3, 'asked once an hour has been watched: ' + extra + ' more minutes');
  });

  test('RULE (decided): a change of a file\'s time alone, with the same name and size, starts the quiet time again', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    const newest = Sync.tips(a.disk.names())[0];
    w.toB({ pieces: (n) => (n === newest ? [0.5] : [1]) });
    await b.sync();
    assert.equal((await watch(w, b, 5)).state, 'synced');
    // Rewritten with the very same bytes: only its time changes (a program that sets the full size first and fills it in later
    // looks exactly like this).
    const size = b.disk.sizeOf(newest); const time = b.disk.timeOf(newest);
    b.disk.write(newest, b.disk.read(newest));
    assert.equal(b.disk.sizeOf(newest), size);
    assert.notEqual(b.disk.timeOf(newest), time);
    assert.equal((await b.sync()).state, 'synced', 'looked at straight after the change');
    assert.equal((await watch(w, b, 9)).state, 'synced', '9 minutes after the change of time: not yet');
    assert.equal((await watch(w, b, 1)).state, 'conflict');
  });

  test('the wait a connection asks for is capped at a day (a connection asking two days is asked about after one)', async () => {
    const { w, a, b } = await pcAndTablet({ tablet: { settleMs: 48 * 3600 * 1000 } });
    a.edit('a1'); await a.sync();
    const newest = Sync.tips(a.disk.names())[0];
    w.toB({ pieces: (n) => (n === newest ? [0.5] : [1]) });
    await b.sync();
    let s = await watch(w, b, 24 * 60 - 1);
    assert.equal(s.state, 'synced', 'not before a day of a still folder');
    s = await watch(w, b, 1);
    assert.equal(s.state, 'conflict', 'a still folder for a day: asked');
    assert.equal(s.conflict.arriving, undefined, 'asked because the folder stayed the same, not because the wait ran out');
  });
});

describe('a question shown about another state of the folder', () => {
  test('is withdrawn when the folder changes under it (the new state waits for the folder to settle again)', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    const first = Sync.tips(a.disk.names())[0];
    w.toB({ pieces: (n) => (n === first ? [0.5] : [1]) });
    await b.sync();
    let s = await watch(w, b, 10);
    assert.equal(s.state, 'conflict');
    // Another device sends again, and the new copy arrives cut short too: another question, about a folder that just changed.
    a.edit('a2'); await a.sync();
    const second = Sync.tips(a.disk.names())[0];
    w.toB({ pieces: (n) => (n === second ? [0.5] : n === first ? [0.5] : [1]) });
    s = await watch(w, b, 1);
    assert.equal(s.state, 'synced', 'the question about the old state is withdrawn');
    assert.equal(s.waiting, 'arriving');
    s = await watch(w, b, 10);
    assert.equal(s.state, 'conflict');
    assert.ok(s.conflict.others.some((o) => o.id === N.parseSnap(second).id));
  });
});

describe('this device\'s own copy (review 3, item 6)', () => {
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
    const s = await b.sync();
    const name = locked; locked = false;
    assert.ok(b.disk.files.has(name), 'the tablet deleted its own whole copy, which the PC had already received and built on');
    assert.equal(s.waiting, 'arriving', 'it waits, and says so');
    // Once it can be read: taken up as sent, nothing sent twice.
    w.advance(MIN); b.timers.fire();
    assert.equal((await b.sync()).state, 'synced');
    assert.equal((await b.fake.state()).pending, null);
    assert.equal(snapNames(b.disk).filter((n) => !a.disk.names().includes(n)).length, 0, 'no second copy of the same change');
  });
});

describe('a key file that arrives in pieces after a passphrase change on another device', () => {
  test('half there, or held by another program: waited for, never an error; whole: noted, and sync carries on', async () => {
    const { w, a, b } = await pcAndTablet();
    assert.equal((await a.engine.changePassphrase(PASS, 'another long passphrase')).ok, true);
    const k2 = N.currentKey(a.disk.names());
    w.toB({ pieces: (n) => (n === k2 ? [0.5, 1] : [1]) });
    assert.equal(N.currentKey(b.disk.names()), k2);
    let s = await b.sync();
    assert.equal(s.state, 'synced', 'half a key file: ' + JSON.stringify(s.error));
    assert.equal(s.waiting, 'arriving');
    w.toB({ pieces: (n) => (n === k2 ? [0.5, 1] : [1]) });
    b.disk.lock(k2, 2);                       // whole now, but another program holds it for two reads
    w.advance(MIN); b.timers.fire();
    s = await b.sync();
    assert.equal(s.state, 'synced', 'held by another program: ' + JSON.stringify(s.error));
    assert.equal(s.waiting, 'arriving');
    assert.deepEqual(b.errors, []);
    w.advance(MIN); b.timers.fire();
    a.edit('a1'); await a.sync(); w.toB();
    s = await b.sync();
    s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.equal((await b.fake.state()).keyName, k2);
    assert.deepEqual(b.records(), ['a0', 'a1']);
  });
});

describe('leftovers of the app\'s own writing (item 10)', () => {
  test('a temporary file or a .crswap of the app\'s own names is removed once a day old; anything else is never touched', async () => {
    const { w, b } = await pcAndTablet();
    const snapName = snapNames(b.disk)[0];
    const keep = ['notes.txt', 'desktop.ini', 'cft-folder.json', snapName.replace('.cft', ' (1).cft'), 'cft-part-short.tmp', 'other.crswap', 'snap-broken.cft.crswap'];
    const old = ['cft-part-0123456789abcdef.tmp', 'cft-part-0123456789abcdef.tmp.crswap', snapName + '.crswap'];
    for (const n of keep.concat(old)) b.disk.write(n, Uint8Array.of(1, 2, 3));
    await watch(w, b, 2);
    for (const n of keep.concat(old)) assert.ok(b.disk.names().includes(n), 'young: still there: ' + n);
    w.advance(24 * 60 * MIN);
    const young = 'cft-part-fedcba9876543210.tmp';
    b.disk.write(young, Uint8Array.of(1));       // a write in progress right now (here or on another device)
    await watch(w, b, 1);
    for (const n of old) assert.equal(b.disk.names().includes(n), false, 'a day old: removed: ' + n);
    for (const n of keep.concat([young])) assert.ok(b.disk.names().includes(n), 'never touched: ' + n);
    assert.equal(b.status().state, 'synced');
  });
});

describe('what real sync programs and disks do (item 14)', () => {
  for (const [style, keep] of [['drive', 'to'], ['dropbox', 'from'], ['onedrive', 'to']]) {
    test(`two devices send the same attachment at once, and the program makes a conflict copy (${style}, the ${keep === 'to' ? 'local' : 'arriving'} file keeps the name): nothing is lost`, async () => {
      const { w, a, b } = await pcAndTablet();
      a.db.addUpload('p1/scan.png', PNG, 'image/png');
      b.db.addUpload('p1/scan.png', PNG, 'image/png');
      await a.sync(); await b.sync();
      const code = fileNames(a.disk)[0];
      assert.deepEqual(fileNames(b.disk), [code], 'the same attachment has the same name on both');
      assert.notDeepEqual(a.disk.read(code), b.disk.read(code), 'but different bytes (each scrambled on its own device)');
      const plan = { conflict: { style, keep } };
      w.toB(plan); w.toA(plan);
      const copiesA = a.disk.names().filter((n) => n.startsWith('file-') && !N.parseFile(n));
      assert.ok(copiesA.length >= 1, 'the program made a conflict copy: ' + a.disk.names());
      // Both changed the data: the question comes once the folder has settled, never "cannot be used"; the tablet keeps its side.
      const s = await watch(w, b, 11);
      assert.equal(s.state, 'conflict');
      assert.notEqual(s.conflict.reason, 'unreadable');
      assert.equal((await b.engine.resolveConflict('mine')).ok, true);
      w.toA(plan);
      await watch(w, a, 2);
      assert.deepEqual(new Uint8Array(await a.fake.stored.uploads.get('p1/scan.png').arrayBuffer()), PNG);
      for (const n of copiesA) assert.ok(a.disk.names().includes(n), 'a conflict copy is never deleted: ' + n);
      assert.deepEqual(a.errors.concat(b.errors), []);
    });
  }

  test('an old copy that the program brings back after it was removed is never received: asked about as a second newest copy, and settled by keeping this device\'s data', async () => {
    const { w, a, b } = await pcAndTablet();
    for (let i = 1; i <= 25; i++) { a.edit('a' + i); await a.sync(); }
    w.toB();
    await b.sync();
    assert.equal(b.records().length, 26);
    // The program restores old copies from its bin (another device was offline when they were removed, say).
    let restored = 0;
    for (const n of b.disk.trashedNames()) if (N.parseSnap(n) && b.disk.restore(n)) restored++;
    assert.ok(restored > 0, 'old copies came back');
    // It cannot be told from a device that was offline for a week and has just sent a change made from an old copy, which must be
    // asked about: so it is asked about, never received and never ignored.
    let s = await watch(w, b, 11);
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'fork');
    assert.equal(b.records().length, 26, 'nothing replaced');
    assert.equal((await b.engine.resolveConflict('mine')).ok, true);
    s = await watch(w, b, 11);
    assert.equal(s.state, 'synced');
    assert.equal(b.records().length, 26);
  });
});
