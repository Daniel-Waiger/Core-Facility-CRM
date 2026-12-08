/* sync-decide.test.js — device sync, phase 1: the decision rule (js/sync.js: Sync.decide, Sync.mergeParents, Sync.prunable).
 *
 * docs/plans/device-sync-architecture.md, section 5 (the table) and section 14.2 (the return shapes). Three parts:
 *   1. The table: every row of section 5, first use, the device's own interrupted send, a copy with two parents, and the
 *      names that are not snapshot names.
 *   2. mergeParents and prunable on hand-built histories.
 *   3. A generated check: random small histories built by simulated devices (send, simultaneous send, settle a conflict,
 *      an interrupted send, cleanup, a provider that loses its newest copies, a device joining), with the invariants checked
 *      for every device after every step against a second, independent reading of the names. The generator is seeded, so a
 *      failure names its seed and reproduces.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./helpers/load-module');

loadApp(['consts', 'sync']);
const Sync = globalThis.Sync;
const N = Sync.names;

// A snapshot name from a counter, an id and its parents ('0' for a first copy).
const S = (seq, id, ...parents) => N.snap({ seq, id, parents: parents.length ? parents : ['0'] });
// A device state, with "no base, no changes, nothing pending, holds data" unless the test says otherwise.
const st = (over = {}) => ({ base: null, baseSeq: null, changed: false, pending: null, localEmpty: false, ...over });

// Ids used in the hand-built histories.
const A = 'aaaaaaa1'; const B = 'bbbbbbb2'; const C = 'ccccccc3'; const D = 'ddddddd4'; const E = 'eeeeeee5'; const M = 'mmmmmmm6'; const X = 'xxxxxxx7';

describe('the table of section 5', () => {
  const chain = [S(1, A), S(2, B, A), S(3, C, B)];         // A ← B ← C

  const rows = [
    // [what, names, state, expected]
    ['only base, no changes: nothing to do', chain, st({ base: C, baseSeq: 3 }), { action: 'idle' }],
    ['only base, changes: send on top of it, next counter', chain, st({ base: C, baseSeq: 3, changed: true }), { action: 'push', parents: [C], seq: 4 }],
    ['only base (a first copy), changes', [S(1, A)], st({ base: A, baseSeq: 1, changed: true }), { action: 'push', parents: [A], seq: 2 }],
    ['one tip made from base directly, no changes: receive it', chain, st({ base: B, baseSeq: 2 }), { action: 'pull', tip: chain[2] }],
    ['one tip made from base through a chain, no changes: receive it', chain, st({ base: A, baseSeq: 1 }), { action: 'pull', tip: chain[2] }],
    ['one tip made from base, changes: both changed', chain, st({ base: A, baseSeq: 1, changed: true }), { action: 'conflict', reason: 'both-changed', tips: [chain[2]] }],
    ['two tips, no changes: fork', [S(1, A), S(2, B, A), S(2, C, A)], st({ base: A, baseSeq: 1 }),
      { action: 'conflict', reason: 'fork', tips: [S(2, B, A), S(2, C, A)] }],
    ['two tips, changes: fork', [S(1, A), S(2, B, A), S(2, C, A)], st({ base: A, baseSeq: 1, changed: true }),
      { action: 'conflict', reason: 'fork', tips: [S(2, B, A), S(2, C, A)] }],
    ['two tips, base is one of them: still a fork', [S(1, A), S(2, B, A), S(3, C, B), S(3, D, B)], st({ base: C, baseSeq: 3 }),
      { action: 'conflict', reason: 'fork', tips: [S(3, C, B), S(3, D, B)] }],
    ['three tips: fork, all three named', [S(1, A), S(2, B, A), S(2, C, A), S(2, D, A)], st({ base: B, baseSeq: 2, changed: true }),
      { action: 'conflict', reason: 'fork', tips: [S(2, B, A), S(2, C, A), S(2, D, A)] }],
    ['base cleaned up, one tip, no changes: receive it', [S(25, D, C), S(26, E, D)], st({ base: A, baseSeq: 3 }), { action: 'pull', tip: S(26, E, D) }],
    ['base cleaned up, one tip, changes: both changed', [S(25, D, C), S(26, E, D)], st({ base: A, baseSeq: 3, changed: true }),
      { action: 'conflict', reason: 'both-changed', tips: [S(26, E, D)] }],
    ['base gone, counter not known: cleanup cannot be shown to explain it, so ask', [S(25, D, C), S(26, E, D)], st({ base: A }),
      { action: 'conflict', reason: 'base-missing', tips: [S(26, E, D)] }],
    // Cleanup removes a copy only when the newest is MORE than 20 counters ahead of it, oldest first. A base missing while the
    // newest copy is 20 or fewer ahead, or while an older copy is still listed, was not removed by cleanup: ask, never receive.
    ['base gone, the newest copy exactly 20 ahead: not cleanup, ask', [S(22, D, C), S(23, E, D)], st({ base: A, baseSeq: 3 }),
      { action: 'conflict', reason: 'base-missing', tips: [S(23, E, D)] }],
    ['base gone, the newest copy 21 ahead: cleanup explains it, receive', [S(23, D, C), S(24, E, D)], st({ base: A, baseSeq: 3 }), { action: 'pull', tip: S(24, E, D) }],
    ['base gone, newest far ahead, but an OLDER copy is still listed: cleanup removes oldest first, so not cleanup: ask', [S(2, X), S(25, D, C), S(26, E, D)],
      st({ base: A, baseSeq: 3 }), { action: 'conflict', reason: 'base-missing', tips: [S(2, X), S(26, E, D)] }],
    ['base gone (cleanup explains it), two newest copies: fork', [S(25, D, C), S(26, E, D), S(26, M, D)], st({ base: A, baseSeq: 3 }),
      { action: 'conflict', reason: 'fork', tips: [S(26, E, D), S(26, M, D)] }],
    ['base gone, not explained, with changes: still base-missing', [S(1, A), S(2, B, A)], st({ base: D, baseSeq: 2, changed: true }),
      { action: 'conflict', reason: 'base-missing', tips: [S(2, B, A)] }],
    // REVIEW 1: this device sent copy 10 (made from copy 9); that file vanished, and another device sent ITS copy 10.
    ['this device\'s newest copy vanished and another device sent one of the same age: ask, never receive',
      [S(8, A), S(9, B, A), S(10, C, B)], st({ base: D, baseSeq: 10 }), { action: 'conflict', reason: 'base-missing', tips: [S(10, C, B)] }],
    ['…and the other device has gone a few copies further (still far inside the 20 cleanup keeps): ask',
      [S(8, A), S(9, B, A), S(10, C, B), S(11, E, C), S(12, M, E)], st({ base: D, baseSeq: 10 }), { action: 'conflict', reason: 'base-missing', tips: [S(12, M, E)] }],
    ['base gone and the highest counter is below it: rolled back', [S(1, A), S(2, B, A)], st({ base: D, baseSeq: 5 }),
      { action: 'conflict', reason: 'rolled-back', tips: [S(2, B, A)] }],
    ['rolled back, with changes', [S(1, A), S(2, B, A)], st({ base: D, baseSeq: 5, changed: true }),
      { action: 'conflict', reason: 'rolled-back', tips: [S(2, B, A)] }],
    ['rolled back to a fork: still rolled back', [S(1, A), S(2, B, A), S(2, C, A)], st({ base: D, baseSeq: 5 }),
      { action: 'conflict', reason: 'rolled-back', tips: [S(2, B, A), S(2, C, A)] }],
    ['base gone and the highest counter EQUALS it: not rolled back, but not cleanup either (a sibling of the same age): ask',
      [S(4, C, B), S(5, E, C)], st({ base: D, baseSeq: 5 }), { action: 'conflict', reason: 'base-missing', tips: [S(5, E, C)] }],
    ['the folder is empty while base is set: rolled back, no tips', [], st({ base: A, baseSeq: 1 }), { action: 'conflict', reason: 'rolled-back', tips: [] }],
    ['the folder holds only other files while base is set: rolled back', ['key-0001-aaaaaaa1.json', 'notes.txt'], st({ base: A, baseSeq: 1, changed: true }),
      { action: 'conflict', reason: 'rolled-back', tips: [] }],

    // First use.
    ['first device: no base, empty folder: send copy 1 made from nothing', [], st({ localEmpty: false, changed: true }), { action: 'push', parents: ['0'], seq: 1 }],
    ['first device with an empty database: still sends copy 1', [], st({ localEmpty: true }), { action: 'push', parents: ['0'], seq: 1 }],
    ['first device, the folder holds only a key file and junk', ['key-0001-aaaaaaa1.json', 'x.cft'], st(), { action: 'push', parents: ['0'], seq: 1 }],
    ['a device joining with an empty database: receive without asking', chain, st({ localEmpty: true }), { action: 'pull', tip: chain[2] }],
    ['joining with an empty database whose counter moved: still receive (no base, nothing to lose)', chain, st({ localEmpty: true, changed: true }),
      { action: 'pull', tip: chain[2] }],
    ['a device joining with data of its own: unrelated, ask', chain, st({ localEmpty: false, changed: true }),
      { action: 'conflict', reason: 'unrelated', tips: [chain[2]] }],
    ['joining with data, no changes counted: still unrelated', chain, st({ localEmpty: false }), { action: 'conflict', reason: 'unrelated', tips: [chain[2]] }],
    ['joining a folder with two tips: fork', [S(1, A), S(2, B, A), S(2, C, A)], st({ localEmpty: true }),
      { action: 'conflict', reason: 'fork', tips: [S(2, B, A), S(2, C, A)] }],

    // The device's own interrupted send (state saved before the upload, never after).
    ['the only tip is this device\'s pending copy: adopt it', [S(1, A), S(2, B, A)], st({ base: A, baseSeq: 1, pending: B, changed: true }),
      { action: 'adopt', tip: S(2, B, A) }],
    ['pending copy, no changes since: adopt', [S(1, A), S(2, B, A)], st({ base: A, baseSeq: 1, pending: B }), { action: 'adopt', tip: S(2, B, A) }],
    ['the first device\'s own copy 1 arrived but its state was not saved: adopt, not "unrelated"', [S(1, A)], st({ pending: A, changed: true }),
      { action: 'adopt', tip: S(1, A) }],
    ['the pending copy arrived and another device already built on it: adopt it first', [S(1, A), S(2, B, A), S(3, C, B)],
      st({ base: A, baseSeq: 1, pending: B, changed: true }), { action: 'adopt', tip: S(2, B, A) }],
    ['the pending copy arrived beside another device\'s copy: adopt it first (the fork is reported next)', [S(1, A), S(2, B, A), S(2, C, A)],
      st({ base: A, baseSeq: 1, pending: B, changed: true }), { action: 'adopt', tip: S(2, B, A) }],
    ['the pending copy never arrived: decide as if there were none', [S(1, A)], st({ base: A, baseSeq: 1, pending: B, changed: true }),
      { action: 'push', parents: [A], seq: 2 }],
    ['pending equal to base (state saved, note not cleared): ignored', [S(1, A), S(2, B, A)], st({ base: B, baseSeq: 2, pending: B }), { action: 'idle' }],

    // A copy that settled a conflict names two parents; "made from base" follows every parent.
    ['a merge copy; base was its first parent', [S(1, A), S(2, B, A), S(2, C, A), S(3, M, B, C)], st({ base: B, baseSeq: 2 }), { action: 'pull', tip: S(3, M, B, C) }],
    ['a merge copy; base was its second parent', [S(1, A), S(2, B, A), S(2, C, A), S(3, M, B, C)], st({ base: C, baseSeq: 2 }), { action: 'pull', tip: S(3, M, B, C) }],
    ['a merge copy; base reached only through the second parent\'s chain', [S(1, A), S(2, B, A), S(3, D, B), S(1, X), S(2, C, X), S(4, M, D, C)],
      st({ base: X, baseSeq: 1 }), { action: 'pull', tip: S(4, M, D, C) }],
    ['a merge copy; base reached only through the first parent\'s chain', [S(1, A), S(2, B, A), S(3, D, B), S(1, X), S(2, C, X), S(4, M, D, C)],
      st({ base: A, baseSeq: 1 }), { action: 'pull', tip: S(4, M, D, C) }],
    ['a merge copy, with changes: both changed', [S(1, A), S(2, B, A), S(2, C, A), S(3, M, B, C)], st({ base: C, baseSeq: 2, changed: true }),
      { action: 'conflict', reason: 'both-changed', tips: [S(3, M, B, C)] }],
    ['a merge of three', [S(1, A), S(2, B, A), S(2, C, A), S(2, D, A), S(3, M, B, C, D)], st({ base: D, baseSeq: 2 }), { action: 'pull', tip: S(3, M, B, C, D) }],
    ['the merge copy is this device\'s base: idle', [S(1, A), S(2, B, A), S(2, C, A), S(3, M, B, C)], st({ base: M, baseSeq: 3 }), { action: 'idle' }],
    ['after the merge copy, the next send gets the next counter', [S(1, A), S(2, B, A), S(2, C, A), S(3, M, B, C)], st({ base: M, baseSeq: 3, changed: true }),
      { action: 'push', parents: [M], seq: 4 }],

    // A parent not in the list is a dead end.
    ['a tip whose parent was cleaned up, and an unrelated old copy: two tips', [S(1, A), S(3, C, B)], st({ base: A, baseSeq: 1 }),
      { action: 'conflict', reason: 'fork', tips: [S(1, A), S(3, C, B)] }],
    ['a chain whose start was cleaned up: the walk ends at the gap', [S(22, C, B), S(23, D, C)], st({ base: C, baseSeq: 22 }), { action: 'pull', tip: S(23, D, C) }],
    ['the counter comes from the highest listed, gaps and all', [S(5, A), S(40, B, A)], st({ base: B, baseSeq: 40, changed: true }), { action: 'push', parents: [B], seq: 41 }],
  ];

  for (const [what, names, state, expected] of rows) {
    test(what, () => {
      assert.deepEqual(Sync.decide(names, state), expected);
      // The same answer with the list reversed, every name twice, and other files mixed in.
      const noisy = ['key-0001-aaaaaaa1.json', 'notes.txt', ...names.slice().reverse(), ...names, 'file-0123456789abcdef0123456789abcdef.cft', null, 7, 'snap-1-x.cft'];
      assert.deepEqual(Sync.decide(noisy, state), expected);
    });
  }

  test('names that are not snapshot names are ignored, and malformed ones never throw', () => {
    const junk = [
      'snap-0000000009-k3f9x2ab.p-k3f9x2ab.cft',              // names itself
      'snap-0000000009-k3f9x2ab.p-aaaaaaa1+aaaaaaa1.cft',     // the same parent twice
      'snap-0000000009-K3F9X2AB.p-aaaaaaa1.cft', 'snap-9-k3f9x2ab.p-aaaaaaa1.cft', 'snap-0000000009-k3f9x2ab.p-ccccccc3.cft.bak',
      '../snap-0000000009-k3f9x2ab.p-ccccccc3.cft', 'SNAP-0000000009-k3f9x2ab.p-ccccccc3.cft', 'snap-0000000009-k3f9x2ab.p-0+ccccccc3.cft',
      '', ' ', '\u0000', 'key-0001-k3f9x2ab.json', 'file-zz.cft', null, undefined, 0, NaN, true, {}, [], [S(9, X, C)], { name: S(9, X, C) },
    ];
    for (const [, names, state, expected] of rows) assert.deepEqual(Sync.decide([...junk, ...names, ...junk], state), expected);
  });

  test('a parent link to a copy with the same or a higher counter is ignored (a forged name cannot make a loop)', () => {
    // B (seq 2) claims C (seq 3) as its parent, and C claims B: real copies never do this.
    const looped = [S(1, A), S(2, B, C), S(3, C, B)];
    assert.doesNotThrow(() => Sync.decide(looped, st({ base: A, baseSeq: 1 })));
    assert.deepEqual(Sync.tips(looped), [S(1, A), S(3, C, B)]);
    assert.deepEqual(Sync.decide(looped, st({ base: C, baseSeq: 3 })).reason, 'fork');
  });

  test('the same input always gives the same answer, and decide changes neither of its arguments', () => {
    const names = Object.freeze([S(1, A), S(2, B, A), S(2, C, A), S(3, M, B, C)]);
    const state = Object.freeze(st({ base: B, baseSeq: 2 }));
    const first = Sync.decide(names, state);
    for (let i = 0; i < 20; i++) assert.deepEqual(Sync.decide(names, state), first);
  });

  test('a state of the wrong kind is refused with invalid-input rather than guessed at', () => {
    const bad = [
      null, 'x', st({ changed: undefined }), st({ localEmpty: 1 }), st({ base: 'short' }), st({ base: 0 }), st({ pending: 'NOTANID1' }),
      st({ base: A, baseSeq: -1 }), st({ base: A, baseSeq: 1.5 }), st({ base: A, baseSeq: '3' }),
    ];
    for (const b of bad) assert.throws(() => Sync.decide([S(1, A)], b), (e) => e.code === 'invalid-input', JSON.stringify(b));
    assert.throws(() => Sync.decide('snap-0000000001-aaaaaaa1.p-0.cft', st()), (e) => e.code === 'invalid-input');
    assert.throws(() => Sync.decide(null, st()), (e) => e.code === 'invalid-input');
  });
});

describe('mergeParents, nextSeq and tips', () => {
  test('the ids of every tip, oldest counter first; one tip; none', () => {
    assert.deepEqual(Sync.mergeParents([S(1, A), S(2, B, A), S(2, C, A), S(3, D, C)]), [B, D]);
    assert.deepEqual(Sync.mergeParents([S(1, A), S(2, B, A)]), [B]);
    assert.deepEqual(Sync.mergeParents([]), []);
    assert.deepEqual(Sync.mergeParents(['notes.txt']), []);
  });

  test('a copy made from mergeParents leaves exactly one tip, and every device whose base was a tip receives it', () => {
    const names = [S(1, A), S(2, B, A), S(2, C, A), S(2, D, A)];
    const merge = N.snap({ seq: Sync.nextSeq(names), id: M, parents: Sync.mergeParents(names) });
    const after = [...names, merge];
    assert.deepEqual(Sync.tips(after), [merge]);
    for (const base of [B, C, D]) assert.deepEqual(Sync.decide(after, st({ base, baseSeq: 2 })), { action: 'pull', tip: merge });
  });

  test('nextSeq is the highest counter plus one, 1 for an empty folder', () => {
    assert.equal(Sync.nextSeq([]), 1);
    assert.equal(Sync.nextSeq([S(7, A), S(3, B)]), 8);
    assert.equal(Sync.nextSeq(['x', S(2, A)]), 3);
  });
});

describe('prunable', () => {
  // A single chain of `n` copies, counters 1..n.
  const chainOf = (n) => {
    const out = []; let prev = '0';
    for (let i = 1; i <= n; i++) { const id = 'c' + String(i).padStart(7, '0'); out.push(N.snap({ seq: i, id, parents: [prev] })); prev = id; }
    return out;
  };

  test('only copies more than `keep` counters behind the single tip, oldest first (default 20)', () => {
    const names = chainOf(30);
    assert.deepEqual(Sync.prunable(names), names.slice(0, 9), 'copies 1..9 are more than 20 behind copy 30');
    assert.deepEqual(Sync.prunable(names, 20), names.slice(0, 9));
    assert.deepEqual(Sync.prunable(names, 5), names.slice(0, 24));
    assert.deepEqual(Sync.prunable(names, 0), names.slice(0, 29), 'keep 0: every ancestor, never the tip');
    assert.deepEqual(Sync.prunable(names, 29), []);
    assert.deepEqual(Sync.prunable(chainOf(21)), []);
    assert.deepEqual(Sync.prunable(names.slice().reverse(), 5), names.slice(0, 24), 'the order of the list makes no difference');
  });

  test('never anything unless there is exactly one tip', () => {
    const names = chainOf(30);
    const forked = [...names, N.snap({ seq: 30, id: 'zzzzzzzz', parents: ['c0000029'] })];
    assert.deepEqual(Sync.prunable(forked, 0), []);
    assert.deepEqual(Sync.prunable([], 0), []);
    assert.deepEqual(Sync.prunable([S(1, A), S(1, B)], 0), []);
  });

  test('follows every parent of a merge copy, and only ancestors', () => {
    const names = [S(1, A), S(2, B, A), S(2, C, A), S(3, M, B, C), S(4, D, M)];
    assert.deepEqual(Sync.prunable(names, 1), [S(1, A), S(2, B, A), S(2, C, A)]);
    assert.deepEqual(Sync.prunable(names, 0), [S(1, A), S(2, B, A), S(2, C, A), S(3, M, B, C)]);
  });

  test('deleting in the order given never leaves two tips at any point, and every device whose base went receives', () => {
    const names = [...chainOf(50)];
    const gone = Sync.prunable(names);
    assert.deepEqual(gone, names.slice(0, 29));
    let left = names.slice();
    for (const g of gone) {
      left = left.filter((n) => n !== g);
      assert.deepEqual(Sync.tips(left), [names[49]]);
      for (let base = 1; base <= 50; base++) {
        const d = Sync.decide(left, st({ base: 'c' + String(base).padStart(7, '0'), baseSeq: base }));
        // A device whose base cleanup removed receives the newest copy; a device whose base is still there does too (or is idle).
        // The only one asked is a device whose base is gone while an older copy is still listed: cleanup cannot have removed
        // it yet (it removes the oldest first), so it is not cleanup that took it.
        const baseLeft = left.some((n) => N.parseSnap(n).seq === base);
        const olderLeft = left.some((n) => N.parseSnap(n).seq < base);
        if (base === 50) assert.deepEqual(d, { action: 'idle' });
        else if (baseLeft || !olderLeft) assert.deepEqual(d, { action: 'pull', tip: names[49] }, `base ${base}`);
        else assert.equal(d.reason, 'base-missing', `base ${base}`);
      }
    }
  });

  test('cleanup and the decision rule share one number: KEEP_COPIES (20)', () => {
    assert.equal(Sync.KEEP_COPIES, 20);
    const names = chainOf(21 + Sync.KEEP_COPIES);
    // Removing exactly what prunable offers never turns a device whose base was removed into a question.
    const left = names.filter((n) => !Sync.prunable(names).includes(n));
    for (const gone of Sync.prunable(names)) {
      const s = N.parseSnap(gone);
      assert.deepEqual(Sync.decide(left, st({ base: s.id, baseSeq: s.seq })), { action: 'pull', tip: names[names.length - 1] });
    }
    // One copy more than prunable offers, and the device whose base that was is asked.
    const extra = N.parseSnap(left[0]);
    assert.equal(Sync.decide(left.slice(1), st({ base: extra.id, baseSeq: extra.seq })).reason, 'base-missing');
  });

  test('a keep that is not a whole number of 0 or more is refused', () => {
    for (const k of [-1, 1.5, '3', null]) assert.throws(() => Sync.prunable(chainOf(3), k), (e) => e.code === 'invalid-input');
  });
});

/* ------------------------------------------------------------------------------------------------
 * The generated check
 * ---------------------------------------------------------------------------------------------- */

// mulberry32: a small seeded generator, so every run of a seed makes the same history.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A second reading of the names, written from the plan's words and nothing in js/sync.js: tips are the snapshots whose id no listed
// snapshot names as a parent; "made from" walks the parent ids. On the histories the simulation makes the two readings must agree.
function reference(names) {
  const snaps = names.map(N.parseSnap).filter(Boolean);
  const named = new Set(snaps.flatMap((s) => s.parents));
  const byId = new Map(snaps.map((s) => [s.id, s]));
  const tips = snaps.filter((s) => !named.has(s.id)).sort((a, b) => a.seq - b.seq || (a.name < b.name ? -1 : 1));
  const madeFrom = (s, id) => {
    const seen = new Set(); const todo = [s];
    while (todo.length) {
      const x = todo.pop();
      if (x.id === id) return true;
      for (const p of x.parents) { const q = byId.get(p); if (q && !seen.has(p)) { seen.add(p); todo.push(q); } }
    }
    return false;
  };
  const ancestorsOf = (s) => {
    const out = new Set(); const todo = [s];
    while (todo.length) for (const p of todo.pop().parents) { const q = byId.get(p); if (q && !out.has(q.name)) { out.add(q.name); todo.push(q); } }
    return out;
  };
  return { snaps, byId, tips, madeFrom, ancestorsOf, maxSeq: snaps.reduce((m, s) => Math.max(m, s.seq), 0) };
}

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
// Every kind of answer the simulation met, so the test can show it reached each one.
const MET = new Set();
const JUNK = ['key-0001-aaaaaaa1.json', 'file-0123456789abcdef0123456789abcdef.cft', 'notes.txt', 'snap-1-broken.cft', null];

function simulate(seed, { steps = 70 } = {}) {
  const r = rng(seed);
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const used = new Set();
  const newId = () => {
    for (;;) { let s = ''; for (let i = 0; i < 8; i++) s += ID_CHARS[Math.floor(r() * 36)]; if (!used.has(s)) { used.add(s); return s; } }
  };
  let folder = [];
  const content = new Map();                  // snapshot name → the data it holds
  const devices = [];
  const log = [];
  const say = (msg) => log.push(msg);
  const fail = (msg) => assert.fail(`seed ${seed}: ${msg}\nfolder: ${JSON.stringify(folder)}\nlast steps:\n  ${log.slice(-12).join('\n  ')}`);

  const addDevice = (withData) => {
    const d = { n: devices.length, base: null, baseSeq: null, rev: withData ? 1 : 0, syncedRev: null, pending: null, pendingRev: null,
      pendingData: null, data: withData ? `d${devices.length}r1` : null };
    devices.push(d);
    say(`device ${d.n} joins ${withData ? 'with data' : 'empty'}`);
    return d;
  };
  const stateOf = (d) => ({ base: d.base, baseSeq: d.baseSeq, changed: d.rev !== d.syncedRev, pending: d.pending, localEmpty: d.data === null });
  const nameOf = (id) => folder.find((n) => N.parseSnap(n) && N.parseSnap(n).id === id);
  const ever = new Map();                     // id → every snapshot ever uploaded, listed or not
  // Ids of copies removed by something other than the engine's own cleanup: the provider lost them, or a cleanup that kept
  // fewer than KEEP_COPIES removed them (the engine never does that; the simulation does it to make the rule ask more).
  const lostByProvider = new Set();
  const upload = (name, data) => { folder.push(name); content.set(name, data); const p = N.parseSnap(name); ever.set(p.id, p); };
  const madeFromEver = (name, id) => {
    const todo = [N.parseSnap(name)]; const seen = new Set();
    while (todo.length) {
      const x = todo.pop();
      if (x.id === id) return true;
      for (const p of x.parents) if (!seen.has(p) && ever.has(p)) { seen.add(p); todo.push(ever.get(p)); }
    }
    return false;
  };
  const shuffled = (arr) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

  // Every invariant, for one device, on the folder as it is now. Returns the decision.
  function check(d) {
    const s = stateOf(d);
    const dec = Sync.decide(folder, s);
    MET.add(dec.action + (dec.reason ? ':' + dec.reason : '') + (dec.action === 'pull' && d.base && !folder.some((f) => N.parseSnap(f) && N.parseSnap(f).id === d.base) ? ':base-gone' : ''));
    const ref = reference(folder);
    const refTips = ref.tips.map((t) => t.name);
    if (JSON.stringify(Sync.tips(folder)) !== JSON.stringify(refTips)) fail(`tips ${JSON.stringify(Sync.tips(folder))} vs reference ${JSON.stringify(refTips)}`);
    // The order of the list, repeats and other files make no difference.
    const noisy = shuffled([...folder, ...folder, ...JUNK]);
    if (JSON.stringify(Sync.decide(noisy, s)) !== JSON.stringify(dec)) fail(`device ${d.n}: a shuffled list changed the answer`);
    // The shape.
    const shapes = { idle: ['action'], push: ['action', 'parents', 'seq'], pull: ['action', 'tip'], adopt: ['action', 'tip'], conflict: ['action', 'reason', 'tips'] };
    if (!shapes[dec.action] || JSON.stringify(Object.keys(dec)) !== JSON.stringify(shapes[dec.action])) fail(`device ${d.n}: shape ${JSON.stringify(dec)}`);
    if (dec.action === 'conflict' && !['both-changed', 'fork', 'unrelated', 'rolled-back', 'base-missing'].includes(dec.reason)) fail(`reason ${dec.reason}`);
    if (dec.action === 'conflict' && JSON.stringify(dec.tips) !== JSON.stringify(refTips)) fail(`device ${d.n}: a conflict names ${JSON.stringify(dec.tips)}, not the tips`);
    if (dec.action === 'push' && dec.seq !== ref.maxSeq + 1) fail(`device ${d.n}: push counter ${dec.seq}, highest listed ${ref.maxSeq}`);
    const baseListed = !!(d.base && ref.byId.has(d.base));
    const pendingListed = !!(d.pending && d.pending !== d.base && ref.byId.has(d.pending));
    // "A device whose base is the single tip and has no changes is idle."
    if (d.base && refTips.length === 1 && N.parseSnap(refTips[0]).id === d.base && !s.changed && !pendingListed && dec.action !== 'idle') {
      fail(`device ${d.n}: base is the single tip, no changes, but ${JSON.stringify(dec)}`);
    }
    if (d.base && refTips.length === 1 && N.parseSnap(refTips[0]).id === d.base && s.changed && !pendingListed
        && JSON.stringify(dec) !== JSON.stringify({ action: 'push', parents: [d.base], seq: ref.maxSeq + 1 })) {
      fail(`device ${d.n}: base is the single tip, changes, but ${JSON.stringify(dec)}`);
    }
    // "decide never returns pull when the device has local changes" (a device that has a base: one with none receives into an empty database).
    if (d.base && s.changed && dec.action === 'pull') fail(`device ${d.n}: pull with local changes`);
    if (!d.base && dec.action === 'pull' && !s.localEmpty) fail(`device ${d.n}: pull over data with no base`);
    if (dec.action === 'pull') {
      if (!refTips.includes(dec.tip) || refTips.length !== 1) fail(`device ${d.n}: pull of ${dec.tip}, which is not the single tip`);
      // "decide never returns pull of a tip that is not made from base while base is still listed."
      if (baseListed && !ref.madeFrom(N.parseSnap(dec.tip), d.base)) fail(`device ${d.n}: pull of a tip not made from its base`);
      // "decide never returns pull of a tip that does not hold the device's base", judged on the WHOLE history, every copy
      // ever uploaded included (the ones the provider lost and the ones cleanup removed): a pull of anything else replaces
      // what the device sent in its base, silently. KNOWN LIMIT, not covered here: a base the PROVIDER lost, after which the
      // other devices made more than KEEP_COPIES copies and cleanup removed every copy older than the base, looks exactly like
      // a base cleanup removed (the names are all there is to go on), and is received.
      if (d.base && !lostByProvider.has(d.base) && !madeFromEver(dec.tip, d.base)) fail(`device ${d.n}: pull of ${dec.tip}, which was never made from its base ${d.base}`);
      if (d.base && !baseListed && ref.maxSeq - d.baseSeq <= Sync.KEEP_COPIES) fail(`device ${d.n}: pull with its base missing and the newest copy within ${Sync.KEEP_COPIES}`);
    }
    if (baseListed && dec.action === 'conflict' && dec.reason === 'unrelated') fail(`device ${d.n}: "unrelated" while its base is listed`);
    if (dec.action === 'adopt' && (N.parseSnap(dec.tip).id !== d.pending || !folder.includes(dec.tip))) fail(`device ${d.n}: adopt of something not its own`);
    if (pendingListed && dec.action !== 'adopt') fail(`device ${d.n}: its pending copy is listed but ${dec.action}`);
    // Idle means the device holds exactly what its base holds: nothing was lost or left unsent.
    if (dec.action === 'idle' && d.data !== content.get(nameOf(d.base))) fail(`device ${d.n}: idle but its data differs from its base`);
    // Prunable: only with one tip, only its ancestors, only more than keep behind, oldest first.
    for (const keep of [0, 2]) {
      const pr = Sync.prunable(folder, keep);
      if (pr.length && refTips.length !== 1) fail('prunable with more than one tip');
      if (pr.length) {
        const tip = N.parseSnap(refTips[0]); const anc = ref.ancestorsOf(tip);
        for (const p of pr) if (!anc.has(p) || tip.seq - N.parseSnap(p).seq <= keep) fail(`prunable offered ${p}`);
        for (let i = 1; i < pr.length; i++) if (N.parseSnap(pr[i - 1]).seq > N.parseSnap(pr[i]).seq) fail('prunable not oldest first');
      }
    }
    return dec;
  }

  const take = (d, name) => { const s = N.parseSnap(name); d.base = s.id; d.baseSeq = s.seq; d.data = content.get(name); d.syncedRev = d.rev; };

  // A conflict settled the way section 5 says: one more copy naming every tip, holding the chosen side.
  function settle(d, dec) {
    const tips = dec.tips;
    const mine = d.data !== null && (tips.length === 0 || r() < 0.5);
    if (!mine && tips.length === 1) { take(d, tips[0]); say(`device ${d.n} settles ${dec.reason}: takes ${tips[0]}`); return; }
    const parents = tips.length ? Sync.mergeParents(folder) : ['0'];
    if (tips.length && JSON.stringify(parents) !== JSON.stringify([...new Set(tips.map((t) => N.parseSnap(t).id))])) fail('mergeParents differs from the conflict\'s tips');
    const data = mine ? d.data : content.get(pick(tips));
    const name = N.snap({ seq: Sync.nextSeq(folder), id: newId(), parents });
    upload(name, data);
    d.data = data; take(d, name); d.pending = null;
    say(`device ${d.n} settles ${dec.reason} (${mine ? 'mine' : 'theirs'}) with ${name}`);
    // "After a merge copy naming all tips, every device whose base was one of those tips and has no changes gets pull, not conflict."
    if (tips.length) {
      if (JSON.stringify(Sync.tips(folder)) !== JSON.stringify([name])) fail('a merge copy did not leave exactly one tip');
      for (const e of devices) {
        if (e === d || !e.base || !parents.includes(e.base) || e.rev !== e.syncedRev || (e.pending && e.pending !== e.base && folder.some((f) => N.parseSnap(f) && N.parseSnap(f).id === e.pending))) continue;
        const got = Sync.decide(folder, stateOf(e));
        if (JSON.stringify(got) !== JSON.stringify({ action: 'pull', tip: name })) fail(`device ${e.n} (base ${e.base}, no changes) after the merge: ${JSON.stringify(got)}`);
      }
    }
  }

  // Carries out a decision. `interrupt` makes a send stop after the upload (or before it lands) without saving the state.
  function act(d, dec, { interrupt = 0, settleChance = 0.7 } = {}) {
    switch (dec.action) {
      case 'idle': return;
      case 'push': {
        const id = newId();
        const name = N.snap({ seq: dec.seq, id, parents: dec.parents });
        if (r() < interrupt) {
          d.pending = id; d.pendingRev = d.rev; d.pendingData = d.data;
          if (r() < 0.6) upload(name, d.data);
          say(`device ${d.n} starts sending ${name} and the tab dies (${folder.includes(name) ? 'it arrived' : 'it did not arrive'})`);
          return;
        }
        upload(name, d.data);
        d.base = id; d.baseSeq = dec.seq; d.syncedRev = d.rev; d.pending = null;
        say(`device ${d.n} sends ${name}`);
        return;
      }
      case 'pull': take(d, dec.tip); say(`device ${d.n} receives ${dec.tip}`); return;
      case 'adopt': {
        if (content.get(dec.tip) !== d.pendingData) fail('the adopted copy is not what this device sent');
        const s = N.parseSnap(dec.tip);
        d.base = s.id; d.baseSeq = s.seq; d.syncedRev = d.pendingRev; d.pending = null;
        say(`device ${d.n} adopts ${dec.tip}`);
        return;
      }
      case 'conflict':
        if (r() < settleChance) settle(d, dec); else say(`device ${d.n} leaves a ${dec.reason} conflict for later`);
        return;
      default: fail('unknown action ' + dec.action);
    }
  }

  const edit = (d) => { d.rev += 1; d.data = `d${d.n}r${d.rev}`; say(`device ${d.n} edits (rev ${d.rev})`); };

  addDevice(true);
  addDevice(false);
  for (let i = 0; i < steps; i++) {
    const x = r();
    if (x < 0.25) edit(pick(devices));
    else if (x < 0.6) { const d = pick(devices); act(d, check(d), { interrupt: 0.1 }); }
    else if (x < 0.72 && devices.length >= 2) {
      // Two devices send at the same moment: both decide on the same listing, then both upload.
      const [d1, d2] = shuffled(devices).slice(0, 2);
      edit(d1); edit(d2);
      const dec1 = check(d1); const dec2 = check(d2);
      say('two devices send at the same moment');
      // Only the two sends are simultaneous; anything else the second device does, it decides on the listing as it now is.
      act(d1, dec1); act(d2, dec2.action === 'push' ? dec2 : check(d2));
    } else if (x < 0.8) {
      // Mostly the cleanup the engine does (the shared KEEP_COPIES); sometimes one that keeps less, which can only make the
      // rule ask more, never receive where it should not.
      const keep = r() < 0.6 ? undefined : Math.floor(r() * 4);
      const gone = Sync.prunable(folder, keep);
      if (keep !== undefined) for (const g of gone) lostByProvider.add(N.parseSnap(g).id);
      const tipsBefore = Sync.tips(folder);
      for (const g of gone) {
        folder = folder.filter((n) => n !== g);
        if (JSON.stringify(Sync.tips(folder)) !== JSON.stringify(tipsBefore)) fail('cleanup changed the tips partway through');
      }
      if (gone.length) say(`cleanup (keep ${keep === undefined ? Sync.KEEP_COPIES : keep}) removes ${gone.length}`);
    } else if (x < 0.83 && folder.length) {
      if (r() < 0.5) {
        // The provider loses its newest copies.
        const top = reference(folder).maxSeq;
        for (const n of folder) if (N.parseSnap(n) && N.parseSnap(n).seq === top) lostByProvider.add(N.parseSnap(n).id);
        folder = folder.filter((n) => !N.parseSnap(n) || N.parseSnap(n).seq !== top);
        say(`the provider loses every copy numbered ${top}`);
      } else {
        // The provider loses one copy, any copy (or a person deletes it in the cloud's own screen).
        const victim = pick(folder);
        lostByProvider.add(N.parseSnap(victim).id);
        folder = folder.filter((n) => n !== victim);
        say(`the provider loses ${victim}`);
      }
    } else if (x < 0.87 && devices.length < 5) addDevice(r() < 0.5);
    else if (x < 0.89) {
      // One device works alone for a while (the others are switched off): more than KEEP_COPIES copies in a row, then cleanup.
      // The devices that were away come back to a folder whose copies they synced with were cleaned up.
      const d = pick(devices);
      say(`device ${d.n} works alone for a while`);
      for (let k = 0; k < Sync.KEEP_COPIES + 3; k++) { edit(d); act(d, check(d), { settleChance: 1 }); }
      const gone = Sync.prunable(folder);
      folder = folder.filter((n) => !gone.includes(n));
      if (gone.length) say(`cleanup removes ${gone.length}`);
    }
    else { for (const d of devices) check(d); }
    for (const d of devices) check(d);
  }

  // No more edits: every device syncs, settling every conflict, until all are idle. They must all end on the same copy, holding the same data.
  for (let round = 0; round < 40; round++) {
    let busy = false;
    for (const d of devices) {
      const dec = check(d);
      if (dec.action !== 'idle') busy = true;
      act(d, dec, { settleChance: 1 });
    }
    if (!busy) break;
  }
  const finals = devices.map((d) => Sync.decide(folder, stateOf(d)).action);
  if (finals.some((a) => a !== 'idle')) fail(`did not settle: ${finals.join(', ')}`);
  const tips = Sync.tips(folder);
  if (tips.length !== 1) fail('more than one tip at the end');
  for (const d of devices) if (d.base !== N.parseSnap(tips[0]).id || d.data !== content.get(tips[0])) fail(`device ${d.n} did not end on the tip`);
  return log.length;
}

describe('generated histories (seeded)', () => {
  test('every invariant holds for every device after every step, for 400 seeds', () => {
    let steps = 0;
    for (let seed = 1; seed <= 400; seed++) steps += simulate(seed);
    assert.ok(steps > 400 * 40, 'the simulation did run');
  });

  test('longer histories, fewer seeds', () => {
    for (let seed = 1001; seed <= 1030; seed++) simulate(seed, { steps: 300 });
  });

  test('the generated histories reach every answer', () => {
    const expected = ['idle', 'push', 'pull', 'pull:base-gone', 'adopt', 'conflict:both-changed', 'conflict:fork', 'conflict:unrelated', 'conflict:rolled-back',
      'conflict:base-missing'];
    assert.deepEqual(expected.filter((k) => !MET.has(k)), []);
  });
});
