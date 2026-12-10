/* sync-engine.test.js — device sync, phase 3: the engine (js/sync.js, after "The engine (phase 3)").
 *
 * docs/plans/device-sync-architecture.md, sections 5 to 9 and 14.4. Two or three pretend devices, each with its own pretend
 * database (helpers/sync-fake-db.js), share one pretend cloud folder (helpers/sync-memory-adapter.js). Everything else is the
 * real thing: the decision rule, the names, the encryption.
 *
 * What a facility manager is promised, and what these scenarios hold the engine to:
 *   • A change made on one device arrives on the other, and nothing is uploaded or downloaded twice.
 *   • A change is never thrown away without the person being asked: not when both devices changed, not when two sent at the same
 *     moment, not when the tab dies between any two steps, not when the network or the sign-in fails at any step.
 *   • A file that was altered, cut short, written by a newer app or sealed for another folder is never applied and never deleted.
 *   • Sync never runs in a read-only tab, in the demo sandbox, in the in-memory session or while it is switched off.
 *
 * The seeded simulation (sync-engine-random.test.js) covers the combinations no list of scenarios can.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./helpers/load-module');
const { createWorld, manualTimers, PASS, FAST, AdapterError } = require('./helpers/sync-world');
const { createFakeDb, coded } = require('./helpers/sync-fake-db');
const { createCloud } = require('./helpers/sync-memory-adapter');

loadApp(['consts', 'sync']);
const Sync = globalThis.Sync;
const N = Sync.names;

const SCAN = 'p1/1700000000-scan.png';
const PNG = Uint8Array.from([137, 80, 78, 71, 1, 2, 3, 4, 5]);
const isSnap = (name) => !!N.parseSnap(name);
const isFile = (name) => !!N.parseFile(name);
const isKey = (name) => !!N.parseKey(name);
// Waits until the engine has nothing queued or running (load waits its turn like everything else).
const idle = (d) => d.engine.load();

// The usual pair: a PC that set sync up with two records, and a tablet that joined empty.
async function pcAndTablet(extra = {}) {
  const w = createWorld(Sync);
  const a = w.device('PC', { records: ['a0'], ...(extra.pc || {}) });
  const b = w.device('Tablet', extra.tablet || {});
  await w.pair(a, b);
  return { w, a, b, cloud: w.cloud };
}

// Two devices that sent at the same moment: the folder has two newest copies, one from each. With `attach`, the PC's copy
// comes with an attachment (its file goes up first, so the upload to hold is the second one).
async function forked({ attach = false } = {}) {
  const { w, a, b, cloud } = await pcAndTablet();
  if (attach) a.db.addUpload(SCAN, PNG, 'image/png');
  a.edit('a1'); b.edit('b1');
  const hold = a.adapter.pause('put', { nth: attach ? 2 : 1 });
  const sending = a.sync();
  await hold.reached;          // the PC has decided to send and is about to upload
  await b.sync();              // the tablet decides on the same listing, and uploads first
  hold.release();
  await sending;
  assert.equal(w.tips().length, 2, 'two newest copies');
  return { w, a, b, cloud };
}

describe('first use', () => {
  test('the first device sets sync up: one key file and copy 1; the cloud holds no readable data', async () => {
    const w = createWorld(Sync);
    const a = w.device('Imaging-Suite-Desktop', { records: ['secret-record-one', 'secret-record-two'] });
    assert.deepEqual(a.status(), { available: true, enabled: false, state: 'off', busy: false, account: null, deviceName: '', adapterId: 'memory', lastSyncedAt: null, error: null, conflict: null, progress: null, files: [] });
    assert.deepEqual(await a.engine.connect(), { ok: true, vaultExists: false, account: 'person@example.org' });
    assert.deepEqual(await a.setUp(), { ok: true, state: 'synced' });

    const names = w.cloud.names();
    assert.equal(names.length, 2);
    const keyName = names.find(isKey);
    assert.equal(N.parseKey(keyName).n, 1);
    const snap = N.parseSnap(names.find(isSnap));
    assert.equal(snap.seq, 1);
    assert.deepEqual(snap.parents, ['0']);
    const keyFile = JSON.parse(new TextDecoder().decode(w.cloud.read(keyName)));
    assert.equal(keyFile.kind, 'core-facility-sync-key');
    assert.equal(keyFile.kdf.iterations, FAST);
    for (const n of names) {
      const text = Buffer.from(w.cloud.read(n)).toString('latin1');
      assert.ok(!text.includes('secret-record') && !text.includes('Imaging-Suite') && !text.includes(PASS), `${n} shows nothing in the clear`);
    }
    const copy = await w.readCopy(snap.name);
    assert.deepEqual(copy.records, ['secret-record-one', 'secret-record-two']);
    assert.deepEqual(Object.keys(copy.header), ['format', 'app', 'device', 'at', 'gzip', 'uploads']);
    assert.equal(copy.header.format, 1); assert.equal(copy.header.app, '1.16.2'); assert.equal(copy.header.device.name, 'Imaging-Suite-Desktop');
    assert.equal(copy.header.gzip, true); assert.deepEqual(copy.header.uploads, []);
    assert.match(copy.header.at, /^2026-12-07T08:\d\d:\d\d\.000Z$/);

    const st = a.stored();
    assert.deepEqual(Object.keys(st).sort(), ['accountKey', 'accountName', 'adapterId', 'base', 'baseSeq', 'deviceId', 'deviceName', 'enabled', 'keyName', 'lastSyncedAt', 'owed', 'pending', 'resetLeft', 'syncedRev', 'v', 'vaultId']);
    // The memory cloud cannot name its account (no accountKey): nothing is compared, the name is kept for the screen.
    assert.equal(st.accountKey, null); assert.equal(st.accountName, 'person@example.org');
    assert.equal(st.v, 1); assert.equal(st.enabled, true); assert.equal(st.base, snap.id); assert.equal(st.baseSeq, 1);
    assert.equal(st.syncedRev, a.fake.stored.rev); assert.equal(st.pending, null); assert.equal(st.vaultId, keyFile.vaultId);
    const s = a.status();
    assert.equal(s.state, 'synced'); assert.equal(s.enabled, true); assert.equal(s.deviceName, 'Imaging-Suite-Desktop'); assert.equal(s.account, 'person@example.org');
    assert.equal(s.lastSyncedAt, st.lastSyncedAt);
  });

  test('a second set-up on the same folder is refused, and the folder is left as it was', async () => {
    const { w, cloud } = await pcAndTablet();
    const c = w.device('Laptop', { records: ['c0'] });
    assert.deepEqual(await c.engine.connect(), { ok: true, vaultExists: true, account: 'person@example.org' });
    const before = cloud.names();
    const r = await c.setUp();
    assert.equal(r.ok, false); assert.equal(r.code, 'vault-exists');
    assert.deepEqual(cloud.names(), before);
    assert.equal(c.state(), 'off');
    assert.equal(c.fake.stored.sync.size, 0);
  });

  test('an empty device joins and receives without being asked', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    assert.deepEqual(b.records(), ['a0']);
    assert.equal(b.state(), 'synced');
    const at = (await w.readCopy(w.tips()[0])).header.at;
    assert.deepEqual(b.applying, [{ deviceName: 'PC', at }], 'told at the instant of the swap');
    assert.deepEqual(b.applied, [{ deviceName: 'PC', at, ok: true }], 'and again once the replace finished');
    assert.equal(cloud.uploads.filter((u) => isSnap(u.name)).length, 1, 'joining uploaded nothing');
    assert.equal(b.stored().base, a.stored().base);
    assert.notEqual(b.stored().deviceId, a.stored().deviceId);
    assert.ok(w.converged());
  });

  test('a device that already holds data joins: it is asked, and nothing is replaced until it answers', async () => {
    for (const choice of ['theirs', 'mine']) {
      const w = createWorld(Sync);
      const a = w.device('PC', { records: ['a0', 'a1'] });
      const b = w.device('Tablet', { records: ['b0'] });
      await a.engine.connect(); await a.setUp();
      await b.engine.connect();
      const r = await b.join();
      assert.deepEqual(r, { ok: true, state: 'conflict' });
      assert.deepEqual(b.records(), ['b0']);
      const c = b.status().conflict;
      assert.deepEqual(Object.keys(c), ['reason', 'mine', 'others', 'theirs', 'canUseTheirs']);
      assert.equal(c.reason, 'unrelated'); assert.equal(c.canUseTheirs, true);
      assert.deepEqual(c.mine, { deviceName: 'Tablet', counts: { projects: 1, people: 0, instruments: 0, meetings: 0, milestones: 0 }, newestBooking: '' });
      assert.equal(c.others.length, 1);
      assert.deepEqual(c.theirs, c.others[0]);
      assert.deepEqual(Object.keys(c.theirs), ['id', 'deviceName', 'at', 'app', 'counts', 'newestBooking', 'needsAppUpdate', 'unreadable']);
      assert.equal(c.theirs.id, a.stored().base);
      assert.equal(c.theirs.deviceName, 'PC'); assert.equal(c.theirs.app, '1.16.2'); assert.equal(c.theirs.counts.projects, 2); assert.equal(c.theirs.needsAppUpdate, false);
      // The question stands: more checks neither send nor receive.
      await b.sync(); await b.sync();
      assert.deepEqual(b.records(), ['b0']);
      assert.equal(w.snapNames().length, 1);

      assert.deepEqual(await b.engine.resolveConflict(choice), choice === 'mine' ? { ok: true, state: 'synced', sent: true } : { ok: true, state: 'synced' });
      if (choice === 'theirs') {
        assert.deepEqual(b.records(), ['a0', 'a1']);
        assert.equal(w.snapNames().length, 1, 'the only newest copy is now this device\'s base: nothing more to send');
        // The person chose to discard this device's data as it was when they chose: nothing saved after that (review 2).
        assert.equal(b.fake.replaces[0].expectRev, b.fake.stored.rev - 1, 'replaced only if nothing changed since the choice');
      } else {
        assert.deepEqual(b.records(), ['b0']);
        assert.equal(w.snapNames().length, 2);
        const merge = N.parseSnap(w.tips()[0]);
        assert.deepEqual(merge.parents, [a.stored().base], 'the settling copy names the copy it replaces');
        assert.equal(merge.seq, 2);
        await a.sync();
        assert.deepEqual(a.records(), ['b0'], 'the first device receives without being asked a second time');
      }
      assert.ok(w.converged());
      assert.deepEqual(w.problems(), []);
    }
  });

  test('join is refused with no-vault on an empty folder and wrong-passphrase on a wrong passphrase; nothing is stored', async () => {
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'] });
    const b = w.device('Tablet');
    await b.engine.connect();
    let r = await b.join();
    assert.equal(r.ok, false); assert.equal(r.code, 'no-vault');
    await a.engine.connect(); await a.setUp();
    r = await b.join({ passphrase: 'not the passphrase' });
    assert.equal(r.ok, false); assert.equal(r.code, 'wrong-passphrase');
    r = await b.join({ passphrase: '' });
    assert.equal(r.code, 'wrong-passphrase');
    assert.equal(b.state(), 'off');
    assert.equal(b.fake.stored.sync.size, 0);
    assert.deepEqual(b.records(), []);
    r = await a.engine.setUp({ passphrase: '', deviceName: 'PC' });
    assert.equal(r.code, 'vault-exists');
    const c = w.device('Laptop');
    w.cloud.erase(w.cloud.names().find(isKey));
    for (const n of w.snapNames()) w.cloud.erase(n);
    await c.engine.connect();
    r = await c.engine.setUp({ passphrase: '', deviceName: 'Laptop', iterations: FAST });
    assert.equal(r.code, 'invalid-passphrase');
    assert.deepEqual(w.cloud.names(), []);
  });

  test('two devices set sync up at the same moment: one wins, the other removes its key file, is refused, and can join', async () => {
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'] });
    const c = w.device('Laptop');
    await a.engine.connect(); await c.engine.connect();
    // Both have listed an empty folder and uploaded a key file; hold each at its second look.
    const holdA = a.adapter.pause('list', { nth: 2 });
    const holdC = c.adapter.pause('list', { nth: 2 });
    const pa = a.setUp(); const pc = c.setUp();
    await holdA.reached; await holdC.reached;
    assert.equal(w.cloud.names().filter(isKey).length, 2);
    holdA.release(); holdC.release();
    const [ra, rc] = await Promise.all([pa, pc]);
    assert.equal([ra, rc].filter((r) => r.ok).length, 1, 'exactly one device made the vault');
    const loser = ra.ok ? c : a; const lost = ra.ok ? rc : ra;
    assert.equal(lost.code, 'vault-exists');
    assert.equal(w.cloud.names().filter(isKey).length, 1, 'the losing key file is gone');
    assert.equal(loser.state(), 'off');
    const r = await loser.join();
    assert.equal(r.ok, true);
    await w.settle({ answer: () => 'mine' });
    assert.ok(w.converged());
  });

  test('a folder with copies but no key file is not silently taken over', async () => {
    const { w, cloud } = await pcAndTablet();
    cloud.erase(cloud.names().find(isKey));
    const c = w.device('Laptop', { records: ['c0'] });
    await c.engine.connect();
    const r = await c.setUp();
    assert.equal(r.ok, false); assert.equal(r.code, 'folder-not-empty');
    assert.equal(cloud.names().filter(isKey).length, 0);
  });
});

describe('send and receive', () => {
  test('changes go back and forth; each check uploads and downloads only what is new', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    let expected = ['a0'];
    for (let i = 1; i <= 4; i++) {
      const from = i % 2 ? a : b; const to = i % 2 ? b : a;
      from.edit(`${from.name}-${i}`);
      expected = expected.concat(`${from.name}-${i}`);
      const uploadsBefore = cloud.uploads.length; const downloadsBefore = cloud.downloads.length;
      assert.equal((await from.sync()).state, 'synced');
      assert.equal(cloud.uploads.length, uploadsBefore + 1);
      assert.equal(cloud.downloads.length, downloadsBefore, 'sending downloads nothing');
      assert.equal((await to.sync()).state, 'synced');
      assert.equal(cloud.downloads.length, downloadsBefore + 1);
      assert.deepEqual(to.records(), expected);
      assert.ok(w.converged());
    }
    // A straight line of copies, each made from the one before.
    const snaps = w.snapNames().map(N.parseSnap).sort((x, y) => x.seq - y.seq);
    assert.deepEqual(snaps.map((s) => s.seq), [1, 2, 3, 4, 5]);
    for (let i = 1; i < snaps.length; i++) assert.deepEqual(snaps[i].parents, [snaps[i - 1].id]);
    assert.equal(a.conflictsSeen + b.conflictsSeen, 0);
    assert.equal(a.applied.length, 2); assert.equal(b.applied.length, 3);
    // Every receive was conditional on nothing having changed locally.
    for (const r of a.fake.replaces.concat(b.fake.replaces)) assert.equal(typeof r.expectRev, 'number');
    assert.deepEqual(w.problems(), []);
  });

  test('a check with nothing to do lists the folder once and touches nothing else', async () => {
    const { a, b, cloud } = await pcAndTablet();
    for (const d of [a, b]) {
      const calls = { ...d.adapter.calls };
      const stateBefore = JSON.stringify(d.stored());
      const s = await d.sync();
      assert.equal(s.state, 'synced');
      assert.equal(d.adapter.calls.list, calls.list + 1);
      for (const op of ['get', 'put', 'remove', 'signIn']) assert.equal(d.adapter.calls[op], calls[op], op);
      assert.equal(JSON.stringify(d.stored()), stateBefore);
    }
    assert.equal(cloud.uploads.length, 2);
  });

  test('a change made while the copy is going up is sent by a follow-up check', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1');
    let once = true;
    a.adapter.onOp(({ phase, op, args }) => {
      if (once && phase === 'before' && op === 'put' && isSnap(args[0])) { once = false; a.edit('typed-during-the-upload'); }
    });
    await a.sync();
    assert.equal(w.snapNames().length, 3, 'two sends: the one in flight and the follow-up');
    assert.equal(a.stored().syncedRev, a.fake.stored.rev);
    await b.sync();
    assert.deepEqual(b.records(), ['a0', 'a1', 'typed-during-the-upload']);
    assert.ok(w.converged());
  });

  test('a change not yet saved is saved and sent; a save that holds only a migration is not a change', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('unsaved', { save: false });
    assert.equal(a.db.hasUnsavedChanges(), true);
    await a.sync();
    assert.equal(a.db.hasUnsavedChanges(), false);
    await b.sync();
    assert.deepEqual(b.records(), ['a0', 'unsaved']);
    const before = w.cloud.uploads.length;
    a.db.migrate(); b.db.migrate();
    await a.sync(); await b.sync();
    assert.equal(w.cloud.uploads.length, before);
    assert.ok(w.converged());
  });

  test('the app\'s own upgrade writes waiting to be saved are not a person\'s change: a receive goes through, nothing is asked', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    b.db.upgradeWrite();
    assert.equal(b.db.hasUnsavedChanges(), true);
    const s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.equal(b.conflictsSeen, 0);
    assert.equal(typeof b.fake.replaces[1].expectRev, 'number', 'still conditional on the save counter');
    // With nothing to receive: the pending save is let through, the counter does not move, nothing is sent.
    const uploads = w.cloud.uploads.length;
    a.db.upgradeWrite();
    assert.equal((await a.sync()).state, 'synced');
    assert.equal(a.db.hasUnsavedChanges(), false);
    assert.equal(w.cloud.uploads.length, uploads);
    // A device at its very first boot (a save of its own still pending) joins and receives without being asked.
    const c = w.device('Laptop');
    c.db.upgradeWrite();
    await c.engine.connect();
    assert.deepEqual(await c.join(), { ok: true, state: 'synced' });
    assert.deepEqual(c.records(), ['a0', 'a1']);
    assert.ok(w.converged());
  });

  test('a person\'s change that is still unsaved is never overwritten by a receive: the database saves it and refuses', async () => {
    const { a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    b.edit('typed-a-moment-ago', { save: false });
    const s = await b.sync();
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'both-changed');
    assert.deepEqual(b.records(), ['a0', 'typed-a-moment-ago']);
    assert.equal(b.fake.replaces.length, 1, 'only the receive at joining');
    assert.equal(b.adapter.calls.get, 3, 'the copy fetched for the receive is the one shown in the question: not fetched twice');
  });

  test('a database that is busy saving is not an error: nothing is marked as sent, and the next check carries on', async () => {
    const { w, a, b } = await pcAndTablet();
    for (const error of [coded('busy', 'busy'), coded('save-timeout', 'slow'), coded('save-failed', 'failed'), Object.assign(new Error('slow'), { dbSaveTimedOut: true })]) {
      a.edit('a' + w.cloud.uploads.length);
      const syncedRev = a.stored().syncedRev; const uploads = w.cloud.uploads.length;
      a.db.fail('snapshot', error);
      const s = await a.sync();
      assert.equal(s.state, 'synced', 'not a state a person must look at');
      assert.equal(s.error, null);
      assert.equal(a.stored().syncedRev, syncedRev, 'nothing was marked as sent');
      assert.equal(w.cloud.uploads.length, uploads);
      assert.equal((await a.sync()).state, 'synced');
      assert.equal(w.cloud.uploads.length, uploads + 1);
      // The same on the receiving side: the replace could not start.
      b.db.fail('replaceDatabase', error);
      const before = b.records();
      assert.equal((await b.sync()).state, 'synced');
      assert.deepEqual(b.records(), before);
      assert.equal((await b.sync()).state, 'synced');
      assert.deepEqual(b.records(), a.records());
    }
    // The database saying "this tab is read-only" stops the check quietly too.
    a.edit('last');
    a.db.fail('snapshot', Object.assign(new Error('read-only'), { dbReadOnly: true }));
    const s = await a.sync();
    assert.equal(s.state, 'synced'); assert.equal(s.error, null);
    assert.ok(w.problems().length === 0);
  });

  test('a change that storage cannot save right now: no receive over it, no question yet, no error; later it is a conflict', async () => {
    const { a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    // The change arrives after the check has started (so the check could not save it first), and storage refuses saves.
    let once = true;
    b.adapter.onOp(({ phase, op }) => { if (once && phase === 'after' && op === 'get') { once = false; b.db.blockSaves(true); b.edit('b1', { save: false }); } });
    let s = await b.sync();
    assert.equal(s.state, 'synced', 'neither an error nor a question: the database is simply not ready');
    assert.equal(s.error, null);
    assert.deepEqual(b.records(), ['a0', 'b1']);
    assert.equal(b.fake.replaces.length, 1, 'only the receive at joining');
    // While storage refuses, a check does nothing at all (it will not read a state it cannot trust).
    const lists = b.adapter.calls.list;
    s = await b.sync();
    assert.equal(b.adapter.calls.list, lists);
    b.db.blockSaves(false);
    s = await b.sync();
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'both-changed');
    assert.deepEqual(b.records(), ['a0', 'b1']);
  });

  test('one check at a time: any number of requests during a check cause exactly one more', async () => {
    const { a } = await pcAndTablet();
    const lists = a.adapter.calls.list;
    const hold = a.adapter.pause('list');
    const p1 = a.engine.syncNow();
    await hold.reached;
    assert.equal(a.status().busy, true);
    const p2 = a.engine.syncNow(); const p3 = a.engine.syncNow(); const p4 = a.engine.syncNow();
    assert.equal(p2, p1); assert.equal(p3, p1); assert.equal(p4, p1);
    hold.release();
    await p1;
    assert.equal(a.adapter.calls.list, lists + 2, 'the check that was running, and one more');
    assert.equal(a.status().busy, false);
    await a.engine.syncNow(); await a.engine.syncNow();
    assert.equal(a.adapter.calls.list, lists + 4, 'a request with no check running starts one');
  });

  test('watching for saves: one check 3 seconds after the last save of a burst', async () => {
    const { w, a, b } = await pcAndTablet();
    a.engine.start(); a.engine.start();
    a.edit('a1'); a.edit('a2'); a.edit('a3');
    assert.deepEqual(a.timers.delays(), [3000], 'one wait, restarted by each save');
    assert.equal(w.snapNames().length, 1, 'nothing is sent before the wait is over');
    assert.equal(a.timers.fire(), 1);
    await idle(a);
    assert.equal(w.snapNames().length, 2);
    assert.deepEqual((await w.readCopy(w.tips()[0])).records, ['a0', 'a1', 'a2', 'a3']);
    assert.deepEqual(a.timers.delays(), []);
    // A receive replaces the database; whether or not the database announces that as a save, nothing is sent back.
    b.engine.start();
    await b.sync();
    assert.deepEqual(b.timers.delays(), [3000], 'the database announced the replace as a save');
    const lists = b.adapter.calls.list;
    b.timers.fire();
    await idle(b);
    assert.equal(b.adapter.calls.list, lists, 'the announcement is a hint: the save counter says there is nothing to send, so no check');
    assert.equal(w.snapNames().length, 2);
    a.engine.stop();
    a.edit('a4');
    assert.deepEqual(a.timers.delays(), [], 'stopped: saves are no longer watched');
    // A device where sync is off does not start waits at all.
    const c = w.device('Laptop');
    await idle(c);
    c.engine.start();
    c.edit('c1');
    assert.deepEqual(c.timers.delays(), []);
  });

  test('the check at app open: resolves when the check is done, or after the wait, whichever is first', async () => {
    const { a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    b.reopen();
    assert.equal(b.state(), 'off', 'a new tab knows nothing until it has read its stored state');
    let s = await b.engine.checkAtBoot(3000);
    assert.equal(s.state, 'synced');
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.deepEqual(b.timers.delays(), [], 'the wait was cancelled');
    assert.equal(b.adapter.calls.signIn, 1, 'signed in without a person, once');

    a.edit('a2'); await a.sync();
    b.reopen();
    const hold = b.adapter.pause('list');
    const p = b.engine.checkAtBoot(3000);
    await hold.reached;
    assert.deepEqual(b.timers.delays(), [3000]);
    b.timers.fire();
    s = await p;
    assert.equal(s.busy, true, 'the app opens on what it has; the check carries on');
    assert.deepEqual(b.records(), ['a0', 'a1']);
    hold.release();
    await idle(b);
    assert.deepEqual(b.records(), ['a0', 'a1', 'a2']);
  });
});

describe('the gate: a received copy replaces the database only when the app says it is safe', () => {
  test('with the gate closed the copy waits, downloaded once, and is applied when the app pokes', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    b.gateOpen = false;
    const applied = b.applied.length;
    let s = await b.sync();
    assert.equal(s.state, 'update-ready');
    assert.deepEqual(b.records(), ['a0']);
    assert.equal(b.applied.length, applied);
    const gets = b.adapter.calls.get; const lists = b.adapter.calls.list;
    b.engine.poke();
    await idle(b);
    assert.equal(b.adapter.calls.list, lists, 'a poke with the gate still closed does nothing');
    s = await b.sync();
    assert.equal(s.state, 'update-ready');
    assert.equal(b.adapter.calls.get, gets, 'not downloaded again');
    b.gateOpen = true;
    b.engine.poke();
    await idle(b);
    assert.equal(b.state(), 'synced');
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.equal(b.adapter.calls.get, gets);
    assert.equal(b.applied.length, applied + 1);
    const l2 = b.adapter.calls.list;
    b.engine.poke();
    await idle(b);
    assert.equal(b.adapter.calls.list, l2, 'a poke with nothing waiting does nothing');
    assert.ok(w.converged());
  });

  test('a gate that throws counts as closed', async () => {
    const { a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    b.engine.setGate(() => { throw new Error('the app is in a bad way'); });
    assert.equal((await b.sync()).state, 'update-ready');
    b.engine.setGate(() => 'yes');
    assert.equal((await b.sync()).state, 'update-ready', 'only true opens the gate');
    b.engine.setGate(null);
    assert.equal((await b.sync()).state, 'synced');
  });

  test('the person changes something while a copy waits: nothing is replaced, they are asked', async () => {
    const { a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    b.gateOpen = false;
    await b.sync();
    b.edit('b1');
    b.gateOpen = true;
    b.engine.poke();
    await idle(b);
    assert.equal(b.state(), 'conflict');
    assert.equal(b.status().conflict.reason, 'both-changed');
    assert.deepEqual(b.records(), ['a0', 'b1']);
    assert.equal(b.fake.replaces.length, 1, 'only the receive at joining');
  });

  test('a change saved between the decision and the replace: the database refuses, and the person is asked', async () => {
    for (const save of [true, false]) {
      const { a, b } = await pcAndTablet();
      a.edit('a1'); await a.sync();
      let once = true;
      b.adapter.onOp(({ phase, op }) => { if (once && phase === 'after' && op === 'get') { once = false; b.edit('typed-at-the-last-instant', { save }); } });
      const s = await b.sync();
      assert.equal(s.state, 'conflict');
      assert.deepEqual(b.records(), ['a0', 'typed-at-the-last-instant']);
      assert.equal(b.fake.replaces.length, 1, 'only the receive at joining');
    }
  });
});

describe('conflicts', () => {
  test('both devices changed: the second one is asked; "Keep This Device\'s Data" wins on both', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    b.edit('b1');
    const s = await b.sync();
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'both-changed');
    assert.equal(s.conflict.mine.deviceName, 'Tablet'); assert.equal(s.conflict.mine.counts.projects, 2);
    assert.equal(s.conflict.theirs.deviceName, 'PC'); assert.equal(s.conflict.theirs.counts.projects, 2);
    const copies = w.snapNames().length;
    await b.sync();
    assert.equal(w.snapNames().length, copies, 'while the question stands nothing is sent');
    assert.deepEqual(b.records(), ['a0', 'b1']);

    assert.deepEqual(await b.engine.resolveConflict('mine'), { ok: true, state: 'synced', sent: true });
    assert.equal(b.status().conflict, null);
    assert.deepEqual(b.records(), ['a0', 'b1']);
    const tip = N.parseSnap(w.tips()[0]);
    assert.deepEqual(tip.parents, [a.stored().base]);
    assert.deepEqual((await w.readCopy(tip.name)).records, ['a0', 'b1']);
    assert.equal(b.fake.replaces.length, 1, 'keeping this device\'s data replaces nothing here');
    const sa = await a.sync();
    assert.equal(sa.state, 'synced', 'the other device is not asked');
    assert.deepEqual(a.records(), ['a0', 'b1']);
    assert.ok(w.converged());
  });

  test('both devices changed: "Use the Other Device\'s Data" replaces this device\'s data and sends nothing', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    b.edit('b1');
    await b.sync();
    const copies = w.snapNames().length;
    const applied = b.applied.length;
    assert.deepEqual(await b.engine.resolveConflict('theirs'), { ok: true, state: 'synced' });
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.equal(w.snapNames().length, copies);
    assert.equal(b.applied.length, applied + 1, 'the screen is told to redraw');
    assert.equal((await a.sync()).state, 'synced');
    assert.deepEqual(a.records(), ['a0', 'a1']);
    assert.ok(w.converged());
  });

  test('an answer is about what was shown: if the folder moved on, nothing is done and the person is asked again', async () => {
    for (const choice of ['mine', 'theirs']) {
      const { w, a, b } = await pcAndTablet();
      a.edit('a1'); await a.sync();
      b.edit('b1'); await b.sync();
      a.edit('a2'); await a.sync();           // the PC sends again while the tablet's dialog is open
      const copies = w.snapNames().length;
      const r = await b.engine.resolveConflict(choice);
      assert.equal(r.ok, false); assert.equal(r.code, 'conflict-changed');
      assert.equal(b.state(), 'conflict');
      assert.equal(b.status().conflict.theirs.counts.projects, 3, 'the question now shows the newer copy');
      assert.deepEqual(b.records(), ['a0', 'b1']);
      assert.equal(w.snapNames().length, copies);
      assert.equal(b.stored().owed, null);
      assert.deepEqual(await b.engine.resolveConflict(choice), choice === 'mine' ? { ok: true, state: 'synced', sent: true } : { ok: true, state: 'synced' });
      await a.sync();
      assert.deepEqual(a.records(), choice === 'mine' ? ['a0', 'b1'] : ['a0', 'a1', 'a2']);
      assert.ok(w.converged());
    }
  });

  test('there is nothing to answer when no question stands, and only two answers exist', async () => {
    const { a } = await pcAndTablet();
    let r = await a.engine.resolveConflict('mine');
    assert.equal(r.code, 'no-conflict');
    r = await a.engine.resolveConflict('newest');
    assert.equal(r.code, 'invalid-input');
    const off = createWorld(Sync).device('Laptop');
    r = await off.engine.resolveConflict('mine');
    assert.equal(r.code, 'not-set-up');
  });

  test('two devices send at the same moment: both are asked; one answers, the other follows without being asked', async () => {
    for (const choice of ['mine', 'theirs']) {
      const { w, a, b } = await forked();
      const sa = await a.sync(); const sb = await b.sync();
      assert.equal(sa.state, 'conflict'); assert.equal(sb.state, 'conflict');
      assert.equal(sa.conflict.reason, 'fork'); assert.equal(sb.conflict.reason, 'fork');
      assert.equal(sa.conflict.theirs.deviceName, 'Tablet'); assert.equal(sb.conflict.theirs.deviceName, 'PC');
      assert.deepEqual(a.records(), ['a0', 'a1']); assert.deepEqual(b.records(), ['a0', 'b1']);
      const tipsBefore = w.tips().map((n) => N.parseSnap(n).id).sort();

      assert.deepEqual(await a.engine.resolveConflict(choice), choice === 'mine' ? { ok: true, state: 'synced', sent: true } : { ok: true, state: 'synced' });
      const kept = choice === 'mine' ? ['a0', 'a1'] : ['a0', 'b1'];
      assert.deepEqual(a.records(), kept);
      assert.equal(w.tips().length, 1);
      const merge = N.parseSnap(w.tips()[0]);
      assert.deepEqual(merge.parents.slice().sort(), tipsBefore, 'the settling copy names both newest copies');
      assert.equal(merge.seq, 3);
      assert.deepEqual((await w.readCopy(merge.name)).records, kept);
      assert.equal(a.stored().owed, null);

      const after = await b.sync();
      assert.equal(after.state, 'synced', 'the question went away by itself');
      assert.equal(after.conflict, null);
      assert.deepEqual(b.records(), kept);
      assert.ok(w.converged());
      assert.deepEqual(w.problems(), []);
    }
  });

  test('three devices send at the same moment: one answer settles it for all three', async () => {
    for (const choice of ['mine', 'theirs']) {
      const w = createWorld(Sync);
      const a = w.device('PC', { records: ['a0'] }); const b = w.device('Tablet'); const c = w.device('Laptop');
      await w.pair(a, b, c);
      a.edit('a1'); b.edit('b1'); c.edit('c1');
      const ha = a.adapter.pause('put'); const hb = b.adapter.pause('put');
      const pa = a.sync(); const pb = b.sync();
      await ha.reached; await hb.reached;
      await c.sync();
      ha.release(); hb.release();
      await pa; await pb;
      assert.equal(w.tips().length, 3);
      const ids = w.tips().map((n) => N.parseSnap(n).id).sort();
      const s = await c.sync();
      assert.equal(s.conflict.reason, 'fork');
      const before = c.records();
      assert.deepEqual(await c.engine.resolveConflict(choice), choice === 'mine' ? { ok: true, state: 'synced', sent: true } : { ok: true, state: 'synced' });
      assert.equal(w.tips().length, 1);
      assert.deepEqual(N.parseSnap(w.tips()[0]).parents.slice().sort(), ids, 'the settling copy names all three');
      if (choice === 'mine') assert.deepEqual(c.records(), before);
      else assert.notDeepEqual(c.records(), before);
      assert.equal((await a.sync()).state, 'synced');
      assert.equal((await b.sync()).state, 'synced');
      assert.deepEqual(a.records(), c.records()); assert.deepEqual(b.records(), c.records());
      assert.ok(w.converged());
    }
  });

  test('a newest copy that cannot be opened is a side that cannot be chosen; this device\'s data can still be kept', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    b.edit('b1');
    cloud.damage(w.tips()[0], (bytes) => { bytes[bytes.length - 1] ^= 1; return bytes; });
    const s = await b.sync();
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.canUseTheirs, false);
    assert.equal(s.conflict.theirs.unreadable, true);
    const r = await b.engine.resolveConflict('theirs');
    assert.equal(r.ok, false); assert.equal(r.code, 'cannot-use-theirs');
    assert.deepEqual(b.records(), ['a0', 'b1']);
    assert.deepEqual(await b.engine.resolveConflict('mine'), { ok: true, state: 'synced', sent: true });
    assert.equal(cloud.removals.length, 0, 'the damaged copy is not deleted');
  });
});

describe('this device\'s own interrupted upload', () => {
  const dieAfterUpload = (d) => d.adapter.onOp(({ phase, op, args }) => { if (phase === 'after' && op === 'put' && isSnap(args[0])) d.tab.kill(); });
  const dieBeforeUpload = (d) => d.adapter.onOp(({ phase, op, args }) => { if (phase === 'before' && op === 'put' && isSnap(args[0])) d.tab.kill(); });

  test('the tab dies after the upload, before "sent" is stored: the copy is taken as this device\'s own, not as a conflict', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.edit('a1');
    dieAfterUpload(a);
    await a.sync();
    assert.equal(w.snapNames().length, 2, 'the copy arrived');
    const st = a.stored();
    assert.notEqual(st.pending, null, 'the note written before the upload is still there');
    assert.notEqual(st.base, st.pending.id);
    assert.notEqual(st.syncedRev, a.fake.stored.rev, '"sent" was never stored');

    a.reopen();
    const uploads = cloud.uploads.length; const downloads = cloud.downloads.length;
    const s = await a.sync();
    assert.equal(s.state, 'synced');
    assert.equal(cloud.uploads.length, uploads, 'nothing is uploaded again');
    assert.equal(cloud.downloads.length, downloads, 'and nothing is downloaded');
    assert.equal(a.stored().base, st.pending.id);
    assert.equal(a.stored().pending, null);
    assert.equal(a.conflictsSeen, 0);
    await b.sync();
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.ok(w.converged());
  });

  test('…and another device has already built on that copy: it is taken up, then the newer copy is received', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1');
    dieAfterUpload(a);
    await a.sync();
    const own = a.stored().pending.id;
    await b.sync(); b.edit('b1'); await b.sync();
    assert.notEqual(N.parseSnap(w.tips()[0]).id, own, 'this device\'s copy is no longer the newest');
    a.reopen();
    const s = await a.sync();
    assert.equal(s.state, 'synced');
    assert.deepEqual(a.records(), ['a0', 'a1', 'b1']);
    assert.equal(a.conflictsSeen, 0);
    assert.ok(w.converged());
  });

  test('…and this device changed something more before looking: that is a real conflict, and it is asked', async () => {
    const { a, b } = await pcAndTablet();
    a.edit('a1');
    dieAfterUpload(a);
    await a.sync();
    await b.sync(); b.edit('b1'); await b.sync();
    a.reopen();
    a.edit('a2');
    const s = await a.sync();
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'both-changed');
    assert.deepEqual(a.records(), ['a0', 'a1', 'a2']);
  });

  test('the tab dies after the note, before the upload: the note is harmless and the change is sent next time', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1');
    dieBeforeUpload(a);
    await a.sync();
    assert.equal(w.snapNames().length, 1, 'nothing arrived');
    const noted = a.stored().pending.id;
    a.reopen();
    // The noted copy is not listed: it may still arrive (a listing can lag), so it is looked for again before another goes up.
    await a.sync();
    assert.equal(w.snapNames().length, 1, 'not sent again at once');
    assert.equal((await a.syncLater()).state, 'synced');
    assert.equal(w.snapNames().length, 2);
    assert.notEqual(N.parseSnap(w.tips()[0]).id, noted, 'a new copy under a new name');
    assert.equal(a.stored().pending, null);
    await b.sync();
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.ok(w.converged());
  });

  test('an upload that failed on this side but did arrive is taken up; one that did not arrive is sent again', async () => {
    for (const arrived of [true, false]) {
      const { w, a, b, cloud } = await pcAndTablet();
      a.edit('a1');
      const syncedRev = a.stored().syncedRev; const base = a.stored().base;
      a.adapter.fail('put', 'offline', { after: arrived });
      const s = await a.sync();
      assert.equal(s.state, 'offline');
      assert.equal(s.error.code, 'offline');
      assert.equal(a.stored().syncedRev, syncedRev, 'a failed upload never marks the change as sent');
      assert.equal(a.stored().base, base);
      assert.equal(w.snapNames().length, arrived ? 2 : 1);
      const uploads = cloud.uploads.length;
      // One that arrived is taken up at once. One that did not is looked for again CONFIRM_DELAY_MS later, and only then sent again.
      assert.equal((await a.sync()).state, 'synced');
      assert.equal(cloud.uploads.length, uploads);
      if (!arrived) assert.equal((await a.syncLater()).state, 'synced');
      assert.equal(cloud.uploads.length, arrived ? uploads : uploads + 1);
      assert.equal(w.snapNames().length, 2);
      assert.equal(a.stored().pending, null);
      assert.equal(a.stored().syncedRev, a.fake.stored.rev);
      await b.sync();
      assert.deepEqual(b.records(), ['a0', 'a1']);
      assert.equal(a.conflictsSeen + b.conflictsSeen, 0);
      assert.ok(w.converged());
    }
  });
});

/* ---------------------------------------------------------------------------------------------------------------------------
 * The tab dies at every step.
 *
 * Each operation is first run undisturbed, counting every call the engine makes to the cloud and to the database (each call is
 * two steps: about to happen, and has happened). Then the whole scenario is built again once per step, the tab is killed at
 * exactly that step, the app is "opened again" on what was stored, and everyone syncs until settled. Whatever the step, the end
 * must be the same as for the undisturbed run, and no question may be asked that the scenario does not allow.
 * ------------------------------------------------------------------------------------------------------------------------- */

async function dieAtEveryStep({ build, operate, finish }) {
  const probe = await build();
  const start = probe.target.tab.n;
  await operate(probe);
  const total = probe.target.tab.n - start;
  assert.ok(total >= 6, 'the operation has steps to die at');
  await finish(probe, 0);
  for (let k = 1; k <= total; k++) {
    const w = await build();
    const d = w.target;
    d.tab.dieAt = d.tab.n + k;
    await operate(w);
    assert.equal(d.tab.dead, true, `step ${k} of ${total} was reached`);
    const at = d.tab.trace[d.tab.trace.length - 1];
    d.reopen();
    try { await finish(w, k); }
    catch (e) { e.message = `the tab died at step ${k} of ${total} (${at}): ${e.message}`; throw e; }
    assert.deepEqual(w.problems(), [], `step ${k} (${at})`);
  }
  return total;
}

describe('the tab dies at every step', () => {
  test('of a send (with an attachment): the change arrives, and nobody is asked anything', async () => {
    await dieAtEveryStep({
      build: async () => {
        const x = await pcAndTablet();
        x.a.db.addUpload('p1/1700000000-scan.png', PNG, 'image/png');
        x.a.edit('a1');
        return Object.assign(x.w, { a: x.a, b: x.b, target: x.a });
      },
      operate: (w) => w.a.sync(),
      finish: async (w) => {
        assert.deepEqual(w.a.records(), ['a0', 'a1'], 'the sender kept its change');
        await w.settle();
        assert.deepEqual(w.b.records(), ['a0', 'a1']);
        assert.deepEqual(w.b.fake.uploadNames(), ['p1/1700000000-scan.png']);
        assert.equal(w.a.conflictsSeen + w.b.conflictsSeen, 0);
      },
    });
  });

  test('of a send that also cleans up old copies: the history stays one line', async () => {
    await dieAtEveryStep({
      build: async () => {
        const x = await pcAndTablet();
        for (let i = 1; i <= 21; i++) { x.a.edit(`a${i}`); await x.a.sync(); }
        x.cloudBefore = x.cloud.names().length;
        x.a.edit('last');
        return Object.assign(x.w, { a: x.a, b: x.b, target: x.a });
      },
      operate: (w) => w.a.sync(),
      finish: async (w) => {
        await w.settle();
        assert.equal(w.b.records().length, 23);
        assert.equal(w.b.records()[22], 'last');
        assert.equal(w.a.conflictsSeen + w.b.conflictsSeen, 0);
        assert.equal(w.tips().length, 1);
      },
    });
  });

  test('of a receive (with an attachment): the copy is applied whole or not at all', async () => {
    await dieAtEveryStep({
      build: async () => {
        const x = await pcAndTablet();
        x.a.db.addUpload('p1/1700000000-scan.png', PNG, 'image/png');
        x.a.edit('a1');
        await x.a.sync();
        return Object.assign(x.w, { a: x.a, b: x.b, target: x.b });
      },
      operate: (w) => w.b.sync(),
      finish: async (w) => {
        const now = w.b.records();
        assert.ok(now.length === 1 || now.length === 2, 'old data or new data, never a mix');
        if (now.length === 1) assert.deepEqual(w.b.fake.uploadNames(), []);
        // The database stores the data first and the attachment after. Dying in between is the one moment the data is here
        // without its attachment: the database refers to a file it does not hold, and the next check fetches it.
        else if (w.b.fake.uploadNames().length === 0) assert.deepEqual(w.b.db.files(), ['p1/1700000000-scan.png']);
        await w.settle();
        assert.deepEqual(w.b.records(), ['a0', 'a1']);
        assert.deepEqual(w.b.fake.uploadNames(), ['p1/1700000000-scan.png']);
        assert.equal(w.a.conflictsSeen + w.b.conflictsSeen, 0);
      },
    });
  });

  const bothChanged = async () => {
    const x = await pcAndTablet();
    x.a.db.addUpload(SCAN, PNG, 'image/png');
    x.a.edit('a1'); await x.a.sync();
    x.b.edit('b1'); await x.b.sync();
    assert.equal(x.b.state(), 'conflict');
    return Object.assign(x.w, { a: x.a, b: x.b, target: x.b });
  };
  const forkOnTablet = async () => {
    const x = await forked({ attach: true });
    await x.b.sync();
    assert.equal(x.b.state(), 'conflict');
    return Object.assign(x.w, { a: x.a, b: x.b, target: x.b });
  };
  // Only the device that was asked may be asked again, and it gives the same answer.
  const sameAnswer = (w, choice) => (d) => { assert.equal(d.name, 'Tablet', 'the other device is never asked'); return choice; };
  // The device that answered finishes first: when its settling copy was noted and is not listed, it looks again
  // CONFIRM_DELAY_MS later before sending it again (review 2, item 9), so it is given that second look before the
  // other device checks (a device that checked in between would see the two copies and be asked too).
  const answeredFirst = async (d) => { await d.syncLater(); await d.syncLater(); };

  for (const [what, build] of [['both changed', bothChanged], ['two devices sent at once', forkOnTablet]]) {
    test(`of "Keep This Device's Data" (${what}): this device's data is never lost, and it wins`, async () => {
      await dieAtEveryStep({
        build,
        operate: (w) => w.b.engine.resolveConflict('mine'),
        finish: async (w) => {
          assert.deepEqual(w.b.records(), ['a0', 'b1'], 'the data the person chose to keep is still here');
          await answeredFirst(w.b);
          const questions = await w.settle({ answer: sameAnswer(w, 'mine'), list: [w.b, w.a] });
          assert.ok(questions <= 1, 'asked again at most once');
          assert.deepEqual(w.a.records(), ['a0', 'b1']);
          assert.deepEqual(w.b.records(), ['a0', 'b1']);
          // The other side's change went, and its attachment with it: that is what was chosen.
          assert.deepEqual(w.a.fake.uploadNames(), []);
          assert.deepEqual(w.b.fake.uploadNames(), []);
        },
      });
    });

    test(`of "Use the Other Device's Data" (${what}): the device ends on the other side's data, never on a mix`, async () => {
      await dieAtEveryStep({
        build,
        operate: (w) => w.b.engine.resolveConflict('theirs'),
        finish: async (w) => {
          const replaced = !w.b.records().includes('b1');
          assert.deepEqual(w.b.records(), replaced ? ['a0', 'a1'] : ['a0', 'b1']);
          await answeredFirst(w.b);
          const questions = await w.settle({ answer: sameAnswer(w, 'theirs'), list: [w.b, w.a] });
          // Once the database was replaced the answer is on record: finishing the job needs no second question.
          assert.equal(questions, replaced ? 0 : 1);
          assert.deepEqual(w.a.records(), ['a0', 'a1']);
          assert.deepEqual(w.b.records(), ['a0', 'a1']);
          // The other side's attachment is on both devices, also when the tab died between the data and the attachment.
          assert.deepEqual(w.a.fake.uploadNames(), [SCAN]);
          assert.deepEqual(w.b.fake.uploadNames(), [SCAN]);
        },
      });
    });
  }

  test('of setting sync up and of joining: trying again (or joining instead) gets there', async () => {
    await dieAtEveryStep({
      build: async () => {
        const w = createWorld(Sync);
        const a = w.device('PC', { records: ['a0'] });
        await a.engine.connect();
        return Object.assign(w, { a, target: a });
      },
      operate: (w) => w.a.setUp(),
      finish: async (w) => {
        assert.deepEqual(w.a.records(), ['a0']);
        await w.a.engine.connect();
        if (w.a.status().enabled) await w.a.sync();
        else {
          const r = await w.a.setUp();
          // The key file went up before the tab died: the vault exists, and the passphrase just typed opens it.
          if (!r.ok) { assert.equal(r.code, 'vault-exists'); assert.equal((await w.a.join()).ok, true); }
        }
        await w.settle({ answer: () => 'mine' });
        assert.deepEqual((await w.readCopy(w.tips()[0])).records, ['a0']);
      },
    });
    await dieAtEveryStep({
      build: async () => {
        const w = createWorld(Sync);
        const a = w.device('PC', { records: ['a0'] }); const b = w.device('Tablet');
        await a.engine.connect(); await a.setUp();
        await b.engine.connect();
        return Object.assign(w, { a, b, target: b });
      },
      operate: (w) => w.b.join(),
      finish: async (w) => {
        await w.b.engine.connect();
        if (!w.b.status().enabled) assert.equal((await w.b.join()).ok, true);
        await w.settle();
        assert.deepEqual(w.b.records(), ['a0']);
      },
    });
  });
});

/* ---------------------------------------------------------------------------------------------------------------------------
 * The cloud fails at every step: offline, signed out, or some other error, before the operation or after it was carried out
 * (an answer that was lost). Nothing may be lost, nothing may be marked as sent that did not arrive, and once the fault is
 * over (and, for a sign-out, the person has reconnected) everything ends where the undisturbed run ends.
 * ------------------------------------------------------------------------------------------------------------------------- */

async function failAtEveryStep({ build, operate, finish, after }) {
  const probe = await build();
  let events = 0;
  const off = probe.target.adapter.onOp(() => { events += 1; });
  await operate(probe);
  off();
  assert.ok(events >= 2, 'the operation talks to the cloud');
  for (const kind of ['offline', 'auth', 'other']) {
    for (let k = 1; k <= events; k++) {
      const w = await build();
      const d = w.target;
      let n = 0; let hit = ''; let name = '';
      d.adapter.onOp(({ phase, op, args }) => {
        n += 1;
        if (n !== k) return;
        hit = `${op}:${phase}`;
        // The file the operation is about (a put names it; a get or a remove names its ref).
        name = op === 'put' ? String(args[0]) : (op === 'get' || op === 'remove') ? String(w.cloud.nameOf(args[0]) || '') : '';
        if (kind === 'auth') d.adapter.expire();
        throw new AdapterError(kind, 'injected ' + kind);
      });
      const result = await operate(w);
      const where = `${kind} at step ${k} of ${events} (${hit})`;
      try {
        // Whatever was marked as this device's base really is in the folder.
        const st = d.stored();
        if (st && st.base) assert.ok(w.snapNames().some((name) => N.parseSnap(name).id === st.base), 'the base is a copy that arrived');
        if (after) await after(w, { kind, hit, name, result });
        if (kind === 'auth') {
          if (d.status().enabled && !hit.startsWith('remove')) assert.equal((await d.sync()).state, 'needs-sign-in', 'signed out stays signed out until a person reconnects');
          await d.engine.reconnect();
        }
        await finish(w, { kind, hit, name, result });
      } catch (e) { e.message = `${where}: ${e.message}`; throw e; }
      assert.deepEqual(w.problems(), [], where);
    }
  }
  return events;
}

describe('the cloud fails at every step', () => {
  const STATE_FOR = { offline: 'offline', auth: 'needs-sign-in', other: 'error' };

  test('of a send (attachment, cleanup): nothing is lost, nothing is asked, and it gets there afterwards', async () => {
    await failAtEveryStep({
      build: async () => {
        const x = await pcAndTablet();
        for (let i = 1; i <= 21; i++) { x.a.edit(`a${i}`); await x.a.sync(); }
        x.a.db.addUpload('p1/1700000000-scan.png', PNG, 'image/png');
        x.a.edit('last');
        return Object.assign(x.w, { a: x.a, b: x.b, target: x.a });
      },
      operate: (w) => w.a.sync(),
      after: async (w, { kind, hit, name }) => {
        // A failure while removing old copies is not a sync failure. Nor is an attachment the cloud storage did not take
        // (kind 'other'): it is skipped and tried again later, and the copy of the database still goes up (review 2).
        const fileSkipped = kind === 'other' && hit.startsWith('put') && isFile(name);
        assert.equal(w.a.state(), hit.startsWith('remove') || fileSkipped ? 'synced' : STATE_FOR[kind]);
        if (fileSkipped) assert.equal(w.a.stored().syncedRev, w.a.fake.stored.rev, 'the change went up without the file');
        assert.equal(w.a.records().length, 23, 'local work carries on, with everything in it');
      },
      finish: async (w) => {
        await w.settle();
        assert.equal(w.b.records()[22], 'last');
        assert.deepEqual(w.b.fake.uploadNames(), ['p1/1700000000-scan.png']);
        assert.equal(w.a.conflictsSeen + w.b.conflictsSeen, 0);
      },
    });
  });

  test('of a receive (attachment): the copy is applied whole or not at all', async () => {
    await failAtEveryStep({
      build: async () => {
        const x = await pcAndTablet();
        x.a.db.addUpload('p1/1700000000-scan.png', PNG, 'image/png');
        x.a.edit('a1');
        await x.a.sync();
        return Object.assign(x.w, { a: x.a, b: x.b, target: x.b });
      },
      operate: (w) => w.b.sync(),
      after: async (w, { kind, hit, name }) => {
        // An attachment that cannot be downloaded (kind 'other') does not hold the copy back: it is applied without the
        // file, which is fetched later (review 2). Anything else: nothing was applied.
        if (kind === 'other' && hit.startsWith('get') && isFile(name)) {
          assert.equal(w.b.state(), 'synced');
          assert.deepEqual(w.b.records(), ['a0', 'a1'], 'the copy was applied');
          assert.deepEqual(w.b.fake.uploadNames(), [], 'without the file, for now');
          assert.equal(w.b.status().files.length, 1);
          assert.equal(w.b.status().files[0].direction, 'receiving');
          return;
        }
        assert.equal(w.b.state(), STATE_FOR[kind]);
        assert.deepEqual(w.b.records(), ['a0'], 'nothing was applied');
        assert.deepEqual(w.b.fake.uploadNames(), []);
      },
      finish: async (w) => {
        await w.settle();
        assert.deepEqual(w.b.records(), ['a0', 'a1']);
        assert.equal(w.a.conflictsSeen + w.b.conflictsSeen, 0);
      },
    });
  });

  for (const choice of ['mine', 'theirs']) {
    test(`of settling a conflict between two devices that sent at once ("${choice}")`, async () => {
      const kept = choice === 'mine' ? ['a0', 'b1'] : ['a0', 'a1'];
      await failAtEveryStep({
        build: async () => {
          const x = await forked();
          await x.b.sync();
          return Object.assign(x.w, { a: x.a, b: x.b, target: x.b });
        },
        operate: (w) => w.b.engine.resolveConflict(choice),
        after: async (w, { result }) => {
          // Either the answer is on record (and then the data is the chosen side's), or nothing happened at all.
          if (result.ok) assert.deepEqual(w.b.records(), kept);
          else assert.deepEqual(w.b.records(), ['a0', 'b1']);
        },
        finish: async (w, { result }) => {
          // The device that answered finishes first (see answeredFirst above: a settling copy whose upload failed is
          // looked for again 10 seconds later before it is sent again).
          if (w.b.status().enabled) { await w.b.syncLater(); await w.b.syncLater(); }
          const questions = await w.settle({ answer: (d) => { assert.equal(d.name, 'Tablet'); return choice; }, list: [w.b, w.a] });
          if (result.ok) assert.equal(questions, 0, 'an answer on record is not asked for again');
          assert.deepEqual(w.a.records(), kept);
          assert.deepEqual(w.b.records(), kept);
        },
      });
    });
  }

  test('of setting up, joining, changing the passphrase and resetting: a refusal with a code, and a retry that works', async () => {
    const CODE_FOR = { offline: 'offline', auth: 'sign-in-needed', other: 'cloud-error' };
    // Set up.
    await failAtEveryStep({
      build: async () => {
        const w = createWorld(Sync);
        const a = w.device('PC', { records: ['a0'] });
        await a.engine.connect();
        return Object.assign(w, { a, target: a });
      },
      operate: (w) => w.a.setUp(),
      finish: async (w, { result, kind }) => {
        if (!result.ok) assert.equal(result.code, CODE_FOR[kind]);
        if (!w.a.status().enabled) {
          const r = await w.a.setUp();
          if (!r.ok) { assert.equal(r.code, 'vault-exists'); assert.equal((await w.a.join()).ok, true); }
        }
        await w.settle({ answer: () => 'mine' });
        assert.deepEqual((await w.readCopy(w.tips()[0])).records, ['a0']);
      },
    });
    // Join.
    await failAtEveryStep({
      build: async () => {
        const w = createWorld(Sync);
        const a = w.device('PC', { records: ['a0'] }); const b = w.device('Tablet');
        await a.engine.connect(); await a.setUp(); await b.engine.connect();
        return Object.assign(w, { a, b, target: b });
      },
      operate: (w) => w.b.join(),
      finish: async (w) => {
        if (!w.b.status().enabled) assert.equal((await w.b.join()).ok, true);
        await w.settle();
        assert.deepEqual(w.b.records(), ['a0']);
      },
    });
    // Change the passphrase.
    await failAtEveryStep({
      build: async () => {
        const x = await pcAndTablet();
        return Object.assign(x.w, { a: x.a, b: x.b, target: x.a });
      },
      operate: (w) => w.a.engine.changePassphrase(PASS, 'a new passphrase'),
      finish: async (w, { result }) => {
        const pass = result.ok ? 'a new passphrase' : PASS;
        if (!result.ok) {
          // Either the old key file is still the one in force, or the new one went up before the fault.
          const r = await w.a.engine.changePassphrase(PASS, 'a new passphrase');
          if (!r.ok) assert.equal(r.code, 'wrong-passphrase', 'the change had already taken effect');
        }
        assert.equal(w.cloud.names().filter(isKey).length >= 1, true);
        w.a.edit('after'); await w.settle();
        assert.deepEqual(w.b.records(), ['a0', 'after'], 'the device that was already set up carries on');
        const c = w.device('Laptop');
        await c.engine.connect();
        assert.equal((await c.join({ passphrase: PASS })).code, 'wrong-passphrase');
        assert.equal((await c.join({ passphrase: 'a new passphrase' })).ok, true, `joins with the new passphrase (${pass})`);
      },
    });
    // Reset.
    await failAtEveryStep({
      build: async () => {
        const x = await pcAndTablet();
        x.a.edit('a1');
        return Object.assign(x.w, { a: x.a, b: x.b, target: x.a });
      },
      operate: (w) => w.a.engine.resetCloud({ passphrase: 'fresh start again', iterations: FAST }),
      finish: async (w, { result }) => {
        assert.deepEqual(w.a.records(), ['a0', 'a1'], 'a reset never touches this device\'s data');
        if (!result.ok) assert.equal((await w.a.engine.resetCloud({ passphrase: 'fresh start again', iterations: FAST })).ok, true);
        // The reset itself is done; if the fault hit the send that follows it, a later check sends copy 1 (one that looks
        // again for the copy whose upload failed, 10 seconds on, before it sends another).
        await w.a.sync();
        assert.equal((await w.a.syncLater()).state, 'synced');
        assert.equal(w.cloud.names().filter(isKey).length, 1);
        assert.equal(w.snapNames().length, 1);
        assert.deepEqual((await w.readCopy(w.tips()[0], 'fresh start again')).records, ['a0', 'a1']);
        assert.equal((await w.b.sync()).state, 'needs-rejoin');
      },
    });
  });

  test('signed out: local work carries on, nothing is lost, and one reconnect resumes', async () => {
    const { w, a, b } = await pcAndTablet();
    a.adapter.expire();
    a.edit('a1');
    const syncedRev = a.stored().syncedRev;
    let s = await a.sync();
    assert.equal(s.state, 'needs-sign-in');
    assert.deepEqual(s.error, { code: 'sign-in-needed', message: 'Not signed in.' });
    a.edit('a2');
    s = await a.sync();
    assert.equal(s.state, 'needs-sign-in');
    assert.deepEqual(a.records(), ['a0', 'a1', 'a2']);
    assert.equal(a.stored().syncedRev, syncedRev);
    const r = await a.engine.reconnect();
    assert.deepEqual(r, { ok: true, state: 'synced' });
    await b.sync();
    assert.deepEqual(b.records(), ['a0', 'a1', 'a2']);
    assert.ok(w.converged());
    // A reconnect that fails says so and leaves the state as it was.
    a.adapter.expire();
    a.adapter.fail('signIn', 'auth');
    const bad = await a.engine.reconnect();
    assert.equal(bad.ok, false); assert.equal(bad.code, 'sign-in-needed');
    assert.equal(a.state(), 'needs-sign-in');
  });

  test('offline: the state says so, and the next check carries on', async () => {
    const { w, a, b } = await pcAndTablet();
    a.adapter.setOffline(true);
    a.edit('a1');
    assert.equal((await a.sync()).state, 'offline');
    assert.equal((await a.sync()).state, 'offline');
    a.adapter.setOffline(false);
    assert.equal((await a.sync()).state, 'synced');
    await b.sync();
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.ok(w.converged());
  });

  test('a failure of the database itself is reported and changes nothing', async () => {
    const { a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    b.db.fail('replaceDatabase', new Error('The browser\'s storage is full.'));
    let s = await b.sync();
    assert.equal(s.state, 'error');
    assert.deepEqual(s.error, { code: 'failed', message: 'The browser\'s storage is full.' });
    assert.deepEqual(b.records(), ['a0']);
    s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.deepEqual(b.records(), ['a0', 'a1']);
    a.edit('a2');
    a.db.fail('syncStore.set', new Error('The browser\'s storage is full.'));
    s = await a.sync();
    assert.equal(s.state, 'error');
    assert.equal(a.stored().pending, null, 'the note could not be written, so nothing was uploaded');
    assert.equal((await a.sync()).state, 'synced');
  });
});

describe('attachments', () => {
  test('added, already there, and removed; the folder never shows a file\'s real name', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    const key = 'project-12/1700000000-grant-report.pdf';
    const bytes = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7) % 256);
    a.db.addUpload(key, bytes, 'application/pdf');
    await a.sync();
    const files = cloud.names().filter(isFile);
    assert.equal(files.length, 1);
    assert.match(files[0], /^file-[0-9a-f]{32}\.cft$/);
    for (const n of cloud.names()) assert.ok(!/grant|report|project-12/.test(n), n);
    assert.ok(!Buffer.from(cloud.read(files[0])).toString('latin1').includes('grant-report'), 'the name is not in the file in the clear either');
    assert.deepEqual((await w.readCopy(w.tips()[0])).header.uploads, [key]);
    // The file went up before the copy that refers to it.
    const order = cloud.uploads.map((u) => u.name);
    assert.ok(order.indexOf(files[0]) < order.indexOf(w.tips()[0]));

    await b.sync();
    assert.deepEqual(b.fake.uploadNames(), [key]);
    const got = b.fake.stored.uploads.get(key);
    assert.equal(got.type, 'application/pdf');
    assert.deepEqual(new Uint8Array(await got.arrayBuffer()), bytes);
    assert.deepEqual(b.fake.replaces[1].added, [key]);

    // More sends and receives: the attachment is neither uploaded nor downloaded again, from either device.
    a.edit('a1'); await a.sync(); await b.sync();
    b.edit('b1'); await b.sync(); await a.sync();
    assert.equal(cloud.uploads.filter((u) => isFile(u.name)).length, 1);
    assert.equal(cloud.downloads.filter((u) => isFile(u.name)).length, 1);
    assert.deepEqual(b.fake.replaces[2].kept, [key]);
    assert.deepEqual(b.fake.replaces[2].added, []);

    // A second attachment from the other device; then the first is removed.
    b.db.addUpload('project-12/1700000001-image.png', PNG, 'image/png');
    await b.sync(); await a.sync();
    assert.deepEqual(a.fake.uploadNames().sort(), [key, 'project-12/1700000001-image.png'].sort());
    a.db.removeUpload(key);
    await a.sync(); await b.sync();
    assert.deepEqual(b.fake.uploadNames(), ['project-12/1700000001-image.png']);
    assert.equal(cloud.names().filter(isFile).length, 2, 'version 1 never deletes an attachment from the folder');
    assert.equal(cloud.removals.filter((r) => isFile(r.name)).length, 0);
    assert.ok(w.converged());
    assert.deepEqual(w.problems(), []);
  });

  test('another device sends while an attachment is going up: the folder is looked at again, and no second newest copy is made', async () => {
    const { w, a, b } = await pcAndTablet();
    a.db.addUpload(SCAN, PNG, 'image/png');
    a.edit('a1');
    let once = true;
    a.adapter.onOp(async ({ phase, op, args }) => {
      if (once && phase === 'after' && op === 'put' && isFile(args[0])) { once = false; b.edit('b1'); await b.sync(); }
    });
    const lists = a.adapter.calls.list;
    const s = await a.sync();
    assert.equal(a.adapter.calls.list, lists + 2, 'listed again after the attachment went up');
    assert.equal(s.state, 'conflict', 'both changed: asked, instead of uploading on top of a copy that is no longer the newest');
    assert.equal(s.conflict.reason, 'both-changed');
    assert.equal(w.tips().length, 1);
    // The attachment that went up is not uploaded again when the question is settled.
    await a.engine.resolveConflict('mine');
    assert.equal(w.cloud.uploads.filter((u) => isFile(u.name)).length, 1);
    await b.sync();
    assert.deepEqual(b.fake.uploadNames(), [SCAN]);
    assert.ok(w.converged());
  });

  test('a copy whose attachment is missing from the folder, or is not the file its name says, is applied without it; the file follows', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.db.addUpload('p1/one.png', PNG, 'image/png');
    await a.sync();
    const fileName = cloud.names().find(isFile);
    const original = cloud.read(fileName);
    cloud.erase(fileName);
    // The record arrives; the file is in neither place this device can reach. That is not an error and blocks nothing.
    let s = await b.sync();
    assert.equal(s.state, 'synced'); assert.equal(s.error, null);
    assert.deepEqual(b.db.files(), ['p1/one.png'], 'the record is here');
    assert.deepEqual(b.fake.uploadNames(), [], 'the file is not');
    assert.equal(b.fake.replaces.length, 2);
    // Altered in place: it does not open, so it is not stored; it is never deleted, and it is not downloaded again and again.
    cloud.write(fileName, original);
    cloud.damage(fileName, (bytes) => { bytes[20] ^= 0xff; return bytes; });
    s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.deepEqual(b.fake.uploadNames(), []);
    const downloads = cloud.downloads.length;
    await b.sync();
    assert.equal(cloud.downloads.length, downloads, 'a file that did not open is not fetched again');
    // Another attachment's file under this one's name.
    a.db.addUpload('p1/two.png', Uint8Array.from([9, 9, 9]), 'image/png');
    await a.sync();
    const second = cloud.names().filter(isFile).find((n) => n !== fileName);
    cloud.erase(fileName);
    cloud.write(fileName, cloud.read(second));
    s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.deepEqual(b.fake.uploadNames(), ['p1/two.png'], 'only the file that is what its name says');
    assert.equal(cloud.removals.filter((r) => isFile(r.name)).length, 0, 'nothing is deleted from the folder');
    // The device that has the file puts it back at its next check, even with nothing else to send; the other then fetches it.
    cloud.erase(fileName);
    const copies = w.snapNames().length;
    assert.equal((await a.sync()).state, 'synced');
    assert.ok(cloud.has(fileName));
    assert.equal(w.snapNames().length, copies, 'no copy was sent for it');
    s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.deepEqual(b.fake.uploadNames().sort(), ['p1/one.png', 'p1/two.png']);
    assert.ok(w.converged());
    assert.deepEqual(w.problems(), []);
  });

  test('a file stored a moment after its record was sent goes up at the next check, with nothing else to send', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.db.addRecordOnly(SCAN);                       // the record is saved first …
    assert.equal((await a.sync()).state, 'synced');  // … and sent, without its file, which is not here yet
    assert.deepEqual((await w.readCopy(w.tips()[0])).header.uploads, [SCAN], 'the copy lists what its database refers to');
    assert.equal(cloud.names().filter(isFile).length, 0);
    assert.equal((await b.sync()).state, 'synced', 'the other device receives the record; nothing waits for the file');
    assert.deepEqual(b.db.files(), [SCAN]);
    a.db.storeUpload(SCAN, PNG, 'image/png');       // … then the file is stored (the counter does not move)
    const copies = w.snapNames().length;
    await a.sync();
    assert.equal(cloud.names().filter(isFile).length, 1, 'the file went up');
    assert.equal(w.snapNames().length, copies, 'and nothing else did');
    await b.sync();
    assert.deepEqual(b.fake.uploadNames(), [SCAN]);
    assert.deepEqual(new Uint8Array(await b.fake.stored.uploads.get(SCAN).arrayBuffer()), PNG);
    assert.ok(w.converged());
    assert.deepEqual(w.problems(), []);
  });

  test('a device that refers to a file it does not hold still sends, and nobody deletes the file', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.db.addUpload(SCAN, PNG, 'image/png');
    await a.sync();
    cloud.erase(cloud.names().find(isFile));          // the tablet will never find it in the folder
    await b.sync();
    assert.deepEqual(b.fake.uploadNames(), []);
    b.edit('b1');
    assert.equal((await b.sync()).state, 'synced', 'the tablet sends although the file is not here');
    assert.deepEqual((await w.readCopy(w.tips()[0])).header.uploads, [SCAN], 'and its copy still lists the file');
    await a.sync();
    assert.deepEqual(a.records(), ['a0', 'b1']);
    assert.deepEqual(a.fake.uploadNames(), [SCAN], 'the PC keeps its file: the copy it received refers to it');
    assert.equal(a.fake.replaces[a.fake.replaces.length - 1].removed.length, 0);
    await b.sync();
    assert.deepEqual(b.fake.uploadNames(), [SCAN], 'the PC put the file back; the tablet has it now');
    assert.deepEqual(w.problems(), []);
  });
});

describe('a receive whose attachments were left half done (the database stores the data first, the attachments after)', () => {
  // The PC sends a change with an attachment; the tablet's tab dies after the data was stored and before the attachment was.
  // Nothing is written down about it: the tablet's database refers to a file it does not hold, and that is the whole story.
  async function diedInBetween() {
    const { w, a, b, cloud } = await pcAndTablet();
    a.db.addUpload(SCAN, PNG, 'image/png');
    a.edit('a1'); await a.sync();
    b.tab.dieOn = 'db.replaceDatabase:stored';
    await b.sync();
    assert.equal(b.tab.dead, true);
    b.reopen();
    assert.deepEqual(b.records(), ['a0', 'a1'], 'the data is the new copy\'s');
    assert.deepEqual(b.db.files(), [SCAN], 'it refers to the attachment');
    assert.deepEqual(b.fake.uploadNames(), [], 'which is not here yet');
    assert.equal(b.stored().uploadsDue, undefined, 'and no note says so');
    assert.equal(b.stored().base, a.stored().base);
    return { w, a, b, cloud };
  }

  test('the next check fetches the file; a copy sent then lists it, so no device is ever told the attachment is gone', async () => {
    const { w, a, b } = await diedInBetween();
    b.edit('b1');
    const s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.deepEqual(b.fake.uploadNames(), [SCAN]);
    const sent = await w.readCopy(w.tips()[0]);
    assert.deepEqual(sent.records, ['a0', 'a1', 'b1']);
    assert.deepEqual(sent.header.uploads, [SCAN], 'the copy the tablet sent still lists the attachment');
    await a.sync();
    assert.deepEqual(a.records(), ['a0', 'a1', 'b1']);
    assert.deepEqual(a.fake.uploadNames(), [SCAN], 'the PC keeps its file');
    assert.deepEqual(a.fake.replaces[a.fake.replaces.length - 1].removed, []);
    assert.equal(w.cloud.uploads.filter((u) => isFile(u.name)).length, 1, 'and it was not uploaded a second time');
    assert.ok(w.converged());
    assert.deepEqual(w.problems(), []);
  });

  test('while the file cannot be fetched (offline, not in the folder, storage full) the device keeps syncing, and the file follows', async () => {
    const { w, a, b, cloud } = await diedInBetween();
    b.edit('b1');
    b.adapter.setOffline(true);
    assert.equal((await b.sync()).state, 'offline');
    b.adapter.setOffline(false);
    const fileName = cloud.names().find(isFile);
    cloud.erase(fileName);
    const s = await b.sync();
    assert.equal(s.state, 'synced', 'a file in neither place is not an error');
    assert.deepEqual((await w.readCopy(w.tips()[0])).header.uploads, [SCAN]);
    assert.deepEqual(b.fake.uploadNames(), []);
    // The PC receives the tablet's copy and keeps its file (the copy refers to it), and puts the file back in the folder.
    await a.sync();
    assert.deepEqual(a.records(), ['a0', 'a1', 'b1']);
    assert.deepEqual(a.fake.uploadNames(), [SCAN]);
    assert.ok(cloud.has(fileName));
    // Storing the file fails once on the tablet: an error for that check, and the next one stores it.
    b.db.fail('saveUpload', new Error('The browser\'s storage is full.'));
    assert.equal((await b.sync()).state, 'error');
    assert.deepEqual(b.fake.uploadNames(), []);
    assert.equal((await b.sync()).state, 'synced');
    assert.deepEqual(b.fake.uploadNames(), [SCAN]);
    assert.ok(w.converged());
    assert.deepEqual(w.problems(), []);
  });

  test('an attachment the received copy no longer refers to stays until the next receive removes it; one the person added is never touched', async () => {
    const { w, a, b } = await pcAndTablet();
    a.db.addUpload('p1/old.png', PNG, 'image/png');
    await a.sync(); await b.sync();
    a.db.removeUpload('p1/old.png');
    await a.sync();
    b.tab.dieOn = 'db.replaceDatabase:stored';
    await b.sync();
    b.reopen();
    assert.deepEqual(b.fake.uploadNames(), ['p1/old.png'], 'still here: the removal had not happened yet');
    assert.deepEqual(b.db.files(), [], 'and nothing refers to it');
    b.db.addUpload('p1/new.png', Uint8Array.from([7, 7, 7]), 'image/png');
    assert.equal((await b.sync()).state, 'synced');
    assert.deepEqual((await w.readCopy(w.tips()[0])).header.uploads, ['p1/new.png'], 'a copy lists only what its database refers to');
    await a.sync();
    assert.deepEqual(a.fake.uploadNames(), ['p1/new.png']);
    a.edit('a1'); await a.sync(); await b.sync();
    assert.deepEqual(b.fake.uploadNames(), ['p1/new.png'], 'the next receive removed the file nothing refers to');
    assert.ok(w.converged());
    assert.deepEqual(w.problems(), []);
  });

  test('the attachment step fails: the database puts everything back, nothing is applied, and the next check receives', async () => {
    const { w, a, b } = await pcAndTablet();
    a.db.addUpload(SCAN, PNG, 'image/png');
    a.edit('a1'); await a.sync();
    const applied = b.applied.length; const applying = b.applying.length; const base = b.stored().base;
    b.db.fail('replaceDatabase.attachments', new Error('The browser\'s storage hiccuped.'));
    const s = await b.sync();
    assert.equal(s.state, 'error');
    assert.deepEqual(b.records(), ['a0']);
    // The screen was told at the swap, and told again when the replace was put back: it redraws the old data.
    assert.equal(b.applying.length, applying + 1);
    assert.equal(b.applied.length, applied + 1);
    assert.equal(b.applied[b.applied.length - 1].ok, false, 'told that the replace did NOT go through');
    assert.equal(b.stored().base, base);
    assert.deepEqual(b.fake.uploadNames(), []);
    assert.equal((await b.sync()).state, 'synced');
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.deepEqual(b.fake.uploadNames(), [SCAN]);
    assert.equal(b.applied[b.applied.length - 1].ok, true);
    assert.ok(w.converged());
    assert.deepEqual(w.problems(), []);
  });

  test('…and while the save that puts storage back is held up, the state still stored for the failed replace is never acted on', async () => {
    // The trap: storage still says "this device's base is the PC's new copy" while the app is back on its OLD data. A check
    // that believed storage would see the old data as changes made on top of that copy and send it: the PC's change would be
    // undone on every device, and nobody would have been asked.
    for (const personTypes of [false, true]) {
      const { w, a, b, cloud } = await pcAndTablet();
      a.db.addUpload(SCAN, PNG, 'image/png');
      a.edit('a1'); await a.sync();
      b.db.fail('replaceDatabase.attachments+stuck', new Error('The browser\'s storage hiccuped.'));
      let s = await b.sync();
      assert.equal(s.state, 'error');
      assert.deepEqual(b.records(), ['a0'], 'the app is back on its own data');
      assert.equal(b.stored().base, a.stored().base, 'storage still names the copy that was not kept');
      assert.equal(b.db.hasUnsavedChanges(), true);
      const uploads = cloud.uploads.length;
      if (personTypes) b.edit('b1', { save: false });
      s = await b.sync();
      assert.equal(cloud.uploads.length, uploads, 'nothing was sent');
      if (personTypes) {
        assert.equal(s.state, 'conflict', 'both changed: asked');
        assert.deepEqual(b.records(), ['a0', 'b1']);
      } else {
        assert.equal(s.state, 'synced', 'received properly this time');
        assert.deepEqual(b.records(), ['a0', 'a1']);
        assert.deepEqual(b.fake.uploadNames(), [SCAN]);
      }
      await a.sync();
      assert.deepEqual(a.records(), ['a0', 'a1'], 'the PC\'s change stands');
      assert.deepEqual(a.fake.uploadNames(), [SCAN]);
      assert.deepEqual(w.problems(), []);
    }
  });

  test('a save that cannot be made right now stops a check before it reads its state, and stops an action with "busy"', async () => {
    const { a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    b.edit('b1', { save: false });
    b.db.fail('snapshot', coded('save-timeout', 'slow'));
    const lists = b.adapter.calls.list;
    let s = await b.sync();
    assert.equal(b.adapter.calls.list, lists, 'the cloud is not even asked');
    assert.equal(s.state, 'synced'); assert.equal(s.error, null);
    b.db.fail('snapshot', coded('busy', 'busy'));
    const r = await b.engine.changePassphrase(PASS, 'new');
    assert.equal(r.ok, false); assert.equal(r.code, 'busy');
    s = await b.sync();
    assert.equal(s.state, 'conflict');
    assert.deepEqual(b.records(), ['a0', 'b1']);
  });

  test('joining again (after a reset elsewhere): the file still missing here is fetched from the new folder, and the copy lists it', async () => {
    const { w, a, b, cloud } = await diedInBetween();
    assert.equal((await a.engine.resetCloud({ passphrase: 'fresh start again' })).ok, true);
    assert.equal((await b.sync()).state, 'needs-rejoin');
    // Joining stores a fresh state; nothing was written down about the file, and nothing needs to be: the first check sees
    // a record without its file and fetches the file from the new folder (the PC sent it again when it reset).
    const calls = b.adapter.calls.get;
    assert.deepEqual(await b.join({ passphrase: 'fresh start again' }), { ok: true, state: 'conflict' });
    assert.deepEqual(b.fake.uploadNames(), [SCAN]);
    assert.ok(b.adapter.calls.get >= calls + 2, 'the key file and the attachment were fetched');
    const uploads = cloud.uploads.length;
    assert.deepEqual(await b.engine.resolveConflict('mine'), { ok: true, state: 'synced', sent: true });
    assert.deepEqual((await w.readCopy(w.tips()[0], 'fresh start again')).header.uploads, [SCAN]);
    assert.equal(cloud.uploads.length, uploads + 1, 'one copy, and the attachment was already there');
    await a.sync();
    assert.deepEqual(a.fake.uploadNames(), [SCAN]);
    assert.deepEqual(w.problems(), []);
  });

  test('a receive stores the state once, with the data, whatever the attachments', async () => {
    const { a, b } = await pcAndTablet();
    const states = [];
    const set = b.db.syncStore.set;
    b.db.syncStore.set = (key, value) => { if (key === 'sync:state') states.push(value); return set(key, value); };
    a.edit('a1'); await a.sync(); await b.sync();
    a.db.addUpload(SCAN, PNG, 'image/png'); await a.sync(); await b.sync();
    assert.deepEqual(states, [], 'the state went in with the data, and nothing else was written');
    assert.deepEqual(b.fake.uploadNames(), [SCAN]);
  });
});

describe('cleanup', () => {
  test('keeps the newest copy and 20 steps behind it, removes oldest first, and a device that was away is not broken', async () => {
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'] }); const b = w.device('Tablet'); const c = w.device('Laptop'); const d = w.device('Phone');
    await w.pair(a, b, c, d);
    for (let i = 1; i <= 30; i++) {
      const from = i % 2 ? a : b;
      await from.sync();
      from.edit(`e${i}`);
      await from.sync();
      assert.equal(w.tips().length, 1);
      assert.ok(w.snapNames().length <= 21);
    }
    const seqs = w.snapNames().map((n) => N.parseSnap(n).seq).sort((x, y) => x - y);
    assert.deepEqual(seqs, Array.from({ length: 21 }, (_, i) => 11 + i), 'the newest (31) and the 20 before it');
    const removed = w.cloud.removals.map((r) => N.parseSnap(r.name).seq);
    assert.deepEqual(removed, removed.slice().sort((x, y) => x - y), 'oldest first');
    assert.equal(removed.length, 10);
    assert.ok(!w.snapNames().some((n) => N.parseSnap(n).id === c.stored().base), 'the copy the laptop last saw is gone');

    // Away, unchanged: receives the newest copy, no question.
    const sc = await c.sync();
    assert.equal(sc.state, 'synced');
    assert.equal(c.records().length, 31);
    // Away, with a change of its own: asked, nothing lost.
    d.edit('d1');
    const sd = await d.sync();
    assert.equal(sd.state, 'conflict');
    assert.equal(sd.conflict.reason, 'both-changed');
    assert.deepEqual(d.records(), ['a0', 'd1']);
    assert.deepEqual(w.problems(), []);
  });

  test('a removal that fails stops the cleanup there (never a newer copy before an older one) and is not a sync failure', async () => {
    const { w, a } = await pcAndTablet();
    for (let i = 1; i <= 20; i++) { a.edit(`a${i}`); await a.sync(); }
    assert.equal(w.snapNames().length, 21);
    // Two sends whose cleanup fails at once: nothing is removed.
    a.adapter.fail('remove', 'other', { times: 2 });
    a.edit('x'); assert.equal((await a.sync()).state, 'synced');
    a.edit('y'); assert.equal((await a.sync()).state, 'synced');
    assert.equal(w.snapNames().length, 23);
    assert.equal(w.cloud.removals.length, 0);
    // The next cleanup: the first removal works, the second fails. Only the oldest copy is gone.
    a.adapter.fail('remove', 'offline', { nth: 2 });
    a.edit('z'); assert.equal((await a.sync()).state, 'synced');
    assert.deepEqual(w.cloud.removals.map((r) => N.parseSnap(r.name).seq), [1]);
    assert.equal(w.tips().length, 1);
    a.edit('w'); await a.sync();
    assert.equal(w.snapNames().length, 21);
    assert.equal(w.tips().length, 1);
  });
});

describe('copies this device must not apply', () => {
  test('a copy written by a newer app: not applied, the person is told to update, and after the update it is', async () => {
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'], app: '1.17.0' });
    const b = w.device('Tablet', { app: '1.16.2' });
    await a.engine.connect(); await a.setUp();
    await b.engine.connect();
    const r = await b.join();
    assert.deepEqual(r, { ok: true, state: 'needs-app-update' });
    assert.equal(b.status().error.code, 'app-update');
    assert.deepEqual(b.records(), []);
    const gets = b.adapter.calls.get;
    assert.equal((await b.sync()).state, 'needs-app-update');
    assert.equal(b.adapter.calls.get, gets, 'the copy is not downloaded again and again');
    assert.equal(b.fake.replaces.length, 0);
    b.app = '1.17.0';
    b.reopen();
    assert.equal((await b.sync()).state, 'synced');
    assert.deepEqual(b.records(), ['a0']);
    // An older copy is applied by a newer app.
    b.edit('b1'); await b.sync();
    a.app = '1.18.3'; a.reopen();
    assert.equal((await a.sync()).state, 'synced');
    assert.deepEqual(a.records(), ['a0', 'b1']);
  });

  test('versions are compared as numbers, and a version that cannot be read is treated as newer', async () => {
    const cases = [['1.16.10', '1.16.9', false], ['1.16.9', '1.16.10', true], ['2.0.0', '1.99.99', false], ['1.16.2', '1.16.2', true], ['next', '1.16.2', false], ['1.16.2', '', false]];
    for (const [writer, reader, applies] of cases) {
      const w = createWorld(Sync);
      const a = w.device('PC', { records: ['a0'], app: writer });
      const b = w.device('Tablet', { app: reader });
      await a.engine.connect(); await a.setUp();
      await b.engine.connect();
      const r = await b.join();
      assert.equal(r.state, applies ? 'synced' : 'needs-app-update', `${writer} read by ${reader}`);
    }
  });

  test('a newer app\'s copy against local changes: the person is asked, and only this device\'s data can be kept', async () => {
    const { w, a, b } = await pcAndTablet();
    a.app = '1.17.0'; a.reopen();
    a.edit('a1'); await a.sync();
    b.edit('b1');
    const s = await b.sync();
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.theirs.needsAppUpdate, true);
    assert.equal(s.conflict.theirs.app, '1.17.0');
    assert.equal(s.conflict.canUseTheirs, false);
    assert.equal((await b.engine.resolveConflict('theirs')).code, 'cannot-use-theirs');
    assert.deepEqual(b.records(), ['a0', 'b1']);
    assert.equal(w.snapNames().length, 2);
  });

  test('an altered, a cut-short, a renamed and a foreign file are each refused, never applied and never deleted', async () => {
    const damages = [
      ['one byte changed', (bytes) => { bytes[bytes.length - 3] ^= 4; return bytes; }],
      ['cut short', (bytes) => bytes.slice(0, bytes.length - 40)],
      ['cut to almost nothing', (bytes) => bytes.slice(0, 10)],
      ['not ours', () => new TextEncoder().encode('<html>Quota exceeded</html>')],
      ['empty', () => new Uint8Array(0)],
    ];
    for (const [what, damage] of damages) {
      const { w, a, b, cloud } = await pcAndTablet();
      a.edit('a1'); await a.sync();
      const tip = w.tips()[0];
      const original = cloud.read(tip);
      cloud.damage(tip, damage);
      // Not an error on every check with no way out: a question, in which this device's data can be kept.
      const s = await b.sync();
      assert.equal(s.state, 'conflict', what);
      assert.equal(s.conflict.reason, 'unreadable', what);
      assert.equal(s.conflict.others.length, 1);
      assert.equal(s.conflict.others[0].unreadable, true);
      assert.equal(s.conflict.canUseTheirs, false);
      assert.ok(s.conflict.mine, 'keeping this device\'s data is offered: it is the way out');
      assert.deepEqual(b.records(), ['a0'], what);
      assert.equal(b.fake.replaces.length, 1, what);
      assert.ok(cloud.has(tip), 'not deleted');
      assert.equal(cloud.removals.length, 0);
      assert.notEqual(b.stored().base, a.stored().base, 'the base is still the copy before it');
      // A damaged download is tried again: once the file is whole, it is applied.
      cloud.damage(tip, () => original);
      assert.equal((await b.sync()).state, 'synced', what);
      assert.deepEqual(b.records(), ['a0', 'a1']);
    }
    // An old copy put back under a newer name (a provider or an attacker replaying it).
    const { w, a, b, cloud } = await pcAndTablet();
    const first = w.tips()[0];
    a.edit('a1'); await a.sync();
    const forged = N.snap({ seq: 9, id: 'zzzzzzzz', parents: [N.parseSnap(w.tips()[0]).id] });
    cloud.write(forged, cloud.read(first));
    const s = await b.sync();
    assert.equal(s.state, 'conflict'); assert.equal(s.conflict.reason, 'unreadable');
    assert.deepEqual(b.records(), ['a0']);
    assert.ok(cloud.has(forged));
    // Keeping this device's data settles it: a copy naming the forged one as its parent, which every device then receives.
    assert.deepEqual(await b.engine.resolveConflict('mine'), { ok: true, state: 'synced', sent: true });
    assert.deepEqual(N.parseSnap(w.tips()[0]).parents, ['zzzzzzzz']);
    assert.ok(cloud.has(forged), 'still not deleted');
    assert.equal((await a.sync()).state, 'synced');
    assert.deepEqual(a.records(), ['a0']);
    assert.ok(w.converged());
  });

  test('a copy whose header is not the shape this app writes, or says a later format, is not applied', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    const keys = await Sync.crypto.openVault(new TextDecoder().decode(cloud.read(cloud.names().find(isKey))), PASS);
    const plant = async (header, seq) => {
      const name = N.snap({ seq, id: N.newId(), parents: [N.parseSnap(w.tips()[0]).id] });
      cloud.write(name, await Sync.crypto.seal(keys, name, header, new TextEncoder().encode('{}')));
      return name;
    };
    await plant({ format: 2, app: '1.16.2', somethingNew: true }, 2);
    let s = await b.sync();
    assert.equal(s.state, 'needs-app-update');
    await plant({ format: 1, app: '1.16.2', device: { id: 'aaaaaaaa', name: 'X' }, at: '', gzip: false, uploads: 'none' }, 3);
    s = await b.sync();
    assert.equal(s.state, 'conflict'); assert.equal(s.conflict.reason, 'unreadable');
    // The right shape, but what is inside is not a database: the database says so, and the copy is a side that cannot be used.
    await plant({ format: 1, app: '1.16.2', device: { id: 'aaaaaaaa', name: 'X' }, at: '', gzip: false, uploads: [] }, 4);
    s = await b.sync();
    assert.equal(s.state, 'conflict'); assert.equal(s.conflict.reason, 'unreadable');
    assert.equal(s.conflict.others[0].deviceName, 'X');
    assert.equal(s.conflict.others[0].unreadable, true);
    assert.equal((await b.engine.resolveConflict('theirs')).code, 'cannot-use-theirs');
    assert.deepEqual(b.records(), ['a0']);
    assert.deepEqual(a.records(), ['a0']);
  });

  test('a device name and a time from another device are passed on as text, cut to a sane length', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    const keys = await Sync.crypto.openVault(new TextDecoder().decode(cloud.read(cloud.names().find(isKey))), PASS);
    const hostile = '<img src=x onerror=alert(1)>'.repeat(200);
    const name = N.snap({ seq: 2, id: 'hhhhhhhh', parents: [a.stored().base] });
    const payload = cloud.read(w.tips()[0]);
    const inner = await Sync.crypto.open(keys, w.tips()[0], payload);
    cloud.write(name, await Sync.crypto.seal(keys, name, { ...inner.header, device: { id: 'hhhhhhhh', name: hostile }, at: hostile, app: '1.16.2' }, inner.payload));
    b.edit('b1');
    const s = await b.sync();
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.theirs.deviceName, hostile.slice(0, 80));
    assert.equal(s.conflict.theirs.at.length, 40);
    // The name a person gives this device is tidied and cut too.
    const c = w.device('Laptop');
    await c.engine.connect();
    await c.join({ deviceName: '  My   very\nlong ' + 'x'.repeat(300) });
    assert.equal(c.status().deviceName.length, 60);
    assert.ok(c.status().deviceName.startsWith('My very long x'));
    const e = w.device('Phone');
    await e.engine.connect();
    await e.join({ deviceName: '   ' });
    assert.equal(e.status().deviceName, 'Unnamed device');
  });
});

describe('the passphrase', () => {
  test('changing it writes the next key file and removes the old one; devices already set up carry on; new ones need the new one', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    const oldKey = cloud.names().find(isKey);
    const snapsBefore = w.snapNames();
    assert.deepEqual(await a.engine.changePassphrase(PASS, 'a new passphrase'), { ok: true });
    const keys = cloud.names().filter(isKey);
    assert.equal(keys.length, 1);
    assert.equal(N.parseKey(keys[0]).n, 2);
    assert.notEqual(keys[0], oldKey);
    assert.deepEqual(w.snapNames(), snapsBefore, 'no copy is uploaded again');
    assert.equal(a.stored().keyName, keys[0]);
    const oldFile = JSON.parse(new TextDecoder().decode(cloud.read(keys[0])));
    assert.equal(oldFile.vaultId, a.stored().vaultId, 'the same vault');

    // The tablet notices the new key file, sees it is the same vault, and carries on in both directions.
    b.edit('b1');
    assert.equal((await b.sync()).state, 'synced');
    assert.equal(b.stored().keyName, keys[0]);
    await a.sync();
    assert.deepEqual(a.records(), ['a0', 'b1']);
    const gets = b.adapter.calls.get;
    await b.sync();
    assert.equal(b.adapter.calls.get, gets, 'the key file is read once, not at every check');

    const c = w.device('Laptop');
    await c.engine.connect();
    assert.equal((await c.join({ passphrase: PASS })).code, 'wrong-passphrase');
    assert.equal((await c.join({ passphrase: 'a new passphrase' })).ok, true);
    assert.deepEqual(c.records(), ['a0', 'b1']);
  });

  test('a wrong old passphrase, an empty new one, and a device that is not set up are refused, and nothing changes', async () => {
    const { w, a, cloud } = await pcAndTablet();
    const before = cloud.names();
    assert.equal((await a.engine.changePassphrase('wrong', 'a new passphrase')).code, 'wrong-passphrase');
    assert.equal((await a.engine.changePassphrase(PASS, '')).code, 'invalid-passphrase');
    assert.deepEqual(cloud.names(), before);
    const c = w.device('Laptop');
    assert.equal((await c.engine.changePassphrase(PASS, 'new')).code, 'not-set-up');
  });

  test('a NEW passphrase needs 12 characters (set up, change, reset); one typed to unlock (join, the old one of a change) is never measured', async () => {
    const SAYS = 'A passphrase needs at least 12 characters.';
    const ELEVEN = 'eleven char';
    assert.equal(Sync.MIN_PASSPHRASE_LENGTH, 12);

    // Setting up: refused before the cloud is asked anything, and nothing is written.
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'] });
    await a.engine.connect();
    const calls = { ...a.adapter.calls };
    assert.deepEqual(await a.setUp({ passphrase: ELEVEN }), { ok: false, code: 'weak-passphrase', message: SAYS });
    assert.deepEqual(await a.setUp({ passphrase: '\u{1F512}'.repeat(11) }), { ok: false, code: 'weak-passphrase', message: SAYS }, 'counted in characters, not in code units');
    assert.deepEqual(a.adapter.calls, calls);
    assert.deepEqual(w.cloud.names(), []);
    assert.equal(a.fake.stored.sync.size, 0);
    assert.equal(a.state(), 'off');
    assert.equal((await a.setUp({ passphrase: 'twelve chars' })).ok, true, 'exactly 12 is enough');

    // Changing it: the new one is measured, the old one is not.
    const before = w.cloud.names();
    assert.deepEqual(await a.engine.changePassphrase('twelve chars', 'short'), { ok: false, code: 'weak-passphrase', message: SAYS });
    assert.equal((await a.engine.changePassphrase('short', 'a long enough passphrase')).code, 'wrong-passphrase', 'a short OLD passphrase is only wrong, never weak');
    assert.deepEqual(w.cloud.names(), before);

    // Joining: a short passphrase is only ever wrong, and one chosen before the rule still opens the vault.
    const b = w.device('Tablet');
    await b.engine.connect();
    assert.equal((await b.join({ passphrase: 'short' })).code, 'wrong-passphrase');
    const old = await Sync.crypto.changePassphrase(new TextDecoder().decode(w.cloud.read(Sync.names.currentKey(w.cloud.names()))), 'twelve chars', 'old', { iterations: FAST });
    w.cloud.write(Sync.names.key(9, 'oldpass1'), new TextEncoder().encode(JSON.stringify(old)));
    assert.equal((await b.join({ passphrase: 'old' })).ok, true, 'a short passphrase from before the rule still joins');
    assert.equal((await a.engine.changePassphrase('old', 'a long enough passphrase')).ok, true, 'and can be changed to a longer one');

    // Resetting: the new passphrase is measured, and nothing in the folder is touched.
    const now = w.cloud.names();
    assert.deepEqual(await a.engine.resetCloud({ passphrase: ELEVEN, iterations: FAST }), { ok: false, code: 'weak-passphrase', message: SAYS });
    assert.deepEqual(w.cloud.names(), now);
    assert.equal(a.state(), 'synced');
  });

  test('two devices change it at the same moment: one takes effect, the other is told and removes its file', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    const ha = a.adapter.pause('list', { nth: 2 }); const hb = b.adapter.pause('list', { nth: 2 });
    const pa = a.engine.changePassphrase(PASS, 'from the PC desk'); const pb = b.engine.changePassphrase(PASS, 'from the tablet now');
    await ha.reached; await hb.reached;
    ha.release(); hb.release();
    const [ra, rb] = await Promise.all([pa, pb]);
    assert.equal([ra, rb].filter((r) => r.ok).length, 1);
    assert.equal((ra.ok ? rb : ra).code, 'changed-elsewhere');
    assert.equal(cloud.names().filter(isKey).length, 1);
    const c = w.device('Laptop');
    await c.engine.connect();
    assert.equal((await c.join({ passphrase: ra.ok ? 'from the PC desk' : 'from the tablet now' })).ok, true);
    a.edit('a1'); await w.settle({ list: [a, b] });
    assert.deepEqual(b.records(), ['a0', 'a1']);
  });
});

describe('resetting the cloud copy', () => {
  test('everything of the old vault is removed, this device\'s data is copy 1 of a new one, and the other device must join again', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.db.addUpload('p1/one.png', PNG, 'image/png');
    a.edit('a1'); await a.sync(); await b.sync();
    b.edit('b-not-sent-yet');
    const oldVault = a.stored().vaultId;
    const oldNames = cloud.names();
    assert.deepEqual(await a.engine.resetCloud({ passphrase: 'fresh start again', iterations: FAST }), { ok: true, state: 'synced' });
    for (const n of oldNames) assert.ok(!cloud.has(n), `${n} is gone`);
    const keys = cloud.names().filter(isKey);
    assert.equal(keys.length, 1);
    assert.equal(N.parseKey(keys[0]).n, 2, 'a higher number than the old key file, so it is in force from the first instant');
    assert.notEqual(a.stored().vaultId, oldVault);
    const snaps = w.snapNames().map(N.parseSnap);
    assert.equal(snaps.length, 1); assert.equal(snaps[0].seq, 1); assert.deepEqual(snaps[0].parents, ['0']);
    assert.equal(cloud.names().filter(isFile).length, 1, 'this device\'s attachment went up again, sealed for the new vault');
    assert.deepEqual((await w.readCopy(snaps[0].name, 'fresh start again')).records, ['a0', 'a1']);
    assert.deepEqual(a.records(), ['a0', 'a1']);

    // The other device: stopped, told why, its data untouched, and it never writes to the folder.
    const uploads = cloud.uploads.length;
    let s = await b.sync();
    assert.equal(s.state, 'needs-rejoin');
    assert.equal(s.error.code, 'vault-reset');
    assert.equal(s.enabled, true);
    const gets = b.adapter.calls.get;
    s = await b.sync();
    assert.equal(s.state, 'needs-rejoin');
    assert.equal(b.adapter.calls.get, gets, 'the foreign key file is not read at every check');
    assert.deepEqual(b.records(), ['a0', 'a1', 'b-not-sent-yet']);
    assert.equal(cloud.uploads.length, uploads);
    assert.equal((await b.engine.resolveConflict('mine')).code, 'no-conflict');
    assert.equal((await b.join({ passphrase: PASS })).code, 'wrong-passphrase');
    // Joining again: it holds data, so it is asked which side to keep.
    const r = await b.join({ passphrase: 'fresh start again' });
    assert.deepEqual(r, { ok: true, state: 'conflict' });
    assert.equal(b.status().conflict.reason, 'unrelated');
    await b.engine.resolveConflict('mine');
    await a.sync();
    assert.deepEqual(a.records(), ['a0', 'a1', 'b-not-sent-yet']);
    assert.ok(w.converged());
    assert.deepEqual(w.problems(), []);
  });

  test('a reset works from a device whose passphrase was forgotten or whose folder is gone, and needs a usable passphrase', async () => {
    const { w, a, cloud } = await pcAndTablet();
    const c = w.device('Laptop', { records: ['the right data'] });
    await c.engine.connect();
    let r = await c.engine.resetCloud({ passphrase: '' });
    assert.equal(r.code, 'invalid-passphrase');
    assert.equal(cloud.names().filter(isKey).length, 1, 'nothing was touched');
    r = await c.engine.resetCloud({ passphrase: 'chosen anew today', deviceName: 'Laptop', iterations: FAST });
    assert.deepEqual(r, { ok: true, state: 'synced' });
    assert.deepEqual((await w.readCopy(w.tips()[0], 'chosen anew today')).records, ['the right data']);
    assert.equal((await a.sync()).state, 'needs-rejoin');
    assert.deepEqual(a.records(), ['a0']);
  });
});

describe('a folder that was emptied or went backwards', () => {
  test('the provider loses the newest copy: the device that had it is asked, and either answer is carried out', async () => {
    for (const choice of ['mine', 'theirs']) {
      const { w, a, b, cloud } = await pcAndTablet();
      a.edit('a1'); await a.sync();
      a.edit('a2'); await a.sync();
      await b.sync();
      cloud.erase(w.tips()[0]);                     // copy 3 is gone; the folder now ends at copy 2
      // The first look might be a listing that is only behind: nothing is asked, sent or received yet.
      const lists = a.adapter.calls.list;
      const first = await a.sync();
      assert.equal(first.state, 'synced');
      assert.deepEqual(a.records(), ['a0', 'a1', 'a2']);
      assert.deepEqual(a.timers.delays(), [10000], 'the folder is looked at again in 10 seconds');
      // A check before then does not ask either.
      assert.equal((await a.sync()).state, 'synced');
      // The second look, after the wait, agrees: now the person is asked.
      const s = await a.syncLater();
      assert.ok(a.adapter.calls.list >= lists + 3);
      assert.equal(s.state, 'conflict');
      assert.equal(s.conflict.reason, 'rolled-back');
      assert.equal(s.conflict.theirs.counts.projects, 2);
      assert.deepEqual(a.records(), ['a0', 'a1', 'a2'], 'nothing is replaced');
      assert.deepEqual(await a.engine.resolveConflict(choice), choice === 'mine' ? { ok: true, state: 'synced', sent: true } : { ok: true, state: 'synced' });
      assert.deepEqual(a.records(), choice === 'mine' ? ['a0', 'a1', 'a2'] : ['a0', 'a1']);
      await w.settle({ answer: () => choice });
      assert.deepEqual(b.records(), a.records());
    }
  });

  test('every copy is gone but the key file is there: asked; keeping this device\'s data starts the history again', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    for (const n of w.snapNames()) cloud.erase(n);
    assert.equal((await a.sync()).state, 'synced', 'first look: not asked yet');
    const s = await a.syncLater();
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'rolled-back');
    assert.deepEqual(s.conflict.others, []);
    assert.equal(s.conflict.theirs, null);
    assert.ok(s.conflict.mine, 'keeping this device\'s data is the way out');
    assert.equal(s.conflict.canUseTheirs, false);
    assert.equal((await a.engine.resolveConflict('theirs')).code, 'cannot-use-theirs');
    assert.deepEqual(await a.engine.resolveConflict('mine'), { ok: true, state: 'synced', sent: true });
    const snap = N.parseSnap(w.tips()[0]);
    assert.equal(snap.seq, 1); assert.deepEqual(snap.parents, ['0']);
    assert.deepEqual(a.records(), ['a0', 'a1']);
    // The tablet never saw copy 2: its base is gone and nothing is as new as it was... it is asked too, and loses nothing.
    b.edit('b1');
    assert.notEqual((await b.sync()).state, 'conflict');
    const sb = await b.syncLater();
    assert.equal(sb.state, 'conflict');
    assert.equal(sb.conflict.reason, 'base-missing');
    assert.deepEqual(b.records(), ['a0', 'b1']);
  });

  test('the whole folder is emptied: sync stops and says so; the data stays; setting up again starts over', async () => {
    const { w, a, cloud } = await pcAndTablet();
    a.edit('a1');
    for (const n of cloud.names()) cloud.erase(n);
    const s = await a.sync();
    assert.equal(s.state, 'needs-rejoin');
    assert.equal(s.error.code, 'no-vault');
    assert.deepEqual(a.records(), ['a0', 'a1']);
    assert.deepEqual(cloud.names(), [], 'nothing is uploaded into a folder that is not this device\'s vault');
    assert.equal((await a.join()).code, 'no-vault');
    assert.deepEqual(await a.setUp(), { ok: true, state: 'synced' });
    assert.deepEqual((await w.readCopy(w.tips()[0])).records, ['a0', 'a1']);
  });

  test('a key file that cannot be read is an error, not a reason to forget the keys', async () => {
    const { a, cloud } = await pcAndTablet();
    cloud.write('key-0009-zzzzzzzz.json', new TextEncoder().encode('{ not a key file'));
    const s = await a.sync();
    assert.equal(s.state, 'error'); assert.equal(s.error.code, 'bad-key-file');
    cloud.erase('key-0009-zzzzzzzz.json');
    assert.equal((await a.sync()).state, 'synced');
  });
});

describe('where sync never runs', () => {
  test('a read-only tab: no check, no send, no receive, no state written', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    b.db.setReadOnly(true);
    const calls = { ...b.adapter.calls };
    const s = await b.sync();
    assert.equal(s.state, 'synced', 'it shows what it last knew');
    assert.deepEqual(b.adapter.calls, calls);
    assert.deepEqual(b.records(), ['a0']);
    for (const r of [await b.engine.resolveConflict('mine'), await b.setUp(), await b.join(), await b.engine.resetCloud({ passphrase: 'x' }), await b.engine.changePassphrase(PASS, 'x')]) {
      assert.equal(r.ok, false);
    }
    assert.equal((await b.setUp()).code, 'read-only');
    assert.equal((await b.engine.turnOff()).code, 'read-only', 'the database refuses the write, and the state stays');
    assert.equal(b.status().enabled, true);
    assert.deepEqual(b.fake.problems, []);
    // The tab becomes read-only in the middle of a send (another tab took over): it stops before writing anything more.
    const { a: a2, w: w2 } = await pcAndTablet();
    a2.edit('a1');
    a2.adapter.onOp(({ phase, op }) => { if (phase === 'after' && op === 'list') a2.db.setReadOnly(true); });
    await a2.sync();
    assert.equal(w2.snapNames().length, 1);
    assert.deepEqual(a2.fake.problems, []);
    assert.equal(a2.stored().pending, null);
    assert.ok(w.snapNames().length >= 2);
  });

  test('switched off: nothing runs; turning off forgets the keys and the state, signs out, and touches neither the folder nor the data', async () => {
    const fresh = createWorld(Sync).device('Laptop', { records: ['c0'] });
    const s0 = await fresh.sync();
    assert.equal(s0.state, 'off'); assert.equal(s0.enabled, false);
    assert.deepEqual(fresh.adapter.calls, { signIn: 0, signOut: 0, account: 0, list: 0, get: 0, put: 0, remove: 0 });

    const { w, a, b, cloud } = await pcAndTablet();
    a.edit('a1');
    const names = cloud.names();
    assert.deepEqual(await a.engine.turnOff(), { ok: true });
    assert.equal(a.state(), 'off');
    assert.equal(a.status().enabled, false);
    assert.equal(a.fake.stored.sync.size, 0, 'keys and state are gone from this device');
    assert.equal(a.adapter.isSignedIn(), false);
    assert.deepEqual(cloud.names(), names);
    assert.deepEqual(a.records(), ['a0', 'a1']);
    const calls = { ...a.adapter.calls };
    await a.sync(); a.edit('a2'); await a.sync();
    assert.deepEqual(a.adapter.calls, calls);
    assert.equal((await a.engine.resolveConflict('mine')).code, 'not-set-up');
    // The other device carries on, and this one can join again.
    b.edit('b1');
    assert.equal((await b.sync()).state, 'synced');
    await a.engine.connect();
    assert.deepEqual(await a.join(), { ok: true, state: 'conflict' });
    assert.ok(w.snapNames().length >= 2);
  });

  test('turning off while a send is in flight: the send stops at its next step and nothing is written afterwards', async () => {
    const { a, cloud } = await pcAndTablet();
    a.edit('a1');
    const hold = a.adapter.pause('list');
    const sending = a.sync();
    await hold.reached;
    const off = a.engine.turnOff();
    hold.release();
    await sending;
    assert.deepEqual(await off, { ok: true });
    assert.equal(cloud.uploads.filter((u) => isSnap(u.name)).length, 1, 'the copy was not uploaded');
    assert.equal(a.fake.stored.sync.size, 0);
    assert.equal(a.state(), 'off');
  });

  test('the in-memory session: not available, and every action is refused', async () => {
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'], db: { memoryOnly: true } });
    assert.equal(a.status().available, false);
    assert.equal((await a.setUp()).code, 'unavailable');
    assert.equal((await a.join()).code, 'unavailable');
    assert.equal((await a.engine.resetCloud({ passphrase: 'x' })).code, 'unavailable');
    await a.sync();
    assert.deepEqual(w.cloud.names(), []);
    assert.equal(a.fake.stored.sync.size, 0);
  });
});

describe('what the screen is told', () => {
  test('status() is plain data (no keys, no bytes) in every state, and listeners hear each change once', async () => {
    const { a, b } = await pcAndTablet();
    const KEYS = ['available', 'enabled', 'state', 'busy', 'account', 'deviceName', 'adapterId', 'lastSyncedAt', 'error', 'conflict', 'progress', 'files'];
    const check = (d) => { const s = d.status(); assert.deepEqual(Object.keys(s), KEYS); assert.deepEqual(JSON.parse(JSON.stringify(s)), s); return s; };
    check(a);
    const heard = [];
    b.engine.onChange(() => { throw new Error('a listener that throws'); });
    const moved = (p) => (p ? ` ${p.direction} ${p.filesDone}/${p.filesTotal}` : '');
    const stop = b.engine.onChange((s) => { assert.deepEqual(Object.keys(s), KEYS); heard.push(s.state + (s.busy ? '*' : '') + moved(s.progress)); });
    a.edit('a1'); await a.sync();
    await b.sync();
    // Checking, receiving (the one copy planned, then arrived, then no longer moving: sync-progress.test.js), done.
    assert.deepEqual(heard, ['synced*', 'syncing*', 'syncing* receiving 0/1', 'syncing* receiving 1/1', 'syncing*', 'synced'], 'checking, receiving, done');
    assert.deepEqual(b.records(), ['a0', 'a1'], 'the throwing listener broke nothing');
    heard.length = 0;
    await b.sync();
    assert.deepEqual(heard, ['synced*', 'synced']);
    b.edit('b1'); a.edit('a2'); await a.sync();
    await b.sync();
    const s = check(b);
    assert.equal(s.state, 'conflict');
    // What a listener or the screen does to its copy changes nothing in the engine.
    s.conflict.mine.deviceName = 'changed by the screen';
    assert.equal(b.status().conflict.mine.deviceName, 'Tablet');
    stop();
    heard.length = 0;
    await b.sync();
    assert.deepEqual(heard, []);
    assert.equal(typeof b.engine.onChange('not a function'), 'function');
  });

  test('a listener told that a copy was applied may throw; the receive stands', async () => {
    const { a, b } = await pcAndTablet();
    b.engine.onApplied(() => { throw new Error('the redraw failed'); });
    a.edit('a1'); await a.sync();
    assert.equal((await b.sync()).state, 'synced');
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.equal(b.applied.length, 2);
  });
});

describe('what is stored on the device is checked before it is used', () => {
  const breakers = [
    ['an unknown version', (s) => ({ ...s, v: 2 })],
    ['not an object', () => 'sync'],
    ['a list', () => []],
    ['a base with no counter beside it', (s) => ({ ...s, baseSeq: null })],
    ['a base that is not an id', (s) => ({ ...s, base: 'NOT-AN-ID' })],
    ['a save counter that is not a number', (s) => ({ ...s, syncedRev: '3' })],
    ['a pending note without a name', (s) => ({ ...s, pending: { id: 'aaaaaaaa', seq: 2, rev: 1 } })],
    ['a pending note whose name says another id', (s) => ({ ...s, pending: { id: 'aaaaaaaa', seq: 2, rev: 1, name: N.snap({ seq: 2, id: 'bbbbbbbb', parents: ['0'] }) } })],
    ['an owed list that is not ids', (s) => ({ ...s, owed: ['x'] })],
    ['a key file name that is not one', (s) => ({ ...s, keyName: 'key.json' })],
    ['a pending note whose size is not a number', (s) => ({ ...s, pending: { id: 'aaaaaaaa', seq: 2, rev: 1, name: N.snap({ seq: 2, id: 'aaaaaaaa', parents: ['0'] }), size: '120' } })],
    ['old files of a reset that are not names', (s) => ({ ...s, resetLeft: ['notes.txt'] })],
    ['another vault\'s state', (s) => ({ ...s, vaultId: 'f'.repeat(32) })],
    ['another cloud\'s state', (s) => ({ ...s, adapterId: 'somewhere-else' })],
    ['no enabled flag', (s) => { const { enabled, ...rest } = s; return rest; }],
  ];

  test('a state that is broken, from another vault or of an unknown version: "join again", never a throw, never a guess', async () => {
    for (const [what, breakIt] of breakers) {
      const { a, cloud } = await pcAndTablet();
      a.edit('a1');
      a.fake.stored.sync.set('sync:state', breakIt(a.fake.state()));
      a.reopen();
      const calls = { ...a.adapter.calls };
      const s = await a.sync();
      assert.equal(s.state, 'needs-rejoin', what);
      assert.equal(s.enabled, true, what);
      assert.equal(s.error.code, 'bad-state', what);
      assert.deepEqual(a.adapter.calls, calls, `${what}: the cloud is not touched`);
      assert.deepEqual(a.records(), ['a0', 'a1']);
      assert.equal(cloud.uploads.filter((u) => isSnap(u.name)).length, 1);
      for (const r of [await a.engine.resolveConflict('mine'), await a.engine.changePassphrase(PASS, 'x')]) assert.equal(r.ok, false, what);
      // Joining again repairs it; the device holds data, so it is asked.
      await a.engine.connect();
      assert.deepEqual(await a.join(), { ok: true, state: 'conflict' }, what);
    }
  });

  test('the keys are missing or are not keys: "join again"; a state that says sync is off: off', async () => {
    for (const bad of [undefined, null, {}, { vaultId: 'x', enc: 1, mac: 2 }]) {
      const { a } = await pcAndTablet();
      if (bad === undefined) a.fake.stored.sync.delete('sync:key'); else a.fake.stored.sync.set('sync:key', bad);
      a.reopen();
      assert.equal((await a.sync()).state, 'needs-rejoin');
    }
    const { a } = await pcAndTablet();
    a.fake.stored.sync.set('sync:state', { ...a.fake.state(), enabled: false });
    a.reopen();
    const calls = { ...a.adapter.calls };
    const s = await a.sync();
    assert.equal(s.state, 'off'); assert.equal(s.enabled, false);
    assert.deepEqual(a.adapter.calls, calls);
  });

  test('a state another tab wrote since this tab last looked is read again before every check', async () => {
    const { w, a } = await pcAndTablet();
    // A second tab on the same PC takes over, sends a change, and goes away again.
    const db2 = a.fake.open();
    const tab2 = Sync.createEngine({ db: db2, adapter: w.cloud.device({ name: 'PC, second tab' }), appVersion: '1.16.2', now: w.now });
    db2.edit('a1');
    assert.equal((await tab2.syncNow()).state, 'synced');
    assert.equal(w.snapNames().length, 2);
    // The first tab's memory still says its base is copy 1 and that nothing was sent since. If it trusted that, it would see
    // copy 2 as another device's and its own data as changed: a conflict with itself. It reads what is stored first.
    const uploads = w.cloud.uploads.length;
    const s = await a.sync();
    assert.equal(s.state, 'synced');
    assert.equal(a.conflictsSeen, 0);
    assert.equal(w.cloud.uploads.length, uploads);
    assert.equal(a.stored().base, N.parseSnap(w.tips()[0]).id);
  });

  test('a state that changed in storage after a check read it is read again before anything is uploaded', async () => {
    const { w, a } = await pcAndTablet();
    a.edit('a1');
    // Between this check's reading of its state and its upload, the stored state changes under it (in the app: a save that
    // puts a failed replace back; here, simply another writer). The check must not carry on from what it read earlier.
    let once = true;
    a.adapter.onOp(({ phase, op }) => {
      if (once && phase === 'after' && op === 'list') { once = false; a.fake.stored.sync.set('sync:state', { ...a.fake.state(), deviceName: 'Renamed meanwhile' }); }
    });
    assert.equal((await a.sync()).state, 'synced');
    assert.equal(a.stored().deviceName, 'Renamed meanwhile', 'the newer stored state was not written over with the older one');
    assert.equal((await w.readCopy(w.tips()[0])).header.device.name, 'Renamed meanwhile');
    assert.equal(w.snapNames().length, 2);
  });

  test('storage that cannot be read is an error state, and the next check tries again', async () => {
    const { a } = await pcAndTablet();
    a.reopen();
    a.db.fail('syncStore.get', new Error('The browser\'s storage did not answer.'));
    let s = await a.sync();
    assert.equal(s.state, 'error');
    s = await a.sync();
    assert.equal(s.state, 'synced');
  });
});

describe('the engine is built from what it is handed', () => {
  test('createEngine refuses a port or an adapter that is missing a function', () => {
    const cloud = createCloud();
    const db = createFakeDb().open();
    const adapter = cloud.device();
    assert.throws(() => Sync.createEngine({ db, adapter: { ...adapter, put: undefined } }), (e) => e.code === 'invalid-input');
    assert.throws(() => Sync.createEngine({ db, adapter: { ...adapter, id: 'Not An Id' } }), (e) => e.code === 'invalid-input');
    assert.throws(() => Sync.createEngine({ db: { ...db, snapshot: undefined }, adapter }), (e) => e.code === 'invalid-input');
    assert.throws(() => Sync.createEngine({ db: { ...db, syncStore: {} }, adapter }), (e) => e.code === 'invalid-input');
    assert.throws(() => Sync.createEngine(), (e) => e.code === 'invalid-input');
    assert.equal(typeof Sync.createEngine({ db, adapter }).syncNow, 'function');
  });

  test('ids come from the random numbers handed in, so a run can be repeated', async () => {
    const run = async () => {
      const w = createWorld(Sync, { seed: 42 });
      const a = w.device('PC', { records: ['a0'] });
      await a.engine.connect(); await a.setUp();
      a.edit('a1'); await a.sync();
      return w.cloud.names();
    };
    assert.deepEqual(await run(), await run());
  });

  test('a database that does not ask for the state at the replace still ends with the state stored', async () => {
    const { a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    const real = b.db.replaceDatabase;
    b.db.replaceDatabase = (bytes, opts) => real.call(b.db, bytes, { ...opts, alsoSet: undefined });
    assert.equal((await b.sync()).state, 'synced');
    assert.equal(b.stored().base, a.stored().base);
    assert.equal(b.stored().syncedRev, b.fake.stored.rev);
  });
});

/* ---------------------------------------------------------------------------------------------------------------------------
 * The app's own engine: Sync.start() and the functions the screen calls.
 * ------------------------------------------------------------------------------------------------------------------------- */

describe('Sync.start() and the screen-facing functions', () => {
  // A fresh copy of js/sync.js (its registry and its app engine are per load), as a normal tab or as the demo sandbox.
  const fresh = (search = '') => { loadApp(['consts', 'sync'], { search }); return globalThis.Sync; };
  const restore = () => { delete globalThis.DB; loadApp(['consts', 'sync']); };
  const OFF = { available: false, enabled: false, state: 'off', busy: false, account: null, deviceName: '', adapterId: null, lastSyncedAt: null, error: null, conflict: null, progress: null, files: [] };

  test('with no adapter registered, sync is not available and nothing a person sees changes', async () => {
    try {
      const S = fresh();
      globalThis.DB = createFakeDb().open();
      assert.deepEqual(S.adapters(), []);
      assert.deepEqual(await S.start(), OFF);
      assert.deepEqual(S.status(), OFF);
      assert.deepEqual(await S.syncNow(), OFF);
      assert.deepEqual(await S.checkAtBoot(3000), OFF);
      for (const r of [await S.connect('memory'), await S.setUp({ passphrase: 'x' }), await S.join({ passphrase: 'x' }), await S.reconnect(), await S.turnOff(),
        await S.resolveConflict('mine'), await S.changePassphrase('a', 'b'), await S.resetCloud({ passphrase: 'x' })]) {
        assert.equal(r.ok, false); assert.equal(r.code, 'unavailable');
      }
      S.poke(); S.setGate(() => true);
      assert.equal(globalThis.DB.problems, undefined);
    } finally { restore(); }
  });

  test('in the demo sandbox, in the in-memory session and before the database offers its sync functions: not available, nothing runs', async () => {
    try {
      for (const [what, search, db] of [
        ['the demo sandbox', '?demo=1', () => createFakeDb().open()],
        ['the in-memory session', '', () => createFakeDb({ memoryOnly: true }).open()],
        ['a database without the sync functions', '', () => ({ isReadOnly: false, liveSummary: () => ({ counts: {} }) })],
        ['no database at all', '', () => undefined],
      ]) {
        const S = fresh(search);
        const cloud = createCloud();
        const adapter = cloud.device();
        S.registerAdapter(adapter);
        globalThis.DB = db();
        assert.deepEqual(await S.start(), OFF, what);
        assert.equal(S.status().available, false, what);
        assert.equal((await S.setUp({ passphrase: PASS, iterations: FAST })).code, 'unavailable', what);
        await S.syncNow();
        assert.deepEqual(adapter.calls, { signIn: 0, signOut: 0, account: 0, list: 0, get: 0, put: 0, remove: 0 }, what);
        assert.deepEqual(cloud.names(), [], what);
      }
    } finally { restore(); }
  });

  test('in the app: set up, send after a save, receive through the gate, and every function reaches the engine', async () => {
    try {
      const S = fresh();
      const cloud = createCloud();
      const fake = createFakeDb({ records: ['a0'] });
      globalThis.DB = fake.open();
      assert.throws(() => S.registerAdapter({ id: 'broken' }), (e) => e.code === 'invalid-input');
      S.registerAdapter(cloud.device({ label: 'Memory Cloud' }));
      assert.deepEqual(S.adapters(), [{ id: 'memory', label: 'Memory Cloud' }]);
      const timers = manualTimers();
      const heard = []; const applied = [];
      S.onChange((s) => heard.push(s.state)); S.onChange(() => { throw new Error('a listener that throws'); });
      S.onApplied((info) => applied.push(info));
      const s0 = await S.start({ timers });
      assert.equal(s0.available, true); assert.equal(s0.state, 'off'); assert.equal(s0.adapterId, 'memory');
      assert.deepEqual(await S.start(), s0, 'starting twice is harmless');
      assert.equal((await S.connect('nowhere')).code, 'unknown-adapter');
      assert.deepEqual(await S.connect('memory'), { ok: true, vaultExists: false, account: 'person@example.org' });
      assert.deepEqual(await S.setUp({ passphrase: PASS, deviceName: 'PC', iterations: FAST }), { ok: true, state: 'synced' });
      assert.equal(S.status().state, 'synced');
      assert.ok(heard.includes('synced'));

      // A save, then 3 seconds: sent.
      globalThis.DB.edit('a1');
      assert.deepEqual(timers.delays(), [3000]);
      timers.fire();
      await S.syncNow();
      assert.equal(cloud.names().filter(isSnap).length, 2);

      // A second device (its own engine) changes something; this one receives only when the gate opens.
      const w = { other: Sync.createEngine({ db: createFakeDb().open(), adapter: cloud.device({ name: 'Tablet' }), appVersion: globalThis.APP_VERSION }) };
      await w.other.connect();
      assert.equal((await w.other.join({ passphrase: PASS, deviceName: 'Tablet' })).state, 'synced');
      let open = false;
      S.setGate(() => open);
      const tabletDb = createFakeDb().open();
      const tablet = Sync.createEngine({ db: tabletDb, adapter: cloud.device({ name: 'Tablet 2' }), appVersion: globalThis.APP_VERSION });
      await tablet.connect(); await tablet.join({ passphrase: PASS, deviceName: 'Tablet 2' });
      tabletDb.edit('t1'); await tablet.syncNow();
      assert.equal((await S.syncNow()).state, 'update-ready');
      assert.deepEqual(globalThis.DB.records(), ['a0', 'a1']);
      open = true;
      S.poke();
      assert.equal((await S.syncNow()).state, 'synced');
      assert.deepEqual(globalThis.DB.records(), ['a0', 'a1', 't1']);
      assert.equal(applied.length, 1); assert.equal(applied[0].deviceName, 'Tablet 2');

      // A conflict, settled from the screen.
      tabletDb.edit('t2'); await tablet.syncNow();
      globalThis.DB.edit('a2');
      assert.equal((await S.syncNow()).state, 'conflict');
      assert.equal(S.status().conflict.theirs.deviceName, 'Tablet 2');
      assert.deepEqual(await S.resolveConflict('mine'), { ok: true, state: 'synced', sent: true });
      assert.equal((await S.checkAtBoot(3000)).state, 'synced');
      assert.deepEqual(await S.changePassphrase(PASS, 'the next passphrase'), { ok: true });
      assert.equal((await S.reconnect()).ok, true);
      assert.equal((await S.connect('memory')).vaultExists, true);
      assert.deepEqual(await S.resetCloud({ passphrase: 'again, from the top', iterations: FAST }), { ok: true, state: 'synced' });
      assert.equal((await tablet.syncNow()).state, 'needs-rejoin');
      assert.deepEqual(await S.turnOff(), { ok: true });
      assert.equal(S.status().state, 'off'); assert.equal(S.status().available, true);
      // Turning off signed out: joining again starts with connecting.
      assert.equal((await S.join({ passphrase: 'again, from the top', deviceName: 'PC' })).code, 'sign-in-needed');
      assert.equal((await S.connect('memory')).vaultExists, true);
      assert.equal((await S.join({ passphrase: 'again, from the top', deviceName: 'PC' })).ok, true);
      S.stop();
      assert.deepEqual(S.status(), OFF);
      assert.deepEqual(fake.problems, []);
    } finally { restore(); }
  });

  test('the app picks the adapter the stored state was made for, and will not swap clouds while sync is on', async () => {
    try {
      const S = fresh();
      const one = createCloud(); const two = createCloud();
      const fake = createFakeDb({ records: ['a0'] });
      globalThis.DB = fake.open();
      S.registerAdapter(one.device({ id: 'one' })); S.registerAdapter(two.device({ id: 'two' }));
      await S.start({ timers: manualTimers() });
      assert.equal(S.status().adapterId, 'one');
      assert.deepEqual(await S.connect('two'), { ok: true, vaultExists: false, account: 'person@example.org' });
      assert.equal(S.status().adapterId, 'two');
      assert.equal((await S.setUp({ passphrase: PASS, deviceName: 'PC', iterations: FAST })).ok, true);
      assert.equal(two.names().length, 2); assert.equal(one.names().length, 0);
      assert.equal((await S.connect('one')).code, 'already-set-up');
      // A reload: the app's engine is built again over the cloud the state names, though it was registered second.
      S.stop();
      await S.start({ timers: manualTimers() });
      assert.equal(S.status().adapterId, 'two');
      assert.equal((await S.syncNow()).state, 'synced');
    } finally { restore(); }
  });

  test('"empty" for a device that joins leans towards "not empty": a device holding only a grant is asked', async () => {
    try {
      const S = fresh();
      const cloud = createCloud();
      // Another device made the vault.
      const first = Sync.createEngine({ db: createFakeDb({ records: ['a0'] }).open(), adapter: cloud.device({ name: 'PC' }), appVersion: globalThis.APP_VERSION });
      await first.connect(); await first.setUp({ passphrase: PASS, deviceName: 'PC', iterations: FAST });
      const db = createFakeDb().open();
      let grants = 1; const asked = [];
      db.row = (sql) => { asked.push(sql); return { c: grants }; };
      globalThis.DB = db;
      S.registerAdapter(cloud.device({ name: 'Tablet' }));
      await S.start({ timers: manualTimers() });
      await S.connect('memory');
      assert.deepEqual(await S.join({ passphrase: PASS, deviceName: 'Tablet' }), { ok: true, state: 'conflict' });
      assert.equal(S.status().conflict.reason, 'unrelated');
      assert.deepEqual(db.records(), []);
      assert.ok(asked.every((sql) => /^SELECT COUNT\(\*\) AS c FROM grants$/.test(sql)), 'it only counts');
      await S.turnOff();
      grants = 0;
      await S.connect('memory');
      assert.deepEqual(await S.join({ passphrase: PASS, deviceName: 'Tablet' }), { ok: true, state: 'synced' });
      assert.deepEqual(db.records(), ['a0']);
      S.stop();
    } finally { restore(); }
  });
});
