/* sync-engine-random.test.js — device sync, phase 3: a seeded simulation of three devices (js/sync.js, the engine).
 *
 * sync-engine.test.js walks through the situations someone thought of. This file makes up its own: for each seed, three
 * devices around one pretend cloud folder take a few dozen random steps (a person changes something, sometimes with an
 * attachment; a device syncs; its tab dies at a random step of a sync or of settling a conflict; the cloud or the database fails
 * at a random operation; the sign-in expires; the "safe to replace now" gate closes and opens; two devices sync at the same
 * moment; a standing conflict is answered one way or the other). Every change a person makes is one uniquely tagged record.
 *
 * Checked after EVERY step:
 *   1. A tagged record disappears from a device ONLY if some conflict was explicitly settled in favour of a side that did not
 *      hold it. The simulation keeps the books: at each answer it works out, from the copies in the folder, exactly which
 *      records that answer throws away. Anything else that goes missing is a silent loss.
 *   2. No device replaces its database while it has changes it has not sent, unless the person chose that in a conflict
 *      (asked of the pretend database at the instant of each replace, not afterwards).
 *   3. A device never refers to an attachment it does not hold, except in the one state the engine has written down as
 *      unfinished (the database stores a received copy's data first and its attachments after).
 * And at the end, once the faults stop, everyone has reconnected and every conflict is answered:
 *   4. All devices hold identical data and attachments, each is in sync, and the folder has exactly one newest copy.
 *   5. Every record ever made is on every device, or is on the list of records an answer threw away.
 *
 * A failure names its seed and the last steps, and the same seed reproduces it (ids and choices come from seeded generators;
 * nothing runs at the same time except where the simulation holds one device at an upload on purpose).
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./helpers/load-module');
const { createWorld, seeded } = require('./helpers/sync-world');
const { coded } = require('./helpers/sync-fake-db');

loadApp(['consts', 'sync']);
const Sync = globalThis.Sync;
const N = Sync.names;

// What the simulated runs reached, over all seeds (checked at the end, so the generator cannot quietly stop covering a case).
const MET = new Set();

async function simulate(seed, { steps = 45 } = {}) {
  const pick = seeded(seed * 7919 + 13);
  const chance = (p) => pick() < p;
  const oneOf = (list) => list[Math.floor(pick() * list.length)];
  const w = createWorld(Sync, { seed });
  const log = [];
  const say = (text) => { log.push(text); };
  const fail = (message) => { throw new Error(`seed ${seed}: ${message}\n  last steps:\n    ${log.slice(-30).join('\n    ')}`); };

  const a = w.device('PC', { records: ['PC:0'] });
  const b = w.device('Tablet');
  const c = w.device('Laptop', { records: ['Laptop:0'] });       // joins holding data of its own: asked which side to keep
  const devices = [a, b, c];
  const everMade = new Set(['PC:0', 'Laptop:0']);
  const thrownAway = new Set();          // records some explicit answer discarded
  // What a device holds is what its open tab holds (after a tab died: what the reopened tab read from storage).
  const held = new Map(devices.map((d) => [d, new Set(d.db.records())]));
  const violations = [];
  let serial = 0;

  // Invariant 2, asked at the instant of each replace.
  for (const d of devices) {
    d.resolving = false;
    d.fake.onReplace = (info) => {
      if (info.expectRev === null) {
        if (!d.resolving) violations.push(`${d.name} replaced its database with no "unless something changed" condition, outside a conflict answer`);
        return;
      }
      const st = info.state;
      if (!st) violations.push(`${d.name} replaced its database with no sync state stored`);
      else if (st.base !== null && info.rev !== st.syncedRev) violations.push(`${d.name} applied a copy while it had changes it had not sent`);
      else if (st.base === null && info.before.length > 0) violations.push(`${d.name} held data, had never synced, and received without being asked`);
    };
  }

  function check(where) {
    if (violations.length) fail(`${violations[0]} (${where})`);
    const problems = w.problems();
    if (problems.length) fail(`${problems[0]} (${where})`);
    for (const d of devices) {
      const now = new Set(d.db.records());
      for (const tag of held.get(d)) {
        if (!now.has(tag) && !thrownAway.has(tag)) fail(`the record ${tag} disappeared from ${d.name} and no answer threw it away (${where})`);
      }
      held.set(d, now);
      const st = d.fake.state();
      if (!(st && st.uploadsDue)) {
        const here = new Set(d.fake.uploadNames());
        for (const f of d.db.files()) if (!here.has(f)) fail(`${d.name} refers to the attachment ${f} but does not hold it, and nothing says it is still due (${where})`);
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
    if (st && st.uploadsDue) MET.add('died:between-data-and-attachments');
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
    const s = await d.sync();
    if (afterOp(d, 'syncs')) return;
    MET.add('state:' + s.state);
    if (s.conflict) MET.add('conflict:' + s.conflict.reason);
    say(`${d.name} syncs → ${s.state}${s.conflict ? ' (' + s.conflict.reason + ')' : ''}${s.error ? ' [' + s.error.code + ']' : ''}`);
  }

  // Answers a standing conflict, and keeps the books of what that answer throws away.
  async function resolveStep(d, wanted, { die = false } = {}) {
    const s = d.status();
    if (s.state !== 'conflict') return;
    if (!s.conflict) fail(`${d.name} says there is a conflict but has no question to show`);
    const choice = wanted === 'theirs' && !s.conflict.canUseTheirs ? 'mine' : wanted;
    const base = d.stored().base;
    const mine = d.db.records();
    const copies = [];
    for (const name of w.tips()) copies.push({ id: N.parseSnap(name).id, records: (await w.readCopy(name)).records });
    // "Theirs" is the newest copy that is not this device's own base, as the engine picks it.
    const foreign = copies.filter((x) => x.id !== base);
    // (If the folder has moved on since the question was built there may be no such copy any more: the engine then refuses
    // the answer, and nothing is thrown away.)
    const kept = new Set(choice === 'mine' || !foreign.length ? mine : foreign[foreign.length - 1].records);
    const lost = new Set();
    for (const tag of mine) if (!kept.has(tag)) lost.add(tag);
    for (const x of copies) for (const tag of x.records) if (!kept.has(tag)) lost.add(tag);

    const replacesBefore = d.fake.replaces.length;
    d.resolving = choice === 'theirs';
    if (die) armDeath(d);
    const r = await d.engine.resolveConflict(choice);
    d.resolving = false;
    // The answer counts from the moment it is on record: the database was replaced ("theirs"), or the note that a settling
    // copy is owed was stored ("mine"). Before that, a failure or a dead tab means nothing was decided. (A replace that the
    // database then put back is counted too: if the tab dies before storage has followed, it stands.)
    const st = d.fake.state();
    const onRecord = choice === 'theirs' ? d.fake.replaces.length > replacesBefore : (r.ok === true || !!(st && st.owed));
    if (onRecord) { for (const tag of lost) thrownAway.add(tag); MET.add('answered:' + choice); }
    if (!afterOp(d, `answers "${choice}"`)) say(`${d.name} answers "${choice}" → ${r.ok ? 'ok, ' + r.state : 'refused: ' + r.code}${onRecord ? '' : ' (nothing decided)'}`);
  }

  function editStep(d) {
    serial += 1;
    const tag = `${d.name}:${serial}`;
    if (chance(0.25)) {
      const name = `${d.name}/${serial}.bin`;
      d.db.addUpload(name, Uint8Array.from([serial % 256, 1, 2, 3]));
      say(`${d.name} attaches ${name}`);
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

  // The start: the PC sets sync up, the tablet joins empty, the laptop joins with data and is asked.
  await w.pair(a, b, c);
  check('after setting up');

  for (let i = 0; i < steps; i++) {
    const d = oneOf(devices);
    const x = pick();
    if (x < 0.26) editStep(d);
    else if (x < 0.50) await syncStep(d);
    else if (x < 0.59) await syncStep(d, { die: true });
    else if (x < 0.67) {
      const op = oneOf(['list', 'get', 'put', 'put', 'remove']); const kind = oneOf(['offline', 'offline', 'auth', 'other']);
      const after = chance(0.3);
      d.adapter.fail(op, kind, { nth: 1 + Math.floor(pick() * 2), after });
      say(`${d.name}: a coming ${op} will fail (${kind}${after ? ', after being carried out' : ''})`);
      await syncStep(d);
    } else if (x < 0.72) {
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
    } else if (x < 0.75) {
      d.adapter.expire();
      say(`${d.name}: the sign-in expires`);
      await syncStep(d);
    } else if (x < 0.79) {
      if (d.state() === 'needs-sign-in') { const r = await d.engine.reconnect(); say(`${d.name} reconnects → ${r.ok ? r.state : r.code}`); }
      else await syncStep(d);
    } else if (x < 0.84) {
      d.gateOpen = !d.gateOpen;
      say(`${d.name}: replacing the database is ${d.gateOpen ? 'safe again' : 'not safe for now'}`);
      if (d.gateOpen) { d.engine.poke(); await idle(d); }
    } else if (x < 0.90) {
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
    } else {
      const asked = devices.filter((o) => o.state() === 'conflict');
      if (asked.length) await resolveStep(oneOf(asked), chance(0.5) ? 'mine' : 'theirs', { die: chance(0.25) });
      else await syncStep(d);
    }
    check(`step ${i + 1}`);
  }

  // The faults stop. Every tab is alive, every gate open, everyone reconnects; then everyone syncs and every question is
  // answered (at random) until all hold the same newest copy.
  for (const d of devices) {
    if (d.tab.dead) d.reopen();
    d.tab.dieAt = null; d.tab.dieOn = null;
    d.adapter.clearFaults();
    d.db.clearFaults();
    d.gateOpen = true;
    await d.engine.reconnect();
  }
  say('the faults stop; everyone syncs until settled');
  try {
    await w.settle({ rounds: 40, answer: () => (chance(0.5) ? 'mine' : 'theirs'), resolve: (d, choice) => resolveStep(d, choice) });
  } catch (e) { fail(e.message); }
  check('the end');

  if (w.tips().length !== 1) fail('more than one newest copy at the end');
  const final = a.db.records();
  for (const d of devices) {
    if (d.state() !== 'synced') fail(`${d.name} did not end in sync (${d.state()})`);
    if (d.db.hasUnsavedChanges()) fail(`${d.name} still has something unsaved at the end`);
    if (JSON.stringify(d.db.records()) !== JSON.stringify(final) || JSON.stringify(d.fake.records()) !== JSON.stringify(final)) fail(`${d.name} does not hold the same data as the PC at the end`);
    if (JSON.stringify(d.db.files()) !== JSON.stringify(a.db.files())) fail(`${d.name} does not refer to the same attachments as the PC at the end`);
    for (const f of d.db.files()) if (!d.fake.uploadNames().includes(f)) fail(`${d.name} refers to the attachment ${f} but does not hold it at the end`);
    if (JSON.stringify(d.fake.uploadNames().sort()) !== JSON.stringify(a.fake.uploadNames().sort())) fail(`${d.name} does not hold the same attachments as the PC at the end`);
    const st = d.fake.state();
    if (st.pending || st.owed || st.uploadsDue) fail(`${d.name} still has unfinished business written down at the end`);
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

  test('longer runs, fewer seeds', async () => {
    for (let seed = 2001; seed <= 2012; seed++) await simulate(seed, { steps: 160 });
  });

  test('the generated runs reach every situation the engine has a rule for', { skip: SEEDS < 150 }, () => {
    const expected = [
      'state:synced', 'state:conflict', 'state:offline', 'state:needs-sign-in', 'state:error', 'state:update-ready',
      'conflict:unrelated', 'conflict:both-changed', 'conflict:fork',
      'answered:mine', 'answered:theirs',
      'died', 'died:upload-arrived-unrecorded', 'died:between-data-and-attachments',
      'interleaved', 'attached',
    ];
    assert.deepEqual(expected.filter((k) => !MET.has(k)), []);
  });
});
