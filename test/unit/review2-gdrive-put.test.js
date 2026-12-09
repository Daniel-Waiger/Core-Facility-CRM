/* review2-gdrive-put.test.js — independent review of js/sync-gdrive.js (Device Sync, Google Drive), the resumable upload.
 *
 * Written by a reviewer, not the author. Each test states a property the adapter should have and is expected to FAIL against the
 * code as reviewed; the comment above each says what goes wrong for the person.
 *
 * The adapter is loaded against a window of our own, with a fake Drive answering both fetch (session start, listings) and
 * XMLHttpRequest (the pieces of an upload), modelled on Google's documented resumable-upload protocol: a session start answers
 * 200 + Location; a piece answers 308 + Range while bytes are missing and 200 + the file when the last byte arrives; a status
 * query (empty PUT, Content-Range "bytes * /total") answers 308 + Range or 200 + the file.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { readSource } = require('./helpers/load-module');

const SRC = readSource('sync-gdrive');
const CLIENT = '1-a.apps.googleusercontent.com';
const TOKEN_KEY = 'cft-sync-gdrive-token';
const PIECE = 256 * 1024;

/* A fake Drive. `onPiece(ctx)` may decide what a piece PUT answers ({ network: true } or nothing = default handling).
   `tokens` maps a token to the instant (by Date.now) it runs out; an expired or unknown token is a 401, as Google answers. */
function fakeDrive({ onPiece, onStatus, tokens } = {}) {
  const g = { sessions: new Map(), files: new Map(), xhrs: 0, pieces: 0, statusQueries: 0, starts: 0, next: 1, log: [] };
  const authOk = (h) => {
    const m = /^Bearer (\S+)$/.exec((h && (h.Authorization || h.authorization)) || '');
    if (!m) return false;
    if (!tokens) return true;
    const until = tokens.get(m[1]);
    return typeof until === 'number' && until > Date.now();
  };
  g.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/upload/drive/v3/files' && init.method === 'POST' && u.searchParams.get('uploadType') === 'resumable') {
      if (!authOk(init.headers)) return resp(401, { error: { code: 401, errors: [{ reason: 'authError' }] } });
      g.starts += 1;
      const sid = 's' + g.starts;
      g.sessions.set(sid, { total: Number(init.headers['X-Upload-Content-Length']), got: 0, fileId: null, name: JSON.parse(init.body).name });
      return resp(200, null, { Location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id&upload_id=${sid}` });
    }
    // Added after the review: Drive's "about" answer, which real Google gives too (one account here, whatever the token).
    if (u.pathname === '/drive/v3/about' && init.method === 'GET') {
      if (!authOk(init.headers)) return resp(401, { error: { code: 401, errors: [{ reason: 'authError' }] } });
      return resp(200, { user: { permissionId: '01234567890123456789', emailAddress: 'a@b.org', displayName: 'A' } });
    }
    throw new Error('unexpected fetch ' + init.method + ' ' + url);
  };
  function resp(status, body, headers) {
    return { status, headers: { get: (n) => (headers || {})[n] || null }, json: async () => body, body: null };
  }
  g.answer = (method, url, headers, body) => {
    g.xhrs += 1;
    const u = new URL(url);
    const s = g.sessions.get(u.searchParams.get('upload_id'));
    if (!s) return { status: 404, text: JSON.stringify({ error: { code: 404 } }) };
    const cr = headers['Content-Range'] || '';
    const range = () => (s.got > 0 ? { Range: `bytes=0-${s.got - 1}` } : {});
    if (/^bytes \*\//.test(cr)) {
      g.statusQueries += 1;
      if (onStatus) { const a = onStatus({ g, s }); if (a) return a; }
      if (s.fileId) return { status: 200, text: JSON.stringify({ id: s.fileId }) };
      return { status: 308, headers: range() };
    }
    g.pieces += 1;
    if (onPiece) { const a = onPiece({ g, s, cr }); if (a) return a; }
    if (!authOk(headers)) return { status: 401, text: JSON.stringify({ error: { code: 401, errors: [{ reason: 'authError' }] } }) };
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
    const a = Number(m[1]); const z = Number(m[2]);
    if (a !== s.got) return { status: 400, text: JSON.stringify({ error: { code: 400, message: 'wrong offset' } }) };
    s.got = z + 1;
    if (s.got === s.total) { s.fileId = 'file' + (g.next++); g.files.set(s.fileId, s.name); return { status: 200, text: JSON.stringify({ id: s.fileId }) }; }
    return { status: 308, headers: range() };
  };
  g.XHR = class {
    constructor() { this.upload = {}; this.status = 0; this.responseText = ''; this._h = {}; this._rh = {}; }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(k, v) { this._h[k] = v; }
    getResponseHeader(n) { return Object.prototype.hasOwnProperty.call(this._rh, n) ? this._rh[n] : null; }
    abort() { if (this.onabort) this.onabort(); }
    send(body) {
      setImmediate(() => {
        const a = g.answer(this.method, this.url, this._h, body);
        if (a.network) { if (this.onerror) this.onerror(); return; }
        if (body && this.upload.onprogress) this.upload.onprogress({ loaded: body.length });
        this.status = a.status; this.responseText = a.text || ''; this._rh = a.headers || {};
        this.onload();
      });
    }
  };
  return g;
}

function loadAdapter(g, { token = 'tok-1', life = 3600 * 1000 } = {}) {
  const session = new Map();
  if (token) session.set(TOKEN_KEY, JSON.stringify({ t: token, e: Date.now() + life, c: CLIENT }));
  const store = { 'sync-gdrive-client-id': CLIENT };
  const w = {
    __CFT_TEST_HOOKS__: true,
    Sync: { registerAdapter() {} },
    UI: { storage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } } },
    sessionStorage: { getItem: (k) => session.get(k) || null, setItem: (k, v) => session.set(k, v), removeItem: (k) => session.delete(k) },
    fetch: g.fetch, XMLHttpRequest: g.XHR, crypto: globalThis.crypto,
  };
  new Function('window', SRC)(w);
  const H = w.__CFT_SYNC_GDRIVE__;
  H.setTiming({ backoffBaseMs: 1, backoffJitterMs: 1, backoffMaxMs: 2 });
  return { H, a: H.adapter, session };
}

describe('review: a resumable upload must end', () => {
  /* WHAT GOES WRONG: sendPieces resets its failure counter (`tries = 0`) on every 308, and the status query it sends after each
     failed piece answers 308. So when every piece fails (a network or proxy that drops request bodies of this size, a stall, or
     Google answering 429/5xx to data PUTs while the small status query passes) and every status query succeeds, the loop
     "piece fails -> wait ~1 s -> ask -> 308 -> piece fails ..." never ends. put() never returns; the engine's one-at-a-time chain
     is held for good, so no later check runs, Reconnect and Turn Off wait behind it (Turn Off never finishes), and an 8 MiB piece
     is re-sent about once a second for as long as the tab is open (unbounded data on a metered connection).
     js/sync-gdrive.js sendPieces: `if (r.status === 308) { tries = 0; ...` together with `ask = true` after a failure; `stuck` is
     only counted for a 308 that answers a piece, never one that answers a status query. */
  test('every piece failing while every status query answers 308 ends in a bounded number of requests', async () => {
    const RUNAWAY = 300;
    const g = fakeDrive({
      onPiece: ({ g: d, s }) => {
        if (d.xhrs > RUNAWAY) return { status: 400, text: JSON.stringify({ error: { code: 400, message: 'runaway stopped by the test' } }) };
        if (s.got >= PIECE) return { network: true };      // the first piece arrives; every later one is lost on the way
        return null;
      },
    });
    const { H, a } = loadAdapter(g);
    H.setTiming({ chunkBytes: PIECE });
    const bytes = new Uint8Array(H.MULTIPART_MAX + 1);
    await assert.rejects(a.put('snap-big', bytes));
    assert.ok(g.xhrs < 40, `the upload gave up only after ${g.xhrs} requests (${g.pieces} pieces re-sent, ${g.statusQueries} status queries); `
      + 'without the test stopping it, it would never have ended');
  });

  test('the same loop with Google answering 503 to every data piece (status queries fine) also ends', async () => {
    const RUNAWAY = 300;
    const g = fakeDrive({
      onPiece: ({ g: d, s }) => {
        if (d.xhrs > RUNAWAY) return { status: 400, text: JSON.stringify({ error: { code: 400, message: 'runaway stopped by the test' } }) };
        if (s.got >= PIECE) return { status: 503, text: JSON.stringify({ error: { code: 503, errors: [{ reason: 'backendError' }] } }) };
        return null;
      },
    });
    const { H, a } = loadAdapter(g);
    H.setTiming({ chunkBytes: PIECE });
    await assert.rejects(a.put('snap-big', new Uint8Array(H.MULTIPART_MAX + 1)));
    assert.ok(g.xhrs < 40, `gave up only after ${g.xhrs} requests`);
  });
});

describe('review: an upload longer than one sign-in', () => {
  /* WHAT GOES WRONG: a sign-in lasts about an hour and cannot be renewed without a click. sendPieces checks the token before every
     piece (tokenOrThrow) and throws 'auth' once less than a minute is left, abandoning the session; the next put() (after the
     person clicks Reconnect) starts a NEW session from byte 0 (putResumable always calls startSession). A file whose upload takes
     longer than ~59 minutes on that connection therefore never arrives, however often the person reconnects. Because the engine
     uploads attachments at the start of EVERY check (keepAttachments, before deciding anything) and a failed put fails the whole
     check, such a file stops this device from sending AND receiving anything: hourly "Reconnect to Sync", forever.
     (Google's documentation shows the PUTs to a session address without an Authorization header; whether the session address
     alone authorises them is for a real account to settle. Either keeping the session across put() calls or not requiring a fresh
     token for a session already open would let the file finish.) */
  test('a file that takes 80 minutes to send is stored after at most three sign-ins', async () => {
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      const tokens = new Map();
      const g = fakeDrive({
        tokens,
        onPiece: () => { clock += 4 * 60 * 1000; return null; },   // each 256 KB piece takes 4 minutes: 20 pieces, 80 minutes
      });
      const { H, a, session } = loadAdapter(g, { token: null });
      H.setTiming({ chunkBytes: PIECE });
      const bytes = new Uint8Array(H.MULTIPART_MAX + 1);   // 20 pieces of 256 KB
      let id = null; const outcomes = [];
      for (let signIn = 1; signIn <= 3 && !id; signIn++) {
        const t = 'tok-' + signIn;
        tokens.set(t, clock + 3600 * 1000);
        session.set(TOKEN_KEY, JSON.stringify({ t, e: clock + 3600 * 1000, c: CLIENT }));   // what a Reconnect leaves behind
        try { id = await a.put('file-big', bytes); outcomes.push('stored'); } catch (e) { outcomes.push(e.kind + ':' + e.code); }
      }
      assert.ok(id, `never stored: ${outcomes.join(', ')}; ${g.starts} upload sessions were started, each from byte 0, and ${g.pieces} pieces were sent in all`);
    } finally { Date.now = realNow; }
  });
});
