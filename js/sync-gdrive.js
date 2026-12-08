/* sync-gdrive.js — Device Sync's first real cloud storage: Google Drive (plan docs/plans/device-sync-architecture.md, phase 5).
 *
 * This file registers ONE adapter with the sync engine (js/sync.js, `Sync.registerAdapter`) and holds no rule of sync: the engine
 * decides what to send, what to receive and when to ask a person. What lives here is only how to talk to Google:
 *
 *   signIn({ interactive })   Google's own sign-in window (Google Identity Services, "the token model"): no password ever reaches
 *                             this app, only a short-lived access token (about an hour) for ONE permission, drive.appdata: the
 *                             hidden folder Google Drive keeps for each app. The app cannot see, change or list any other file
 *                             in the person's Drive. There is no refresh token in this flow: when the token runs out the person
 *                             clicks Reconnect.
 *   list / get / put / remove the files of that hidden folder, through the Drive API (v3).
 *
 * WHAT IT NEVER DOES
 *   • Contact Google before a person starts set-up, or before the engine calls it for a device that is already set up. Loading
 *     this file makes no request and loads no script: an installation that never uses Device Sync never talks to Google.
 *   • Register anything in the demo sandbox (window.IS_DEMO).
 *   • Put the access token in localStorage, a log, a toast, an error message or the engine's status. It is held in memory and in
 *     this tab's sessionStorage (so a reload of the tab does not ask again), and nowhere else.
 *   • Leave a part of a file in the folder: a small file goes up in one request that Google stores whole or not at all; a large one
 *     goes up as a "resumable upload", which creates no file at all until its last byte has arrived.
 *   • Show text from Google as HTML. Every text taken from a response is cut to 300 characters and handed on as plain text; the
 *     screen escapes it.
 *
 * Errors carry `kind` ('auth' | 'offline' | 'other', what the engine acts on), a `code` of this file's own and a plain sentence.
 *
 * Under window.__CFT_TEST_HOOKS__ === true (set by a test harness before the scripts load, never by the app) the pure helpers and
 * a way to shorten the waits are put on window.__CFT_SYNC_GDRIVE__ for the tests; nothing else is attached to window.
 */
(function (global) {
  'use strict';

  const HOOKS = global.__CFT_TEST_HOOKS__ === true;

  const ID = 'gdrive';
  const LABEL = 'Google Drive';
  const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  const GSI_URL = 'https://accounts.google.com/gsi/client';
  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
  // The session address of a resumable upload must be Google's: the access token and the file's bytes are sent to it.
  const UPLOAD_SESSION_PREFIX = 'https://www.googleapis.com/upload/drive/v3/files?';

  // The OAuth client this app signs in with. It is a public identifier, not a secret: Google ties it to the web addresses
  // ("Authorized JavaScript origins") the app may be opened from. Empty until the owner registers one for the official address;
  // until then (and on any other address) a person saves their own on the Device Sync card, which is stored under CLIENT_ID_KEY.
  // WHEN THIS GETS A VALUE: the card (googleClientIdSaved in js/views.js) must also count it as "a client ID is there";
  // test/unit/sync-gdrive.test.js fails until both are changed together.
  const DEFAULT_CLIENT_ID = '';
  const CLIENT_ID_KEY = 'sync-gdrive-client-id';   // UI.storage (namespaced like every key)
  const ACCOUNT_KEY = 'sync-gdrive-account';       // UI.storage: the account last signed in with, offered to Google as a hint
  const TOKEN_KEY = 'cft-sync-gdrive-token';       // sessionStorage: this tab only, gone when the tab closes

  const MULTIPART_MAX = 5000000;        // Google: a multipart upload carries 5 MB or less
  const PIECE = 256 * 1024;             // Google: every piece of a resumable upload but the last is a multiple of this
  const TOKEN_MIN_LEFT_MS = 60 * 1000;  // a token with less than a minute left is not used
  const MAX_TRIES = 5;                  // a request Google asks to repeat (busy, slow down) is sent at most this many times
  const TEXT_CAP = 300;                 // characters of any text taken from a response
  const MAX_PAGES = 1000;               // pages of a listing (1,000 files each) before the listing is given up as broken

  // The waits. Fixed for the app; a test may shorten them (setTiming, under the test hooks only).
  const timing = {
    chunkBytes: 32 * PIECE,             // 8 MiB pieces for a resumable upload
    backoffBaseMs: 1000,
    backoffMaxMs: 32000,
    backoffJitterMs: 1000,
    retryAfterMaxMs: 60000,
    signInTimeoutMs: 2 * 60 * 1000,     // a sign-in window nobody finishes in 2 minutes counts as not finished
    scriptTimeoutMs: 30 * 1000,
    requestTimeoutMs: 60 * 1000,        // a request that is not answered at all
    stallTimeoutMs: 2 * 60 * 1000,      // a transfer that moves no byte for this long
  };

  /* ================================================================================================
   * Pure helpers (no clock, no network, no storage). Each is exported to the tests under the hooks.
   * ============================================================================================== */

  // Text from Google or an exception, cut to a sane length. Still untrusted: whoever shows it escapes it.
  function cap(v, n) {
    if (typeof v !== 'string') return '';
    const limit = n || TEXT_CAP;
    return v.length <= limit ? v : Array.from(v.slice(0, limit * 2)).slice(0, limit).join('');
  }

  function failure(kind, code, message) {
    const e = new Error(message);
    e.kind = kind;
    e.code = code;
    return e;
  }

  const SAYS = {
    'no-client-id': 'Device Sync needs a Google Client ID before it can sign in to Google Drive. Save one on the Device Sync card in Settings.',
    'script-failed': 'Google\'s sign-in page could not be loaded. Check the internet connection and try again.',
    'click-again': 'Google\'s sign-in page is ready now. Click the button again to sign in.',
    'popup-blocked': 'The Google sign-in window could not open. Allow pop-ups for this site in the browser, then try again.',
    'not-finished': 'Google sign-in was not finished, so nothing was changed. Try again when you are ready.',
    'sign-in-failed': 'Google sign-in stopped before it finished. Try again.',
    'short-token': 'Google\'s sign-in ran out almost at once, so nothing was changed. Try again.',
    'no-scope':'Google did not give access to this app\'s own folder in your Google Drive, so nothing can be synced. Sign in again and allow it when Google asks.',
    'signed-out': 'Signed out of Google Drive. Reconnect to keep syncing; nothing is lost meanwhile.',
    'scope-lost': 'This app\'s access to Google Drive is no longer enough. Reconnect and allow access to the app\'s own folder.',
    'storage-full': 'Your Google Drive is full, so nothing could be sent. Free up space in Google Drive, then sync again. Nothing was lost: the changes stay on this device.',
    'rate-limited': 'Google Drive is busy and asked the app to slow down. Sync tries again at the next check.',
    'server-error': 'Google Drive is having trouble right now. Sync tries again at the next check.',
    offline: 'Google Drive could not be reached. Changes stay on this device and are sent when the connection returns.',
    timeout: 'Google Drive did not answer in time. Sync tries again at the next check.',
    'incomplete-listing': 'Google Drive could not list every file in the sync folder just now, so nothing was decided. Sync tries again at the next check.',
    malformed: 'Google Drive sent an answer this app does not understand, so nothing was decided. Sync tries again at the next check.',
    'cannot-resume': 'Google Drive did not let this browser carry on with a large upload, so it was stopped before anything was stored. Sync tries again at the next check.',
    'not-found': 'A file in the sync folder is no longer in Google Drive.',
    'bad-request': 'Google Drive refused the request.',
    // One sentence for the four faults inside the app itself (codes bad-ref, boundary, bad-name, bad-bytes): the person cannot act on which.
    internal: 'Something went wrong inside the app while it was talking to Google Drive, so nothing was changed. Sync tries again at the next check.',
  };
  const fail = (kind, code, extra) => failure(kind, code, SAYS[code] + (extra ? ' ' + extra : ''));

  /* classifyFailure: what one failed request to Google Drive means, and what to do about it.
     WHAT GOES IN: { network: true } when the request never got an answer (no connection, a name that does not resolve, a browser
       that refused it); otherwise { status } (the HTTP status) and `reasons`, the short reason words Google puts in its error body
       (for example "rateLimitExceeded"), in any case.
     WHAT COMES OUT: { kind, code, retry }. `retry` true means "wait, then send the same request again" (Google asks for that on
       a slow-down or a fault of its own); `kind` and `code` say what to tell the engine when no more tries are left.
     THE RULES (from Google's Drive documentation on errors):
       no answer                           offline: the engine tries again later, the person is told they are offline
       401                                 auth: the token ran out or was withdrawn; the person reconnects
       403 with a rate-limit reason, 429   wait and repeat
       403 storageQuotaExceeded            the Drive is full: a plain sentence, no repeat (it would only fail again)
       403 insufficientPermissions         auth: the token lacks the permission; reconnecting asks for it again
       404                                 the file is not there (a removal counts that as done)
       500 and above                       a fault on Google's side: wait and repeat
       anything else                       refused: a plain sentence and what Google said */
  function classifyFailure(input) {
    const o = input && typeof input === 'object' ? input : {};
    if (o.network) return { kind: 'offline', code: 'offline', retry: false };
    const status = Number(o.status);
    const reasons = (Array.isArray(o.reasons) ? o.reasons : []).map((r) => String(r).toLowerCase().replace(/_/g, ''));
    const has = (...words) => words.some((w) => reasons.includes(w.toLowerCase()));
    if (status === 401) return { kind: 'auth', code: 'signed-out', retry: false };
    if (status === 429) return { kind: 'other', code: 'rate-limited', retry: true };
    if (status === 403) {
      if (has('rateLimitExceeded', 'userRateLimitExceeded')) return { kind: 'other', code: 'rate-limited', retry: true };
      if (has('storageQuotaExceeded')) return { kind: 'other', code: 'storage-full', retry: false };
      if (has('insufficientPermissions', 'accessTokenScopeInsufficient', 'insufficientScopes')) return { kind: 'auth', code: 'scope-lost', retry: false };
      return { kind: 'other', code: 'bad-request', retry: false };
    }
    if (status === 404) return { kind: 'other', code: 'not-found', retry: false };
    if (status >= 500 && status <= 599) return { kind: 'other', code: 'server-error', retry: true };
    return { kind: 'other', code: 'bad-request', retry: false };
  }

  /* backoffDelay: how long to wait before sending a request again, in milliseconds ("exponential backoff", what Google asks for).
     WHAT GOES IN: `attempt`, which repeat this is (1 for the wait before the second try, 2 before the third, ...); `random`, a
       number from 0 up to 1; `retryAfterMs`, the wait Google itself asked for in a Retry-After header, or null.
     WHAT COMES OUT: the wait. STEP BY STEP
       1. Double the wait at every repeat: 1 second, then 2, 4, 8 (never more than 32).
       2. Add a random part of up to 1 second ("jitter"), so that two devices told to slow down at the same moment do not come
          back at the same moment and collide again.
       3. If Google named a longer wait itself, wait that long instead (at most a minute).
     Example: the third try (attempt 2) with random 0.25 waits 2,000 + 250 = 2,250 ms. With the five tries allowed, the longest
     a request is held up in all is about 1 + 2 + 4 + 8 seconds plus the jitter: under 20 seconds. */
  function backoffDelay(attempt, random, retryAfterMs, t) {
    const tm = t || timing;
    const n = Number.isInteger(attempt) && attempt > 0 ? attempt : 1;
    const r = typeof random === 'number' && random >= 0 && random < 1 ? random : 0;
    const base = Math.min(tm.backoffMaxMs, tm.backoffBaseMs * Math.pow(2, n - 1));   // step 1
    let wait = base + Math.floor(r * tm.backoffJitterMs);                              // step 2
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > wait) {
      wait = Math.min(tm.retryAfterMaxMs, retryAfterMs);                                // step 3
    }
    return wait;
  }

  // A Retry-After header ("120", in seconds; Google does not use the date form for Drive) as milliseconds, or null.
  function retryAfterMs(text) {
    if (typeof text !== 'string' || !/^\s*\d{1,6}\s*$/.test(text)) return null;
    return Number(text) * 1000;
  }

  /* chunkAt: which bytes the next piece of a large ("resumable") upload carries.
     WHAT GOES IN: `offset`, how many bytes of the file Google already holds (the first byte not sent yet); `total`, the file's size;
       `size`, the size of a piece, which Google requires to be a multiple of 256 KB (262,144 bytes).
     WHAT COMES OUT: { start, end, header, last }: the piece runs from byte `start` to byte `end`, both included (counting from 0),
       `header` is what Google reads to know where the piece belongs ("bytes 0-8388607/20000000"), and `last` says it ends the file.
     STEP BY STEP
       1. The piece starts where Google's copy ends (`offset`).
       2. It is `size` bytes long, or shorter if the file ends before that: only the LAST piece may be shorter, which is why the
          others are a whole multiple of 256 KB.
       3. The header counts bytes from 0 and includes the last byte, so a piece of 8 bytes starting at 0 is "bytes 0-7/total".
     Example: a 20,000,000-byte file in 8,388,608-byte pieces: 0-8388607, 8388608-16777215, then 16777216-19999999 (the last). */
  function chunkAt(offset, total, size) {
    if (!Number.isInteger(size) || size <= 0 || size % PIECE !== 0) throw new Error('A piece must be a whole multiple of 256 KB.');
    if (!Number.isInteger(total) || total <= 0) throw new Error('A resumable upload needs at least one byte.');
    if (!Number.isInteger(offset) || offset < 0 || offset >= total) throw new Error('The offset must be inside the file.');
    const start = offset;                                  // step 1
    const end = Math.min(total, start + size) - 1;         // step 2
    return { start, end, header: `bytes ${start}-${end}/${total}`, last: end === total - 1 };   // step 3
  }

  // Every piece of a whole upload from the start (for the tests and the comment above; the upload itself asks chunkAt each time,
  // because after an interruption Google says where to carry on).
  function chunkRanges(total, size) {
    const out = [];
    for (let offset = 0; offset < total;) { const c = chunkAt(offset, total, size); out.push(c); offset = c.end + 1; }
    return out;
  }

  /* parseRange: how many bytes Google holds, from the Range header of its "send more" answer (308).
     WHAT GOES IN: the header text, for example "bytes=0-524287", or null when there is none.
     WHAT COMES OUT: the number of bytes held (524288 here: bytes 0 to 524287), 0 when there is no header (Google's documentation:
       no Range header means no bytes were received), or NaN when the header is there but not in that form. */
  function parseRange(text) {
    if (text === null || text === undefined || text === '') return 0;
    const m = /^\s*bytes=0-(\d{1,15})\s*$/.exec(String(text));
    return m ? Number(m[1]) + 1 : NaN;
  }

  const utf8 = (s) => new TextEncoder().encode(s);

  // Whether `needle` occurs anywhere in `hay` (two byte arrays). Plain scanning; the needle is a boundary of about forty bytes.
  function containsBytes(hay, needle) {
    if (!needle.length || needle.length > hay.length) return false;
    const first = needle[0];
    for (let i = hay.indexOf(first); i !== -1 && i <= hay.length - needle.length; i = hay.indexOf(first, i + 1)) {
      let j = 1;
      while (j < needle.length && hay[i + j] === needle[j]) j++;
      if (j === needle.length) return true;
    }
    return false;
  }

  /* multipartBody: the one request that creates a small file (up to 5 MB) with its name, its folder and its bytes together.
     WHAT GOES IN: `meta`, the file's description ({ name, parents: ['appDataFolder'] }); `bytes`, the file itself; `boundary`, a
       random word that does not occur anywhere in either.
     WHAT COMES OUT: the body of the request, as bytes, laid out the way Google's "multipart upload" asks:
         --boundary
         Content-Type: application/json; charset=UTF-8
         (empty line)
         {"name":"…","parents":["appDataFolder"]}
         --boundary
         Content-Type: application/octet-stream
         (empty line)
         …the file's bytes…
         --boundary--
       Every line ends with a carriage return and a line feed. The request itself is then sent with the header
       "Content-Type: multipart/related; boundary=<the same word>".
     WHY A BOUNDARY THAT OCCURS NOWHERE: Google finds where the file ends by looking for the boundary. If the file's own bytes held
       it, Google would cut the file there. The function refuses such a boundary (it throws); the caller picks another. */
  function multipartBody(meta, bytes, boundary) {
    if (typeof boundary !== 'string' || !/^[A-Za-z0-9_-]{16,70}$/.test(boundary)) throw new Error('A boundary is 16 to 70 letters, digits, - or _.');
    const json = JSON.stringify(meta);
    const mark = utf8(boundary);
    if (json.includes(boundary) || containsBytes(bytes, mark)) throw new Error('The boundary occurs in the file.');
    const head = utf8(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${json}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`);
    const tail = utf8(`\r\n--${boundary}--`);
    const out = new Uint8Array(head.length + bytes.length + tail.length);
    out.set(head, 0);
    out.set(bytes, head.length);
    out.set(tail, head.length + bytes.length);
    return out;
  }

  /* readListPage: one page of a folder listing, checked. WHAT GOES IN: the JSON Google answered. WHAT COMES OUT:
     { files: [{ name, ref, size }], next } with `next` the token of the next page (null on the last), or it THROWS.
     A listing is never shortened: the engine takes a file missing from a listing as possibly lost, so a page that is not in the
     expected form, or that Google marks as incomplete ("incompleteSearch"), is an error, never "fewer files". A page with no
     "files" at all is read as an empty page (Google's documentation does not say whether an empty list is sent or left out). */
  function readListPage(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('other', 'malformed');
    if (body.incompleteSearch === true) throw fail('other', 'incomplete-listing');
    if (body.files !== undefined && !Array.isArray(body.files)) throw fail('other', 'malformed');
    const files = [];
    for (const f of body.files || []) {
      if (!f || typeof f !== 'object' || typeof f.id !== 'string' || !f.id || typeof f.name !== 'string') throw fail('other', 'malformed');
      let size = null;
      if (typeof f.size === 'string' && /^\d{1,15}$/.test(f.size)) size = Number(f.size);   // Drive sends the size as a JSON string
      else if (typeof f.size === 'number' && Number.isInteger(f.size) && f.size >= 0) size = f.size;
      else if (f.size !== undefined && f.size !== null) throw fail('other', 'malformed');
      files.push({ name: f.name, ref: f.id, size });
    }
    const t = body.nextPageToken;
    if (t !== undefined && t !== null && t !== '' && typeof t !== 'string') throw fail('other', 'malformed');
    return { files, next: typeof t === 'string' && t ? t : null };
  }

  // The reason words of a Google error body ({ error: { errors: [{ reason }], status, details: [{ reason }] } }) and its message.
  function readGoogleError(body) {
    const err = body && typeof body === 'object' && body.error && typeof body.error === 'object' ? body.error : null;
    const reasons = [];
    let message = '';
    if (err) {
      if (Array.isArray(err.errors)) for (const x of err.errors) if (x && typeof x.reason === 'string') reasons.push(cap(x.reason, 60));
      if (Array.isArray(err.details)) for (const x of err.details) if (x && typeof x.reason === 'string') reasons.push(cap(x.reason, 60));
      if (typeof err.status === 'string') reasons.push(cap(err.status, 60));
      if (typeof err.message === 'string') message = cap(err.message, TEXT_CAP);
    }
    return { reasons, message };
  }

  /* ================================================================================================
   * Where the client ID and the token live
   * ============================================================================================== */

  const store = () => global.UI && global.UI.storage;
  function storedClientId() {
    try { const s = store(); const v = s ? s.getItem(CLIENT_ID_KEY) : null; return typeof v === 'string' ? v.trim() : ''; } catch (_) { return ''; }
  }
  // The client ID to sign in with: the one saved on the card, else the built-in one. The shape is checked by the one rule the card's
  // Save uses (Views.googleClientIdProblem); a stored value that fails it (changed by hand in the browser's storage) counts as none.
  function clientId() {
    const id = storedClientId() || DEFAULT_CLIENT_ID;
    if (!id) return '';
    const check = global.Views && typeof global.Views.googleClientIdProblem === 'function' ? global.Views.googleClientIdProblem : null;
    return check && check(id) ? '' : id;
  }
  function rememberedAccount() {
    try { const s = store(); const v = s ? s.getItem(ACCOUNT_KEY) : null; return typeof v === 'string' && v.length <= 254 ? v : ''; } catch (_) { return ''; }
  }

  let held = null;          // { token, expiresAt, clientId } — in memory
  let accountName = null;   // what account() answers for the token held
  let accountAsked = null;  // the token account() last asked Google about (asked once per token)

  function session() { try { return global.sessionStorage || null; } catch (_) { return null; } }
  function saveToken(t) {
    held = t;
    const s = session();
    if (s) { try { s.setItem(TOKEN_KEY, JSON.stringify({ t: t.token, e: t.expiresAt, c: t.clientId })); } catch (_) { /* memory only */ } }
  }
  function dropToken() {
    held = null; accountName = null; accountAsked = null;
    const s = session();
    if (s) { try { s.removeItem(TOKEN_KEY); } catch (_) { /* nothing to remove */ } }
  }
  // The token held, if it is for the client ID in use and has at least a minute left; read back from this tab's session after a reload.
  function usableToken() {
    if (!held) {
      const s = session();
      try {
        const o = s ? JSON.parse(s.getItem(TOKEN_KEY) || 'null') : null;
        if (o && typeof o.t === 'string' && o.t && typeof o.e === 'number' && typeof o.c === 'string') held = { token: o.t, expiresAt: o.e, clientId: o.c };
      } catch (_) { held = null; }
    }
    if (!held) return null;
    if (held.clientId !== clientId() || held.expiresAt - Date.now() < TOKEN_MIN_LEFT_MS) { dropToken(); return null; }
    return held.token;
  }
  function tokenOrThrow() {
    const t = usableToken();
    if (!t) throw fail('auth', 'signed-out');
    return t;
  }

  /* ================================================================================================
   * Google's sign-in script, loaded only when a person signs in
   * ============================================================================================== */

  const gsi = () => {
    const g = global.google;
    const o = g && g.accounts && g.accounts.oauth2;
    return o && typeof o.initTokenClient === 'function' ? o : null;
  };
  let scriptLoading = null;
  function loadScript() {
    if (gsi()) return Promise.resolve();
    if (scriptLoading) return scriptLoading;
    const p = new Promise((resolve, reject) => {
      const doc = global.document;
      if (!doc) { reject(fail('offline', 'script-failed')); return; }
      const el = doc.createElement('script');
      el.src = GSI_URL;              // Google's documentation: loaded from Google; copying or bundling it is not supported
      el.async = true;
      el.dataset.syncGdrive = 'gsi';
      let done = false;
      const end = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (ok) { resolve(); return; }
        el.remove();
        reject(fail('offline', 'script-failed'));
      };
      const timer = setTimeout(() => end(false), timing.scriptTimeoutMs);
      el.onload = () => {
        // The script defines google.accounts.oauth2 as it runs; give it a moment in case that is not immediate.
        let tries = 0;
        const look = () => { if (gsi()) end(true); else if (++tries > 40) end(false); else setTimeout(look, 50); };
        look();
      };
      el.onerror = () => end(false);
      (doc.head || doc.documentElement).appendChild(el);
    });
    scriptLoading = p;
    p.catch(() => { if (scriptLoading === p) scriptLoading = null; });
    return p;
  }

  function hasScope(o, resp) {
    try { if (typeof o.hasGrantedAllScopes === 'function') return o.hasGrantedAllScopes(resp, SCOPE) === true; } catch (_) { return false; }
    return typeof resp.scope === 'string' && resp.scope.split(/\s+/).includes(SCOPE);
  }

  /* One sign-in window. Resolves with nothing once a token is held, or throws a failure with its sentence.
     USER ACTIVATION: a browser opens a window only shortly after the person's click (Chrome allows about five seconds; Safari less).
     The click starts this through the engine (Sync.connect / Sync.reconnect), which first reads its own state from the browser's
     storage, a matter of milliseconds. Google's script is loaded here, on that click, because loading it earlier would contact
     Google before anyone started set-up. On a slow connection the script can take longer than the browser allows, and the window
     would be blocked; so when the browser can say that the click no longer counts (navigator.userActivation), this does not try:
     the person is told the sign-in page is ready and clicks again, and that second click opens the window at once (the script is
     loaded by then). For a device that is already set up, the engine's own checks load the script ahead of time (signIn without a
     window, below), so Reconnect opens the window on the first click. */
  async function interactiveSignIn() {
    const id = clientId();
    if (!id) throw fail('other', 'no-client-id');
    if (usableToken()) return;
    await loadScript();
    const ua = global.navigator && global.navigator.userActivation;
    if (ua && ua.isActive === false) throw fail('auth', 'click-again');
    const o = gsi();
    if (!o) throw fail('offline', 'script-failed');
    await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve();
      };
      // Every answer from Google, including one that arrives after this gave up waiting (the token is then kept, so the next
      // click needs no window).
      const onToken = (resp) => {
        if (!resp || typeof resp !== 'object') { finish(fail('auth', 'sign-in-failed')); return; }
        if (resp.error) {
          const said = cap(String(resp.error_description || resp.error), TEXT_CAP);
          finish(failure('auth', 'denied', `Google did not give access (${said}). Try again, and allow access when Google asks.`));
          return;
        }
        if (typeof resp.access_token !== 'string' || !resp.access_token) { finish(fail('auth', 'sign-in-failed')); return; }
        if (!hasScope(o, resp)) { finish(fail('auth', 'no-scope')); return; }
        const secs = Number(resp.expires_in);
        const life = Number.isFinite(secs) && secs > 0 ? Math.min(secs, 24 * 3600) : 3000;
        if (life * 1000 < TOKEN_MIN_LEFT_MS) { finish(fail('auth', 'short-token')); return; }
        saveToken({ token: resp.access_token, expiresAt: Date.now() + life * 1000, clientId: id });
        accountName = null; accountAsked = null;
        finish(null);
      };
      const onError = (err) => {
        const type = err && typeof err.type === 'string' ? err.type : '';
        if (type === 'popup_failed_to_open') finish(fail('auth', 'popup-blocked'));
        else if (type === 'popup_closed') finish(fail('auth', 'not-finished'));
        else finish(fail('auth', 'sign-in-failed'));
      };
      // Google's documentation says a closed window may call neither function: after two minutes the sign-in counts as not finished.
      timer = setTimeout(() => finish(fail('auth', 'not-finished')), timing.signInTimeoutMs);
      try {
        const hint = rememberedAccount();
        const config = { client_id: id, scope: SCOPE, prompt: '', callback: onToken, error_callback: onError };
        if (hint) config.login_hint = hint;
        const client = o.initTokenClient(config);
        // prompt '' : Google asks for consent only the first time this app asks for access.
        client.requestAccessToken(hint ? { prompt: '', login_hint: hint } : { prompt: '' });
      } catch (_) {
        finish(fail('auth', 'sign-in-failed'));
      }
    });
  }

  /* ================================================================================================
   * Requests to Google Drive
   * ============================================================================================== */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const random = () => {
    try { const a = new Uint32Array(1); global.crypto.getRandomValues(a); return a[0] / 4294967296; } catch (_) { return 0.5; }
  };

  async function jsonOf(res) {
    try { return await res.json(); } catch (_) { return null; }
  }

  // The failure for an answer that is not a success, after reading Google's error body. A 401 forgets the token.
  async function failureOf(res) {
    const { reasons, message } = readGoogleError(await jsonOf(res));
    const c = classifyFailure({ status: res.status, reasons });
    if (c.kind === 'auth') dropToken();
    return { c, message, retryAfter: retryAfterMs(res.headers && res.headers.get ? res.headers.get('Retry-After') : null) };
  }
  function finalFailure(c, message, status) {
    if (c.code === 'bad-request') {
      // Google's own words are kept (cut, and escaped wherever they are shown); the number stays in `status` for troubleshooting, not in the sentence.
      const e = failure(c.kind, 'bad-request', `${SAYS['bad-request']}${message ? ' Google\'s message: ' + message : ''}`);
      e.status = Number(status) || 0;
      return e;
    }
    return fail(c.kind, c.code);
  }

  // fetch with a time limit; a request that gets no answer at all is "offline" (no network, a name that does not resolve, a request
  // the browser refused, or no answer in time).
  async function send(url, init, ms) {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), ms || timing.requestTimeoutMs) : null;
    try { return await global.fetch(url, Object.assign({}, init, ctl ? { signal: ctl.signal } : {})); }
    catch (e) { throw fail('offline', ctl && ctl.signal.aborted ? 'timeout' : 'offline'); }
    finally { if (timer) clearTimeout(timer); }
  }

  /* One request to Google Drive, repeated as Google asks (see classifyFailure and backoffDelay). `build(token)` answers
     [url, init]; `accept(res)` reads a success, or returns undefined for a status it does not take. `okStatus(status)` says which
     statuses are a success. A 404 is handed to `on404` when given (a removal takes it as done). */
  async function drive(build, { okStatus, accept, on404, timeoutMs }) {
    for (let attempt = 1; ; attempt++) {
      const token = tokenOrThrow();
      const [url, init] = build(token);
      const res = await send(url, init, timeoutMs);
      if (okStatus(res.status)) return accept(res);
      if (res.status === 404 && on404) return on404();
      const { c, message, retryAfter } = await failureOf(res);
      if (c.retry && attempt < MAX_TRIES) { await sleep(backoffDelay(attempt, random(), retryAfter)); continue; }
      throw finalFailure(c, message, res.status);
    }
  }

  const auth = (token, more) => Object.assign({ Authorization: 'Bearer ' + token }, more || {});
  const is2xx = (s) => s >= 200 && s <= 299;
  const DRIVE_ID = /^[A-Za-z0-9_-]{1,200}$/;
  function refOk(ref) {
    if (typeof ref !== 'string' || !DRIVE_ID.test(ref)) throw failure('other', 'bad-ref', SAYS.internal);
    return ref;
  }

  async function list(prefix) {
    const want = typeof prefix === 'string' ? prefix : '';
    const out = [];
    const seen = new Set();
    let pageToken = null;
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw fail('other', 'malformed');
      const q = 'spaces=appDataFolder&pageSize=1000&fields=' + encodeURIComponent('nextPageToken,incompleteSearch,files(id,name,size)')
        + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
      const body = await drive((t) => [`${API}/files?${q}`, { method: 'GET', headers: auth(t), cache: 'no-store' }],
        { okStatus: (s) => s === 200, accept: jsonOf });
      const r = readListPage(body);
      for (const f of r.files) if (f.name.startsWith(want)) out.push(f);
      if (!r.next) return out;
      if (seen.has(r.next)) throw fail('other', 'malformed');   // a page that points back to an earlier one would never end
      seen.add(r.next);
      pageToken = r.next;
    }
  }

  /* Downloads one file. The bytes are read as they arrive, and `onProgress` is told how many have arrived so far (the engine
     only shows it). A transfer that moves nothing for two minutes is given up as offline. */
  async function get(ref, opts) {
    const id = refOk(ref);
    const onProgress = opts && typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const res = await drive((t) => [`${API}/files/${encodeURIComponent(id)}?alt=media`, { method: 'GET', headers: auth(t), cache: 'no-store' }],
      { okStatus: (s) => s === 200, accept: (r) => r, on404: () => { throw fail('other', 'not-found'); }, timeoutMs: timing.requestTimeoutMs });
    const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
    if (!reader) {
      try { return await res.arrayBuffer(); } catch (_) { throw fail('offline', 'offline'); }
    }
    const parts = [];
    let got = 0;
    for (;;) {
      let step;
      let stall = null;
      try {
        step = await Promise.race([reader.read(), new Promise((_, rej) => { stall = setTimeout(() => rej(new Error('stalled')), timing.stallTimeoutMs); })]);
      } catch (_) {
        try { reader.cancel(); } catch (__) { /* gone already */ }
        throw fail('offline', 'offline');
      } finally { clearTimeout(stall); }
      if (step.done) break;
      parts.push(step.value);
      got += step.value.length;
      if (onProgress) { try { onProgress(got); } catch (_) { /* only shown */ } }
    }
    const out = new Uint8Array(got);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out.buffer;
  }

  async function remove(ref) {
    const id = refOk(ref);
    await drive((t) => [`${API}/files/${encodeURIComponent(id)}`, { method: 'DELETE', headers: auth(t) }],
      { okStatus: is2xx, accept: () => undefined, on404: () => undefined });   // gone already counts as removed
  }

  /* An upload through XMLHttpRequest, the one browser tool that reports how many bytes of a request BODY have gone (fetch cannot).
     Resolves { status, header(name), json() } for any answer, { status: 0 } when none came (no network, a stall of two minutes). */
  function xhrSend(method, url, headers, body, onSent) {
    return new Promise((resolve) => {
      const x = new global.XMLHttpRequest();
      let stall = null;
      const poke = () => { clearTimeout(stall); stall = setTimeout(() => { try { x.abort(); } catch (_) { /* done */ } }, timing.stallTimeoutMs); };
      const none = () => { clearTimeout(stall); resolve({ status: 0, header: () => null, json: () => null }); };
      x.open(method, url, true);
      for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
      if (x.upload && onSent) x.upload.onprogress = (e) => { poke(); try { onSent(e.loaded); } catch (_) { /* only shown */ } };
      x.onprogress = poke;
      x.onerror = none;
      x.onabort = none;
      x.ontimeout = none;
      x.onload = () => {
        clearTimeout(stall);
        const text = typeof x.responseText === 'string' ? x.responseText : '';
        resolve({
          status: x.status,
          header: (n) => { try { return x.getResponseHeader(n); } catch (_) { return null; } },
          json: () => { try { return JSON.parse(text); } catch (_) { return null; } },
        });
      };
      poke();
      x.send(body);
    });
  }

  // A success answer of an upload must name the file Google made.
  function idOf(r) {
    const b = r.json();
    if (!b || typeof b.id !== 'string' || !DRIVE_ID.test(b.id)) throw fail('other', 'malformed');
    return b.id;
  }

  // An upload's answer that is not a success, as a failure (or, with `retry`, a request to wait and send again).
  function xhrFailure(r) {
    if (r.status === 0) return { c: { kind: 'offline', code: 'offline', retry: false }, message: '', retryAfter: null };
    const { reasons, message } = readGoogleError(r.json());
    const c = classifyFailure({ status: r.status, reasons });
    if (c.kind === 'auth') dropToken();
    return { c, message, retryAfter: retryAfterMs(r.header('Retry-After')) };
  }

  function newBoundary() {
    const a = new Uint8Array(24);
    try { global.crypto.getRandomValues(a); } catch (_) { for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256); }
    return 'cft-sync-' + Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  const metaFor = (name) => ({ name, parents: ['appDataFolder'] });

  // A small file (5 MB or less) in one request: Google stores it whole, or not at all.
  async function putMultipart(name, bytes, onProgress) {
    let body = null; let boundary = '';
    for (let i = 0; i < 5 && !body; i++) {
      boundary = newBoundary();
      try { body = multipartBody(metaFor(name), bytes, boundary); } catch (_) { body = null; }
    }
    if (!body) throw failure('other', 'boundary', SAYS.internal);
    const sent = onProgress ? (n) => onProgress(Math.max(0, Math.min(bytes.length, Math.round(n * bytes.length / body.length)))) : null;
    for (let attempt = 1; ; attempt++) {
      const token = tokenOrThrow();
      const r = await xhrSend('POST', `${UPLOAD}?uploadType=multipart&fields=id`,
        auth(token, { 'Content-Type': `multipart/related; boundary=${boundary}` }), body, sent);
      if (r.status === 200 || r.status === 201) return idOf(r);
      const { c, message, retryAfter } = xhrFailure(r);
      if (c.retry && attempt < MAX_TRIES) { await sleep(backoffDelay(attempt, random(), retryAfter)); continue; }
      throw finalFailure(c, message, r.status);
    }
  }

  /* A large file (over 5 MB) as a resumable upload. Google's protocol, step by step:
       1. Ask for an upload session: POST the file's description; Google answers 200 with the session's address in the Location
          header. If this browser cannot read that header, there is no way to carry on: the upload stops here ("cannot-resume"), and
          nothing exists in the folder (a session that is never finished creates no file).
       2. Send the bytes in pieces (chunkAt), each with a Content-Range header saying where it belongs. Google answers 308 ("send
          more") with a Range header saying how many bytes it holds, or 200/201 with the new file once the last byte arrived.
       3. If a piece fails (no network, Google busy), ask Google how much it holds (an empty PUT whose Content-Range is "bytes", a
          star, a slash and the total) and carry on from there. If the session itself is gone (404), start again from step 1, once.
     A 308 must say how much Google holds. When this browser cannot read the Range header, the upload stops ("cannot-resume"); when
     Google holds no more after a piece than before it, the piece is sent once more, and a second such answer stops the upload.
     Never a guess about which bytes arrived. */
  async function putResumable(name, bytes, onProgress) {
    const total = bytes.length;
    for (let session = 1; session <= 2; session++) {
      const location = await startSession(name, total);
      const r = await sendPieces(location, bytes, onProgress);
      if (r.done) return r.id;
      if (!r.sessionGone) break;
    }
    throw fail('other', 'cannot-resume');
  }

  async function startSession(name, total) {
    return drive((t) => [`${UPLOAD}?uploadType=resumable&fields=id`, {
      method: 'POST',
      headers: auth(t, { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'application/octet-stream', 'X-Upload-Content-Length': String(total) }),
      body: JSON.stringify(metaFor(name)),
    }], {
      okStatus: (s) => s === 200,
      accept: (res) => {
        const loc = res.headers && res.headers.get ? res.headers.get('Location') : null;
        if (typeof loc !== 'string' || !loc.startsWith(UPLOAD_SESSION_PREFIX) || /\s/.test(loc)) throw fail('other', 'cannot-resume');
        return loc;
      },
    });
  }

  // Sends the pieces of one session. Answers { done, id } or { sessionGone: true }; throws for anything else.
  async function sendPieces(location, bytes, onProgress) {
    const total = bytes.length;
    let offset = 0;       // the bytes Google holds, as far as this upload knows
    let stuck = 0;        // pieces in a row Google answered "send more" to without holding more
    let tries = 0;        // failed requests in a row
    let ask = false;      // the next request asks Google how much it holds instead of sending a piece
    let rangeSeen = false; // Google's Range header has been readable in this session
    const report = (n) => { if (onProgress) { try { onProgress(Math.min(total, n)); } catch (_) { /* only shown */ } } };
    for (;;) {
      let r;
      if (ask) {
        r = await xhrSend('PUT', location, auth(tokenOrThrow(), { 'Content-Range': `bytes */${total}` }), null, null);
      } else {
        if (offset >= total) throw fail('other', 'cannot-resume');   // every byte sent, and Google still asks for more
        const piece = chunkAt(offset, total, timing.chunkBytes);
        r = await xhrSend('PUT', location, auth(tokenOrThrow(), { 'Content-Type': 'application/octet-stream', 'Content-Range': piece.header }),
          bytes.subarray(piece.start, piece.end + 1), (n) => report(piece.start + n));
      }
      const asked = ask;
      ask = false;
      if (r.status === 200 || r.status === 201) { const id = idOf(r); report(total); return { done: true, id }; }
      if (r.status === 404 || r.status === 410) return { sessionGone: true };
      if (r.status === 308) {
        tries = 0;
        // Google's documentation: a 308 without a Range header means no bytes arrived. But a browser also hides a header Google
        // did not mark as readable from other sites, and the two look the same from here. Only once this session has shown a
        // Range header (so the browser can read it) is a missing one taken at its word. Before that, rather than guess which bytes
        // Google holds (a piece sent again from 0 when Google holds more is refused), the upload stops: the session is never
        // finished, so no file is made.
        const rangeText = r.header('Range');
        if ((rangeText === null || rangeText === '') && !rangeSeen) throw fail('other', 'cannot-resume');
        if (rangeText) rangeSeen = true;
        const has = parseRange(rangeText);
        if (!Number.isInteger(has) || has < 0 || has > total) throw fail('other', 'cannot-resume');
        if (has > offset) { offset = has; stuck = 0; report(offset); continue; }
        // No progress. After a question that is only where to carry on; after a piece, the piece is sent again from where Google
        // says, and a second piece in a row that brings nothing stops the upload.
        if (!asked && ++stuck >= 2) throw fail('other', 'cannot-resume');
        offset = has;
        continue;
      }
      // No answer, or Google asked to repeat: wait, then ask how much it holds and carry on from there.
      const { c, message, retryAfter } = xhrFailure(r);
      if (!(c.retry || c.kind === 'offline') || ++tries >= MAX_TRIES) throw finalFailure(c, message, r.status);
      await sleep(backoffDelay(tries, random(), retryAfter));
      ask = true;
    }
  }

  async function put(name, raw, opts) {
    if (typeof name !== 'string' || !name || name.length > 1000) throw failure('other', 'bad-name', SAYS.internal);
    const bytes = raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : null;
    if (!bytes) throw failure('other', 'bad-bytes', SAYS.internal);
    const onProgress = opts && typeof opts.onProgress === 'function' ? opts.onProgress : null;
    tokenOrThrow();
    return bytes.length <= MULTIPART_MAX ? putMultipart(name, bytes, onProgress) : putResumable(name, bytes, onProgress);
  }

  /* ================================================================================================
   * The adapter
   * ============================================================================================== */

  /* signIn({ interactive })
       not interactive  never opens a window: succeeds only with a token held (in memory, or in this tab's session after a reload)
                        that has at least a minute left. Otherwise it fails with kind 'auth' and the engine shows "Reconnect to Sync".
                        The engine calls this only for a device that is set up (or in the middle of set-up), so it also starts loading
                        Google's script in the background then: a Reconnect click opens the window at once.
       interactive      opens Google's sign-in window (see interactiveSignIn). */
  async function signIn(o) {
    const interactive = !!(o && o.interactive);
    if (interactive) { await interactiveSignIn(); return; }
    if (usableToken()) return;
    if (clientId()) loadScript().catch(() => { /* tried again on the click */ });
    throw fail('auth', 'signed-out');
  }

  /* signOut: forgets the token on this device. The engine calls it only when Device Sync is turned off on this device (Turn Off,
     and Clear All Data, which turns sync off first).
     The token is NOT revoked at Google. Google's revoke takes away every permission the person gave this app, for the whole account:
     the other devices that sync with this one would be signed out too, and the next set-up would ask for consent again. Turning
     sync off on one device must leave the others syncing, so the token is only forgotten here (it runs out by itself within the
     hour). A person who wants to withdraw the app's access everywhere does it in their Google Account (Security, third-party access). */
  async function signOut() {
    dropToken();
    try { const s = store(); if (s && typeof s.setItem === 'function') s.setItem(ACCOUNT_KEY, ''); } catch (_) { /* nothing to forget */ }
  }

  /* account: the Google account's email address, for the card. Asked of Google once per token (Drive's "about" answer, which the
     documentation lists for Drive permissions; whether drive.appdata alone is enough is not stated, so any failure answers null and
     never fails the sign-in). */
  async function account() {
    const token = usableToken();
    if (!token) return null;
    if (accountAsked === token) return accountName;
    accountAsked = token;
    accountName = null;
    try {
      const res = await send(`${API}/about?fields=${encodeURIComponent('user(emailAddress,displayName)')}`, { method: 'GET', headers: auth(token), cache: 'no-store' }, 20000);
      if (res.status === 401) { dropToken(); return null; }
      if (res.status !== 200) return null;
      const b = await jsonOf(res);
      const u = b && b.user && typeof b.user === 'object' ? b.user : null;
      const email = u && typeof u.emailAddress === 'string' ? cap(u.emailAddress, 120) : '';
      const name = u && typeof u.displayName === 'string' ? cap(u.displayName, 120) : '';
      if (email) { try { store().setItem(ACCOUNT_KEY, email); } catch (_) { /* only a hint */ } }
      accountName = email || name || null;
      return accountName;
    } catch (_) { return null; }
  }

  const adapter = { id: ID, label: LABEL, signIn, signOut, account, list, get, put, remove };

  if (HOOKS) {
    global.__CFT_SYNC_GDRIVE__ = Object.freeze({
      classifyFailure, backoffDelay, retryAfterMs, chunkAt, chunkRanges, parseRange, multipartBody, containsBytes, readListPage, readGoogleError,
      SAYS, DEFAULT_CLIENT_ID, CLIENT_ID_KEY, TOKEN_KEY, MULTIPART_MAX, PIECE, SCOPE,
      timing: () => Object.assign({}, timing),
      setTiming: (t) => { for (const k of Object.keys(t || {})) if (k in timing && Number.isFinite(t[k]) && t[k] > 0) timing[k] = t[k]; },
      adapter,
    });
  }

  // Nothing is registered in the demo sandbox, and nothing when a test harness hands over a stand-in cloud of its own
  // (test/browser/sync.spec.js): the engine takes the first cloud registered, and the stand-in must be that one.
  if (global.IS_DEMO) return;
  if (HOOKS && global.__CFT_SYNC_TEST_ADAPTER__) return;
  if (!global.Sync || typeof global.Sync.registerAdapter !== 'function') return;
  global.Sync.registerAdapter(adapter);
})(window);
