/* sync-engine-random.test.js — device sync, phase 3: a seeded simulation of three devices (js/sync.js, the engine).
 *
 * sync-engine.test.js walks through the situations someone thought of. This file makes up its own: for each seed, three
 * devices around one pretend cloud folder take a few dozen random steps (a person changes something, sometimes with an
 * attachment, sometimes storing the file a while after its record; a device syncs, now or after its waits have run out; its tab
 * dies at a random step of a sync or of settling a conflict; the cloud or the database fails at a random operation; an upload is
 * cut short and the provider keeps half a file; a listing lags behind the latest uploads; the provider loses a file it already
 * had; the sign-in expires; the "safe to replace now" gate closes and opens; two devices sync at the same moment; a device turns
 * sync off and joins again; a device resets the cloud copy; a standing conflict is answered one way or the other). Every change a
 * person makes is one uniquely tagged record.
 *
 * Checked after EVERY step:
 *   1. A tagged record disappears from a device ONLY if some conflict was explicitly settled in favour of a side that did not
 *      hold it. The simulation keeps the books: at each answer it works out, from the copies in the folder, exactly which
 *      records that answer throws away. Anything else that goes missing is a silent loss.
 *   2. No device replaces its database while it has changes it has not sent, unless the person chose that in a conflict
 *      (asked of the pretend database at the instant of each replace, not afterwards).
 *   3. No attachment is lost: every attachment some device's database refers to is held by some device or is in the folder
 *      (until a device resets the cloud copy, which removes the folder's files by design), apart from one whose record was
 *      saved and whose file is not stored yet.
 * And at the end, once the faults stop, everyone has reconnected and every conflict is answered:
 *   4. All devices hold identical data, each holds every attachment its data refers to, each is in sync, and the folder has
 *      exactly one newest copy.
 *   5. Every record ever made is on every device, or is on the list of records an answer threw away.
 *
 * A failure names its seed and the last steps, and the same seed reproduces it (ids and choices come from seeded generators;
 * nothing runs at the same time except where the simulation holds one device at an upload on purpose).
 *
 * One loss the engine cannot see is kept out on purpose: a copy the PROVIDER loses that is the base of a device, after which the
 * other devices make more than KEEP_COPIES copies and cleanup removes every older copy. From the names alone that is exactly
 * what cleanup leaves behind (see cleanupExplains in js/sync.js), so the steps that lose files are not combined with runs that
 * long here; the decision-rule simulation (sync-decide.test.js) states the limit.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./helpers/load-module');
const { createWorld, seeded, PASS, AdapterError } = require('./helpers/sync-world');
const { coded } = require('./helpers/sync-fake-db');

loadApp(['consts', 'sync']);
const Sync = globalThis.Sync;
const N = Sync.names;

// What the simulated runs reached, over all seeds (checked at the end, so the generator cannot quietly stop covering a case).
const MET = new Set();

async function simulate(seed, { steps = 45, loseFiles = true } = {}) {
  const pick = seeded(seed * 7919 + 13);
  const chance = (p) => pick() < p;
  const oneOf = (list) => list[Math.floor(pick() * list.length)];
  const w = createWorld(Sync, { seed });
  const log = [];
  const say = (text) => { log.push(text); };
  const fail = (message) => { throw new Error(`seed ${seed}: ${message}\n  last steps:\n    ${log.slice(-(Number(process.env.SIM_LOG) || 30)).join('\n    ')}`); };

  const a = w.device('PC', { records: ['PC:0'] });
  const b = w.device('Tablet');
  const c = w.device('Laptop', { records: ['Laptop:0'] });       // joins holding data of its own: asked which side to keep
  const devices = [a, b, c];
  const everMade = new Set(['PC:0', 'Laptop:0']);
  const thrownAway = new Set();          // records some explicit answer discarded
  // What a device holds is what its open tab holds (after a tab died: what the reopened tab read from storage).
  const held = new Map(devices.map((d) => [d, new Set(d.db.records())]));
  const violations = [];
  const importing = [];                  // { d, name, bytes }: a record saved, its file not stored yet
  let resetHappened = false;
  let serial = 0;

  // Invariant 2, asked at the instant of each replace.
  for (const d of devices) {
    d.resolving = false;
    d.fake.onReplace = (info) => {
      // A conflict answer discards this device's unsent changes as they were when the person chose, by design; but only with
      // the "unless something changed since the choice" condition (review 2: never what was saved after the choice).
      if (d.resolving) {
        if (info.expectRev === null) violations.push(`${d.name} answered a conflict by replacing its database with no "unless something changed since the choice" condition`);
        return;
      }
      if (info.expectRev === null) {
        violations.push(`${d.name} replaced its database with no "unless something changed" condition, outside a conflict answer`);
        return;
      }
      const st = info.state;
      if (!st) violations.push(`${d.name} replaced its database with no sync state stored`);
      else if (st.base !== null && info.rev !== st.syncedRev) violations.push(`${d.name} applied a copy while it had changes it had not sent`);
      else if (st.base === null && info.before.length > 0) violations.push(`${d.name} held data, had never synced, and received without being asked`);
    };
  }

  async function check(where) {
    if (violations.length) fail(`${violations[0]} (${where})`);
    const problems = w.problems();
    if (problems.length) fail(`${problems[0]} (${where})`);
    for (const d of devices) {
      const now = new Set(d.db.records());
      for (const tag of held.get(d)) {
        if (!now.has(tag) && !thrownAway.has(tag)) fail(`the record ${tag} disappeared from ${d.name} and no answer threw it away (${where})`);
      }
      held.set(d, now);
    }
    // Invariant 3: no attachment is lost.
    if (resetHappened) return;
    const waiting = new Set(importing.map((x) => x.name));
    const stored = new Set(devices.flatMap((d) => d.fake.uploadNames()));
    for (const d of devices) {
      for (const f of d.db.files()) {
        if (stored.has(f) || waiting.has(f)) continue;
        const fileName = await w.fileNameOf(f);
        if (!fileName || !w.cloud.has(fileName)) fail(`${d.name} refers to the attachment ${f}, and no device holds it and the folder does not have it (${where})`);
      }
    }
  }

  const idle = (d) => d.engine.load();

  // What became of a tab that may have died during an operation.
  function afterOp(d, what) {
    if (!d.tab.dead) { d.tab.dieAt = null; d.tab.dieOn = null; return false; }
    const at = d.tab.trace[d.tab.trace.length - 1];
    const st = d.fake.state();
    if (st && st.pending && w.cloud.names().includes(st.pending.name)) MET.add('died:upload-arrived-unrecorded');
    if (at === 'db.replaceDatabase:stored' && d.fake.records().length && d.fake.files().some((f) => !d.fake.uploadNames().includes(f))) MET.add('died:between-data-and-attachments');
    MET.add('died');
    say(`${d.name}: the tab dies while it ${what} (at ${at}); the app is opened again`);
    d.reopen();
    return true;
  }

  // Arms the tab to die during the operation that follows: at a random step, or (one time in three) at the worst moment of
  // a receive, when the data has been stored and its attachments have not.
  function armDeath(d) {
    if (chance(0.33)) d.tab.dieOn = 'db.replaceDatabase:stored';
    else d.tab.dieAt = d.tab.n + 1 + Math.floor(pick() * 30);
  }

  async function syncStep(d, { die = false } = {}) {
    if (die) armDeath(d);
    // Half the time after the device's waits have run out (the second look for a missing base, a send after a save).
    const later = chance(0.5);
    const s = later ? await d.syncLater() : await d.sync();
    if (afterOp(d, 'syncs')) return;
    MET.add('state:' + s.state);
    if (s.conflict) MET.add('conflict:' + s.conflict.reason);
    if (s.conflict && s.conflict.mine === null) MET.add('conflict:no-mine');
    say(`${d.name} syncs${later ? ' (later)' : ''} → ${s.state}${s.conflict ? ' (' + s.conflict.reason + ')' : ''}${s.error ? ' [' + s.error.code + ': ' + s.error.message + ']' : ''}`);
    if (process.env.SIM_DEBUG) say(`   ${d.name}: base=${(d.stored() || {}).base} pending=${JSON.stringify((d.stored() || {}).pending)} files=${JSON.stringify(d.db.files())} held=${JSON.stringify(d.fake.uploadNames())} cloud=${JSON.stringify(w.cloud.names().filter((n) => !N.parseKey(n)))}`);
  }

  // Answers a standing conflict, and keeps the books of what that answer throws away.
  async function resolveStep(d, wanted, { die = false } = {}) {
    const s = d.status();
    if (s.state !== 'conflict') return;
    if (!s.conflict) fail(`${d.name} says there is a conflict but has no question to show`);
    const usable = s.conflict.others.find((o) => !o.unreadable && !o.needsAppUpdate);
    let choice = wanted;
    // "use": any of the other copies that can be used, by its id (the last one, so it is not always the same as "theirs").
    if (choice === 'use') {
      const choices = s.conflict.others.filter((o) => !o.unreadable && !o.needsAppUpdate);
      choice = choices.length ? { use: choices[choices.length - 1].id } : 'mine';
    }
    if (choice === 'theirs' && !s.conflict.canUseTheirs) choice = usable ? { use: usable.id } : 'mine';
    if (choice === 'mine' && !s.conflict.mine) choice = usable ? { use: usable.id } : 'mine';
    if (choice === 'mine' && !s.conflict.mine) return;    // nothing can be chosen here (only a newer app's copy): leave it
    const mine = d.db.records();
    const copies = [];
    const readable = async (name) => { try { return (await w.readCopy(name)).records; } catch (_) { return null; } };
    for (const name of w.tips()) {
      let records = await readable(name);
      // A copy that does not open held at least what the copies it was made from held: an answer that sets it aside sets
      // those aside too, so they are counted from its nearest readable ancestors.
      const counted = records ? null : new Set();
      for (let todo = records ? [] : N.parseSnap(name).parents.slice(), seen = new Set(); todo.length;) {
        const pid = todo.pop();
        if (seen.has(pid)) continue;
        seen.add(pid);
        const pname = w.snapNames().find((n) => N.parseSnap(n).id === pid);
        if (!pname) continue;
        const pr = await readable(pname);
        if (pr) pr.forEach((t) => counted.add(t)); else todo.push(...N.parseSnap(pname).parents);
      }
      copies.push({ id: N.parseSnap(name).id, records, counted });
    }
    const useId = choice === 'mine' ? null : choice === 'theirs' ? s.conflict.theirs.id : choice.use;
    // (If the folder has moved on since the question was built the copy may be gone: the engine then refuses the answer, and
    // nothing is thrown away.)
    const chosen = useId === null ? null : copies.find((x) => x.id === useId);
    const kept = new Set(useId === null || !chosen || !chosen.records ? mine : chosen.records);
    const lost = new Set();
    for (const tag of mine) if (!kept.has(tag)) lost.add(tag);
    for (const x of copies) for (const tag of x.records || x.counted || []) if (!kept.has(tag)) lost.add(tag);

    const replacesBefore = d.fake.replaces.length;
    d.resolving = useId !== null;
    if (die) armDeath(d);
    const r = await d.engine.resolveConflict(choice);
    d.resolving = false;
    // The answer counts from the moment it is on record: the database was replaced (a copy was chosen), or the note that a
    // settling copy is owed was stored ("mine"). Before that, a failure or a dead tab means nothing was decided. (A replace that
    // the database then put back is counted too: if the tab dies before storage has followed, it stands.)
    const st = d.fake.state();
    const onRecord = useId !== null ? d.fake.replaces.length > replacesBefore : (r.ok === true || !!(st && st.owed));
    const label = useId === null ? 'mine' : choice === 'theirs' ? 'theirs' : 'use';
    if (onRecord) { for (const tag of lost) thrownAway.add(tag); MET.add('answered:' + label); }
    if (!afterOp(d, `answers "${label}"`)) say(`${d.name} answers "${label}" → ${r.ok ? 'ok, ' + r.state : 'refused: ' + r.code}${onRecord ? '' : ' (nothing decided)'}`);
  }

  function editStep(d) {
    serial += 1;
    const tag = `${d.name}:${serial}`;
    if (chance(0.25)) {
      const name = `${d.name}/${serial}.bin`;
      if (chance(0.3)) {
        // The record is saved first; the file is stored a while later (an import that takes time).
        d.db.addRecordOnly(name);
        importing.push({ d, name, bytes: Uint8Array.from([serial % 256, 5, 6]) });
        say(`${d.name} attaches ${name} (its record now, its file later)`);
      } else {
        d.db.addUpload(name, Uint8Array.from([serial % 256, 1, 2, 3]));
        say(`${d.name} attaches ${name}`);
      }
      MET.add('attached');
    } else if (chance(0.06) && d.db.files().length) {
      const name = oneOf(d.db.files());
      d.db.removeUpload(name);
      say(`${d.name} removes the attachment ${name}`);
    }
    d.edit(tag);
    everMade.add(tag);
    held.get(d).add(tag);
    say(`${d.name} adds ${tag}`);
  }

  function finishImport() {
    const x = importing.shift();
    x.d.db.storeUpload(x.name, x.bytes);
    say(`${x.d.name} stores the file of ${x.name}`);
    MET.add('file-after-record');
  }

  // The device's next listing lags behind the latest uploads (anyone's), for one call. Key files are left in: a listing
  // without the key file in force makes the device ask to be joined again, which is a person's step, not a loss.
  function lagNextListing(d) {
    const k = 1 + Math.floor(pick() * 2);
    const recent = new Set(w.cloud.uploads.filter((u) => !N.parseKey(u.name)).slice(-k).map((u) => u.name));
    const adapter = d.adapter;
    const real = adapter.list;
    adapter.list = async (prefix) => {
      adapter.list = real;
      const out = await real.call(adapter, prefix);
      return out.filter((e) => !recent.has(e.name));
    };
    say(`${d.name}'s next listing lags behind: it lacks ${Array.from(recent).join(', ')}`);
    MET.add('lagging-listing');
  }

  // The next copy this device uploads is cut short: the provider keeps half of it, and the device hears "offline".
  function cutNextUpload(d) {
    const off = d.adapter.onOp(({ phase, op, args }) => {
      if (phase === 'after' && op === 'put' && N.parseSnap(args[0])) {
        off();
        w.cloud.damage(args[0], (bytes) => bytes.slice(0, Math.floor(bytes.length / 2)));
        MET.add('cut-short-upload');
        throw new AdapterError('offline', 'The connection dropped during the upload.');
      }
    });
    say(`${d.name}: its next upload of a copy will be cut short`);
  }

  // The provider loses a file it had: one of the two newest copies, or an attachment.
  function loseFile() {
    const files = w.cloud.names().filter((n) => N.parseFile(n));
    const snaps = w.snapNames().sort((x, y) => N.parseSnap(y).seq - N.parseSnap(x).seq).slice(0, 2);
    const victim = files.length && chance(0.4) ? oneOf(files) : snaps.length ? oneOf(snaps) : null;
    if (!victim) return;
    w.cloud.erase(victim);
    MET.add(N.parseFile(victim) ? 'lost:attachment' : 'lost:copy');
    say(`the provider loses ${victim}`);
  }

  // The start: the PC sets sync up, the tablet joins empty, the laptop joins with data and is asked.
  await w.pair(a, b, c);
  await check('after setting up');

  for (let i = 0; i < steps; i++) {
    const d = oneOf(devices);
    const x = pick();
    if ((d.state() === 'needs-rejoin' || d.state() === 'off') && chance(0.7)) {
      await d.engine.connect();
      const r = await d.join();
      say(`${d.name} joins again → ${r.ok ? r.state : r.code}`);
      MET.add('rejoined');
    } else if (x < 0.22) editStep(d);
    else if (x < 0.42) await syncStep(d);
    else if (x < 0.50) await syncStep(d, { die: true });
    else if (x < 0.57) {
      const op = oneOf(['list', 'get', 'put', 'put', 'remove']); const kind = oneOf(['offline', 'offline', 'auth', 'other']);
      const after = chance(0.3);
      d.adapter.fail(op, kind, { nth: 1 + Math.floor(pick() * 2), after });
      say(`${d.name}: a coming ${op} will fail (${kind}${after ? ', after being carried out' : ''})`);
      await syncStep(d);
    } else if (x < 0.61) {
      const fault = oneOf([
        ['snapshot', coded('busy', 'The database is busy.')],
        ['replaceDatabase', Object.assign(new Error('The save did not finish in time.'), { dbSaveTimedOut: true })],
        ['replaceDatabase.attachments', new Error('The storage failed while writing attachments.')],
        ['replaceDatabase.attachments+stuck', new Error('The storage failed while writing attachments, and again while putting things back.')],
        ['syncStore.set', new Error('The storage failed.')],
        ['saveUpload', new Error('The storage failed.')],
      ]);
      d.db.fail(fault[0], fault[1]);
      say(`${d.name}: its database will fail at ${fault[0]}`);
      await syncStep(d);
    } else if (x < 0.63) {
      d.adapter.expire();
      say(`${d.name}: the sign-in expires`);
      await syncStep(d);
    } else if (x < 0.66) {
      if (d.state() === 'needs-sign-in') { const r = await d.engine.reconnect(); say(`${d.name} reconnects → ${r.ok ? r.state : r.code}`); }
      else await syncStep(d);
    } else if (x < 0.70) {
      d.gateOpen = !d.gateOpen;
      say(`${d.name}: replacing the database is ${d.gateOpen ? 'safe again' : 'not safe for now'}`);
      if (d.gateOpen) { d.engine.poke(); await idle(d); }
    } else if (x < 0.76) {
      // Two devices at the same moment: the first is held at its next upload while the second runs a whole check.
      const other = oneOf(devices.filter((o) => o !== d));
      const hold = d.adapter.pause('put');
      const running = d.sync();
      const which = await Promise.race([hold.reached.then(() => 'held'), running.then(() => 'done')]);
      if (which === 'held') {
        say(`${d.name} is about to upload; ${other.name} syncs first`);
        MET.add('interleaved');
        await syncStep(other);
        hold.release();
      } else d.adapter.clearPauses();
      const s = await running;
      say(`${d.name} syncs → ${s.state}`);
    } else if (x < 0.79) { lagNextListing(d); await syncStep(d); }
    else if (x < 0.81) { cutNextUpload(d); editStep(d); await syncStep(d); }
    else if (x < 0.83 && loseFiles) { loseFile(); await syncStep(d); }
    else if (x < 0.85 && importing.length) finishImport();
    else if (x < 0.865) {
      // Sync turned off on this device and set up again by joining (the data stays; nothing written down survives).
      const r1 = await d.engine.turnOff();
      await d.engine.connect();
      const r2 = await d.join();
      say(`${d.name} turns sync off and joins again → ${r1.ok ? 'off' : r1.code}, ${r2.ok ? r2.state : r2.code}`);
      MET.add('off-and-join');
    } else if (x < 0.875 && !resetHappened) {
      // The cloud copy is started again from this device's data (the same passphrase, so the others can join again).
      const r = await d.engine.resetCloud({ passphrase: PASS });
      if (r.ok) { resetHappened = true; MET.add('reset'); }
      say(`${d.name} resets the cloud copy → ${r.ok ? r.state + (r.warning ? ' (' + r.warning + ')' : '') : r.code}`);
    } else {
      const asked = devices.filter((o) => o.state() === 'conflict');
      if (asked.length) await resolveStep(oneOf(asked), oneOf(['mine', 'mine', 'theirs', 'theirs', 'use']), { die: chance(0.25) });
      else await syncStep(d);
    }
    await check(`step ${i + 1}`);
  }

  // The faults stop. Every tab is alive, every gate open, every file stored, everyone reconnects (and joins again where the
  // cloud copy was reset); then everyone syncs and every question is answered (at random) until all hold the same newest copy.
  while (importing.length) finishImport();
  for (const d of devices) {
    if (d.tab.dead) d.reopen();
    d.tab.dieAt = null; d.tab.dieOn = null;
    d.adapter.clearFaults();
    d.db.clearFaults();
    d.gateOpen = true;
    await d.engine.reconnect();
  }
  for (let round = 0; round < 3; round++) {
    for (const d of devices) {
      await d.syncLater();
      if (d.state() === 'needs-rejoin' || d.state() === 'off') { await d.engine.connect(); await d.join(); }
    }
  }
  say('the faults stop; everyone syncs until settled');
  try {
    await w.settle({ rounds: 40, answer: () => (chance(0.5) ? 'mine' : 'theirs'), resolve: (d, choice) => resolveStep(d, choice) });
  } catch (e) { fail(e.message); }
  await check('the end');

  if (w.tips().length !== 1) fail('more than one newest copy at the end');
  const final = a.db.records();
  for (const d of devices) {
    if (d.state() !== 'synced') fail(`${d.name} did not end in sync (${d.state()})`);
    if (d.db.hasUnsavedChanges()) fail(`${d.name} still has something unsaved at the end`);
    if (JSON.stringify(d.db.records()) !== JSON.stringify(final) || JSON.stringify(d.fake.records()) !== JSON.stringify(final)) fail(`${d.name} does not hold the same data as the PC at the end`);
    if (JSON.stringify(d.db.files()) !== JSON.stringify(a.db.files())) fail(`${d.name} does not refer to the same attachments as the PC at the end`);
    // Every file the data refers to is held (one lost for good, possible only after a reset removed the folder's files, aside).
    for (const f of d.db.files()) {
      if (d.fake.uploadNames().includes(f)) continue;
      if (resetHappened && !devices.some((o) => o.fake.uploadNames().includes(f))) continue;
      fail(`${d.name} refers to the attachment ${f} but does not hold it at the end`);
    }
    const st = d.fake.state();
    if (st.pending || st.owed || st.resetLeft) fail(`${d.name} still has unfinished business written down at the end`);
  }
  const tipCopy = await w.readCopy(w.tips()[0]);
  if (JSON.stringify(tipCopy.records) !== JSON.stringify(final)) fail('the newest copy in the folder is not what the devices hold');
  const kept = new Set(final);
  for (const tag of everMade) if (!kept.has(tag) && !thrownAway.has(tag)) fail(`the record ${tag} is on no device and no answer threw it away`);
  return log.length;
}

// SYNC_SIM_SEEDS=5000 runs more seeds than the suite does (a soak, for after a change to the engine); SYNC_SIM_FROM=n starts
// at seed n, which with SYNC_SIM_SEEDS=1 replays one seed.
const SEEDS = Number(process.env.SYNC_SIM_SEEDS) || 150;
const FROM = Number(process.env.SYNC_SIM_FROM) || 1;

describe('three devices, random steps (seeded)', () => {
  test(`nothing is lost silently, nothing unsent is overwritten, and everyone ends on the same data: ${SEEDS} seeds`, async () => {
    let steps = 0;
    for (let seed = FROM; seed < FROM + SEEDS; seed++) steps += await simulate(seed);
    assert.ok(steps > SEEDS * 40, 'the simulation did run');
  });

  test('longer runs, fewer seeds (no files lost by the provider: see the top of this file)', async () => {
    for (let seed = 2001; seed <= 2012; seed++) await simulate(seed, { steps: 160, loseFiles: false });
  });

  test('the generated runs reach every situation the engine has a rule for', { skip: SEEDS < 150 }, () => {
    const expected = [
      'state:synced', 'state:conflict', 'state:offline', 'state:needs-sign-in', 'state:error', 'state:update-ready',
      'conflict:unrelated', 'conflict:both-changed', 'conflict:fork', 'conflict:base-missing', 'conflict:no-mine',
      'answered:mine', 'answered:theirs', 'answered:use',
      'died', 'died:upload-arrived-unrecorded', 'died:between-data-and-attachments',
      'interleaved', 'attached', 'file-after-record', 'lagging-listing', 'cut-short-upload', 'lost:copy', 'lost:attachment',
      'off-and-join', 'reset', 'rejoined',
    ];
    assert.deepEqual(expected.filter((k) => !MET.has(k)), []);
  });
});
