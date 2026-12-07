/* sync.js — device sync between a facility's own devices (window.Sync).
 *
 * The plan is docs/plans/device-sync-architecture.md; its section 14 ("Build contract") is the
 * specification of everything here. The whole database travels as ONE encrypted file through a
 * folder in the owner's own cloud storage. No file there is ever overwritten: every upload has a
 * new name, and the names alone say which copy each one was made from.
 *
 * PHASE 1 (this file today) holds only the parts that are pure: they read their arguments and
 * return an answer, and touch nothing else.
 *   • Names in the cloud folder: build and read them (Sync.names).
 *   • The decision rule: given the list of names and what this device remembers, say what to do
 *     next (Sync.decide), which copies a conflict's settling copy names (Sync.mergeParents), and
 *     which old copies may be removed (Sync.prunable).
 *   • Encryption and compression (Sync.crypto), with the browser's own Web Crypto only.
 * There is no engine loop, no adapter (cloud provider) registry, no database access and no page
 * access here: phase 3 adds the engine to this same file, in its own section at the end. Nothing
 * runs at load time apart from defining functions and constants, so the file loads under Node
 * (test/unit/helpers/load-module.js) exactly as it does in the browser.
 *
 * Every error this file throws carries a `code` (see "Errors" below), so a caller never has to
 * read a message or guess at a raw exception from Web Crypto.
 */
(function (global) {
  'use strict';

  /* ================================================================================================
   * Errors
   * ============================================================================================== */

  // Codes a caller can act on:
  //   wrong-passphrase   the passphrase does not unlock this key file
  //   bad-format         not a file this app wrote (garbage, cut short, an unknown layout)
  //   tampered           the file was altered, sealed with other keys, or is being opened under a
  //                      name or in a vault it was not sealed for
  //   invalid-passphrase a new passphrase that cannot be used (not text, or empty)
  //   invalid-input      a caller passed something of the wrong kind (a programming mistake)
  //   unsupported        this browser lacks Web Crypto or the compression streams
  //   crypto-failed      Web Crypto refused an operation for a reason none of the above explains
  //   compress-failed    the browser's compression stream failed on bytes it was given
  // The raw exception is never attached: its text differs between browsers and says nothing a
  // person could act on.
  function syncError(code, message) {
    const e = new Error(message);
    e.code = code;
    return e;
  }

  const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

  /* ================================================================================================
   * Names in the cloud folder (section 14.1)
   * ============================================================================================== */

  // A snapshot: snap-<seq>-<id>.p-<parents>.cft
  //   <seq>     10 digits, zero-padded: a counter that orders the list (never needed for correctness)
  //   <id>      8 characters a-z / 0-9, chosen at random by the device that made the copy
  //   <parents> the id of the copy this one was made from; a copy that settles a conflict names
  //             two or more, joined by "+"; the very first copy names the single parent "0"
  const ID_RE = /^[a-z0-9]{8}$/;
  const SNAP_RE = /^snap-(\d{10})-([a-z0-9]{8})\.p-(0|[a-z0-9]{8}(?:\+[a-z0-9]{8})*)\.cft$/;
  const KEY_RE = /^key-(\d{4})-([a-z0-9]{8})\.json$/;
  const FILE_RE = /^file-([0-9a-f]{32})\.cft$/;
  const MAX_SEQ = 9999999999;
  const MAX_KEY_N = 9999;
  const ROOT_PARENT = '0';

  const pad = (n, width) => String(n).padStart(width, '0');
  const isSeq = (n) => Number.isInteger(n) && n >= 0 && n <= MAX_SEQ;

  // Checks a list of parents: either exactly ["0"] (a first copy) or one or more distinct ids,
  // none of them the copy's own id. Returns the list or null.
  function validParents(parents, ownId) {
    if (!Array.isArray(parents) || parents.length === 0) return null;
    if (parents.length === 1 && parents[0] === ROOT_PARENT) return parents.slice();
    if (!parents.every((p) => typeof p === 'string' && ID_RE.test(p))) return null;
    if (new Set(parents).size !== parents.length) return null;
    if (parents.includes(ownId)) return null;
    return parents.slice();
  }

  function snap({ seq, id, parents } = {}) {
    if (!isSeq(seq)) throw syncError('invalid-input', 'A snapshot counter must be a whole number from 0 to 9999999999.');
    if (typeof id !== 'string' || !ID_RE.test(id)) throw syncError('invalid-input', 'A snapshot id must be 8 characters a-z or 0-9.');
    const ps = validParents(parents, id);
    if (!ps) throw syncError('invalid-input', 'A snapshot names either the single parent "0" or one or more other snapshot ids, each once.');
    return 'snap-' + pad(seq, 10) + '-' + id + '.p-' + ps.join('+') + '.cft';
  }

  // Reads a snapshot name. Anything that is not exactly the shape above, including a name that
  // repeats a parent or names itself as its own parent, is not a snapshot name: null, never a throw.
  function parseSnap(name) {
    if (typeof name !== 'string') return null;
    const m = SNAP_RE.exec(name);
    if (!m) return null;
    const id = m[2];
    const parents = validParents(m[3].split('+'), id);
    if (!parents) return null;
    return { name, seq: Number(m[1]), id, parents };
  }

  function key(n, id) {
    if (!Number.isInteger(n) || n < 0 || n > MAX_KEY_N) throw syncError('invalid-input', 'A key file number must be a whole number from 0 to 9999.');
    if (typeof id !== 'string' || !ID_RE.test(id)) throw syncError('invalid-input', 'A key file id must be 8 characters a-z or 0-9.');
    return 'key-' + pad(n, 4) + '-' + id + '.json';
  }

  function parseKey(name) {
    if (typeof name !== 'string') return null;
    const m = KEY_RE.exec(name);
    return m ? { name, n: Number(m[1]), id: m[2] } : null;
  }

  // The key file in force: the highest <n>; between two with the same <n>, the larger <id>
  // (compared as text). Null when the list holds no key file.
  function currentKey(names) {
    let best = null;
    for (const name of Array.isArray(names) ? names : []) {
      const k = parseKey(name);
      if (k && (!best || k.n > best.n || (k.n === best.n && k.id > best.id))) best = k;
    }
    return best ? best.name : null;
  }

  function file(code) {
    if (typeof code !== 'string' || !/^[0-9a-f]{32}$/.test(code)) throw syncError('invalid-input', 'An attachment code is 32 lowercase hex characters.');
    return 'file-' + code + '.cft';
  }

  function parseFile(name) {
    if (typeof name !== 'string') return null;
    const m = FILE_RE.exec(name);
    return m ? { name, code: m[1] } : null;
  }

  // A new random id: 8 characters, each one of the 36 letters and digits with equal chance.
  // A random byte has 256 values; 252 is the largest multiple of 36 below that, so a byte of 252 or
  // more is thrown away and another drawn (otherwise the first four characters would come up a
  // little more often than the rest).
  const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
  function newId() {
    needRandom();
    let out = '';
    while (out.length < 8) {
      for (const b of global.crypto.getRandomValues(new Uint8Array(16))) {
        if (b < 252 && out.length < 8) out += ID_CHARS[b % 36];
      }
    }
    return out;
  }

  const names = Object.freeze({ snap, parseSnap, key, parseKey, currentKey, file, parseFile, newId });

  /* ================================================================================================
   * The history: which copy was made from which
   * ============================================================================================== */

  // Turns a list of names (whatever the folder holds) into the history of snapshots.
  //
  // In: the names as the cloud listed them, in any order, possibly with other files and junk.
  // Out: the snapshots once each, sorted by counter (then name), plus
  //   byId      id → the snapshot(s) with that id (two only if random ids ever collided)
  //   parentsOf snapshot name → the listed snapshots it was made from
  //   tips      the snapshots that no listed snapshot was made from: the newest copies
  //   maxSeq    the highest counter listed (0 when there is none)
  //
  // A parent whose id is not listed (cleaned up long ago) is simply a dead end. A copy is only
  // ever made from copies that were already listed, and its counter is one more than the highest
  // listed, so a real parent always has a LOWER counter than its child. A "parent" link to a copy
  // with the same or a higher counter can therefore only come from a damaged or forged name, and is
  // ignored: that rule also makes it impossible for the history to loop back on itself, so every
  // walk below ends, and a non-empty folder always has at least one tip.
  function history(list) {
    if (!Array.isArray(list)) throw syncError('invalid-input', 'The list of names must be an array.');
    const seen = new Set();
    const snaps = [];
    for (const name of list) {
      if (seen.has(name)) continue;
      const s = parseSnap(name);
      if (!s) continue;
      seen.add(name);
      snaps.push(s);
    }
    snaps.sort((a, b) => a.seq - b.seq || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const byId = new Map();
    for (const s of snaps) {
      if (!byId.has(s.id)) byId.set(s.id, []);
      byId.get(s.id).push(s);
    }
    const parentsOf = new Map();
    const isParent = new Set();
    for (const s of snaps) {
      const ps = [];
      for (const pid of s.parents) {
        for (const p of byId.get(pid) || []) {
          if (p.seq < s.seq) { ps.push(p); isParent.add(p.name); }
        }
      }
      parentsOf.set(s.name, ps);
    }
    const tips = snaps.filter((s) => !isParent.has(s.name));
    const maxSeq = snaps.length ? snaps[snaps.length - 1].seq : 0;
    return { snaps, byId, parentsOf, tips, maxSeq };
  }

  // Every copy a snapshot was made from, directly or through a chain.
  //
  // In: the history and one snapshot. Out: its ancestors (not itself), as a map of name → snapshot.
  // How: start at the snapshot, read the parents in its name, step to each, and repeat until there
  // is nowhere left to go. A copy that settled a conflict has two or more parents, and every one of
  // them is followed. Each copy is visited once, however many routes lead to it.
  function ancestors(h, start) {
    const found = new Map();
    const todo = [start];
    while (todo.length) {
      const s = todo.pop();
      for (const p of h.parentsOf.get(s.name) || []) {
        if (!found.has(p.name)) { found.set(p.name, p); todo.push(p); }
      }
    }
    return found;
  }

  // Whether a copy was made from the copy with id `baseId`: the walk above, asking whether it
  // arrives at that id. If it does, the copy contains everything the device whose base that is had.
  function madeFrom(h, tip, baseId) {
    if (tip.id === baseId) return true;
    for (const s of ancestors(h, tip).values()) {
      if (s.id === baseId) return true;
    }
    return false;
  }

  // The counter for the next copy: the highest counter in the list, plus one (1 for an empty
  // folder). It only puts the list in order for cleanup and display; whether a copy was made from
  // another is read from the parent ids, never from the counters.
  function nextSeq(list) {
    return history(list).maxSeq + 1;
  }

  /* ================================================================================================
   * The decision rule (section 5, with the return shapes of section 14.2)
   * ============================================================================================== */

  function readState(state) {
    if (!isPlainObject(state)) throw syncError('invalid-input', 'The device state must be an object.');
    const { base = null, baseSeq = null, changed, pending = null, localEmpty } = state;
    const okId = (v) => v === null || (typeof v === 'string' && ID_RE.test(v));
    if (!okId(base)) throw syncError('invalid-input', 'base must be a snapshot id or null.');
    if (!okId(pending)) throw syncError('invalid-input', 'pending must be a snapshot id or null.');
    if (baseSeq !== null && !isSeq(baseSeq)) throw syncError('invalid-input', 'baseSeq must be a snapshot counter or null.');
    // No default for these two: guessing "no local changes" could replace data the person has not
    // sent yet, so a caller must say.
    if (typeof changed !== 'boolean') throw syncError('invalid-input', 'changed must be true or false.');
    if (typeof localEmpty !== 'boolean') throw syncError('invalid-input', 'localEmpty must be true or false.');
    return { base, baseSeq, changed, pending, localEmpty };
  }

  const idle = () => ({ action: 'idle' });
  const push = (parents, seq) => ({ action: 'push', parents, seq });
  const pull = (tip) => ({ action: 'pull', tip: tip.name });
  const adopt = (s) => ({ action: 'adopt', tip: s.name });
  const conflict = (reason, tips) => ({ action: 'conflict', reason, tips: tips.map((t) => t.name) });

  // What this device should do next.
  //
  // In: `list`, the names in the cloud folder (anything that is not a snapshot name is ignored),
  // and `state`, what this device remembers:
  //   base        the id of the copy its data came from (null before its first sync)
  //   baseSeq     that copy's counter (null if not known)
  //   changed     true when the device has changes it has not sent since then
  //   pending     the id of a copy this device started to send and never heard back about, or null
  //   localEmpty  true when the device holds no data at all
  // Out: exactly one of
  //   { action: 'idle' }                          in sync
  //   { action: 'push', parents, seq }            send a new copy with these parents and counter
  //   { action: 'pull', tip }                     receive this copy and replace the local data
  //   { action: 'adopt', tip }                    this copy is this device's own interrupted send:
  //                                               take it as base without downloading anything
  //   { action: 'conflict', reason, tips }        ask the person (reason: both-changed, fork,
  //                                               unrelated, rolled-back)
  // It reads nothing else (no clock, no randomness), so the same input always gives the same answer,
  // and the order of the list makes no difference.
  function decide(list, state) {
    const st = readState(state);
    const h = history(list);
    const tips = h.tips;

    // 1. This device's own send that it never heard back about. If that copy is listed, the send
    //    did arrive: it holds exactly this device's data at the time, so it is taken as base with
    //    nothing downloaded, and the next check decides from there. (Without this the device would
    //    see a copy it did not know and report a conflict with itself.)
    if (st.pending && st.pending !== st.base && h.byId.has(st.pending)) {
      const own = h.byId.get(st.pending);
      return adopt(own[own.length - 1]);
    }

    // 2. An empty folder. With no base this is the very first device: it sends copy number 1,
    //    made from nothing (parent "0"). With a base, the copies this device synced with have gone:
    //    the cloud was rolled back or emptied, and the person is asked.
    if (!h.snaps.length) return st.base ? conflict('rolled-back', []) : push([ROOT_PARENT], 1);

    // 3. No base: a device joining a folder that already has data. An empty device receives
    //    without asking; one that holds data asks which side to keep (two data sets meeting).
    if (!st.base) {
      if (tips.length >= 2) return conflict('fork', tips);
      return st.localEmpty ? pull(tips[0]) : conflict('unrelated', tips);
    }

    const baseListed = h.byId.has(st.base);

    // 4. The base is gone and nothing listed is as new as it was: the folder went backwards.
    if (!baseListed && st.baseSeq !== null && h.maxSeq < st.baseSeq) return conflict('rolled-back', tips);

    // 5. Two or more newest copies: two devices sent at the same moment.
    if (tips.length >= 2) return conflict('fork', tips);

    const tip = tips[0];

    // 6. The newest copy is the base itself: in sync, or send the changes on top of it.
    if (tip.id === st.base) return st.changed ? push([st.base], h.maxSeq + 1) : idle();

    // 7. The base is still listed: the newest copy must have been made from it, or the two are
    //    unrelated histories.
    if (baseListed) {
      if (!madeFrom(h, tip, st.base)) return conflict('unrelated', tips);
      return st.changed ? conflict('both-changed', tips) : pull(tip);
    }

    // 8. The base was cleaned up. Cleanup only ever removes ancestors of the single newest copy,
    //    so the newest copy was made from it.
    return st.changed ? conflict('both-changed', tips) : pull(tip);
  }

  // The parents of the copy that settles a conflict: the id of every newest copy, so that after it
  // is sent there is one newest copy again and every device whose base was one of them receives it
  // without being asked a second time.
  function mergeParents(list) {
    const ids = [];
    for (const t of history(list).tips) if (!ids.includes(t.id)) ids.push(t.id);
    return ids;
  }

  // The names of the newest copies (the tips), oldest counter first.
  function tipNames(list) {
    return history(list).tips.map((t) => t.name);
  }

  /* ================================================================================================
   * Cleanup
   * ============================================================================================== */

  // The snapshot names that are safe to delete.
  //
  // In: the list of names and `keep` (default 20). Out: names, oldest counter first.
  // Only when there is exactly one newest copy, only copies it was made from, and only those whose
  // counter is more than `keep` below its counter. Anything else (a fork, a device's base that is
  // not an ancestor) is never offered, so a device whose base was cleaned up can still trust the
  // newest copy.
  //
  // DELETE IN THE ORDER GIVEN. A copy always has a lower counter than the copies made from it, so
  // removing the oldest first never leaves a copy whose children are gone, which would make an old
  // copy look like a second newest copy (a false fork) to a device that checks halfway through.
  function prunable(list, keep) {
    const k = keep === undefined ? 20 : keep;
    if (!Number.isInteger(k) || k < 0) throw syncError('invalid-input', 'keep must be a whole number, 0 or more.');
    const h = history(list);
    if (h.tips.length !== 1) return [];
    const tip = h.tips[0];
    const old = ancestors(h, tip);
    return h.snaps.filter((s) => old.has(s.name) && tip.seq - s.seq > k).map((s) => s.name);
  }

  /* ================================================================================================
   * Encryption (section 7 and 14.2): Web Crypto only
   * ============================================================================================== */

  const KEY_FILE_KIND = 'core-facility-sync-key';
  const KEY_FILE_FORMAT = 1;
  const DEFAULT_ITERATIONS = 600000;
  // A key file read from the cloud names its own number of rounds. A forged file asking for
  // billions would freeze the tab, so a number above this is not a file this app wrote.
  const MAX_ITERATIONS = 10000000;
  const SALT_BYTES = 16;
  const IV_BYTES = 12;
  const TAG_BYTES = 16;
  const RAW_KEY_BYTES = 32;
  const MAGIC = [0x43, 0x46, 0x54, 0x31]; // "CFT1"
  const VAULT_ID_RE = /^[0-9a-f]{32}$/;

  const subtle = () => (global.crypto && global.crypto.subtle) || null;
  function needRandom() {
    if (!global.crypto || typeof global.crypto.getRandomValues !== 'function') throw syncError('unsupported', 'This browser cannot make random numbers safely.');
  }
  function needCrypto() {
    needRandom();
    if (!subtle()) throw syncError('unsupported', 'This browser does not offer Web Crypto here (it needs a secure page: https or localhost).');
  }
  const cryptoAvailable = () => !!(global.crypto && typeof global.crypto.getRandomValues === 'function' && subtle());
  const randomBytes = (n) => global.crypto.getRandomValues(new Uint8Array(n));
  const utf8 = (s) => new TextEncoder().encode(s);
  const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

  // Runs one Web Crypto step; a failure becomes an error with `code` and nothing of the raw one.
  async function step(code, message, fn) {
    try { return await fn(); } catch (_) { throw syncError(code, message); }
  }

  // Bytes from a Uint8Array, an ArrayBuffer or any other view of one; null for anything else.
  function toBytes(v) {
    if (v instanceof Uint8Array) return v;
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    return null;
  }

  function toBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return global.btoa(s);
  }
  function fromBase64(text) {
    if (typeof text !== 'string' || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
    try {
      const s = global.atob(text);
      const out = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
      return out;
    } catch (_) { return null; }
  }

  // A passphrase as bytes. It is put in Unicode's composed form first, so an accented letter typed
  // on one device as one character and on another as a letter plus an accent mark is the same
  // passphrase on both.
  const passBytes = (p) => utf8(p.normalize('NFC'));

  function readIterations(v, fallback) {
    if (v === undefined) return fallback;
    if (!Number.isInteger(v) || v < 1 || v > MAX_ITERATIONS) throw syncError('invalid-input', 'iterations must be a whole number from 1 to ' + MAX_ITERATIONS + '.');
    return v;
  }
  function readNewPassphrase(p) {
    if (typeof p !== 'string' || p.length === 0) throw syncError('invalid-passphrase', 'Type a passphrase.');
    return passBytes(p);
  }

  // Passphrase → the key that locks and unlocks the two random keys (PBKDF2, SHA-256).
  //
  // In: the passphrase, a random salt kept in the key file, and a number of rounds (600,000 unless
  // the key file says otherwise). Out: an AES-256-GCM key that stays inside the browser.
  // Why: the browser scrambles the passphrase that many times, so every guess an attacker makes
  // costs the same long time; the salt makes the result different for every vault, so a guess
  // cannot be prepared in advance. This key never encrypts a file itself: it only locks the two
  // random keys below, which is why changing the passphrase re-locks two small keys and re-uploads
  // nothing.
  async function deriveLock(pass, salt, iterations) {
    const s = subtle();
    const material = await step('crypto-failed', 'The passphrase could not be prepared.', () => s.importKey('raw', pass, 'PBKDF2', false, ['deriveKey']));
    return step('crypto-failed', 'The passphrase could not be prepared.', () => s.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']));
  }

  // The key file's associated data: binds the locked keys to their vault id, so a key file whose
  // vault id was swapped for another does not unlock.
  const keyFileAad = (vaultId) => utf8(KEY_FILE_KIND + '/' + KEY_FILE_FORMAT + '/' + vaultId);

  // Locks the 64 bytes of the two random keys (32 for encrypting files, then 32 for the name codes)
  // under a passphrase, and returns the key file (plain object, binary as base64).
  async function lockKeys(raw, vaultId, pass, iterations) {
    const salt = randomBytes(SALT_BYTES);
    const lock = await deriveLock(pass, salt, iterations);
    const iv = randomBytes(IV_BYTES);
    const data = await step('crypto-failed', 'The keys could not be locked.', () => subtle().encrypt({ name: 'AES-GCM', iv, additionalData: keyFileAad(vaultId) }, lock, raw));
    return {
      kind: KEY_FILE_KIND,
      format: KEY_FILE_FORMAT,
      vaultId,
      kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: toBase64(salt) },
      wrapped: { iv: toBase64(iv), data: toBase64(new Uint8Array(data)) },
    };
  }

  // Checks a key file read from the cloud; anything off is bad-format, before any work is done.
  function readKeyFile(kf) {
    let f = kf;
    if (typeof f === 'string') { try { f = JSON.parse(f); } catch (_) { f = null; } }
    const bad = () => syncError('bad-format', 'This is not a sync key file this app can read.');
    if (!isPlainObject(f) || f.kind !== KEY_FILE_KIND || f.format !== KEY_FILE_FORMAT) throw bad();
    if (typeof f.vaultId !== 'string' || !VAULT_ID_RE.test(f.vaultId)) throw bad();
    const kdf = f.kdf; const w = f.wrapped;
    if (!isPlainObject(kdf) || kdf.name !== 'PBKDF2' || kdf.hash !== 'SHA-256') throw bad();
    if (!Number.isInteger(kdf.iterations) || kdf.iterations < 1 || kdf.iterations > MAX_ITERATIONS) throw bad();
    if (!isPlainObject(w)) throw bad();
    const salt = fromBase64(kdf.salt); const iv = fromBase64(w.iv); const data = fromBase64(w.data);
    if (!salt || salt.length < SALT_BYTES || salt.length > 64) throw bad();
    if (!iv || iv.length !== IV_BYTES) throw bad();
    if (!data || data.length !== 2 * RAW_KEY_BYTES + TAG_BYTES) throw bad();
    return { vaultId: f.vaultId, iterations: kdf.iterations, salt, iv, data };
  }

  // Unlocks the 64 raw key bytes with a passphrase. A wrong passphrase (or an altered key file:
  // the two cannot be told apart) is wrong-passphrase.
  async function unlockKeys(k, passphrase) {
    if (typeof passphrase !== 'string' || passphrase.length === 0) throw syncError('wrong-passphrase', 'The passphrase is not right.');
    const lock = await deriveLock(passBytes(passphrase), k.salt, k.iterations);
    const raw = await step('wrong-passphrase', 'The passphrase is not right.', () => subtle().decrypt({ name: 'AES-GCM', iv: k.iv, additionalData: keyFileAad(k.vaultId) }, lock, k.data));
    return new Uint8Array(raw);
  }

  // Turns the 64 raw bytes into the two keys the browser holds as "usable, not readable"
  // (non-extractable): nothing, this file included, can read them back out.
  async function importKeys(raw, vaultId) {
    const s = subtle();
    const encRaw = raw.slice(0, RAW_KEY_BYTES);
    const macRaw = raw.slice(RAW_KEY_BYTES, 2 * RAW_KEY_BYTES);
    try {
      const enc = await step('crypto-failed', 'The keys could not be loaded.', () => s.importKey('raw', encRaw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']));
      const mac = await step('crypto-failed', 'The keys could not be loaded.', () => s.importKey('raw', macRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));
      return Object.freeze({ vaultId, enc, mac });
    } finally { encRaw.fill(0); macRaw.fill(0); }
  }

  // A new vault: a random vault id, two random keys, and the key file that holds them locked.
  async function createVault(passphrase, options) {
    needCrypto();
    const iterations = readIterations(isPlainObject(options) ? options.iterations : undefined, DEFAULT_ITERATIONS);
    const pass = readNewPassphrase(passphrase);
    const vaultId = hex(randomBytes(16));
    const raw = randomBytes(2 * RAW_KEY_BYTES);
    try {
      const keyFile = await lockKeys(raw, vaultId, pass, iterations);
      const keys = await importKeys(raw, vaultId);
      return { keyFile, keys };
    } finally { raw.fill(0); }
  }

  async function openVault(keyFile, passphrase) {
    needCrypto();
    const k = readKeyFile(keyFile);
    const raw = await unlockKeys(k, passphrase);
    try { return await importKeys(raw, k.vaultId); } finally { raw.fill(0); }
  }

  // A new key file for a new passphrase: the same vault id and the same two keys, locked again
  // under a fresh salt. Everything sealed before the change still opens. The number of rounds is
  // the old file's unless `options.iterations` says otherwise.
  async function changePassphrase(keyFile, oldPassphrase, newPassphrase, options) {
    needCrypto();
    const k = readKeyFile(keyFile);
    const pass = readNewPassphrase(newPassphrase);
    const iterations = readIterations(isPlainObject(options) ? options.iterations : undefined, k.iterations);
    const raw = await unlockKeys(k, oldPassphrase);
    try { return await lockKeys(raw, k.vaultId, pass, iterations); } finally { raw.fill(0); }
  }

  function readKeys(keys) {
    const ok = isPlainObject(keys) && typeof keys.vaultId === 'string' && VAULT_ID_RE.test(keys.vaultId)
      && keys.enc && keys.enc.algorithm && keys.enc.algorithm.name === 'AES-GCM'
      && keys.mac && keys.mac.algorithm && keys.mac.algorithm.name === 'HMAC';
    if (!ok) throw syncError('invalid-input', 'These are not the keys openVault or createVault returned.');
    return keys;
  }
  function readObjectName(name) {
    if (typeof name !== 'string' || name.length === 0) throw syncError('invalid-input', 'An object needs its name.');
    return name;
  }

  // An object's associated data: "<vaultId>/<name>". It is not secret and not stored in the file,
  // but the file only opens when the same text is given again, so a file renamed to pose as another
  // copy, or copied into another vault's folder, fails to open.
  const objectAad = (vaultId, name) => utf8(vaultId + '/' + name);

  // The layout of a sealed object (an "envelope"):
  //
  //   bytes 0-3    "CFT1", so a file that is not ours is recognised before any work
  //   bytes 4-15   a random 12-byte starting value, new for every object (AES-GCM must never use
  //                the same one twice with the same key)
  //   the rest     AES-256-GCM of: the header's length (4 bytes, largest byte first), the header
  //                as UTF-8 JSON, then the payload. GCM adds a 16-byte check at the end: if any
  //                byte is changed, or the wrong key or name is used, opening fails.
  //
  // In: the keys, the object's name in the folder, a header (a plain object) and the payload
  // (bytes). Out: the sealed bytes.
  async function seal(keys, name, header, payload) {
    needCrypto();
    const k = readKeys(keys);
    const n = readObjectName(name);
    if (!isPlainObject(header)) throw syncError('invalid-input', 'The header must be a plain object.');
    let headerText;
    try { headerText = JSON.stringify(header); } catch (_) { throw syncError('invalid-input', 'The header cannot be written as JSON.'); }
    const body = toBytes(payload);
    if (!body) throw syncError('invalid-input', 'The payload must be bytes.');
    const head = utf8(headerText);
    const plain = new Uint8Array(4 + head.length + body.length);
    new DataView(plain.buffer).setUint32(0, head.length, false);
    plain.set(head, 4);
    plain.set(body, 4 + head.length);
    const iv = randomBytes(IV_BYTES);
    try {
      const sealed = await step('crypto-failed', 'The file could not be encrypted.', () => subtle().encrypt({ name: 'AES-GCM', iv, additionalData: objectAad(k.vaultId, n) }, k.enc, plain));
      const out = new Uint8Array(MAGIC.length + IV_BYTES + sealed.byteLength);
      out.set(MAGIC, 0);
      out.set(iv, MAGIC.length);
      out.set(new Uint8Array(sealed), MAGIC.length + IV_BYTES);
      return out;
    } finally { plain.fill(0); }
  }

  // Opens what `seal` made. Too short or without "CFT1" at the start: bad-format. Fails the GCM
  // check (an altered or cut byte, another vault's keys, another name): tampered.
  async function open(keys, name, bytes) {
    needCrypto();
    const k = readKeys(keys);
    const n = readObjectName(name);
    const b = toBytes(bytes);
    const badFormat = () => syncError('bad-format', 'This is not a sync file this app can read.');
    if (!b || b.length < MAGIC.length + IV_BYTES + TAG_BYTES) throw badFormat();
    for (let i = 0; i < MAGIC.length; i++) if (b[i] !== MAGIC[i]) throw badFormat();
    const iv = b.slice(MAGIC.length, MAGIC.length + IV_BYTES);
    const sealed = b.slice(MAGIC.length + IV_BYTES);
    const plain = new Uint8Array(await step('tampered', 'This file was changed, or belongs to another name or another vault.',
      () => subtle().decrypt({ name: 'AES-GCM', iv, additionalData: objectAad(k.vaultId, n) }, k.enc, sealed)));
    if (plain.length < 4) throw badFormat();
    const len = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint32(0, false);
    if (len > plain.length - 4) throw badFormat();
    let header;
    try { header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain.subarray(4, 4 + len))); } catch (_) { throw badFormat(); }
    if (!isPlainObject(header)) throw badFormat();
    return { header, payload: plain.slice(4 + len) };
  }

  // The code that names an attachment in the folder, in place of its real name (which holds the
  // project id and the original file name).
  //
  // In: the keys and the attachment's storage key. Out: 32 lowercase hex characters.
  // How: HMAC-SHA-256 of the storage key with the vault's second key, first half kept. The same
  // storage key always gives the same code in one vault (so a device can tell whether an
  // attachment is already up there without downloading anything), a different code in another
  // vault, and the code cannot be turned back into the name without the key.
  async function fileCode(keys, storageKey) {
    needCrypto();
    const k = readKeys(keys);
    if (typeof storageKey !== 'string') throw syncError('invalid-input', 'A storage key is text.');
    const sig = await step('crypto-failed', 'The attachment code could not be made.', () => subtle().sign('HMAC', k.mac, utf8(storageKey)));
    return hex(new Uint8Array(sig).subarray(0, 16));
  }

  /* ================================================================================================
   * Compression (gzip, where the browser has it)
   * ============================================================================================== */

  // Pushes bytes through a compression or decompression stream and collects what comes out.
  async function throughStream(bytes, stream) {
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    // Written without waiting: the stream only takes more once its output is read, so the reading
    // below must run at the same time. A failure surfaces in the reading.
    writer.write(bytes).catch(() => {});
    writer.close().catch(() => {});
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.length; }
    return out;
  }

  const compressAvailable = () => typeof global.CompressionStream === 'function' && typeof global.DecompressionStream === 'function';

  // gzip. Returns null where the browser cannot compress (the snapshot header then records that
  // the bytes were sent as they are).
  async function compress(bytes) {
    const b = toBytes(bytes);
    if (!b) throw syncError('invalid-input', 'Only bytes can be compressed.');
    if (!compressAvailable()) return null;
    return step('compress-failed', 'The data could not be compressed.', () => throughStream(b, new global.CompressionStream('gzip')));
  }

  async function decompress(bytes) {
    const b = toBytes(bytes);
    if (!b) throw syncError('invalid-input', 'Only bytes can be decompressed.');
    if (typeof global.DecompressionStream !== 'function') throw syncError('unsupported', 'This browser cannot read compressed sync data. Update the browser.');
    return step('bad-format', 'The compressed data is damaged.', () => throughStream(b, new global.DecompressionStream('gzip')));
  }

  const cryptoApi = Object.freeze({
    available: cryptoAvailable,
    createVault, openVault, changePassphrase,
    seal, open, fileCode,
    compress, decompress,
    DEFAULT_ITERATIONS,
  });

  /* ================================================================================================
   * The engine (phase 3 adds it here)
   * ============================================================================================== */

  global.Sync = {
    names,
    decide,
    mergeParents,
    prunable,
    nextSeq,
    tips: tipNames,
    crypto: cryptoApi,
  };
})(window);
