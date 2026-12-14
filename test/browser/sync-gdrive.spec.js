/* sync-gdrive.spec.js — Device Sync through Google Drive (js/sync-gdrive.js, phase 5 of docs/plans/device-sync-architecture.md), end
 * to end, against a stand-in of Google written here from Google's documentation (nobody running these tests has a Google account,
 * and no test may reach Google). Two browser CONTEXTS are two devices (a PC and a tablet) signed in to one Google account.
 *
 * What stands in for Google, intercepted with Playwright routing (the app's own code runs unchanged):
 *   https://accounts.google.com/gsi/client   a small script defining google.accounts.oauth2 (initTokenClient, requestAccessToken,
 *                                            hasGrantedAllScopes, revoke). Like the real one, it cannot open its window without the
 *                                            person's click (navigator.userActivation); what Google answers is scripted per test:
 *                                            grant, deny, popup blocked, popup closed, never answer, a token without the permission,
 *                                            a token that runs out at once.
 *   https://www.googleapis.com/**            a Drive (v3) of one hidden app folder, strict the way Google is: a multipart upload must
 *                                            be laid out exactly (boundary, two parts, the folder as parent); a resumable upload's
 *                                            pieces must start where the session ends, carry the length their Content-Range says and,
 *                                            but for the last, be a multiple of 256 KB; listings come in pages with the size as a
 *                                            string; a bad token is a 401. Failures can be queued (403/429/5xx, no network), and the
 *                                            Location and Range headers can be hidden from the page (not exposed to it by CORS, which
 *                                            Chromium then really enforces).
 *                                            It fails the way real networks do, on request: an answer lost AFTER Google did the work
 *                                            (a piece stored, a file made), an answer that never comes, a download cut short, every
 *                                            piece lost after the first. Each Google account has its own hidden app folder, as on
 *                                            real Google (drive.appdata is per account); the sign-in window can be answered with
 *                                            either of two accounts, twice, or too late.
 *
 * The tests run in order and build on each other, like a person's afternoon.
 */
'use strict';

const { test: nodeTest, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';
const test = (name, fn) => nodeTest(name, { timeout: 120000 }, fn);

const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const CLIENT_ID = '123456789012-abcdefghijklmnop.apps.googleusercontent.com';
const PASS = 'correct horse battery staple';
const EMAIL = 'facility.manager@example.org';
const HOSTILE = '<img src=x onerror="window.__pwned=1">';
const hint = (what) => `Turn on Admin Mode (the switch in the top bar) to ${what}.`;
const PIECE = 256 * 1024;
// Added with the folder connection: the device has chosen "Use Google Drive Directly" on the Device Sync card (the choice a click on
// it stores in this browser). Runs before the app's scripts, on every page of the context.
const CHOOSE_GOOGLE = () => { try { if (!localStorage.getItem('sync-connection')) localStorage.setItem('sync-connection', 'gdrive'); } catch (_) { /* no storage */ } };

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
    account: 'x',              // the Google account the person picks in the next sign-in window
    tokenAccount: new Map(),   // token -> account; each account has its own hidden app folder
    emails: { x: EMAIL, y: 'second.account@example.org', z: 'third.account@example.org' },
    pieces: 0,                 // pieces of resumable uploads that reached Drive
    expireAtPiece: undefined,  // when `pieces` reaches this number every token runs out (the sign-in's hour is over)
    dropPiecesFrom: undefined, // a network that loses every piece once the session holds this many bytes (questions get through)
    dropped: 0,
    lateMs: 3000,              // how late the 'late' sign-in mode answers
    lateAnswers: 0,            // queued { delayMs } failures whose wait is over (the request is then let go)
  };

  g.ask = (device, req) => {
    if (req && req.revoke) { g.revokes += 1; return {}; }
    g.asks.push(Object.assign({ device }, req));
    const token = () => { const t = 'ya29.test-' + crypto.randomBytes(12).toString('hex'); g.tokens.add(t); g.issued.push(t); g.tokenAccount.set(t, g.account); return t; };
    switch (g.mode) {
      case 'grant': return { response: { access_token: token(), expires_in: 3599, scope: SCOPE, token_type: 'Bearer' } };
      // Google's script calling the page twice for one window, and once after the page stopped waiting.
      case 'twice': return { responses: [{ access_token: token(), expires_in: 3599, scope: SCOPE, token_type: 'Bearer' }, { access_token: token(), expires_in: 3599, scope: SCOPE, token_type: 'Bearer' }] };
      case 'late': return { response: { access_token: token(), expires_in: 3599, scope: SCOPE, token_type: 'Bearer' }, delayMs: g.lateMs };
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
      if (a.responses) { a.responses.forEach(function (r) { cfg.callback(r); }); return; }
      if (a.delayMs) { setTimeout(function () { cfg.callback(a.response); }, a.delayMs); return; }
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

// Every name in the stand-in's folder that is held more than once, with the sizes of its copies.
function twinsOf(g) {
  const by = new Map();
  for (const f of g.files.values()) { if (!by.has(f.name)) by.set(f.name, []); by.get(f.name).push(f.bytes.length); }
  return Array.from(by).filter(([, sizes]) => sizes.length > 1);
}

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
    // A queued failure: { network } no answer; { status, reason } an error answer; { lostAnswer } the work is done, the answer is lost;
    // { delayMs } the answer comes that late (after the page gave up, if it is longer than its time limit); { cut: n } a download
    // of n bytes only. `skip` lets that many matching requests through first.
    let f = g.failures.find((x) => x.op === op && x.times > 0);
    if (f && f.skip > 0) { f.skip -= 1; f = null; }
    if (f) f.times -= 1;
    if (f && f.network) return route.abort('internetdisconnected');
    if (f && f.status) return reply(f.status, errorBody(f.status, f.reason, f.message), Object.assign({ 'Content-Type': 'application/json' }, f.retryAfter ? { 'Retry-After': String(f.retryAfter) } : {}));
    if (f && f.delayMs) {
      await new Promise((r) => setTimeout(r, f.delayMs));
      g.lateAnswers += 1;
      try { await route.abort('timedout'); } catch (_) { /* the page gave up first */ }
      return undefined;
    }
    if (op === 'resumable-put' && g.expireAtPiece !== undefined && g.pieces >= g.expireAtPiece) { g.expireAll(); g.expireAtPiece = undefined; }
    const m = /^Bearer (\S+)$/.exec(headers.authorization || '');
    if (!m || !g.tokens.has(m[1])) return json(401, JSON.parse(errorBody(401, 'authError', 'Invalid Credentials')));
    const acct = g.tokenAccount.get(m[1]) || 'x';
    const lost = !!(f && f.lostAnswer);
    const answer = (fn) => (lost ? route.abort('connectionreset') : fn());
    const refuse = (why) => { g.refused.push({ op, why }); return json(400, JSON.parse(errorBody(400, 'badRequest', 'Bad Request: ' + why))); };
    const body = req.postDataBuffer() || Buffer.alloc(0);
    const createFile = (meta, bytes) => { const id = 'f' + (g.next++) + 'X' + crypto.randomBytes(4).toString('hex'); g.files.set(id, { name: meta.name, parents: meta.parents, bytes: Buffer.from(bytes), account: acct }); return id; };
    const mine = (id) => { const x = g.files.get(id); return x && (x.account || 'x') === acct ? x : null; };
    switch (op) {
      case 'list': {
        if (url.searchParams.get('spaces') !== 'appDataFolder') return refuse('not the app folder');
        const fields = url.searchParams.get('fields') || '';
        if (!fields.includes('nextPageToken') || !fields.includes('files(id,name,size)')) return refuse('fields');
        const size = Math.min(Number(url.searchParams.get('pageSize')) || 100, g.pageSize);
        const all = Array.from(g.files).filter(([, x]) => (x.account || 'x') === acct).map(([id, x]) => ({ id, name: x.name, size: String(x.bytes.length) }));
        const from = Number((url.searchParams.get('pageToken') || 'p0').slice(1));
        const page = all.slice(from, from + size);
        const out = { files: page };
        if (from + size < all.length) out.nextPageToken = 'p' + (from + size);
        if (g.incomplete) out.incompleteSearch = true;
        return json(200, out);
      }
      case 'about':
        if (g.aboutStatus !== 200) return json(g.aboutStatus, JSON.parse(errorBody(g.aboutStatus, 'insufficientPermissions', 'Insufficient Permission')));
        return json(200, { user: { permissionId: 'pid-' + acct, emailAddress: g.emails[acct], displayName: 'Facility Manager' } });
      case 'get': {
        if (url.searchParams.get('alt') !== 'media') return refuse('alt=media');
        const file = mine(decodeURIComponent(url.pathname.split('/').pop()));
        if (!file) return json(404, JSON.parse(errorBody(404, 'notFound', 'File not found')));
        const bytes = f && f.cut !== undefined ? file.bytes.subarray(0, f.cut) : file.bytes;
        return answer(() => route.fulfill({ status: 200, headers: Object.assign({}, cors, { 'Content-Type': 'application/octet-stream' }), body: bytes }));
      }
      case 'delete': {
        const id = decodeURIComponent(url.pathname.split('/').pop());
        if (!mine(id)) return json(404, JSON.parse(errorBody(404, 'notFound', 'File not found')));
        g.files.delete(id);
        return answer(() => reply(204, ''));
      }
      case 'multipart': {
        const r = readMultipart(headers['content-type'], body);
        if (r.refused) return refuse(r.refused);
        const p = metaProblem(r.meta);
        if (p) return refuse(p);
        if (r.bytes.length > 5 * 1024 * 1024) return refuse('over 5 MB');
        const made = createFile(r.meta, r.bytes);
        return answer(() => json(200, { id: made }));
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
        if (g.dropPiecesFrom !== undefined && s.got >= g.dropPiecesFrom) { g.dropped += 1; return route.abort('connectionreset'); }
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
        g.pieces += 1;
        if (s.got === s.total) { s.fileId = createFile(s.meta, Buffer.concat(s.chunks)); return answer(() => json(200, { id: s.fileId })); }
        return answer(() => reply(308, '', range(s.got)));
      }
      default:
        return refuse('unknown request ' + method + ' ' + url.pathname);
    }
  };
}

/* ------------------------------------------------------------------ the tests */

describe('device sync through Google Drive, against a stand-in of Google', { skip }, () => {
  let browser; let srv; let google;
  const devices = {};
  const errors = [];
  const consoleLines = [];
  const googleRequests = [];      // every request any page made to a Google host

  async function device(label, { url = '/index.html', hooks = true } = {}) {
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem', acceptDownloads: true });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    if (hooks) await ctx.addInitScript(() => { window.__CFT_TEST_HOOKS__ = true; });
    // Added with the folder connection (deliberately): the folder is the default now, so these devices have chosen "Use Google Drive
    // Directly" on the card (the choice is remembered in the browser, as a person's click on it would leave it).
    await ctx.addInitScript(CHOOSE_GOOGLE);
    await ctx.exposeFunction('__gsiAsk', (req) => google.ask(label, req));
    await ctx.route('https://accounts.google.com/**', async (route) => {
      if (google.scriptFails > 0) { google.scriptFails -= 1; return route.abort('internetdisconnected'); }
      if (google.scriptDelayMs) await new Promise((r) => setTimeout(r, google.scriptDelayMs));
      return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/javascript' }, body: GSI_SCRIPT });
    });
    await ctx.route('https://www.googleapis.com/**', driveHandler(google, label));
    ctx.on('request', (r) => { if (/(^|\.)google(apis)?\.com$/.test(new URL(r.url()).hostname)) googleRequests.push({ device: label, url: r.url() }); });
    const page = await open(ctx, url);
    const d = { label, ctx, page };
    devices[label] = d;
    return d;
  }
  async function open(ctx, url = '/index.html') {
    const page = await ctx.newPage();
    page.setDefaultTimeout(30000);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => consoleLines.push(m.text()));
    await page.goto(srv.base + url);
    await waitForAppReady(page);
    return page;
  }

  const fast = (page, more) => page.evaluate((m) => window.__CFT_SYNC_GDRIVE__.setTiming(Object.assign({ backoffBaseMs: 20, backoffJitterMs: 10, backoffMaxMs: 80 }, m || {})), more || {});
  const admin = (page, on) => page.evaluate((v) => { UI.storage.setItem('admin-mode', v ? '1' : '0'); App.refresh(); }, on);
  const settings = (page) => page.evaluate(() => App.route('settings'));
  const lastToast = (page) => page.evaluate(() => { const all = document.querySelectorAll('#toasts .toast span:last-child'); return all.length ? all[all.length - 1].textContent : ''; });
  const clearToasts = (page) => page.evaluate(() => { document.getElementById('toasts').innerHTML = ''; });
  const waitToast = (page) => page.waitForFunction(() => document.querySelectorAll('#toasts .toast').length > 0);
  const status = (page) => page.evaluate(() => Sync.status());
  const syncNow = (page) => page.evaluate(() => Sync.syncNow());
  const modalCount = (page) => page.evaluate(() => document.querySelectorAll('.modal').length);
  const addProject = (page, code, title) => page.evaluate(([c, t]) => DB.run("INSERT INTO projects (code, title, status) VALUES (?, ?, 'Active')", [c, t]), [code, title]);
  const setTitle = (page, code, title) => page.evaluate(([c, t]) => DB.run('UPDATE projects SET title = ? WHERE code = ?', [t, c]), [code, title]);
  const titleOf = (page, code) => page.evaluate((c) => { const r = DB.row('SELECT title FROM projects WHERE code = ?', [c]); return r ? r.title : null; }, code);
  const indicator = (page) => page.evaluate(() => { const el = document.getElementById('sync-indicator'); return el ? el.querySelector('.txt').textContent : null; });
  const saveClientId = async (page, id) => {
    await page.fill('#sync-gdrive-client-id', id);
    await page.click('[data-act="sync-gdrive-client-save"]');
  };
  // Clicks Set Up as a person does (a real click: Google's window needs it) and waits for what follows: a dialog or a toast.
  async function clickSetUp(page) {
    await clearToasts(page);
    await page.click('#device-sync-card [data-act="sync-setup"]');
    await page.waitForFunction(() => document.querySelector('.modal') || document.querySelectorAll('#toasts .toast').length > 0, null, { timeout: 30000 });
  }
  // Stores attachments the way Add File does (a file record, then the file), random bytes of the given sizes.
  const attach = (page, list) => page.evaluate(async (files) => {
    let pid = DB.row("SELECT id FROM projects WHERE code = 'ATT'");
    if (!pid) { DB.run("INSERT INTO projects (code, title, status) VALUES ('ATT', 'Attachments', 'Active')"); pid = DB.row("SELECT id FROM projects WHERE code = 'ATT'"); }
    const out = [];
    for (const [name, size] of files) {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(size, i + 65536)));
      const key = `${pid.id}_${Date.now()}_${name}`;
      DB.run('INSERT INTO files (project_id, name, kind, path) VALUES (?,?,?,?)', [pid.id, name, 'upload', key]);
      await DB.saveUpload(key, new Blob([bytes], { type: 'application/pdf' }));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      out.push({ key, sha: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('') });
    }
    return out;
  }, list);
  const shaOf = (page, key) => page.evaluate(async (k) => {
    const b = await DB.getUpload(k);
    if (!b) return null;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await b.arrayBuffer()));
    return Array.from(digest, (x) => x.toString(16).padStart(2, '0')).join('');
  }, key);

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    google = createGoogle();
  });
  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  test('nothing contacts Google until set-up starts: the card is drawn, Set Up waits for a client ID, Admin Mode gates its Save', async () => {
    const A = (await device('A')).page;
    await settings(A);
    // Changed with the folder connection (deliberately): two connections are built in, the folder first.
    assert.deepEqual(await A.evaluate(() => Sync.adapters()), [{ id: 'folder', label: 'A Folder on This Device', noun: 'the sync folder', unavailable: '' }, { id: 'gdrive', label: 'Google Drive' }]);
    assert.equal(await A.locator('#sync-choices input[value="gdrive"]:checked').count(), 1, 'Google Drive directly is the connection chosen here');
    assert.equal(await A.locator('#device-sync-card').count(), 1, 'the card is drawn in production now');
    const intro = await A.textContent('#sync-intro');
    assert.match(intro, /open Google’s sign-in page, loaded from Google/);
    assert.match(intro, /hidden folder of your Google Drive/);
    assert.match(intro, /scrambled with a passphrase only you know/);
    assert.equal(await A.getAttribute('#sync-gdrive-client-help a', 'href'), 'docs/manual/device-sync.html');
    // Without Admin Mode: the box and its Save are disabled with the usual hint, and so is Set Up.
    const off = await A.evaluate(() => ({
      box: document.getElementById('sync-gdrive-client-id').disabled,
      save: (({ disabled, title }) => ({ disabled, title }))(document.querySelector('[data-act="sync-gdrive-client-save"]')),
      setup: (({ disabled, title }) => ({ disabled, title }))(document.querySelector('[data-act="sync-setup"]')),
    }));
    assert.deepEqual(off, { box: true, save: { disabled: true, title: hint('change the Google Client ID') }, setup: { disabled: true, title: hint('set up or join device sync') } });
    // A Save switched back on from the page does nothing.
    await A.evaluate((id) => { const b = document.getElementById('sync-gdrive-client-id'); b.disabled = false; b.value = id; const s = document.querySelector('[data-act="sync-gdrive-client-save"]'); s.disabled = false; s.click(); }, CLIENT_ID);
    assert.equal(await lastToast(A), hint('change the Google Client ID'));
    assert.equal(await A.evaluate(() => UI.storage.getItem('sync-gdrive-client-id')), null);
    // With Admin Mode: Set Up is held back for want of a client ID (not for Admin Mode's sake).
    await admin(A, true);
    const held = await A.evaluate(() => { const b = document.querySelector('[data-act="sync-setup"]'); return { disabled: b.disabled, title: b.title, gate: b.hasAttribute('data-admin-gate') }; });
    assert.deepEqual(held, { disabled: true, title: 'Save a Google Client ID above first.', gate: false });
    // The shape is checked by the Save itself.
    for (const [bad, said] of [
      ['', 'Type the Google Client ID.'],
      ['123 456.apps.googleusercontent.com', 'A Google Client ID has no spaces in it.'],
      ['123456789012-abc', 'A Google Client ID ends with .apps.googleusercontent.com — copy the whole of it from Google Cloud Console.'],
      ['<b>x</b>.apps.googleusercontent.com', 'A Google Client ID is made of letters, digits and dashes before .apps.googleusercontent.com.'],
    ]) {
      await saveClientId(A, bad);
      assert.equal(await lastToast(A), said, bad);
      assert.equal(await A.evaluate(() => UI.storage.getItem('sync-gdrive-client-id')), null, bad);
      assert.ok(await A.evaluate(() => document.getElementById('sync-gdrive-client-id').classList.contains('is-invalid')));
    }
    await saveClientId(A, '  ' + CLIENT_ID + '  ');
    assert.equal(await A.evaluate(() => UI.storage.getItem('sync-gdrive-client-id')), CLIENT_ID, 'saved without the spaces copy and paste brought');
    assert.equal(await A.isDisabled('[data-act="sync-setup"]'), false);
    // Every screen, a reload, a minute's checks: not one request to Google, and no Google script on the page.
    for (const r of ['dashboard', 'projects', 'people', 'instruments', 'calendar', 'reports', 'settings']) await A.evaluate((n) => App.route(n), r);
    await A.evaluate(() => Sync.syncNow());
    await A.reload();
    await waitForAppReady(A);
    await A.evaluate(() => Sync.syncNow());
    await A.waitForTimeout(500);
    assert.deepEqual(googleRequests, [], 'no request to any Google host');
    assert.equal(await A.locator('script[src*="google"]').count(), 0);
    assert.equal(await A.locator('#sync-indicator').count(), 0);
    assert.deepEqual(errors, []);
  });

  test('the demo sandbox registers no cloud storage, draws no card and never contacts Google', async () => {
    const d = await device('demo', { url: '/index.html?demo=1' });
    const p = d.page;
    await p.waitForTimeout(800);
    await p.evaluate(() => UI.stopTour && UI.stopTour());
    await settings(p);
    assert.deepEqual(await p.evaluate(() => Sync.adapters()), []);
    assert.equal(await p.locator('#device-sync-card').count(), 0);
    await p.evaluate(() => Sync.syncNow());
    assert.deepEqual(googleRequests.filter((r) => r.device === 'demo'), []);
    await d.ctx.close();
  });

  test('every way sign-in can fail shows its sentence, opens nothing, stores nothing, and leaves the device usable', async () => {
    const A = devices.A.page;
    await settings(A);
    await fast(A, { signInTimeoutMs: 1500 });
    const tryOnce = async () => { await clickSetUp(A); return lastToast(A); };
    // Google's script cannot be loaded (no connection).
    google.scriptFails = 1;
    assert.equal(await tryOnce(), SAYS.scriptFailed);
    // A slow connection: the script took longer than the browser lets a click open a window. The person is told to click again,
    // and the second click opens Google's window at once.
    google.scriptDelayMs = 5600;
    google.mode = 'popup-closed';
    assert.equal(await tryOnce(), SAYS.clickAgain);
    assert.equal(google.asks.length, 0, 'no window was tried after the click expired');
    google.scriptDelayMs = 0;
    assert.equal(await tryOnce(), SAYS.notFinished, 'the window opened on the second click (and was closed)');
    assert.equal(google.asks.length, 1);
    assert.deepEqual(Object.assign({}, google.asks[0], { device: undefined }), { device: undefined, client_id: CLIENT_ID, scope: SCOPE, prompt: '', login_hint: null });
    google.mode = 'popup-blocked';
    assert.equal(await tryOnce(), SAYS.popupBlocked);
    google.mode = 'silent';
    assert.equal(await tryOnce(), SAYS.notFinished, 'a window nobody finishes counts as not finished');
    google.mode = 'no-scope';
    assert.equal(await tryOnce(), SAYS.noScope);
    google.mode = 'short';
    assert.equal(await tryOnce(), SAYS.shortToken);
    google.mode = 'deny';
    google.denyText = HOSTILE + ' ' + 'x'.repeat(400);
    const said = await tryOnce();
    assert.ok(said.startsWith('Google did not give access (' + HOSTILE), said);
    assert.ok(said.length < 420, 'Google\'s own words are cut short');
    assert.equal(await A.evaluate(() => window.__pwned), undefined);
    assert.equal(await A.locator('#toasts img').count(), 0, 'Google\'s words are text, never HTML');
    // Usable: no dialog left open, sync still off, nothing stored, nothing in the folder; the app works.
    assert.equal(await modalCount(A), 0);
    const s = await status(A);
    assert.equal(s.enabled, false);
    assert.equal(s.account, null);
    assert.equal(await A.evaluate(() => sessionStorage.getItem('cft-sync-gdrive-token')), null);
    assert.equal(google.files.size, 0);
    assert.equal(google.opCount('list'), 0);
    await addProject(A, 'ALPHA', 'Alpha');
    assert.equal(await titleOf(A, 'ALPHA'), 'Alpha');
    assert.deepEqual(errors, []);
  });

  test('set up on A and join on B through the card and the dialogs; an edit on A reaches B', async () => {
    const A = devices.A.page;
    google.mode = 'grant';
    await clickSetUp(A);
    await A.waitForSelector('#sync-setup-form');
    await A.fill('#sync-device-name', 'Office PC');
    await A.fill('#sync-pass', PASS);
    await A.fill('#sync-pass-again', PASS);
    await A.click('[data-act="sync-setup-save"]');
    await A.waitForFunction(() => Sync.status().enabled && Sync.status().state === 'synced' && !document.querySelector('.modal'));
    assert.equal(google.refused.length, 0, JSON.stringify(google.refused));
    const names = google.names();
    assert.ok(names.some((n) => n.startsWith('key-')) && names.some((n) => n.startsWith('snap-')), names.join(', '));
    for (const f of google.files.values()) assert.deepEqual(f.parents, ['appDataFolder']);
    assert.equal((await status(A)).account, EMAIL, 'the account is read from Drive and shown');
    assert.match(await A.textContent('#device-sync-card'), new RegExp(EMAIL.replace(/\./g, '\\.')));
    assert.equal(await A.locator('#sync-gdrive-client-id').count(), 0, 'the client ID box is shown only while sync is not set up');

    const B = (await device('B')).page;
    await admin(B, true);
    await settings(B);
    assert.equal(await B.isDisabled('[data-act="sync-setup"]'), true, 'each device saves its own client ID');
    await saveClientId(B, CLIENT_ID);
    await clickSetUp(B);
    await B.waitForSelector('#sync-join-form');
    await B.fill('#sync-device-name', 'Lab Tablet');
    await B.fill('#sync-join-pass', PASS);
    await B.click('[data-act="sync-join-save"]');
    await B.waitForFunction(() => Sync.status().enabled && Sync.status().state === 'synced' && !document.querySelector('.modal'));
    assert.equal(await titleOf(B, 'ALPHA'), 'Alpha');

    await setTitle(A, 'ALPHA', 'Alpha, edited on the PC');
    await syncNow(A);
    await syncNow(B);
    assert.equal(await titleOf(B, 'ALPHA'), 'Alpha, edited on the PC');
    // Each device remembers only the account it signed in with itself: B, signing in for the first time, offered Google none.
    assert.equal(google.asks[google.asks.length - 1].login_hint, null);
    assert.equal(google.refused.length, 0);
    assert.deepEqual(errors, []);
  });

  test('an attachment over 5 MB goes up as a resumable upload, in pieces, with the progress moving; B receives it whole', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await fast(A, { chunkBytes: 4 * PIECE });
    const [big] = await attach(A, [['scan-big.tif', 6000000]]);
    await A.evaluate(() => {
      window.__moved = [];
      Sync.onChange((s) => { if (s.progress && s.progress.direction === 'sending') window.__moved.push(s.progress.bytesDone); });
    });
    const before = google.requests.length;
    google.pieceDelayMs = 300;
    await syncNow(A);
    google.pieceDelayMs = 0;
    assert.equal((await status(A)).state, 'synced');
    const mine = google.requests.slice(before);
    assert.equal(mine.filter((r) => r.op === 'resumable-start').length, 1);
    const pieces = mine.filter((r) => r.op === 'resumable-put').map((r) => r.contentRange);
    assert.ok(pieces.length >= 6, pieces.join(' | '));
    assert.match(pieces[0], /^bytes 0-1048575\/\d+$/);
    assert.equal(google.refused.length, 0, JSON.stringify(google.refused));
    const moved = await A.evaluate(() => window.__moved);
    const distinct = [...new Set(moved)];
    assert.ok(distinct.length >= 4, 'the progress moved piece by piece: ' + distinct.join(', '));
    for (let i = 1; i < distinct.length; i++) assert.ok(distinct[i] > distinct[i - 1], 'never backwards');
    await syncNow(B);
    assert.equal(await shaOf(B, big.key), big.sha, 'B holds the very same bytes');
    assert.deepEqual(errors, []);
  });

  /* One attachment that cannot go up never holds up the rest (js/sync.js, "ONE FILE NEVER HOLDS UP THE REST"): the file is skipped,
     the state stays "synced", the card carries a note with Google's sentence, and the file is tried again by itself 2 minutes after
     the first failure, then 4 minutes after the second (FILE_RETRY_FIRST_MS, doubling). A's clock is a fake one from here on (it
     still runs at its natural pace) so that those waits can be jumped over. */
  test('a large upload whose session address, or whose progress, the browser may not read is skipped: a note, no file, the rest syncs, and it goes up later', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await devices.A.ctx.clock.install();
    const attachmentsIn = () => google.names().filter((n) => n.startsWith('file-'));
    const startsSince = (from) => google.requests.slice(from).filter((r) => r.device === 'A' && r.op === 'resumable-start').length;
    // Waits until A's engine has tried the file again by itself (a new upload session) and its check has ended.
    const retried = async (from) => {
      for (let i = 0; i < 300 && !(startsSince(from) > 0 && !(await status(A)).busy); i++) await A.waitForTimeout(100);
      assert.ok(startsSince(from) > 0, 'the file was tried again by itself');
    };
    const note = (sentence) => `1 attached file could not be sent yet (“scan-2.tif”). ${sentence} Everything else is synced. The app tries again later by itself.`;
    const before = attachmentsIn();
    const [scan] = await attach(A, [['scan-2.tif', 5200000]]);
    await addProject(A, 'BETA', 'Beta, beside a file that cannot go up');

    // The session's address cannot be read: no session can be carried on, so none is used.
    google.hideLocation = true;
    let from = google.requests.length;
    await syncNow(A);
    let s = await status(A);
    assert.equal(s.state, 'synced', 'one file never stops the check');
    assert.equal(s.error, null);
    assert.deepEqual(s.files, [{ key: scan.key, direction: 'sending', message: SAYS.cannotResume }]);
    assert.equal(startsSince(from), 1, 'tried once in the check');
    assert.equal(google.requests.slice(from).filter((r) => r.op === 'resumable-put').length, 0, 'no piece was sent');
    assert.deepEqual(attachmentsIn(), before, 'no file under the attachment\'s name');
    await settings(A);
    assert.equal(await A.getAttribute('#sync-state', 'data-status'), 'synced', 'not an error state');
    assert.equal(await A.textContent('[data-sync-files="sending"]'), note(SAYS.cannotResume));
    // Everything else went: B receives the change, and lacks only the file.
    await syncNow(B);
    assert.equal((await status(B)).state, 'synced');
    assert.equal(await titleOf(B, 'BETA'), 'Beta, beside a file that cannot go up');
    assert.equal(await shaOf(B, scan.key), null);
    // A Sync Now does not send it again before its wait is over.
    from = google.requests.length;
    google.hideLocation = false;
    google.hideRange = true;
    await syncNow(A);
    assert.equal(startsSince(from), 0, 'waits its turn');
    assert.equal((await status(A)).files.length, 1);

    // Two minutes on, it is tried again by itself. Google's progress (the Range header) cannot be read: stopped at the first piece,
    // the session is never finished, so no file is made.
    from = google.requests.length;
    await devices.A.ctx.clock.fastForward('02:05');
    await retried(from);
    s = await status(A);
    assert.equal(s.state, 'synced');
    assert.deepEqual(s.files, [{ key: scan.key, direction: 'sending', message: SAYS.cannotResume }]);
    assert.equal(google.requests.slice(from).filter((r) => r.op === 'resumable-put').length, 1, 'stopped after the first piece');
    assert.deepEqual(attachmentsIn(), before, 'an unfinished session makes no file');
    await settings(A);
    assert.equal(await A.textContent('[data-sync-files="sending"]'), note(SAYS.cannotResume));

    // Once Google's headers can be read, the next try (four minutes after the second failure) sends it, and the note goes.
    google.hideRange = false;
    from = google.requests.length;
    await devices.A.ctx.clock.fastForward('02:05');
    await A.waitForTimeout(300);
    assert.equal(startsSince(from), 0, 'the second wait is twice as long');
    await devices.A.ctx.clock.fastForward('02:05');
    await retried(from);
    s = await status(A);
    assert.equal(s.state, 'synced');
    assert.deepEqual(s.files, [], 'the note is gone');
    assert.equal(startsSince(from), 1);
    assert.equal(attachmentsIn().length, before.length + 1, 'the file is in the folder, once');
    assert.deepEqual(twinsOf(google), []);
    await settings(A);
    assert.equal(await A.locator('[data-sync-files]').count(), 0);
    await syncNow(B);
    assert.equal(await shaOf(B, scan.key), scan.sha, 'B holds the very same bytes');
    assert.equal(google.refused.length, 0, JSON.stringify(google.refused));
    assert.deepEqual(errors, []);
  });

  test('the token runs out mid-session: "Reconnect to Sync", and Reconnect (a click, no Admin Mode) carries on where it stopped', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await admin(A, false);
    google.expireAll();
    await setTitle(A, 'ALPHA', 'Alpha, after the token ran out');
    await syncNow(A);
    assert.equal((await status(A)).state, 'needs-sign-in');
    assert.equal(await indicator(A), 'Reconnect to Sync');
    assert.equal(await A.evaluate(() => sessionStorage.getItem('cft-sync-gdrive-token')), null, 'a refused token is forgotten');
    const asks = google.asks.length;
    await clearToasts(A);
    await A.click('#sync-indicator');
    await waitToast(A);
    assert.equal(await lastToast(A), 'Reconnected to Google Drive.');
    assert.equal(google.asks.length, asks + 1);
    assert.equal(google.asks[google.asks.length - 1].login_hint, EMAIL, 'Google is offered the account signed in with before');
    assert.equal((await status(A)).state, 'synced');
    // B's token ran out too (one account): B says so at its next check and reconnects the same way.
    await syncNow(B);
    assert.equal((await status(B)).state, 'needs-sign-in');
    assert.equal(await titleOf(B, 'ALPHA'), 'Alpha, edited on the PC', 'nothing was received while signed out');
    await clearToasts(B);
    await B.click('#sync-indicator');
    await B.waitForFunction(() => [...document.querySelectorAll('#toasts .toast span:last-child')].some((t) => t.textContent === 'Reconnected to Google Drive.'));
    assert.equal(await titleOf(B, 'ALPHA'), 'Alpha, after the token ran out', 'the reconnect received what A sent meanwhile');
    // A reload of the tab keeps the token (this tab's session only): no window.
    const windows = google.asks.length;
    await A.reload();
    await waitForAppReady(A);
    await setTitle(A, 'ALPHA', 'Alpha, after a reload');
    await syncNow(A);
    assert.equal((await status(A)).state, 'synced');
    assert.equal(google.asks.length, windows, 'no new window after a reload');
    assert.deepEqual(errors, []);
  });

  test('Google asks to slow down, then answers: the request is repeated and the check succeeds; five refusals in a row are said plainly', async () => {
    const A = devices.A.page;
    await fast(A);
    google.fail('list', { status: 429, reason: 'rateLimitExceeded' }, 1);
    google.fail('list', { status: 403, reason: 'userRateLimitExceeded' }, 1);
    google.fail('list', { status: 503, reason: 'backendError' }, 1);
    const before = google.opCount('list');
    await syncNow(A);
    assert.equal((await status(A)).state, 'synced');
    assert.equal(google.opCount('list') - before, 4, 'three refusals, then the answer');
    google.fail('list', { status: 429, reason: 'rateLimitExceeded' }, 5);
    await syncNow(A);
    const s = await status(A);
    assert.equal(s.state, 'error');
    assert.equal(s.error.message, SAYS.rateLimited);
    await syncNow(A);
    assert.equal((await status(A)).state, 'synced');
    assert.deepEqual(errors, []);
  });

  test('the Drive is full: the sentence says so, nothing is lost, and the next check after space is freed sends', async () => {
    const A = devices.A.page; const B = devices.B.page;
    google.fail('multipart', { status: 403, reason: 'storageQuotaExceeded', message: 'The user\'s Drive storage quota has been exceeded.' }, 1);
    await setTitle(A, 'ALPHA', 'Alpha, written while the Drive was full');
    await syncNow(A);
    const s = await status(A);
    assert.equal(s.state, 'error');
    assert.equal(s.error.message, SAYS.storageFull);
    await settings(A);
    assert.equal(await A.textContent('#sync-state .sync-state-text'), `Sync stopped: ${SAYS.storageFull} It is tried again at the next check.`);
    await syncNow(A);
    assert.equal((await status(A)).state, 'synced');
    await syncNow(B);
    assert.equal(await titleOf(B, 'ALPHA'), 'Alpha, written while the Drive was full');
  });

  test('no network: offline, then the next check carries on', async () => {
    const A = devices.A.page;
    google.fail('list', { network: true }, 1);
    await syncNow(A);
    assert.equal((await status(A)).state, 'offline');
    await syncNow(A);
    assert.equal((await status(A)).state, 'synced');
  });

  test('a listing of several pages is read to its end; a listing Google marks incomplete is an error, never a shorter list', async () => {
    const A = devices.A.page; const B = devices.B.page;
    google.pageSize = 2;
    const n = google.files.size;
    assert.ok(n > 4, 'several pages: ' + n + ' files');
    const listed = await A.evaluate(() => window.__CFT_SYNC_GDRIVE__.adapter.list(''));
    assert.equal(listed.length, n);
    assert.ok(listed.every((f) => typeof f.size === 'number' && typeof f.ref === 'string'), 'sizes as numbers');
    assert.ok(google.requests.some((r) => r.op === 'list' && /pageToken=p2/.test(r.url)));
    await setTitle(A, 'ALPHA', 'Alpha, over many pages');
    await syncNow(A);
    await syncNow(B);
    assert.equal(await titleOf(B, 'ALPHA'), 'Alpha, over many pages');
    google.pageSize = 1000;
    google.incomplete = true;
    await syncNow(A);
    const s = await status(A);
    assert.equal(s.state, 'error');
    assert.equal(s.error.message, SAYS.incomplete);
    google.incomplete = false;
    await syncNow(A);
    assert.equal((await status(A)).state, 'synced');
  });

  test('two files with one name (Drive allows it) are both listed, and neither device is upset by them', async () => {
    const A = devices.A.page; const B = devices.B.page;
    const [id, f] = Array.from(google.files).find(([, x]) => x.name.startsWith('file-'));
    const twin = id + 'twin';
    google.files.set(twin, { name: f.name, parents: f.parents, bytes: Buffer.from(f.bytes) });
    const listed = await A.evaluate(() => window.__CFT_SYNC_GDRIVE__.adapter.list(''));
    assert.equal(listed.filter((x) => x.name === f.name).length, 2);
    await setTitle(A, 'ALPHA', 'Alpha, beside twins');
    await syncNow(A);
    assert.equal((await status(A)).state, 'synced');
    await syncNow(B);
    assert.equal((await status(B)).state, 'synced');
    assert.equal(await titleOf(B, 'ALPHA'), 'Alpha, beside twins');
  });

  test('no token, no client ID and no text from Google ever reaches the page as HTML, localStorage or the console', async () => {
    const pages = [devices.A.page, devices.B.page];
    assert.ok(google.issued.length > 3);
    for (const p of pages) {
      const html = await p.content();
      const local = await p.evaluate(() => JSON.stringify(Object.entries(localStorage)));
      for (const t of google.issued) {
        assert.ok(!html.includes(t), 'a token in the page');
        assert.ok(!local.includes(t), 'a token in localStorage');
      }
      assert.ok(!html.includes(HOSTILE), 'Google\'s words are never HTML');
      assert.equal(await p.evaluate(() => window.__pwned), undefined);
      const st = JSON.stringify(await status(p));
      for (const t of google.issued) assert.ok(!st.includes(t), 'a token in the status');
    }
    const logged = consoleLines.join('\n');
    for (const t of google.issued) assert.ok(!logged.includes(t), 'a token in the console');
    assert.ok(!logged.includes(CLIENT_ID), 'the client ID in the console');
    assert.ok(!logged.includes(HOSTILE), 'Google\'s words in the console');
  });

  test('turning sync off forgets the token on that device only and does not revoke it, so the other device keeps syncing', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await A.evaluate(() => Sync.turnOff());
    assert.equal(await A.evaluate(() => sessionStorage.getItem('cft-sync-gdrive-token')), null);
    assert.equal(google.revokes, 0);
    await syncNow(B);
    assert.equal((await status(B)).state, 'synced');
    assert.deepEqual(errors, []);
  });

  test('the service worker leaves a request to Google alone', async () => {
    const A = devices.A.page;
    await A.evaluate(async () => { await navigator.serviceWorker.ready; });
    if (!(await A.evaluate(() => !!navigator.serviceWorker.controller))) { await A.reload(); await waitForAppReady(A); }
    assert.equal(await A.evaluate(() => !!navigator.serviceWorker.controller), true, 'the page is controlled by the service worker');
    google.tokens.add('ya29.sw-probe');
    const [res] = await Promise.all([
      A.waitForResponse((r) => r.url().startsWith('https://www.googleapis.com/drive/v3/about')),
      A.evaluate(() => fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', { headers: { Authorization: 'Bearer ya29.sw-probe' } }).then((r) => r.status)),
    ]);
    assert.equal(res.fromServiceWorker(), false);
  });
});

/* ------------------------------------------------------------------ when the network and Google fail */

/* A second afternoon, with a fresh stand-in: two devices set up, then every way the connection can fail part-way. Before the
   adapter's limits and its memory of unfinished uploads, a large upload whose pieces were lost never ended, an upload interrupted
   by the sign-in running out began again from byte 0 after every Reconnect, and a late sign-in answer was kept. */
describe('device sync through Google Drive when the network and Google fail part-way', { skip }, () => {
  let browser; let srv; let google;
  const errors = [];
  const pages = {};

  async function device(label) {
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    await ctx.addInitScript(() => { window.__CFT_TEST_HOOKS__ = true; });
    await ctx.addInitScript(CHOOSE_GOOGLE);   // added with the folder connection (see device() above)
    await ctx.exposeFunction('__gsiAsk', (req) => google.ask(label, req));
    await ctx.route('https://accounts.google.com/**', (route) => route.fulfill({ status: 200, headers: { 'Content-Type': 'text/javascript' }, body: GSI_SCRIPT }));
    await ctx.route('https://www.googleapis.com/**', driveHandler(google, label));
    const page = await ctx.newPage();
    page.setDefaultTimeout(30000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + '/index.html');
    await waitForAppReady(page);
    await page.evaluate((id) => { UI.storage.setItem('admin-mode', '1'); UI.storage.setItem('sync-gdrive-client-id', id); App.route('settings'); }, CLIENT_ID);
    await fast(page);
    pages[label] = page;
    return page;
  }
  const fast = (page, more) => page.evaluate((m) => window.__CFT_SYNC_GDRIVE__.setTiming(Object.assign({ backoffBaseMs: 20, backoffJitterMs: 10, backoffMaxMs: 80, chunkBytes: 4 * 256 * 1024 }, m || {})), more || {});
  const status = (page) => page.evaluate(() => Sync.status());
  const syncNow = (page) => page.evaluate(() => Sync.syncNow());
  const setTitle = (page, code, title) => page.evaluate(([c, t]) => DB.run('UPDATE projects SET title = ? WHERE code = ?', [t, c]), [code, title]);
  const addProject = (page, code, title) => page.evaluate(([c, t]) => DB.run("INSERT INTO projects (code, title, status) VALUES (?, ?, 'Active')", [c, t]), [code, title]);
  const titleOf = (page, code) => page.evaluate((c) => { const r = DB.row('SELECT title FROM projects WHERE code = ?', [c]); return r ? r.title : null; }, code);
  const clearToasts = (page) => page.evaluate(() => { document.getElementById('toasts').innerHTML = ''; });
  const toasts = (page) => page.evaluate(() => [...document.querySelectorAll('#toasts .toast span:last-child')].map((t) => t.textContent));
  const token = (page) => page.evaluate(() => { const v = sessionStorage.getItem('cft-sync-gdrive-token'); return v ? JSON.parse(v).t : null; });
  async function clickSetUp(page) {
    await clearToasts(page);
    await page.click('#device-sync-card [data-act="sync-setup"]');
    await page.waitForFunction(() => document.querySelector('.modal') || document.querySelectorAll('#toasts .toast').length > 0, null, { timeout: 30000 });
  }
  // Clicks "Reconnect to Sync" as a person does and waits for the toast that answers it.
  async function reconnect(page) {
    await clearToasts(page);
    await page.click('#sync-indicator');
    await page.waitForFunction(() => document.querySelectorAll('#toasts .toast').length > 0, null, { timeout: 30000 });
    return (await toasts(page)).pop();
  }
  const attach = (page, name, size) => page.evaluate(async ([n, sz]) => {
    let pid = DB.row("SELECT id FROM projects WHERE code = 'ATT'");
    if (!pid) { DB.run("INSERT INTO projects (code, title, status) VALUES ('ATT', 'Attachments', 'Active')"); pid = DB.row("SELECT id FROM projects WHERE code = 'ATT'"); }
    const bytes = new Uint8Array(sz);
    for (let i = 0; i < sz; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(sz, i + 65536)));
    const key = `${pid.id}_${Date.now()}_${n}`;
    DB.run('INSERT INTO files (project_id, name, kind, path) VALUES (?,?,?,?)', [pid.id, n, 'upload', key]);
    await DB.saveUpload(key, new Blob([bytes], { type: 'image/tiff' }));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return { key, sha: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('') };
  }, [name, size]);
  const shaOf = (page, key) => page.evaluate(async (k) => {
    const b = await DB.getUpload(k);
    if (!b) return null;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await b.arrayBuffer()));
    return Array.from(digest, (x) => x.toString(16).padStart(2, '0')).join('');
  }, key);
  const twins = () => twinsOf(google);

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    google = createGoogle();
  });
  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  test('two devices set up; Drive names the account behind the sign-in (accountKey)', async () => {
    const P = await device('P');
    await addProject(P, 'OMEGA', 'Omega');
    await clickSetUp(P);
    await P.waitForSelector('#sync-setup-form');
    await P.fill('#sync-device-name', 'Office PC');
    await P.fill('#sync-pass', PASS);
    await P.fill('#sync-pass-again', PASS);
    await P.click('[data-act="sync-setup-save"]');
    await P.waitForFunction(() => Sync.status().enabled && Sync.status().state === 'synced' && !document.querySelector('.modal'));
    const T = await device('T');
    await clickSetUp(T);
    await T.waitForSelector('#sync-join-form');
    await T.fill('#sync-device-name', 'Lab Tablet');
    await T.fill('#sync-join-pass', PASS);
    await T.click('[data-act="sync-join-save"]');
    await T.waitForFunction(() => Sync.status().enabled && Sync.status().state === 'synced' && !document.querySelector('.modal'));
    assert.equal(await titleOf(T, 'OMEGA'), 'Omega');
    assert.equal(await P.evaluate(() => window.__CFT_SYNC_GDRIVE__.adapter.accountKey()), 'pid:pid-x');
    assert.equal(await P.evaluate(() => window.__CFT_SYNC_GDRIVE__.adapter.account()), EMAIL);
    assert.deepEqual(errors, []);
  });

  test('a piece lost on the way, the question then answered 503 and 429: the upload carries on in its one session; T receives it whole', async () => {
    const P = pages.P; const T = pages.T;
    const big = await attach(P, 'scan-a.tif', 6000000);
    google.fail('resumable-put', { network: true, skip: 2 }, 1);   // the third piece is lost
    google.fail('status', { status: 503, reason: 'backendError' }, 1);
    google.fail('status', { status: 429, reason: 'rateLimitExceeded' }, 1);
    const before = google.requests.length;
    await syncNow(P);
    assert.equal((await status(P)).state, 'synced');
    const mine = google.requests.slice(before);
    assert.equal(mine.filter((r) => r.op === 'resumable-start').length, 1, 'one session');
    assert.equal(mine.filter((r) => r.op === 'status').length, 3, 'asked where to carry on until Google answered');
    assert.equal(google.refused.length, 0, JSON.stringify(google.refused));
    await syncNow(T);
    assert.equal(await shaOf(T, big.key), big.sha);
    assert.deepEqual(errors, []);
  });

  test('the last piece stored but its answer lost: the question finds the file; the folder holds it once', async () => {
    const P = pages.P; const T = pages.T;
    const big = await attach(P, 'scan-b.tif', 5500000);   // six pieces of 1 MiB
    google.fail('resumable-put', { lostAnswer: true, skip: 5 }, 1);
    const files = google.files.size;
    await syncNow(P);
    assert.equal((await status(P)).state, 'synced');
    assert.deepEqual(twins(), [], 'no name twice');
    assert.ok(google.files.size >= files + 1);
    await syncNow(T);
    assert.equal(await shaOf(T, big.key), big.sha);
  });

  test('a small file stored but its answer lost: the check stops as offline; the next one takes the stored copy as sent, no second file', async () => {
    const P = pages.P; const T = pages.T;
    await setTitle(P, 'OMEGA', 'Omega, the answer was lost');
    google.fail('multipart', { lostAnswer: true }, 1);
    await syncNow(P);
    assert.equal((await status(P)).state, 'offline');
    const sent = google.opCount('multipart');
    await syncNow(P);
    assert.equal((await status(P)).state, 'synced');
    // The engine wrote down the copy's name and size before sending it, finds it in the folder at exactly that size, and takes it
    // as sent (an attachment would be re-sent and could then be held twice, at one size: the unit test shows the adapter's part).
    assert.deepEqual(twins(), [], 'no name twice');
    assert.equal(google.opCount('multipart'), sent, 'nothing sent again');
    await syncNow(T);
    assert.equal(await titleOf(T, 'OMEGA'), 'Omega, the answer was lost');
    assert.equal((await status(T)).state, 'synced');
    assert.deepEqual(errors, []);
  });

  test('Google busy on a download and a removal: repeated, and done; a removal whose answer was lost is done the next time', async () => {
    const P = pages.P; const T = pages.T;
    await setTitle(P, 'OMEGA', 'Omega, fetched after two refusals');
    await syncNow(P);
    google.fail('get', { status: 503, reason: 'backendError' }, 2);
    await syncNow(T);
    assert.equal((await status(T)).state, 'synced');
    assert.equal(await titleOf(T, 'OMEGA'), 'Omega, fetched after two refusals');
    const twin = 'twin' + crypto.randomBytes(4).toString('hex');
    google.files.set(twin, { name: 'stray-copy', parents: ['appDataFolder'], bytes: Buffer.from('x'), account: 'x' });
    google.fail('delete', { status: 500, reason: 'backendError' }, 1);
    await P.evaluate((id) => window.__CFT_SYNC_GDRIVE__.adapter.remove(id), twin);
    assert.equal(google.files.has(twin), false);
    const twin2 = twin + 'b';
    google.files.set(twin2, { name: 'stray-copy', parents: ['appDataFolder'], bytes: Buffer.from('x'), account: 'x' });
    google.fail('delete', { lostAnswer: true }, 1);
    const first = await P.evaluate((id) => window.__CFT_SYNC_GDRIVE__.adapter.remove(id).then(() => 'done', (e) => e.kind), twin2);
    assert.equal(first, 'offline');
    assert.equal(google.files.has(twin2), false, 'Google removed it; the answer was lost');
    assert.equal(await P.evaluate((id) => window.__CFT_SYNC_GDRIVE__.adapter.remove(id).then(() => 'done'), twin2), 'done', 'gone already counts as removed');
  });

  test('a download cut short is refused when its size is known; one sent on nowhere else is used as it comes', async () => {
    const P = pages.P;
    const [id, f] = Array.from(google.files).find(([, x]) => x.name.startsWith('snap-'));
    google.fail('get', { cut: 100 }, 1);
    const r = await P.evaluate(([ref, size]) => window.__CFT_SYNC_GDRIVE__.adapter.get(ref, { expectedSize: size }).then((b) => b.byteLength, (e) => [e.kind, e.code, e.message]), [id, f.bytes.length]);
    assert.deepEqual(r, ['other', 'short-download', 'A file from Google Drive arrived incomplete, so it was not used. Sync tries again at the next check.']);
    assert.equal(await P.evaluate(([ref, size]) => window.__CFT_SYNC_GDRIVE__.adapter.get(ref, { expectedSize: size }).then((b) => b.byteLength), [id, f.bytes.length]), f.bytes.length);
    google.fail('get', { lostAnswer: true }, 1);
    assert.equal(await P.evaluate((ref) => window.__CFT_SYNC_GDRIVE__.adapter.get(ref).then(() => 'got', (e) => e.kind), id), 'offline');
  });

  test('a listing whose answer never comes ends as offline, and the next check is whole', async () => {
    const P = pages.P;
    await fast(P, { requestTimeoutMs: 1500 });
    google.fail('list', { delayMs: 4000 }, 1);
    const t0 = Date.now();
    await syncNow(P);
    assert.ok(Date.now() - t0 < 3900, 'it did not wait for the answer');
    assert.equal((await status(P)).state, 'offline');
    await fast(P, { requestTimeoutMs: 60000 });
    await P.waitForTimeout(2600);   // the late answer is let go
    await syncNow(P);
    assert.equal((await status(P)).state, 'synced');
  });

  // Bytes made the same way in the page and here: 7,000,000 of them (seven pieces of 1 MiB), `seed` telling two copies apart.
  const made = (seed) => { const b = Buffer.alloc(7000000); for (let i = 0; i < b.length; i += 997) b[i] = (i * seed) & 255; return b; };
  const makeIn = (page, slot, seed) => page.evaluate(([k, sd]) => { const b = new Uint8Array(7000000); for (let i = 0; i < b.length; i += 997) b[i] = (i * sd) & 255; window[k] = b; }, [slot, seed]);
  const putIn = (page, slot, name, opts) => page.evaluate(([k, n, o]) => window.__CFT_SYNC_GDRIVE__.adapter.put(n, window[k], o).then((id) => ({ id }), (e) => ({ failed: e.kind + ':' + e.code })), [slot, name, opts || {}]);
  const uploadOps = (from) => google.requests.slice(from).filter((r) => r.device === 'P' && ['resumable-start', 'resumable-put', 'status'].includes(r.op));

  test('a large upload interrupted by the sign-in running out carries on after Reconnect, from where it stopped', async () => {
    const P = pages.P;
    await makeIn(P, '__big', 3);
    google.expireAtPiece = google.pieces + 3;            // the hour is over after the third piece
    let from = google.requests.length;
    assert.deepEqual(await putIn(P, '__big', 'file-resume-a'), { failed: 'auth:signed-out' });
    await syncNow(P);
    assert.equal((await status(P)).state, 'needs-sign-in');
    assert.equal(await reconnect(P), 'Reconnected to Google Drive.');
    let r = await putIn(P, '__big', 'file-resume-a');
    assert.ok(r.id, JSON.stringify(r));
    let ops = uploadOps(from);
    assert.equal(ops.filter((x) => x.op === 'resumable-start').length, 1, 'one session, carried on: ' + ops.map((x) => x.op + ' ' + (x.contentRange || '')).join(' | '));
    const refused = ops.findIndex((x) => x.op === 'resumable-put' && /^bytes 3145728-/.test(x.contentRange));
    assert.ok(refused > 0);
    assert.equal(ops[refused + 1].op, 'status', 'after Reconnect it asks Google how much it holds');
    assert.match(ops[refused + 2].contentRange, /^bytes 3145728-/, 'and carries on from the three pieces Google holds');
    assert.equal(ops.filter((x) => x.op === 'resumable-put' && /^bytes 0-/.test(x.contentRange)).length, 1, 'the first piece was sent once');
    assert.ok(made(3).equals(google.files.get(r.id).bytes), 'the very same bytes');

    // The same with an attachment sealed again in between (other bytes, the same name and size) and resumeByName: carried on
    // with the copy first begun, which is what is stored.
    await makeIn(P, '__first', 5);
    await makeIn(P, '__again', 7);
    google.expireAtPiece = google.pieces + 2;
    from = google.requests.length;
    assert.deepEqual(await putIn(P, '__first', 'file-resume-b', { resumeByName: true }), { failed: 'auth:signed-out' });
    await syncNow(P);
    assert.equal(await reconnect(P), 'Reconnected to Google Drive.');
    r = await putIn(P, '__again', 'file-resume-b', { resumeByName: true });
    assert.ok(r.id, JSON.stringify(r));
    ops = uploadOps(from);
    assert.equal(ops.filter((x) => x.op === 'resumable-start').length, 1);
    assert.ok(made(5).equals(google.files.get(r.id).bytes), 'one whole copy: the first');
    assert.equal(google.refused.length, 0, JSON.stringify(google.refused));
    assert.deepEqual(errors, []);
  });

  /* The engine seals an attachment again every time it sends it (a fresh random start), so its bytes differ from one check to the
     next; it puts an attachment with resumeByName, and the adapter then carries the interrupted upload on with the bytes it began
     with. Were the two sealings mixed (three pieces of one, four of the other), the file in the folder would not open anywhere. */
  test('an attachment interrupted by the sign-in running out carries on after Reconnect: one session, no piece twice, a file that opens', async () => {
    const P = pages.P; const T = pages.T;
    const attachmentsIn = () => Array.from(google.files).filter(([, f]) => f.name.startsWith('file-'));
    const before = new Set(attachmentsIn().map(([id]) => id));
    const sessions = google.sessions.size;
    const stored = google.pieces;
    const big = await attach(P, 'scan-c.tif', 7000000);
    google.expireAtPiece = google.pieces + 3;            // the hour is over after the third piece
    const from = google.requests.length;
    await syncNow(P);
    let s = await status(P);
    assert.equal(s.state, 'needs-sign-in');
    assert.deepEqual(s.files, [], 'a sign-in that ran out is not a file that failed');
    assert.equal(google.pieces - stored, 3, 'Google holds three pieces');
    assert.equal(await reconnect(P), 'Reconnected to Google Drive.');
    s = await status(P);
    assert.equal(s.state, 'synced');
    assert.deepEqual(s.files, []);
    const ops = uploadOps(from);
    const said = ops.map((x) => x.op + ' ' + (x.contentRange || '')).join(' | ');
    // One upload session, begun before the sign-in ran out and finished after Reconnect.
    assert.equal(ops.filter((x) => x.op === 'resumable-start').length, 1, 'one session, carried on: ' + said);
    assert.equal(google.sessions.size - sessions, 1, said);
    // No piece twice: Google stored each piece once (seven of 1 MiB), and the only piece sent twice is the one Google refused because
    // the sign-in had run out; after Reconnect the adapter asked Google how much it holds and carried on from there.
    const made = attachmentsIn().filter(([id]) => !before.has(id));
    assert.equal(made.length, 1, 'one new file in the folder');
    const [fileId, file] = made[0];
    const pieces = Math.ceil(file.bytes.length / (4 * PIECE));
    assert.equal(pieces, 7);
    assert.equal(google.pieces - stored, pieces, 'every piece stored once: ' + said);
    const ranges = ops.filter((x) => x.op === 'resumable-put').map((x) => x.contentRange);
    const refusedAt = ranges.findIndex((r) => r.startsWith('bytes 3145728-'));
    assert.equal(refusedAt, 3, said);
    assert.equal(ranges.filter((r) => r.startsWith('bytes 3145728-')).length, 2, 'the refused piece, sent again once');
    assert.equal(new Set(ranges).size, ranges.length - 1, 'no other piece sent twice: ' + said);
    assert.equal(ranges.length, pieces + 1, said);
    const refusedOp = ops.findIndex((x) => x.op === 'resumable-put' && x.contentRange.startsWith('bytes 3145728-'));
    assert.equal(ops[refusedOp + 1].op, 'status', 'after Reconnect it asks Google how much it holds: ' + said);
    assert.match(ops[refusedOp + 2].contentRange, /^bytes 3145728-/, said);
    const session = Array.from(google.sessions.values()).find((x) => x.fileId === fileId);
    assert.ok(session && session.chunks.length === pieces, 'the file is the pieces of that one session');
    assert.deepEqual(twins(), [], 'no name twice');
    // The other device downloads exactly the stored bytes, opens them, and holds the very same attachment.
    const fetched = google.requests.length;
    await syncNow(T);
    if ((await status(T)).state === 'needs-sign-in') await reconnect(T);
    assert.equal((await status(T)).state, 'synced');
    const gets = google.requests.slice(fetched).filter((r) => r.device === 'T' && r.op === 'get' && r.url.includes(encodeURIComponent(fileId)));
    assert.equal(gets.length, 1, 'T downloaded the stored file once');
    assert.ok(google.files.get(fileId).bytes.equals(file.bytes), 'the stored file was not changed');
    assert.equal(await shaOf(T, big.key), big.sha, 'it opened on T, and holds the very same bytes');
    assert.equal(google.refused.length, 0, JSON.stringify(google.refused));
    assert.deepEqual(errors, []);
  });

  test('Google\'s sign-in script answering twice keeps the first token; an answer after the wait is over is thrown away', async () => {
    const P = pages.P;
    google.expireAll();
    await syncNow(P);
    assert.equal((await status(P)).state, 'needs-sign-in');
    google.mode = 'twice';
    const n = google.issued.length;
    assert.equal(await reconnect(P), 'Reconnected to Google Drive.');
    assert.equal(google.issued.length, n + 2, 'Google answered twice');
    assert.equal(await token(P), google.issued[n], 'the first answer is the one kept');
    assert.equal((await status(P)).state, 'synced');

    google.expireAll();
    await syncNow(P);
    assert.equal((await status(P)).state, 'needs-sign-in');
    await fast(P, { signInTimeoutMs: 1500 });
    google.mode = 'late';
    google.lateMs = 3000;
    assert.equal(await reconnect(P), SAYS.notFinished);
    await P.waitForTimeout(2500);   // Google's answer arrives now, after the page stopped waiting
    assert.equal(google.issued.length, n + 3);
    assert.equal(await token(P), null, 'the late token is not kept');
    await syncNow(P);
    assert.equal((await status(P)).state, 'needs-sign-in');
    google.mode = 'grant';
    await fast(P, { signInTimeoutMs: 120000 });
    assert.equal(await reconnect(P), 'Reconnected to Google Drive.');
    assert.equal((await status(P)).state, 'synced');
    assert.deepEqual(errors, []);
  });

  /* Every piece after the first lost on the way, every question answered 308. Before the adapter's limits the upload never ended:
     the check never ended, the same piece went up about once a second, and Turn Off (which waited for the running check) never
     finished; only a reload of the tab stopped it. Now the upload ends within its limits (five tries at the place it reached), the
     file is skipped like any file that cannot go up (a note, never an error), the rest syncs, and Turn Off stops an upload that is
     still on its way at once (the engine's abort signal), without waiting for Google's answer. */
  test('a large upload that cannot get its pieces through ends within its limits, the rest syncs, and Turn Off stops an upload in progress at once', async () => {
    const P = pages.P; const T = pages.T;
    const attachmentsIn = () => google.names().filter((n) => n.startsWith('file-'));
    const before = attachmentsIn();
    google.dropPiecesFrom = 4 * 256 * 1024;   // the first piece arrives, every later one is lost
    const dropped = google.dropped;
    const stack = await attach(P, 'stack.tif', 9 * 1024 * 1024);
    await setTitle(P, 'OMEGA', 'Omega, beside a file whose pieces are lost');
    const t0 = Date.now();
    const ended = await P.evaluate(() => Promise.race([Sync.syncNow().then(() => 'ended'), new Promise((r) => setTimeout(() => r('still running'), 30000))]));
    const took = Date.now() - t0;
    google.dropPiecesFrom = undefined;
    assert.equal(ended, 'ended', 'the check ended');
    assert.ok(took < 15000, `the check took ${took} ms`);
    assert.equal(google.dropped - dropped, 5, 'five tries at the place the upload reached, then it stopped (and it is not tried again in the same check)');
    const keepsFailing = 'The connection keeps dropping the upload of a large file to Google Drive, so it was stopped before anything was stored. Sync tries again at the next check.';
    let s = await status(P);
    assert.equal(s.state, 'synced', 'one file never stops the check');
    assert.equal(s.error, null);
    assert.deepEqual(s.files, [{ key: stack.key, direction: 'sending', message: keepsFailing }]);
    assert.deepEqual(attachmentsIn(), before, 'no file under the attachment\'s name');
    await P.evaluate(() => App.route('settings'));
    assert.equal(await P.getAttribute('#sync-state', 'data-status'), 'synced');
    assert.equal(await P.textContent('[data-sync-files="sending"]'), `1 attached file could not be sent yet (“stack.tif”). ${keepsFailing} Everything else is synced. The app tries again later by itself.`);
    await syncNow(T);
    if ((await status(T)).state === 'needs-sign-in') await reconnect(T);   // the test before let every token run out
    assert.equal((await status(T)).state, 'synced');
    assert.equal(await titleOf(T, 'OMEGA'), 'Omega, beside a file whose pieces are lost', 'the change reached the other device');

    // Another large file, whose second piece Google takes 8 seconds to answer. Turn Off is pressed while that piece is on its way.
    const lateAnswers = google.lateAnswers;
    google.fail('resumable-put', { delayMs: 8000, skip: 1 }, 1);
    await attach(P, 'stack-2.tif', 9 * 1024 * 1024);
    const from = google.requests.length;
    await P.evaluate(() => { window.__checkDone = false; Sync.syncNow().then(() => { window.__checkDone = true; }); });
    const puts = () => google.requests.slice(from).filter((r) => r.device === 'P' && r.op === 'resumable-put').length;
    for (let i = 0; i < 200 && puts() < 2; i++) await P.waitForTimeout(50);
    assert.equal(puts(), 2, 'the second piece is on its way');
    await P.waitForTimeout(300);
    s = await status(P);
    assert.equal(s.busy, true);
    assert.equal(s.progress && s.progress.direction, 'sending', 'the upload is in progress');
    const t1 = Date.now();
    const off = await P.evaluate(() => Promise.race([Sync.turnOff().then((r) => (r && r.ok ? 'turned off' : 'refused')), new Promise((r) => setTimeout(() => r('still waiting'), 5000))]));
    const offTook = Date.now() - t1;
    assert.equal(off, 'turned off');
    assert.ok(offTook < 2000, `Turn Off took ${offTook} ms`);
    assert.equal(google.lateAnswers, lateAnswers, 'Google had not answered the piece yet: Turn Off did not wait for it');
    await P.waitForFunction(() => window.__checkDone === true, null, { timeout: 2000 });
    const after = google.requests.length;
    await P.waitForTimeout(1500);
    assert.equal(google.requests.slice(after).filter((r) => r.device === 'P').length, 0, 'nothing more was sent');
    s = await status(P);
    assert.equal(s.enabled, false);
    assert.equal(s.state, 'off');
    assert.equal(s.error, null);
    assert.deepEqual(s.files, []);
    assert.deepEqual(attachmentsIn(), before, 'neither file was made');
    assert.equal(google.refused.length, 0, JSON.stringify(google.refused));
    assert.deepEqual(errors, []);
  });
});
