/* sync-engine-choice.test.js — the device sync engine (js/sync.js) after the second independent review.
 *
 * Each describe block is one finding of that review, with the rule the engine now keeps:
 *   1. "Use the Other Device's Data" replaces this device's data only as it was when the person chose: the save counter is read
 *      at the choice, and the database refuses the replace (nothing touched, a code, the question still standing) if anything was
 *      saved after it, or if a dialog is open at the instant of the swap (the gate is asked, as for every other replace). The two
 *      first tests are the reviewer's, unchanged in substance.
 *   2. One attachment that cannot be sent or received never holds up the copy of the database or the other attachments; it is
 *      remembered, tried again after 2 minutes, then twice as long each time (at most an hour), and listed for the screen.
 *   3. A sign-in to another account than the one the device set up with is refused before that account's folder is looked at.
 *   4. A stopped engine is inert (writes nothing, tells nothing), and the app's next engine starts only once the old one's last
 *      step has ended.
 *   5. A copy of this device's own whose upload it never heard back about and that the listing does not show is looked for again
 *      10 seconds later before another is sent.
 *   6. "Keep This Device's Data" says whether the copy was sent; Turn Off stops a transfer in flight; what an adapter is handed.
 *   7. Mutations that survived the first suite: "this device holds nothing new" must count a change that is still unsaved.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./helpers/load-module');
const { createWorld, manualTimers, PASS, FAST, AdapterError } = require('./helpers/sync-world');
const { createCloud } = require('./helpers/sync-memory-adapter');
const { createFakeDb } = require('./helpers/sync-fake-db');

loadApp(['consts', 'sync']);
const Sync = globalThis.Sync;
const N = Sync.names;
const isFile = (name) => !!N.parseFile(name);
const isSnap = (name) => !!N.parseSnap(name);
const SCAN = 'p1/1700000000-scan.png';
const BYTES = Uint8Array.from([137, 80, 78, 71, 1, 2, 3]);

async function pcAndTablet() {
  const w = createWorld(Sync);
  const a = w.device('PC', { records: ['a0'] });
  const b = w.device('Tablet');
  await w.pair(a, b);
  return { w, a, b, cloud: w.cloud };
}

async function bothChanged() {
  const { w, a, b } = await pcAndTablet();
  b.edit('from-tablet');
  await b.sync();
  a.edit('from-pc');
  const s = await a.sync();
  assert.equal(s.state, 'conflict');
  assert.equal(s.conflict.reason, 'both-changed');
  return { w, a, b, theirs: s.conflict.others[0].id };
}

describe('1. "use the other device\'s data" replaces only the data as it was at the choice (review 2, finding 1)', () => {
  test('a change saved after the choice (so after the safety backup) is not silently discarded', async () => {
    const { a, theirs } = await bothChanged();
    const inBackup = a.records();
    const hold = a.adapter.pause('list');
    const resolving = a.engine.resolveConflict({ use: theirs });
    await hold.reached;
    a.edit('booking-saved-while-waiting');
    hold.release();
    const r = await resolving;
    assert.ok(!inBackup.includes('booking-saved-while-waiting'), '(the safety backup cannot hold it)');
    assert.ok(a.records().includes('booking-saved-while-waiting'), 'the booking saved after the choice is still here');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'changed-since-choice');
    assert.match(r.message, /^Nothing was replaced: this device's data changed after you chose\./);
    assert.equal(a.state(), 'conflict', 'the question still stands');
    assert.equal(a.applying.length, 0);
  });

  test('a dialog opened while the choice is carried out keeps the database it shows (the gate is asked, as for every other replace)', async () => {
    const { a, theirs } = await bothChanged();
    const hold = a.adapter.pause('list');
    const resolving = a.engine.resolveConflict({ use: theirs });
    await hold.reached;
    a.gateOpen = false;
    hold.release();
    const r = await resolving;
    assert.equal(a.applying.length, 0, 'the database was swapped under an open dialog');
    assert.equal(r.code, 'not-now');
    assert.equal(a.state(), 'conflict');
    // Choosing again once the dialog is closed works.
    a.gateOpen = true;
    const again = await a.engine.resolveConflict({ use: theirs });
    assert.deepEqual(again, { ok: true, state: 'synced' });
    assert.deepEqual(a.records(), ['a0', 'from-tablet']);
  });

  test('a change saved while the answer waits its turn behind a running check is refused before anything is fetched', async () => {
    const { a, theirs } = await bothChanged();
    const replaces = a.fake.replaces.length;
    const hold = a.adapter.pause('list');
    const checking = a.engine.syncNow();
    await hold.reached;
    const resolving = a.engine.resolveConflict({ use: theirs });   // the choice: the counter is read now
    a.edit('saved-meanwhile');
    hold.release();
    await checking;
    const gets = a.adapter.calls.get;
    const r = await resolving;
    assert.equal(r.code, 'changed-since-choice');
    assert.equal(a.adapter.calls.get, gets, 'nothing more was downloaded');
    assert.ok(a.records().includes('saved-meanwhile'));
    assert.equal(a.fake.replaces.length, replaces, 'nothing was replaced');
  });

  test('a change that cannot be saved at the moment of the swap: nothing is replaced, and the person is told to try again', async () => {
    const { a, theirs } = await bothChanged();
    const hold = a.adapter.pause('list');
    const resolving = a.engine.resolveConflict({ use: theirs });
    await hold.reached;
    a.db.blockSaves(true);
    a.edit('typed-not-saved', { save: false });
    hold.release();
    const r = await resolving;
    assert.equal(r.code, 'cannot-save-now');
    assert.ok(a.records().includes('typed-not-saved'));
    a.db.blockSaves(false);
    a.db.flush();
    // The change is saved now: it was made after the choice, so the question is still to be answered.
    assert.equal((await a.engine.resolveConflict({ use: theirs })).ok, true);
  });

  test('the replace carries the counter of the choice to the database', async () => {
    const { a, theirs } = await bothChanged();
    const rev = a.fake.stored.rev;
    const seen = [];
    a.fake.onReplace = (info) => seen.push(info.expectRev);
    assert.equal((await a.engine.resolveConflict({ use: theirs })).ok, true);
    assert.deepEqual(seen, [rev]);
  });
});

describe('2. one attachment never holds up the rest (review 2, finding 2)', () => {
  // The cloud refuses every upload of an attachment while `refuse.on` (as Google does for a file too large for the connection).
  function refuseFiles(d, refuse) {
    d.adapter.onOp(({ phase, op, args }) => {
      if (refuse.on && phase === 'before' && op === 'put' && isFile(args[0])) throw new AdapterError('other', 'The cloud storage did not take the file.');
    });
  }

  test('an attachment that cannot be uploaded: the change still reaches the other device, the file is listed, and tried again later', async () => {
    const { w, a, b } = await pcAndTablet();
    const refuse = { on: true };
    refuseFiles(a, refuse);
    a.db.addUpload(SCAN, BYTES, 'image/png');
    a.edit('renamed-on-pc');
    const s = await a.sync();
    assert.equal(s.state, 'synced', 'not an error state');
    assert.equal(a.stored().syncedRev, a.fake.stored.rev, 'the copy went up');
    assert.deepEqual(s.files, [{ key: SCAN, direction: 'sending', message: 'The cloud storage did not take the file.' }]);
    assert.ok(!w.cloud.names().some(isFile));
    assert.ok(a.timers.delays().includes(2 * 60 * 1000), 'tried again after 2 minutes');
    // A check before the wait is over does not send the file again.
    const puts = a.adapter.calls.put;
    a.edit('another');
    await a.sync();
    assert.equal(a.adapter.calls.put, puts + 1, 'only the copy went up');
    // The other device receives everything else; the copy lists the file it lacks.
    await b.sync();
    assert.deepEqual(b.records(), ['a0', 'renamed-on-pc', 'another']);
    assert.deepEqual(b.db.files(), [SCAN]);
    assert.deepEqual(b.fake.uploadNames(), []);
    // A second failure waits twice as long.
    a.timers.fire();
    await a.sync();
    assert.ok(a.timers.delays().includes(4 * 60 * 1000), 'then after 4 minutes');
    // Once it goes through, the note is gone and the other device fetches it.
    refuse.on = false;
    a.timers.fire();
    const t = await a.sync();
    assert.deepEqual(t.files, []);
    assert.ok(w.cloud.names().some(isFile));
    await b.sync();
    assert.deepEqual(b.fake.uploadNames(), [SCAN]);
    assert.ok(w.converged());
    assert.deepEqual(w.problems(), []);
  });

  test('the wait never grows past an hour', async () => {
    const { a } = await pcAndTablet();
    refuseFiles(a, { on: true });
    a.db.addUpload(SCAN, BYTES, 'image/png');
    for (let i = 0; i < 9; i++) { a.timers.fire(); await a.sync(); }
    assert.deepEqual(a.timers.delays(), [60 * 60 * 1000]);
  });

  test('an attachment that cannot be downloaded: the copy is applied without it, and the file is fetched later', async () => {
    const { w, a, b } = await pcAndTablet();
    a.db.addUpload(SCAN, BYTES, 'image/png');
    a.edit('a1');
    await a.sync();
    let refuse = true;
    b.adapter.onOp(({ phase, op, args }) => {
      if (refuse && phase === 'before' && op === 'get' && isFile(w.cloud.nameOf(args[0]))) throw new AdapterError('other', 'A file from the cloud arrived incomplete.');
    });
    const s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.deepEqual(b.records(), ['a0', 'a1'], 'the copy was applied');
    assert.deepEqual(b.fake.uploadNames(), []);
    assert.deepEqual(s.files, [{ key: SCAN, direction: 'receiving', message: 'A file from the cloud arrived incomplete.' }]);
    refuse = false;
    b.timers.fire();
    const t = await b.sync();
    assert.deepEqual(t.files, []);
    assert.deepEqual(b.fake.uploadNames(), [SCAN]);
    assert.deepEqual(w.problems(), []);
  });

  test('signed out or offline still stops the check: then nothing at all can move', async () => {
    const { a } = await pcAndTablet();
    a.db.addUpload(SCAN, BYTES, 'image/png');
    a.adapter.fail('put', 'offline');
    const s = await a.sync();
    assert.equal(s.state, 'offline');
    assert.deepEqual(s.files, []);
  });
});

describe('3. a sign-in to another account is refused before its folder is looked at (review 2, finding 3)', () => {
  function withAccounts(d) {
    const who = { key: 'pid:1', name: 'facility@example.org' };
    d.adapter.accountKey = async () => who.key;
    d.adapter.account = () => who.name;
    return who;
  }

  test('set-up remembers the account; Reconnect as another account changes nothing and says which account to use', async () => {
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'] });
    const who = withAccounts(a);
    await w.pair(a);
    assert.equal(a.stored().accountKey, 'pid:1');
    assert.equal(a.stored().accountName, 'facility@example.org');
    const stored = JSON.stringify(a.stored());
    who.key = 'pid:2'; who.name = 'second@example.org';
    a.adapter.expire();
    const lists = a.adapter.calls.list;
    const r = await a.engine.reconnect();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'wrong-account');
    assert.equal(r.message, 'This device syncs through facility@example.org, but the sign-in was to another account (second@example.org). Nothing was changed. Click Reconnect and sign in as facility@example.org.');
    const s = a.status();
    assert.equal(s.state, 'needs-sign-in');
    assert.equal(s.error.code, 'wrong-account');
    assert.equal(s.account, 'facility@example.org', 'the card names the account this device syncs through');
    assert.equal(a.adapter.calls.list, lists, 'the other account\'s folder was not even listed');
    assert.equal(a.adapter.calls.signOut >= 1, true, 'signed out of it again');
    assert.equal(JSON.stringify(a.stored()), stored, 'nothing stored was touched');
    assert.equal((await a.sync()).state, 'needs-sign-in', 'and a check does not quietly use it');
    who.key = 'pid:1'; who.name = 'facility@example.org';
    assert.deepEqual(await a.engine.reconnect(), { ok: true, state: 'synced' });
  });

  test('a device set up before the account was remembered learns it the first time its own folder is found', async () => {
    const { a } = await pcAndTablet();
    assert.equal(a.stored().accountKey, null);
    withAccounts(a);
    a.adapter.expire();
    await a.engine.reconnect();
    assert.equal(a.stored().accountKey, 'pid:1');
  });

  test('when the account cannot be named, nothing is compared, and an empty folder tells the person to check the account first', async () => {
    const { w, a } = await pcAndTablet();
    for (const n of w.cloud.names()) w.cloud.erase(n);
    const s = await a.sync();
    assert.equal(s.state, 'needs-rejoin');
    assert.equal(s.error.code, 'no-vault');
    assert.match(s.error.message, /^The cloud storage holds no synced copy\. First check that this device is signed in to the same account as before/);
    assert.deepEqual(a.records(), ['a0'], 'the data is not touched');
  });
});

describe('4. a stopped engine is inert, and the app builds the next one only after it (review 2, finding 8)', () => {
  test('stopped during an upload: nothing is written after it and nothing is told; a new engine takes up the copy that arrived', async () => {
    const { w, a } = await pcAndTablet();
    a.edit('a1');
    const hold = a.adapter.pause('put');
    const checking = a.engine.syncNow();
    await hold.reached;
    const states = a.states.length;
    const stored = JSON.stringify(a.stored());
    a.engine.stop();
    hold.release();
    await checking;
    await a.engine.idle();
    assert.equal(JSON.stringify(a.stored()), stored, 'the old engine stored nothing after the upload');
    assert.equal(a.states.length, states, 'and told the screen nothing');
    assert.equal(w.snapNames().length, 2, 'the upload itself arrived');
    // The next engine (the tab became the one that writes again) adopts it: one copy, never two.
    const next = Sync.createEngine({ db: a.db, adapter: a.adapter, appVersion: a.app, gate: () => true, timers: manualTimers(), iterations: FAST });
    await next.load();
    assert.equal((await next.syncNow()).state, 'synced');
    assert.equal(w.snapNames().length, 2);
    assert.equal(a.stored().syncedRev, a.fake.stored.rev);
  });

  test('Sync.start() after Sync.stop() waits for the old engine\'s step in flight', async () => {
    const S = (() => { loadApp(['consts', 'sync']); return globalThis.Sync; })();
    try {
      const cloud = createCloud();
      const adapter = cloud.device();
      const fake = createFakeDb({ records: ['a0'] });
      globalThis.DB = fake.open();
      S.registerAdapter(adapter);
      await S.start({ timers: manualTimers() });
      await adapter.signIn({ interactive: true });
      assert.equal((await S.setUp({ passphrase: PASS })).ok, true);
      const hold = adapter.pause('list');
      const checking = S.syncNow();
      await hold.reached;
      S.stop();
      let started = false;
      const restarting = S.start({ timers: manualTimers() }).then((s) => { started = true; return s; });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(started, false, 'the new engine waits while the old one still has a step in flight');
      hold.release();
      await checking;
      const s = await restarting;
      assert.equal(started, true);
      assert.equal(s.enabled, true);
    } finally { delete globalThis.DB; loadApp(['consts', 'sync']); }
  });
});

describe('5. an upload whose answer was lost is looked for again before a second copy is sent (review 2, finding 9)', () => {
  test('the answer is lost and the next listing lags: one copy, never two', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1');
    a.adapter.fail('put', 'offline', { after: true });   // arrives, but the answer is lost
    await a.sync();
    const arrived = a.stored().pending.name;
    assert.ok(w.cloud.has(arrived));
    // The next listing does not show it yet.
    let lag = true;
    a.adapter.onOp(({ phase, op, result }) => {
      if (lag && phase === 'after' && op === 'list') { const i = result.findIndex((e) => e.name === arrived); if (i >= 0) result.splice(i, 1); lag = false; }
    });
    await a.sync();
    assert.equal(w.snapNames().length, 2, 'no second copy on the first look');
    await a.syncLater();
    assert.equal(w.snapNames().length, 2, 'the second look finds it and takes it up');
    assert.equal(a.stored().base, N.parseSnap(arrived).id);
    await b.sync();
    assert.deepEqual(b.records(), ['a0', 'a1']);
    assert.equal(a.conflictsSeen + b.conflictsSeen, 0);
  });
});

describe('5b. ...but an upload the cloud storage answered with a refusal is not looked for again', () => {
  test('refused (full storage, say): the next check sends at once, without the 10-second second look', async () => {
    const { w, a, b } = await pcAndTablet();
    a.edit('a1');
    a.adapter.fail('put', 'other');
    assert.equal((await a.sync()).state, 'error');
    assert.ok(a.stored().pending, 'the note stays');
    assert.equal((await a.sync()).state, 'synced');
    assert.equal(w.snapNames().length, 2, 'sent at the very next check');
    await b.sync();
    assert.deepEqual(b.records(), ['a0', 'a1']);
  });
});

describe('6. what the screen is told, and what an adapter is handed', () => {
  test('"Keep This Device\'s Data" says sent only when the copy went up', async () => {
    const { a } = await bothChanged();
    a.adapter.fail('put', 'offline');   // the connection drops after the answer is on record, as the copy goes up
    const r = await a.engine.resolveConflict('mine');
    assert.equal(r.ok, true);
    assert.equal(r.sent, false);
    assert.equal(r.state, 'offline');
    assert.ok(a.stored().owed, 'the answer is on record');
    await a.sync();
    assert.equal((await a.syncLater()).state, 'synced');
    assert.equal(a.stored().owed, null);
  });

  test('every transfer carries the listed size (downloads), resumeByName (attachments only) and an abort signal', async () => {
    const { a, b } = await pcAndTablet();
    const seen = [];
    for (const d of [a, b]) {
      for (const op of ['get', 'put', 'list', 'remove']) {
        const real = d.adapter[op].bind(d.adapter);
        d.adapter[op] = (...args) => { seen.push({ op, args }); return real(...args); };
      }
    }
    a.db.addUpload(SCAN, BYTES, 'image/png');
    a.edit('a1');
    await a.sync();
    await b.sync();
    const opts = (x) => x.args[x.op === 'put' ? 2 : 1];
    for (const x of seen) assert.ok(opts(x) && opts(x).signal && typeof opts(x).signal.aborted === 'boolean', x.op + ' has a signal');
    const puts = seen.filter((x) => x.op === 'put');
    assert.deepEqual(puts.map((x) => [isFile(x.args[0]) ? 'file' : 'snap', opts(x).resumeByName === true]).sort(), [['file', true], ['snap', false]]);
    const gets = seen.filter((x) => x.op === 'get' && Number.isInteger(opts(x).expectedSize));
    assert.ok(gets.length >= 2, 'the copy and the attachment were fetched with the size the listing gave');
  });

  test('Turn Off stops a transfer in flight at once, and says nothing about it', async () => {
    const { a } = await pcAndTablet();
    a.edit('a1');
    // An upload that only ends when its signal is aborted (an adapter honouring it fails with code 'cancelled').
    a.adapter.put = (name, bytes, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('stopped'), { kind: 'other', code: 'cancelled' })));
    });
    const checking = a.engine.syncNow();
    await new Promise((r) => setTimeout(r, 20));
    const off = await a.engine.turnOff();
    assert.deepEqual(off, { ok: true });
    const s = await checking;
    assert.equal(s.error, null, 'a stopped transfer is not an error');
    assert.equal(a.status().state, 'off');
    assert.equal(a.status().error, null);
  });
});

describe('7. "this device holds nothing new" counts a change that is still unsaved (a mutation that survived)', () => {
  test('two devices sent at once; this device has an unsaved change: it is offered "keep this device\'s data"', async () => {
    const w = createWorld(Sync);
    const a = w.device('PC', { records: ['a0'] });
    const b = w.device('Tablet');
    const c = w.device('Laptop');
    await w.pair(a, b, c);
    // B and C both send from the same copy: two newest copies.
    b.edit('b1'); c.edit('c1');
    const hold = b.adapter.pause('put');
    const sending = b.sync();
    await hold.reached;
    await c.sync();
    hold.release();
    await sending;
    assert.equal(w.tips().length, 2);
    // A changed nothing it has saved, but a change arrives while it lists the folder and is not saved yet.
    const look = a.adapter.pause('list');
    const checking = a.sync();
    await look.reached;
    a.db.blockSaves(true);
    a.edit('a-typed', { save: false });
    look.release();
    const s = await checking;
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'fork');
    assert.ok(s.conflict.mine, 'this device holds something new (unsaved): keeping it must be offered');
    a.db.blockSaves(false);
  });
});
