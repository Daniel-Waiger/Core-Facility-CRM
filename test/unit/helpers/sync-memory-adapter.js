/* sync-memory-adapter.js — a cloud folder held in memory, for the device-sync engine tests.
 *
 * docs/plans/device-sync-architecture.md, section 8: an adapter is seven functions (signIn, signOut, account, list, get, put,
 * remove) and every error it throws has a `kind` of auth, offline or other. This file is the "memory adapter" that section
 * describes: never shipped, and the way the engine is built and tested before any real cloud exists.
 *
 *   const cloud = createCloud();              // one folder
 *   const a = cloud.device({ name: 'PC' });   // one device's adapter onto it (each device gets its own)
 *
 * What a test can do to it:
 *   a.fail(op, kind, { nth, after, times })   the nth coming call of `op` throws an error of that kind. With `after: true` the
 *                                             operation is carried out first and THEN reported as failed (an upload that arrived
 *                                             although the answer was lost).
 *   a.pause(op, { nth })                      the nth coming call of `op` stops before doing anything until release() is
 *                                             called; `reached` resolves when it got there. This is how two devices are made to
 *                                             act "at the same moment".
 *   a.onOp(fn)                                fn({ phase: 'before' | 'after', op, args, result }) around every operation.
 *                                             A hook may throw (the operation then fails that way) or kill the tab.
 *   a.expire()                                the sign-in is gone and cannot be renewed without a person (interactive sign-in).
 *   a.setOffline(true)                        every operation fails as offline until set back.
 *   a.reportProgress({ chunks, step, after }) from now on get and put report progress within each file the way a real provider may
 *                                             (the engine's optional onProgress, plan section 8): `chunks` reports, the k-th being
 *                                             size × k / chunks; before each one `await step({ op, k, chunks, size })` runs, which is
 *                                             how a test makes a file take time (moving its clock, firing its timers). `after(onProgress,
 *                                             size)` runs once the file is done: a misbehaving provider's late or nonsense reports.
 *                                             reportProgress(null) stops it. Without it, the adapter reports nothing, as most may.
 *   a.progressArgs                            for every get and put, whether it was handed an onProgress (true / false), in order.
 *   cloud.names() / read / write / erase / damage / calls ...   look at, and tamper with, the folder directly.
 *
 * A "tab" (createTab) is the life of one browser tab, shared by a device's adapter and its database: every operation ticks it
 * before and after, and a tab told to die at tick k throws TabDied there and at every later call, so nothing more is read or
 * written by that engine: what a real tab that was closed would do. Counting the ticks of one run and then dying at each of
 * them in turn is how the tests cover "the tab dies between any two steps".
 */
'use strict';

class AdapterError extends Error {
  constructor(kind, message) { super(message); this.name = 'AdapterError'; this.kind = kind; }
}

class TabDied extends Error {
  constructor() { super('the tab died'); this.name = 'TabDied'; this.tabDied = true; }
}

// The life of one tab. `dieAt = k` kills it at its k-th tick (1-based); `dieOn = label` kills it at the first tick of that name
// (for instance 'db.replaceDatabase:stored': the data is stored, the attachments are not yet).
function createTab() {
  const tab = {
    n: 0,
    dieAt: null,
    dieOn: null,
    dead: false,
    trace: [],
    tick(label) {
      if (tab.dead) throw new TabDied();
      tab.n += 1;
      tab.trace.push(label);
      if ((tab.dieAt !== null && tab.n >= tab.dieAt) || (tab.dieOn !== null && label === tab.dieOn)) { tab.dead = true; throw new TabDied(); }
    },
    kill() { tab.dead = true; },
  };
  return tab;
}

function createCloud() {
  const files = new Map();          // ref → { name, bytes }
  let nextRef = 1;
  const cloud = {
    offline: false,
    // Every upload ever accepted, in order: { name, by } (also the ones erased since).
    uploads: [],
    downloads: [],
    removals: [],

    names: () => Array.from(files.values(), (f) => f.name),
    has: (name) => cloud.names().includes(name),
    refOf(name) { for (const [ref, f] of files) if (f.name === name) return ref; return null; },
    // The name of the file a ref points to (null when there is none).
    nameOf(ref) { const f = files.get(ref); return f ? f.name : null; },
    read(name) { const ref = cloud.refOf(name); return ref === null ? null : files.get(ref).bytes.slice(); },
    // Puts a file straight into the folder (no adapter, no checks): for forged, foreign or pre-existing files.
    write(name, bytes) { const ref = 'ref-' + (nextRef++); files.set(ref, { name, bytes: Uint8Array.from(bytes) }); return ref; },
    erase(name) { let n = 0; for (const [ref, f] of Array.from(files)) if (f.name === name) { files.delete(ref); n++; } return n; },
    // Changes a stored file in place (the same ref and name): what a provider or an attacker altering it would look like.
    damage(name, fn) { const ref = cloud.refOf(name); const f = files.get(ref); f.bytes = Uint8Array.from(fn(f.bytes.slice())); },
    size: () => files.size,
    device,
  };

  function device(options = {}) {
    // What survives a reload of the tab on that device (whether the browser can renew the sign-in without a person).
    const session = options.session || { silentOk: true };
    const tab = options.tab || null;
    const label = options.name || 'device';
    let signedIn = false;
    let offline = false;
    const plans = [];       // { op, left, kind, after, times }
    const pauses = [];      // { op, left, hit, gate }
    const hooks = new Set();
    let reporting = null;   // reportProgress settings, or null
    const progressArgs = [];
    const calls = { signIn: 0, signOut: 0, account: 0, list: 0, get: 0, put: 0, remove: 0 };

    const tick = (text) => { if (tab) tab.tick(text); };

    async function fire(phase, op, args, result) {
      for (const fn of Array.from(hooks)) await fn({ phase, op, args, result });
    }

    function takePlan(op) {
      for (let i = 0; i < plans.length; i++) {
        const p = plans[i];
        if (p.op !== op) continue;
        p.left -= 1;
        if (p.left > 0) continue;
        p.times -= 1;
        if (p.times <= 0) plans.splice(i, 1); else p.left = 1;
        return p;
      }
      return null;
    }

    function takePause(op) {
      for (let i = 0; i < pauses.length; i++) {
        const p = pauses[i];
        if (p.op !== op) continue;
        p.left -= 1;
        if (p.left > 0) continue;
        pauses.splice(i, 1);
        return p;
      }
      return null;
    }

    // Reports progress within one file, when the test asked for it and the engine handed an onProgress.
    async function report(op, opts, size) {
      const fn = opts && typeof opts.onProgress === 'function' ? opts.onProgress : null;
      if (op === 'get' || op === 'put') progressArgs.push(!!fn);
      if (!reporting || !fn) return;
      const { chunks = 4, step = null } = reporting;
      for (let k = 1; k <= chunks; k++) {
        if (step) await step({ op, k, chunks, size });
        fn(Math.floor((size * k) / chunks));
      }
    }

    async function run(op, args, perform, { needsSignIn = true, during = null } = {}) {
      tick('cloud.' + op + ':before');
      calls[op] += 1;
      await fire('before', op, args);
      // A hook may have killed the tab: a dead tab does nothing more.
      if (tab && tab.dead) throw new TabDied();
      const pause = takePause(op);
      if (pause) {
        pause.hit();
        await pause.gate;
        if (tab && tab.dead) throw new TabDied();
      }
      const plan = takePlan(op);
      if (plan && !plan.after) throw new AdapterError(plan.kind, `${op} failed (${plan.kind})`);
      if (offline || cloud.offline) throw new AdapterError('offline', 'The network is not reachable.');
      if (needsSignIn && !signedIn) throw new AdapterError('auth', 'Not signed in.');
      await Promise.resolve();
      if (during) await during();
      const result = perform();
      if (plan && plan.after) throw new AdapterError(plan.kind, `${op} was carried out, but the answer was lost (${plan.kind})`);
      await fire('after', op, args, result);
      tick('cloud.' + op + ':after');
      return result;
    }

    const adapter = {
      id: options.id || 'memory',
      label: options.label || 'Memory (tests)',

      signIn(opts) {
        const interactive = !!(opts && opts.interactive);
        return run('signIn', [opts], () => {
          if (!interactive && !session.silentOk) throw new AdapterError('auth', 'A person must sign in again.');
          session.silentOk = true;
          signedIn = true;
        }, { needsSignIn: false });
      },
      signOut() {
        return run('signOut', [], () => { signedIn = false; session.silentOk = false; }, { needsSignIn: false });
      },
      account() { calls.account += 1; return signedIn ? 'person@example.org' : null; },

      list(prefix) {
        return run('list', [prefix], () => {
          const out = [];
          for (const [ref, f] of files) if (f.name.startsWith(prefix || '')) out.push({ name: f.name, ref, size: f.bytes.length });
          return out;
        });
      },
      get(ref, opts) {
        const f0 = files.get(ref);
        const size = f0 ? f0.bytes.length : 0;
        const after = () => { if (reporting && reporting.after && opts && typeof opts.onProgress === 'function') reporting.after(opts.onProgress, size); };
        return run('get', [ref], () => {
          const f = files.get(ref);
          if (!f) throw new AdapterError('other', 'No such file.');
          cloud.downloads.push({ name: f.name, by: label });
          // A real provider hands back an ArrayBuffer; so does this.
          after();
          return f.bytes.slice().buffer;
        }, { during: () => report('get', opts, size) });
      },
      put(name, bytes, opts) {
        const size = bytes instanceof Uint8Array ? bytes.length : 0;
        return run('put', [name, bytes], () => {
          if (typeof name !== 'string' || !name) throw new AdapterError('other', 'A file needs a name.');
          if (!(bytes instanceof Uint8Array)) throw new AdapterError('other', 'put takes bytes.');
          // "Always a new name; never replaces."
          if (cloud.has(name)) throw new AdapterError('other', 'A file of that name already exists: ' + name);
          const ref = 'ref-' + (nextRef++);
          files.set(ref, { name, bytes: bytes.slice() });
          cloud.uploads.push({ name, by: label });
          if (reporting && reporting.after && opts && typeof opts.onProgress === 'function') reporting.after(opts.onProgress, size);
          return ref;
        }, { during: () => report('put', opts, size) });
      },
      remove(ref) {
        return run('remove', [ref], () => {
          const f = files.get(ref);
          // Removing what is already gone is not an error (another device cleaned up first).
          if (f) { files.delete(ref); cloud.removals.push({ name: f.name, by: label }); }
        });
      },

      // ---- what only a test uses ----
      calls,
      fail(op, kind, { nth = 1, after = false, times = 1 } = {}) { plans.push({ op, left: nth, kind, after, times }); },
      clearFaults() { plans.length = 0; },
      pause(op, { nth = 1 } = {}) {
        let hit; let release;
        const reached = new Promise((r) => { hit = r; });
        const gate = new Promise((r) => { release = r; });
        pauses.push({ op, left: nth, hit, gate });
        return { reached, release };
      },
      // Forgets every pause not yet reached (one that was armed for a call that never came).
      clearPauses() { pauses.length = 0; },
      onOp(fn) { hooks.add(fn); return () => hooks.delete(fn); },
      expire() { signedIn = false; session.silentOk = false; },
      setOffline(v) { offline = !!v; },
      reportProgress(settings) { reporting = settings ? { ...settings } : null; },
      progressArgs,
      isSignedIn: () => signedIn,
      session,
    };
    return adapter;
  }

  return cloud;
}

module.exports = { createCloud, createTab, AdapterError, TabDied };
