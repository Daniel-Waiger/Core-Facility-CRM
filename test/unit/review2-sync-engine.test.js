/* review2-sync-engine.test.js — second independent review of the device sync engine (js/sync.js) and the
 * screen's use of it (js/app.js syncUseTheirs).
 *
 * FINDING ("use the other device's data" replaces unconditionally after an unbounded wait):
 * syncUseTheirs (js/app.js) downloads the safety backup FIRST, closes every dialog, and only then queues
 * Sync.resolveConflict({ use }). That action waits its turn behind any running check (exclusive), then
 * signs in, lists the folder, checks the key, finishes a reset, and downloads the copy's attachments
 * before it applies the copy with NO expectRev and NO gate (apply(pick, null, owed, false)). The page is
 * live the whole time (no overlay until the swap). So:
 *   1. a change the person saves while the choice is being carried out is replaced without a question,
 *      and it is in no backup (the safety copy was taken before it was made);
 *   2. a dialog the person opens in that time has the database replaced under it (the gate is not
 *      asked), and its Save then writes the values it showed onto the copy that was chosen.
 * Both tests FAIL against the code under review.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./helpers/load-module');
const { createWorld } = require('./helpers/sync-world');

loadApp(['consts', 'sync']);
const Sync = globalThis.Sync;

async function bothChanged() {
  const w = createWorld(Sync);
  const a = w.device('PC', { records: ['a0'] });
  const b = w.device('Tablet');
  await w.pair(a, b);
  b.edit('from-tablet');
  await b.sync();
  a.edit('from-pc');
  const s = await a.sync();
  assert.equal(s.state, 'conflict');
  assert.equal(s.conflict.reason, 'both-changed');
  return { w, a, b, theirs: s.conflict.others[0].id };
}

describe('review2: "use the other device\'s data" and what happens while it is being carried out', () => {
  test('a change saved after the choice (so after the safety backup) is not silently discarded', async () => {
    const { a, theirs } = await bothChanged();
    // The screen has just downloaded its safety backup: this is what it holds.
    const inBackup = a.records();
    // The action now waits for its listing (in the app: its turn behind a running check, the listing, the attachments).
    const hold = a.adapter.pause('list');
    const resolving = a.engine.resolveConflict({ use: theirs });
    await hold.reached;
    a.edit('booking-saved-while-waiting');          // the page is live: the person saves a booking
    hold.release();
    const r = await resolving;
    const survives = a.records().includes('booking-saved-while-waiting');
    assert.ok(!inBackup.includes('booking-saved-while-waiting'), '(the safety backup cannot hold it)');
    assert.ok(survives || !r.ok,
      `the booking saved after the choice is gone (records now ${JSON.stringify(a.records())}, answer ${JSON.stringify(r)}) and it is in no backup`);
  });

  test('a dialog opened while the choice is carried out keeps the database it shows (the gate is asked, as for every other replace)', async () => {
    const { a, theirs } = await bothChanged();
    const hold = a.adapter.pause('list');
    const resolving = a.engine.resolveConflict({ use: theirs });
    await hold.reached;
    a.gateOpen = false;                               // the person opened an Edit dialog meanwhile
    hold.release();
    await resolving;
    assert.equal(a.applying.length, 0,
      'the database was swapped under an open dialog (its Save will write the values it showed onto the chosen copy)');
  });
});
