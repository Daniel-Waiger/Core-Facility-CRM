/* sync.js — device sync between a facility's own devices (window.Sync).
 *
 * The plan is docs/plans/device-sync-architecture.md; its section 14 ("Build contract") is the
 * specification of everything here. The whole database travels as ONE encrypted file through a
 * folder in the owner's own cloud storage. No file there is ever overwritten: every upload has a
 * new name, and the names alone say which copy each one was made from.
 *
 * The file has two parts, in this order.
 *
 * FIRST, the parts that are pure: they read their arguments and return an answer, and touch
 * nothing else.
 *   • Names in the cloud folder: build and read them (Sync.names).
 *   • The decision rule: given the list of names and what this device remembers, say what to do
 *     next (Sync.decide), which copies a conflict's settling copy names (Sync.mergeParents), and
 *     which old copies may be removed (Sync.prunable).
 *   • Encryption and compression (Sync.crypto), with the browser's own Web Crypto only.
 * No clock, no timer, no randomness other than Web Crypto's, no network and no database there
 * (a test reads the source to keep it so).
 *
 * SECOND, at the end and in its own section, the engine: the loop that lists the folder, asks the
 * decision rule, and sends or receives. It reaches the database only through a small "port" (the
 * functions of section 14.3) and the cloud only through an "adapter" (section 8), both handed to
 * it, so two engines can be run against one pretend cloud under Node. It never touches the page.
 *
 * Nothing runs at load time apart from defining functions and constants, so the file loads under
 * Node (test/unit/helpers/load-module.js) exactly as it does in the browser.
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
   * The engine (phase 3): the loop that keeps this device and the cloud folder in step
   * ==============================================================================================
   *
   * Everything above answers questions. What follows acts on the answers, and it is the only part
   * of this file that has a clock, a timer, a cloud or a database, each of them handed to it:
   *
   *   db       the database "port": the functions of plan section 14.3 (localRev,
   *            hasUnsavedChanges, snapshot, replaceDatabase, onPersisted, syncStore, inspectBytes,
   *            isMemoryOnly) plus listUploadNames, getUpload, saveUpload, deleteUpload, liveSummary
   *            and isReadOnly
   *   adapter  one cloud: sign in, list, get, put, remove (plan section 8)
   *
   * THE ONE RULE EVERYTHING BELOW SERVES: a person's change is never thrown away without that
   * person being asked. So the engine only ever replaces the local database when the device has
   * nothing unsent (and it makes the database itself check that again at the last instant), it
   * writes down what it is about to upload BEFORE uploading, and it records "sent" only after the
   * cloud said the upload arrived. If the tab dies between any two steps, the next check starts
   * from what was written down and reaches the right answer again; the worst that can happen is
   * that a question is asked a second time.
   *
   * WHAT IS STORED ON THE DEVICE (beside the database, under "sync:state"):
   *   v, enabled, adapterId, vaultId, deviceId, deviceName
   *   base, baseSeq   the cloud copy this device's data came from, and that copy's counter
   *   syncedRev       the database's save counter when it last matched that copy
   *   pending         { id, seq, rev, name }: a copy this device started to upload
   *   owed            the ids of the newest copies of a conflict the person has already settled in
   *                   favour of the data this device now holds; the copy that says so still has
   *                   to be sent (null when nothing is owed)
   *   uploadsDue      { need, drop }: attachments a received copy still has to be given (need) or
   *                   rid of (drop). The database stores a received copy first and its attachments
   *                   after; if the tab dies in between, this note is how the next check finishes
   *                   the job before anything is sent (null when nothing is due)
   *   keyName         the name of the key file this device last saw in force
   *   lastSyncedAt    when this device last sent or received
   * and, under "sync:key", the two unlocked keys (usable, not readable).
   */

  const STATE_KEY = 'sync:state';
  const KEYS_KEY = 'sync:key';
  const STATE_VERSION = 1;
  const SNAP_FORMAT = 1;
  const FILE_FORMAT = 1;
  const SEND_DELAY_MS = 3000;   // a send starts this long after the last save reached storage
  const KEEP_COPIES = 20;       // cleanup keeps this many steps of history behind the newest copy
  const MAX_ROUNDS = 6;         // decisions inside one check (take up an own upload, look again, decide again)
  const MAX_RERUNS = 8;         // checks the engine may start by itself, one after another
  const MIN_PASSPHRASE = 12;    // characters a NEW passphrase needs (set up, change, reset); joining is never checked
  const ADAPTER_FUNCTIONS = ['signIn', 'signOut', 'account', 'list', 'get', 'put', 'remove'];
  const PORT_FUNCTIONS = ['localRev', 'hasUnsavedChanges', 'snapshot', 'replaceDatabase', 'onPersisted', 'inspectBytes',
    'isMemoryOnly', 'listUploadNames', 'getUpload', 'saveUpload', 'deleteUpload', 'liveSummary'];

  // The engine has a function of its own called changePassphrase; this is the one above, which
  // locks the same two keys under a new passphrase.
  const relockVault = changePassphrase;

  // Thrown inside a check to stop it between two steps (sync is being turned off, or this tab
  // stopped being the one that may write). It is not a failure and changes nothing on the screen.
  const CANCELLED = syncError('cancelled', 'Sync was stopped.');

  // Text that came from another device, the provider or an exception, cut to a sane length.
  // It is still untrusted: whoever shows it escapes it.
  function cap(v, n) {
    if (typeof v !== 'string') return '';
    return v.length <= n ? v : Array.from(v.slice(0, n * 2)).slice(0, n).join('');
  }

  function isoTime(ms) {
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString();
  }

  const isRev = (n) => Number.isInteger(n) && n >= 0;

  // "1.16.2" → [1, 16, 2]; null when the text does not start with three numbers.
  function versionParts(v) {
    const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})/.exec(typeof v === 'string' ? v : '');
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  }

  // Whether a copy was written by a newer app than this one. The three numbers are compared as
  // numbers, left to right (1.16.10 is newer than 1.16.9, which comparing them as text gets
  // wrong). A version that cannot be read, on either side, counts as newer: what is not
  // understood is never applied.
  function isNewerApp(theirs, ours) {
    const a = versionParts(theirs); const b = versionParts(ours);
    if (!a || !b) return true;
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
    return false;
  }

  // Reads the header of a snapshot that opened (so a device holding the keys wrote it).
  // Null when it is not the shape this app writes; `tooNew` when a later format wrote it.
  function readSnapHeader(h) {
    if (!isPlainObject(h) || !Number.isInteger(h.format) || h.format < 1) return null;
    const device = isPlainObject(h.device) ? h.device : {};
    const out = {
      tooNew: h.format > SNAP_FORMAT,
      app: cap(h.app, 20),
      device: { id: cap(device.id, 8), name: cap(device.name, 80) },
      at: cap(h.at, 40),
      gzip: h.gzip === true,
      uploads: [],
    };
    if (out.tooNew) return out;
    if (typeof h.app !== 'string' || !isPlainObject(h.device) || typeof h.gzip !== 'boolean' || !Array.isArray(h.uploads)) return null;
    const seen = new Set();
    for (const u of h.uploads) {
      if (typeof u !== 'string' || u.length === 0 || u.length > 2000) return null;
      if (!seen.has(u)) { seen.add(u); out.uploads.push(u); }
    }
    return out;
  }

  function readAdapter(a) {
    if (!isPlainObject(a) || typeof a.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(a.id)) return null;
    for (const f of ADAPTER_FUNCTIONS) if (typeof a[f] !== 'function') return null;
    return a;
  }

  function portComplete(db) {
    if (!db || (typeof db !== 'object' && typeof db !== 'function')) return false;
    for (const f of PORT_FUNCTIONS) if (typeof db[f] !== 'function') return false;
    const s = db.syncStore;
    return !!s && typeof s.get === 'function' && typeof s.set === 'function' && typeof s.del === 'function';
  }

  function readTimers(t) {
    if (t && typeof t.set === 'function' && typeof t.clear === 'function') return t;
    return { set: (fn, ms) => global.setTimeout(fn, ms), clear: (h) => global.clearTimeout(h) };
  }

  // An id from a caller's own random numbers (each from 0 up to, not including, 1). Tests pass a
  // seeded generator so a run can be repeated; the app passes none and ids come from Web Crypto.
  function idFrom(random) {
    let out = '';
    for (let i = 0; i < 8; i++) out += ID_CHARS[Math.min(35, Math.max(0, Math.floor(Number(random()) * 36) || 0))];
    return out;
  }

  // A stored state as one text, field by field in a fixed order, for "is this still the same?".
  function stateText(s) {
    return JSON.stringify([s.v, s.enabled, s.adapterId, s.vaultId, s.deviceId, s.deviceName, s.base, s.baseSeq, s.syncedRev,
      s.pending ? [s.pending.id, s.pending.seq, s.pending.rev, s.pending.name] : null, s.lastSyncedAt, s.keyName, s.owed || null,
      s.uploadsDue ? [s.uploadsDue.need, s.uploadsDue.drop] : null]);
  }

  const sortedIds = (list) => list.slice().sort();
  const sameIds = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

  function cleanName(v) {
    const text = cap(typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '', 60);
    return text || 'Unnamed device';
  }

  // The counts of a database summary as plain numbers, whatever was handed over.
  function cleanCounts(counts) {
    if (!isPlainObject(counts)) return null;
    const out = {};
    for (const k of Object.keys(counts).slice(0, 20)) out[cap(k, 40)] = Number(counts[k]) || 0;
    return out;
  }

  // Checks what is stored under sync:state and returns a fresh copy, or null when it is not a
  // state this version wrote. Nothing read from storage is trusted to have the right shape: the
  // decision rule refuses a malformed state, and a state that is only nearly right (a base with no
  // counter beside it) could make a device believe it has nothing to send.
  function readStored(s) {
    if (!isPlainObject(s) || s.v !== STATE_VERSION) return null;
    const idOrNull = (v) => v === null || (typeof v === 'string' && ID_RE.test(v));
    if (typeof s.enabled !== 'boolean') return null;
    if (typeof s.adapterId !== 'string' || !s.adapterId) return null;
    if (typeof s.vaultId !== 'string' || !VAULT_ID_RE.test(s.vaultId)) return null;
    if (typeof s.deviceId !== 'string' || !ID_RE.test(s.deviceId)) return null;
    if (typeof s.deviceName !== 'string') return null;
    if (!idOrNull(s.base)) return null;
    const baseSeq = s.baseSeq === undefined ? null : s.baseSeq;
    const syncedRev = s.syncedRev === undefined ? null : s.syncedRev;
    if (s.base === null) { if (baseSeq !== null || syncedRev !== null) return null; }
    else if (!isSeq(baseSeq) || !isRev(syncedRev)) return null;
    let pending = null;
    if (s.pending !== null && s.pending !== undefined) {
      const p = s.pending;
      const parsed = isPlainObject(p) ? parseSnap(p.name) : null;
      if (!parsed || parsed.id !== p.id || parsed.seq !== p.seq || !isRev(p.rev)) return null;
      pending = { id: p.id, seq: p.seq, rev: p.rev, name: p.name };
    }
    let owed = null;
    if (s.owed !== null && s.owed !== undefined) {
      if (!Array.isArray(s.owed) || !s.owed.every((v) => typeof v === 'string' && ID_RE.test(v))) return null;
      if (new Set(s.owed).size !== s.owed.length) return null;
      owed = sortedIds(s.owed);
    }
    let uploadsDue = null;
    if (s.uploadsDue !== null && s.uploadsDue !== undefined) {
      const u = s.uploadsDue;
      const namesOk = (list) => Array.isArray(list) && list.length <= 100000 && list.every((v) => typeof v === 'string' && v.length > 0 && v.length <= 2000);
      if (!isPlainObject(u) || !namesOk(u.need) || !namesOk(u.drop)) return null;
      uploadsDue = { need: u.need.slice(), drop: u.drop.slice() };
    }
    const keyName = s.keyName === undefined || s.keyName === null ? null : s.keyName;
    if (keyName !== null && !parseKey(keyName)) return null;
    const lastSyncedAt = s.lastSyncedAt === undefined || s.lastSyncedAt === null ? null : s.lastSyncedAt;
    if (lastSyncedAt !== null && typeof lastSyncedAt !== 'string') return null;
    return {
      v: STATE_VERSION, enabled: s.enabled, adapterId: s.adapterId, vaultId: s.vaultId, deviceId: s.deviceId,
      deviceName: cap(s.deviceName, 60), base: s.base, baseSeq, syncedRev, pending,
      lastSyncedAt: lastSyncedAt === null ? null : cap(lastSyncedAt, 40), keyName, owed, uploadsDue,
    };
  }

  // One listing of the folder: every name once, and for each name what the adapter needs to fetch
  // or remove it. (A provider that allows two files of one name gives two entries; both are kept,
  // so that removing the name removes both.)
  function folderView(entries) {
    const refs = new Map();
    for (const e of Array.isArray(entries) ? entries : []) {
      if (!e || typeof e.name !== 'string') continue;
      if (!refs.has(e.name)) refs.set(e.name, []);
      refs.get(e.name).push(e.ref);
    }
    return {
      names: () => Array.from(refs.keys()),
      has: (name) => refs.has(name),
      refs: (name) => refs.get(name) || [],
      add: (name, ref) => { if (!refs.has(name)) refs.set(name, []); refs.get(name).push(ref); },
      drop: (name) => { refs.delete(name); },
    };
  }

  const refuse = (code, message) => ({ ok: false, code, message });

  // What the database says when it cannot do something right now: a save is still running, timed
  // out or failed. Nothing is wrong that a person must look at; the next check simply tries again.
  const isLater = (e) => !!e && (e.code === 'save-failed' || e.code === 'save-timeout' || e.code === 'busy' || e.dbSaveTimedOut === true);
  // The database refusing because this tab is not the one that saves.
  const isReadOnlyError = (e) => !!e && e.dbReadOnly === true;

  // The sentences for the refusals the engine words itself. Plain text; the screen escapes it.
  const SAYS = {
    'vault-exists': 'This cloud folder already holds a synced copy. Join it with its passphrase.',
    'folder-not-empty': 'This cloud folder holds synced copies but no key for them. Reset the cloud copy to start again.',
    'no-vault': 'This cloud folder holds no synced copy yet. Set up sync on this device first.',
    'not-set-up': 'Sync is not set up on this device.',
    'read-only': 'Another tab of the app is the one that saves. Use that tab.',
    unavailable: 'Device sync is not available here.',
    'no-conflict': 'There is nothing to decide right now.',
    'conflict-changed': 'The cloud copy changed while you were deciding. Look at both sides again.',
    'cannot-use-theirs': 'The other device\'s copy cannot be used on this device.',
    'changed-elsewhere': 'The passphrase was changed from another device at the same moment. Try again.',
    'too-many-keys': 'The passphrase has been changed too many times for this folder. Reset the cloud copy.',
    'unknown-adapter': 'That cloud storage is not available in this app.',
    'already-set-up': 'Turn sync off on this device before choosing another cloud storage.',
    'bad-state': 'What this device remembers about sync cannot be used. Join the synced copy again on this device.',
    'weak-passphrase': 'A passphrase needs at least 12 characters.',
  };

  // Whether a NEW passphrase is too short to be chosen. Counted in characters as a person sees
  // them (an emoji is one). An empty or missing one is left to the vault, which answers "Type a
  // passphrase." A passphrase that is only being TYPED to unlock (joining, the old one of a
  // change) is never measured: it was chosen before this rule, and refusing it would lock a
  // device out of its own data.
  function tooShort(p) {
    return typeof p === 'string' && p.length > 0 && Array.from(p).length < MIN_PASSPHRASE;
  }

  /* Builds one engine. See the top of this section for what `db` and `adapter` are.
   *   appVersion  this app's version ("1.16.2"); a copy written by a newer one is not applied
   *   now         () → the time in milliseconds (a test passes its own clock)
   *   gate        () → true when a received copy may replace the database this instant
   *   random      () → a number from 0 up to 1, for ids (a test passes a seeded one)
   *   timers      { set(fn, ms) → handle, clear(handle) } for the waits (a test passes its own)
   */
  function createEngine(options) {
    const o = isPlainObject(options) ? options : {};
    const db = o.db;
    const adapter = readAdapter(o.adapter);
    if (!portComplete(db)) throw syncError('invalid-input', 'createEngine needs a database port (plan, section 14.3).');
    if (!adapter) throw syncError('invalid-input', 'createEngine needs a cloud adapter (plan, section 8).');
    const appVersion = typeof o.appVersion === 'string' ? o.appVersion : '';
    const clock = typeof o.now === 'function' ? o.now : () => Date.now();
    const makeId = typeof o.random === 'function' ? () => idFrom(o.random) : newId;
    const timers = readTimers(o.timers);
    let gate = typeof o.gate === 'function' ? o.gate : null;

    // What this device remembers (a copy of what is stored under sync:state) and the unlocked keys.
    let loaded = false;
    let st = null;
    let keys = null;
    let broken = false;        // something is stored but cannot be used: sync must be set up again here

    // What the screen is told.
    let phase = 'off';
    let problem = null;        // { code, message } for the states that carry one
    let activity = null;       // null | 'checking' | 'sending' | 'receiving'
    let account = null;
    let signedIn = false;

    // Kept between checks so that nothing is downloaded twice.
    let question = null;       // the standing conflict: { sig, tips, info, got (the other side's copy, already opened) }
    let ready = null;          // a copy downloaded and waiting for the gate to open
    let blockedTip = null;     // the name of a copy a newer app wrote
    let foreignKey = null;     // the name of a key file already found to belong to another vault

    const changeListeners = new Set();
    const appliedListeners = new Set();
    let lastTold = '';

    // One thing at a time: every check and every action the person starts waits its turn here.
    let chain = Promise.resolve();
    let current = null;        // the check that is queued or running
    let asked = false;         // someone asked for a check while one was running
    let rerun = false;         // the check itself found a reason to look again
    let stopping = 0;          // sync is being turned off: the running check stops at its next step
    let stopWatching = null;

    const nowIso = () => isoTime(clock());

    function isReadOnly() {
      try { return typeof db.isReadOnly === 'function' ? !!db.isReadOnly() : !!db.isReadOnly; } catch (_) { return true; }
    }
    function memoryOnly() {
      try { return db.isMemoryOnly() === true; } catch (_) { return true; }
    }
    function gateOpen() {
      try { return gate ? gate() === true : true; } catch (_) { return false; }
    }

    // Whether this device holds no data at all (only asked of a device that has never synced:
    // an empty one receives the cloud copy without being asked). It leans towards "not empty":
    // the five counts the restore preview shows must all be zero, and so must grants, the one
    // kind of record a person can add that those five do not count (asked only of a database
    // that can be asked). "Cannot tell" is answered "it holds data": then the person is asked,
    // and nothing is replaced.
    function localEmpty() {
      try {
        const s = db.liveSummary();
        const counts = s && s.counts;
        if (!isPlainObject(counts)) return false;
        const values = Object.values(counts);
        if (!values.length || !values.every((n) => n === 0)) return false;
        if (typeof db.row === 'function') {
          const r = db.row('SELECT COUNT(*) AS c FROM grants');
          if (!r || Number(r.c) !== 0) return false;
        }
        return true;
      } catch (_) { return false; }
    }

    /* ---------------------------------------------------------------- what the screen is told */

    function status() {
      return {
        available: !memoryOnly(),
        enabled: broken || !!(st && st.enabled),
        state: activity === 'sending' || activity === 'receiving' ? 'syncing' : phase,
        busy: activity !== null,
        account,
        deviceName: st ? st.deviceName : '',
        adapterId: adapter.id,
        lastSyncedAt: st ? st.lastSyncedAt : null,
        error: problem ? { code: problem.code, message: problem.message } : null,
        conflict: phase === 'conflict' && question ? JSON.parse(JSON.stringify(question.info)) : null,
      };
    }

    // Tells the listeners, once per real change. Each gets its own copy, and one that throws
    // stops neither the others nor the engine.
    function tell() {
      let text;
      try { text = JSON.stringify(status()); } catch (_) { return; }
      if (text === lastTold) return;
      lastTold = text;
      for (const fn of Array.from(changeListeners)) {
        try { fn(JSON.parse(text)); } catch (_) { /* a listener's own fault */ }
      }
    }

    function setPhase(p, err) {
      phase = p;
      problem = err ? { code: cap(String(err.code || 'failed'), 40), message: cap(String(err.message || ''), 300) || 'Sync could not finish.' } : null;
    }

    const errorOf = (e) => ({
      code: e && e.kind === 'auth' ? 'sign-in-needed' : e && e.kind === 'offline' ? 'offline' : e && e.kind === 'other' ? 'cloud-error'
        : isReadOnlyError(e) ? 'read-only' : e && e.dbSaveTimedOut === true ? 'save-timeout' : e && typeof e.code === 'string' ? e.code : 'failed',
      message: (e && typeof e.message === 'string' && e.message) || 'Sync could not finish.',
    });

    // How a check ends when something went wrong. Signed out and offline are ordinary states, not
    // faults: the app keeps working on its own data and the next check picks up where this one
    // stopped. Nothing here touches what is stored.
    function fail(e) {
      if (e === CANCELLED || isReadOnlyError(e)) return;
      // The database is busy saving: not a state to show. What was not sent is still "not sent".
      if (isLater(e)) return;
      if (e && e.kind === 'auth') setPhase('needs-sign-in', errorOf(e));
      else if (e && e.kind === 'offline') setPhase('offline', errorOf(e));
      else setPhase('error', errorOf(e));
    }

    function forgetDownloads() {
      question = null; ready = null; blockedTip = null;
    }

    function needRejoin(code, message) {
      forgetDownloads();
      setPhase('needs-rejoin', { code, message });
    }

    /* ---------------------------------------------------------------- stored state */

    // Reads the stored state and keys again. Done at the start of every check and every action,
    // because another tab may have been the one syncing until a moment ago: what this tab holds in
    // memory could be older than what is stored.
    async function load() {
      const s = await db.syncStore.get(STATE_KEY);
      const k = await db.syncStore.get(KEYS_KEY);
      if (s === undefined || s === null) { st = null; keys = null; broken = false; }
      else {
        const v = readStored(s);
        let usable = null;
        if (v && v.enabled) { try { usable = readKeys(k); } catch (_) { usable = null; } }
        if (!v) { st = null; keys = null; broken = true; }
        else if (!v.enabled) { st = v; keys = null; broken = false; }
        // The keys must be those of the vault the state speaks of, and the cloud must be the one
        // the state was made for: a base from one folder means nothing in another.
        else if (!usable || usable.vaultId !== v.vaultId || v.adapterId !== adapter.id) { st = v; keys = null; broken = true; }
        else { st = v; keys = usable; broken = false; }
      }
      loaded = true;
      const wasBadState = phase === 'needs-rejoin' && problem && problem.code === 'bad-state';
      if (broken) {
        if (!wasBadState) needRejoin('bad-state', SAYS['bad-state']);
      } else if (!st || !st.enabled) {
        forgetDownloads();
        setPhase('off');
      } else if (phase === 'off' || wasBadState) {
        setPhase('synced');
      }
    }

    // Makes sure that what is stored is what the app holds in memory, before the stored state is
    // read and trusted. Returns false when that cannot be had right now (the check then does
    // nothing, and a later one tries again).
    //
    // Why: the engine's state is stored in the same step as the database it describes, and the
    // database's save counter is read from memory. The two agree except while a save is waiting.
    // The dangerous case is a replace that failed and was put back in memory, whose "put it back"
    // save has not reached storage yet: storage then still names the copy that was NOT kept as
    // this device's base. A check that believed it would see the old data as "changes made on top
    // of that copy" and send them, undoing another device's work without anyone being asked.
    // Saving first removes that case, and it also means a person's change that is still on its
    // way to storage has moved the counter by the time anything is decided.
    async function settleStore() {
      let waiting;
      try { waiting = db.hasUnsavedChanges() === true; } catch (_) { return false; }
      if (!waiting || isReadOnly()) return true;
      try { await db.snapshot(); return true; }
      catch (e) { return isReadOnlyError(e); }
    }

    const enabledNow = () => loaded && !broken && !!st && st.enabled && !!keys;
    const runnable = () => enabledNow() && !isReadOnly() && !memoryOnly();

    // Stops a check between two steps when sync is being turned off or this tab may no longer
    // write (another tab took over). Called before every write to the device and to the cloud.
    function checkpoint() {
      if (stopping > 0 || isReadOnly()) throw CANCELLED;
    }

    async function saveState(next) {
      checkpoint();
      await db.syncStore.set(STATE_KEY, next);
      // A copy waiting for the gate was fetched for the old base; it is fetched again if needed.
      if (!st || st.base !== next.base) ready = null;
      st = next;
    }

    /* ---------------------------------------------------------------- the cloud */

    // Every call to the provider goes through here, so every failure has one of three kinds:
    // auth (the person must reconnect), offline (try again later), other (show the message).
    async function cloud(op, a, b) {
      try { return await adapter[op](a, b); }
      catch (e) {
        const kind = e && (e.kind === 'auth' || e.kind === 'offline') ? e.kind : 'other';
        const err = syncError('cloud-' + kind, cap(e && typeof e.message === 'string' ? e.message : '', 300) || 'The cloud storage did not answer as expected.');
        err.kind = kind;
        if (kind === 'auth') signedIn = false;
        throw err;
      }
    }

    async function signIn(interactive) {
      await cloud('signIn', { interactive: !!interactive });
      signedIn = true;
      try { const a = await adapter.account(); account = typeof a === 'string' ? cap(a, 120) : null; } catch (_) { account = null; }
    }

    async function listFolder() {
      return folderView(await cloud('list', ''));
    }

    async function removeName(folder, name) {
      for (const ref of folder.refs(name)) await cloud('remove', ref);
      folder.drop(name);
    }

    const textOf = (raw) => new TextDecoder().decode(toBytes(raw) || new Uint8Array(0));

    // The key file in force must still be the one of this device's vault.
    //   none at all            → the folder was emptied or is another folder: join again
    //   a name not seen before → read it. Another vault id: the folder was reset from another
    //                            device, and every copy in it belongs to the new vault: join again.
    //                            The same vault id: the passphrase was changed elsewhere; the keys
    //                            this device holds still open everything, so only the name is noted.
    // Returns false when the check must stop here.
    async function checkKey(folder) {
      const inForce = currentKey(folder.names());
      const reset = 'The cloud copy was reset from another device. Join it again on this device with the new passphrase.';
      if (!inForce) {
        needRejoin('no-vault', 'The cloud folder no longer holds the synced copy this device was using. Join again, or set up sync again from the device with the right data.');
        return false;
      }
      if (inForce === st.keyName) return true;
      if (inForce === foreignKey) { needRejoin('vault-reset', reset); return false; }
      const raw = await cloud('get', folder.refs(inForce)[0]);
      let vaultId;
      try { vaultId = readKeyFile(textOf(raw)).vaultId; }
      catch (_) { throw syncError('bad-key-file', 'The key file in the cloud folder cannot be read.'); }
      if (vaultId !== st.vaultId) {
        foreignKey = inForce;
        needRejoin('vault-reset', reset);
        return false;
      }
      await saveState({ ...st, keyName: inForce });
      return true;
    }

    /* ---------------------------------------------------------------- one check */

    // One check: read what is stored, list the folder once, make sure the folder is still this
    // device's vault, then decide and act. It never throws; how it ended is in the state.
    async function cycleOnce() {
      if (!(await settleStore())) { tell(); return; }
      try { await load(); } catch (e) { setPhase('error', errorOf(e)); tell(); return; }
      if (!runnable()) { tell(); return; }
      activity = 'checking';
      tell();
      try {
        if (!signedIn) await signIn(false);
        const folder = await listFolder();
        if (await checkKey(folder)) {
          await finishAttachments(folder);
          await rounds(folder, { sentFiles: new Set() });
        }
      } catch (e) { fail(e); }
      finally { activity = null; tell(); }
    }

    // Decide, act, and where the action says so decide again (after taking up this device's own
    // interrupted upload, or after the database changed under a receive) or look at the folder
    // again first (after attachments went up, which can take a while).
    async function rounds(firstFolder, ctx) {
      let folder = firstFolder;
      for (let i = 0; i < MAX_ROUNDS; i++) {
        if (!runnable()) return;
        const next = await decideAndAct(folder, ctx);
        if (!next) return;
        if (next === 'relist') {
          folder = await listFolder();
          if (!(await checkKey(folder))) return;
        }
      }
      rerun = true;
    }

    // What the decision rule is told about this device, read at one instant.
    function deviceNow() {
      const unsaved = db.hasUnsavedChanges() === true;
      const rev = db.localRev();
      if (!isRev(rev)) throw syncError('bad-port', 'The database did not report its save counter.');
      // "Changed" means: the save counter is not the one this device had when it last matched the
      // cloud. The counter moves for a person's change and for nothing else. "Something is not
      // saved yet" is deliberately NOT taken as a change: the app's own upgrade writes also wait
      // to be saved for a moment, and treating those as a person's change would turn an ordinary
      // receive into a question. A person's change that is still unsaved is not missed for that:
      // every check lets waiting saves through before it reads anything (settleStore), a check
      // that would otherwise rest saves what arrived meanwhile (decideAndAct), and the database
      // itself saves and then refuses a replace if the counter moved (apply).
      const changed = rev !== st.syncedRev;
      return { unsaved, rev, input: { base: st.base, baseSeq: st.baseSeq, changed, pending: st.pending ? st.pending.id : null, localEmpty: localEmpty() } };
    }

    async function decideAndAct(folder, ctx) {
      const local = deviceNow();
      let d;
      try { d = decide(folder.names(), local.input); }
      catch (_) { needRejoin('bad-state', SAYS['bad-state']); return null; }

      switch (d.action) {
        case 'idle':
          // Nothing to do by the counter, but something is still on its way to storage. Let it be
          // saved: if that moves the counter it was a person's change, and it is sent now rather
          // than left for later. If the database cannot save right now, a later check will.
          if (local.unsaved) {
            let shot = null;
            try { shot = await db.snapshot(); } catch (e) { if (!isLater(e)) throw e; }
            if (shot && isRev(shot.rev) && shot.rev !== st.syncedRev) return 'again';
          }
          await dropOwed();
          question = null;
          setPhase('synced');
          return null;
        case 'adopt':
          await adoptOwnUpload(d.tip);
          return 'again';
        case 'push':
          await dropOwed();
          return send(folder, ctx, d.parents, d.seq, false);
        case 'pull':
          await dropOwed();
          return receive(folder, d.tip, local.rev);
        case 'conflict':
          return onConflict(folder, ctx, d);
        default:
          throw syncError('bad-decision', 'The decision rule gave an answer this engine does not know.');
      }
    }

    // A settled conflict stops being "owed" the moment the folder no longer shows that conflict
    // (another device settled it, or the copy this device owed has arrived).
    async function dropOwed() {
      if (st.owed) await saveState({ ...st, owed: null });
    }

    // This device's own upload that it never heard back about is in the folder: it holds exactly
    // what this device had at the save counter written down beside it. So it becomes the base,
    // with nothing downloaded. Whatever was changed after that counter is still "changed", and the
    // next decision sends it. (The copy need not be the newest: another device may already have
    // built on it. The next decision deals with that too.)
    async function adoptOwnUpload(tipName) {
      const s = parseSnap(tipName);
      const p = st.pending;
      if (!s || !p || s.id !== p.id) throw syncError('bad-state', 'The interrupted upload does not match what was written down.');
      await saveState({ ...st, base: s.id, baseSeq: s.seq, syncedRev: p.rev, pending: null, owed: null, lastSyncedAt: nowIso() });
    }

    /* ---------------------------------------------------------------- send */

    // Sends this device's data as a new copy.
    //
    // The order is the whole point:
    //   1. Take the database as it is saved now, with the save counter it belongs to.
    //   2. Upload any attachment the folder does not have yet. Attachments go FIRST, so that a
    //      copy in the folder never refers to a file that is not there.
    //   3. Write down, on the device, the name of the copy about to be uploaded ("pending").
    //   4. Upload the copy.
    //   5. Only now record it as the base and its counter as "sent", and forget "pending".
    //   6. Remove copies that are too old to matter.
    // If the tab dies after 3, nothing is in the folder and the note is harmless. If it dies after
    // 4, the next check finds a copy with the noted name and takes it as its own (adoptOwnUpload)
    // instead of mistaking it for another device's. If the upload fails, step 5 never happens, so
    // the changes are still "not sent" and go out with the next check. The note is left in place
    // on purpose: an upload can fail on this side and still have arrived.
    async function send(folder, ctx, parents, seq, settling) {
      checkpoint();
      // A copy sent now would list only the attachments that are here (see finishAttachments).
      // Every check finishes that job first, so this is never reached; it is here so that it
      // stays that way.
      if (st.uploadsDue) throw syncError('attachments-due', 'Attached files of the last received copy are still missing on this device. Nothing was sent.');
      activity = 'sending';
      tell();
      const shot = await db.snapshot();
      const bytes = shot ? toBytes(shot.bytes) : null;
      if (!bytes || !isRev(shot.rev) || !Array.isArray(shot.uploads) || !shot.uploads.every((u) => typeof u === 'string' && u)) {
        throw syncError('bad-port', 'The database did not hand over a copy of itself.');
      }
      // Taking the copy may have saved something that was waiting. If that changed the stored
      // state under this check (see settleStore), the decision was made from a state that no
      // longer holds: read it again and decide again, before anything is uploaded.
      const storedNow = readStored(await db.syncStore.get(STATE_KEY));
      if (!storedNow || stateText(storedNow) !== stateText(st)) {
        await load();
        return 'again';
      }
      // Saving turned out to change nothing that counts (the counter is where it was when this
      // device last matched the cloud): there is nothing to send.
      if (!settling && st.base !== null && shot.rev === st.syncedRev) {
        question = null;
        setPhase('synced');
        return null;
      }

      // Step 2. An attachment's name in the folder is a code made from its real name with the
      // vault's second key, so the provider never sees the real name, and the same attachment has
      // the same code from every device: one look at the listing says whether it is already there.
      let sent = 0;
      for (const storageKey of shot.uploads) {
        const fileName = file(await fileCode(keys, storageKey));
        if (folder.has(fileName) || ctx.sentFiles.has(fileName)) continue;
        const blob = await db.getUpload(storageKey);
        if (!blob || typeof blob.arrayBuffer !== 'function') throw syncError('attachment-unreadable', 'An attached file could not be read on this device.');
        const sealedFile = await seal(keys, fileName, { format: FILE_FORMAT, key: storageKey, type: cap(blob.type, 200) }, new Uint8Array(await blob.arrayBuffer()));
        checkpoint();
        const fileRef = await cloud('put', fileName, sealedFile);
        ctx.sentFiles.add(fileName);
        folder.add(fileName, fileRef);
        sent++;
      }
      // Attachments can take long to go up, and another device may have sent in the meantime.
      // Look at the folder again and decide again, so the copy is made from what is there now.
      if (sent) return 'relist';

      const id = makeId();
      const name = names.snap({ seq, id, parents });
      const packed = await compress(bytes);
      const header = { format: SNAP_FORMAT, app: appVersion, device: { id: st.deviceId, name: st.deviceName }, at: nowIso(), gzip: !!packed, uploads: shot.uploads.slice() };
      const sealed = await seal(keys, name, header, packed || bytes);

      await saveState({ ...st, pending: { id, seq, rev: shot.rev, name } });          // step 3
      checkpoint();
      const ref = await cloud('put', name, sealed);                                    // step 4
      await saveState({ ...st, base: id, baseSeq: seq, syncedRev: shot.rev, pending: null, owed: null, lastSyncedAt: nowIso() });   // step 5
      folder.add(name, ref);
      question = null;
      setPhase('synced');
      await cleanUp(folder);                                                           // step 6
      // The person kept working while the copy went up: send again.
      if (db.hasUnsavedChanges() === true || db.localRev() !== st.syncedRev) rerun = true;
      return null;
    }

    // Removes copies more than 20 steps behind the newest one. Oldest first, and at the first
    // removal that fails the cleanup stops: removing a newer copy while an older one is still
    // there would make the older one look like a second "newest copy" to the other devices.
    // A failure here is not a sync failure; the next send tries again.
    async function cleanUp(folder) {
      let old;
      try { old = prunable(folder.names(), KEEP_COPIES); } catch (_) { return; }
      for (const name of old) {
        if (stopping > 0 || isReadOnly()) return;
        try { await removeName(folder, name); } catch (_) { return; }
      }
    }

    /* ---------------------------------------------------------------- receive */

    // Downloads one copy and opens it. Nothing here changes the device.
    //   A file that does not open (altered, cut short, sealed with other keys, not ours) throws:
    //   it is never applied and never deleted.
    //   A copy from a newer app is returned marked `needsAppUpdate`, and is read no further.
    async function fetchCopy(folder, name) {
      const s = parseSnap(name);
      const refs = folder.refs(name);
      if (!s || !refs.length) throw syncError('copy-missing', 'The newest copy is no longer in the cloud folder.');
      const raw = await cloud('get', refs[0]);
      let opened;
      try { opened = await open(keys, name, raw); }
      catch (e) { throw syncError(e && e.code === 'bad-format' ? 'bad-format' : 'tampered', 'The newest copy in the cloud folder cannot be opened. It was not applied.'); }
      const header = readSnapHeader(opened.header);
      if (!header) throw syncError('bad-format', 'The newest copy in the cloud folder is not in a form this app can read. It was not applied.');
      const needsAppUpdate = header.tooNew || isNewerApp(header.app, appVersion);
      let bytes = null;
      if (!needsAppUpdate) bytes = header.gzip ? await decompress(opened.payload) : opened.payload;
      return { tip: name, id: s.id, seq: s.seq, header, bytes, needsAppUpdate, addUploads: new Map() };
    }

    // Downloads one attachment and opens it. Its name in the folder is the code of its real name,
    // and the real name is sealed inside it: a file put under another attachment's code is refused.
    async function fetchAttachment(folder, storageKey) {
      const fileName = file(await fileCode(keys, storageKey));
      const refs = folder.refs(fileName);
      if (!refs.length) throw syncError('attachment-missing', 'An attached file is missing from the cloud folder. The copy was not applied.');
      const raw = await cloud('get', refs[0]);
      let o;
      try { o = await open(keys, fileName, raw); }
      catch (_) { throw syncError('tampered', 'An attached file in the cloud folder cannot be opened. The copy was not applied.'); }
      if (o.header.format !== FILE_FORMAT || o.header.key !== storageKey) throw syncError('tampered', 'An attached file in the cloud folder is not the one its name says. The copy was not applied.');
      return new Blob([o.payload], { type: cap(o.header.type, 200) });
    }

    // Downloads the attachments a copy lists that this device does not have. Those already here
    // are left alone; nothing is downloaded twice. A listed attachment that is neither here nor in
    // the folder stops the receive: applying the copy without it would later make this device
    // tell the others that the attachment no longer exists. Returns the names stored here now.
    async function fetchAttachments(folder, got) {
      const here = new Set(await db.listUploadNames());
      for (const storageKey of got.header.uploads) {
        if (here.has(storageKey) || got.addUploads.has(storageKey)) continue;
        got.addUploads.set(storageKey, await fetchAttachment(folder, storageKey));
      }
      return here;
    }

    // Finishes a receive whose attachments were left half done.
    //
    // The database stores a received copy in two steps: first the data, the save counter and this
    // engine's state, all together; then the attachments (new ones written, old ones removed). A
    // tab that dies between the two has the new data without its new attachments. A copy sent from
    // that state would list only the attachments that are here, and every other device would take
    // that to mean the missing ones were deleted. So the names are written down with the data
    // (`uploadsDue`), and this runs at the start of every check, BEFORE anything is decided or
    // sent: what is still needed is downloaded and stored, what was to go is removed, and only
    // then is the note cleared. Until it succeeds, nothing is sent from this device.
    //
    // `drop` holds exactly the names that were here when the copy was applied and are not part of
    // it. Nothing else is ever removed, so an attachment the person added since is safe.
    async function finishAttachments(folder) {
      const due = st.uploadsDue;
      if (!due) return;
      const here = new Set(await db.listUploadNames());
      for (const storageKey of due.need) {
        if (here.has(storageKey)) continue;
        const blob = await fetchAttachment(folder, storageKey);
        checkpoint();
        await db.saveUpload(storageKey, blob);
      }
      for (const storageKey of due.drop) {
        if (!here.has(storageKey)) continue;
        checkpoint();
        await db.deleteUpload(storageKey);
      }
      await saveState({ ...st, uploadsDue: null });
    }

    // Replaces the local database with a downloaded copy. Returns false when the database refused
    // because something changed locally in the meantime.
    //
    // The new state (this copy is now the base; the counter the database will have is "sent") is
    // handed to the database to store IN THE SAME STEP as the data, so there is never a moment
    // where the data is new and the state old, or the other way round.
    // `expectRev` is the save counter this device had when it decided to receive. The database
    // first saves anything still unsaved, then refuses ("local-changed") if the counter is not
    // that number: then the person changed something in the meantime, nothing is replaced, and
    // the decision is made again. (Writes of the app's own that do not move the counter do not
    // make it refuse.)
    // `here` is the set of attachment names stored on the device now.
    async function apply(got, here, expectRev, owed) {
      const wanted = new Set(got.header.uploads);
      const addUploads = new Map();
      for (const [k, v] of got.addUploads) if (wanted.has(k) && !here.has(k)) addUploads.set(k, v);
      const drop = Array.from(here).filter((name) => !wanted.has(name));
      // See finishAttachments: what the database still has to do after it has stored the data.
      const uploadsDue = addUploads.size || drop.length ? { need: Array.from(addUploads.keys()), drop } : null;
      const stateFor = (rev) => ({ ...st, base: got.id, baseSeq: got.seq, syncedRev: rev, pending: null, owed, uploadsDue, lastSyncedAt: nowIso() });
      let next = null;
      const opts = { uploadNames: got.header.uploads.slice(), addUploads, alsoSet: (rev) => { next = stateFor(rev); return { [STATE_KEY]: next }; } };
      if (expectRev !== null) opts.expectRev = expectRev;
      checkpoint();
      // A replace that fails for any other reason has put everything back as it was (the database
      // does that itself), so the error simply ends this check: `st` is not touched, and nothing
      // more is written by this check. See settleStore for the one trace such a failure can leave.
      let res;
      try { res = await db.replaceDatabase(got.bytes, opts); }
      catch (e) {
        if (e && e.code === 'local-changed') return false;
        throw e;
      }
      if (next && isRev(next.syncedRev)) st = next;
      else {
        // A database that did not ask for the state: store it now, from the counter it reports.
        if (!res || !isRev(res.rev)) throw syncError('bad-port', 'The database did not report its save counter.');
        next = { ...stateFor(res.rev), uploadsDue: null };
        await db.syncStore.set(STATE_KEY, next);
        st = next;
      }
      forgetDownloads();
      setPhase('synced');
      const told = { deviceName: got.header.device.name, at: got.header.at };
      for (const fn of Array.from(appliedListeners)) {
        try { fn({ ...told }); } catch (_) { /* a listener's own fault */ }
      }
      // The replace came back, so the attachments are in place. Clearing the note is tidying up,
      // not part of the receive: if it cannot be written now, the next check finds nothing left
      // to do and clears it then.
      if (st.uploadsDue) {
        try { await saveState({ ...st, uploadsDue: null }); } catch (_) { /* cleared by the next check */ }
      }
      return true;
    }

    // Receives the newest copy: only reached when this device has nothing unsent.
    async function receive(folder, tipName, rev) {
      if (blockedTip === tipName) { setAppUpdate(); return null; }
      activity = 'receiving';
      tell();
      let got = ready && ready.tip === tipName ? ready : null;
      if (!got) {
        got = await fetchCopy(folder, tipName);
        if (got.needsAppUpdate) { blockedTip = tipName; setAppUpdate(); return null; }
        ready = got;
      }
      const here = await fetchAttachments(folder, got);
      // The app says when replacing the database is safe (no dialog open, no command running).
      // Until then the copy waits, already downloaded, and the screen says an update is ready.
      if (!gateOpen()) { setPhase('update-ready'); return null; }
      if (await apply(got, here, rev, null)) return null;
      // The database refused. If the save counter moved, a person changed something: decide again
      // (it is now a conflict). If it did not, the database refused because something is still
      // unsaved that it could not save just now: asking again at once would only be refused
      // again, so this check ends and a later one tries.
      if (db.localRev() === rev) throw syncError('busy', 'The app is still saving.');
      return 'again';
    }

    function setAppUpdate() {
      setPhase('needs-app-update', { code: 'app-update', message: 'Update the app on this device to keep syncing: the newest copy was written by a newer version.' });
    }

    /* ---------------------------------------------------------------- conflict */

    const conflictSig = (d) => d.reason + '|' + (st.base || '') + '|' + d.tips.join(',');

    // Both sides changed, or two devices sent at once: the person is asked. Nothing is sent and
    // nothing is replaced while the question stands. The only exception is a question the person
    // has ALREADY answered on this device (`owed`): if the folder still shows exactly the newest
    // copies they answered about, the copy that settles it is sent without asking again. If the
    // folder shows anything else (another device sent since), the answer no longer covers what is
    // there: it is forgotten, and the question is asked again.
    async function onConflict(folder, ctx, d) {
      const tipIds = sortedIds(d.tips.map((n) => parseSnap(n).id));
      if (st.owed && sameIds(st.owed, tipIds)) {
        // The copy that settles a conflict names every newest copy as its parent, so afterwards
        // there is one newest copy again and every other device receives it without being asked.
        const all = folder.names();
        return send(folder, ctx, tipIds.length ? mergeParents(all) : [ROOT_PARENT], nextSeq(all), true);
      }
      await dropOwed();
      await showConflict(folder, d);
      return null;
    }

    function mineNow() {
      let counts = null; let newestBooking = '';
      try {
        const s = db.liveSummary();
        counts = cleanCounts(s && s.counts);
        newestBooking = cap(s && s.newestBooking, 40);
      } catch (_) { /* shown without counts */ }
      return { deviceName: st.deviceName, counts, newestBooking };
    }

    // Builds what the conflict dialog shows: this device's side from the live database, the other
    // side from the newest copy that is not this device's base (the one with the highest counter).
    async function showConflict(folder, d) {
      const sig = conflictSig(d);
      const mine = mineNow();
      if (question && question.sig === sig) {
        question.info.mine = mine;
        setPhase('conflict');
        return;
      }
      const foreign = d.tips.map(parseSnap).filter((t) => t && t.id !== st.base);
      const pick = foreign.length ? foreign[foreign.length - 1] : null;
      let theirs = null; let got = null; let canUseTheirs = false;
      if (pick) {
        theirs = { deviceName: '', at: '', app: '', counts: null, newestBooking: '', needsAppUpdate: false, unreadable: false };
        try {
          // A copy already fetched for a receive that the database then refused is not fetched again.
          got = ready && ready.tip === pick.name ? ready : await fetchCopy(folder, pick.name);
          theirs.deviceName = got.header.device.name;
          theirs.at = got.header.at;
          theirs.app = got.header.app;
          theirs.needsAppUpdate = got.needsAppUpdate;
        } catch (e) {
          // The cloud could not be reached: this check ends as offline or signed out, and a later
          // one shows the question. A copy that will not open is a side that cannot be chosen;
          // the person can still keep this device's data.
          if (e && e.kind) throw e;
          got = null;
          theirs.unreadable = true;
        }
        if (got && !got.needsAppUpdate) {
          try {
            const sum = await db.inspectBytes(got.bytes);
            theirs.counts = cleanCounts(sum && sum.counts);
            theirs.newestBooking = cap(sum && sum.newestBooking, 40);
            canUseTheirs = true;
          } catch (_) { theirs.unreadable = true; }
        }
      }
      question = { sig, tips: d.tips.slice(), got: canUseTheirs ? got : null, info: { reason: d.reason, canUseTheirs, mine, theirs } };
      setPhase('conflict');
    }

    /* ---------------------------------------------------------------- one thing at a time */

    function exclusive(fn) {
      const p = chain.then(fn);
      chain = p.then(() => {}, () => {});
      return p;
    }

    // Asks for a check. While one is running, any number of requests cause exactly one more
    // check after it; while one is only waiting its turn, they simply share it.
    function request() {
      if (current) {
        if (current.started) asked = true;
        return current.promise;
      }
      const me = { started: false, promise: null };
      current = me;
      me.promise = exclusive(async () => {
        me.started = true;
        try {
          let reruns = 0;
          for (;;) {
            asked = false; rerun = false;
            await cycleOnce();
            if (stopping > 0) break;
            if (asked) continue;
            if (rerun && reruns++ < MAX_RERUNS) continue;
            break;
          }
        } finally { if (current === me) current = null; }
      }).then(() => status(), () => status());
      return me.promise;
    }

    // The frame around every action a person starts: wait for the turn, read the stored state
    // again, run, and answer { ok: true, … } or { ok: false, code, message }. It never rejects.
    function action(fn) {
      return exclusive(async () => {
        try {
          if (!(await settleStore())) return refuse('busy', 'The app is still saving. Try again in a moment.');
          await load();
          return await fn();
        } catch (e) {
          if (e === CANCELLED) return refuse('cancelled', 'Sync was stopped.');
          // Being signed out is a state the screen must show (Reconnect). Anything else that
          // stops an action is told to whoever started it and changes nothing else.
          if (enabledNow() && e && e.kind === 'auth') fail(e);
          const err = errorOf(e);
          return refuse(err.code, cap(err.message, 300));
        } finally {
          activity = null;
          tell();
          // The action's own check wanted another one (the person kept working meanwhile).
          if (rerun) { rerun = false; request(); }
        }
      });
    }

    function mayWrite() {
      if (memoryOnly()) return refuse('unavailable', SAYS.unavailable);
      if (isReadOnly()) return refuse('read-only', SAYS['read-only']);
      return null;
    }

    /* ---------------------------------------------------------------- first use */

    // Stores the keys and a fresh state: sync is on, and this device has no base yet.
    // `uploadsDue` is carried over when a device JOINS: attachments its data still lacks are
    // still lacking, and it must not send that data as if it were whole. When a device makes the
    // vault (set up, reset) there is nowhere to fetch them from, and the note is dropped.
    async function adoptVault(vaultKeys, keyName, deviceName, uploadsDue) {
      checkpoint();
      const next = {
        v: STATE_VERSION, enabled: true, adapterId: adapter.id, vaultId: vaultKeys.vaultId, deviceId: makeId(), deviceName: cleanName(deviceName),
        base: null, baseSeq: null, syncedRev: null, pending: null, lastSyncedAt: null, keyName, owed: null, uploadsDue: uploadsDue || null,
      };
      await db.syncStore.set(KEYS_KEY, vaultKeys);
      await db.syncStore.set(STATE_KEY, next);
      st = next; keys = vaultKeys; broken = false; loaded = true;
      forgetDownloads();
      foreignKey = null;
      setPhase('synced');
    }

    // Signs in (a window may open) and says whether the folder already holds a synced copy.
    function connect() {
      return action(async () => {
        await signIn(true);
        const folder = await listFolder();
        return { ok: true, vaultExists: !!currentKey(folder.names()), account };
      });
    }

    // The first device: makes the vault (two random keys, locked under the passphrase) and puts
    // its key file in the folder. Two devices doing this at the same moment would make two
    // vaults, so after uploading, the folder is listed again: if another key file is the one in
    // force, this device removes its own and is told the folder is taken (it then joins).
    function setUp(opts) {
      return action(async () => {
        const o = isPlainObject(opts) ? opts : {};
        const no = mayWrite();
        if (no) return no;
        if (tooShort(o.passphrase)) return refuse('weak-passphrase', SAYS['weak-passphrase']);
        if (!signedIn) await signIn(false);
        let folder = await listFolder();
        if (currentKey(folder.names())) return refuse('vault-exists', SAYS['vault-exists']);
        if (folder.names().some((n) => parseSnap(n))) return refuse('folder-not-empty', SAYS['folder-not-empty']);
        const vault = await createVault(o.passphrase, { iterations: o.iterations });
        const keyName = key(1, makeId());
        checkpoint();
        const ref = await cloud('put', keyName, utf8(JSON.stringify(vault.keyFile)));
        folder = await listFolder();
        if (!folder.has(keyName)) folder.add(keyName, ref);
        if (currentKey(folder.names()) !== keyName) {
          try { await removeName(folder, keyName); } catch (_) { /* a key file that is not in force is ignored by everyone */ }
          return refuse('vault-exists', SAYS['vault-exists']);
        }
        await adoptVault(vault.keys, keyName, o.deviceName);
        await cycleOnce();
        return { ok: true, state: phase };
      });
    }

    // A later device: unlocks the folder's key file with the passphrase. It starts with no base,
    // so the first check receives the cloud copy if this device is empty, and asks which side to
    // keep if it already holds data.
    function join(opts) {
      return action(async () => {
        const o = isPlainObject(opts) ? opts : {};
        const no = mayWrite();
        if (no) return no;
        if (!signedIn) await signIn(false);
        const folder = await listFolder();
        const inForce = currentKey(folder.names());
        if (!inForce) return refuse('no-vault', SAYS['no-vault']);
        const raw = await cloud('get', folder.refs(inForce)[0]);
        const vaultKeys = await openVault(textOf(raw), o.passphrase);
        await adoptVault(vaultKeys, inForce, o.deviceName, st ? st.uploadsDue : null);
        await cycleOnce();
        return { ok: true, state: phase };
      });
    }

    // Forgets the keys and the state on this device and signs out. The cloud folder and the
    // local database are not touched: the data stays here, and the other devices carry on.
    function turnOff() {
      stopping++;
      return exclusive(async () => {
        try {
          await db.syncStore.del(STATE_KEY);
          await db.syncStore.del(KEYS_KEY);
        } catch (e) {
          stopping--;
          const err = errorOf(e);
          return refuse(err.code, cap(err.message, 300));
        }
        st = null; keys = null; broken = false; loaded = true;
        forgetDownloads();
        foreignKey = null;
        setPhase('off');
        try { await adapter.signOut(); } catch (_) { /* signing out is a courtesy */ }
        signedIn = false; account = null;
        stopping--;
        tell();
        return { ok: true };
      });
    }

    function reconnect() {
      return action(async () => {
        await signIn(true);
        await cycleOnce();
        return { ok: phase !== 'needs-sign-in', state: phase };
      });
    }

    /* ---------------------------------------------------------------- settling a conflict */

    // The person's answer to the standing question.
    //
    // First the folder is listed again. If it no longer shows the question the person was shown
    // (another device sent, or settled it), nothing is done with the answer: it was about
    // something else. They are shown the new situation instead.
    //
    // 'mine'   — the answer is written down (`owed`), then a copy holding this device's data and
    //            naming every newest copy as its parent is sent. If the tab dies before the upload,
    //            the next check sees the note and the same newest copies, and sends it then.
    // 'theirs' — the local database is replaced with the other copy's data. No "unless nothing
    //            changed" condition this time: discarding this device's changes is what the person
    //            chose (the screen saves a backup file first). The same step stores the new base
    //            and, when other newest copies remain, the note that a settling copy is owed.
    function resolveConflict(choice) {
      return action(async () => {
        if (choice !== 'mine' && choice !== 'theirs') return refuse('invalid-input', 'Choose "mine" or "theirs".');
        if (!enabledNow()) return refuse('not-set-up', SAYS['not-set-up']);
        const no = mayWrite();
        if (no) return no;
        if (phase !== 'conflict' || !question) return refuse('no-conflict', SAYS['no-conflict']);
        const shown = question;
        activity = 'checking';
        tell();
        if (!signedIn) await signIn(false);
        const folder = await listFolder();
        if (!(await checkKey(folder))) return refuse(problem.code, problem.message);
        const ctx = { sentFiles: new Set() };
        const d = decide(folder.names(), deviceNow().input);
        if (d.action !== 'conflict' || conflictSig(d) !== shown.sig) {
          await finishAttachments(folder);
          await rounds(folder, ctx);
          return refuse('conflict-changed', SAYS['conflict-changed']);
        }
        const tipIds = sortedIds(d.tips.map((n) => parseSnap(n).id));
        if (choice === 'mine') {
          // This device's data is about to be sent as it is: it must be whole first. ("Theirs"
          // needs no such step: the replace brings the full list of attachments with it.)
          await finishAttachments(folder);
          await saveState({ ...st, owed: tipIds });
        } else {
          const got = shown.got;
          if (!shown.info.canUseTheirs || !got || !d.tips.includes(got.tip)) return refuse('cannot-use-theirs', SAYS['cannot-use-theirs']);
          activity = 'receiving';
          tell();
          const here = await fetchAttachments(folder, got);
          await apply(got, here, null, d.tips.length > 1 ? tipIds : null);
        }
        // From here the answer is on record, and the question is no longer one. Whatever stops
        // the upload now (offline, signed out, a save that is slow) is an ordinary state, and the
        // next check finishes the job.
        question = null;
        setPhase('synced');
        try { await rounds(folder, ctx); } catch (e) { fail(e); }
        return { ok: true, state: phase };
      });
    }

    /* ---------------------------------------------------------------- passphrase and reset */

    // Writes the next key file (the same two keys, locked under the new passphrase), then removes
    // the older ones. Nothing is uploaded again: every copy was sealed with the two keys, not with
    // the passphrase. Devices already set up notice the new name and carry on.
    function changePassphrase(oldPassphrase, newPassphrase, opts) {
      return action(async () => {
        const o = isPlainObject(opts) ? opts : {};
        if (!enabledNow()) return refuse('not-set-up', SAYS['not-set-up']);
        const no = mayWrite();
        if (no) return no;
        if (tooShort(newPassphrase)) return refuse('weak-passphrase', SAYS['weak-passphrase']);
        if (!signedIn) await signIn(false);
        let folder = await listFolder();
        if (!(await checkKey(folder))) return refuse(problem.code, problem.message);
        const inForce = parseKey(st.keyName);
        if (inForce.n >= MAX_KEY_N) return refuse('too-many-keys', SAYS['too-many-keys']);
        const raw = await cloud('get', folder.refs(st.keyName)[0]);
        const nextFile = await relockVault(textOf(raw), oldPassphrase, newPassphrase, { iterations: o.iterations });
        const keyName = key(inForce.n + 1, makeId());
        checkpoint();
        const ref = await cloud('put', keyName, utf8(JSON.stringify(nextFile)));
        folder = await listFolder();
        if (!folder.has(keyName)) folder.add(keyName, ref);
        // Two devices changed the passphrase at the same moment: one file is in force, and the
        // device whose file is not removes it and says so, rather than believing it succeeded.
        if (currentKey(folder.names()) !== keyName) {
          try { await removeName(folder, keyName); } catch (_) { /* not in force: ignored by everyone */ }
          return refuse('changed-elsewhere', SAYS['changed-elsewhere']);
        }
        await saveState({ ...st, keyName });
        for (const name of folder.names()) {
          const k = parseKey(name);
          if (!k || k.n > inForce.n) continue;
          try { await removeName(folder, name); } catch (_) { break; }
        }
        return { ok: true };
      });
    }

    // Starts the cloud copy again from this device's data: a NEW vault with new keys.
    //
    // The new key file goes up FIRST, with a higher number than any there, so it is in force at
    // once: from that moment every other device sees a vault that is not its own and stops (it
    // must join again), so none of them reads a half-emptied folder as "the cloud lost my data".
    // Then every old copy, attachment and key file is removed, and this device sends copy 1.
    function resetCloud(opts) {
      return action(async () => {
        const o = isPlainObject(opts) ? opts : {};
        const no = mayWrite();
        if (no) return no;
        if (tooShort(o.passphrase)) return refuse('weak-passphrase', SAYS['weak-passphrase']);
        if (!signedIn) await signIn(false);
        const folder = await listFolder();
        const all = folder.names();
        let top = 0;
        for (const n of all) { const k = parseKey(n); if (k && k.n > top) top = k.n; }
        if (top >= MAX_KEY_N) return refuse('too-many-keys', 'This cloud folder cannot be reset again from the app. Empty the folder in the cloud storage itself, then set up sync.');
        const vault = await createVault(o.passphrase, { iterations: o.iterations });
        const keyName = key(top + 1, makeId());
        const deviceName = typeof o.deviceName === 'string' && o.deviceName.trim() ? o.deviceName : (st ? st.deviceName : '');
        checkpoint();
        await cloud('put', keyName, utf8(JSON.stringify(vault.keyFile)));
        await adoptVault(vault.keys, keyName, deviceName);
        const snaps = all.map(parseSnap).filter(Boolean).sort((a, b) => a.seq - b.seq || (a.name < b.name ? -1 : 1)).map((s) => s.name);
        const doomed = snaps.concat(all.filter((n) => parseFile(n)), all.filter((n) => parseKey(n)));
        for (const name of doomed) await removeName(folder, name);
        await cycleOnce();
        return { ok: true, state: phase };
      });
    }

    /* ---------------------------------------------------------------- when it runs */

    function syncNow() { return request(); }

    // Cheap, and safe to call often: when a copy is waiting for the gate and the gate is now open,
    // start a check (which applies it). Otherwise nothing happens.
    function poke() {
      if (phase === 'update-ready' && gateOpen()) request();
    }

    // The check at app open. Resolves when the check is done or after `ms`, whichever comes first;
    // a check still running then simply carries on.
    function checkAtBoot(ms) {
      const wait = Number.isFinite(ms) && ms > 0 ? ms : 0;
      const run = request();
      return new Promise((resolve) => {
        let handle = timers.set(() => { handle = null; resolve(status()); }, wait);
        const done = () => { if (handle !== null) { timers.clear(handle); handle = null; } resolve(status()); };
        run.then(done, done);
      });
    }

    // Whether a save that was announced turns out to leave nothing to send. The database also
    // announces saves that are not a person's change (this engine's own receive, a restore that
    // was rolled back), so the announcement is only a hint: what counts is the save counter.
    function nothingToSend() {
      try {
        return loaded && !!st && st.enabled && st.base !== null && phase === 'synced' && db.hasUnsavedChanges() !== true && db.localRev() === st.syncedRev;
      } catch (_) { return false; }
    }

    // Starts watching for saves: 3 seconds after the last one reached storage, a check is asked
    // for (which sends). Each new save restarts the wait, so a burst of edits is one upload.
    function start() {
      if (stopWatching) return;
      let handle = null;
      const off = db.onPersisted(() => {
        if (loaded && !broken && !(st && st.enabled)) return;
        if (handle !== null) timers.clear(handle);
        handle = timers.set(() => { handle = null; if (!nothingToSend()) request(); }, SEND_DELAY_MS);
      });
      stopWatching = () => {
        if (typeof off === 'function') { try { off(); } catch (_) { /* nothing to undo */ } }
        if (handle !== null) timers.clear(handle);
        handle = null;
      };
    }

    function stop() {
      if (stopWatching) { stopWatching(); stopWatching = null; }
    }

    function subscribe(set, fn) {
      if (typeof fn !== 'function') return () => {};
      set.add(fn);
      return () => { set.delete(fn); };
    }

    return {
      adapterId: adapter.id,
      load: () => exclusive(async () => {
        try { await load(); } catch (e) { setPhase('error', errorOf(e)); }
        tell();
        return status();
      }),
      status,
      onChange: (fn) => subscribe(changeListeners, fn),
      onApplied: (fn) => subscribe(appliedListeners, fn),
      setGate: (fn) => { gate = typeof fn === 'function' ? fn : null; },
      poke, start, stop,
      checkAtBoot, syncNow, connect, setUp, join, reconnect, turnOff, resolveConflict, changePassphrase, resetCloud,
    };
  }

  /* ================================================================================================
   * The app's own engine, and what the screen calls (plan section 14.4)
   * ============================================================================================== */

  const adapters = new Map();
  let appEngine = null;
  let starting = null;
  let appGate = null;
  let appOptions = {};
  const appChange = new Set();
  const appApplied = new Set();

  const offStatus = () => ({
    available: false, enabled: false, state: 'off', busy: false, account: null, deviceName: '', adapterId: null, lastSyncedAt: null, error: null, conflict: null,
  });

  // A cloud provider's file (js/sync-<provider>.js, phase 5) announces itself here at load time.
  function registerAdapter(adapter) {
    const a = readAdapter(adapter);
    if (!a) throw syncError('invalid-input', 'An adapter needs an id (a-z, 0-9, -) and the seven functions of plan section 8.');
    adapters.set(a.id, a);
  }

  function listAdapters() {
    return Array.from(adapters.values(), (a) => ({ id: a.id, label: cap(a.label, 60) || a.id }));
  }

  // The real database as a port. Every function is looked up when it is called, never earlier,
  // so this file can load before the database has booted.
  function appPort() {
    const D = () => global.DB;
    return {
      localRev: () => D().localRev(),
      hasUnsavedChanges: () => D().hasUnsavedChanges(),
      snapshot: () => D().snapshot(),
      replaceDatabase: (bytes, opts) => D().replaceDatabase(bytes, opts),
      onPersisted: (fn) => D().onPersisted(fn),
      syncStore: { get: (k) => D().syncStore.get(k), set: (k, v) => D().syncStore.set(k, v), del: (k) => D().syncStore.del(k) },
      inspectBytes: (bytes) => D().inspectBytes(bytes),
      isMemoryOnly: () => D().isMemoryOnly(),
      listUploadNames: () => D().listUploadNames(),
      getUpload: (name) => D().getUpload(name),
      saveUpload: (name, blob) => D().saveUpload(name, blob),
      deleteUpload: (name) => D().deleteUpload(name),
      liveSummary: () => D().liveSummary(),
      isReadOnly: () => !!D().isReadOnly,
      // One read-only question the engine asks of a device that joins (see localEmpty).
      row: (sql) => D().row(sql),
    };
  }

  // Sync stays out of the way entirely (nothing is drawn, nothing runs) in the demo sandbox, in
  // the in-memory session a browser without storage falls back to, while the database does not
  // offer the functions sync needs, and while no cloud provider is built in.
  function appCanSync() {
    if (global.IS_DEMO) return false;
    if (!adapters.size) return false;
    const D = global.DB;
    if (!portComplete(D)) return false;
    try { return D.isMemoryOnly() !== true; } catch (_) { return false; }
  }

  function buildApp(adapter) {
    if (appEngine) appEngine.stop();
    const engine = createEngine({
      db: appPort(), adapter, appVersion: global.APP_VERSION,
      now: appOptions.now, random: appOptions.random, timers: appOptions.timers,
      gate: () => (appGate ? appGate() === true : true),
    });
    engine.onChange((s) => { for (const fn of Array.from(appChange)) { try { fn(s); } catch (_) { /* a listener's own fault */ } } });
    engine.onApplied((info) => { for (const fn of Array.from(appApplied)) { try { fn(info); } catch (_) { /* a listener's own fault */ } } });
    appEngine = engine;
    return engine;
  }

  // Called once by the app after the database has booted. Builds the app's engine and starts
  // watching for saves. It does not check the cloud: the app does that with checkAtBoot.
  function start(options) {
    if (appEngine) return Promise.resolve(appEngine.status());
    if (starting) return starting;
    if (!appCanSync()) return Promise.resolve(offStatus());
    appOptions = isPlainObject(options) ? options : {};
    starting = (async () => {
      let adapterId = null;
      try {
        const s = await global.DB.syncStore.get(STATE_KEY);
        if (isPlainObject(s) && typeof s.adapterId === 'string') adapterId = s.adapterId;
      } catch (_) { /* the engine reports it when it loads */ }
      const engine = buildApp(adapters.get(adapterId) || adapters.values().next().value);
      const s = await engine.load();
      engine.start();
      return s;
    })();
    const clear = () => { starting = null; };
    starting.then(clear, clear);
    return starting;
  }

  function stop() {
    if (appEngine) appEngine.stop();
    appEngine = null;
  }

  const notHere = () => Promise.resolve(refuse('unavailable', SAYS.unavailable));
  const viaApp = (name) => (...args) => (appEngine ? appEngine[name](...args) : notHere());

  // Signs in to a provider (a window may open) and says whether its folder already holds a
  // synced copy, so the screen can offer "Set Up" or "Join".
  async function connect(adapterId) {
    if (!appEngine) return notHere();
    if (adapterId !== undefined && adapterId !== null && adapterId !== appEngine.adapterId) {
      const a = adapters.get(adapterId);
      if (!a) return refuse('unknown-adapter', SAYS['unknown-adapter']);
      if (appEngine.status().enabled) return refuse('already-set-up', SAYS['already-set-up']);
      const engine = buildApp(a);
      await engine.load();
      engine.start();
    }
    return appEngine.connect();
  }

  function subscribeApp(set, fn) {
    if (typeof fn !== 'function') return () => {};
    set.add(fn);
    return () => { set.delete(fn); };
  }

  global.Sync = {
    names,
    decide,
    mergeParents,
    MIN_PASSPHRASE_LENGTH: MIN_PASSPHRASE,
    prunable,
    nextSeq,
    tips: tipNames,
    crypto: cryptoApi,

    registerAdapter,
    adapters: listAdapters,
    createEngine,
    start,
    stop,
    status: () => (appEngine ? appEngine.status() : offStatus()),
    onChange: (fn) => subscribeApp(appChange, fn),
    onApplied: (fn) => subscribeApp(appApplied, fn),
    setGate: (fn) => { appGate = typeof fn === 'function' ? fn : null; },
    poke: () => { if (appEngine) appEngine.poke(); },
    checkAtBoot: (ms) => (appEngine ? appEngine.checkAtBoot(ms) : Promise.resolve(offStatus())),
    syncNow: () => (appEngine ? appEngine.syncNow() : Promise.resolve(offStatus())),
    connect,
    setUp: viaApp('setUp'),
    join: viaApp('join'),
    reconnect: viaApp('reconnect'),
    turnOff: viaApp('turnOff'),
    resolveConflict: viaApp('resolveConflict'),
    changePassphrase: viaApp('changePassphrase'),
    resetCloud: viaApp('resetCloud'),
  };
})(window);
