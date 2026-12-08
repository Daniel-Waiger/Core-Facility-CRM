/* review-sync-engine.test.js — INDEPENDENT REVIEW of device sync (js/sync.js). These tests FAIL on purpose.
 *
 * Each test reproduces one defect the review found, with the real engine, the real decision rule and the real encryption over
 * the pretend database and the pretend cloud the authors' own tests use (helpers/sync-world.js). A test here goes green when the
 * defect it describes is fixed; none of them changes production code. The findings are described, most severe first, in the
 * review report; the comment above each test is the short form.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./helpers/load-module');
const { createWorld, AdapterError } = require('./helpers/sync-world');

loadApp(['consts', 'sync']);
const Sync = globalThis.Sync;
const N = Sync.names;

const isSnap = (name) => !!N.parseSnap(name);
const S = (seq, id, ...parents) => N.snap({ seq, id, parents: parents.length ? parents : ['0'] });

async function pcAndTablet() {
  const w = createWorld(Sync);
  const a = w.device('PC', { records: ['a0'] });
  const b = w.device('Tablet');
  await w.pair(a, b);
  return { w, a, b, cloud: w.cloud };
}

describe('REVIEW 1: a base that vanished from the folder is not always noticed', () => {
  /* The rule (decide, steps 4 and 8): when this device's base is no longer listed, it is taken to have been cleaned up, unless
     the highest counter in the folder is BELOW the base's. Cleanup only ever removes copies more than 20 counters behind the
     newest one, so a base that is missing while the newest copy is at most 20 counters ahead of it cannot have been cleaned up:
     the provider lost it, a person deleted it in the cloud's own screen, or the listing is behind. The rule does not use that.
     As soon as ANY other device sends one copy on top of the older state, the highest counter is back at the base's, the device
     "has no local changes" (it sent them, in the copy that vanished), and it receives the other device's copy: what it had sent
     is replaced on the very device it was made on, and nobody is asked. */
  test('decide: base missing, newest copy only as old as the base → must not be "pull"', () => {
    const names = [S(8, 'aaaaaaa1'), S(9, 'bbbbbbb2', 'aaaaaaa1'), S(10, 'ccccccc3', 'bbbbbbb2')];
    // This device sent copy 10 "ddddddd4" (made from copy 9). That file is gone; another device has since sent ITS copy 10.
    const d = Sync.decide(names, { base: 'ddddddd4', baseSeq: 10, changed: false, pending: null, localEmpty: false });
    assert.notEqual(d.action, 'pull', 'the newest copy was not made from this device\'s base, and the base cannot have been cleaned up (it is 0 counters behind)');
  });

  test('decide: the same, with the newest copy a few counters ahead (still far inside the 20 that cleanup keeps)', () => {
    const names = [S(8, 'aaaaaaa1'), S(9, 'bbbbbbb2', 'aaaaaaa1'), S(10, 'ccccccc3', 'bbbbbbb2'), S(11, 'eeeeeee5', 'ccccccc3'), S(12, 'fffffff6', 'eeeeeee5')];
    const d = Sync.decide(names, { base: 'ddddddd4', baseSeq: 10, changed: false, pending: null, localEmpty: false });
    assert.notEqual(d.action, 'pull');
  });

  test('two devices: the folder loses the PC\'s newest copy, the tablet sends, and the PC\'s change is gone from the PC without a question', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.edit('a1');
    assert.equal((await a.sync()).state, 'synced');     // copy 2, made on the PC; the tablet has not looked yet
    cloud.erase(w.tips()[0]);                           // the provider loses it (or it was deleted by hand in the cloud's own screen)
    b.edit('b1');
    assert.equal((await b.sync()).state, 'synced');     // the tablet's base (copy 1) is the newest it sees: it sends its own copy 2
    const s = await a.sync();
    assert.ok(a.records().includes('a1') || s.state === 'conflict',
      `the PC's change "a1" was replaced and nobody was asked: the PC now holds ${JSON.stringify(a.records())}, state "${s.state}"`);
  });
});

describe('REVIEW 1b: the same hole, with no file lost at all: a listing that is one upload behind', () => {
  /* Nothing in the plan or in the adapter contract (section 8) says that list() must show a file the moment put() returned.
     Some cloud listings are briefly behind. If this device's own newest upload is missing from ONE listing while another
     device's copy of the same age is in it (two devices sent at the same moment: with a complete listing that is a fork, and
     both are asked), the device takes its base for "cleaned up" and receives the other copy: its own change is replaced on its
     own screen, with no question. The question does come later, when the listing has caught up, but by then the device shows
     the other side's data as "this device's". Either the adapter contract must demand read-after-write listings and phase 5
     must prove it for the provider chosen, or the engine must not take an unexplained missing base for a cleaned-up one. */
  test('two devices send at once; the PC\'s next listing lacks its own upload: the PC\'s change is replaced without a question', async () => {
    const { w, a, b, cloud } = await pcAndTablet();
    a.edit('a1'); b.edit('b1');
    const hold = a.adapter.pause('put');
    const sending = a.sync();
    await hold.reached;
    await b.sync();
    hold.release();
    await sending;
    assert.equal(w.tips().length, 2, 'two newest copies, one from each device');
    // The PC's next listing is behind by exactly its own upload.
    const own = cloud.uploads.filter((u) => u.by === 'PC' && isSnap(u.name)).pop().name;
    const real = a.adapter.list.bind(a.adapter);
    let once = true;
    a.adapter.list = async (prefix) => {
      const out = await real(prefix);
      if (!once) return out;
      once = false;
      return out.filter((e) => e.name !== own);
    };
    const s = await a.sync();
    assert.ok(a.records().includes('a1') || s.state === 'conflict',
      `the PC's change "a1" was replaced and nobody was asked: the PC now holds ${JSON.stringify(a.records())}, state "${s.state}"`);
  });
});

describe('REVIEW 2: the gate is asked once, before the replace starts; the swap happens several steps later', () => {
  /* receive() asks gate() and then calls db.replaceDatabase(). In js/db.js that function awaits the sql.js engine, opens the
     received bytes in a throwaway database, reads the sync keys, saves what is pending and waits for a save in flight BEFORE the
     synchronous block that swaps the database. A dialog the person opens during those awaits (the check runs exactly when the
     tab becomes visible, which is when a person starts clicking) is not seen: the database is replaced under it, and an Edit
     dialog then "sends back what it showed" over the received data, which is the very thing plan section 9 says the gate is for.
     expectRev does not cover it: an open dialog has saved nothing yet. The check that counts has to be made in the same
     synchronous step as the swap (as expectRev is). */
  test('a dialog opened after the gate was asked and before the swap: the database is still replaced under it', async () => {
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
    await b.sync();
    assert.notEqual(gateAtSwap, false, 'the database was swapped at an instant when the app said "not now" (a dialog was open)');
  });
});

describe('REVIEW 3: an interrupted upload is taken as "sent" by its name alone', () => {
  /* adoptOwnUpload: if a file with the noted name is listed, it becomes this device's base and its counter is recorded as sent,
     with nothing checked. If what the provider kept is not the whole file (an upload cut off part-way that the provider stored
     anyway), this device says "Synced" while its change is readable nowhere but here; every other device gets "cannot be
     opened", and the only answer it is offered ("Keep This Device's Data") makes THIS device receive the other one's data
     without being asked, because here nothing is unsent any more. The listing carries each file's size, and the note could
     carry the size that was uploaded. (How likely this is depends on the provider: phase 5 must say whether a cut-off upload
     can leave a file.) */
  test('a cut-short copy of this device\'s own upload is adopted, and the state says synced', async () => {
    const { w, a, cloud } = await pcAndTablet();
    a.edit('a1');
    const off = a.adapter.onOp(({ phase, op, args }) => {
      if (phase === 'after' && op === 'put' && isSnap(args[0])) {
        cloud.damage(args[0], (bytes) => bytes.slice(0, Math.floor(bytes.length / 2)));
        throw new AdapterError('offline', 'The connection dropped during the upload.');
      }
    });
    assert.equal((await a.sync()).state, 'offline');
    off();
    const s = await a.sync();
    const base = a.stored().base;
    const baseName = cloud.names().find((n) => isSnap(n) && N.parseSnap(n).id === base);
    let readable = true;
    try { await w.readCopy(baseName); } catch (_) { readable = false; }
    assert.ok(readable || s.state !== 'synced', `the PC reports "${s.state}" with base ${base}, but that copy in the folder cannot be opened by anyone`);
  });
});

describe('REVIEW 7: the note "attachments are still due" is the only thing that knows a file is missing, and turning sync off deletes it', () => {
  /* A copy lists the attachments that are STORED on the sending device (snapshot().uploads), not the ones its database refers
     to, and a receiving device deletes every stored attachment the list lacks. So a device that holds a record of an attachment
     but not the file must never send. The only thing that stops it is `uploadsDue` in sync:state. turnOff() deletes sync:state
     whole (join() carries the note over only from a state that still exists), and turning sync off and on again is the one way
     out of the "attachment-missing" error that a device with such a note can be stuck in. After that the device joins holding
     data, is asked "this device or the other" about two sides whose five counts are identical, and "Keep This Device's Data"
     sends a copy that lists no attachment: the other device deletes its file without being asked. The seeded simulation finds
     this as soon as it is given a "turn off and join again" step (seed 5608 of the reviewer's extended run). */
  test('data received, tab died before the attachment was stored, sync turned off and on: the other device loses the file', async () => {
    const SCAN = 'p1/1700000000-scan.png';
    const { a, b } = await pcAndTablet();
    a.db.addUpload(SCAN, Uint8Array.from([137, 80, 78, 71, 1, 2, 3]), 'image/png');
    a.edit('a1');
    await a.sync();
    b.tab.dieOn = 'db.replaceDatabase:stored';
    await b.sync();
    b.reopen();
    assert.deepEqual(b.stored().uploadsDue, { need: [SCAN], drop: [] }, 'the tablet has the record and a note that the file is still due');
    assert.deepEqual(b.db.files(), [SCAN]);
    assert.deepEqual(b.fake.uploadNames(), []);

    // Before a check could finish the job (the tablet was offline, say), sync is turned off and set up again on the tablet.
    assert.deepEqual(await b.engine.turnOff(), { ok: true });
    await b.engine.connect();
    const joined = await b.join();
    assert.equal(joined.state, 'conflict', 'the tablet holds data, so it is asked');
    assert.deepEqual(b.status().conflict.mine.counts, b.status().conflict.theirs.counts, 'both sides look the same in the dialog');
    await b.engine.resolveConflict('mine');
    await a.sync();
    assert.deepEqual(a.db.files(), [SCAN], 'the PC still has the record of its attachment');
    assert.deepEqual(a.fake.uploadNames(), [SCAN], 'the PC\'s file was deleted by a copy from a device that never had it');
  });
});
