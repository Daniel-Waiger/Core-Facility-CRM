/* sync-names.test.js — device sync, phase 1: the names in the cloud folder (js/sync.js, Sync.names).
 *
 * docs/plans/device-sync-architecture.md, section 14.1. A name is the only thing the cloud provider sees about a copy, and the
 * decision rule reads nothing else, so building one and reading it back must agree exactly, and a name of any other shape (another
 * file, a damaged or forged name, something that is not text at all) must read as "not ours" and never throw.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./helpers/load-module');

loadApp(['consts', 'sync']);
const Sync = globalThis.Sync;
const N = Sync.names;

describe('snapshot names', () => {
  test('build and read back, including a first copy and a copy with two parents', () => {
    const first = N.snap({ seq: 1, id: 'k3f9x2ab', parents: ['0'] });
    assert.equal(first, 'snap-0000000001-k3f9x2ab.p-0.cft');
    assert.deepEqual(N.parseSnap(first), { name: first, seq: 1, id: 'k3f9x2ab', parents: ['0'] });
    const merge = N.snap({ seq: 7, id: 'k3f9x2ab', parents: ['m1q8zz0c', 'a7d2k9pp'] });
    assert.equal(merge, 'snap-0000000007-k3f9x2ab.p-m1q8zz0c+a7d2k9pp.cft', 'the example in section 14.1');
    assert.deepEqual(N.parseSnap(merge), { name: merge, seq: 7, id: 'k3f9x2ab', parents: ['m1q8zz0c', 'a7d2k9pp'] });
    const big = N.snap({ seq: 9999999999, id: '00000000', parents: ['zzzzzzzz'] });
    assert.equal(N.parseSnap(big).seq, 9999999999);
  });

  test('a name of any other shape is not a snapshot name, and reading one never throws', () => {
    const bad = [
      'snap-1-k3f9x2ab.p-0.cft', 'snap-00000000001-k3f9x2ab.p-0.cft', 'snap-0000000001-K3F9X2AB.p-0.cft',
      'snap-0000000001-k3f9x2a.p-0.cft', 'snap-0000000001-k3f9x2ab.p-.cft', 'snap-0000000001-k3f9x2ab.p-0.cft ',
      ' snap-0000000001-k3f9x2ab.p-0.cft', 'snap-0000000001-k3f9x2ab.p-0.CFT', 'snap-0000000001-k3f9x2ab.p-0+m1q8zz0c.cft',
      'snap-0000000001-k3f9x2ab.p-m1q8zz0c+0.cft', 'snap-0000000002-k3f9x2ab.p-m1q8zz0c+m1q8zz0c.cft',
      'snap-0000000002-k3f9x2ab.p-k3f9x2ab.cft', 'snap-0000000002-k3f9x2ab.p-m1q8zz0c+.cft', 'snap-0000000002-k3f9x2ab.p-m1q8zz0c.cft\n',
      'snap-000000000a-k3f9x2ab.p-0.cft', 'snap-0000000001-k3f9x2ab.p-00.cft', 'snap-０000000001-k3f9x2ab.p-0.cft',
      'key-0001-k3f9x2ab.json', 'file-0123456789abcdef0123456789abcdef.cft', 'notes.txt', '', '.cft',
      null, undefined, 42, {}, [], Symbol('x'), () => 'snap-0000000001-k3f9x2ab.p-0.cft',
    ];
    for (const b of bad) assert.equal(N.parseSnap(b), null, String(typeof b === 'symbol' ? 'symbol' : b));
  });

  test('building a name that could not be read back is refused with invalid-input', () => {
    const tries = [
      { seq: -1, id: 'k3f9x2ab', parents: ['0'] }, { seq: 1.5, id: 'k3f9x2ab', parents: ['0'] }, { seq: 1e10, id: 'k3f9x2ab', parents: ['0'] },
      { seq: '1', id: 'k3f9x2ab', parents: ['0'] }, { seq: 1, id: 'K3F9X2AB', parents: ['0'] }, { seq: 1, id: 'short', parents: ['0'] },
      { seq: 1, id: 'k3f9x2ab', parents: [] }, { seq: 1, id: 'k3f9x2ab', parents: ['0', 'm1q8zz0c'] }, { seq: 1, id: 'k3f9x2ab', parents: ['k3f9x2ab'] },
      { seq: 1, id: 'k3f9x2ab', parents: ['m1q8zz0c', 'm1q8zz0c'] }, { seq: 1, id: 'k3f9x2ab', parents: 'm1q8zz0c' }, {},
    ];
    for (const t of tries) assert.throws(() => N.snap(t), (e) => e.code === 'invalid-input', JSON.stringify(t));
  });
});

describe('key file and attachment names', () => {
  test('key-<n>-<id>.json builds and reads back; the one in force is the highest n, then the larger id', () => {
    assert.equal(N.key(3, 'k3f9x2ab'), 'key-0003-k3f9x2ab.json');
    assert.deepEqual(N.parseKey('key-0003-k3f9x2ab.json'), { name: 'key-0003-k3f9x2ab.json', n: 3, id: 'k3f9x2ab' });
    for (const b of ['key-3-k3f9x2ab.json', 'key-0003-k3f9x2ab.JSON', 'key.json', 'snap-0000000001-k3f9x2ab.p-0.cft', null, 7]) assert.equal(N.parseKey(b), null);
    assert.throws(() => N.key(10000, 'k3f9x2ab'), (e) => e.code === 'invalid-input');
    assert.throws(() => N.key(1, 'nope'), (e) => e.code === 'invalid-input');
    const list = ['key-0002-zzzzzzzz.json', 'key-0003-aaaaaaaa.json', 'key-0003-bbbbbbbb.json', 'snap-0000000009-k3f9x2ab.p-0.cft', 'key-9-zzzzzzzz.json', null];
    assert.equal(N.currentKey(list), 'key-0003-bbbbbbbb.json');
    assert.equal(N.currentKey(list.slice().reverse()), 'key-0003-bbbbbbbb.json', 'the order of the list makes no difference');
    assert.equal(N.currentKey(['notes.txt']), null);
    assert.equal(N.currentKey('not a list'), null);
  });

  test('file-<code>.cft takes exactly 32 lowercase hex characters', () => {
    const code = '0123456789abcdef0123456789abcdef';
    assert.equal(N.file(code), 'file-' + code + '.cft');
    assert.deepEqual(N.parseFile('file-' + code + '.cft'), { name: 'file-' + code + '.cft', code });
    for (const b of [code.toUpperCase(), code.slice(1), code + '0', 'g' + code.slice(1), 7]) assert.throws(() => N.file(b), (e) => e.code === 'invalid-input');
    assert.equal(N.parseFile('file-' + code.toUpperCase() + '.cft'), null);
    assert.equal(N.parseFile(undefined), null);
  });
});

describe('new ids', () => {
  test('8 characters of a-z and 0-9, every character in use, and no repeats in a few thousand', () => {
    const seen = new Set();
    const chars = new Set();
    for (let i = 0; i < 5000; i++) {
      const id = N.newId();
      assert.match(id, /^[a-z0-9]{8}$/);
      seen.add(id);
      for (const c of id) chars.add(c);
    }
    assert.equal(seen.size, 5000);
    assert.equal(chars.size, 36);
    // A new id always makes a valid name.
    assert.ok(N.parseSnap(N.snap({ seq: 1, id: N.newId(), parents: ['0'] })));
  });
});

describe('loading', () => {
  test('the file attaches window.Sync, never touches the page, and its pure part reads no clock, randomness or storage', () => {
    const src = require('node:fs').readFileSync(require('./helpers/load-module').sourcePath('sync'), 'utf8');
    // The whole file, the engine of phase 3 included: sync never touches the page (plan, section 3).
    for (const word of ['document.', 'innerHTML', 'localStorage', 'sessionStorage', 'UI.toast']) {
      assert.ok(!src.includes(word), `js/sync.js mentions ${word}`);
    }
    // Everything above the engine's section: names, the decision rule, cleanup, encryption. Randomness only through Web Crypto.
    const marker = src.indexOf('The engine (phase 3');
    assert.ok(marker > 0, 'js/sync.js keeps the engine in its own section, after the pure parts');
    const pure = src.slice(0, marker);
    for (const word of ['indexedDB', 'DB.', 'Date.now', 'new Date', 'Math.random', 'setTimeout', 'setInterval', 'fetch(']) {
      assert.ok(!pure.includes(word), `the pure part of js/sync.js mentions ${word}`);
    }
    assert.equal(typeof Sync.decide, 'function');
    assert.equal(typeof Sync.crypto.seal, 'function');
  });
});
