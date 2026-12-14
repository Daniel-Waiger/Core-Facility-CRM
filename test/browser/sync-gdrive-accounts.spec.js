/* sync-gdrive-accounts.spec.js — Device Sync over Google Drive, end to end: what the second independent review found the engine got
 * wrong, kept fixed.
 *
 * The stand-in of Google is the reviewer's (copied from test/browser/sync-gdrive.spec.js, so as strict as it), extended in ONE
 * way, marked REVIEW: each Google account has its own hidden app folder, as on real Google (drive.appdata is per account), and
 * the sign-in window can be answered with either of two accounts.
 *   1. Reconnecting with another Google account never leaves two devices both "Synced" on separate histories: the engine refuses
 *      the other account before it looks at its (empty) folder. This needs the adapter's accountKey(): it is red until the Google
 *      Drive connection offers it (a separate change to js/sync-gdrive.js).
 *   2. One file that cannot be uploaded does not stop this device's other changes from reaching the other device.
 *   3. A device that is set up but has lost its saved Google Client ID is shown the box to type it again.
 */
'use strict';

const { test: nodeTest, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';
const test = (name, fn) => nodeTest(name, { timeout: 180000 }, fn);

/* ------------------------------------------------------------------ the stand-in Google (copied; REVIEW marks the changes) */

const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const CLIENT_ID = '123456789012-abcdefghijklmnop.apps.googleusercontent.com';
const PASS = 'correct horse battery staple';
const EMAIL = 'facility.manager@example.org';
const HOSTILE = '<img src=x onerror="window.__pwned=1">';
const hint = (what) => `Turn on Admin Mode (the switch in the top bar) to ${what}.`;
const PIECE = 256 * 1024;

// The sentences a person reads, word for word (js/sync-gdrive.js SAYS).
const SAYS = {
  noClientId: 'Device Sync needs a Google Client ID before it can sign in to Google Drive. Save one on the Device Sync card in Settings.',
  scriptFailed: 'Google\'s sign-in page could not be loaded. Check the internet connection and try again.',
  clickAgain: 'Google\'s sign-in page is ready now. Click the button again to sign in.',
  popupBlocked: 'The Google sign-in window could not open. Allow pop-ups for this site in the browser, then try again.',
  notFinished: 'Google sign-in was not finished, so nothing was changed. Try again when you are ready.',
  shortToken: 'Google\'s sign-in ran out almost at once, so nothing was changed. Try again.',
  noScope: 'Google did not give access to this app\'s own folder in your Google Drive, so nothing can be synced. Sign in again and allow it when Google asks.',
  storageFull: 'Your Google Drive is full, so nothing could be sent. Free up space in Google Drive, then sync again. Nothing was lost: the changes stay on this device.',
  rateLimited: 'Google Drive is busy and asked the app to slow down. Sync tries again at the next check.',
  incomplete: 'Google Drive could not list every file in the sync folder just now, so nothing was decided. Sync tries again at the next check.',
  cannotResume: 'Google Drive did not let this browser carry on with a large upload, so it was stopped before anything was stored. Sync tries again at the next check.',
};

/* ------------------------------------------------------------------ the stand-in Google */

function createGoogle() {
  const g = {
    files: new Map(),          // id -> { name, parents, bytes }
    next: 1,
    tokens: new Set(),
    issued: [],                // every token ever handed out (to look for leaks)
    mode: 'grant',
    asks: [],                  // { device, client_id, scope, prompt, login_hint } per sign-in window
    revokes: 0,
    requests: [],              // { device, method, url, op, contentRange }
    refused: [],               // requests this Drive refused as Google would (a malformed upload): the app must send none
    failures: [],              // queued: { op, status, reason, network, times }
    pageSize: 1000,
    incomplete: false,
    hideLocation: false,
    hideRange: false,
    sessions: new Map(),       // upload_id -> { name, parents, total, chunks: [], got, fileId }
    aboutStatus: 200,
    denyText: 'access_denied',
    scriptDelayMs: 0,
    scriptFails: 0,
    pieceDelayMs: 0,           // each piece of a resumable upload takes this long to be answered (a slow connection)
    account: 'x',              // REVIEW: the Google account the person picks in the next sign-in window
    tokenAccount: new Map(),   // REVIEW: token -> account; each account has its own hidden app folder
    emails: { x: EMAIL, y: 'second.account@example.org' },
  };

  g.ask = (device, req) => {
    if (req && req.revoke) { g.revokes += 1; return {}; }
    g.asks.push(Object.assign({ device }, req));
    const token = () => { const t = 'ya29.test-' + crypto.randomBytes(12).toString('hex'); g.tokens.add(t); g.issued.push(t); g.tokenAccount.set(t, g.account); return t; };
    switch (g.mode) {
      case 'grant': return { response: { access_token: token(), expires_in: 3599, scope: SCOPE, token_type: 'Bearer' } };
      case 'short': return { response: { access_token: token(), expires_in: 20, scope: SCOPE, token_type: 'Bearer' } };
      case 'no-scope': return { response: { access_token: token(), expires_in: 3599, scope: 'openid email', token_type: 'Bearer' } };
      case 'deny': return { response: { error: 'access_denied', error_description: g.denyText } };
      case 'popup-blocked': return { error_callback: { type: 'popup_failed_to_open' } };
      case 'popup-closed': return { error_callback: { type: 'popup_closed' } };
      case 'silent': return { never: true };
      default: return { error_callback: { type: 'unknown' } };
    }
  };
  g.fail = (op, spec, times = 1) => g.failures.push(Object.assign({ op, times }, spec));
  g.expireAll = () => g.tokens.clear();
  g.names = () => Array.from(g.files.values(), (f) => f.name).sort();
  g.opCount = (op) => g.requests.filter((r) => r.op === op).length;
  return g;
}

// The fake of Google's sign-in script. It asks the test (window.__gsiAsk) what Google answers.
const GSI_SCRIPT = `(function () {
  function request(cfg, o) {
    var ask = { client_id: cfg.client_id, scope: cfg.scope, prompt: o && o.prompt !== undefined ? o.prompt : cfg.prompt, login_hint: (o && o.login_hint) || cfg.login_hint || null };
    // Like the real library: its window cannot open without the person's click.
    if (navigator.userActivation && !navigator.userActivation.isActive) {
      setTimeout(function () { if (cfg.error_callback) cfg.error_callback({ type: 'popup_failed_to_open' }); }, 0);
      return;
    }
    window.__gsiAsk(ask).then(function (a) {
      if (!a || a.never) return;
      if (a.error_callback) { if (cfg.error_callback) cfg.error_callback(a.error_callback); return; }
      cfg.callback(a.response);
    });
  }
  window.google = { accounts: { oauth2: {
    initTokenClient: function (cfg) { return { requestAccessToken: function (o) { request(cfg, o); } }; },
    hasGrantedAllScopes: function (resp) {
      var have = String((resp && resp.scope) || '').split(' ');
      for (var i = 1; i < arguments.length; i++) if (have.indexOf(arguments[i]) < 0) return false;
      return true;
    },
    revoke: function (t, done) { window.__gsiAsk({ revoke: true }).then(function () { if (done) done({}); }); }
  } } };
})();`;

function errorBody(status, reason, message) {
  return JSON.stringify({ error: { code: status, message: message || reason, errors: [{ domain: 'global', reason, message: message || reason }] } });
}

const indexOfBuf = (buf, needle, from = 0) => buf.indexOf(needle, from);

/* A multipart upload, read the way Google reads it. Answers { meta, bytes } or a reason it is refused. */
function readMultipart(contentType, body) {
  const m = /^multipart\/related; boundary=([A-Za-z0-9_-]{1,70})$/.exec(contentType || '');
  if (!m) return { refused: 'content type' };
  const b = m[1];
  const open = Buffer.from(`--${b}\r\n`);
  if (!body.subarray(0, open.length).equals(open)) return { refused: 'does not start with the boundary' };
  let at = open.length;
  const headEnd = indexOfBuf(body, '\r\n\r\n', at);
  if (headEnd < 0) return { refused: 'no metadata headers' };
  if (body.subarray(at, headEnd).toString() !== 'Content-Type: application/json; charset=UTF-8') return { refused: 'metadata content type' };
  at = headEnd + 4;
  const sep = Buffer.from(`\r\n--${b}\r\n`);
  const metaEnd = indexOfBuf(body, sep, at);
  if (metaEnd < 0) return { refused: 'no second part' };
  let meta;
  try { meta = JSON.parse(body.subarray(at, metaEnd).toString('utf8')); } catch (_) { return { refused: 'metadata is not JSON' }; }
  at = metaEnd + sep.length;
  const head2 = indexOfBuf(body, '\r\n\r\n', at);
  if (head2 < 0) return { refused: 'no media headers' };
  at = head2 + 4;
  const close = Buffer.from(`\r\n--${b}--`);
  let end = body.length;
  if (body.subarray(end - 2).toString() === '\r\n') end -= 2;
  if (!body.subarray(end - close.length, end).equals(close)) return { refused: 'does not end with the closing boundary' };
  const bytes = body.subarray(at, end - close.length);
  if (indexOfBuf(bytes, Buffer.from(`\r\n--${b}`)) >= 0) return { refused: 'the boundary occurs inside the file' };
  return { meta, bytes };
}

function metaProblem(meta) {
  if (!meta || typeof meta.name !== 'string' || !meta.name) return 'no name';
  if (!Array.isArray(meta.parents) || meta.parents.length !== 1 || meta.parents[0] !== 'appDataFolder') return 'not in the app folder';
  return null;
}

function opOf(method, url) {
  const p = url.pathname;
  if (p === '/drive/v3/files' && method === 'GET') return 'list';
  if (p === '/drive/v3/about') return 'about';
  if (/^\/drive\/v3\/files\/[^/]+$/.test(p) && method === 'GET') return 'get';
  if (/^\/drive\/v3\/files\/[^/]+$/.test(p) && method === 'DELETE') return 'delete';
  if (p === '/upload/drive/v3/files' && method === 'POST') return url.searchParams.get('uploadType') === 'multipart' ? 'multipart' : url.searchParams.get('uploadType') === 'resumable' ? 'resumable-start' : 'upload-other';
  if (p === '/upload/drive/v3/files' && method === 'PUT') return 'resumable-put';
  return 'unknown';
}

function driveHandler(g, device) {
  return async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    const headers = req.headers();
    const origin = headers.origin || '*';
    const expose = ['Range', 'Location'].filter((h) => !(h === 'Location' && g.hideLocation) && !(h === 'Range' && g.hideRange));
    const cors = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Expose-Headers': expose.join(', ') || 'X-None' };
    const reply = (status, body, extra) => route.fulfill({ status, headers: Object.assign({}, cors, extra || {}), body: body === undefined ? '' : body });
    const json = (status, obj, extra) => reply(status, JSON.stringify(obj), Object.assign({ 'Content-Type': 'application/json; charset=UTF-8' }, extra || {}));
    if (method === 'OPTIONS') return reply(204, '', { 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Content-Range, X-Upload-Content-Type, X-Upload-Content-Length' });
    let op = opOf(method, url);
    if (op === 'resumable-put' && /^bytes \*\//.test(headers['content-range'] || '')) op = 'status';
    g.requests.push({ device, method, url: req.url(), op, contentRange: headers['content-range'] || null });
    const f = g.failures.find((x) => x.op === op && x.times > 0);
    if (f) {
      f.times -= 1;
      if (f.network) return route.abort('internetdisconnected');
      return reply(f.status, errorBody(f.status, f.reason, f.message), Object.assign({ 'Content-Type': 'application/json' }, f.retryAfter ? { 'Retry-After': String(f.retryAfter) } : {}));
    }
    const m = /^Bearer (\S+)$/.exec(headers.authorization || '');
    if (!m || !g.tokens.has(m[1])) return json(401, JSON.parse(errorBody(401, 'authError', 'Invalid Credentials')));
    const acct = g.tokenAccount.get(m[1]) || 'x';
    const refuse = (why) => { g.refused.push({ op, why }); return json(400, JSON.parse(errorBody(400, 'badRequest', 'Bad Request: ' + why))); };
    const body = req.postDataBuffer() || Buffer.alloc(0);
    const createFile = (meta, bytes) => { const id = 'f' + (g.next++) + 'X' + crypto.randomBytes(4).toString('hex'); g.files.set(id, { name: meta.name, parents: meta.parents, bytes: Buffer.from(bytes), account: acct }); return id; };
    switch (op) {
      case 'list': {
        if (url.searchParams.get('spaces') !== 'appDataFolder') return refuse('not the app folder');
        const fields = url.searchParams.get('fields') || '';
        if (!fields.includes('nextPageToken') || !fields.includes('files(id,name,size)')) return refuse('fields');
        const size = Math.min(Number(url.searchParams.get('pageSize')) || 100, g.pageSize);
        const all = Array.from(g.files).filter(([, f]) => (f.account || 'x') === acct).map(([id, f]) => ({ id, name: f.name, size: String(f.bytes.length) }));
        const from = Number((url.searchParams.get('pageToken') || 'p0').slice(1));
        const page = all.slice(from, from + size);
        const out = { files: page };
        if (from + size < all.length) out.nextPageToken = 'p' + (from + size);
        if (g.incomplete) out.incompleteSearch = true;
        return json(200, out);
      }
      case 'about':
        if (g.aboutStatus !== 200) return json(g.aboutStatus, JSON.parse(errorBody(g.aboutStatus, 'insufficientPermissions', 'Insufficient Permission')));
        return json(200, { user: { emailAddress: g.emails[acct], displayName: 'Facility Manager' } });
      case 'get': {
        if (url.searchParams.get('alt') !== 'media') return refuse('alt=media');
        const f0 = g.files.get(decodeURIComponent(url.pathname.split('/').pop()));
        const f = f0 && (f0.account || 'x') === acct ? f0 : null;
        if (!f) return json(404, JSON.parse(errorBody(404, 'notFound', 'File not found')));
        return route.fulfill({ status: 200, headers: Object.assign({}, cors, { 'Content-Type': 'application/octet-stream' }), body: f.bytes });
      }
      case 'delete': {
        const id = decodeURIComponent(url.pathname.split('/').pop());
        if (!g.files.has(id) || (g.files.get(id).account || 'x') !== acct) return json(404, JSON.parse(errorBody(404, 'notFound', 'File not found')));
        g.files.delete(id);
        return reply(204, '');
      }
      case 'multipart': {
        const r = readMultipart(headers['content-type'], body);
        if (r.refused) return refuse(r.refused);
        const p = metaProblem(r.meta);
        if (p) return refuse(p);
        if (r.bytes.length > 5 * 1024 * 1024) return refuse('over 5 MB');
        return json(200, { id: createFile(r.meta, r.bytes) });
      }
      case 'resumable-start': {
        let meta;
        try { meta = JSON.parse(body.toString('utf8')); } catch (_) { return refuse('metadata is not JSON'); }
        const p = metaProblem(meta);
        if (p) return refuse(p);
        const total = Number(headers['x-upload-content-length']);
        if (!Number.isInteger(total) || total <= 0) return refuse('X-Upload-Content-Length');
        const sid = crypto.randomBytes(8).toString('hex');
        g.sessions.set(sid, { meta, total, chunks: [], got: 0, fileId: null });
        return reply(200, '', { Location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${sid}` });
      }
      case 'status':
      case 'resumable-put': {
        const s = g.sessions.get(url.searchParams.get('upload_id') || '');
        if (!s) return json(404, JSON.parse(errorBody(404, 'notFound', 'Upload session not found')));
        const range = (got) => (got > 0 ? { Range: `bytes=0-${got - 1}` } : {});
        if (op === 'status') {
          if (headers['content-range'] !== `bytes */${s.total}`) return refuse('status query');
          if (s.fileId) return json(200, { id: s.fileId });
          return reply(308, '', range(s.got));
        }
        // REVIEW: a network that loses every piece of an upload once the first has arrived (a proxy with a body limit, say),
        // while the small status query gets through.
        if (g.dropPiecesFrom !== undefined && s.got >= g.dropPiecesFrom) { g.dropped = (g.dropped || 0) + 1; return route.abort('connectionreset'); }
        const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['content-range'] || '');
        if (!cr) return refuse('Content-Range');
        const [a, z, total] = [Number(cr[1]), Number(cr[2]), Number(cr[3])];
        if (total !== s.total) return refuse('total changed');
        if (a !== s.got) return refuse('a piece that does not start where the session ends');
        if (z - a + 1 !== body.length) return refuse('a piece whose length is not its range');
        if (z + 1 < total && body.length % PIECE !== 0) return refuse('a piece that is not a multiple of 256 KB');
        if (g.pieceDelayMs) await new Promise((r) => setTimeout(r, g.pieceDelayMs));
        s.chunks.push(Buffer.from(body));
        s.got += body.length;
        if (s.got === s.total) { s.fileId = createFile(s.meta, Buffer.concat(s.chunks)); return json(200, { id: s.fileId }); }
        return reply(308, '', range(s.got));
      }
      default:
        return refuse('unknown request ' + method + ' ' + url.pathname);
    }
  };
}

describe('Device Sync over Google Drive: accounts, one stuck file, a lost Client ID', { skip }, () => {
  let browser; let srv; let google;
  const errors = [];

  async function device(label) {
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    await ctx.addInitScript(() => { window.__CFT_TEST_HOOKS__ = true; });
    // Added with the folder connection (deliberately): the folder is the default now, so this device has chosen "Use Google Drive
    // Directly" on the Device Sync card (the choice a click on it stores in this browser).
    await ctx.addInitScript(() => { try { if (!localStorage.getItem('sync-connection')) localStorage.setItem('sync-connection', 'gdrive'); } catch (_) { /* no storage */ } });
    await ctx.exposeFunction('__gsiAsk', (req) => google.ask(label, req));
    await ctx.route('https://accounts.google.com/**', (route) => route.fulfill({ status: 200, headers: { 'Content-Type': 'text/javascript' }, body: GSI_SCRIPT }));
    await ctx.route('https://www.googleapis.com/**', driveHandler(google, label));
    const page = await ctx.newPage();
    page.setDefaultTimeout(30000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + '/index.html');
    await waitForAppReady(page);
    await page.evaluate((id) => { UI.storage.setItem('admin-mode', '1'); UI.storage.setItem('sync-gdrive-client-id', id); App.route('settings'); }, CLIENT_ID);
    await page.evaluate(() => window.__CFT_SYNC_GDRIVE__.setTiming({ backoffBaseMs: 20, backoffJitterMs: 10, backoffMaxMs: 80 }));
    return page;
  }
  const status = (page) => page.evaluate(() => Sync.status());
  const syncNow = (page) => page.evaluate(() => Sync.syncNow());
  const setTitle = (page, code, title) => page.evaluate(([c, t]) => DB.run('UPDATE projects SET title = ? WHERE code = ?', [t, c]), [code, title]);
  const addProject = (page, code, title) => page.evaluate(([c, t]) => DB.run("INSERT INTO projects (code, title, status) VALUES (?, ?, 'Active')", [c, t]), [code, title]);
  const titleOf = (page, code) => page.evaluate((c) => { const r = DB.row('SELECT title FROM projects WHERE code = ?', [c]); return r ? r.title : null; }, code);
  async function clickSetUp(page) {
    await page.evaluate(() => { document.getElementById('toasts').innerHTML = ''; });
    await page.click('#device-sync-card [data-act="sync-setup"]');
    await page.waitForFunction(() => document.querySelector('.modal') || document.querySelectorAll('#toasts .toast').length > 0, null, { timeout: 30000 });
  }
  async function setUp(page, name) {
    await clickSetUp(page);
    await page.waitForSelector('#sync-setup-form');
    await page.fill('#sync-device-name', name);
    await page.fill('#sync-pass', PASS);
    await page.fill('#sync-pass-again', PASS);
    await page.click('[data-act="sync-setup-save"]');
    await page.waitForFunction(() => Sync.status().enabled && Sync.status().state === 'synced' && !document.querySelector('.modal'));
  }
  async function join(page, name) {
    await clickSetUp(page);
    await page.waitForSelector('#sync-join-form');
    await page.fill('#sync-device-name', name);
    await page.fill('#sync-join-pass', PASS);
    await page.click('[data-act="sync-join-save"]');
    await page.waitForFunction(() => Sync.status().enabled && Sync.status().state === 'synced' && !document.querySelector('.modal'));
  }
  const attach = (page, name, size) => page.evaluate(async ([n, sz]) => {
    let pid = DB.row("SELECT id FROM projects WHERE code = 'ATT'");
    if (!pid) { DB.run("INSERT INTO projects (code, title, status) VALUES ('ATT', 'Attachments', 'Active')"); pid = DB.row("SELECT id FROM projects WHERE code = 'ATT'"); }
    const bytes = new Uint8Array(sz);
    for (let i = 0; i < sz; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(sz, i + 65536)));
    const key = `${pid.id}_${Date.now()}_${n}`;
    DB.run('INSERT INTO files (project_id, name, kind, path) VALUES (?,?,?,?)', [pid.id, n, 'upload', key]);
    await DB.saveUpload(key, new Blob([bytes], { type: 'image/tiff' }));
    return key;
  }, [name, size]);

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
  });
  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  /* WHAT GOES WRONG: on a device that is set up, the sign-in runs out (about an hour) and the person clicks Reconnect. Google's
     account chooser opens (login_hint only pre-selects); the person picks their OTHER Google account (a personal one beside the
     institution's, say). Nothing checks that the account is the one this device syncs through: its hidden folder is empty, so the
     card says "The cloud folder no longer holds the synced copy this device was using. Join again, or set up sync again from the
     device with the right data." and offers Set Up. Following that advice on this device (it does hold the right data) starts a
     second, separate history in the other account. Both devices then say "Synced" and never exchange anything again; the only
     trace is the e-mail address in the card's Account row. */
  test('reconnecting with another Google account never leaves two devices both "Synced" on separate histories', async () => {
    google = createGoogle();
    const A = await device('A');
    await addProject(A, 'ALPHA', 'Alpha');
    await setUp(A, 'Office PC');
    const B = await device('B');
    await join(B, 'Lab Tablet');
    assert.equal(await titleOf(B, 'ALPHA'), 'Alpha');

    // A's sign-in runs out; Reconnect; the person picks the second account in Google's chooser.
    const bTokens = google.issued.filter((t) => google.tokenAccount.get(t) === 'x');
    google.expireAll();
    await syncNow(A);
    assert.equal((await status(A)).state, 'needs-sign-in');
    google.account = 'y';
    await A.evaluate(() => Sync.reconnect());
    const afterReconnect = await status(A);
    // Following the card's own advice: Set Up (the button the card offers in this state) on the device with the right data.
    if (afterReconnect.state === 'needs-rejoin') {
      await A.evaluate(() => App.route('settings'));
      await setUp(A, 'Office PC');
    }
    // B keeps its own (account X) sign-in.
    google.account = 'x';
    for (const t of bTokens) google.tokens.add(t);

    await setTitle(A, 'ALPHA', 'Alpha, changed on the PC after reconnecting');
    await syncNow(A);
    await syncNow(B);
    const [sa, sb] = [await status(A), await status(B)];
    const diverged = sa.state === 'synced' && sb.state === 'synced' && (await titleOf(B, 'ALPHA')) !== 'Alpha, changed on the PC after reconnecting';
    assert.ok(!diverged, `both devices say "Synced" but B never gets A's change: A is in ${sa.account}, B in ${sb.account}; `
      + `the reconnect as another account was accepted (state after it: ${afterReconnect.state}${afterReconnect.error ? ' — ' + afterReconnect.error.message : ''})`);
    assert.deepEqual(errors, []);
  });

  /* WHAT WENT WRONG before the engine skipped such a file: an attachment that the adapter cannot upload (here: over 8 MiB while the
     browser cannot read Google's Range header, the case the plan, section 16, says only "fails clearly") fails put() the same way
     at every check. The engine uploads attachments at the start of every check and before the database copy, so that one file
     stopped EVERY other change on this device from leaving it, for good: the person kept working, the other devices never saw any
     of it, and the longer it lasted the bigger the eventual conflict. (The engine already tolerated a copy that refers to an
     attachment the folder lacks: "one that is in neither place blocks nothing: the copy is still sent".) */
  test('one file that cannot be uploaded does not stop this device\'s other changes from reaching the other device', async () => {
    google = createGoogle();
    const A = await device('A2');
    await addProject(A, 'BETA', 'Beta');
    await setUp(A, 'Office PC');
    const B = await device('B2');
    await join(B, 'Lab Tablet');
    assert.equal(await titleOf(B, 'BETA'), 'Beta');

    await A.evaluate(() => window.__CFT_SYNC_GDRIVE__.setTiming({ chunkBytes: 4 * 256 * 1024 }));
    google.hideRange = true;          // a large upload cannot be carried on in this browser
    await attach(A, 'stack.tif', 9 * 1024 * 1024);
    await setTitle(A, 'BETA', 'Beta, renamed on the PC');
    await syncNow(A);
    await syncNow(A);
    await syncNow(B);
    const sa = await status(A);
    assert.equal(await titleOf(B, 'BETA'), 'Beta, renamed on the PC',
      `A's rename never left A (A: ${sa.state}${sa.error ? ' — ' + sa.error.message : ''}); every check stops at the one file`);
    assert.deepEqual(errors, []);
  });

  test('a device that is set up but lost its saved Google Client ID is shown the box to type it again', async () => {
    google = createGoogle();
    const A = await device('A4');
    await addProject(A, 'DELTA', 'Delta');
    await setUp(A, 'Office PC');
    await A.evaluate(() => { UI.storage.setItem('sync-gdrive-client-id', ''); App.route('settings'); App.refresh(); });
    await A.waitForSelector('#device-sync-card #sync-gdrive-client-id');
    assert.equal(await A.inputValue('#sync-gdrive-client-id'), '');
    assert.equal((await status(A)).enabled, true, 'still set up');
    await A.fill('#sync-gdrive-client-id', CLIENT_ID);
    await A.click('#device-sync-card [data-act="sync-gdrive-client-save"]');
    await A.waitForSelector('#device-sync-card #sync-gdrive-client-id', { state: 'detached' });
    assert.deepEqual(errors, []);
  });
});
