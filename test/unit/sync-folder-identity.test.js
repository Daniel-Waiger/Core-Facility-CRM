/* sync-folder-identity.test.js — which folder a device syncs through, and what happens when that is in doubt.
 *
 * The folder connection (js/sync-folder.js) with the engine (js/sync.js), on devices whose folders a pretend file-sync program
 * keeps in step (helpers/folder-world.js). Several of these began as an independent review's failing tests (review 3, items
 * 1, 2, 4, 7, 8, 9, 11, 16); what a person can count on:
 *   • The folder a device syncs through is the folder the browser remembers for it. A folder chosen again at Reconnect (the
 *     remembered one cannot be found) is checked by what it holds: it must hold THIS device's synced copy (its key file in
 *     force names this device's vault). No file of the app's own names a folder, so no file can race another and lock a
 *     device out of its own folder for good.
 *   • A wrong folder chosen at Reconnect is refused before anything is written there, and the device never forgets the right
 *     folder because of it.
 *   • No sequence of set-ups, resets, emptied folders and late deliveries leaves a device refused its own folder, and none
 *     silently starts a second history: a device whose synced copy lost is told to join again.
 *   • What CANNOT be told apart: a copy of the sync folder holds the same synced copy as the folder itself. It is accepted when
 *     the remembered folder cannot be found (the moved folder is byte for byte the same); the card shows when a copy from
 *     another device last arrived, a stale copy is caught as a folder that went backwards, and the manual says so.
 *   • Copies and files of a vault a device has left (a reset racing a lagging device) are recognised by the keys of that vault
 *     and removed, never asked about as "a copy that cannot be used".
 *   • A damaged key file is said to be damaged once it has stayed so for the settle wait, and Reset Cloud Copy gets past it.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { Sync, N, F, MIN, PASS, world, pcAndTablet, watch, carry, createDisk, snapNames, fileNames, keyNames } = require('./helpers/folder-world');

const PNG = Uint8Array.from([137, 80, 78, 71, 1, 2, 3, 4, 5, 6, 7, 8]);

describe('two devices set up before each other\'s files arrived (review 3, item 2)', () => {
  test('neither is refused its own folder; the one whose synced copy lost is told to join again, and joining leaves one history', async () => {
    // The PC sets up. The tablet's folder has received nothing yet (its sync app has not run), so the tablet is offered Set Up and
    // the person sets up there too (the dialog warns, but on a folder the window for this is minutes to hours).
    const w = world();
    const a = w.device('PC', { records: ['a0'] });
    const b = w.device('Tablet', { records: ['b0'] });
    await a.engine.connect();
    assert.equal((await a.engine.setUp({ passphrase: PASS, deviceName: 'PC' })).ok, true);
    assert.equal((await b.engine.connect()).vaultExists, false);
    assert.equal((await b.engine.setUp({ passphrase: PASS, deviceName: 'Tablet' })).ok, true);
    // Changed from the review's version, which looked at the marker files: there is no marker any more. Two key files of two
    // vaults meet instead, and the rule that picks the key file in force is the same on every device.
    assert.equal(a.disk.read('cft-folder.json'), null);
    const ab = { seen: new Set(), stage: new Map() }; const ba = { seen: new Set(), stage: new Map() };
    carry(a.disk, b.disk, { state: ab });
    carry(b.disk, a.disk, { state: ba });
    assert.equal(keyNames(a.disk).length, 2);
    assert.deepEqual(keyNames(a.disk), keyNames(b.disk));
    const inForce = N.currentKey(a.disk.names());
    const [winner, loser] = a.disk.names().includes(inForce) && (await a.fake.state()).keyName === inForce ? [a, b] : [b, a];
    // Both are opened again (any reload), and the person does what the card says: Reconnect.
    for (const d of [a, b]) { await d.reload(); await d.sync(); await d.engine.reconnect(); }
    for (const d of [a, b]) assert.notEqual(d.status().error && d.status().error.code, 'wrong-account', d.name + ': ' + JSON.stringify(d.status().error));
    assert.notEqual(winner.status().state, 'needs-rejoin', 'the device whose synced copy is in force carries on');
    const s = await watch(w, loser, 1);
    assert.equal(s.state, 'needs-rejoin', 'the other is told, never left syncing a second history nobody else sees');
    assert.equal(s.error.code, 'vault-reset');
    assert.equal(s.error.message, F.WORDS['vault-reset']);
    // It joins again. Its own old copies and key file are recognised by its old keys and removed from the folder; its data is
    // its own to keep or drop (the question comes once the folder has settled), never lost.
    const before = loser.records().slice();
    assert.equal((await loser.engine.join({ passphrase: PASS, deviceName: loser.name })).ok, true);
    const q = await watch(w, loser, 11);
    assert.equal(q.state, 'conflict', 'two data sets meet: the person is asked');
    assert.equal(q.conflict.reason, 'unrelated');
    assert.ok(q.conflict.mine);
    assert.deepEqual(loser.records(), before, 'nothing replaced without asking');
    assert.equal(keyNames(loser.disk).length, 1, 'its old key file is gone from its folder: ' + keyNames(loser.disk));
    assert.equal(N.currentKey(loser.disk.names()), inForce);
    // The program brings the removals to the other folder: one history there too, and no question about the loser's old copy.
    if (loser === b) carry(b.disk, a.disk, { state: ba }); else carry(a.disk, b.disk, { state: ab });
    assert.equal(Sync.tips(winner.disk.names()).length, 1);
    assert.equal((await watch(w, winner, 11)).state, 'synced');
    assert.equal(winner.conflicts, 0);
  });
});

describe('Reset Cloud Copy in a folder emptied by hand (review 3, item 1)', () => {
  test('the device keeps syncing through it after a reload, and the other device is told the copy was reset', async () => {
    const { w, a, b } = await pcAndTablet();
    // Every file of the folder is deleted, by hand (the program carries the deletions to the PC's folder too). The card then says,
    // in the folder's words: "... Otherwise start the synced copy again from this device with Reset Cloud Copy ...".
    for (const n of b.disk.names()) { b.disk.remove(n); a.disk.remove(n); }
    let s = await watch(w, b, 11);
    assert.equal(s.state, 'needs-rejoin');
    assert.equal(s.error.message, F.WORDS['no-copy-here']);
    const r = await b.engine.resetCloud({ passphrase: 'a brand new passphrase', deviceName: 'Tablet' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(b.status().state, 'synced');
    assert.equal(b.disk.read('cft-folder.json'), null, 'nothing but the synced copy is written');
    await b.reload();
    s = await b.sync();
    assert.equal(s.state, 'synced', 'the very folder it has just reset: ' + JSON.stringify(s.error));
    assert.notEqual(s.error && s.error.code, 'wrong-account');
    // The PC: the program brings the new key file and copy; it is told to join again, never "a different folder".
    carry(b.disk, a.disk);
    s = await watch(w, a, 1);
    assert.equal(s.state, 'needs-rejoin');
    assert.equal(s.error.code, 'vault-reset');
    assert.equal((await a.engine.join({ passphrase: 'a brand new passphrase', deviceName: 'PC' })).ok, true);
  });
});

describe('a folder chosen again at Reconnect (review 3, items 4 and 16)', () => {
  test('a folder that does not hold this device\'s synced copy is refused before anything is written there, and the right folder stays remembered', async () => {
    const { w, a, b } = await pcAndTablet();
    const empty = createDisk('Tablet Sync');                       // the same name, another folder
    const other = w.device('Elsewhere', { records: ['x0'] });      // another facility's sync folder
    await other.engine.connect();
    await other.engine.setUp({ passphrase: 'another facility passphrase', deviceName: 'Elsewhere' });
    b.disk.gone = true;                                            // the remembered folder cannot be found: the window opens
    for (const wrong of [empty, other.disk]) {
      const names = wrong.names();
      b.pickDisk = wrong;
      const r = await b.engine.reconnect();
      assert.equal(r.ok, false);
      const s = b.status();
      assert.equal(s.state, 'needs-sign-in');
      assert.equal(s.error.code, 'wrong-account');
      assert.equal(s.error.message, F.WORDS.wrongAccount('Tablet Sync', wrong.name));
      assert.deepEqual(wrong.names(), names, 'nothing written to the other folder');
      assert.equal(b.store.m.get('sync:folder').handle.disk, b.disk, 'the right folder is still the one remembered');
      assert.equal(s.account, 'Tablet Sync', 'the card names the folder this device syncs through');
    }
    // The folder is back: the next check reaches it with no click, and nothing was lost.
    b.disk.gone = false;
    a.edit('a1'); await a.sync(); w.toB();
    assert.equal((await b.sync()).state, 'synced');
    assert.deepEqual(b.records(), ['a0', 'a1']);
  });

  test('a folder chosen again whose key file is still arriving is not taken: the person is told to wait and try again', async () => {
    const { a, b } = await pcAndTablet();
    const moved = createDisk('Tablet Sync (moved)');
    for (const n of b.disk.names()) moved.write(n, b.disk.read(n));
    const k = N.currentKey(moved.names());
    moved.write(k, b.disk.read(k).slice(0, 20));                 // the program has brought half of it so far
    b.disk.gone = true;
    b.pickDisk = moved;
    const r = await b.engine.reconnect();
    assert.equal(r.ok, false);
    assert.match(b.status().error.message, /still arriving/);
    assert.equal(b.store.m.get('sync:folder').handle.disk, b.disk);
    moved.write(k, b.disk.read(k));
    const r2 = await b.engine.reconnect();
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(b.store.m.get('sync:folder').handle.disk, moved, 'the folder in its new place is remembered from now on');
    a.edit('a1'); await a.sync(); carry(a.disk, moved);
    await b.sync();
    assert.deepEqual(b.records(), ['a0', 'a1']);
  });

  test('a device that no longer remembers any folder (site data cleared) is held to the same check', async () => {
    const { b } = await pcAndTablet();
    b.store.m.delete('sync:folder');
    await b.reload();
    assert.equal((await b.sync()).state, 'needs-sign-in');
    b.pickDisk = createDisk('Some Other Folder');
    assert.equal((await b.engine.reconnect()).ok, false);
    assert.equal(b.status().error.code, 'wrong-account');
    assert.equal(b.store.m.has('sync:folder'), false, 'the wrong folder is not remembered');
    b.pickDisk = b.disk;
    assert.equal((await b.engine.reconnect()).ok, true);
    assert.equal(b.store.m.get('sync:folder').handle.disk, b.disk);
  });

  test('WHAT CANNOT BE TOLD APART: a full copy of the sync folder is accepted like the moved folder; how a person notices', async () => {
    // Changed from the review's version, which required the copy to be refused. A copy taken a moment ago and the folder moved to
    // a new place are the same files, the remembered folder cannot be found at that moment (otherwise no window opens), and the
    // browser says neither is the remembered entry: nothing in the folder can tell them apart. What IS guaranteed is asserted.
    const { w, a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync(); w.toB(); await b.sync();
    assert.deepEqual(b.records(), ['a0', 'a1']);
    const received = b.status().lastReceivedAt;
    assert.ok(received, 'the card can say when a copy from another device last arrived');
    const copy = createDisk('Tablet Sync');
    for (const n of b.disk.names()) copy.write(n, b.disk.read(n));
    // 1. While the remembered folder can be reached, Reconnect never opens the window: no other folder can be chosen.
    b.disk.permission = 'prompt';
    b.pickDisk = copy;
    assert.equal((await b.engine.reconnect()).ok, true);
    assert.equal(b.store.m.get('sync:folder').handle.disk, b.disk);
    // 2. Once it cannot be found, a folder holding this device's synced copy is accepted: the moved folder, or a copy.
    b.disk.gone = true;
    assert.equal((await b.engine.reconnect()).ok, true, 'accepted: it holds this device\'s synced copy');
    // 3. Nothing travels through a copy. The time of the last copy from another device stays where it was, which the card shows.
    w.advance(3 * 60 * MIN);
    a.edit('a2'); await a.sync(); w.toB();
    assert.equal((await b.sync()).state, 'synced');
    assert.equal(b.records().includes('a2'), false);
    assert.equal(b.status().lastReceivedAt, received, 'unchanged for hours while the PC kept sending');
    // 4. A STALE copy (taken before this device's last send) is not silent: the folder went backwards, and the person is asked.
    const stale = createDisk('Tablet Sync');
    for (const n of copy.names()) stale.write(n, copy.read(n));
    b.edit('b1'); await b.sync();
    b.pickDisk = stale;
    copy.gone = true;
    assert.equal((await b.engine.reconnect()).ok, true);
    const s = await watch(w, b, 11);
    assert.equal(s.state, 'conflict', 'this device\'s last copy is missing from the folder: asked, never silently overwritten');
    assert.ok(['rolled-back', 'base-missing'].includes(s.conflict.reason), s.conflict.reason);
  });
});

describe('setting up in a folder that already holds files of a synced copy (item 7)', () => {
  test('refused, nothing written: it is joined once its key file is there, or reset on purpose', async () => {
    const w = world();
    const b = w.device('Tablet', { records: ['b0'] });
    b.disk.write(N.file('0123456789abcdef0123456789abcdef'), PNG);      // an attachment arrived before the key file did
    await b.engine.connect();
    const r = await b.engine.setUp({ passphrase: PASS, deviceName: 'Tablet' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'folder-not-empty');
    assert.equal(r.message, F.WORDS['folder-not-empty']);
    assert.deepEqual(keyNames(b.disk), [], 'no key file, no second history');
    assert.deepEqual(snapNames(b.disk), []);
  });
});

describe('copies of a vault this device left (item 8): a reset racing a lagging device', () => {
  test('the old vault\'s copies and attachments that arrive after the reset are removed without a question', async () => {
    const { w, a, b } = await pcAndTablet();
    const ab = { seen: new Set(), stage: new Map() };
    carry(a.disk, b.disk, { state: ab });
    // The PC resets. The tablet has not seen the new key file yet: it keeps sending into the old vault (an edit and an attachment).
    assert.equal((await a.engine.resetCloud({ passphrase: 'a brand new passphrase', deviceName: 'PC' })).ok, true);
    b.edit('b1');
    b.db.addUpload('p1/late.png', PNG, 'image/png');
    await b.sync();
    const strays = b.disk.names().filter((n) => (N.parseSnap(n) || N.parseFile(n)) && !a.disk.names().includes(n) && !n.startsWith('key-'));
    // What the cloud makes of it: the reset's removals reach the tablet's folder, the tablet's late files reach the PC's.
    const late = strays.filter((n) => !N.parseKey(n));
    for (const n of late) a.disk.write(n, b.disk.read(n));
    carry(a.disk, b.disk, { state: ab });
    assert.ok(late.some((n) => N.parseSnap(n)) && late.some((n) => N.parseFile(n)), 'a late copy and a late attachment: ' + late);
    // The PC: the late copy does not open with the new keys, and DOES with the keys it left: removed, and nobody is asked.
    const s = await watch(w, a, 15);
    assert.equal(s.state, 'synced');
    assert.equal(a.conflicts, 0, 'never "a copy that cannot be used"');
    for (const n of late) assert.equal(a.disk.names().includes(n), false, 'removed: ' + n);
    // The tablet is told, joins again, and its folder ends up without them too (the program brings the removals, and it
    // recognises its own late files by its old keys).
    assert.equal((await watch(w, b, 1)).state, 'needs-rejoin');
    carry(a.disk, b.disk, { state: ab });
    assert.equal((await b.engine.join({ passphrase: 'a brand new passphrase', deviceName: 'Tablet' })).ok, true);
    await watch(w, b, 2);
    for (const n of late) assert.equal(b.disk.names().includes(n), false, 'removed from the tablet\'s folder: ' + n);
    assert.deepEqual(b.records(), ['a0', 'b1'], 'its data is still its own');
  });

  test('a late attachment whose copy never arrived is recognised by the device that rejoins (its data refers to it)', async () => {
    const { w, a, b } = await pcAndTablet();
    assert.equal((await a.engine.resetCloud({ passphrase: 'a brand new passphrase', deviceName: 'PC' })).ok, true);
    b.db.addUpload('p1/late.png', PNG, 'image/png');
    await b.sync();
    const lateFile = fileNames(b.disk).find((n) => !a.disk.names().includes(n));
    assert.ok(lateFile);
    // Its copy never made it (the tab closed after the attachment went up); only the attachment is in the folder.
    for (const n of snapNames(b.disk)) if (!a.disk.names().includes(n)) b.disk.remove(n);
    for (const n of b.disk.names()) if (!a.disk.names().includes(n) && n !== lateFile) b.disk.remove(n);
    carry(a.disk, b.disk);
    assert.equal((await watch(w, b, 1)).state, 'needs-rejoin');
    assert.equal((await b.engine.join({ passphrase: 'a brand new passphrase', deviceName: 'Tablet' })).ok, true);
    await watch(w, b, 2);
    assert.equal(b.disk.names().includes(lateFile), false, 'removed: its code under the old keys is one this device\'s data uses');
  });

  test('a damaged copy of the CURRENT vault is still asked about after the reset (only the old vault\'s are recognised)', async () => {
    const { w, a } = await pcAndTablet();
    assert.equal((await a.engine.resetCloud({ passphrase: 'a brand new passphrase', deviceName: 'PC' })).ok, true);
    const base = (await a.fake.state()).base;
    const damaged = N.snap({ seq: 2, id: 'damaged1', parents: [base] });
    a.disk.write(damaged, Uint8Array.from({ length: 300 }, (_, i) => (i * 7) & 255));   // a copy made from it, arrived damaged
    const s = await watch(w, a, 11);
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'unreadable');
    assert.ok(a.disk.names().includes(damaged), 'never removed');
  });
});

describe('a damaged key file (items 9 and 11)', () => {
  test('a planted "key-9999" that is not a key file: waited for, then said to be damaged; joining says so too; Reset Cloud Copy gets past it', async () => {
    const { w, a, b } = await pcAndTablet();
    const junk = N.key(9999, 'zzzzzzzz');
    a.disk.write(junk, new TextEncoder().encode('this is not a key file'));
    // At first it may be a key file still arriving: nothing is said.
    let s = await a.sync();
    assert.equal(s.state, 'synced');
    assert.equal(s.waiting, 'arriving');
    // It stays exactly as it is for the settle wait: damaged, said in the folder's words, with the way out.
    s = await watch(w, a, 11);
    assert.equal(s.state, 'error');
    assert.match(s.error.message, /The key file in the sync folder is damaged/);
    assert.ok(s.error.message.includes(F.WORDS['bad-key-file']), s.error.message);
    // A device that joins: "still arriving" at first, "damaged" once it has stayed so (never "still arriving" for ever).
    const c = w.device('Laptop');
    carry(a.disk, c.disk);
    await c.engine.connect();
    let j = await c.engine.join({ passphrase: PASS, deviceName: 'Laptop' });
    assert.equal(j.code, 'still-arriving');
    w.advance(11 * MIN);
    j = await c.engine.join({ passphrase: PASS, deviceName: 'Laptop' });
    assert.equal(j.code, 'bad-key-file');
    assert.equal(j.message, F.WORDS['bad-key-join']);
    // Reset Cloud Copy goes past it (the junk is at the highest number there is) and removes it.
    const r = await a.engine.resetCloud({ passphrase: 'a brand new passphrase', deviceName: 'PC' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(a.disk.names().includes(junk), false);
    assert.equal((await a.sync()).state, 'synced');
    assert.equal(b.status().state, 'synced');
  });

  test('a reset that could not remove the damaged key file at once removes it at the next check, before the key check', async () => {
    const { a } = await pcAndTablet();
    const junk = N.key(9999, 'zzzzzzzz');
    a.disk.write(junk, new TextEncoder().encode('this is not a key file'));
    // Another program holds the junk file for a moment, so the reset cannot remove it yet.
    const dir = a.disk.handle();
    a.pickDisk = { handle: () => dir };
    const realRemove = dir.removeEntry;
    let refuse = true;
    dir.removeEntry = async (name) => { if (refuse && name === junk) throw new DOMException('busy', 'NoModificationAllowedError'); return realRemove.call(dir, name); };
    await a.reload();
    a.store.m.set('sync:folder', { v: 1, handle: dir });
    await a.reload();
    const r = await a.engine.resetCloud({ passphrase: 'a brand new passphrase', deviceName: 'PC' });
    assert.equal(r.ok, true);
    assert.equal(r.warning, 'cleanup-pending');
    assert.ok(a.disk.names().includes(junk));
    refuse = false;
    const s = await a.sync();
    assert.equal(s.state, 'synced', JSON.stringify(s.error));
    assert.equal(a.disk.names().includes(junk), false);
  });
});
