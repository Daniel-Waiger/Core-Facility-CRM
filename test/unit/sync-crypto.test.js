/* sync-crypto.test.js — device sync, phase 1: encryption and compression (js/sync.js, Sync.crypto).
 *
 * docs/plans/device-sync-architecture.md, sections 7 and 14.2. What the cloud holds is only ever sealed bytes, so these are the
 * guarantees a facility manager is promised: a wrong passphrase, a file that was altered, renamed or copied in from another vault,
 * and a file that is not ours at all are each refused, with a code the app can act on (never a raw Web Crypto exception); the keys
 * cannot be read back out of the browser; and changing the passphrase keeps every file already sealed readable.
 *
 * Node 22 has the same Web Crypto and compression streams as the browser (globalThis.crypto.subtle, CompressionStream). Every vault
 * here uses a small number of PBKDF2 rounds, so the file runs in a moment; one test checks the default of 600,000.
 */
'use strict';

const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./helpers/load-module');

loadApp(['consts', 'sync']);
const Sync = globalThis.Sync;
const C = Sync.crypto;
const FAST = { iterations: 1000 };

// Expects the promise to reject with an Error carrying exactly this code.
async function rejectsWith(promise, code, what) {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof Error, `${what || code}: an Error`);
    assert.equal(e.code, code, `${what || code}: code ${e.code} (${e.message})`);
    return true;
  });
}

function randomBytes(n) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) globalThis.crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
  return out;
}
const same = (a, b) => a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
const b64len = (s) => Buffer.from(s, 'base64').length;

let v1; let v2;
before(async () => {
  v1 = await C.createVault('correct horse battery staple', FAST);
  v2 = await C.createVault('correct horse battery staple', FAST);
});

describe('the key file', () => {
  test('has the shape section 14.2 gives, survives being written as JSON, and holds no key in the clear', async () => {
    const kf = v1.keyFile;
    assert.deepEqual(Object.keys(kf), ['kind', 'format', 'vaultId', 'kdf', 'wrapped']);
    assert.equal(kf.kind, 'core-facility-sync-key');
    assert.equal(kf.format, 1);
    assert.match(kf.vaultId, /^[0-9a-f]{32}$/);
    assert.deepEqual(Object.keys(kf.kdf), ['name', 'hash', 'iterations', 'salt']);
    assert.equal(kf.kdf.name, 'PBKDF2'); assert.equal(kf.kdf.hash, 'SHA-256'); assert.equal(kf.kdf.iterations, 1000);
    assert.equal(b64len(kf.kdf.salt), 16);
    assert.equal(b64len(kf.wrapped.iv), 12);
    assert.equal(b64len(kf.wrapped.data), 80, 'two 32-byte keys, locked, plus the 16-byte check');
    assert.notEqual(v1.keyFile.vaultId, v2.keyFile.vaultId);
    assert.notEqual(v1.keyFile.kdf.salt, v2.keyFile.kdf.salt);
    // Read back from JSON text, as from key.json in the folder, and as the text itself.
    const keys = await C.openVault(JSON.parse(JSON.stringify(kf)), 'correct horse battery staple');
    assert.equal(keys.vaultId, kf.vaultId);
    const keys2 = await C.openVault(JSON.stringify(kf), 'correct horse battery staple');
    assert.equal(keys2.vaultId, kf.vaultId);
  });

  test('600,000 rounds unless told otherwise', async () => {
    assert.equal(C.DEFAULT_ITERATIONS, 600000);
    const { keyFile } = await C.createVault('slow but sure');
    assert.equal(keyFile.kdf.iterations, 600000);
  });

  test('a wrong passphrase is wrong-passphrase, including an empty one', async () => {
    await rejectsWith(C.openVault(v1.keyFile, 'correct horse battery stapl'), 'wrong-passphrase');
    await rejectsWith(C.openVault(v1.keyFile, 'Correct horse battery staple'), 'wrong-passphrase');
    await rejectsWith(C.openVault(v1.keyFile, ''), 'wrong-passphrase');
    await rejectsWith(C.openVault(v1.keyFile, undefined), 'wrong-passphrase');
  });

  test('the same passphrase typed with a composed or a separate accent opens the same vault', async () => {
    const { keyFile, keys } = await C.createVault('café שלום', FAST);
    const again = await C.openVault(keyFile, 'café שלום');
    assert.equal(await C.fileCode(again, 'a'), await C.fileCode(keys, 'a'));
  });

  test('a key file whose vault id was swapped for another does not unlock', async () => {
    const forged = { ...v1.keyFile, vaultId: v2.keyFile.vaultId };
    await rejectsWith(C.openVault(forged, 'correct horse battery staple'), 'wrong-passphrase');
  });

  test('a key file this app did not write is bad-format, before any work', async () => {
    const kf = v1.keyFile;
    const variants = [
      null, 7, 'not json', '[]', [], {},
      { ...kf, kind: 'something-else' }, { ...kf, format: 2 }, { ...kf, vaultId: 'XYZ' }, { ...kf, vaultId: undefined },
      { ...kf, kdf: { ...kf.kdf, name: 'scrypt' } }, { ...kf, kdf: { ...kf.kdf, hash: 'SHA-1' } },
      { ...kf, kdf: { ...kf.kdf, iterations: 0 } }, { ...kf, kdf: { ...kf.kdf, iterations: 1e9 } }, { ...kf, kdf: { ...kf.kdf, iterations: '1000' } },
      { ...kf, kdf: { ...kf.kdf, salt: 'not base64!' } }, { ...kf, kdf: { ...kf.kdf, salt: 'AAAA' } }, { ...kf, kdf: null },
      { ...kf, wrapped: { ...kf.wrapped, iv: 'AAAA' } }, { ...kf, wrapped: { ...kf.wrapped, data: kf.wrapped.data.slice(0, 40) } },
      { ...kf, wrapped: { iv: kf.wrapped.iv } }, { ...kf, wrapped: 'x' },
    ];
    for (const v of variants) await rejectsWith(C.openVault(v, 'correct horse battery staple'), 'bad-format', JSON.stringify(v));
  });

  test('a new passphrase must be text with something in it', async () => {
    for (const p of ['', null, undefined, 42, {}]) await rejectsWith(C.createVault(p, FAST), 'invalid-passphrase', String(p));
    for (const it of [0, -1, 1.5, '1000', 1e9]) await rejectsWith(C.createVault('pw', { iterations: it }), 'invalid-input', String(it));
  });
});

describe('the keys stay in the browser', () => {
  test('both keys are non-extractable after create and after open, and exporting them is refused', async () => {
    const opened = await C.openVault(v1.keyFile, 'correct horse battery staple');
    for (const keys of [v1.keys, opened]) {
      assert.deepEqual(Object.keys(keys), ['vaultId', 'enc', 'mac']);
      assert.ok(Object.isFrozen(keys));
      assert.equal(keys.enc.extractable, false);
      assert.equal(keys.mac.extractable, false);
      assert.equal(keys.enc.algorithm.name, 'AES-GCM');
      assert.equal(keys.enc.algorithm.length, 256);
      assert.equal(keys.mac.algorithm.name, 'HMAC');
      assert.equal(keys.mac.algorithm.hash.name, 'SHA-256');
      for (const k of [keys.enc, keys.mac]) {
        for (const format of ['raw', 'jwk']) await assert.rejects(globalThis.crypto.subtle.exportKey(format, k));
      }
    }
  });
});

describe('seal and open', () => {
  const header = { format: 1, app: '1.16.2', device: { id: 'dev12345', name: 'Lab PC מעבדה' }, at: '2026-12-07T10:00:00.000Z', gzip: true, uploads: ['a', 'b'] };

  test('round trips: an empty payload, one byte, and a few megabytes, with the header as it was', async () => {
    for (const payload of [new Uint8Array(0), new Uint8Array([0x7f]), randomBytes(3 * 1024 * 1024 + 7)]) {
      const sealed = await C.seal(v1.keys, 'snap-0000000001-aaaaaaa1.p-0.cft', header, payload);
      assert.ok(sealed instanceof Uint8Array);
      assert.equal(sealed.length, 4 + 12 + 4 + Buffer.byteLength(JSON.stringify(header)) + payload.length + 16, 'magic, starting value, length, header, payload, check');
      assert.deepEqual([...sealed.subarray(0, 4)], [0x43, 0x46, 0x54, 0x31], 'starts with CFT1');
      const got = await C.open(v1.keys, 'snap-0000000001-aaaaaaa1.p-0.cft', sealed);
      assert.deepEqual(got.header, header);
      assert.ok(got.payload instanceof Uint8Array);
      assert.ok(same(got.payload, payload), `payload of ${payload.length} bytes`);
    }
  });

  test('accepts an ArrayBuffer and a view into a larger buffer, for the payload and for the sealed bytes', async () => {
    const big = randomBytes(100);
    const view = big.subarray(10, 60);
    const sealed = await C.seal(v1.keys, 'n', {}, view);
    assert.ok(same((await C.open(v1.keys, 'n', sealed.buffer)).payload, view));
    const padded = new Uint8Array(sealed.length + 20); padded.set(sealed, 10);
    assert.ok(same((await C.open(v1.keys, 'n', padded.subarray(10, 10 + sealed.length))).payload, view));
    const sealed2 = await C.seal(v1.keys, 'n', {}, view.slice().buffer);
    assert.ok(same((await C.open(v1.keys, 'n', new DataView(sealed2.buffer))).payload, view));
  });

  test('the keys from openVault open what createVault\'s keys sealed, and the other way round', async () => {
    const opened = await C.openVault(v1.keyFile, 'correct horse battery staple');
    const a = await C.seal(v1.keys, 'x', { n: 1 }, new Uint8Array([1, 2, 3]));
    const b = await C.seal(opened, 'x', { n: 2 }, new Uint8Array([4, 5, 6]));
    assert.deepEqual((await C.open(opened, 'x', a)).header, { n: 1 });
    assert.deepEqual((await C.open(v1.keys, 'x', b)).header, { n: 2 });
  });

  test('a fresh random starting value for every object: 500 seals of the same thing never repeat one', async () => {
    const ivs = new Set(); const bodies = new Set();
    const payload = new Uint8Array(32);
    for (let i = 0; i < 500; i++) {
      const s = await C.seal(v1.keys, 'same-name', { same: true }, payload);
      ivs.add(Buffer.from(s.subarray(4, 16)).toString('hex'));
      bodies.add(Buffer.from(s.subarray(16)).toString('hex'));
    }
    assert.equal(ivs.size, 500);
    assert.equal(bodies.size, 500);
  });

  test('every altered byte, a cut end and an added byte are tampered', async () => {
    const name = 'snap-0000000002-bbbbbbb2.p-aaaaaaa1.cft';
    const sealed = await C.seal(v1.keys, name, { a: 1 }, new Uint8Array([9, 8, 7, 6, 5]));
    for (let i = 4; i < sealed.length; i++) {
      for (const bit of [0x01, 0x80]) {
        const bad = sealed.slice(); bad[i] ^= bit;
        await rejectsWith(C.open(v1.keys, name, bad), 'tampered', `byte ${i} bit ${bit}`);
      }
    }
    await rejectsWith(C.open(v1.keys, name, sealed.slice(0, sealed.length - 1)), 'tampered', 'one byte cut from the end');
    await rejectsWith(C.open(v1.keys, name, sealed.slice(0, 32)), 'tampered', 'cut to the shortest possible length');
    const longer = new Uint8Array(sealed.length + 1); longer.set(sealed);
    await rejectsWith(C.open(v1.keys, name, longer), 'tampered', 'one byte added');
  });

  test('opened under another name, or with another vault\'s keys, it is tampered', async () => {
    const name = 'snap-0000000002-bbbbbbb2.p-aaaaaaa1.cft';
    const sealed = await C.seal(v1.keys, name, {}, new Uint8Array([1]));
    for (const other of ['snap-0000000002-bbbbbbb2.p-ccccccc3.cft', 'snap-0000000003-bbbbbbb2.p-aaaaaaa1.cft', name + ' ', name.toUpperCase(), 'x']) {
      await rejectsWith(C.open(v1.keys, other, sealed), 'tampered', other);
    }
    await rejectsWith(C.open(v2.keys, name, sealed), 'tampered', 'another vault, the same passphrase');
    // The right key under another vault's id is still refused: the vault id is part of what the check covers.
    await rejectsWith(C.open(Object.freeze({ ...v1.keys, vaultId: v2.keys.vaultId }), name, sealed), 'tampered', 'another vault id');
  });

  test('two vaults never open each other\'s objects', async () => {
    const a = await C.seal(v1.keys, 'n', {}, new Uint8Array([1]));
    const b = await C.seal(v2.keys, 'n', {}, new Uint8Array([1]));
    await rejectsWith(C.open(v2.keys, 'n', a), 'tampered');
    await rejectsWith(C.open(v1.keys, 'n', b), 'tampered');
  });

  test('bytes that are not ours, or cut too short to be ours, are bad-format', async () => {
    const sealed = await C.seal(v1.keys, 'n', {}, new Uint8Array(0));
    assert.equal(sealed.length, 4 + 12 + 4 + 2 + 16);
    const tries = [
      new Uint8Array(0), sealed.slice(0, 3), sealed.slice(0, 4), sealed.slice(0, 16), sealed.slice(0, 31),
      new TextEncoder().encode('SQLite format 3\u0000 and then a lot more bytes than that'), randomBytes(500),
      (() => { const x = sealed.slice(); x[0] = 0x63; return x; })(), (() => { const x = sealed.slice(); x[3] = 0x32; return x; })(),
      'CFT1 as text', null, undefined, [1, 2, 3], {},
    ];
    for (const t of tries) await rejectsWith(C.open(v1.keys, 'n', t), 'bad-format', String(t && t.length));
  });

  test('what seal and open are given is checked, and refused with invalid-input', async () => {
    await rejectsWith(C.seal(v1.keys, 'n', null, new Uint8Array(0)), 'invalid-input', 'header null');
    await rejectsWith(C.seal(v1.keys, 'n', [1], new Uint8Array(0)), 'invalid-input', 'header a list');
    const loop = {}; loop.self = loop;
    await rejectsWith(C.seal(v1.keys, 'n', loop, new Uint8Array(0)), 'invalid-input', 'header that loops');
    await rejectsWith(C.seal(v1.keys, 'n', {}, 'text'), 'invalid-input', 'payload text');
    await rejectsWith(C.seal(v1.keys, '', {}, new Uint8Array(0)), 'invalid-input', 'no name');
    await rejectsWith(C.seal({ vaultId: v1.keys.vaultId }, 'n', {}, new Uint8Array(0)), 'invalid-input', 'no keys');
    await rejectsWith(C.seal(null, 'n', {}, new Uint8Array(0)), 'invalid-input', 'keys null');
    await rejectsWith(C.open(v1.keys, null, new Uint8Array(40)), 'invalid-input', 'open without a name');
    await rejectsWith(C.fileCode(v1.keys, 42), 'invalid-input', 'a storage key that is not text');
  });
});

describe('changing the passphrase', () => {
  test('the same vault and the same keys: an object sealed before the change opens with keys obtained after it', async () => {
    const { keyFile, keys } = await C.createVault('old phrase', FAST);
    const before = await C.seal(keys, 'snap-0000000001-aaaaaaa1.p-0.cft', { v: 'before' }, new Uint8Array([1, 2, 3]));
    const codeBefore = await C.fileCode(keys, 'uploads/7/plan.pdf');

    const changed = await C.changePassphrase(keyFile, 'old phrase', 'new phrase');
    assert.equal(changed.vaultId, keyFile.vaultId);
    assert.notEqual(changed.kdf.salt, keyFile.kdf.salt, 'a fresh salt');
    assert.notEqual(changed.wrapped.data, keyFile.wrapped.data);
    assert.equal(changed.kdf.iterations, 1000, 'the old file\'s number of rounds unless told otherwise');

    const after = await C.openVault(changed, 'new phrase');
    assert.deepEqual((await C.open(after, 'snap-0000000001-aaaaaaa1.p-0.cft', before)).header, { v: 'before' });
    assert.equal(await C.fileCode(after, 'uploads/7/plan.pdf'), codeBefore, 'attachment codes do not move, so nothing is uploaded again');
    const sealedAfter = await C.seal(after, 'm', {}, new Uint8Array([4]));
    assert.ok(same((await C.open(keys, 'm', sealedAfter)).payload, new Uint8Array([4])));

    await rejectsWith(C.openVault(changed, 'old phrase'), 'wrong-passphrase', 'the old passphrase no longer opens the new key file');
    assert.equal((await C.openVault(keyFile, 'old phrase')).vaultId, keyFile.vaultId, 'the old key file itself is unchanged');
    const more = await C.changePassphrase(changed, 'new phrase', 'newer phrase', { iterations: 2000 });
    assert.equal(more.kdf.iterations, 2000);
    assert.equal((await C.openVault(more, 'newer phrase')).vaultId, keyFile.vaultId);
  });

  test('a wrong old passphrase, an unusable new one and a damaged key file are refused', async () => {
    await rejectsWith(C.changePassphrase(v1.keyFile, 'nope', 'new'), 'wrong-passphrase');
    await rejectsWith(C.changePassphrase(v1.keyFile, 'correct horse battery staple', ''), 'invalid-passphrase');
    await rejectsWith(C.changePassphrase({ ...v1.keyFile, format: 9 }, 'correct horse battery staple', 'new'), 'bad-format');
  });
});

describe('attachment codes', () => {
  test('32 lowercase hex characters, the same for the same key in one vault, different across vaults and keys', async () => {
    const k = 'uploads/12/Confocal images (final).zip';
    const a = await C.fileCode(v1.keys, k);
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.equal(await C.fileCode(v1.keys, k), a);
    assert.equal(await C.fileCode(await C.openVault(v1.keyFile, 'correct horse battery staple'), k), a, 'and on another device of the same vault');
    assert.notEqual(await C.fileCode(v2.keys, k), a);
    assert.notEqual(await C.fileCode(v1.keys, k + ' '), a);
    assert.match(await C.fileCode(v1.keys, ''), /^[0-9a-f]{32}$/);
    assert.ok(Sync.names.parseFile(Sync.names.file(a)));
    const codes = new Set();
    for (let i = 0; i < 200; i++) codes.add(await C.fileCode(v1.keys, 'uploads/' + i));
    assert.equal(codes.size, 200);
  });
});

describe('the layout, read independently of js/sync.js', () => {
  // The keys cannot be read out of the browser, so this test unlocks the key file itself, with Node's Web Crypto and nothing but the
  // layout section 14.2 and js/sync.js's comments describe: PBKDF2-SHA-256 of the passphrase → AES-256-GCM over 64 bytes (the file
  // key, then the code key), associated data "core-facility-sync-key/1/<vaultId>". Then it opens a sealed object and makes an
  // attachment code by hand. If the layout ever changed without the plan, devices on two versions could not read each other.
  test('the key file, a sealed object and an attachment code are exactly as documented', async () => {
    const subtle = globalThis.crypto.subtle;
    const enc = (s) => new TextEncoder().encode(s);
    const { keyFile, keys } = await C.createVault('layout check', FAST);
    const material = await subtle.importKey('raw', enc('layout check'), 'PBKDF2', false, ['deriveKey']);
    const lock = await subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: Buffer.from(keyFile.kdf.salt, 'base64'), iterations: keyFile.kdf.iterations },
      material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const raw = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(keyFile.wrapped.iv, 'base64'), additionalData: enc('core-facility-sync-key/1/' + keyFile.vaultId) },
      lock, Buffer.from(keyFile.wrapped.data, 'base64')));
    assert.equal(raw.length, 64);
    const fileKey = await subtle.importKey('raw', raw.slice(0, 32), 'AES-GCM', false, ['decrypt']);
    const codeKey = await subtle.importKey('raw', raw.slice(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

    const name = 'snap-0000000004-ddddddd4.p-ccccccc3.cft';
    const sealed = await C.seal(keys, name, { hello: '\u05e9\u05dc\u05d5\u05dd' }, new Uint8Array([10, 20, 30]));
    const plain = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: sealed.slice(4, 16), additionalData: enc(keyFile.vaultId + '/' + name) }, fileKey, sealed.slice(16)));
    const len = new DataView(plain.buffer).getUint32(0, false);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(plain.subarray(4, 4 + len))), { hello: '\u05e9\u05dc\u05d5\u05dd' });
    assert.deepEqual([...plain.subarray(4 + len)], [10, 20, 30]);

    const sig = new Uint8Array(await subtle.sign('HMAC', codeKey, enc('uploads/3/a.pdf')));
    assert.equal(await C.fileCode(keys, 'uploads/3/a.pdf'), Buffer.from(sig.subarray(0, 16)).toString('hex'));
  });
});

describe('compression', () => {
  test('gzip round trips byte for byte: empty, one byte, random megabytes, and text that shrinks', async () => {
    const text = new TextEncoder().encode('Confocal booking, Lab of Cell Biology, 2026-12-07 09:00-11:00\n'.repeat(80000));
    for (const b of [new Uint8Array(0), new Uint8Array([0]), randomBytes(2 * 1024 * 1024 + 3), text]) {
      const z = await C.compress(b);
      assert.ok(z instanceof Uint8Array);
      assert.deepEqual([...z.subarray(0, 2)], [0x1f, 0x8b], 'a gzip stream');
      const back = await C.decompress(z);
      assert.ok(same(back, b), `${b.length} bytes`);
    }
    assert.ok((await C.compress(text)).length < text.length / 20);
    assert.ok(same(await C.decompress((await C.compress(text.buffer))), text), 'an ArrayBuffer is taken too');
  });

  test('compressed, then sealed, then opened, then decompressed: the same bytes', async () => {
    const db = randomBytes(300000);
    const z = await C.compress(db);
    const sealed = await C.seal(v1.keys, 'snap', { gzip: true }, z);
    const { header, payload } = await C.open(v1.keys, 'snap', sealed);
    assert.equal(header.gzip, true);
    assert.ok(same(await C.decompress(payload), db));
  });

  test('damaged compressed data is bad-format; something that is not bytes is invalid-input', async () => {
    await rejectsWith(C.decompress(new TextEncoder().encode('not gzip at all')), 'bad-format');
    const z = await C.compress(randomBytes(5000));
    await rejectsWith(C.decompress(z.slice(0, z.length - 10)), 'bad-format', 'cut short');
    await rejectsWith(C.compress('text'), 'invalid-input');
    await rejectsWith(C.decompress(null), 'invalid-input');
  });

  test('where the browser has no compression stream, compress returns null and decompress says unsupported', async () => {
    const saved = { c: globalThis.CompressionStream, d: globalThis.DecompressionStream };
    try {
      delete globalThis.CompressionStream; delete globalThis.DecompressionStream;
      globalThis.CompressionStream = undefined; globalThis.DecompressionStream = undefined;
      assert.equal(await C.compress(new Uint8Array([1, 2, 3])), null);
      await rejectsWith(C.decompress(new Uint8Array([0x1f, 0x8b])), 'unsupported');
    } finally {
      globalThis.CompressionStream = saved.c; globalThis.DecompressionStream = saved.d;
    }
    assert.ok(await C.compress(new Uint8Array([1])) instanceof Uint8Array, 'restored');
  });
});

describe('a browser without Web Crypto', () => {
  test('every operation says unsupported, with a code, and available() says false', async () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    if (!desc || !desc.configurable) return;   // this Node does not let the test take Web Crypto away
    assert.equal(C.available(), true);
    try {
      Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues: desc.get ? desc.get.call(globalThis).getRandomValues.bind(desc.get.call(globalThis)) : undefined }, configurable: true, writable: true });
      assert.equal(C.available(), false);
      await rejectsWith(C.createVault('pw', FAST), 'unsupported');
      await rejectsWith(C.openVault(v1.keyFile, 'pw'), 'unsupported');
      await rejectsWith(C.seal(v1.keys, 'n', {}, new Uint8Array(0)), 'unsupported');
      await rejectsWith(C.open(v1.keys, 'n', new Uint8Array(40)), 'unsupported');
      await rejectsWith(C.fileCode(v1.keys, 'k'), 'unsupported');
    } finally {
      Object.defineProperty(globalThis, 'crypto', desc);
    }
    assert.equal(C.available(), true);
  });
});
