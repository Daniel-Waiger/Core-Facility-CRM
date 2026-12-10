/* sync-engine-safety.test.js — device sync: the engine's answers to an independent review (js/sync.js).
 *
 * Each block holds one finding of the review as a test that failed against the engine it reviewed, and the cases around it that
 * the fix had to keep right. Two or three pretend devices around one pretend cloud folder (helpers/sync-world.js), with the real
 * decision rule, names and encryption. Each describe says, in a line, what is promised.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./helpers/load-module');
const { createWorld, manualTimers, AdapterError, PASS, FAST } = require('./helpers/sync-world');
const { createFakeDb, coded } = require('./helpers/sync-fake-db');
const { createCloud } = require('./helpers/sync-memory-adapter');

loadApp(['consts', 'sync']);
const Sync = globalThis.Sync;
const N = Sync.names;

const SCAN = 'p1/1700000000-scan.png';
const PNG = Uint8Array.from([137, 80, 78, 71, 1, 2, 3]);
const isSnap = (name) => !!N.parseSnap(name);
const isKey = (name) => !!N.parseKey(name);
const S = (seq, id, ...parents) => N.snap({ seq, id, parents: parents.length ? parents : ['0'] });

async function pcAndTablet() {
  const w = createWorld(Sync);
  const a = w.device('PC', { records: ['a0'] });
  const b = w.device('Tablet');
  await w.pair(a, b);
  return { w, a, b, cloud: w.cloud };
}

// Two devices sent at the same moment; returns once the folder has two newest copies.
async function sendAtOnce(w, first, second) {
  const hold = first.adapter.pause('put');
  const sending = first.sync();
  await hold.reached;
  await second.sync();
  hold.release();
  await sending;
}

describe('a base missing from the folder is never taken for "cleaned up" unless cleanup can explain it (review 1)', () => {
  test('decide: base missing, the newest copy only as old as the base: a question, never a receive', () => {
    const names = [S(8, 'aaaaaaa1'), S(9, 'bbbbbbb2', 'aaaaaaa1'), S(10, 'ccccccc3', 'bbbbbbb2')];
    // This device sent copy 10 "ddddddd4" (made from copy 9). That file is gone; another device has since sent ITS copy 10.
    const d = Sync.decide(names, { base: 'ddddddd4', baseSeq: 10, changed: false, pending: null, localEmpty: false });
    assert.deepEqual(d, { action: 'conflict', reason: 'base-missing', tips: [names[2]] });
  });

  test('decide: the same, with the newest copy a few counters ahead (far inside the 20 cleanup keeps)', () => {
    const names = [S(8, 'aaaaaaa1'), S(9, 'bbbbbbb2', 'aaaaaaa1'), S(10, 'ccccccc3', 'bbbbbbb2'), S(11, 'eeeeeee5', 'ccccccc3'), S(12, 'fffffff6', 'eeeeeee5')];
    const d = Sync.decide(names, { base: 'ddddddd4', baseSeq: 10, changed: false, pending: null, localEmpty: false });
    assert.equal(d.action, 'conflict'); assert.equal(d.reason, 'base-missing');
  });

  test('two devices: the folder loses the PC\'s newest copy and the tablet sends; the PC keeps its change and is asked (after a second look)', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.edit('a1');
    assert.equal((await a.sync()).state, 'synced');     // copy 2, made on the PC; the tablet has not looked yet
    cloud.erase(w.tips()[0]);                           // the provider loses it (or it was deleted by hand in the cloud's own screen)
    b.edit('b1');
    assert.equal((await b.sync()).state, 'synced');     // the tablet's base (copy 1) is the newest it sees: it sends its own copy 2
    let s = await a.sync();
    assert.deepEqual(a.records(), ['a0', 'a1'], 'first look: nothing is replaced');
    assert.notEqual(s.state, 'conflict', 'and nobody is asked yet: a listing that is only behind looks the same');
    s = await a.syncLater();
    assert.deepEqual(a.records(), ['a0', 'a1']);
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'base-missing');
    assert.ok(s.conflict.mine, 'the PC\'s data can be kept');
    assert.equal(s.conflict.others[0].deviceName, 'Tablet');
    // Keeping it sends a copy naming the tablet's as its parent; the tablet then receives the PC's data without a question.
    assert.deepEqual(await a.engine.resolveConflict('mine'), { ok: true, state: 'synced', sent: true });
    assert.equal((await b.syncLater()).state, 'synced');
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.ok(w.converged());
  });

  test('a listing that is one upload behind: two devices send at once and the PC\'s next listing lacks its own copy', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.edit('a1'); b.edit('b1');
    await sendAtOnce(w, a, b);
    assert.equal(w.tips().length, 2, 'two newest copies, one from each device');
    const own = cloud.uploads.filter((u) => u.by === 'PC' && isSnap(u.name)).pop().name;
    const real = a.adapter.list.bind(a.adapter);
    let once = true;
    a.adapter.list = async (prefix) => {
      const out = await real(prefix);
      if (!once) return out;
      once = false;
      return out.filter((e) => e.name !== own);
    };
    let s = await a.sync();
    assert.deepEqual(a.records(), ['a0', 'a1'], 'a lagging listing never makes a device receive in its own copy\'s place');
    assert.notEqual(s.state, 'conflict');
    assert.equal(a.fake.replaces.length, 0);
    // The second look (the listing has caught up) shows what is really there: two devices sent at once.
    s = await a.syncLater();
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'fork');
    assert.deepEqual(a.records(), ['a0', 'a1']);
  });

  test('a base that is back by the second look: nothing is asked at all', async () => {
    const { w, a, cloud } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    const tip = w.tips()[0];
    const bytes = cloud.read(tip);
    cloud.erase(tip);
    assert.equal((await a.sync()).state, 'synced');
    cloud.write(tip, bytes);                            // the provider's listing caught up
    const s = await a.syncLater();
    assert.equal(s.state, 'synced');
    assert.equal(a.conflictsSeen, 0);
    assert.deepEqual(a.timers.delays(), [], 'nothing is waiting any more');
  });

  test('cleanup and the rule agree: a device away while more than 20 copies were made receives without a question', async () => {
    const { w, a, b } = await pcAndTablet();
    for (let i = 1; i <= Sync.KEEP_COPIES + 3; i++) { a.edit(`a${i}`); await a.sync(); }
    assert.ok(!w.snapNames().some((n) => N.parseSnap(n).id === b.stored().base), 'the tablet\'s base was cleaned up');
    const s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.equal(b.records().length, Sync.KEEP_COPIES + 4);
    assert.equal(b.conflictsSeen, 0);
  });
});

describe('the gate is asked at the instant of the swap, and the screen is told when it happens (review 2)', () => {
  test('a dialog opened after the check asked the gate and before the swap: the database is NOT replaced under it', async () => {
    const { a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    const real = b.db.replaceDatabase.bind(b.db);
    let gateAtSwap = null;
    b.fake.onReplace = () => { gateAtSwap = b.gateOpen; };
    b.db.replaceDatabase = (bytes, opts) => {
      // The person opens a dialog while the replace is preparing (here: at its first await).
      queueMicrotask(() => { b.gateOpen = false; });
      return real(bytes, opts);
    };
    const s = await b.sync();
    assert.notEqual(gateAtSwap, false, 'the database was swapped at an instant when the app said "not now"');
    assert.equal(s.state, 'update-ready', 'the copy waits, downloaded');
    assert.deepEqual(b.records(), ['a0']);
    // The dialog closes; the app pokes: it is applied, without downloading it again.
    b.db.replaceDatabase = real;
    const gets = b.adapter.calls.get;
    b.gateOpen = true;
    b.engine.poke();
    await b.engine.load();
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.equal(b.state(), 'synced');
    assert.equal(b.adapter.calls.get, gets);
  });

  test('onApplying is called inside the swap (the data is already new, the replace not finished); onApplied after, with ok', async () => {
    const { a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    const seen = [];
    let finished = false;
    b.engine.onApplying((info) => seen.push({ at: 'applying', records: b.db.records(), finished, info }));
    b.engine.onApplied((info) => seen.push({ at: 'applied', records: b.db.records(), finished, info }));
    const real = b.db.replaceDatabase.bind(b.db);
    b.db.replaceDatabase = async (bytes, opts) => { const r = await real(bytes, opts); finished = true; return r; };
    await b.sync();
    assert.deepEqual(seen.map((x) => [x.at, x.records, x.finished]), [['applying', ['a0', 'a1'], false], ['applied', ['a0', 'a1'], true]]);
    assert.deepEqual(Object.keys(seen[0].info), ['deviceName', 'at']);
    assert.equal(seen[1].info.ok, true);
    assert.equal(seen[1].info.deviceName, 'PC');
  });

  test('a replace put back after the swap: onApplied says ok: false, once, and the old data is in place', async () => {
    const { a, b } = await pcAndTablet();
    a.db.addUpload(SCAN, PNG, 'image/png');
    a.edit('a1'); await a.sync();
    b.db.fail('replaceDatabase.attachments', new Error('The storage hiccuped.'));
    const before = { applying: b.applying.length, applied: b.applied.length };
    await b.sync();
    assert.equal(b.applying.length, before.applying + 1);
    assert.equal(b.applied.length, before.applied + 1);
    assert.equal(b.applied[b.applied.length - 1].ok, false);
    assert.deepEqual(b.records(), ['a0']);
  });

  test('a replace refused before the swap (the counter moved) tells the screen nothing', async () => {
    const { a, b } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    const real = b.db.replaceDatabase.bind(b.db);
    b.db.replaceDatabase = (bytes, opts) => { b.edit('typed-just-now', { save: false }); return real(bytes, opts); };
    const before = { applying: b.applying.length, applied: b.applied.length };
    const s = await b.sync();
    assert.equal(s.state, 'conflict');
    assert.deepEqual([b.applying.length, b.applied.length], [before.applying, before.applied]);
  });
});

describe('an interrupted upload of this device is taken as sent only at the size that was uploaded (review 3)', () => {
  test('a cut-short copy of this device\'s own upload is removed and sent again, never adopted', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.edit('a1');
    const off = a.adapter.onOp(({ phase, op, args }) => {
      if (phase === 'after' && op === 'put' && isSnap(args[0])) {
        cloud.damage(args[0], (bytes) => bytes.slice(0, Math.floor(bytes.length / 2)));
        throw new AdapterError('offline', 'The connection dropped during the upload.');
      }
    });
    assert.equal((await a.sync()).state, 'offline');
    off();
    const cut = a.stored().pending;
    assert.ok(Number.isInteger(cut.size) && cut.size > 0, 'the note holds the size that was uploaded');
    assert.ok(cloud.has(cut.name), 'the provider kept half a file under the final name');
    const s = await a.sync();
    assert.equal(s.state, 'synced');
    assert.ok(!cloud.has(cut.name), 'the cut-short copy is gone (only this device made it)');
    assert.notEqual(a.stored().base, cut.id);
    const copy = await w.readCopy(w.tips()[0]);
    assert.deepEqual(copy.records, ['a0', 'a1'], 'the change went up again, whole');
    await b.sync();
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.ok(w.converged());
  });

  test('a whole upload whose answer was lost is adopted: the listed size is the size written down', async () => {
    const { w, a } = await pcAndTablet();
    a.edit('a1');
    a.adapter.fail('put', 'offline', { after: true });
    assert.equal((await a.sync()).state, 'offline');
    const p = a.stored().pending;
    const listed = (await a.adapter.list('')).find((e) => e.name === p.name);
    assert.equal(listed.size, p.size);
    const uploads = w.cloud.uploads.length;
    assert.equal((await a.sync()).state, 'synced');
    assert.equal(a.stored().base, p.id, 'taken up as this device\'s own');
    assert.equal(w.cloud.uploads.length, uploads, 'nothing sent twice');
  });

  test('a note written before sizes were written down is not trusted: the copy is sent again', async () => {
    const { w, a, cloud } = await pcAndTablet();
    a.edit('a1');
    a.adapter.fail('put', 'offline', { after: true });
    await a.sync();
    const st = a.fake.state();
    delete st.pending.size;
    a.fake.stored.sync.set('sync:state', st);
    a.reopen();
    assert.equal((await a.sync()).state, 'synced');
    assert.ok(!cloud.has(st.pending.name));
    assert.deepEqual((await w.readCopy(w.tips()[0])).records, ['a0', 'a1']);
  });
});

describe('no note about attachments can be lost: what is missing is worked out from the truth at every check (review 7)', () => {
  test('data received, tab died before the attachment was stored, sync turned off and on: the other device keeps its file', async () => {
    const { a, b } = await pcAndTablet();
    a.db.addUpload(SCAN, PNG, 'image/png');
    a.edit('a1');
    await a.sync();
    b.tab.dieOn = 'db.replaceDatabase:stored';
    await b.sync();
    b.reopen();
    assert.deepEqual(b.db.files(), [SCAN], 'the tablet has the record');
    assert.deepEqual(b.fake.uploadNames(), [], 'but not the file');

    // Before a check could fetch it (the tablet was offline, say), sync is turned off and set up again on the tablet.
    assert.deepEqual(await b.engine.turnOff(), { ok: true });
    await b.engine.connect();
    const joined = await b.join();
    assert.equal(joined.state, 'conflict', 'the tablet holds data, so it is asked');
    assert.deepEqual(b.fake.uploadNames(), [SCAN], 'its first check fetched the file its data refers to');
    assert.deepEqual(b.status().conflict.mine.counts, b.status().conflict.theirs.counts, 'both sides look the same in the dialog');
    await b.engine.resolveConflict('mine');
    await a.sync();
    assert.deepEqual(a.db.files(), [SCAN], 'the PC still has the record of its attachment');
    assert.deepEqual(a.fake.uploadNames(), [SCAN], 'and its file');
  });

  test('the same, with the file nowhere to fetch: the tablet\'s copy still lists it, and the PC keeps its file', async () => {
    const { a, b, cloud } = await pcAndTablet();
    a.db.addUpload(SCAN, PNG, 'image/png');
    a.edit('a1');
    await a.sync();
    b.tab.dieOn = 'db.replaceDatabase:stored';
    await b.sync();
    b.reopen();
    cloud.erase(cloud.names().find((n) => N.parseFile(n)));
    await b.engine.turnOff();
    await b.engine.connect();
    assert.equal((await b.join()).state, 'conflict');
    assert.deepEqual(b.fake.uploadNames(), []);
    assert.deepEqual(await b.engine.resolveConflict('mine'), { ok: true, state: 'synced', sent: true });
    await a.sync();
    assert.deepEqual(a.fake.uploadNames(), [SCAN], 'the copy the tablet sent refers to the file: nobody deletes it');
    await b.sync();
    assert.deepEqual(b.fake.uploadNames(), [SCAN], 'the PC put it back in the folder, and the tablet has it now');
  });

  test('a received copy refers to a file only this device holds: it goes up in the same check, not at a later one', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.db.addRecordOnly(SCAN); await a.sync();          // the PC's record goes out without its file
    await b.sync();                                     // the tablet has the record
    a.db.removeUpload(SCAN); await a.sync();            // the PC removes it again; the tablet keeps it and changes something
    b.edit('b1');
    assert.equal((await b.sync()).conflict.reason, 'both-changed');
    assert.deepEqual(await b.engine.resolveConflict('mine'), { ok: true, state: 'synced', sent: true });   // the tablet's data, which refers to the file, wins
    a.db.storeUpload(SCAN, PNG, 'image/png');          // the PC's file is stored after all (its import finished late)
    assert.equal((await a.sync()).state, 'synced');     // the PC receives the tablet's data, which refers to the file it holds
    assert.deepEqual(a.db.files(), [SCAN]);
    assert.equal(cloud.names().filter((n) => N.parseFile(n)).length, 1, 'the file went up in that same check');
    await b.sync();
    assert.deepEqual(b.fake.uploadNames(), [SCAN]);
    assert.ok(w.converged());
  });

  test('a reset from the device that lacks the file: the others keep theirs, and it arrives once a device that holds it joins again', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.db.addUpload(SCAN, PNG, 'image/png');
    a.edit('a1');
    await a.sync();
    b.tab.dieOn = 'db.replaceDatabase:stored';
    await b.sync();
    b.reopen();
    b.adapter.setOffline(true);
    await b.sync();
    b.adapter.setOffline(false);
    assert.deepEqual((await b.engine.resetCloud({ passphrase: 'a fresh passphrase' })).ok, true);
    assert.deepEqual((await w.readCopy(w.tips()[0], 'a fresh passphrase')).header.uploads, [SCAN], 'the reset copy lists the file it lacks');
    assert.equal(cloud.names().filter((n) => N.parseFile(n)).length, 0, 'the old folder\'s file went with the reset');
    assert.equal((await a.sync()).state, 'needs-rejoin');
    await a.engine.connect();
    assert.equal((await a.join({ passphrase: 'a fresh passphrase' })).state, 'conflict');
    assert.deepEqual(a.fake.uploadNames(), [SCAN]);
    assert.equal(cloud.names().filter((n) => N.parseFile(n)).length, 1, 'the PC put its file in the new folder at its first check');
    assert.deepEqual(await a.engine.resolveConflict({ use: a.status().conflict.others[0].id }), { ok: true, state: 'synced' });
    assert.deepEqual(a.fake.uploadNames(), [SCAN], 'the copy it took refers to the file: kept');
    await b.sync();
    assert.deepEqual(b.fake.uploadNames(), [SCAN]);
  });
});

describe('a fork seen by a device that changed nothing: every newest copy is offered, and "mine" only when it holds something (review, item 7)', () => {
  async function threeWithFork() {
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'] }); const b = w.device('Tablet'); const c = w.device('Laptop');
    await w.pair(a, b, c);
    a.edit('a1'); b.edit('b1');
    await sendAtOnce(w, a, b);
    assert.equal(w.tips().length, 2);
    return { w, a, b, c };
  }

  test('the laptop changed nothing: no "mine", both newest copies offered newest first, and "mine" is refused', async () => {
    const { w, a, b, c } = await threeWithFork();
    const s = await c.sync();
    assert.equal(s.state, 'conflict'); assert.equal(s.conflict.reason, 'fork');
    assert.equal(s.conflict.mine, null, 'the laptop\'s data is an older state of both newest copies');
    assert.equal(s.conflict.others.length, 2);
    const ids = w.tips().map((n) => N.parseSnap(n).id).sort();
    assert.deepEqual(s.conflict.others.map((o) => o.id).sort(), ids);
    // Newest first: the same counter, so the one sent last comes first.
    assert.ok(s.conflict.others[0].at >= s.conflict.others[1].at);
    assert.deepEqual(s.conflict.theirs, s.conflict.others[0]);
    assert.deepEqual(s.conflict.others.map((o) => o.deviceName).sort(), ['PC', 'Tablet']);
    const r = await c.engine.resolveConflict('mine');
    assert.equal(r.ok, false); assert.equal(r.code, 'nothing-to-keep');
    assert.deepEqual(c.records(), ['a0']);
    assert.equal(w.tips().length, 2, 'nothing was sent');
    assert.equal((await c.engine.resolveConflict({ use: 'zzzzzzzz' })).code, 'not-offered');
    assert.equal((await c.engine.resolveConflict({ use: 'NOT AN ID' })).code, 'invalid-input');
    // Using the second one: the laptop takes it and settles the fork; the other two follow without being asked.
    const pick = s.conflict.others[1];
    assert.deepEqual(await c.engine.resolveConflict({ use: pick.id }), { ok: true, state: 'synced' });
    const kept = pick.deviceName === 'PC' ? ['a0', 'a1'] : ['a0', 'b1'];
    assert.deepEqual(c.records(), kept);
    assert.equal(w.tips().length, 1);
    assert.deepEqual(N.parseSnap(w.tips()[0]).parents.slice().sort(), ids, 'the settling copy names both');
    for (const d of [a, b]) { assert.equal((await d.sync()).state, 'synced'); assert.deepEqual(d.records(), kept); }
    assert.ok(w.converged());
  });

  test('"theirs" is the first of the others, as before', async () => {
    const { w, c } = await threeWithFork();
    const s = await c.sync();
    const first = s.conflict.others[0];
    assert.equal(s.conflict.canUseTheirs, true);
    assert.deepEqual(await c.engine.resolveConflict('theirs'), { ok: true, state: 'synced' });
    assert.deepEqual(c.records(), first.deviceName === 'PC' ? ['a0', 'a1'] : ['a0', 'b1']);
    assert.equal(w.tips().length, 1);
  });

  test('a device whose own copy is one of the newest keeps "mine" (its data is a current side), and is offered the others', async () => {
    const { a } = await threeWithFork();
    const s = await a.sync();
    assert.ok(s.conflict.mine, 'the PC\'s data is its own newest copy');
    assert.equal(s.conflict.others.length, 1);
    assert.equal(s.conflict.others[0].deviceName, 'Tablet');
  });

  test('a device that changed something keeps "mine"; an empty installation never has one', async () => {
    const { w, c } = await threeWithFork();
    c.edit('c1');
    let s = await c.sync();
    assert.ok(s.conflict.mine);
    assert.equal(s.conflict.others.length, 2);
    // A new, empty device joining a folder whose newest copies forked holds nothing at all.
    const e = w.device('Phone');
    await e.engine.connect();
    assert.equal((await e.join()).state, 'conflict');
    s = e.status();
    assert.equal(s.conflict.mine, null);
    assert.equal(s.conflict.others.length, 2);
    assert.equal((await e.engine.resolveConflict('mine')).code, 'nothing-to-keep');
  });

  test('three newest copies: every one is offered, and any one of them can be used', async () => {
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'] }); const b = w.device('Tablet'); const c = w.device('Laptop'); const d = w.device('Phone');
    await w.pair(a, b, c, d);
    a.edit('a1'); b.edit('b1'); c.edit('c1');
    const ha = a.adapter.pause('put'); const hb = b.adapter.pause('put');
    const pa = a.sync(); const pb = b.sync();
    await ha.reached; await hb.reached;
    await c.sync();
    ha.release(); hb.release();
    await pa; await pb;
    assert.equal(w.tips().length, 3);
    const s = await d.sync();
    assert.equal(s.conflict.mine, null);
    assert.deepEqual(s.conflict.others.map((o) => o.deviceName).sort(), ['Laptop', 'PC', 'Tablet']);
    const laptop = s.conflict.others.find((o) => o.deviceName === 'Laptop');
    assert.deepEqual(await d.engine.resolveConflict({ use: laptop.id }), { ok: true, state: 'synced' });
    for (const x of [a, b, c, d]) { await x.sync(); assert.deepEqual(x.records(), ['a0', 'c1'], x.name); }
    assert.ok(w.converged());
  });
});

describe('a copy that would empty this device is never applied silently (review 8)', () => {
  test('the tablet clears its data: the PC is asked, keeps its data and its attachment, and the tablet then receives them', async () => {
    const { w, a, b } = await pcAndTablet();
    a.db.addUpload(SCAN, PNG, 'image/png');
    a.edit('a1'); await a.sync(); await b.sync();
    b.db.clearAll();
    assert.equal((await b.sync()).state, 'synced', 'the device that cleared is not asked: it sends, as for any change');
    const s = await a.sync();
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'would-empty');
    assert.ok(s.conflict.mine, 'keeping this device\'s data is offered');
    assert.equal(s.conflict.mine.counts.projects, 2);
    assert.equal(s.conflict.others[0].counts.projects, 0);
    assert.equal(s.conflict.canUseTheirs, true);
    assert.deepEqual(a.records(), ['a0', 'a1']);
    assert.deepEqual(a.fake.uploadNames(), [SCAN]);
    assert.equal(a.fake.replaces.length, 0);
    assert.deepEqual(await a.engine.resolveConflict('mine'), { ok: true, state: 'synced', sent: true });
    assert.equal((await b.sync()).state, 'synced', 'a device with no data receives without a question');
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.deepEqual(b.fake.uploadNames(), [SCAN]);
    assert.ok(w.converged());
  });

  test('…and when the PC chooses the empty copy, it is emptied', async () => {
    const { w, a, b } = await pcAndTablet();
    a.db.addUpload(SCAN, PNG, 'image/png');
    a.edit('a1'); await a.sync(); await b.sync();
    b.db.clearAll(); await b.sync();
    assert.equal((await a.sync()).conflict.reason, 'would-empty');
    assert.deepEqual(await a.engine.resolveConflict('theirs'), { ok: true, state: 'synced' });
    assert.deepEqual(a.records(), []);
    assert.deepEqual(a.fake.uploadNames(), []);
    assert.ok(w.converged());
  });

  test('empty over empty is not asked; a copy with less data is not asked; a restored backup travels like any change', async () => {
    const { w, a, b } = await pcAndTablet();
    b.db.clearAll(); await b.sync();
    await a.syncLater();
    await a.engine.resolveConflict('theirs');            // the PC takes the empty copy: now both are empty
    assert.deepEqual(a.records(), []);
    b.edit('b1'); b.db.clearAll(); await b.sync();      // the tablet changes something and clears again: another empty copy
    let s = await a.sync();
    assert.equal(s.state, 'synced', 'a device holding nothing receives an empty copy without being asked');
    assert.equal(a.conflictsSeen, 1, 'only the first time');
    // Data again, then a copy with less of it (a record removed, as a restored older backup would): an ordinary receive.
    b.edit('b2'); b.edit('b3'); await b.sync(); await a.sync();
    b.db.restore(['b2']); await b.sync();
    s = await a.sync();
    assert.equal(s.state, 'synced');
    assert.deepEqual(a.records(), ['b2']);
    assert.ok(w.converged());
  });

  test('three devices: one clears; the two others are asked; one answer brings the data back to all three', async () => {
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'] }); const b = w.device('Tablet'); const c = w.device('Laptop');
    await w.pair(a, b, c);
    c.db.clearAll(); await c.sync();
    const sa = await a.sync(); const sb = await b.sync();
    assert.equal(sa.conflict.reason, 'would-empty'); assert.equal(sb.conflict.reason, 'would-empty');
    assert.deepEqual(await a.engine.resolveConflict('mine'), { ok: true, state: 'synced', sent: true });
    for (const d of [b, c]) {
      assert.equal((await d.sync()).state, 'synced', `${d.name} is not asked again`);
      assert.deepEqual(d.records(), ['a0']);
    }
    assert.ok(w.converged());
  });

  test('the question survives a reload: the answer "mine" is carried out after the tab died before the upload', async () => {
    const { w, a, b } = await pcAndTablet();
    b.db.clearAll(); await b.sync();
    assert.equal((await a.sync()).conflict.reason, 'would-empty');
    a.adapter.onOp(({ phase, op, args }) => { if (phase === 'before' && op === 'put' && isSnap(args[0])) a.tab.kill(); });
    await a.engine.resolveConflict('mine');
    a.reopen();
    assert.deepEqual(a.stored().owed.length, 1, 'the answer is on record');
    // The settling copy was noted and is not listed: looked for again 10 seconds later, then sent (review 2, item 9).
    await a.sync();
    assert.equal((await a.syncLater()).state, 'synced');
    assert.deepEqual((await w.readCopy(w.tips()[0])).records, ['a0']);
    await b.sync();
    assert.deepEqual(b.records(), ['a0']);
  });
});

describe('every stuck state has a way out a person can reach (review, item 10)', () => {
  test('a newest copy that cannot be opened, on a device that changed nothing: a question where this device\'s data can be kept', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.edit('a1'); await a.sync();
    cloud.damage(w.tips()[0], (bytes) => { bytes[bytes.length - 1] ^= 1; return bytes; });
    const s = await b.sync();
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'unreadable');
    assert.equal(s.conflict.others[0].unreadable, true);
    assert.equal(s.conflict.others[0].deviceName, '', 'nothing in a file that does not open is believed');
    assert.ok(s.conflict.mine);
    assert.equal((await b.engine.resolveConflict('theirs')).code, 'cannot-use-theirs');
    assert.deepEqual(await b.engine.resolveConflict('mine'), { ok: true, state: 'synced', sent: true });
    assert.equal(cloud.removals.length, 0, 'the damaged copy is not deleted');
    // The PC, whose change went into the damaged copy, keeps it: it sees "both changed"? No: the tablet's copy was made from the
    // damaged one (it names it), so the PC simply receives the tablet's data, which is what the person at the tablet chose.
    await a.sync();
    assert.deepEqual(a.records(), ['a0']);
  });

  test('a reset whose removals fail half-way: ok with a warning, and the next check finishes before it sends', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    for (let i = 1; i <= 3; i++) { a.edit(`a${i}`); await a.sync(); }
    let removals = 0;
    a.adapter.onOp(({ phase, op }) => { if (phase === 'before' && op === 'remove' && ++removals === 2) throw new AdapterError('offline', 'The network went.'); });
    const r = await a.engine.resetCloud({ passphrase: 'a fresh passphrase' });
    assert.equal(r.ok, true, 'the new key file is in force and adopted: the reset happened');
    assert.equal(r.warning, 'cleanup-pending');
    assert.equal(r.state, 'offline');
    assert.match(r.message, /next check/);
    assert.ok(a.stored().resetLeft.length > 0, 'what is left to remove is written down');
    assert.equal(w.snapNames().length, 3, 'old copies are still there, and nothing new was sent beside them');
    const s = await a.sync();
    assert.equal(s.state, 'synced');
    assert.equal(a.stored().resetLeft, null);
    assert.equal(w.snapNames().length, 1);
    assert.deepEqual(N.parseSnap(w.tips()[0]).parents, ['0']);
    assert.equal(cloud.names().filter(isKey).length, 1);
    assert.deepEqual((await w.readCopy(w.tips()[0], 'a fresh passphrase')).records, ['a0', 'a1', 'a2', 'a3']);
    assert.equal((await b.sync()).state, 'needs-rejoin');
  });

  test('a device where only Settings were configured is not "empty": it is asked before joining replaces them', async () => {
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'] });
    const b = w.device('Tablet');
    await a.engine.connect(); await a.setUp();
    b.db.upgradeWrite(); b.edit('__settings__'); b.db.restore([]);   // a save that moved the counter, and no records
    assert.equal(b.fake.stored.rev > 0, true);
    await b.engine.connect();
    assert.deepEqual(await b.join(), { ok: true, state: 'conflict' });
    assert.equal(b.status().conflict.reason, 'unrelated');
    assert.ok(b.status().conflict.mine);
    assert.equal(b.fake.replaces.length, 0);
    // A new installation (counter 0, no data) is not asked.
    const c = w.device('Laptop');
    await c.engine.connect();
    assert.deepEqual(await c.join(), { ok: true, state: 'synced' });
  });

  test('a database that cannot save, check after check, stops showing "Synced"; one busy moment does not', async () => {
    const { a } = await pcAndTablet();
    a.edit('a1', { save: false });
    a.db.blockSaves(true);
    assert.equal((await a.sync()).state, 'synced', 'once: a busy moment');
    assert.equal((await a.sync()).state, 'synced', 'twice');
    const s = await a.sync();
    assert.equal(s.state, 'error', 'three checks in a row');
    assert.equal(s.error.code, 'cannot-save');
    a.db.blockSaves(false);
    const t = await a.sync();
    assert.equal(t.state, 'synced');
    assert.equal(t.error, null);
    // Failures that are not in a row do not add up.
    for (let i = 0; i < 4; i++) {
      a.edit('x' + i); a.db.fail('snapshot', coded('busy', 'busy'));
      assert.equal((await a.sync()).state, 'synced');
      assert.equal((await a.sync()).state, 'synced');
    }
  });

  test('connect is refused in a read-only tab and in the in-memory session, like set up and join', async () => {
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'] });
    a.db.setReadOnly(true);
    let r = await a.engine.connect();
    assert.equal(r.ok, false); assert.equal(r.code, 'read-only');
    assert.equal(a.adapter.calls.signIn, 0, 'no sign-in window is opened');
    const m = w.device('Phone', { db: { memoryOnly: true } });
    r = await m.engine.connect();
    assert.equal(r.ok, false); assert.equal(r.code, 'unavailable');
    assert.equal(m.adapter.calls.signIn, 0);
  });

  test('a copy that needs a newer app names the device that wrote it and its version', async () => {
    const w = createWorld(Sync);
    const a = w.device('Lab Tablet', { records: ['a0'], app: '1.17.0' });
    const b = w.device('PC', { app: '1.16.2' });
    await a.engine.connect(); await a.setUp();
    await b.engine.connect();
    assert.equal((await b.join()).state, 'needs-app-update');
    assert.deepEqual(b.status().error, {
      code: 'app-update', message: 'Update the app on this device to keep syncing: the newest copy was written by a newer version.',
      deviceName: 'Lab Tablet', app: '1.17.0',
    });
    assert.equal((await b.sync()).status, undefined);
    assert.equal(b.status().error.deviceName, 'Lab Tablet', 'still known at the next check');
  });
});

describe('the number of passphrase rounds is the engine\'s, never a caller\'s (review, item 9)', () => {
  const roundsOf = (cloud) => JSON.parse(new TextDecoder().decode(cloud.read(cloud.names().find(isKey)))).kdf.iterations;

  test('set up, change and reset ignore a number of rounds handed to them; the engine\'s option is for tests only', async () => {
    const cloud = createCloud();
    const engine = Sync.createEngine({ db: createFakeDb({ records: ['a0'] }).open(), adapter: cloud.device(), appVersion: '1.16.2', timers: manualTimers() });
    await engine.connect();
    assert.equal((await engine.setUp({ passphrase: PASS, deviceName: 'PC', iterations: 1 })).ok, true);
    assert.equal(roundsOf(cloud), Sync.crypto.DEFAULT_ITERATIONS, 'the default, whatever the caller said');
    const quick = Sync.createEngine({ db: createFakeDb({ records: ['a0'] }).open(), adapter: createCloud().device(), appVersion: '1.16.2', iterations: FAST });
    assert.ok(quick);
    for (const bad of [0, -1, 1.5, '1000', 10 ** 9]) {
      assert.throws(() => Sync.createEngine({ db: createFakeDb().open(), adapter: createCloud().device(), iterations: bad }), (e) => e.code === 'invalid-input', String(bad));
    }
  });

  test('changing the passphrase writes the default number of rounds, not the old file\'s', async () => {
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'] });
    await a.engine.connect(); await a.setUp();
    assert.equal(roundsOf(w.cloud), FAST);
    const slow = Sync.createEngine({ db: a.db, adapter: a.adapter, appVersion: '1.16.2', timers: a.timers });
    assert.deepEqual(await slow.changePassphrase(PASS, 'another long passphrase', { iterations: 1 }), { ok: true });
    assert.equal(roundsOf(w.cloud), Sync.crypto.DEFAULT_ITERATIONS);
  });
});
