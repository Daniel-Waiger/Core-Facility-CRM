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

  // Whether the copy `tip` holds everything the copy with id `baseId` held, even when that copy is
  // no longer listed: either the walk above arrives at it, or a copy on the walk (the tip itself
  // included) names it as a parent. A copy is only ever made from copies it names, so naming it is
  // proof enough.
  function holdsCopy(h, tip, baseId) {
    if (madeFrom(h, tip, baseId)) return true;
    if (tip.parents.includes(baseId)) return true;
    for (const s of ancestors(h, tip).values()) if (s.parents.includes(baseId)) return true;
    return false;
  }

  // The counter for the next copy: the highest counter in the list, plus one (1 for an empty
  // folder). It only puts the list in order for cleanup and display; whether a copy was made from
  // another is read from the parent ids, never from the counters.
  function nextSeq(list) {
    return history(list).maxSeq + 1;
  }

  // How many steps of history cleanup keeps behind the newest copy. ONE number, used by cleanup
  // (prunable) and by the decision rule (decide): the rule works out what cleanup CAN have removed,
  // so the two must agree. A cleanup that kept fewer would make the rule ask questions it need not;
  // never the other way round.
  const KEEP_COPIES = 20;

  // Whether cleanup can explain why this device's base copy is no longer in the folder.
  //
  // Cleanup removes a copy only when the newest copy is more than KEEP_COPIES counters ahead of it,
  // and it removes the oldest first, so after it removed the base no copy with a lower counter is
  // left. If either of those does not hold, something else removed the base: the provider lost it,
  // a person deleted it in the cloud's own screen, or the listing is behind. Then this device must
  // not take the newest copy as "made from my base": that would replace what it sent in the lost
  // copy without asking anyone. A base whose counter is not known is never explained.
  function cleanupExplains(h, baseSeq) {
    if (baseSeq === null) return false;
    if (h.maxSeq - baseSeq <= KEEP_COPIES) return false;
    return h.snaps.every((s) => s.seq >= baseSeq);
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
  //                                               unrelated, rolled-back, base-missing)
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

    // 4. The base is gone, and cleanup cannot have removed it (see cleanupExplains). Then the
    //    person is asked, whatever else the folder shows:
    //      rolled-back   nothing listed is as new as the base was: the folder went backwards
    //      base-missing  the base alone is missing (lost, deleted by hand, or the listing is
    //                    behind). Receiving the newest copy here would replace what this device
    //                    sent in the missing copy, on the very device it was made on.
    //    (The engine looks at the folder a second time, a moment later, before it asks either: a
    //    listing that is only behind has caught up by then.)
    if (!baseListed && !cleanupExplains(h, st.baseSeq)) {
      if (st.baseSeq !== null && h.maxSeq < st.baseSeq) return conflict('rolled-back', tips);
      return conflict('base-missing', tips);
    }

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

    // 8. The base was cleaned up (step 4 made sure cleanup explains its absence). Cleanup only
    //    ever removes ancestors of the single newest copy, so the newest copy was made from it.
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
  // In: the list of names and `keep` (default KEEP_COPIES, 20; the engine always uses the default,
  // which the decision rule counts on). Out: names, oldest counter first.
  // Only when there is exactly one newest copy, only copies it was made from, and only those whose
  // counter is more than `keep` below its counter. Anything else (a fork, a device's base that is
  // not an ancestor) is never offered, so a device whose base was cleaned up can still trust the
  // newest copy.
  //
  // DELETE IN THE ORDER GIVEN. A copy always has a lower counter than the copies made from it, so
  // removing the oldest first never leaves a copy whose children are gone, which would make an old
  // copy look like a second newest copy (a false fork) to a device that checks halfway through.
  function prunable(list, keep) {
    const k = keep === undefined ? KEEP_COPIES : keep;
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
    if (!global.crypto || typeof global.crypto.getRandomValues !== 'function') throw syncError('unsupported', 'This browser cannot scramble the data safely here. Open the app from its web address (https) in a current browser.');
  }
  function needCrypto() {
    needRandom();
    if (!subtle()) throw syncError('unsupported', 'This browser cannot scramble the data safely here. Open the app from its web address (https) in a current browser.');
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
   *            isMemoryOnly) plus referencedUploadNames, listUploadNames, getUpload, saveUpload,
   *            deleteUpload, liveSummary and isReadOnly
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
   *   pending         { id, seq, rev, name, size }: a copy this device started to upload, and the
   *                   size in bytes of what it uploaded
   *   owed            the ids of the newest copies of a conflict the person has already settled in
   *                   favour of the data this device now holds; the copy that says so still has
   *                   to be sent (null when nothing is owed)
   *   resetLeft       the names of the old files a reset of the cloud copy still has to remove
   *                   (null when none). Until they are gone this device neither sends nor
   *                   receives, so it never mistakes an old copy for another device's.
   *   keyName         the name of the key file this device last saw in force
   *   accountKey      the cloud account this device syncs through, as the adapter's accountKey()
   *                   named it at set-up or join (null when it could not be learned)
   *   accountName     that account as a person reads it (an e-mail address), for the sentence that
   *                   says which account to sign in with (null when not known)
   *   lastSyncedAt    when this device last sent or received
   * and, under "sync:key", the two unlocked keys (usable, not readable).
   *
   * ATTACHMENTS are never written down. A copy lists the attachments its database REFERS TO,
   * whether or not each file is stored on the device that sent it, and at every check the engine
   * works out from what is true right then what is missing where:
   *   • an attachment this database refers to that is stored here and not in the folder goes up
   *     (also when nothing else needs sending: a file stored a moment after its record was sent);
   *   • one it refers to that is not stored here is fetched, if the folder has it;
   *   • one that is in neither place blocks nothing: the copy is still sent and still received,
   *     and the file is fetched if it ever appears.
   * A device that receives a copy deletes only the attachments that copy does NOT refer to. So no
   * note can be lost (by turning sync off, a reset, a tab that died) that would make a device tell
   * the others that a file it merely lacks was deleted.
   * ONE FILE NEVER HOLDS UP THE REST. An attachment that cannot be uploaded (too large for the
   * connection, the cloud storage full, a provider that cannot carry on with a large upload) or
   * cannot be downloaded (cut short, refused) is skipped: the copy of the database and every other
   * attachment still go up and still come down, and the copy still lists that file (the database
   * refers to it), so the other devices simply lack it until it arrives. The engine remembers, in
   * memory only, each such file, why it failed and when to try it again: 2 minutes after the first
   * failure, then twice as long after each further one, never more than an hour apart
   * (FILE_RETRY_FIRST_MS, FILE_RETRY_MAX_MS), so a large file that keeps failing is not sent in full
   * every minute for ever. status().files lists them for the screen. Only being signed out or
   * offline stops a check, because then nothing at all can move.
   *
   * WHAT THE ENGINE REQUIRES OF AN ADAPTER, AND WHAT IT TOLERATES (plan section 8)
   *   REQUIRES  list() returns EVERY file in the folder (all pages of a paged listing), each with
   *             the size in bytes the provider holds. A listing that leaves files out for good
   *             would make the engine take copies for missing; it then asks the person rather
   *             than receive, but it would ask needlessly.
   *   REQUIRES  put(name, bytes) never leaves a partial file under the final name. If a provider
   *             can (an upload cut off part-way that it keeps anyway), the listing must show that
   *             file with a size other than the bytes that were put: the engine records the size
   *             of every copy it uploads and takes an interrupted upload of its own as sent only
   *             at exactly that size. A copy of its own at another size is removed and sent again.
   *             (Another device's cut-short copy does not open: it is shown as a copy that cannot
   *             be used, and this device's data can still be kept.)
   *   TOLERATES a listing that lags behind a recent upload (its own or another device's). A
   *             listing that lacks a copy can never make this device receive in its place: when
   *             this device's base is missing and cleanup cannot have removed it, the engine looks
   *             again CONFIRM_DELAY_MS later, and only asks the person if it is still missing.
   *             A missing newer copy only delays a receive until the next check. A copy of this
   *             device's own whose upload it never heard back about (`pending`) and that the
   *             listing does not show is looked for again CONFIRM_DELAY_MS later before another
   *             copy is sent in its place: the upload may have arrived after all, and two copies
   *             from one device would make every other device ask which to keep.
   *   OPTIONAL  the account. accountKey() → a stable text naming the signed-in account (not shown to
   *             anyone), or null when it cannot be learned. With it, the engine remembers the account
   *             at set-up and join, and refuses a sign-in to any other account before it looks at
   *             that account's folder (a second account's empty folder must never be taken for "the
   *             synced copy is gone"). Without it, nothing is compared.
   *   OPTIONAL  the expected size. get(ref, { onProgress, expectedSize }) is given the size the listing
   *             showed for that file; an adapter may refuse a download that arrives at another size
   *             (kind 'other'). An adapter that ignores it works as before.
   *   OPTIONAL  progress within one file. For the copies of the database and the attachments it
   *             moves, the engine calls get(ref, { onProgress }) and put(name, bytes, { onProgress }).
   *             An adapter MAY call onProgress(bytesSoFar) while that one file is on its way (the
   *             bytes of that file moved so far, a plain number). It need not: an adapter that
   *             ignores the third argument works exactly as before, and the screen's progress then
   *             moves file by file. Whatever an adapter reports is only shown, never believed: a
   *             number above the file's size counts as its size, one below what was already counted
   *             is ignored, a call after the file finished is ignored, and a finished file always
   *             counts as its full size. (The key file and listings are never called with it.)
   *   OPTIONAL  choosing again. When the person starts set-up on a device that does not sync yet, the engine signs in
   *             with { interactive: true, choose: true }: an adapter that remembers a place (a folder) lets the person
   *             choose it again rather than using the remembered one. Without `choose` it keeps what it remembers.
   *   OPTIONAL  a place chosen again by a device that syncs. signIn may answer { picked: true } when the person chose the place
   *             in a window of the adapter's own (the folder this device remembers could not be found). The adapter then also
   *             offers keepPlace() and dropPlace(): it uses the chosen place for this sign-in only, remembers it at keepPlace(),
   *             and at dropPlace() forgets it and goes back to the place it remembers, which it never forgets because a wrong
   *             place was chosen. At Reconnect the engine keeps the place only if it holds THIS device's synced copy (its key
   *             file in force names this device's vault), and refuses it otherwise, before anything is written there (see
   *             checkPlace). The place a device syncs through is therefore the one the adapter remembers, and a place chosen
   *             again is recognised by what it holds; no file of the engine's or the adapter's names a place.
   *   OPTIONAL  a place gone for good. An 'auth' error may carry placeGone: true (the folder cannot be found, and has not been
   *             found for a while): the screen is told code 'place-gone', and offers Reconnect to choose the place again.
   *   OPTIONAL  a folder that another program fills. settleMs (a number of milliseconds) says that the files of the
   *             other devices reach this one through a program of the person's own (Google Drive for desktop, a sync app
   *             on a tablet), which may bring a file late, in pieces, or out of order. The engine then asks the person
   *             nothing (no question, no "no synced copy here") and takes no copy that does not open for "unreadable"
   *             until the folder has stayed exactly the same for settleMs, or has been waited for long enough (see "A
   *             FOLDER THAT ANOTHER PROGRAM FILLS" below). A listed size of null is unknown (a file another program holds
   *             for a moment), never "another size": nothing is removed or taken up on it. An adapter without settleMs is
   *             treated exactly as before.
   *   OPTIONAL  words. `words` may give the adapter's own sentence for 'no-copy-here', 'folder-not-empty',
   *             'still-arriving', 'vault-reset', 'bad-key-file' and 'bad-key-join' (text), and `wrongAccount(known, other)`
   *             for a sign-in to another place than the one this device syncs through. The engine uses its own sentence for
   *             anything the adapter does not give.
   *   Every error an adapter throws has kind 'auth', 'offline' or 'other'.
   */

  const STATE_KEY = 'sync:state';
  const KEYS_KEY = 'sync:key';
  // The keys of the vault this device synced with before its last reset or join (see "COPIES OF A VAULT THIS DEVICE LEFT").
  const RETIRED_KEYS_KEY = 'sync:key-retired';
  const STATE_VERSION = 1;
  const SNAP_FORMAT = 1;
  const FILE_FORMAT = 1;
  const SEND_DELAY_MS = 3000;     // a send starts this long after the last save reached storage
  // A folder that another program fills (an adapter with settleMs): while a question waits for the folder to stay the same,
  // the folder is looked at again at least this often, and a gap longer than SETTLE_GAP_MS between two looks (the computer
  // slept, the tab was in the background) starts the waiting again, because nobody saw the folder stay the same meanwhile.
  const SETTLE_LOOK_MS = 60 * 1000;
  const SETTLE_GAP_MS = 3 * 60 * 1000;
  const SETTLE_MAX_MS = 24 * 3600 * 1000;
  // A question held back for a folder that keeps changing is asked anyway once it has been held back this long in watched time
  // (a sync program that touches a file every few minutes, another device that sends all day): an hour, and never less than
  // six times the wait for a still folder. See "A FOLDER THAT ANOTHER PROGRAM FILLS".
  const HOLD_MAX_MS = 60 * 60 * 1000;
  const HOLD_MAX_FACTOR = 6;
  const CONFIRM_DELAY_MS = 10000; // a base missing from the folder is looked for again after this long, before anyone is asked
  const LATER_LIMIT = 3;          // checks in a row the database could not serve before the screen stops saying "Synced"
  const MAX_ROUNDS = 6;           // decisions inside one check (take up an own upload, look again, decide again)
  const MAX_RERUNS = 8;           // checks the engine may start by itself, one after another
  const MIN_PASSPHRASE = 12;      // characters a NEW passphrase needs (set up, change, reset); joining is never checked
  const FILE_RETRY_FIRST_MS = 2 * 60 * 1000;  // an attachment that failed to move is tried again this long after its first failure...
  const FILE_RETRY_MAX_MS = 60 * 60 * 1000;   // ...then twice as long after each further one, never more than this
  const MAX_NAMES = 100000;
  const ADAPTER_FUNCTIONS = ['signIn', 'signOut', 'account', 'list', 'get', 'put', 'remove'];
  const PORT_FUNCTIONS = ['localRev', 'hasUnsavedChanges', 'snapshot', 'replaceDatabase', 'onPersisted', 'inspectBytes',
    'isMemoryOnly', 'referencedUploadNames', 'listUploadNames', 'getUpload', 'saveUpload', 'deleteUpload', 'liveSummary'];
  // The questions that arise because this device's base is not in the folder. A listing that is
  // only behind looks exactly like that, so these are asked only once a second listing agrees.
  const CONFIRM_FIRST = new Set(['rolled-back', 'base-missing']);

  // Progress, for the screen only (see "progress" inside createEngine). No decision reads any of these.
  const PROGRESS_TELL_MS = 250;      // the screen is told of moving progress at most about four times a second
  const SPEED_SAMPLE_MS = 500;       // the speed is measured again at most every half second
  const ESTIMATE_AFTER_S = 2;        // no estimate before a transfer has run this long
  const ESTIMATE_MAX_S = 6 * 3600;   // an estimate of more than six hours is not given
  const SPEED_WEIGHT = 0.3;          // how much the newest stretch counts in the smoothed speed

  /* estimateTimeLeft: how many seconds a transfer still needs, or null when that cannot honestly be said.
   *
   * WHAT GOES IN (plain numbers the engine measures while files move):
   *   bytesTotal      how big everything in this transfer is, added up
   *   bytesDone       how much of it has arrived (or gone up) so far
   *   secondsElapsed  how many seconds the speed has been measured for: since the transfer started, or
   *                   since its list of files last grew (see "WHY IT STARTS AGAIN" below)
   *   previousSpeed   the speed this function answered last time, in bytes per second (null the first time)
   *   bytesSince      how many bytes moved since that last time (the first time: since the measuring started)
   *   secondsSince    how many seconds passed since that last time (the first time: since the measuring started)
   *
   * WHAT COMES OUT: { speed, secondsLeft }. The engine keeps `speed` and hands it back in next time as
   * previousSpeed. `secondsLeft` is what the screen turns into words ("About 2 minutes left"), or null.
   *
   * STEP BY STEP
   *   1. The speed of the stretch just past: bytesSince divided by secondsSince.
   *      Example: 3 MB in 2 seconds is 1.5 MB a second.
   *   2. Smoothing. The first time there is nothing to smooth with, so the speed is simply the speed of
   *      that first stretch (everything moved since the measuring started, divided by the seconds since).
   *      From then on the speed is moved 30 percent of the way from the old speed towards the speed of
   *      the stretch just past:
   *          new speed = old speed + 0.3 × (stretch's speed − old speed)
   *      Example: the old speed is 1.5 MB a second and the last stretch ran at 0.5 MB a second, so the
   *      new speed is 1.5 + 0.3 × (0.5 − 1.5) = 1.2 MB a second.
   *      Why: a connection is never steady. Without smoothing, one slow moment (another program using
   *      the network, a weak Wi-Fi spot) would make "2 minutes left" jump to "20 minutes left" and back
   *      again. With it, a short hiccup moves the number a little, and only a change that lasts moves it
   *      a lot. (This kind of running average is called an exponential moving average.)
   *   3. Time left = the bytes still to go divided by the speed, where the bytes still to go are
   *      bytesTotal − bytesDone.
   *      Example: 300 MB still to go at 1.2 MB a second is 250 seconds.
   *
   * WHEN IT SAYS NOTHING (secondsLeft is null)
   *   • Less than 2 seconds of measuring, or nothing has moved yet. The first moments (a file just
   *     starting) say almost nothing about the speed; a guess from them would be wild.
   *   • The speed is zero or not a real number (the connection has stalled). Dividing by it gives no answer.
   *   • The answer is more than 6 hours. A number that large means the connection has all but stopped,
   *     and it would not be believed anyway.
   *
   * WHY IT STARTS AGAIN (done by the engine, not here): a receive first fetches the copy of the database,
   * which is small, and only then learns which attachments it needs, which can be large. A small file is
   * slow for its size (each file costs a moment to ask for, whatever its size), so a speed measured on it
   * alone would make the attachments look like hours of work. So when the list of files grows after bytes
   * have moved, the measuring starts again from that moment, and for 2 seconds nothing is said.
   *
   * It is a pure function: the same numbers in always give the same answer out, and it reads no clock.
   */
  function estimateTimeLeft(input) {
    const o = isPlainObject(input) ? input : {};
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
    const total = num(o.bytesTotal); const done = num(o.bytesDone); const elapsed = num(o.secondsElapsed);
    const prev = num(o.previousSpeed); const since = num(o.bytesSince); const secs = num(o.secondsSince);
    let speed = prev >= 0 ? prev : null;
    if (secs > 0 && since >= 0) {
      const stretch = since / secs;                                              // step 1
      if (speed !== null) speed += SPEED_WEIGHT * (stretch - speed);             // step 2
      else if (since > 0) speed = stretch;                                       // step 2, the first time
    }
    if (speed !== null && !(Number.isFinite(speed) && speed >= 0)) speed = null;
    let secondsLeft = null;
    if (elapsed >= ESTIMATE_AFTER_S && done > 0 && speed !== null && speed > 0 && total >= 0) {
      const left = Math.max(0, total - done) / speed;                            // step 3
      if (Number.isFinite(left) && left <= ESTIMATE_MAX_S) secondsLeft = Math.ceil(left);
    }
    return { speed, secondsLeft };
  }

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
      s.pending ? [s.pending.id, s.pending.seq, s.pending.rev, s.pending.name, s.pending.size] : null, s.lastSyncedAt, s.keyName, s.owed || null,
      s.resetLeft || null, s.accountKey || null, s.accountName || null]);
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

  // Whether a database summary says "no data at all": every count it gives is zero. (The summary
  // of a received copy gives only the five counts the restore preview shows. A copy that holds
  // nothing but grants, which those five do not count, therefore reads as empty, and receiving it on
  // a device that holds data is asked about: the safe side.)
  function summaryEmpty(sum) {
    const counts = sum && sum.counts;
    if (!isPlainObject(counts)) return false;
    const values = Object.values(counts);
    return values.length > 0 && values.every((n) => Number(n) === 0);
  }

  const isOurName = (n) => typeof n === 'string' && !!(parseSnap(n) || parseKey(n) || parseFile(n));

  // Checks what is stored under sync:state and returns a fresh copy, or null when it is not a
  // state this version wrote. Nothing read from storage is trusted to have the right shape: the
  // decision rule refuses a malformed state, and a state that is only nearly right (a base with no
  // counter beside it) could make a device believe it has nothing to send. (A note `uploadsDue`
  // written by an earlier build is ignored: what attachments are missing is worked out afresh.)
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
      const size = p.size === undefined || p.size === null ? null : p.size;
      if (size !== null && !isRev(size)) return null;
      pending = { id: p.id, seq: p.seq, rev: p.rev, name: p.name, size };
    }
    let owed = null;
    if (s.owed !== null && s.owed !== undefined) {
      if (!Array.isArray(s.owed) || !s.owed.every((v) => typeof v === 'string' && ID_RE.test(v))) return null;
      if (new Set(s.owed).size !== s.owed.length) return null;
      owed = sortedIds(s.owed);
    }
    let resetLeft = null;
    if (s.resetLeft !== null && s.resetLeft !== undefined) {
      if (!Array.isArray(s.resetLeft) || s.resetLeft.length > MAX_NAMES || !s.resetLeft.every(isOurName)) return null;
      resetLeft = s.resetLeft.length ? s.resetLeft.slice() : null;
    }
    const keyName = s.keyName === undefined || s.keyName === null ? null : s.keyName;
    if (keyName !== null && !parseKey(keyName)) return null;
    const lastSyncedAt = s.lastSyncedAt === undefined || s.lastSyncedAt === null ? null : s.lastSyncedAt;
    if (lastSyncedAt !== null && typeof lastSyncedAt !== 'string') return null;
    // The account (added later: a state written before it has neither, and nothing is compared for it).
    const textOrNull = (v, n) => (typeof v === 'string' && v ? cap(v, n) : null);
    if (s.accountKey !== undefined && s.accountKey !== null && typeof s.accountKey !== 'string') return null;
    if (s.accountName !== undefined && s.accountName !== null && typeof s.accountName !== 'string') return null;
    return {
      v: STATE_VERSION, enabled: s.enabled, adapterId: s.adapterId, vaultId: s.vaultId, deviceId: s.deviceId,
      deviceName: cap(s.deviceName, 60), base: s.base, baseSeq, syncedRev, pending,
      lastSyncedAt: lastSyncedAt === null ? null : cap(lastSyncedAt, 40), keyName, owed, resetLeft,
      accountKey: textOrNull(s.accountKey, 200), accountName: textOrNull(s.accountName, 120),
      // When a copy from another device last arrived (only a folder that another program fills writes it; see the engine).
      ...(typeof s.lastReceivedAt === 'string' && s.lastReceivedAt ? { lastReceivedAt: cap(s.lastReceivedAt, 40) } : {}),
    };
  }

  // One listing of the folder: every name once, and for each name what the adapter needs to fetch
  // or remove it, and the size the provider holds. (A provider that allows two files of one name
  // gives two entries; both are kept, so that removing the name removes both.)
  function folderView(entries) {
    const refs = new Map();
    const sizes = new Map();
    const add = (name, ref, size) => {
      if (!refs.has(name)) { refs.set(name, []); sizes.set(name, []); }
      refs.get(name).push(ref);
      sizes.get(name).push(Number.isInteger(size) && size >= 0 ? size : null);
    };
    for (const e of Array.isArray(entries) ? entries : []) {
      if (!e || typeof e.name !== 'string') continue;
      add(e.name, e.ref, e.size);
    }
    return {
      names: () => Array.from(refs.keys()),
      has: (name) => refs.has(name),
      refs: (name) => refs.get(name) || [],
      sizes: (name) => sizes.get(name) || [],
      add,
      drop: (name) => { refs.delete(name); sizes.delete(name); },
    };
  }

  const refuse = (code, message) => ({ ok: false, code, message });

  // What the database says when it cannot do something right now: a save is still running, timed
  // out or failed. Once is a busy moment; the next check simply tries again (see `later`).
  const isLater = (e) => !!e && (e.code === 'save-failed' || e.code === 'save-timeout' || e.code === 'busy' || e.dbSaveTimedOut === true);
  // The database refusing because this tab is not the one that saves.
  const isReadOnlyError = (e) => !!e && e.dbReadOnly === true;

  // The sentences for the refusals the engine words itself. Plain text; the screen escapes it.
  const SAYS = {
    'vault-exists': 'This cloud folder already holds a synced copy. Join it with its passphrase.',
    'folder-not-empty': 'This cloud folder holds synced copies but no key for them. On a device where Device Sync is already set up, use Reset Cloud Copy in Settings. If no device is set up, delete this app\'s hidden data from the Google account and set up again.',
    'no-vault': 'This cloud folder holds no synced copy yet. Set up sync on this device first.',
    'not-set-up': 'Sync is not set up on this device.',
    'read-only': 'Another tab of the app is the one that saves. Use that tab.',
    unavailable: 'Device sync is not available here.',
    'no-conflict': 'There is nothing to decide right now.',
    'conflict-changed': 'The cloud copy changed while you were deciding. Look at both sides again.',
    'cannot-use-theirs': 'The other device\'s copy cannot be used on this device.',
    'not-offered': 'That copy is not one of the choices. Look at the choices again.',
    'nothing-to-keep': 'This device holds nothing the newest copies lack, so keeping its data would only undo the other devices\' changes. Use one of the newest copies instead.',
    'changed-elsewhere': 'The passphrase was changed from another device at the same moment. Try again.',
    'too-many-keys': 'The passphrase has been changed too many times for this folder. Reset the cloud copy.',
    'unknown-adapter': 'That cloud storage is not available in this app.',
    'already-set-up': 'Turn sync off on this device before choosing another cloud storage.',
    'bad-state': 'What this device remembers about sync cannot be used. Join the synced copy again on this device.',
    'weak-passphrase': 'A passphrase needs at least 12 characters.',
    'cannot-save': 'This device cannot save its changes right now, so nothing can be sent or received. Sync tries again by itself.',
    'cleanup-pending': 'The new cloud copy is in force, but some old files could not be removed yet. The next check removes them and then sends this device\'s data.',
    'changed-since-choice': 'Nothing was replaced: this device\'s data changed after you chose. Look at both sides again and choose again.',
    'not-now': 'Nothing was replaced: something else was open or running on this device at that moment. Choose again when it has finished.',
    'cannot-save-now': 'Nothing was replaced: this device could not save its own changes just now. Try again in a moment.',
    'still-arriving': 'Files from another device are still arriving in the sync folder: the program that keeps the folder in step may still be copying them. Wait a few minutes, then try again.',
    'vault-reset': 'The cloud copy was reset from another device. Join it again on this device with the new passphrase.',
    'bad-key-file': 'The key file in the cloud folder cannot be read.',
    'bad-key-join': 'The key file in the cloud folder cannot be read, so this device cannot join. On a device where Device Sync is set up, use Reset Cloud Copy.',
    'no-copy-here': 'The cloud storage holds no synced copy. First check that this device is signed in to the same account as before: if it is not, click Reconnect and choose that account. If the synced copy really is gone, start it again from this device with Reset Cloud Copy, or join again from a device that still syncs.',
  };
  // A sign-in to another account than the one this device syncs through. Built from the two account names
  // (from the cloud storage: the screen escapes them); the chapter quotes the words around them.
  function wrongAccountSays(known, other) {
    const them = other ? ' (' + other + ')' : '';
    return known
      ? 'This device syncs through ' + known + ', but the sign-in was to another account' + them + '. Nothing was changed. Click Reconnect and sign in as ' + known + '.'
      : 'The sign-in was to another account' + them + ' than the one this device syncs through. Nothing was changed. Click Reconnect and sign in with the account this device was set up with.';
  }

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
   *   iterations  the passphrase rounds of a NEW key file. For tests only (so they run fast): the
   *               app's own engine (Sync.start) never passes it, and nothing the screen calls can,
   *               so every key file the app writes uses the default 600,000.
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
    const iterations = readIterations(o.iterations, DEFAULT_ITERATIONS);
    let gate = typeof o.gate === 'function' ? o.gate : null;

    // What this device remembers (a copy of what is stored under sync:state) and the unlocked keys.
    let loaded = false;
    let st = null;
    let keys = null;
    let broken = false;        // something is stored but cannot be used: sync must be set up again here

    // What the screen is told.
    let phase = 'off';
    let problem = null;        // { code, message } (and for app-update the other device's name and app) for the states that carry one
    let activity = null;       // null | 'checking' | 'sending' | 'receiving'
    let account = null;
    let signedIn = false;

    // Kept between checks so that nothing is downloaded twice.
    let question = null;       // the standing conflict: { sig, tips, info, copies (id → opened copy) }
    const copies = new Map();  // copies already downloaded and opened, by name (what a name holds never changes)
    let cacheVault = null;     // the vault the two caches below (and `copies`) belong to
    const codes = new Map();   // storage key → the attachment's name in the folder
    const badFiles = new Set(); // attachment files in the folder that did not open (name and ref)
    let foreignKey = null;     // the name of a key file already found to belong to another vault
    let suspect = null;        // a base found missing once, waiting to be looked for again: { sig, ripe, handle }
    let laterStreak = 0;       // checks in a row the database could not serve
    let laterThisCheck = false;
    let pendingLook = null;    // this device's own upload, unheard-of and not listed, waiting to be looked for again: { name, ripe, handle }
    const refusedUploads = new Set(); // names of this device's copies whose upload the cloud storage answered with a refusal
    // Attachments that failed to move, by storage key: { direction: 'sending' | 'receiving', fails, ready, handle, message }.
    // In memory only (see "ONE FILE NEVER HOLDS UP THE REST" at the top of this section).
    const fileTrouble = new Map();
    let accountKeyNow = null;  // the signed-in account as accountKey() named it (null: not known)
    // The keys of the vault this device left at its last reset or join, and what was learnt with them (see "COPIES OF A VAULT
    // THIS DEVICE LEFT" below).
    let retired = null;
    const retiredCodes = new Map();      // storage key → the attachment's name in the folder under the retired keys
    const retiredKeyFiles = new Set();   // key files (name and ref) already read for the retired vault

    /* A FOLDER THAT ANOTHER PROGRAM FILLS (an adapter with settleMs, see the contract above).

       The other devices' files reach such a folder through a program of the person's own, which may bring a file late, bring
       it in pieces (empty first, then half, then whole), bring the copies of a chain out of order, or remove old copies before
       the newer ones have arrived. Each of those, seen at the wrong moment, looks like a reason to ask the person something:
       a copy that does not open, two "newest" copies, a copy whose parent is missing, a base that is gone, no key file at all.
       THE RULE: on such a folder no question is put to the person (and no "the folder holds no synced copy") until the
       folder has stayed exactly the same, every file with the same name, size and time, for settleMs (10 minutes for the
       folder connection). While it keeps changing, files are still arriving, and the engine waits and looks again by itself.
       Nothing is sent or received on the strength of such a moment either: a copy that does not open is never received, and
       a question that waits is a question, so this device's own changes stay unsent and unchanged meanwhile. Only the time
       the engine actually WATCHED counts: a gap of more than SETTLE_GAP_MS between two looks starts the wait again.
       Example: a copy arrives empty at 10:00, half at 10:01 and whole at 10:02: each look sees another size, so nothing is
       asked, and at 10:02 the copy opens and is received. A copy stuck half-way since 10:01 is asked about at 10:11.
       "The same" includes each file's time: a file rewritten with the same size is still a file being written (a program
       that sets the full size first and fills it in afterwards), so a change of time alone starts the wait again.
       THE WAIT HAS AN END. A folder that never stays the same (a sync program that touches one file every few minutes, another
       device that sends all day) would otherwise keep the question back for ever, and this device's own change unsent with it.
       So once questions have been held back for holdMax of watched time without a break (an hour for the folder connection;
       a check that held nothing back ends the count), the folder counts as settled: the question is asked, and it says that
       files may still be arriving (`arriving` in what the conflict dialog is shown). Gaps in the watching do not count here
       either. A key file that has stayed exactly as it is for settleMs and still does not open is damaged (see keyGivenUp).
       An adapter without settleMs is not affected by anything in this block. */
    const settleMs = Number.isFinite(adapter.settleMs) && adapter.settleMs > 0 ? Math.min(adapter.settleMs, SETTLE_MAX_MS) : 0;
    const holdMax = settleMs ? Math.max(HOLD_MAX_MS, HOLD_MAX_FACTOR * settleMs) : 0;
    let still = null;          // { sig, since, lastLook }: the folder as last listed, and since when it has looked exactly so
    let heldFor = null;        // { watched, last }: how long questions have been held back without a break, in watched time
    let holdTimer = null;      // the next look while a question waits for the folder to stay the same
    let holdingNow = false;    // this check held a question back (the screen says it is waiting for files)
    let holding = false;       // the last check did
    const keyTrouble = new Map(); // a key file (its reference) that did not open → when this engine first saw it so

    // The adapter's own sentence for a code where it gives one, else the engine's.
    function say(code) {
      const w = isPlainObject(adapter.words) ? adapter.words[code] : null;
      return typeof w === 'string' && w ? cap(w, 300) : SAYS[code];
    }
    function sayWrongAccount(known, other) {
      const fn = isPlainObject(adapter.words) ? adapter.words.wrongAccount : null;
      if (typeof fn === 'function') {
        try { const t = fn(known, other); if (typeof t === 'string' && t) return cap(t, 300); } catch (_) { /* the engine's own words */ }
      }
      return wrongAccountSays(known, other);
    }

    // The folder as one text: every name with its sizes and references (a reference may carry the file's time), sorted.
    function folderSig(folder) {
      return folder.names().slice().sort().map((n) => n + '\u0000' + folder.sizes(n).join(',') + '\u0000' + folder.refs(n).map(String).join(',')).join('\u0001');
    }
    // Notes one look at the folder. The quiet time starts again when the folder differs from the last look, and when the last
    // look is too long ago (or the clock went backwards) for the folder to have been watched in between.
    function noteLook(folder) {
      if (!settleMs) return;
      const sig = folderSig(folder);
      const now = clock();
      if (!still || still.sig !== sig || now - still.lastLook > SETTLE_GAP_MS || now < still.lastLook) still = { sig, since: now, lastLook: now };
      else still.lastLook = now;
    }
    // Whether the folder has stayed exactly the same for settleMs of watching.
    const stillLongEnough = () => !!still && clock() - still.since >= settleMs;
    // Whether questions have been held back for holdMax of watched time (see THE WAIT HAS AN END).
    const heldTooLong = () => !!heldFor && heldFor.watched >= holdMax;
    // Whether a question may be put to the person now: always for an ordinary cloud; for a folder another program fills, once
    // the folder has stayed the same for settleMs, or once questions have been held back for holdMax.
    const settled = () => !settleMs || stillLongEnough() || heldTooLong();
    // Whether a key file that does not open (by its reference: name, size and time) is damaged rather than still arriving:
    // always for an ordinary cloud; for a folder, once the folder has settled, or once this very file has stayed exactly as it
    // is, and unopenable, for settleMs since this engine first saw it so (the rest of the folder may keep changing meanwhile).
    function keyGivenUp(ref) {
      if (!settleMs || settled()) return true;
      const k = String(ref);
      const now = clock();
      if (!keyTrouble.has(k) || keyTrouble.get(k) > now) keyTrouble.set(k, now);
      if (keyTrouble.size > 50) keyTrouble.delete(keyTrouble.keys().next().value);
      return now - keyTrouble.get(k) >= settleMs;
    }
    // Holds a question back: nothing is asked, a question shown about another state of the folder is withdrawn (it is about a
    // folder that has changed since), a fault an earlier check reported is over (this check reached the folder), and the
    // folder is looked at again within SETTLE_LOOK_MS. The time spent holding is counted (heldFor), in watched time only.
    function holdForFolder() {
      holdingNow = true;
      const now = clock();
      if (!heldFor || now < heldFor.last) heldFor = { watched: 0, last: now };
      else {
        if (now - heldFor.last <= SETTLE_GAP_MS) heldFor.watched += now - heldFor.last;
        heldFor.last = now;
      }
      if (phase === 'conflict') { question = null; setPhase('synced'); }
      else if (phase === 'error' || phase === 'offline' || phase === 'needs-sign-in') setPhase('synced');
      if (holdTimer !== null) timers.clear(holdTimer);
      const left = still ? settleMs - (clock() - still.since) : settleMs;
      holdTimer = timers.set(() => { holdTimer = null; if (alive) request(); }, Math.max(1000, Math.min(SETTLE_LOOK_MS, left)));
    }
    function clearHold() {
      if (holdTimer !== null) timers.clear(holdTimer);
      holdTimer = null;
    }
    // False once stop() was called: from then on this engine writes nothing (see checkpoint) and tells the
    // screen nothing, and the app builds a new engine only once this one's last step has ended (idle).
    let alive = true;
    // Aborted (and replaced) when sync is turned off or the engine stops: see cloud().
    let aborter = typeof AbortController === 'function' ? new AbortController() : null;
    function abortTransfers(renew) {
      if (aborter) { try { aborter.abort(); } catch (_) { /* nothing in flight */ } }
      aborter = renew && typeof AbortController === 'function' ? new AbortController() : null;
    }

    const changeListeners = new Set();
    const appliedListeners = new Set();
    const applyingListeners = new Set();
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

    // Whether this device holds any data: one of the five counts the restore preview shows is not
    // zero, or there is a grant (the one kind of record a person can add that those five do not
    // count; asked only of a database that can be asked). "Cannot tell" is answered "it holds
    // data": then the person is asked, and nothing is replaced.
    function holdsData() {
      try {
        const s = db.liveSummary();
        const counts = s && s.counts;
        if (!isPlainObject(counts)) return true;
        const values = Object.values(counts);
        if (!values.length || !values.every((n) => n === 0)) return true;
        if (typeof db.row === 'function') {
          const r = db.row('SELECT COUNT(*) AS c FROM grants');
          if (!r || Number(r.c) !== 0) return true;
        }
        return false;
      } catch (_) { return true; }
    }

    // Whether this device is an installation nobody has changed: no data, AND a save counter of 0.
    // (A device where only Settings were configured holds no records, but its counter moved: it is
    // not empty, and it is asked before anything replaces those Settings.) Only an empty device
    // receives the cloud copy without being asked when it joins.
    function localEmpty() {
      if (holdsData()) return false;
      try { return db.localRev() === 0; } catch (_) { return false; }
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
        error: problem ? { ...problem } : null,
        conflict: phase === 'conflict' && question ? JSON.parse(JSON.stringify(question.info)) : null,
        progress: progressNow(),
        files: filesNow(),
        // Only while a question waits for a folder that another program fills to stay the same (see above).
        ...(holding && settleMs ? { waiting: 'arriving' } : {}),
        // A folder that another program fills: when this device last received a copy made on another device. A folder that
        // nothing carries any more (a copy of the sync folder, chosen by mistake) looks "Synced" on both devices while nothing
        // travels; this time is how a person notices (the card shows it).
        ...(settleMs ? { lastReceivedAt: st && st.lastReceivedAt ? st.lastReceivedAt : null } : {}),
      };
    }

    /* ---------------------------------------------------------------- attachments that could not move

       One attachment that cannot be uploaded or downloaded is skipped, never allowed to stop the rest (see
       "ONE FILE NEVER HOLDS UP THE REST" above). What is remembered about it, and when it is tried again: */

    // The attachments that could not be sent or received yet, for the screen: [{ key, direction, message }]
    // (the storage key, as the database's file record holds it; the screen looks the file's name up).
    function filesNow() {
      const out = [];
      for (const [key, t] of fileTrouble) {
        if (out.length >= 20) break;
        out.push({ key, direction: t.direction, message: t.message });
      }
      return out;
    }
    // Remembers that one attachment failed to move, and when to try it again: FILE_RETRY_FIRST_MS after the
    // first failure, then twice as long after each further one, at most FILE_RETRY_MAX_MS. When the wait is
    // over a check is asked for (as for a missing base), so the file goes as soon as it may.
    function fileFailedToMove(storageKey, direction, e) {
      const was = fileTrouble.get(storageKey);
      const fails = was && was.direction === direction ? was.fails + 1 : 1;
      const wait = Math.min(FILE_RETRY_MAX_MS, FILE_RETRY_FIRST_MS * Math.pow(2, fails - 1));
      const message = cap(e && typeof e.message === 'string' ? e.message : '', 300) || 'The cloud storage did not take the file.';
      forgetFile(storageKey);
      const t = { direction, fails, ready: false, handle: null, message };
      t.handle = timers.set(() => {
        t.handle = null;
        if (fileTrouble.get(storageKey) !== t || !alive) return;
        t.ready = true;
        request();
      }, wait);
      fileTrouble.set(storageKey, t);
    }
    // Whether an attachment may be tried now (it has not failed, or its wait is over).
    function mayTryFile(storageKey, direction) {
      const t = fileTrouble.get(storageKey);
      return !t || t.direction !== direction || t.ready;
    }
    function forgetFile(storageKey) {
      const t = fileTrouble.get(storageKey);
      if (t && t.handle !== null) timers.clear(t.handle);
      fileTrouble.delete(storageKey);
    }
    function forgetAllFiles() {
      for (const key of Array.from(fileTrouble.keys())) forgetFile(key);
    }
    // Forgets the attachments that need nothing any more in that direction (sent, received, no longer referred
    // to, no longer stored here): `still` is the set of storage keys that still need moving that way.
    function forgetFilesExcept(direction, still) {
      for (const [key, t] of Array.from(fileTrouble)) if (t.direction === direction && !still.has(key)) forgetFile(key);
    }

    /* ---------------------------------------------------------------- progress (for the screen only)

       While files move, status().progress says how far along the transfer is:
         { direction: 'sending' | 'receiving', filesDone, filesTotal, bytesDone, bytesTotal, secondsLeft }
       and it is null whenever nothing is being transferred (a check that only lists the folder never
       has one). The copy of the database and every attachment of the transfer are its files. Each file is
       planned, with its size, before the first byte moves: for a send the size of what will be uploaded
       (an attachment's size as stored here, the copy's size once it is sealed, and until then the size of
       the copy this device last sent), for a receive the size the folder listing gives. A receive learns
       which attachments it needs only once it has opened the copy, so its total grows once, after the
       first file (and the measuring of its speed starts again then: see planned).
       What this holds is numbers only: no file name, no device name, no key. NOTHING THE ENGINE DECIDES
       READS IT. The functions below are called beside the steps that move files and change nothing else;
       every one of them ignores a file that is not part of the transfer now shown (a late call from an
       adapter, a transfer that already ended). */
    const moving = { sending: null, receiving: null };
    let movingNow = null;          // the direction shown, or null
    let progressTimer = null;      // a waiting "tell the screen" (see progressMoved)
    let progressToldAt = -Infinity;

    const sizeOf = (n) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
    const byteLength = (raw) => { const b = toBytes(raw); return b ? b.length : 0; };
    const live = (f) => !!f && !f.finished && moving[f.t.direction] === f.t;
    const totals = (t) => {
      let bytesDone = 0; let bytesTotal = 0; let filesDone = 0;
      for (const f of t.files) { bytesDone += f.done; bytesTotal += f.size; if (f.finished) filesDone++; }
      return { bytesDone, bytesTotal, filesDone };
    };

    function progressNow() {
      const t = movingNow ? moving[movingNow] : null;
      if (!t || !t.files.length) return null;
      const { bytesDone, bytesTotal, filesDone } = totals(t);
      return { direction: t.direction, filesDone, filesTotal: t.files.length, bytesDone, bytesTotal, secondsLeft: t.secondsLeft };
    }

    // The transfer in one direction, started now if there is none.
    function transferOf(direction) {
      let t = moving[direction];
      if (!t) {
        t = { direction, files: [], startedAt: clock(), sampleAt: null, sampleBytes: 0, speed: null, secondsLeft: null, database: null, known: 0 };
        moving[direction] = t;
      }
      if (!movingNow || !moving[movingNow]) movingNow = direction;
      return t;
    }

    // Adds one file to a transfer. The screen is told by the caller, once the whole batch is planned.
    function planFile(direction, size) {
      const t = transferOf(direction);
      const f = { t, size: sizeOf(size), done: 0, finished: false };
      t.files.push(f);
      return f;
    }

    // The copy of the database in a send, planned once per transfer: planned early (when attachments go
    // up first) with the size of the copy this device last sent, and given its real size when sealed.
    function planDatabase(size) {
      const t = transferOf('sending');
      if (!live(t.database)) t.database = planFile('sending', size);
      return t.database;
    }

    // The real size of a file, known only now (an upload, once it is sealed). Only before any of its bytes
    // were counted, so what was counted never goes backwards.
    function fileSized(f, size) {
      if (live(f) && f.done === 0) f.size = sizeOf(size);
    }

    // The bytes of one file moved so far, as an adapter reports them. Never above the file's size, never
    // backwards.
    function fileBytes(f, n) {
      if (!live(f) || typeof n !== 'number' || !Number.isFinite(n)) return;
      const v = Math.min(f.size, Math.max(0, Math.floor(n)));
      if (v <= f.done) return;
      f.done = v;
      movingNow = f.t.direction;
      sample(f.t);
      progressMoved();
    }

    // A file arrived (or went up): it counts as its full size, whatever was reported. A file whose size
    // the listing did not give counts as the bytes that actually arrived.
    function fileFinished(f, actual) {
      if (!live(f)) return;
      if (f.size === 0) f.size = sizeOf(actual);
      f.done = f.size;
      f.finished = true;
      movingNow = f.t.direction;
      sample(f.t);
      progressMoved();
    }

    // A planned file that is not moved after all (no longer stored here, not in the folder): it leaves the totals.
    function fileDropped(f) {
      if (!live(f)) return;
      const i = f.t.files.indexOf(f);
      if (i >= 0) f.t.files.splice(i, 1);
      f.finished = true;
      progressMoved();
    }

    // Ends the transfer in one direction (done, failed, stopped or waiting): the screen is told at once.
    function endTransfer(direction) {
      if (!moving[direction]) return;
      moving[direction] = null;
      if (movingNow === direction) movingNow = moving.sending ? 'sending' : moving.receiving ? 'receiving' : null;
      if (!moving.sending && !moving.receiving && progressTimer !== null) { timers.clear(progressTimer); progressTimer = null; }
      tell();
    }
    function endTransfers() { endTransfer('sending'); endTransfer('receiving'); }

    // Measures the speed again (at most every SPEED_SAMPLE_MS) and works out the time left from it
    // (estimateTimeLeft, above). `t.startedAt` and `t.sampleBytes` say where the measuring started.
    function sample(t) {
      const now = clock();
      if (t.sampleAt !== null && now - t.sampleAt < SPEED_SAMPLE_MS) return;
      const { bytesDone, bytesTotal } = totals(t);
      const r = estimateTimeLeft({
        bytesTotal, bytesDone, secondsElapsed: (now - t.startedAt) / 1000, previousSpeed: t.speed,
        bytesSince: bytesDone - t.sampleBytes, secondsSince: (now - (t.sampleAt === null ? t.startedAt : t.sampleAt)) / 1000,
      });
      t.speed = r.speed;
      t.secondsLeft = r.secondsLeft;
      t.sampleAt = now;
      t.sampleBytes = bytesDone;
    }

    // A batch of files was planned. When bytes have already moved in this transfer (a receive that has
    // just opened its copy and now knows its attachments), the measuring starts again from here: a speed
    // measured on a small first file says little about large ones (see "WHY IT STARTS AGAIN" at
    // estimateTimeLeft), so nothing is said about time for the next 2 seconds. Then the screen is told.
    function planned(direction) {
      const t = moving[direction];
      if (t) {
        const { bytesDone } = totals(t);
        if (t.files.length > t.known && bytesDone > 0) {
          t.startedAt = clock(); t.sampleAt = null; t.sampleBytes = bytesDone; t.speed = null; t.secondsLeft = null;
        }
        t.known = t.files.length;
      }
      progressMoved();
    }

    // Tells the screen that progress moved, at most once every PROGRESS_TELL_MS: a burst of reports from an
    // adapter is one redraw, and the last of them is never lost (a wait is set for it).
    function progressMoved() {
      if (progressTimer !== null) return;
      const now = clock();
      const wait = PROGRESS_TELL_MS - (now - progressToldAt);
      if (!(wait > 0)) { progressToldAt = now; tell(); return; }
      progressTimer = timers.set(() => { progressTimer = null; progressToldAt = clock(); tell(); }, wait);
    }

    // The third argument of get and put for a file of the transfer (see the adapter contract above).
    const withProgress = (f) => ({ onProgress: (n) => { try { fileBytes(f, n); } catch (_) { /* only shown */ } } });
    // The second argument of get: progress, and the size the listing showed (an adapter may refuse a download
    // that arrives at another size; see the adapter contract).
    const getOptions = (f, listed) => (Number.isInteger(listed) && listed >= 0 ? { ...withProgress(f), expectedSize: listed } : withProgress(f));

    // Tells the listeners, once per real change. Each gets its own copy, and one that throws
    // stops neither the others nor the engine.
    function tell() {
      if (!alive) return;   // a stopped engine speaks for nothing the screen shows
      let text;
      try { text = JSON.stringify(status()); } catch (_) { return; }
      if (text === lastTold) return;
      lastTold = text;
      for (const fn of Array.from(changeListeners)) {
        try { fn(JSON.parse(text)); } catch (_) { /* a listener's own fault */ }
      }
    }

    // Tells the listeners of a set, each with its own copy; one that throws stops nothing.
    function announce(set, info) {
      for (const fn of Array.from(set)) {
        try { fn({ ...info }); } catch (_) { /* a listener's own fault */ }
      }
    }

    function setPhase(p, err) {
      phase = p;
      if (!err) { problem = null; return; }
      problem = { code: cap(String(err.code || 'failed'), 40), message: cap(String(err.message || ''), 300) || 'Sync could not finish.' };
      if (typeof err.deviceName === 'string') problem.deviceName = cap(err.deviceName, 80);
      if (typeof err.app === 'string') problem.app = cap(err.app, 20);
    }

    const errorOf = (e) => ({
      code: e && e.code === 'wrong-account' ? 'wrong-account' : e && e.placeGone === true ? 'place-gone' : e && e.kind === 'auth' ? 'sign-in-needed' : e && e.kind === 'offline' ? 'offline' : e && e.kind === 'other' ? 'cloud-error'
        : isReadOnlyError(e) ? 'read-only' : e && e.dbSaveTimedOut === true ? 'save-timeout' : e && typeof e.code === 'string' ? e.code : 'failed',
      message: (e && typeof e.message === 'string' && e.message) || 'Sync could not finish.',
    });

    // The database could not serve this check (a save still running, slow or failing). Once is a
    // busy moment, not a state to show: what was not sent is still "not sent", and the next check
    // tries again. But LATER_LIMIT checks in a row mean that nothing this device changes can be
    // saved or sent, and the screen must not go on saying "Synced".
    function later() {
      laterThisCheck = true;
      laterStreak += 1;
      if (laterStreak >= LATER_LIMIT) setPhase('error', { code: 'cannot-save', message: SAYS['cannot-save'] });
    }

    // How a check ends when something went wrong. Signed out and offline are ordinary states, not
    // faults: the app keeps working on its own data and the next check picks up where this one
    // stopped. Nothing here touches what is stored.
    function fail(e) {
      if (e === CANCELLED || isReadOnlyError(e)) return;
      if (isLater(e)) { later(); return; }
      if (e && e.kind === 'auth') setPhase('needs-sign-in', errorOf(e));
      else if (e && e.kind === 'offline') setPhase('offline', errorOf(e));
      else setPhase('error', errorOf(e));
    }

    function clearSuspect() {
      if (suspect && suspect.handle !== null) timers.clear(suspect.handle);
      suspect = null;
    }

    function forgetDownloads() {
      question = null;
      copies.clear();
      clearSuspect();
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
      // The keys of the vault this device left (see "COPIES OF A VAULT THIS DEVICE LEFT"): only beside keys of another vault.
      const wasRetired = retired;
      retired = null;
      if (keys) {
        try {
          const r = readKeys(await db.syncStore.get(RETIRED_KEYS_KEY));
          if (r.vaultId !== keys.vaultId) retired = r;
        } catch (_) { retired = null; }
      }
      if (!retired || !wasRetired || wasRetired.vaultId !== retired.vaultId) { retiredCodes.clear(); retiredKeyFiles.clear(); }
      // What was learnt about the folder belongs to one vault.
      if (keys && keys.vaultId !== cacheVault) { copies.clear(); codes.clear(); badFiles.clear(); forgetAllFiles(); question = null; cacheVault = keys.vaultId; }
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

    // Stops a check between two steps when sync is being turned off, this tab may no longer write
    // (another tab took over) or this engine was stopped (a newer one takes over). Called before every
    // write to the device and to the cloud, and so after every wait: whatever was in flight when the
    // engine stopped, nothing after it is written.
    function checkpoint() {
      if (!alive || stopping > 0 || isReadOnly()) throw CANCELLED;
    }

    async function saveState(next) {
      checkpoint();
      await db.syncStore.set(STATE_KEY, next);
      st = next;
    }

    /* ---------------------------------------------------------------- the cloud */

    // Every call to the provider goes through here, so every failure has one of three kinds:
    // auth (the person must reconnect), offline (try again later), other (show the message).
    //
    // Each transfer and listing also carries `signal`, an AbortSignal that is aborted when sync is turned
    // off on this device or this engine is stopped: an adapter that honours it stops a long upload or
    // download at once (it then fails with code 'cancelled'), so Turn Off never waits for one. A transfer
    // stopped that way is "stopped", never an error to show. An adapter that ignores the option is unaffected.
    const OPTIONS_AT = { list: 1, get: 1, remove: 1, put: 2 };
    async function cloud(op, ...args) {
      const ctl = aborter;
      if (ctl && Object.prototype.hasOwnProperty.call(OPTIONS_AT, op)) {
        const i = OPTIONS_AT[op];
        while (args.length < i) args.push(undefined);
        args[i] = { ...(isPlainObject(args[i]) ? args[i] : {}), signal: ctl.signal };
      }
      try { return await adapter[op](...args); }
      catch (e) {
        if ((ctl && ctl.signal.aborted) || (e && e.code === 'cancelled')) throw CANCELLED;
        const kind = e && (e.kind === 'auth' || e.kind === 'offline') ? e.kind : 'other';
        const err = syncError('cloud-' + kind, cap(e && typeof e.message === 'string' ? e.message : '', 300) || 'The cloud storage did not answer as expected.');
        err.kind = kind;
        // The place this device syncs through cannot be found (see "a place gone for good" in the contract).
        if (kind === 'auth' && e.placeGone === true) err.placeGone = true;
        if (kind === 'auth') signedIn = false;
        throw err;
      }
    }

    // Signs in, and makes sure it is the account this device syncs through.
    //
    // A person can pick any of their accounts in the provider's sign-in window. Another account has a
    // folder of its own, usually empty; taken for this device's folder, it would read as "the synced copy is
    // gone", and setting up again there would start a second history that the other devices never see,
    // while every device went on saying "Synced". So when the adapter can name the account (accountKey) and
    // this device remembers the one it set up or joined with, any other account is refused HERE, before a
    // single file of it is listed: the device is signed out again, nothing it holds is touched, and the
    // screen says which account to sign in with. When either is not known, nothing is compared.
    //
    // `verify` (Reconnect): a place the person chose again in the adapter's window is checked before it is used (checkPlace).
    async function signIn(interactive, choose, verify) {
      const r = await cloud('signIn', choose ? { interactive: !!interactive, choose: true } : { interactive: !!interactive });
      const picked = !!(r && r.picked === true);
      signedIn = true;
      try { const a = await adapter.account(); account = typeof a === 'string' ? cap(a, 120) : null; } catch (_) { account = null; }
      accountKeyNow = await readAccountKey();
      if (st && st.enabled && st.accountKey && accountKeyNow && accountKeyNow !== st.accountKey) {
        const other = account;
        signedIn = false;
        account = st.accountName || null;
        try { await adapter.signOut(); } catch (_) { /* signing out of the wrong account is a courtesy */ }
        const e = syncError('wrong-account', sayWrongAccount(st.accountName, other));
        e.kind = 'auth';
        throw e;
      }
      if (picked && verify && st && st.enabled && keys) await checkPlace();
    }

    // The adapter's keepPlace / dropPlace (see "a place chosen again by a device that syncs"): nothing for an adapter without them.
    async function keepPlace() {
      if (typeof adapter.keepPlace === 'function') { try { await adapter.keepPlace(); } catch (_) { /* remembered only in this tab */ } }
    }
    async function dropPlace() {
      if (typeof adapter.dropPlace === 'function') { try { await adapter.dropPlace(); } catch (_) { /* nothing was remembered */ } }
      try { const a = await adapter.account(); account = typeof a === 'string' ? cap(a, 120) : null; } catch (_) { account = null; }
    }

    /* checkPlace: a device that syncs chose its place again (Reconnect, when the folder it remembers could not be found). Before
       anything is written there or read from there, the place must hold THIS device's synced copy: its key file in force must
       name this device's vault. Then the place is kept and remembered (the folder in its new place). Otherwise it is dropped,
       the place remembered stays remembered, and the person is told, in the same words as for another account:
         • no key file, or a key file of another vault (another folder, an empty one, another facility's): "a different one";
         • a key file that cannot be read yet: its files may still be arriving (wait, then Reconnect again).
       WHAT THIS CANNOT TELL: a COPY of the sync folder (made by hand, a backup) holds this device's synced copy too, and is
       accepted like the moved folder, which it is byte for byte; the two differ only in that the person's file-sync program
       carries one and not the other. The card shows when a copy from another device last arrived (lastReceivedAt), so a folder
       nothing reaches any more can be noticed. */
    async function checkPlace() {
      let ok = false; let arriving = false;
      try {
        const folder = folderView(await cloud('list', ''));
        const inForce = currentKey(folder.names());
        if (inForce) {
          let raw = null;
          try { raw = await cloud('get', folder.refs(inForce)[0]); }
          catch (e) { if (!e || e.kind !== 'other') throw e; arriving = true; }
          if (raw !== null) {
            try { ok = readKeyFile(textOf(raw)).vaultId === st.vaultId; } catch (_) { arriving = true; }
          }
        }
      } catch (e) { await dropPlace(); throw e; }
      if (ok) { await keepPlace(); return; }
      const other = account;
      await dropPlace();
      signedIn = false;
      const e = arriving ? syncError('still-arriving', say('still-arriving')) : syncError('wrong-account', sayWrongAccount(st.accountName || account, other));
      e.kind = 'auth';
      throw e;
    }
    // The signed-in account's key, or null when the adapter cannot name it (or does not offer to).
    async function readAccountKey() {
      if (typeof adapter.accountKey !== 'function') return null;
      try { const k = await adapter.accountKey(); return typeof k === 'string' && k ? cap(k, 200) : null; } catch (_) { return null; }
    }

    async function listFolder() {
      const view = folderView(await cloud('list', ''));
      noteLook(view);
      return view;
    }

    async function removeName(folder, name) {
      for (const ref of folder.refs(name)) await cloud('remove', ref);
      folder.drop(name);
    }

    const textOf = (raw) => new TextDecoder().decode(toBytes(raw) || new Uint8Array(0));

    // The key file in force must still be the one of this device's vault.
    //   none at all            → the folder was emptied, or it is another account's folder (when the
    //                            account cannot be compared, see signIn): the first thing the person is
    //                            told is to check the account; this device's data is not touched
    //   a name not seen before → read it. Another vault id: the folder was reset from another
    //                            device, and every copy in it belongs to the new vault: join again.
    //                            The same vault id: the passphrase was changed elsewhere; the keys
    //                            this device holds still open everything, so only the name is noted.
    // Returns false when the check must stop here.
    //   a key file that does not open → in a folder that another program fills, waited for while it may still be arriving;
    //                            once it is given up on (keyGivenUp) it is damaged, and the screen says how to get out of it
    //                            (Reset Cloud Copy, which removes it).
    async function checkKey(folder) {
      const inForce = currentKey(folder.names());
      const reset = say('vault-reset');
      if (!inForce) {
        // A folder that another program fills may lack the key file only for a moment (its files are being brought back,
        // removed and written again): nothing is said until the folder has stayed the same (see "A FOLDER THAT ...").
        if (!settled()) { holdForFolder(); return false; }
        needRejoin('no-vault', say('no-copy-here'));
        return false;
      }
      if (inForce === st.keyName) { await noteAccount(); return true; }
      if (inForce === foreignKey) { needRejoin('vault-reset', reset); return false; }
      // A key file that is still arriving (cut short, or not readable while it is written) is waited for in the same way.
      const ref = folder.refs(inForce)[0];
      let raw;
      try { raw = await cloud('get', ref); }
      catch (e) {
        if (settleMs && e && e.kind === 'other' && !keyGivenUp(ref)) { holdForFolder(); return false; }
        throw e;
      }
      let vaultId;
      try { vaultId = readKeyFile(textOf(raw)).vaultId; }
      catch (_) {
        if (!keyGivenUp(ref)) { holdForFolder(); return false; }
        throw syncError('bad-key-file', say('bad-key-file'));
      }
      if (vaultId !== st.vaultId) {
        foreignKey = inForce;
        needRejoin('vault-reset', reset);
        return false;
      }
      await saveState({ ...st, keyName: inForce });
      await noteAccount();
      return true;
    }

    // A device set up before the account was remembered learns it the first time its own folder is found
    // under the account it is signed in to (the folder holds this device's key file: it is the right one).
    async function noteAccount() {
      if (!st.accountKey && accountKeyNow) await saveState({ ...st, accountKey: accountKeyNow, accountName: account || st.accountName || null });
    }

    // A reset of the cloud copy from this device that could not remove every old file: the rest
    // are removed now, oldest copy first, before anything is decided. (An old copy left in the
    // folder would look like another device's newest copy.) A failure ends the check; the next one
    // carries on where this one stopped.
    async function finishReset(folder) {
      const left = st.resetLeft;
      if (!left || !left.length) return;
      for (const name of left) {
        checkpoint();
        await removeName(folder, name);
      }
      await saveState({ ...st, resetLeft: null });
    }

    /* ---------------------------------------------------------------- attachments */

    // An attachment's name in the folder: a code made from its real name with the vault's second
    // key, so the provider never sees the real name, and the same attachment has the same code
    // from every device: one look at the listing says whether it is already there.
    async function codeOf(storageKey) {
      if (keys.vaultId !== cacheVault) { copies.clear(); codes.clear(); badFiles.clear(); forgetAllFiles(); cacheVault = keys.vaultId; }
      if (!codes.has(storageKey)) codes.set(storageKey, file(await fileCode(keys, storageKey)));
      return codes.get(storageKey);
    }

    // The attachments this device's database refers to now (stored here or not).
    function referencedNow() {
      const list = db.referencedUploadNames();
      if (!Array.isArray(list) || !list.every((u) => typeof u === 'string' && u)) throw syncError('bad-port', 'The database did not say which attached files it refers to.');
      return Array.from(new Set(list));
    }

    // Uploads one attachment stored on this device. True when it went up. False when it is no longer
    // stored here (the person removed it a moment ago: nothing to send), when it turns out to be in the
    // folder already, or when the cloud storage did not take it: then it is remembered and tried again
    // later (fileFailedToMove), and the check carries on with everything else. Being signed out or
    // offline is thrown: then nothing else can be sent either. `f` is its place in the progress (or null).
    async function putAttachment(folder, ctx, storageKey, fileName, f) {
      const blob = await db.getUpload(storageKey);
      if (!blob || typeof blob.arrayBuffer !== 'function') { fileDropped(f); forgetFile(storageKey); return false; }
      const sealedFile = await seal(keys, fileName, { format: FILE_FORMAT, key: storageKey, type: cap(blob.type, 200) }, new Uint8Array(await blob.arrayBuffer()));
      fileSized(f, sealedFile.length);
      checkpoint();
      let fileRef;
      // `resumeByName`: an attachment is sealed with a fresh random start each time, so its bytes differ at every send, and an
      // upload of it that was interrupted (the sign-in ran out half-way, say) could never be matched by its bytes. Its NAME says
      // which attachment it holds, so an adapter may carry on the interrupted upload of that name and size with the bytes it
      // began with. Never for a copy of the database: their names are new each time. (Ignored by an adapter that does not know it.)
      try { fileRef = await cloud('put', fileName, sealedFile, { ...withProgress(f), resumeByName: true }); }
      catch (e) {
        if (e.kind !== 'other') throw e;
        // A listing that lagged behind may have hidden a file that is there (uploaded a moment ago, by this
        // device or another), and some providers refuse a second file of one name. (Others, Google Drive
        // among them, accept it and the folder then holds two files of that name: folderView keeps both,
        // and either one opens, since both hold the same attachment.) An attachment's name says which
        // attachment it holds, so if a fresh listing shows the name, the file is there.
        const again = await listFolder();
        checkpoint();
        if (again.has(fileName)) {
          ctx.sentFiles.add(fileName);
          forgetFile(storageKey);
          fileFinished(f, sealedFile.length);   // it is in the folder (and what was counted of it stays counted)
          return false;
        }
        // This one file could not be sent. It never holds up the rest: remembered, tried again later.
        fileDropped(f);
        fileFailedToMove(storageKey, 'sending', e);
        return false;
      }
      ctx.sentFiles.add(fileName);
      forgetFile(storageKey);
      folder.add(fileName, fileRef, sealedFile.length);
      fileFinished(f, sealedFile.length);
      return true;
    }

    // The attachments about to go up, planned in the progress with their size as stored here (they are
    // read again when each is sealed; this read only measures). A size that cannot be read counts as 0.
    // Answers storage key → its place in the progress.
    async function planUploads(list) {
      const out = new Map();
      if (!list.length) return out;
      for (const storageKey of list) {
        let size = 0;
        try { const b = await db.getUpload(storageKey); size = b && typeof b.size === 'number' ? b.size : 0; } catch (_) { size = 0; }
        out.set(storageKey, planFile('sending', size));
      }
      return out;
    }

    // Whether an attachment can be downloaded from the folder (fetchAttachment will try it): the folder has
    // it and it is not one already found not to open.
    function fetchable(folder, fileName) {
      const refs = folder.refs(fileName);
      return refs.length > 0 && !badFiles.has(fileName + '\n' + String(refs[0]));
    }

    // The attachments about to be downloaded, planned in the progress with the size the listing gives.
    function planDownloads(folder, list) {
      const out = new Map();
      for (const [storageKey, fileName] of list) out.set(storageKey, planFile('receiving', folder.sizes(fileName)[0]));
      return out;
    }

    // Downloads one attachment and opens it, or null when the folder does not have it or it does
    // not open. Its name in the folder is the code of its real name, and the real name is sealed
    // inside it: a file put under another attachment's code is refused. A file that does not open
    // is remembered and not downloaded again; it is never deleted, and it never stops a receive
    // (the attachment is then simply one that is missing, as if the folder did not have it).
    // A download the cloud storage did not finish (cut short, refused) does not stop anything either:
    // the file is remembered and tried again later (fileFailedToMove). Signed out or offline is thrown.
    async function fetchAttachment(folder, storageKey, fileName, f) {
      const refs = folder.refs(fileName);
      if (!refs.length) { fileDropped(f); return null; }
      const mark = fileName + '\n' + String(refs[0]);
      if (badFiles.has(mark)) { fileDropped(f); return null; }
      let raw;
      try { raw = await cloud('get', refs[0], getOptions(f, folder.sizes(fileName)[0])); }
      catch (e) {
        if (e.kind !== 'other') throw e;
        fileDropped(f);
        fileFailedToMove(storageKey, 'receiving', e);
        return null;
      }
      forgetFile(storageKey);
      fileFinished(f, byteLength(raw));
      let o;
      try { o = await open(keys, fileName, raw); } catch (_) { badFiles.add(mark); return null; }
      if (o.header.format !== FILE_FORMAT || o.header.key !== storageKey) { badFiles.add(mark); return null; }
      return new Blob([o.payload], { type: cap(o.header.type, 200) });
    }

    // Brings this device's attachments in line with its database, from what is true right now
    // (nothing written down can be lost). Runs at the start of every check:
    //   • every attachment the database refers to that is stored here and not in the folder goes
    //     up, even when nothing else needs sending (a file stored a moment after its record was
    //     sent would otherwise never reach the other devices);
    //   • every one it refers to that is not stored here is fetched, if the folder has it (the
    //     tab died after a received copy's data was stored and before its attachments were);
    //   • one that is in neither place is left alone: it is not an error and blocks nothing;
    //   • one that failed to move a moment ago waits its turn (mayTryFile), and one that fails now
    //     is remembered and skipped: neither holds up the others or the check.
    // Nothing is ever deleted here.
    // Answers the folder to decide from: uploads can take a while and another device may have sent
    // in the meantime, so after any upload the folder is listed again (null when it is no longer
    // this device's vault, and the check must stop).
    async function keepAttachments(folder, ctx) {
      const referenced = referencedNow();
      if (!referenced.length) return folder;
      const here = new Set(await db.listUploadNames());
      // What this loop will move (the progress plans exactly these), and what still needs moving at all (an
      // attachment that failed earlier and needs nothing any more is forgotten).
      const ups = []; const downs = []; const stillUp = new Set(); const stillDown = new Set();
      for (const storageKey of referenced) {
        const fileName = await codeOf(storageKey);
        if (here.has(storageKey)) {
          if (!folder.has(fileName) && !ctx.sentFiles.has(fileName)) {
            stillUp.add(storageKey);
            if (mayTryFile(storageKey, 'sending')) ups.push(storageKey);
          }
        } else if (fetchable(folder, fileName)) {
          stillDown.add(storageKey);
          if (mayTryFile(storageKey, 'receiving')) downs.push([storageKey, fileName]);
        }
      }
      forgetFilesExcept('sending', stillUp);
      forgetFilesExcept('receiving', stillDown);
      const upFiles = await planUploads(ups);
      // A change goes up after its attachments: its copy is part of this send (planned at the size of the copy
      // this device last sent). Only a guess for the screen; whether it is sent is decided afterwards, as always.
      if (ups.length && sendLikely()) planDatabase(lastCopySize(folder));
      const downFiles = planDownloads(folder, downs);
      if (ups.length) planned('sending');
      if (downs.length) planned('receiving');
      let sent = 0;
      for (const storageKey of ups) {
        if (await putAttachment(folder, ctx, storageKey, await codeOf(storageKey), upFiles.get(storageKey) || null)) sent++;
      }
      for (const [storageKey, fileName] of downs) {
        const blob = await fetchAttachment(folder, storageKey, fileName, downFiles.get(storageKey) || null);
        if (!blob) continue;
        checkpoint();
        await db.saveUpload(storageKey, blob);
      }
      endTransfer('receiving');
      const t = moving.sending;
      if (!t || !t.files.some((f) => !f.finished)) endTransfer('sending');
      if (!sent) return folder;
      const again = await listFolder();
      return (await checkKey(again)) ? again : null;
    }

    // For the progress only: whether this device has something to send, so that a copy of the database will
    // follow the attachments going up now. Read from the same counter the decision reads; it decides nothing.
    function sendLikely() {
      try { return st.base === null || db.hasUnsavedChanges() === true || db.localRev() !== st.syncedRev; } catch (_) { return false; }
    }

    // For the progress only: the size of the copy this device last sent (its base, in the folder), the best
    // guess of the size of the next one before it is made. 0 when there is none.
    function lastCopySize(folder) {
      if (!st || !st.base) return 0;
      for (const name of folder.names()) {
        const s = parseSnap(name);
        if (s && s.id === st.base) return sizeOf(folder.sizes(name)[0]);
      }
      return 0;
    }

    /* ---------------------------------------------------------------- one check */

    // One check: read what is stored, list the folder once, make sure the folder is still this
    // device's vault, then decide and act. It never throws; how it ended is in the state.
    async function cycleOnce() {
      if (!alive) return;
      laterThisCheck = false;
      if (!(await settleStore())) { later(); tell(); return; }
      try { await load(); } catch (e) { setPhase('error', errorOf(e)); tell(); return; }
      if (!runnable()) { tell(); return; }
      // A copy that did not open is downloaded again at every check (the download itself may have
      // been cut, or the provider may have put the file right); the other copies stay known.
      for (const [name, c] of Array.from(copies)) if (c.unreadable) copies.delete(name);
      activity = 'checking';
      holdingNow = false;
      tell();
      try {
        if (!signedIn) await signIn(false);
        const folder = await listFolder();
        // A reset of this device's own that could not remove every old file finishes first: the old files are this device's
        // to remove whatever the folder holds now, and one of them (a damaged key file ranked above the new one, say) could
        // otherwise stand in the way of the key check below for ever.
        if (st.resetLeft) await finishReset(folder);
        if (await checkKey(folder)) {
          await finishReset(folder);
          await sweepRetired(folder);
          const ctx = { sentFiles: new Set() };
          const now = await keepAttachments(folder, ctx);
          if (now) await rounds(now, ctx);
        }
      } catch (e) { fail(e); }
      finally {
        // Whether this check held a question back for a folder that is still changing (the screen says so); a wait it did
        // not need any more is dropped, and so is the count of how long questions were held back (THE WAIT HAS AN END).
        holding = holdingNow;
        if (!holdingNow) { clearHold(); heldFor = null; }
        // The database served this whole check: a "cannot save" warning from earlier checks no
        // longer holds.
        if (!laterThisCheck) {
          laterStreak = 0;
          if (phase === 'error' && problem && problem.code === 'cannot-save') setPhase('synced');
        }
        activity = null;
        endTransfers();
        tell();
      }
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

    // The decision rule's answer, with what this engine has already learnt about the newest copy
    // it would receive: one that does not open, or one that would leave this device with no data
    // at all while it holds some, is a question for the person and never a receive.
    // `d` is null when the stored state cannot be used.
    function decideNow(folder) {
      const local = deviceNow();
      let d;
      try { d = decide(folder.names(), local.input); } catch (_) { return { d: null, local }; }
      if (d.action === 'pull') {
        const c = copies.get(d.tip);
        if (c && c.unreadable) d = { action: 'conflict', reason: 'unreadable', tips: [d.tip] };
        else if (c && c.empty === true && holdsData()) d = { action: 'conflict', reason: 'would-empty', tips: [d.tip] };
      }
      return { d, local };
    }

    // Forgets the downloaded copies that are no longer among the newest (what they hold is not
    // needed any more, and they can be large).
    function trimCopies(folder) {
      const tips = new Set(tipNames(folder.names()));
      for (const name of Array.from(copies.keys())) if (!tips.has(name)) copies.delete(name);
    }

    async function decideAndAct(folder, ctx) {
      const pend = await checkPending(folder);
      if (pend === 'removed') return 'again';
      // This device's own upload is listed with a size that cannot be read right now: decide nothing, look again shortly.
      if (pend === 'unknown') { holdForFolder(); return null; }
      trimCopies(folder);
      const { d, local } = decideNow(folder);
      if (!d) { needRejoin('bad-state', SAYS['bad-state']); return null; }
      // A newest copy that belongs to a vault this device has left is removed and never asked about (see "COPIES OF A VAULT
      // THIS DEVICE LEFT"); then decide again without it.
      if (retired && (d.action === 'pull' || d.action === 'conflict') && (await dropRetiredTips(folder, d.action === 'pull' ? [d.tip] : d.tips))) return 'again';

      switch (d.action) {
        case 'idle':
          clearSuspect();
          // Nothing to do by the counter, but something is still on its way to storage. Let it be
          // saved: if that moves the counter it was a person's change, and it is sent now rather
          // than left for later. A database that cannot save right now ends the check (see later).
          if (local.unsaved) {
            const shot = await db.snapshot();
            if (shot && isRev(shot.rev) && shot.rev !== st.syncedRev) return 'again';
          }
          await dropOwed();
          question = null;
          setPhase('synced');
          return null;
        case 'adopt':
          clearSuspect();
          clearPendingLook();
          await adoptOwnUpload(d.tip);
          return 'again';
        case 'push':
          clearSuspect();
          await dropOwed();
          return send(folder, ctx, d.parents, d.seq, false);
        case 'pull':
          clearSuspect();
          // `owed` is NOT dropped here: after a reload this engine does not know yet that the copy is unreadable or
          // would empty this device, and then the person's answer still stands. A receive that goes through clears it.
          return receive(folder, ctx, d.tip, local.rev);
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

    // This device's own upload that it never heard back about is in the folder. It is taken as sent
    // only if the folder holds it at exactly the size that was uploaded: a provider may keep a file
    // whose upload was cut off part-way, and such a copy opens nowhere, so taking it as sent would
    // leave this device saying "Synced" while its change is readable nowhere else. A copy of its own
    // at another size (or one noted before sizes were written down) is removed, which is safe because
    // only this device made it, and the change, still not sent, goes up again under a new name.
    // A size the listing could not read (null: another program holds the file for a moment, an antivirus scan, the sync program
    // uploading it) is UNKNOWN, never "another size": the copy is neither removed nor taken up, and the folder is looked at again.
    // (Removing it would delete this device's whole copy, which another device may already have received and built on.)
    // Returns 'ok', 'removed' (decide again) or 'unknown' (decide nothing now).
    async function checkPending(folder) {
      const p = st.pending;
      if (!p || p.id === st.base || !folder.has(p.name)) return 'ok';
      const sizes = folder.sizes(p.name);
      if (sizes.some((n) => n === null)) return 'unknown';
      if (p.size !== null && sizes.length > 0 && sizes.every((n) => n === p.size)) return 'ok';
      checkpoint();
      await removeName(folder, p.name);
      await saveState({ ...st, pending: null });
      return 'removed';
    }

    // This device's own upload that it never heard back about is in the folder, whole (see
    // checkPending): it holds exactly what this device had at the save counter written down beside
    // it. So it becomes the base, with nothing downloaded. Whatever was changed after that counter
    // is still "changed", and the next decision sends it. (The copy need not be the newest: another
    // device may already have built on it. The next decision deals with that too.)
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
    //   1. Take the database as it is saved now, with the save counter it belongs to and the list
    //      of attachments those bytes refer to.
    //   2. Upload every one of those attachments that is stored here and not in the folder yet.
    //      Attachments go FIRST, so that a copy in the folder refers to a file that is there
    //      whenever any device has it. One that is not stored here never stops the send, and
    //      neither does one the cloud storage does not take: it is skipped and tried again later.
    //   3. Write down, on the device, the name and size of the copy about to be uploaded ("pending").
    //   4. Upload the copy.
    //   5. Only now record it as the base and its counter as "sent", and forget "pending".
    //   6. Remove copies that are too old to matter.
    // If the tab dies after 3, nothing is in the folder and the note is harmless. If it dies after
    // 4, the next check finds a copy with the noted name and size and takes it as its own
    // (adoptOwnUpload) instead of mistaking it for another device's. If the upload fails, step 5
    // never happens, so the changes are still "not sent" and go out with the next check. The note
    // is left in place on purpose: an upload can fail on this side and still have arrived. So the
    // next send does not go straight ahead: while the noted copy is not listed, the folder is looked
    // at again CONFIRM_DELAY_MS later (the listing may lag behind an upload that did arrive), and only
    // if it is still not there is a new copy sent (see ownUploadSettled). Sending at once would leave two
    // copies of this device's in the folder, and every other device would ask which to keep. (Not when
    // the cloud storage answered the upload with a refusal, a full storage say: then it is not there.)
    async function send(folder, ctx, parents, seq, settling) {
      checkpoint();
      if (!ownUploadSettled(folder)) return null;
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
        endTransfer('sending');
        return null;
      }

      // Step 2. An attachment that this copy refers to but that is not stored here is not this
      // device's to send (another device holds it, or it is still being stored): the copy lists
      // it all the same, so no device ever takes the copy to mean the attachment was deleted.
      const referenced = Array.from(new Set(shot.uploads));
      const here = new Set(await db.listUploadNames());
      // For the progress only: the copy and the attachments this send will move (the same tests as the loop's).
      const dbFile = planDatabase(lastCopySize(folder) || bytes.length);
      // One that failed a moment ago waits its turn, and one that fails now is skipped (putAttachment): the copy
      // still goes up and still lists it, so one file that cannot be sent never holds up this device's changes.
      const ups = [];
      for (const storageKey of referenced) {
        if (!here.has(storageKey)) continue;
        const fileName = await codeOf(storageKey);
        if (!folder.has(fileName) && !ctx.sentFiles.has(fileName) && mayTryFile(storageKey, 'sending')) ups.push(storageKey);
      }
      const upFiles = await planUploads(ups);
      planned('sending');
      let sent = 0;
      for (const storageKey of ups) {
        if (await putAttachment(folder, ctx, storageKey, await codeOf(storageKey), upFiles.get(storageKey) || null)) sent++;
      }
      // Attachments can take long to go up, and another device may have sent in the meantime.
      // Look at the folder again and decide again, so the copy is made from what is there now.
      if (sent) return 'relist';

      const id = makeId();
      const name = names.snap({ seq, id, parents });
      const packed = await compress(bytes);
      const header = { format: SNAP_FORMAT, app: appVersion, device: { id: st.deviceId, name: st.deviceName }, at: nowIso(), gzip: !!packed, uploads: referenced };
      const sealed = await seal(keys, name, header, packed || bytes);
      fileSized(dbFile, sealed.length);

      await saveState({ ...st, pending: { id, seq, rev: shot.rev, name, size: sealed.length } });       // step 3
      checkpoint();
      let ref;
      try { ref = await cloud('put', name, sealed, withProgress(dbFile)); }                              // step 4
      catch (e) {
        // The cloud storage ANSWERED with a refusal (full, signed out, a request it would not take): the copy is not there,
        // and the next send need not look for it again first (see ownUploadSettled). Offline, or anything else with no
        // answer, may have arrived after all.
        if (e !== CANCELLED && e && (e.kind === 'other' || e.kind === 'auth')) refusedUploads.add(name);
        throw e;
      }
      fileFinished(dbFile, sealed.length);
      endTransfer('sending');
      await saveState({ ...st, base: id, baseSeq: seq, syncedRev: shot.rev, pending: null, owed: null, lastSyncedAt: nowIso() });   // step 5
      folder.add(name, ref, sealed.length);
      question = null;
      setPhase('synced');
      await cleanUp(folder);                                                                             // step 6
      // The person kept working while the copy went up: send again.
      if (db.hasUnsavedChanges() === true || db.localRev() !== st.syncedRev) rerun = true;
      return null;
    }

    // Whether a new copy may be sent now, as far as this device's own earlier upload is concerned.
    // The note `pending` says a copy was being uploaded and no answer came. If the listing shows it, it is
    // dealt with elsewhere (checkPending, adoptOwnUpload). If it does not, the upload may still have
    // arrived (a listing can lag behind), so the folder is looked at again CONFIRM_DELAY_MS later, and a
    // new copy goes up only if the second look agrees that the first is not there. Meanwhile nothing is sent.
    // (An upload this engine saw REFUSED by the cloud storage, which answered, is not looked for: it is not there.)
    function ownUploadSettled(folder) {
      const p = st.pending;
      if (!p || p.id === st.base || folder.has(p.name) || refusedUploads.has(p.name)) { clearPendingLook(); return true; }
      if (pendingLook && pendingLook.name === p.name && pendingLook.ripe) {
        clearPendingLook();
        return true;
      }
      if (!pendingLook || pendingLook.name !== p.name) armPendingLook(p.name);
      // This check reached the folder and the database: a fault an earlier check reported is over.
      if (phase === 'error' || phase === 'offline' || phase === 'needs-sign-in') setPhase('synced');
      return false;
    }
    function armPendingLook(name) {
      clearPendingLook();
      const look = { name, ripe: false, handle: null };
      look.handle = timers.set(() => {
        look.handle = null;
        if (pendingLook !== look || !alive) return;
        look.ripe = true;
        request();
      }, CONFIRM_DELAY_MS);
      pendingLook = look;
    }
    function clearPendingLook() {
      if (pendingLook && pendingLook.handle !== null) timers.clear(pendingLook.handle);
      pendingLook = null;
    }

    // Removes copies more than KEEP_COPIES steps behind the newest one. Oldest first, and at the
    // first removal that fails the cleanup stops: removing a newer copy while an older one is still
    // there would make the older one look like a second "newest copy" to the other devices.
    // A failure here is not a sync failure; the next send tries again.
    async function cleanUp(folder) {
      let old;
      try { old = prunable(folder.names()); } catch (_) { return; }
      for (const name of old) {
        if (stopping > 0 || isReadOnly()) return;
        try { await removeName(folder, name); } catch (_) { return; }
      }
    }

    /* ---------------------------------------------------------------- copies of a vault this device left

       COPIES OF A VAULT THIS DEVICE LEFT. After a reset (a new vault from this device) or a join (this device takes up the vault
       in force), files of the vault this device synced with before can still arrive: another device that had not yet seen the
       new key file went on sending into the old vault, and its sync program brings those copies and attachments later, after
       the reset removed everything that was there. They do not open with the vault's keys, so on their own they look exactly
       like damaged copies of this vault, and after the settle wait the person would be asked about "a copy that cannot be used"
       for each, while its attachments stayed in the folder for ever.
       So the keys of the vault this device left are kept on the device (RETIRED_KEYS_KEY: usable, not readable, like the keys in
       use; one vault back; forgotten when sync is turned off). A file is removed as belonging to that vault only when it is
       POSITIVELY recognised as such, never because it does not open:
         • a newest copy that does not open with this vault's keys and DOES open with the retired keys, and the attachments it
           lists, by their names under the retired keys (dropRetiredTips);
         • an attachment whose name is the retired keys' code for a file this device's database refers to or holds (sweepRetired);
         • a key file, not the one in force, whose vault id is the retired vault's (sweepRetired).
       Only after the key file in force has been checked to be this device's vault (the cycle reaches these only then), so the
       vault in force is never the one being cleaned away. A damaged copy of this vault opens with neither and is asked about as
       before. Copies of an old vault this device never had the keys of (a device that joined later) cannot be recognised; the
       devices that had those keys remove them. Removals are best effort: one that fails is tried at a later check. */

    // Removes the newest copies (by name) that belong to the retired vault. True when it removed (or set aside) one.
    async function dropRetiredTips(folder, tipNames) {
      let dropped = false;
      for (const name of tipNames) {
        const t = parseSnap(name);
        if (!t || t.id === st.base || (st.pending && t.id === st.pending.id) || !folder.has(name)) continue;
        const sizes = folder.sizes(name);
        if (!sizes.length || sizes.some((n) => n === null || n === 0)) continue;
        const c = await openCopy(folder, name);
        if (!c.oldVault) continue;
        checkpoint();
        // Its attachments first (their names under the retired keys), then the copy itself.
        for (const storageKey of c.oldUploads || []) {
          if (!retiredCodes.has(storageKey)) retiredCodes.set(storageKey, file(await fileCode(retired, storageKey)));
          const fileName = retiredCodes.get(storageKey);
          if (folder.has(fileName)) { try { await removeName(folder, fileName); } catch (e) { if (e === CANCELLED) throw e; } }
        }
        try { await removeName(folder, name); } catch (e) { if (e === CANCELLED) throw e; folder.drop(name); }
        copies.delete(name);
        dropped = true;
      }
      return dropped;
    }

    // Removes the attachments and key files of the retired vault that this device can recognise (see above).
    async function sweepRetired(folder) {
      if (!retired) return;
      try {
        const inForce = currentKey(folder.names());
        for (const name of folder.names()) {
          if (!parseKey(name) || name === inForce) continue;
          const ref = folder.refs(name)[0];
          const seen = name + '\u0000' + String(ref);
          if (retiredKeyFiles.has(seen)) continue;
          retiredKeyFiles.add(seen);
          let id = null;
          try { id = readKeyFile(textOf(await cloud('get', ref))).vaultId; } catch (e) { if (e === CANCELLED) throw e; id = null; }
          if (id === retired.vaultId) { checkpoint(); await removeName(folder, name); }
        }
        let storageKeys;
        try { storageKeys = new Set(referencedNow().concat(await db.listUploadNames())); } catch (_) { return; }
        for (const storageKey of storageKeys) {
          if (typeof storageKey !== 'string' || !storageKey) continue;
          if (!retiredCodes.has(storageKey)) retiredCodes.set(storageKey, file(await fileCode(retired, storageKey)));
          const name = retiredCodes.get(storageKey);
          if (folder.has(name)) { checkpoint(); await removeName(folder, name); }
        }
      } catch (e) {
        // Cleaning up is never a reason for a check to fail: what could not be removed now is tried again later.
        if (e === CANCELLED) throw e;
      }
    }

    /* ---------------------------------------------------------------- receive */

    // Downloads one copy and opens it, once: what is learnt is kept by name (what a name in the
    // folder holds never changes), so nothing is downloaded twice. Nothing here changes the device.
    // A failure to reach the cloud is thrown; anything wrong with the copy itself is recorded on it:
    //   unreadable      it does not open (altered, cut short, sealed with other keys, not ours), its
    //                   header is not the shape this app writes, or its data cannot be unpacked.
    //                   It is never applied and never deleted.
    //   needsAppUpdate  a newer app wrote it; it is read no further.
    async function openCopy(folder, name) {
      const known = copies.get(name);
      if (known) return known;
      const s = parseSnap(name);
      const refs = folder.refs(name);
      if (!s || !refs.length) throw syncError('copy-missing', 'The newest copy is no longer in the cloud folder.');
      const f = planFile('receiving', folder.sizes(name)[0]);
      planned('receiving');
      let raw;
      try { raw = await cloud('get', refs[0], getOptions(f, folder.sizes(name)[0])); }
      catch (e) {
        // In a folder that another program fills, a copy that cannot be read right now is usually one still being written:
        // it counts as a copy that does not open (and is read again at the next check), never as a failure of the check.
        if (!settleMs || !e || e.kind !== 'other') throw e;
        raw = null;
      }
      fileFinished(f, byteLength(raw));
      const c = { tip: name, id: s.id, seq: s.seq, header: null, bytes: null, needsAppUpdate: false, unreadable: false, summary: null, empty: null, addUploads: new Map() };
      if (raw === null) { c.unreadable = true; copies.set(name, c); return c; }
      let opened = null;
      try { opened = await open(keys, name, raw); } catch (_) { opened = null; }
      if (!opened) {
        c.unreadable = true;
        // One that opens with the keys of the vault this device left belongs to that vault: not damaged, just not this vault's.
        if (retired) {
          try {
            const old = await open(retired, name, raw);
            c.oldVault = true;
            // The attachments it lists: their files in the folder are that vault's too (see dropRetiredTips).
            const h = isPlainObject(old.header) && Array.isArray(old.header.uploads) ? old.header.uploads : [];
            c.oldUploads = h.filter((k) => typeof k === 'string' && k).slice(0, MAX_NAMES);
          } catch (_) { /* damaged, or of no vault known here */ }
        }
        copies.set(name, c);
        return c;
      }
      try {
        const header = readSnapHeader(opened.header);
        if (!header) c.unreadable = true;
        else {
          c.header = header;
          c.needsAppUpdate = header.tooNew || isNewerApp(header.app, appVersion);
          if (!c.needsAppUpdate) c.bytes = header.gzip ? await decompress(opened.payload) : opened.payload;
        }
      } catch (_) { c.unreadable = true; c.bytes = null; }
      copies.set(name, c);
      return c;
    }

    // What a copy holds, in the five counts the restore preview shows. A copy whose bytes the
    // database says are not one of its databases (code 'bad-database') is unreadable; any other
    // failure is the database's own trouble at this moment and ends the check (a later one asks again).
    async function summarize(c) {
      if (c.summary || c.unreadable || c.needsAppUpdate) return;
      try { c.summary = await db.inspectBytes(c.bytes); }
      catch (e) {
        if (!e || e.code !== 'bad-database') throw e;
        c.unreadable = true; c.bytes = null;
      }
    }

    // Downloads the attachments a copy refers to that this device does not have, when the folder
    // has them. Those already here are left alone; nothing is downloaded twice. One that is in
    // neither place does not stop the receive: it is fetched by a later check if it ever appears.
    // Nor does one that cannot be downloaded now (fetchAttachment remembers it) or that failed a
    // moment ago and waits its turn: the copy is applied without it, and a later check fetches it.
    async function fetchAttachments(folder, c) {
      const here = new Set(await db.listUploadNames());
      const downs = [];
      for (const storageKey of c.header.uploads) {
        if (here.has(storageKey) || c.addUploads.has(storageKey)) continue;
        const fileName = await codeOf(storageKey);
        if (fetchable(folder, fileName) && mayTryFile(storageKey, 'receiving')) downs.push([storageKey, fileName]);
      }
      const downFiles = planDownloads(folder, downs);
      if (downs.length) planned('receiving');
      for (const [storageKey, fileName] of downs) {
        const blob = await fetchAttachment(folder, storageKey, fileName, downFiles.get(storageKey) || null);
        if (blob) c.addUploads.set(storageKey, blob);
      }
    }

    // Replaces the local database with a downloaded copy. Answers 'applied', or, when the database
    // refused and nothing was touched: 'local-changed' (something changed locally in the meantime)
    // or 'not-allowed' (the app said "not now" at the instant of the swap).
    //
    // The new state (this copy is now the base; the counter the database will have is "sent") is
    // handed to the database to store IN THE SAME STEP as the data, so there is never a moment
    // where the data is new and the state old, or the other way round.
    // `expectRev` is the save counter this device had when it decided to receive. The database
    // first saves anything still unsaved, then refuses ("local-changed") if the counter is not
    // that number: then the person changed something in the meantime, nothing is replaced, and
    // the decision is made again. (Writes of the app's own that do not move the counter do not
    // make it refuse.)
    // `gated`: the app's gate is asked AGAIN by the database itself, in the very step that swaps
    // the databases (`allow`). Asked only before the replace starts, a dialog opened during the
    // several steps the database takes to prepare would have the data replaced under it.
    // The attachments the copy does NOT refer to are deleted (and only those): `uploadNames` is the
    // copy's own list. The screen is told at the instant of the swap (onApplying) and again when the
    // replace has finished or was put back (onApplied, with `ok`), so it can block input in between.
    async function apply(c, expectRev, owed, gated) {
      const here = new Set(await db.listUploadNames());
      const wanted = new Set(c.header.uploads);
      const addUploads = new Map();
      for (const [k, v] of c.addUploads) if (wanted.has(k) && !here.has(k)) addUploads.set(k, v);
      // A folder that another program fills: when a copy made on another device last arrived (see status().lastReceivedAt).
      const fromOther = settleMs && c.header && c.header.device && c.header.device.id !== st.deviceId ? { lastReceivedAt: nowIso() } : {};
      const stateFor = (rev) => ({ ...st, base: c.id, baseSeq: c.seq, syncedRev: rev, pending: null, owed, lastSyncedAt: nowIso(), ...fromOther });
      const told = { deviceName: c.header.device.name, at: c.header.at };
      let next = null; let swapped = false; let reverted = false;
      const opts = {
        uploadNames: c.header.uploads.slice(),
        addUploads,
        alsoSet: (rev) => { next = stateFor(rev); return { [STATE_KEY]: next }; },
        onSwap: () => { swapped = true; announce(applyingListeners, told); },
        onRevert: () => { reverted = true; },
      };
      // Asked by the database at the instant of the swap: a stopped engine never swaps, and a gated replace
      // only while the app says it is safe.
      opts.allow = () => alive && (!gated || gateOpen());
      if (expectRev !== null) opts.expectRev = expectRev;
      checkpoint();
      // A replace that fails for any other reason has put everything back as it was (the database
      // does that itself), so the error simply ends this check: `st` is not touched, and nothing
      // more is written by this check. See settleStore for the one trace such a failure can leave.
      let res;
      try { res = await db.replaceDatabase(c.bytes, opts); }
      catch (e) {
        if (swapped) announce(appliedListeners, { ...told, ok: false });
        if (e && e.code === 'local-changed') return 'local-changed';
        if (e && e.code === 'not-allowed') return 'not-allowed';
        // A replace that got as far as the swap and was then put back (a write that failed, or that the
        // browser's storage did not finish in time) is a receive that did not happen: the screen must not
        // go on saying "Synced", whatever kind of failure it was. One that failed before the swap changed
        // nothing and is treated like any other failure of the database (a timeout is a busy moment).
        if ((swapped || reverted) && !isReadOnlyError(e)) throw syncError('reverted', 'The received copy could not be stored and was put back.');
        throw e;
      }
      if (reverted) {
        announce(appliedListeners, { ...told, ok: false });
        throw syncError('reverted', 'The received copy could not be stored and was put back.');
      }
      if (next && isRev(next.syncedRev)) st = next;
      else {
        // A database that did not ask for the state: store it now, from the counter it reports.
        if (!res || !isRev(res.rev)) throw syncError('bad-port', 'The database did not report its save counter.');
        next = stateFor(res.rev);
        await db.syncStore.set(STATE_KEY, next);
        st = next;
      }
      forgetDownloads();
      setPhase('synced');
      announce(appliedListeners, { ...told, ok: true });
      return 'applied';
    }

    // Receives the newest copy: only reached when this device has nothing unsent. However it ends (applied,
    // waiting for the gate, refused, failed), what it downloaded is no longer "being transferred".
    async function receive(folder, ctx, tipName, rev) {
      try { return await receiveNow(folder, ctx, tipName, rev); } finally { endTransfer('receiving'); }
    }

    async function receiveNow(folder, ctx, tipName, rev) {
      // A copy already known to need a newer app is not looked at again (and nothing flickers).
      const known = copies.get(tipName);
      if (known && known.needsAppUpdate) { setAppUpdate(known.header); return null; }
      activity = 'receiving';
      tell();
      const c = await openCopy(folder, tipName);
      // A copy that does not open: decide again, and the decision becomes a question (decideNow)
      // in which this device's data can be kept. Never an error on every check with no way out.
      if (c.unreadable) return 'again';
      if (c.needsAppUpdate) { setAppUpdate(c.header); return null; }
      // A copy that would leave this device with no data at all, while it holds some, is never
      // applied without asking (Clear All Data on another device, say): decide again, and the
      // decision becomes a question (decideNow). A device that holds no data receives it as usual.
      if (holdsData()) {
        await summarize(c);
        if (c.unreadable) return 'again';
        c.empty = summaryEmpty(c.summary);
        if (c.empty) return 'again';
      }
      await fetchAttachments(folder, c);
      endTransfer('receiving');
      // The app says when replacing the database is safe (no dialog open, no command running).
      // Until then the copy waits, already downloaded, and the screen says an update is ready.
      if (!gateOpen()) { setPhase('update-ready'); return null; }
      const r = await apply(c, rev, null, true);
      if (r === 'applied') {
        // The copy may refer to a file that only this device holds and the folder lacks (stored here after its record
        // went out, say): it goes up now, not at some later check.
        await keepAttachments(folder, ctx);
        return null;
      }
      // The app said "not now" at the instant of the swap: the copy waits, as above, and a poke
      // from the app tries again.
      if (r === 'not-allowed') { setPhase('update-ready'); return null; }
      // The database refused. If the save counter moved, a person changed something: decide again
      // (it is now a conflict). If it did not, the database refused because something is still
      // unsaved that it could not save just now: asking again at once would only be refused
      // again, so this check ends and a later one tries.
      if (db.localRev() === rev) throw syncError('busy', 'The app is still saving.');
      return 'again';
    }

    function setAppUpdate(header) {
      setPhase('needs-app-update', {
        code: 'app-update',
        message: 'Update the app on this device to keep syncing: the newest copy was written by a newer version.',
        deviceName: header ? header.device.name : '', app: header ? header.app : '',
      });
    }

    /* ---------------------------------------------------------------- conflict */

    const conflictSig = (d) => d.reason + '|' + (st.base || '') + '|' + d.tips.join(',');

    // Both sides changed, two devices sent at once, the base went missing, the newest copy cannot
    // be opened or would empty this device: the person is asked. Nothing is sent and nothing is
    // replaced while the question stands.
    //
    // A question the person has ALREADY answered on this device (`owed`) is not asked again: if the
    // folder still shows exactly the newest copies they answered about, the copy that settles it is
    // sent. If the folder shows anything else (another device sent since), the answer no longer
    // covers what is there: it is forgotten, and the question is asked again.
    //
    // A question that arises only because this device's base is not in the folder (CONFIRM_FIRST)
    // is not asked on the first sighting: a listing that is only behind looks exactly the same. The
    // folder is looked at again CONFIRM_DELAY_MS later, and the person is asked only if the second
    // look agrees. Meanwhile nothing is sent or received.
    async function onConflict(folder, ctx, d) {
      const tipIds = sortedIds(d.tips.map((n) => parseSnap(n).id));
      if (st.owed && sameIds(st.owed, tipIds)) {
        clearSuspect();
        // The copy that settles a conflict names every newest copy as its parent, so afterwards
        // there is one newest copy again and every other device receives it without being asked.
        const all = folder.names();
        return send(folder, ctx, tipIds.length ? mergeParents(all) : [ROOT_PARENT], nextSeq(all), true);
      }
      await dropOwed();
      const sig = conflictSig(d);
      // A folder that another program fills: no question until the folder has stayed the same (see "A FOLDER THAT ..."),
      // unless this very question is already standing.
      if (!(question && question.sig === sig) && !settled()) {
        clearSuspect();
        holdForFolder();
        return null;
      }
      if (CONFIRM_FIRST.has(d.reason) && !(question && question.sig === sig)) {
        const waiting = !suspect || suspect.sig !== sig || !suspect.ripe;
        if (waiting) {
          if (!suspect || suspect.sig !== sig) armSuspect(sig);
          // This check reached the folder and the database: a fault an earlier check reported is over.
          if (phase === 'error' || phase === 'offline' || phase === 'needs-sign-in') setPhase('synced');
          return null;
        }
      }
      clearSuspect();
      await showConflict(folder, d);
      return null;
    }

    // Starts the wait before a base that went missing is looked for again.
    function armSuspect(sig) {
      clearSuspect();
      const s = { sig, ripe: false, handle: null };
      s.handle = timers.set(() => {
        s.handle = null;
        if (suspect !== s) return;
        s.ripe = true;
        request();
      }, CONFIRM_DELAY_MS);
      suspect = s;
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

    // Whether this device holds nothing the newest copies lack, so that keeping its data could
    // only undo other devices' work (its data is an OLDER state of one of them). Exactly when EITHER
    //   • it is an installation nobody has changed (no data, save counter 0: see localEmpty), OR
    //   • it has a base; nothing was changed since it last matched the cloud (the save counter is
    //     where it was then, and nothing is waiting to be saved); its base is NOT itself one of the
    //     newest copies (if it is, this device's data is one of the current sides, and keeping it
    //     is a real choice); and at least one of the newest copies holds that base (was made from
    //     it, directly or through a chain, or a copy on that chain names it as a parent).
    function holdsNothingNew(folder, d) {
      if (localEmpty()) return true;
      if (!st.base) return false;
      try {
        if (db.localRev() !== st.syncedRev || db.hasUnsavedChanges() === true) return false;
      } catch (_) { return false; }
      if (d.tips.some((name) => { const t = parseSnap(name); return !!t && t.id === st.base; })) return false;
      const h = history(folder.names());
      const byName = new Map(h.snaps.map((s) => [s.name, s]));
      return d.tips.some((name) => byName.has(name) && holdsCopy(h, byName.get(name), st.base));
    }

    const describeCopy = (c) => ({
      id: c.id,
      deviceName: c.header ? c.header.device.name : '',
      at: c.header ? c.header.at : '',
      app: c.header ? c.header.app : '',
      counts: c.summary ? cleanCounts(c.summary.counts) : null,
      newestBooking: c.summary ? cap(c.summary.newestBooking, 40) : '',
      needsAppUpdate: c.needsAppUpdate,
      unreadable: c.unreadable,
    });

    // Builds what the conflict dialog shows.
    //   mine    this device's side, from the live database; null when this device holds nothing the
    //           newest copies lack (holdsNothingNew: its data is an older state of one of them) and
    //           one of them can be used, now or after an app update. Never null when every other copy is unreadable (keeping this device's
    //           data is then the way out), nor for 'would-empty' (keeping it is what the question
    //           offers).
    //   others  EVERY newest copy this device does not hold, newest first (highest counter, then
    //           the latest time sent), each downloaded and opened once.
    //   theirs  others[0]; canUseTheirs: whether it can be applied here.
    async function showConflict(folder, d) {
      const sig = conflictSig(d);
      const known = question && question.sig === sig ? question : null;
      const found = [];
      for (const name of d.tips) {
        const t = parseSnap(name);
        if (!t || t.id === st.base) continue;
        let c = known ? known.copies.get(t.id) : null;
        if (!c || c.tip !== name) c = await openCopy(folder, name);
        await summarize(c);
        found.push(c);
      }
      endTransfer('receiving');
      found.sort((x, y) => y.seq - x.seq
        || ((y.header ? y.header.at : '') > (x.header ? x.header.at : '') ? 1 : (y.header ? y.header.at : '') < (x.header ? x.header.at : '') ? -1 : 0)
        || (y.tip > x.tip ? 1 : y.tip < x.tip ? -1 : 0));
      const others = found.map(describeCopy);
      const usable = (x) => !x.unreadable && !x.needsAppUpdate;
      const mineNull = d.reason !== 'would-empty' && others.some((x) => !x.unreadable) && holdsNothingNew(folder, d);
      const info = { reason: d.reason, mine: mineNull ? null : mineNow(), others, theirs: others[0] || null, canUseTheirs: !!others[0] && usable(others[0]) };
      // Asked because the wait for a folder that keeps changing came to its end, not because the folder stayed the same: the
      // dialog says that files may still be arriving (THE WAIT HAS AN END).
      if (settleMs && !stillLongEnough()) info.arriving = true;
      question = { sig, tips: d.tips.slice(), info, copies: new Map(found.map((c) => [c.id, c])) };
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
      if (!alive) return Promise.resolve(status());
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
            if (stopping > 0 || !alive) break;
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
          if (!alive) return refuse('cancelled', 'Sync was stopped.');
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
          endTransfers();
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

    // Stores the keys and a fresh state: sync is on, and this device has no base yet. `resetLeft`
    // is the list of old files a reset still has to remove (null otherwise).
    // The keys this device held until now, when they are another vault's, are kept as the retired keys (see "COPIES OF A VAULT
    // THIS DEVICE LEFT"). A place chosen again in the adapter's window (Join Again into a moved folder) is remembered from now on.
    async function adoptVault(vaultKeys, keyName, deviceName, resetLeft) {
      checkpoint();
      const leaving = keys && keys.vaultId !== vaultKeys.vaultId ? keys : null;
      const next = {
        v: STATE_VERSION, enabled: true, adapterId: adapter.id, vaultId: vaultKeys.vaultId, deviceId: makeId(), deviceName: cleanName(deviceName),
        base: null, baseSeq: null, syncedRev: null, pending: null, lastSyncedAt: null, keyName, owed: null,
        resetLeft: resetLeft && resetLeft.length ? resetLeft.slice() : null,
        // The account signed in to now: the one this device syncs through from here on (see signIn).
        accountKey: accountKeyNow, accountName: account,
      };
      await db.syncStore.set(KEYS_KEY, vaultKeys);
      checkpoint();
      if (leaving) {
        try { await db.syncStore.set(RETIRED_KEYS_KEY, leaving); retired = leaving; }
        catch (_) { retired = null; }
        retiredCodes.clear(); retiredKeyFiles.clear();
      } else if (retired && retired.vaultId === vaultKeys.vaultId) {
        retired = null;
        try { await db.syncStore.del(RETIRED_KEYS_KEY); } catch (_) { /* read again and ignored at the next load */ }
      }
      await db.syncStore.set(STATE_KEY, next);
      st = next; keys = vaultKeys; broken = false; loaded = true;
      await keepPlace();
      forgetDownloads();
      codes.clear(); badFiles.clear(); forgetAllFiles(); cacheVault = vaultKeys.vaultId;
      foreignKey = null;
      setPhase('synced');
    }

    // Signs in (a window may open) and says whether the folder already holds a synced copy.
    function connect() {
      return action(async () => {
        const no = mayWrite();
        if (no) return no;
        // A device that does not sync yet is choosing where to sync: an adapter that remembers a place offers the choice again.
        await signIn(true, !enabledNow());
        const folder = await listFolder();
        const vaultExists = !!currentKey(folder.names());
        // A device that syncs (Join Again) chose a place again that holds no synced copy: nothing will be joined there, so the
        // place remembered stays the one in use. One that holds a synced copy is remembered once the person has joined it.
        if (!vaultExists && enabledNow()) await dropPlace();
        return { ok: true, vaultExists, account };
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
        if (folder.names().some((n) => parseSnap(n))) return refuse('folder-not-empty', say('folder-not-empty'));
        // A folder that another program fills and that holds ANY file of a synced copy (an attachment, say) is another device's
        // synced copy on its way: it is joined (or reset on purpose), never set up into, which would start a second history.
        if (settleMs && folder.names().some((n) => parseFile(n))) return refuse('folder-not-empty', say('folder-not-empty'));
        const vault = await createVault(o.passphrase, { iterations });
        const keyName = key(1, makeId());
        checkpoint();
        const ref = await cloud('put', keyName, utf8(JSON.stringify(vault.keyFile)));
        folder = await listFolder();
        if (!folder.has(keyName)) folder.add(keyName, ref);
        if (currentKey(folder.names()) !== keyName) {
          try { await removeName(folder, keyName); } catch (_) { /* a key file that is not in force is ignored by everyone */ }
          return refuse('vault-exists', SAYS['vault-exists']);
        }
        // A connection may name its place only once something is written there (the folder connection writes its marker with
        // the first key file): what it names now is the place this device syncs through from here on.
        accountKeyNow = await readAccountKey();
        await adoptVault(vault.keys, keyName, o.deviceName, null);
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
        // In a folder that another program fills, a key file that cannot be read or is cut short is most likely still
        // arriving: the person is told to wait, not that it is not a key file. (A wrong passphrase is still said so.)
        // One that stays exactly as it is and still cannot be read for the settle wait is damaged (keyGivenUp), and saying "still
        // arriving" for ever would leave the person waiting for nothing: it is said to be damaged, with the way out.
        const ref = folder.refs(inForce)[0];
        const notYet = () => (keyGivenUp(ref) ? refuse('bad-key-file', say('bad-key-join')) : refuse('still-arriving', say('still-arriving')));
        let raw;
        try { raw = await cloud('get', ref); }
        catch (e) {
          if (settleMs && e && e.kind === 'other') return notYet();
          throw e;
        }
        let vaultKeys;
        try { vaultKeys = await openVault(textOf(raw), o.passphrase); }
        catch (e) {
          if (settleMs && e && e.code === 'bad-format') return notYet();
          throw e;
        }
        await adoptVault(vaultKeys, inForce, o.deviceName, null);
        await cycleOnce();
        return { ok: true, state: phase };
      });
    }

    // Forgets the keys and the state on this device and signs out. The cloud folder and the
    // local database are not touched: the data stays here, and the other devices carry on.
    // (Nothing about attachments is lost with the state: what is missing where is worked out
    // afresh at every check, so a device that joins again neither lacks a file for good nor
    // tells the others a file was deleted.)
    function turnOff() {
      stopping++;
      // A transfer in flight stops at once (an adapter that honours the signal), so turning off never waits for a long upload.
      abortTransfers(true);
      return exclusive(async () => {
        try {
          await db.syncStore.del(STATE_KEY);
          await db.syncStore.del(KEYS_KEY);
          await db.syncStore.del(RETIRED_KEYS_KEY);
        } catch (e) {
          stopping--;
          abortTransfers(true);
          const err = errorOf(e);
          return refuse(err.code, cap(err.message, 300));
        }
        st = null; keys = null; broken = false; loaded = true;
        forgetDownloads();
        codes.clear(); badFiles.clear(); forgetAllFiles(); cacheVault = null;
        foreignKey = null;
        retired = null; retiredCodes.clear(); retiredKeyFiles.clear(); keyTrouble.clear();
        clearHold(); still = null; holding = false; heldFor = null;
        setPhase('off');
        try { await adapter.signOut(); } catch (_) { /* signing out is a courtesy */ }
        signedIn = false; account = null;
        stopping--;
        abortTransfers(true);
        tell();
        return { ok: true };
      });
    }

    // A place the person chooses again here (the one remembered cannot be found) is checked before it is used (checkPlace).
    function reconnect() {
      return action(async () => {
        await signIn(true, false, true);
        await cycleOnce();
        return { ok: phase !== 'needs-sign-in', state: phase };
      });
    }

    /* ---------------------------------------------------------------- settling a conflict */

    // The person's answer to the standing question:
    //   'mine'          keep this device's data. Refused ('nothing-to-keep') when the question
    //                   offers no "mine" (this device holds nothing the newest copies lack).
    //   { use: id }     use the newest copy with that id, one of `conflict.others`.
    //   'theirs'        the same as { use: conflict.others[0].id }.
    //
    // First the folder is listed again. If it no longer shows the question the person was shown
    // (another device sent, or settled it), nothing is done with the answer: it was about
    // something else. They are shown the new situation instead.
    //
    // 'mine'  — the answer is written down (`owed`), then a copy holding this device's data and
    //           naming every newest copy as its parent is sent. If the tab dies before the upload,
    //           the next check sees the note and the same newest copies, and sends it then.
    // a copy  — the local database is replaced with that copy's data: discarding this device's data AS
    //           IT WAS WHEN THE PERSON CHOSE is what they chose (the screen keeps a backup file of exactly
    //           that). Anything that changed after the choice was not part of it: the save counter is read
    //           the moment the choice reaches the engine (below, before the action even waits its turn),
    //           and the database refuses the replace, touching nothing, unless the counter is still that
    //           number and nothing is unsaved, in the very step that swaps ('changed-since-choice'). It is
    //           gated like every other replace: with a dialog open or a command running at that instant,
    //           nothing is replaced ('not-now'). Either way the question still stands and the person can
    //           choose again. The same step stores the new base and, when other newest copies remain, the
    //           note that a settling copy is owed.
    //
    // Answers { ok: true, state, sent? }: for 'mine', `sent` says whether the copy that keeps this device's
    // data reached the cloud storage now (false: it is on record and goes up at a later check).
    function resolveConflict(choice) {
      // The save counter at the moment of the choice (see above).
      let revAtChoice = null;
      try { const r = db.localRev(); if (isRev(r)) revAtChoice = r; } catch (_) { revAtChoice = null; }
      return action(async () => {
        let want;
        if (choice === 'mine') want = { mine: true };
        else if (choice === 'theirs') want = { first: true };
        else if (isPlainObject(choice) && typeof choice.use === 'string' && ID_RE.test(choice.use)) want = { id: choice.use };
        else return refuse('invalid-input', 'Choose "mine", "theirs" or { use: the id of one of the other copies }.');
        if (!enabledNow()) return refuse('not-set-up', SAYS['not-set-up']);
        const no = mayWrite();
        if (no) return no;
        if (phase !== 'conflict' || !question) return refuse('no-conflict', SAYS['no-conflict']);
        const shown = question;
        let pick = null;
        if (want.mine) {
          if (!shown.info.mine) return refuse('nothing-to-keep', SAYS['nothing-to-keep']);
        } else {
          const other = want.first ? shown.info.others[0] : shown.info.others.find((x) => x.id === want.id);
          if (!other) return want.first ? refuse('cannot-use-theirs', SAYS['cannot-use-theirs']) : refuse('not-offered', SAYS['not-offered']);
          pick = shown.copies.get(other.id);
          if (other.unreadable || other.needsAppUpdate || !pick || !pick.bytes) return refuse('cannot-use-theirs', SAYS['cannot-use-theirs']);
          // Something was saved while the answer waited its turn: it was not part of the choice.
          if (revAtChoice === null || db.localRev() !== revAtChoice) return refuse('changed-since-choice', SAYS['changed-since-choice']);
        }
        activity = 'checking';
        tell();
        if (!signedIn) await signIn(false);
        const folder = await listFolder();
        if (!(await checkKey(folder))) return problem ? refuse(problem.code, problem.message) : refuse('still-arriving', say('still-arriving'));
        await finishReset(folder);
        const ctx = { sentFiles: new Set() };
        const d = (await checkPending(folder)) === 'ok' ? decideNow(folder).d : null;
        if (!d || d.action !== 'conflict' || conflictSig(d) !== shown.sig) {
          const now = await keepAttachments(folder, ctx);
          if (now) await rounds(now, ctx);
          return refuse('conflict-changed', SAYS['conflict-changed']);
        }
        const tipIds = sortedIds(d.tips.map((n) => parseSnap(n).id));
        if (want.mine) {
          await saveState({ ...st, owed: tipIds });
        } else {
          activity = 'receiving';
          tell();
          await fetchAttachments(folder, pick);
          endTransfer('receiving');
          const r = await apply(pick, revAtChoice, d.tips.length > 1 ? tipIds : null, true);
          if (r !== 'applied') {
            // Nothing was replaced, and the question still stands (phase and question are untouched).
            if (r === 'not-allowed') return refuse('not-now', SAYS['not-now']);
            // The counter is still the one of the choice: the database could not save something that was waiting.
            if (db.localRev() === revAtChoice) return refuse('cannot-save-now', SAYS['cannot-save-now']);
            return refuse('changed-since-choice', SAYS['changed-since-choice']);
          }
        }
        // From here the answer is on record, and the question is no longer one. Whatever stops
        // the upload now (offline, signed out, a save that is slow) is an ordinary state, and the
        // next check finishes the job.
        question = null;
        setPhase('synced');
        try {
          const now = await keepAttachments(folder, ctx);
          if (now) await rounds(now, ctx);
        } catch (e) { fail(e); }
        // Whether the copy that keeps this device's data went up now: it is no longer owed only once it did.
        if (want.mine) return { ok: true, state: phase, sent: !st.owed && phase === 'synced' };
        return { ok: true, state: phase };
      });
    }

    /* ---------------------------------------------------------------- passphrase and reset */

    // Writes the next key file (the same two keys, locked under the new passphrase), then removes
    // the older ones. Nothing is uploaded again: every copy was sealed with the two keys, not with
    // the passphrase. Devices already set up notice the new name and carry on.
    function changePassphrase(oldPassphrase, newPassphrase) {
      return action(async () => {
        if (!enabledNow()) return refuse('not-set-up', SAYS['not-set-up']);
        const no = mayWrite();
        if (no) return no;
        if (tooShort(newPassphrase)) return refuse('weak-passphrase', SAYS['weak-passphrase']);
        if (!signedIn) await signIn(false);
        let folder = await listFolder();
        if (!(await checkKey(folder))) return problem ? refuse(problem.code, problem.message) : refuse('still-arriving', say('still-arriving'));
        const inForce = parseKey(st.keyName);
        if (inForce.n >= MAX_KEY_N) return refuse('too-many-keys', SAYS['too-many-keys']);
        const raw = await cloud('get', folder.refs(st.keyName)[0]);
        const nextFile = await relockVault(textOf(raw), oldPassphrase, newPassphrase, { iterations });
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
    // Then this device adopts the new vault, writing down every old copy, attachment and key file
    // still to be removed (resetLeft), removes them, and sends copy 1.
    // If a removal fails (offline, say), the reset has still happened: the answer is ok, with the
    // warning 'cleanup-pending', and the next check removes the rest before it sends anything.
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
        // A key file at the highest number there is leaves no number above it. Key files that are not key files at all (damaged,
        // or a file planted under such a name) are not counted, so the reset can go past them; they are removed with the rest.
        if (top >= MAX_KEY_N) top = await topReadableKey(folder);
        if (top >= MAX_KEY_N) return refuse('too-many-keys', 'This cloud folder cannot be reset again from the app. Empty the folder in the cloud storage itself, then set up sync.');
        const vault = await createVault(o.passphrase, { iterations });
        const keyName = key(top + 1, makeId());
        const deviceName = typeof o.deviceName === 'string' && o.deviceName.trim() ? o.deviceName : (st ? st.deviceName : '');
        const snaps = all.map(parseSnap).filter(Boolean).sort((a, b) => a.seq - b.seq || (a.name < b.name ? -1 : 1)).map((s) => s.name);
        const doomed = snaps.concat(all.filter((n) => parseFile(n)), all.filter((n) => parseKey(n)));
        checkpoint();
        await cloud('put', keyName, utf8(JSON.stringify(vault.keyFile)));
        await adoptVault(vault.keys, keyName, deviceName, doomed);
        try { await finishReset(folder); }
        catch (e) {
          if (e === CANCELLED) throw e;
          fail(e);
          return { ok: true, state: phase, warning: 'cleanup-pending', message: SAYS['cleanup-pending'] };
        }
        await cycleOnce();
        return { ok: true, state: phase };
      });
    }

    // The highest number among the key files that read as key files (each is read; one that cannot be fetched or read counts
    // as damaged). Only asked when the numbers alone leave no room for a reset.
    async function topReadableKey(folder) {
      let top = 0;
      for (const n of folder.names()) {
        const k = parseKey(n);
        if (!k || k.n <= top) continue;
        try { readKeyFile(textOf(await cloud('get', folder.refs(n)[0]))); top = k.n; }
        catch (e) { if (e === CANCELLED || (e && (e.kind === 'auth' || e.kind === 'offline'))) throw e; }
      }
      return top;
    }

    /* ---------------------------------------------------------------- when it runs */

    function syncNow() { return request(); }

    // Cheap, and safe to call often: when a copy is waiting for the gate and the gate is now open,
    // start a check (which applies it). Otherwise nothing happens.
    function poke() {
      if (alive && phase === 'update-ready' && gateOpen()) request();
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
      if (stopWatching || !alive) return;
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

    // Makes this engine inert for good (the tab may no longer write, or a new engine takes over): no more
    // checks start, a check or action in flight stops at its next step and writes nothing after it
    // (checkpoint), no timer of its own fires, and the screen is told nothing more. `idle()` resolves once
    // whatever was in flight has ended, so the next engine starts only then.
    function stop() {
      alive = false;
      abortTransfers(false);
      if (stopWatching) { stopWatching(); stopWatching = null; }
      clearSuspect();
      clearPendingLook();
      clearHold();
      forgetAllFiles();
      if (progressTimer !== null) { timers.clear(progressTimer); progressTimer = null; }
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
      // fn({ deviceName, at }) at the instant a received copy is swapped in (synchronously, inside
      // the database's own step): from here until onApplied the screen shows data that is being
      // replaced, and should take no input.
      onApplying: (fn) => subscribe(applyingListeners, fn),
      // fn({ deviceName, at, ok }) when a replace has finished (ok: true) or, after it reached the
      // swap, was put back (ok: false: the old data is in place again). Either way, redraw.
      onApplied: (fn) => subscribe(appliedListeners, fn),
      setGate: (fn) => { gate = typeof fn === 'function' ? fn : null; },
      poke, start, stop,
      // Resolves once nothing this engine queued is still running (after stop(): once its last step ended).
      idle: () => chain.then(() => {}),
      checkAtBoot, syncNow, connect, setUp, join, reconnect, turnOff, resolveConflict, changePassphrase, resetCloud,
    };
  }

  /* ================================================================================================
   * The app's own engine, and what the screen calls (plan section 14.4)
   * ============================================================================================== */

  const adapters = new Map();
  let appEngine = null;
  let retiring = null;   // the engine stop() made inert, until its last step has ended (see start)
  let starting = null;
  let appGate = null;
  let appOptions = {};
  const appChange = new Set();
  const appApplied = new Set();
  const appApplying = new Set();

  const offStatus = () => ({
    available: false, enabled: false, state: 'off', busy: false, account: null, deviceName: '', adapterId: null, lastSyncedAt: null, error: null, conflict: null,
    progress: null, files: [],
  });

  // A cloud provider's file (js/sync-<provider>.js, phase 5) announces itself here at load time.
  function registerAdapter(adapter) {
    const a = readAdapter(adapter);
    if (!a) throw syncError('invalid-input', 'An adapter needs an id (a-z, 0-9, -) and the seven functions of plan section 8.');
    adapters.set(a.id, a);
  }

  // What the screen may know of each connection: its id and label, and two things only some connections give: `noun`, how a
  // sentence names it ("the sync folder"; the label is used where there is none), and `unavailable`, the sentence that says
  // why it cannot be used in this browser ('' when it can). A key is present only when the connection gives it.
  function listAdapters() {
    return Array.from(adapters.values(), (a) => {
      const out = { id: a.id, label: cap(a.label, 60) || a.id };
      if (typeof a.noun === 'string' && a.noun) out.noun = cap(a.noun, 60);
      if (typeof a.unavailable === 'function') {
        let why = '';
        try { const w = a.unavailable(); why = typeof w === 'string' ? cap(w, 300) : ''; } catch (_) { why = ''; }
        out.unavailable = why;
      }
      return out;
    });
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
      referencedUploadNames: () => D().referencedUploadNames(),
      listUploadNames: () => D().listUploadNames(),
      getUpload: (name) => D().getUpload(name),
      saveUpload: (name, blob) => D().saveUpload(name, blob),
      deleteUpload: (name) => D().deleteUpload(name),
      liveSummary: () => D().liveSummary(),
      isReadOnly: () => !!D().isReadOnly,
      // One read-only question the engine asks to tell whether this device holds data (see holdsData).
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

  // The app's engine never gets `iterations`: every key file the app writes uses the default.
  function buildApp(adapter) {
    if (appEngine) { appEngine.stop(); retiring = appEngine; }
    const engine = createEngine({
      db: appPort(), adapter, appVersion: global.APP_VERSION,
      now: appOptions.now, random: appOptions.random, timers: appOptions.timers,
      gate: () => (appGate ? appGate() === true : true),
    });
    engine.onChange((s) => { for (const fn of Array.from(appChange)) { try { fn(s); } catch (_) { /* a listener's own fault */ } } });
    engine.onApplying((info) => { for (const fn of Array.from(appApplying)) { try { fn(info); } catch (_) { /* a listener's own fault */ } } });
    engine.onApplied((info) => { for (const fn of Array.from(appApplied)) { try { fn(info); } catch (_) { /* a listener's own fault */ } } });
    appEngine = engine;
    return engine;
  }

  // Called once by the app after the database has booted. Builds the app's engine and starts
  // watching for saves. It does not check the cloud: the app does that with checkAtBoot.
  // `options` may hold `now`, `random` and `timers` (tests); anything else is ignored.
  function start(options) {
    if (appEngine) return Promise.resolve(appEngine.status());
    if (starting) return starting;
    if (!appCanSync()) return Promise.resolve(offStatus());
    const given = isPlainObject(options) ? options : {};
    appOptions = { now: given.now, random: given.random, timers: given.timers };
    starting = (async () => {
      // A tab that stopped syncing a moment ago (it was read-only for a while, say) may still have a step of
      // its old engine in flight. Two engines must never act at once (two copies sent, one's state stored
      // over the other's): the new one is built only once the old one has finished that step. The old one
      // writes nothing after it (it is inert), so this wait is short.
      if (retiring) { const old = retiring; try { await old.idle(); } catch (_) { /* it ended */ } if (retiring === old) retiring = null; }
      if (appEngine) return appEngine.status();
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

  // Stops syncing in this tab (it became read-only). The engine becomes inert at once; start() builds a new
  // one only after the old one's last step has ended.
  function stop() {
    if (appEngine) { appEngine.stop(); retiring = appEngine; }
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
    KEEP_COPIES,
    prunable,
    nextSeq,
    tips: tipNames,
    crypto: cryptoApi,
    estimateTimeLeft,

    registerAdapter,
    adapters: listAdapters,
    createEngine,
    start,
    stop,
    status: () => (appEngine ? appEngine.status() : offStatus()),
    onChange: (fn) => subscribeApp(appChange, fn),
    onApplying: (fn) => subscribeApp(appApplying, fn),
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
