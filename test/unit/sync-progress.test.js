/* sync-progress.test.js — what a person is shown while device sync moves files: Sync.status().progress, the time it
 * estimates, and the words the screen says it in.
 *
 * The owner asked: "let the user know the sync is in process, with ETA". Attached PDFs can make a first sync take minutes.
 * The rules held here:
 *   - while a send or a receive moves files, status().progress counts the copy of the database and every attachment of it,
 *     with totals known before the first byte moves (the receive's total grows once, after it has opened the copy);
 *   - an adapter MAY report progress within a file (onProgress); one that does not still gives progress, file by file;
 *   - what is counted never goes backwards and never above the total, whatever an adapter reports, and late reports are ignored;
 *   - the screen is told at most about four times a second, and the last value is never lost;
 *   - progress is null after a success, after every kind of failure, after a stop, while a received copy is swapped in, after a
 *     refused replace, and during a check that only lists the folder;
 *   - progress changes nothing the engine does (the same run with and without it moves the same files and ends the same);
 *   - the two formulas (the estimate in js/sync.js, the rounding of its words in js/views.js) as tables, the "says nothing"
 *     cases included.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, readSource } = require('./helpers/load-module');
const { createWorld } = require('./helpers/sync-world');
const { coded } = require('./helpers/sync-fake-db');

loadApp(['consts', 'db', 'ui', 'sync', 'views']);
const Sync = globalThis.Sync;
const Views = globalThis.Views;
const N = Sync.names;
const isSnap = (name) => !!N.parseSnap(name);
const isFile = (name) => !!N.parseFile(name);
const KEYS = ['direction', 'filesDone', 'filesTotal', 'bytesDone', 'bytesTotal', 'secondsLeft'];

/* A clock and timers of the test's own: the clock moves only when the test moves it, and a wait set on the timers runs when the
   clock passes its time (in order), as a browser would run it. */
function testClock() {
  let t = Date.UTC(2026, 11, 8, 9, 0, 0);
  const pending = new Map();
  let next = 1;
  const c = {
    now: () => t,
    timers: {
      set(fn, ms) { const id = next++; pending.set(id, { fn, due: t + ms }); return id; },
      clear(id) { pending.delete(id); },
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let first = null;
        for (const [id, p] of pending) if (p.due <= end && (!first || p.due < first[1].due)) first = [id, p];
        if (!first) break;
        pending.delete(first[0]);
        t = Math.max(t, first[1].due);
        first[1].fn();
      }
      t = end;
    },
    waiting: () => pending.size,
  };
  return c;
}

// Bytes that do not compress (an attachment is sealed as it is; only the database copy is compressed).
function noise(n, seed) {
  const out = new Uint8Array(n);
  let a = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) { a ^= a << 13; a ^= a >>> 17; a ^= a << 5; out[i] = a & 0xff; }
  return out;
}
const FILES = [['p1/1-scan-a.pdf', 50000], ['p1/2-scan-b.pdf', 120000], ['p1/3-scan-c.pdf', 30000]];

// A PC that set sync up and a tablet that joined, on the test's own clock, both still empty of attachments.
async function pair() {
  const clock = testClock();
  const w = createWorld(Sync, { now: clock.now, seed: 7 });
  const a = w.device('PC', { records: ['a0'], timers: clock.timers });
  const b = w.device('Tablet', { timers: clock.timers });
  await w.pair(a, b);
  clock.advance(60000);   // a minute later: what the screen was last told is long past
  return { w, a, b, clock, cloud: w.cloud };
}

// Everything the screen is told, with the time it was told.
function listen(d, clock) {
  const log = [];
  d.engine.onChange((s) => log.push({ t: clock.now(), p: s.progress, state: s.state }));
  return log;
}
const told = (log) => log.map((x) => x.p).filter(Boolean);
// The progress at the moment each file's download or upload has moved its last byte (before the engine marks it finished).
function atEachFileEnd(d) {
  const out = [];
  d.adapter.onOp(({ phase, op }) => { if (phase === 'after' && (op === 'get' || op === 'put')) out.push(d.status().progress); });
  return out;
}

// The progress the screen saw is a sane series: plain numbers only, never more done than in all, done never going back
// within one transfer, and every transfer ending in null.
function sane(series) {
  let prev = null;
  for (const p of series) {
    if (p === null) { prev = null; continue; }
    assert.deepEqual(Object.keys(p), KEYS, 'numbers only: no file name, no device name, no key');
    assert.ok(p.direction === 'sending' || p.direction === 'receiving');
    for (const k of KEYS.slice(1, 5)) assert.ok(Number.isInteger(p[k]) && p[k] >= 0, `${k} is a whole number`);
    assert.ok(p.secondsLeft === null || (Number.isInteger(p.secondsLeft) && p.secondsLeft >= 0 && p.secondsLeft <= 6 * 3600));
    assert.ok(p.bytesDone <= p.bytesTotal, `never above the total (${p.bytesDone} of ${p.bytesTotal})`);
    assert.ok(p.filesDone <= p.filesTotal);
    if (prev && prev.direction === p.direction) {
      assert.ok(p.bytesDone >= prev.bytesDone, `never backwards (${prev.bytesDone} then ${p.bytesDone})`);
      assert.ok(p.filesDone >= prev.filesDone);
    }
    prev = p;
  }
}

describe('what a send and a receive report', () => {
  test('a send of three attachments: four files, planned before the first byte, counted to the sizes that went up', async () => {
    const { a, clock, cloud } = await pair();
    const base = cloud.names().filter(isSnap)[0];
    const baseSize = cloud.read(base).length;
    for (const [name, size] of FILES) a.db.addUpload(name, noise(size, size));
    const log = listen(a, clock);
    const atChunks = [];
    const ends = atEachFileEnd(a);
    a.adapter.reportProgress({ chunks: 4, step: async () => { clock.advance(300); atChunks.push(a.status().progress); } });
    const before = cloud.uploads.length;
    await a.sync();
    const sent = cloud.uploads.slice(before).map((u) => u.name);
    assert.equal(sent.filter(isFile).length, 3);
    assert.equal(sent.filter(isSnap).length, 1);

    const series = told(log);
    assert.ok(series.length >= 4, 'the screen was told as it moved');
    sane(log.map((x) => x.p));
    sane(atChunks);
    assert.ok(series.every((p) => p.direction === 'sending' && p.filesTotal === 4), 'three attachments and the copy, from the first word');
    // Before anything was sealed: each attachment at its size as stored, and the copy at the size of the one sent last time.
    assert.equal(series[0].bytesTotal, 50000 + 120000 + 30000 + baseSize);
    assert.equal(series[0].bytesDone, 0);
    // At the end: exactly what went up (each file's last report brought it to its whole size).
    const upBytes = sent.reduce((n, name) => n + cloud.read(name).length, 0);
    assert.equal(ends.length, 4);
    const last = ends[3];
    assert.deepEqual([last.filesDone, last.filesTotal, last.bytesDone, last.bytesTotal], [3, 4, upBytes, upBytes]);
    sane(ends);
    // While a file moves, it is counted in steps (the adapter reported a quarter at a time).
    assert.ok(atChunks.some((p) => p.bytesDone > 0 && p.bytesDone < 50000 / 2), 'part of the first file was counted');
    assert.equal(log[log.length - 1].p, null, 'the last word is: nothing moving');
    assert.equal(a.status().progress, null);
    assert.equal(clock.waiting(), 0, 'no wait left behind');
  });

  test('a receive of the copy and three attachments: the copy first (1 of 1), then 4 in all, counted to the sizes in the listing', async () => {
    const { a, b, clock, cloud } = await pair();
    for (const [name, size] of FILES) a.db.addUpload(name, noise(size, size));
    await a.sync();
    const tip = Sync.tips(cloud.names())[0];
    const inFolder = cloud.read(tip).length + cloud.names().filter(isFile).reduce((n, name) => n + cloud.read(name).length, 0);
    const log = listen(b, clock);
    const atChunks = [];
    const ends = atEachFileEnd(b);
    const t0 = clock.now();
    b.adapter.reportProgress({ chunks: 4, step: async () => { clock.advance(300); atChunks.push({ t: clock.now() - t0, p: b.status().progress }); } });
    const s = await b.sync();
    assert.equal(s.state, 'synced');
    assert.equal(b.fake.files().length, 3);

    const series = told(log);
    sane(log.map((x) => x.p));
    sane(atChunks.map((x) => x.p));
    assert.ok(series.every((p) => p.direction === 'receiving'));
    assert.equal(series[0].filesTotal, 1, 'before the copy is opened, it is the one file known');
    assert.equal(series[0].bytesTotal, cloud.read(tip).length, 'at the size the listing gives');
    assert.ok(series.some((p) => p.filesTotal === 4), 'then its three attachments join the total');
    // At the end: exactly what the listing said.
    assert.equal(ends.length, 4);
    assert.deepEqual(ends.map((p) => [p.filesDone, p.filesTotal]), [[0, 1], [1, 4], [2, 4], [3, 4]]);
    assert.deepEqual([ends[3].bytesDone, ends[3].bytesTotal], [inFolder, inFolder]);
    sane(ends);
    // The copy took 1.2 s (4 reports, 300 ms apart). Its attachments joined then, and the measuring started again: no estimate
    // for the 2 seconds after that (a small copy's speed says little about large attachments); one once they have passed.
    for (const x of atChunks) if (x.t < 1200 + 2000) assert.equal(x.p.secondsLeft, null, `no estimate at ${x.t} ms`);
    const first = atChunks.find((x) => Number.isInteger(x.p.secondsLeft));
    assert.ok(first && first.t <= 1200 + 2000 + 600, 'an estimate once 2 seconds of the attachments have passed');
    // Every attachment takes 1.2 s here: the estimate, at that point, is close to the time the rest really took.
    const really = (atChunks[atChunks.length - 1].t - first.t) / 1000;
    assert.ok(Math.abs(first.p.secondsLeft - really) <= 1.5, `said ${first.p.secondsLeft} s, took ${really} s`);
    assert.equal(log[log.length - 1].p, null);
    assert.equal(clock.waiting(), 0);
  });

  test('an adapter that reports nothing: progress moves file by file', async () => {
    const { a, b, clock, cloud } = await pair();
    for (const [name, size] of FILES) a.db.addUpload(name, noise(size, size));
    await a.sync();
    const sizes = [];
    const before = [];
    b.adapter.onOp(({ phase, op, args }) => {
      if (op !== 'get' || phase !== 'before') return;
      before.push(b.status().progress);
      const name = cloud.names().find((n) => cloud.refOf(n) === args[0]);
      sizes.push(cloud.read(name).length);
      clock.advance(1500);
    });
    await b.sync();
    assert.equal(before.length, 4);
    // Before each download: every earlier file counted whole, nothing of this one yet.
    for (let i = 1; i < before.length; i++) {
      const p = before[i];
      assert.equal(p.filesDone, i);
      assert.equal(p.bytesDone, sizes.slice(0, i).reduce((x, y) => x + y, 0));
    }
    assert.ok(Number.isInteger(before[3].secondsLeft), 'an estimate from whole files, once 2 seconds have passed');
    // The engine offered each file's download an onProgress; the adapter was free to ignore it.
    assert.deepEqual(b.adapter.progressArgs.slice(-4), [true, true, true, true]);
    assert.equal(b.status().progress, null);
  });

  test('the key file is never fetched with progress, and a list-only check shows none', async () => {
    const { b, clock } = await pair();
    // b's join fetched the key file, then received the copy.
    assert.deepEqual(b.adapter.progressArgs, [false, true]);
    const log = listen(b, clock);
    const calls = { ...b.adapter.calls };
    await b.sync(); await b.sync();
    assert.equal(b.adapter.calls.get, calls.get);
    assert.equal(b.adapter.calls.put, calls.put);
    assert.ok(log.length > 0);
    assert.ok(log.every((x) => x.p === null), 'a check that only lists the folder never shows progress');
  });

  test('an adapter that reports nonsense or too late: never above a file\'s size, never backwards, and a late call changes nothing', async () => {
    const { a, b, clock } = await pair();
    for (const [name, size] of FILES) a.db.addUpload(name, noise(size, size));
    const late = [];
    const nonsense = (fn, size) => { fn(size * 5); fn(1); fn(-10); fn(NaN); fn(Infinity); fn('12'); fn(null); late.push(fn); };
    const seenA = []; const seenB = [];
    a.adapter.reportProgress({ chunks: 3, step: async () => { clock.advance(200); seenA.push(a.status().progress); }, after: nonsense });
    b.adapter.reportProgress({ chunks: 3, step: async () => { clock.advance(200); seenB.push(b.status().progress); }, after: nonsense });
    const logA = listen(a, clock); const logB = listen(b, clock);
    await a.sync();
    await b.sync();
    sane(seenA); sane(seenB); sane(logA.map((x) => x.p)); sane(logB.map((x) => x.p));
    assert.ok(late.length >= 8);
    const heard = logA.length + logB.length;
    for (const fn of late) { fn(1); fn(10 ** 9); }
    assert.equal(a.status().progress, null);
    assert.equal(b.status().progress, null);
    assert.equal(logA.length + logB.length, heard, 'nobody is told anything by a call after the transfer');
    assert.equal(b.fake.files().length, 3);
  });

  test('a received copy is never shown as moving while it is swapped in', async () => {
    const { a, b } = await pair();
    a.db.addUpload(FILES[0][0], noise(FILES[0][1], 1));
    await a.sync();
    let atSwap;
    b.engine.onApplying(() => { atSwap = b.status().progress; });
    await b.sync();
    assert.equal(atSwap, null);
  });
});

describe('the screen is told at most about four times a second', () => {
  test('forty reports in 400 ms are a handful of words; the last value is told once the wait is over', async () => {
    const { a, clock } = await pair();
    a.db.addUpload('p1/big.pdf', noise(400000, 3));
    const log = listen(a, clock);
    let k = 0; let checked = false;
    a.adapter.reportProgress({
      chunks: 40,
      step: async ({ size }) => {
        k += 1;
        if (k <= 40) { clock.advance(10); return; }
        // The copy of the database starts going up: the attachment finished within the last 250 ms, so its last value
        // waits for the throttle. Once 250 ms have passed it has been told.
        if (!checked) {
          checked = true;
          const p = log.filter((x) => x.p).pop().p;
          assert.equal(p.filesDone, 0, 'not yet told that the attachment finished');
          clock.advance(300);
          const q = log.filter((x) => x.p).pop().p;
          assert.equal(q.filesDone, 1, 'told once the wait was over');
          assert.ok(q.bytesDone >= 400000, `the whole attachment counted (${q.bytesDone}, ${size})`);
        }
      },
    });
    await a.sync();
    assert.ok(checked);
    const during = log.filter((x) => x.p && x.p.filesDone === 0);
    assert.ok(during.length <= 3, `${during.length} words for 40 reports in 400 ms`);
    for (let i = 1; i < during.length; i++) assert.ok(during[i].t - during[i - 1].t >= 250, 'at least 250 ms apart');
    assert.equal(clock.waiting(), 0, 'the wait is cleared when the transfer ends');
  });

  test('reports slower than that are each told', async () => {
    const { a, clock } = await pair();
    a.db.addUpload('p1/big.pdf', noise(400000, 4));
    const log = listen(a, clock);
    a.adapter.reportProgress({ chunks: 6, step: async () => clock.advance(300) });
    await a.sync();
    const firstFile = log.filter((x) => x.p && x.p.filesDone === 0 && x.p.bytesDone > 0);
    assert.ok(firstFile.length >= 5, `${firstFile.length} of 6 reports told`);
  });
});

describe('progress ends with the transfer, however it ends', () => {
  for (const kind of ['offline', 'auth', 'other']) {
    test(`a receive that fails (${kind}) part-way: progress is null afterwards`, async () => {
      const { a, b, clock } = await pair();
      for (const [name, size] of FILES) a.db.addUpload(name, noise(size, size));
      await a.sync();
      const log = listen(b, clock);
      b.adapter.reportProgress({ chunks: 2, step: async () => clock.advance(100) });
      b.adapter.fail('get', kind, { nth: 3 });
      await b.sync();
      assert.ok(told(log).length > 0, 'it was moving');
      assert.equal(b.status().progress, null);
      assert.equal(log[log.length - 1].p, null);
      // Nothing waits but, after a failure of kind 'other', the retry of the one file that failed (review 2).
      assert.equal(clock.waiting(), kind === 'other' ? 1 : 0);
    });

    test(`a send that fails (${kind}) part-way: progress is null afterwards`, async () => {
      const { a, clock } = await pair();
      for (const [name, size] of FILES) a.db.addUpload(name, noise(size, size));
      const log = listen(a, clock);
      a.adapter.reportProgress({ chunks: 2, step: async () => clock.advance(100) });
      a.adapter.fail('put', kind, { nth: 2 });
      await a.sync();
      assert.ok(told(log).length > 0);
      assert.equal(a.status().progress, null);
      assert.equal(log[log.length - 1].p, null);
      // Nothing waits but, after a failure of kind 'other', the retry of the one file that failed (review 2).
      assert.equal(clock.waiting(), kind === 'other' ? 1 : 0);
    });
  }

  test('sync turned off during an upload: progress is null', async () => {
    const { a } = await pair();
    a.db.addUpload(FILES[0][0], noise(FILES[0][1], 5));
    const hold = a.adapter.pause('put');
    const sending = a.sync();
    await hold.reached;
    assert.equal(a.status().progress.direction, 'sending');
    const off = a.engine.turnOff();
    hold.release();
    await sending; await off;
    assert.equal(a.status().progress, null);
  });

  test('a replace the database refuses (a change made meanwhile), one put back, and one that waits for a dialog: progress is null', async () => {
    const { a, b } = await pair();
    a.db.addUpload(FILES[0][0], noise(FILES[0][1], 6));
    await a.sync();
    b.db.fail('replaceDatabase', coded('local-changed', 'Something changed on this device.'));
    await b.sync();
    assert.equal(b.status().progress, null);
    b.db.fail('replaceDatabase.attachments', new Error('the disk is full'));
    await b.sync();
    assert.equal(b.status().progress, null);
    a.edit('a2'); await a.sync();
    b.gateOpen = false;
    assert.equal((await b.sync()).state, 'update-ready');
    assert.equal(b.status().progress, null, 'downloaded and waiting is not moving');
  });
});

describe('progress changes nothing the engine does', () => {
  // The same afternoon, played twice from the same seed: once with an adapter that reports (and misbehaves), once with one that
  // reports nothing. The folder, the data and what each device remembers end the same, call for call.
  async function afternoon(report) {
    // A clock that stands still: progress reads the clock, and a clock that moved on every reading would date the copies differently.
    const w = createWorld(Sync, { seed: 11, now: () => Date.UTC(2026, 11, 8, 14, 0, 0) });
    const a = w.device('PC', { records: ['a0'] });
    const b = w.device('Tablet');
    if (report) {
      const settings = { chunks: 3, step: async () => {}, after: (fn, size) => { fn(size * 2); fn(-1); } };
      a.adapter.reportProgress(settings); b.adapter.reportProgress(settings);
    }
    await w.pair(a, b);
    for (const [name, size] of FILES) a.db.addUpload(name, noise(size, size));
    await a.sync(); await b.sync();
    b.db.addUpload('p2/4-notes.txt', noise(9000, 9)); b.edit('b1');
    await b.sync(); await a.sync();
    a.edit('a2'); b.edit('b2');
    await a.sync(); await b.sync();
    await b.engine.resolveConflict('mine');
    await a.sync(); await b.sync();
    return {
      uploads: w.cloud.uploads, downloads: w.cloud.downloads, removals: w.cloud.removals, names: w.cloud.names().sort(),
      records: [a.records(), b.records()], files: [a.fake.files(), b.fake.files()], stored: [a.stored(), b.stored()],
      states: [a.state(), b.state()],
    };
  }

  // An attachment's name in the folder is a code made with the vault's random key, so two runs name the same attachment
  // differently: each is replaced by the order it first appears in (and the folder's list is compared as a set). The vault's
  // id is random too.
  function sameNames(result) {
    const seen = new Map();
    const r = { ...result, names: null, namesSet: result.names };
    return JSON.parse(JSON.stringify(r).replace(/"vaultId":"[0-9a-f]+"/g, '"vaultId":""').replace(/file-[0-9a-f]{32}\.cft/g, (m) => { if (!seen.has(m)) seen.set(m, 'file#' + seen.size); return seen.get(m); }), (k, v) => (k === 'namesSet' ? v.slice().sort() : v));
  }

  test('the same run with and without progress reports ends the same', async () => {
    const plain = sameNames(await afternoon(false));
    const reported = sameNames(await afternoon(true));
    assert.ok(JSON.stringify(plain).includes('file#3'), 'the four attachments travelled');
    assert.deepEqual(reported, plain);
    assert.deepEqual(plain.states, ['synced', 'synced']);
  });

  test('no decision reads the progress (source)', () => {
    const src = readSource('sync');
    const bodyOf = (name) => {
      const m = new RegExp(`function ${name}\\s*\\(`).exec(src);
      assert.ok(m, name);
      let i = src.indexOf('{', src.indexOf(')', m.index)); const start = i; let depth = 0;
      for (; i < src.length; i++) { if (src[i] === '{') depth += 1; else if (src[i] === '}') { depth -= 1; if (!depth) break; } }
      return src.slice(start, i + 1);
    };
    for (const fn of ['decide', 'deviceNow', 'decideNow', 'decideAndAct', 'checkPending', 'holdsData', 'localEmpty', 'holdsNothingNew', 'onConflict', 'apply', 'nothingToSend']) {
      assert.doesNotMatch(bodyOf(fn), /moving|progress|secondsLeft|estimateTimeLeft|planFile|transferOf/, `${fn} reads no progress`);
    }
    // The estimate is pure: no clock of its own.
    assert.doesNotMatch(bodyOf('estimateTimeLeft'), /Date|clock|now\(|setTimeout|Math\.random/);
  });
});

describe('the estimate (estimateTimeLeft in js/sync.js)', () => {
  const E = Sync.estimateTimeLeft;
  const MB = 1e6;
  const rows = [
    // what goes in                                                                                                  speed       secondsLeft
    ['the first time: all moved ÷ all seconds',
      { bytesTotal: 100 * MB, bytesDone: 10 * MB, secondsElapsed: 5, previousSpeed: null, bytesSince: 10 * MB, secondsSince: 5 }, 2 * MB, 45],
    ['smoothed: 30% of the way towards the last stretch (the worked example)',
      { bytesTotal: 400 * MB, bytesDone: 100 * MB, secondsElapsed: 60, previousSpeed: 1.5 * MB, bytesSince: 1 * MB, secondsSince: 2 }, 1.2 * MB, 250],
    ['a steady speed stays that speed',
      { bytesTotal: 10 * MB, bytesDone: 4 * MB, secondsElapsed: 4, previousSpeed: MB, bytesSince: MB, secondsSince: 1 }, MB, 6],
    ['part of a second left is a whole second',
      { bytesTotal: 10.2 * MB, bytesDone: 0.2 * MB, secondsElapsed: 2, previousSpeed: MB, bytesSince: 0, secondsSince: 0 }, MB, 10],
    ['all moved: nothing left',
      { bytesTotal: 5 * MB, bytesDone: 5 * MB, secondsElapsed: 3, previousSpeed: MB, bytesSince: MB, secondsSince: 1 }, MB, 0],
    ['exactly 6 hours is still said',
      { bytesTotal: 21601, bytesDone: 1, secondsElapsed: 3, previousSpeed: 1, bytesSince: 0, secondsSince: 0 }, 1, 21600],
    // When it says nothing.
    ['says nothing before 2 seconds',
      { bytesTotal: 100 * MB, bytesDone: 10 * MB, secondsElapsed: 1.9, previousSpeed: null, bytesSince: 10 * MB, secondsSince: 1.9 }, 10 * MB / 1.9, null],
    ['says nothing when nothing has moved',
      { bytesTotal: 100 * MB, bytesDone: 0, secondsElapsed: 30, previousSpeed: null, bytesSince: 0, secondsSince: 30 }, null, null],
    ['says nothing at a speed of zero',
      { bytesTotal: 100 * MB, bytesDone: MB, secondsElapsed: 30, previousSpeed: 0, bytesSince: 0, secondsSince: 1 }, 0, null],
    ['says nothing over 6 hours',
      { bytesTotal: 1e12, bytesDone: MB, secondsElapsed: 10, previousSpeed: null, bytesSince: MB, secondsSince: 10 }, 1e5, null],
    ['says nothing for a total that is not a number',
      { bytesTotal: NaN, bytesDone: MB, secondsElapsed: 10, previousSpeed: MB, bytesSince: 0, secondsSince: 0 }, MB, null],
    ['the first stretch after the measuring started again (bytesDone counts what moved before it)',
      { bytesTotal: 100 * MB, bytesDone: 20 * MB, secondsElapsed: 4, previousSpeed: null, bytesSince: 8 * MB, secondsSince: 4 }, 2 * MB, 40],
    ['an infinite speed is no speed, and with no stretch to measure nothing is said',
      { bytesTotal: 10 * MB, bytesDone: MB, secondsElapsed: 10, previousSpeed: Infinity, bytesSince: 0, secondsSince: 0 }, null, null],
  ];
  for (const [what, input, speed, secondsLeft] of rows) {
    test(what, () => {
      const r = E(input);
      if (speed === null) assert.equal(r.speed, null); else assert.ok(Math.abs(r.speed - speed) < 1e-6 * Math.max(1, speed), `speed ${r.speed}, expected ${speed}`);
      assert.equal(r.secondsLeft, secondsLeft);
    });
  }
  test('anything that is not numbers says nothing', () => {
    for (const bad of [undefined, null, 'fast', 42, [], { bytesTotal: '10', bytesDone: '5', secondsElapsed: '9' }]) {
      assert.deepEqual(E(bad), { speed: null, secondsLeft: null });
    }
  });
  test('one slow moment moves the estimate a little, not all the way', () => {
    const steady = E({ bytesTotal: 100 * MB, bytesDone: 50 * MB, secondsElapsed: 50, previousSpeed: MB, bytesSince: MB, secondsSince: 1 });
    const hiccup = E({ bytesTotal: 100 * MB, bytesDone: 49.1 * MB, secondsElapsed: 50, previousSpeed: MB, bytesSince: 0.1 * MB, secondsSince: 1 });
    assert.equal(steady.secondsLeft, 50);
    // A stretch at a tenth of the speed would say 509 seconds if believed alone; smoothed, it says 70.
    assert.equal(hiccup.secondsLeft, 70);
  });
});

describe('the words (syncRoundTimeLeft and its two wordings in js/views.js)', () => {
  const rows = [
    // seconds   rounded                         in a sentence                        on the indicator
    [null, null, '', ''],
    [NaN, null, '', ''],
    [-1, null, '', ''],
    [Infinity, null, '', ''],
    [0, { few: true }, 'A few seconds left', 'A Few Seconds Left'],
    [9.9, { few: true }, 'A few seconds left', 'A Few Seconds Left'],
    [10, { seconds: 10 }, 'About 10 seconds left', 'About 10 sec Left'],
    [14, { seconds: 10 }, 'About 10 seconds left', 'About 10 sec Left'],
    [15, { seconds: 20 }, 'About 20 seconds left', 'About 20 sec Left'],
    [34, { seconds: 30 }, 'About 30 seconds left', 'About 30 sec Left'],
    [36, { seconds: 40 }, 'About 40 seconds left', 'About 40 sec Left'],
    [54, { seconds: 50 }, 'About 50 seconds left', 'About 50 sec Left'],
    [55, { minutes: 1 }, 'About 1 minute left', 'About 1 min Left'],
    [60, { minutes: 1 }, 'About 1 minute left', 'About 1 min Left'],
    [89, { minutes: 1 }, 'About 1 minute left', 'About 1 min Left'],
    [90, { minutes: 2 }, 'About 2 minutes left', 'About 2 min Left'],
    [149, { minutes: 2 }, 'About 2 minutes left', 'About 2 min Left'],
    [151, { minutes: 3 }, 'About 3 minutes left', 'About 3 min Left'],
    [3569, { minutes: 59 }, 'About 59 minutes left', 'About 59 min Left'],
    [3570, { hours: 1, minutes: 0 }, 'About 1 hour left', 'About 1 h Left'],
    [4020, { hours: 1, minutes: 5 }, 'About 1 hour and 5 minutes left', 'About 1 h 5 min Left'],
    [7080, { hours: 2, minutes: 0 }, 'About 2 hours left', 'About 2 h Left'],
    [9000, { hours: 2, minutes: 30 }, 'About 2 hours and 30 minutes left', 'About 2 h 30 min Left'],
    [21600, { hours: 6, minutes: 0 }, 'About 6 hours left', 'About 6 h Left'],
  ];
  for (const [s, rounded, words, label] of rows) {
    test(`${s} seconds`, () => {
      assert.deepEqual(Views.syncRoundTimeLeft(s), rounded);
      assert.equal(Views.syncTimeLeftWords(s), words);
      assert.equal(Views.syncTimeLeftLabel(s), label);
    });
  }

  test('the indicator and the card say a transfer in words', () => {
    const cases = [
      [{ direction: 'receiving', filesDone: 2, filesTotal: 12, bytesDone: 41e6, bytesTotal: 310e6, secondsLeft: 120 },
        'Receiving 3 of 12 · About 2 min Left', 'Receiving from the cloud storage: 3 of 12 files (41 of 310 MB). About 2 minutes left.'],
      [{ direction: 'receiving', filesDone: 0, filesTotal: 1, bytesDone: 400000, bytesTotal: 2.5e6, secondsLeft: null },
        'Receiving 1 of 1', 'Receiving from the cloud storage: 0.4 of 2.5 MB. Working out how long this will take…'],
      [{ direction: 'sending', filesDone: 0, filesTotal: 1, bytesDone: 120000, bytesTotal: 800000, secondsLeft: null },
        'Sending 1 of 1', 'Sending to the cloud storage: 120 of 800 KB. Working out how long this will take…'],
      [{ direction: 'sending', filesDone: 3, filesTotal: 4, bytesDone: 900, bytesTotal: 1200, secondsLeft: 5 },
        'Sending 4 of 4 · A Few Seconds Left', 'Sending to the cloud storage: 4 of 4 files (1 of 1 KB). A few seconds left.'],
      [{ direction: 'receiving', filesDone: 12, filesTotal: 12, bytesDone: 310e6, bytesTotal: 310e6, secondsLeft: 0 },
        'Receiving 12 of 12 · A Few Seconds Left', 'Receiving from the cloud storage: 12 of 12 files (310 of 310 MB). A few seconds left.'],
      [{ direction: 'sending', filesDone: 1, filesTotal: 3, bytesDone: 0, bytesTotal: 0, secondsLeft: 4000 },
        'Sending 2 of 3 · About 1 h 5 min Left', 'Sending to the cloud storage: 2 of 3 files. About 1 hour and 5 minutes left.'],
    ];
    for (const [p, label, text] of cases) {
      assert.equal(Views.syncProgressLabel(p), label);
      assert.equal(Views.syncProgressText(p), text);
    }
    assert.equal(Views.syncProgressLabel(null), '');
    assert.equal(Views.syncProgressText({ direction: 'sending', filesDone: 0, filesTotal: 0, bytesDone: 0, bytesTotal: 0, secondsLeft: null }), '');
  });

  test('the status area: a bar with a label while files move, none otherwise', () => {
    const moving = Views.syncStatusArea({ state: 'syncing', progress: { direction: 'receiving', filesDone: 2, filesTotal: 12, bytesDone: 41e6, bytesTotal: 310e6, secondsLeft: null } });
    assert.match(moving, /<progress class="sync-progress" id="sync-progress" max="310000000" value="41000000" aria-label="Receiving from the Cloud Storage"><\/progress>/);
    assert.match(moving, /data-progress="receiving" aria-busy="true"/);
    const still = Views.syncStatusArea({ state: 'synced', progress: null });
    assert.doesNotMatch(still, /<progress|data-progress/);
    assert.match(still, /Up to date\./);
  });
});
