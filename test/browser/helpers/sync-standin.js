/* sync-standin.js — a stand-in cloud folder for the Device Sync browser suites, held in the Node test process.
 *
 * The same stand-in as test/browser/sync.spec.js (files by reference, every call written down with the tab that made it), with
 * what the suites written after the second review need on top: an account per device (`account` and `accountKey`, so a sign-in to
 * another account can be made), a sign-in that waits until released (a sign-in window left open), uploads or downloads of
 * attachments that the cloud refuses, and a listing that waits until released.
 *
 * A page gets the cloud through `exposeFunction('__syncCloud', …)` and the in-page adapter `pageAdapter` (an init script), which the
 * app accepts only because window.__CFT_TEST_HOOKS__ is set (SYNC_TEST_ADAPTER in js/app.js).
 */
'use strict';

function createCloud() {
  const files = new Map();
  let next = 1;
  const calls = [];
  const signedOut = new Set();
  const accounts = new Map();       // device -> { key, name }
  const waits = new Map();          // `${device}:${op}` -> { release, reached, hit }
  const refuseFiles = new Map();    // device -> { put: message | null, get: message | null }
  function pausePoint(device, op) {
    const w = waits.get(device + ':' + op);
    if (!w) return null;
    waits.delete(device + ':' + op);
    w.hit();
    return w.gate;
  }
  async function handle(tab, device, op, a, b) {
    calls.push({ tab, device, op, name: op === 'put' ? a : null });
    const fail = (kind, message) => ({ error: { kind, message } });
    const acct = accounts.get(device) || { key: null, name: 'facility@example.org' };
    switch (op) {
      case 'signIn': {
        const gate = a ? pausePoint(device, 'signIn') : null;
        if (gate) await gate;
        if (signedOut.has(device)) { if (!a) return fail('auth', 'Signed out.'); signedOut.delete(device); }
        return { value: null };
      }
      case 'signOut': return { value: null };
      case 'account': return { value: acct.name };
      case 'accountKey': return { value: acct.key };
      case 'list': {
        const gate = pausePoint(device, 'list');
        if (gate) await gate;
        if (signedOut.has(device)) return fail('auth', 'Signed out.');
        return { value: Array.from(files, ([ref, f]) => ({ name: f.name, ref, size: f.bytes.length })) };
      }
      case 'get': {
        if (signedOut.has(device)) return fail('auth', 'Signed out.');
        const f = files.get(a);
        if (!f) return fail('other', 'No such file.');
        const r = refuseFiles.get(device);
        if (r && r.get && f.name.startsWith('file-')) return fail('other', r.get);
        return { value: f.bytes.toString('base64') };
      }
      case 'put': {
        if (signedOut.has(device)) return fail('auth', 'Signed out.');
        const r = refuseFiles.get(device);
        if (r && r.put && String(a).startsWith('file-')) return fail('other', r.put);
        const ref = 'ref-' + (next++);
        files.set(ref, { name: a, bytes: Buffer.from(b, 'base64') });
        return { value: ref };
      }
      case 'remove': files.delete(a); return { value: null };
      default: return fail('other', 'Unknown operation ' + op);
    }
  }
  return {
    handle, calls, files,
    names: () => Array.from(files.values(), (f) => f.name).sort(),
    snapNames: () => Array.from(files.values(), (f) => f.name).filter((n) => n.startsWith('snap-')).sort(),
    callsBy: (device, op) => calls.filter((c) => c.device === device && (!op || c.op === op)),
    signOut: (device) => signedOut.add(device),
    setAccount: (device, key, name) => accounts.set(device, { key, name }),
    // The next call of `op` by `device` waits until release(); `reached` resolves when it got there.
    pause(device, op) {
      let hit; let release;
      const reached = new Promise((r) => { hit = r; });
      const gate = new Promise((r) => { release = r; });
      waits.set(device + ':' + op, { hit, gate });
      return { reached, release };
    },
    refuseFiles: (device, { put = null, get = null } = {}) => refuseFiles.set(device, { put, get }),
  };
}

/* Runs in the page before any script: the test hook and the adapter, which forwards each operation to the cloud above. With
   `accountKey`, the adapter can name the signed-in account (the optional accountKey() of the adapter contract). */
function pageAdapter(opts) {
  window.__CFT_TEST_HOOKS__ = true;
  if (opts.failsafeMs) window.__CFT_SYNC_FAILSAFE_MS__ = opts.failsafeMs;
  window.__tabId = Math.random().toString(36).slice(2);
  const device = opts.device;
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = (t) => { const s = atob(t); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
  const call = async (op, a, b) => {
    const r = await window.__syncCloud(window.__tabId, device, op, a, b);
    if (r && r.error) { const e = new Error(r.error.message); e.kind = r.error.kind; throw e; }
    return r ? r.value : undefined;
  };
  const adapter = {
    id: 'standin', label: 'Stand-In Cloud',
    signIn: (o) => call('signIn', !!(o && o.interactive)),
    signOut: () => call('signOut'),
    account: () => call('account'),
    list: (prefix) => call('list', prefix || ''),
    get: async (ref) => unb64(await call('get', ref)).buffer,
    put: async (name, bytes) => call('put', name, b64(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))),
    remove: (ref) => call('remove', ref),
  };
  if (opts.accountKey) adapter.accountKey = () => call('accountKey');
  window.__CFT_SYNC_TEST_ADAPTER__ = adapter;
}

module.exports = { createCloud, pageAdapter };
