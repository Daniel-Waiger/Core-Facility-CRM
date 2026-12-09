/* review2-gdrive-requests.test.js — independent review of js/sync-gdrive.js (Device Sync, Google Drive): requests that never end.
 *
 * Written by a reviewer, not the author; expected to FAIL against the code as reviewed.
 *
 * The fake fetch here behaves as a browser's does on a connection that delivers the status line and headers and then stalls: the
 * promise of fetch() resolves, and reading the body (json()) waits until bytes arrive or the request's AbortSignal fires, when it
 * rejects with an AbortError.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { readSource } = require('./helpers/load-module');

const SRC = readSource('sync-gdrive');
const CLIENT = '1-a.apps.googleusercontent.com';

function stalledBodyFetch() {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(url);
    const signal = init && init.signal;
    const body = () => new Promise((_, reject) => {
      if (!signal) return;   // without a signal nothing can ever end the read
      if (signal.aborted) { reject(new DOMException('aborted', 'AbortError')); return; }
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
    return { status: 200, headers: { get: () => null }, json: body, arrayBuffer: body, body: null };
  };
  return { fetch, calls };
}

function load(fetch) {
  const session = new Map([['cft-sync-gdrive-token', JSON.stringify({ t: 'tok', e: Date.now() + 3600 * 1000, c: CLIENT })]]);
  const w = {
    __CFT_TEST_HOOKS__: true,
    Sync: { registerAdapter() {} },
    UI: { storage: { getItem: (k) => (k === 'sync-gdrive-client-id' ? CLIENT : null), setItem() {} } },
    sessionStorage: { getItem: (k) => session.get(k) || null, setItem: (k, v) => session.set(k, v), removeItem: (k) => session.delete(k) },
    fetch, crypto: globalThis.crypto,
  };
  new Function('window', SRC)(w);
  const H = w.__CFT_SYNC_GDRIVE__;
  H.setTiming({ requestTimeoutMs: 50, stallTimeoutMs: 50 });
  return H.adapter;
}

const settlesWithin = (p, ms) => Promise.race([
  p.then(() => 'resolved', () => 'rejected'),
  new Promise((r) => setTimeout(() => r('still waiting'), ms)),
]);

describe('review: a request whose answer stalls after its headers', () => {
  /* WHAT GOES WRONG: send() arms the time limit with an AbortController and CLEARS it as soon as fetch() resolves, i.e. when the
     headers have arrived. list() (and remove(), the session start of a large upload, account()) then read the body with res.json()
     under no time limit at all. On a connection that stalls between the headers and the body (a mobile or captive network, a
     sleeping laptop), the listing never ends: the engine's check never ends, and because the engine runs one thing at a time, no
     later check, no Reconnect and no Turn Off can run either (Turn Off waits behind the check for good) until the tab is reloaded.
     get() has its own stall timer for the body; the others have none. js/sync-gdrive.js send(): `finally { if (timer) clearTimeout(timer); }`. */
  test('list() ends (as offline) when the body never arrives', async () => {
    const f = stalledBodyFetch();
    const a = load(f.fetch);
    const p = a.list('');
    const outcome = await settlesWithin(p, 1500);
    assert.equal(outcome, 'rejected', `list() is ${outcome} 1.5 s after a 50 ms request limit (${f.calls.length} request sent)`);
  });

  test('remove() ends when the body of a failed answer never arrives', async () => {
    const calls = [];
    const fetch = async (url, init) => {
      calls.push(url);
      const signal = init.signal;
      const body = () => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); });
      return { status: 503, headers: { get: () => null }, json: body, body: null };   // failureOf() reads the error body
    };
    const a = load(fetch);
    const outcome = await settlesWithin(a.remove('abc123'), 1500);
    assert.equal(outcome, 'rejected', `remove() is ${outcome}`);
  });
});
