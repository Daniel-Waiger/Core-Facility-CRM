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
  };

  g.ask = (device, req) => {
    if (req && req.revoke) { g.revokes += 1; return {}; }
    g.asks.push(Object.assign({ device }, req));
    const token = () => { const t = 'ya29.test-' + crypto.randomBytes(12).toString('hex'); g.tokens.add(t); g.issued.push(t); return t; };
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
    const refuse = (why) => { g.refused.push({ op, why }); return json(400, JSON.parse(errorBody(400, 'badRequest', 'Bad Request: ' + why))); };
    const body = req.postDataBuffer() || Buffer.alloc(0);
    const createFile = (meta, bytes) => { const id = 'f' + (g.next++) + 'X' + crypto.randomBytes(4).toString('hex'); g.files.set(id, { name: meta.name, parents: meta.parents, bytes: Buffer.from(bytes) }); return id; };
    switch (op) {
      case 'list': {
        if (url.searchParams.get('spaces') !== 'appDataFolder') return refuse('not the app folder');
        const fields = url.searchParams.get('fields') || '';
        if (!fields.includes('nextPageToken') || !fields.includes('files(id,name,size)')) return refuse('fields');
        const size = Math.min(Number(url.searchParams.get('pageSize')) || 100, g.pageSize);
        const all = Array.from(g.files, ([id, f]) => ({ id, name: f.name, size: String(f.bytes.length) }));
        const from = Number((url.searchParams.get('pageToken') || 'p0').slice(1));
        const page = all.slice(from, from + size);
        const out = { files: page };
        if (from + size < all.length) out.nextPageToken = 'p' + (from + size);
        if (g.incomplete) out.incompleteSearch = true;
        return json(200, out);
      }
      case 'about':
        if (g.aboutStatus !== 200) return json(g.aboutStatus, JSON.parse(errorBody(g.aboutStatus, 'insufficientPermissions', 'Insufficient Permission')));
        return json(200, { user: { emailAddress: EMAIL, displayName: 'Facility Manager' } });
      case 'get': {
        if (url.searchParams.get('alt') !== 'media') return refuse('alt=media');
        const f = g.files.get(decodeURIComponent(url.pathname.split('/').pop()));
        if (!f) return json(404, JSON.parse(errorBody(404, 'notFound', 'File not found')));
        return route.fulfill({ status: 200, headers: Object.assign({}, cors, { 'Content-Type': 'application/octet-stream' }), body: f.bytes });
      }
      case 'delete': {
        const id = decodeURIComponent(url.pathname.split('/').pop());
        if (!g.files.has(id)) return json(404, JSON.parse(errorBody(404, 'notFound', 'File not found')));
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
    assert.deepEqual(await A.evaluate(() => Sync.adapters()), [{ id: 'gdrive', label: 'Google Drive' }]);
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
    assert.deepEqual(off, { box: true, save: { disabled: true, title: hint('change the Google client ID') }, setup: { disabled: true, title: hint('set up or join device sync') } });
    // A Save switched back on from the page does nothing.
    await A.evaluate((id) => { const b = document.getElementById('sync-gdrive-client-id'); b.disabled = false; b.value = id; const s = document.querySelector('[data-act="sync-gdrive-client-save"]'); s.disabled = false; s.click(); }, CLIENT_ID);
    assert.equal(await lastToast(A), hint('change the Google client ID'));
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

  test('a large upload whose session address, or whose progress, the browser may not read is stopped and leaves no file', async () => {
    const A = devices.A.page;
    await attach(A, [['scan-2.tif', 5200000]]);
    const files = google.files.size;
    google.hideLocation = true;
    await syncNow(A);
    let s = await status(A);
    assert.equal(s.state, 'error');
    assert.equal(s.error.message, SAYS.cannotResume);
    assert.equal(google.files.size, files, 'no file was made');
    google.hideLocation = false;
    google.hideRange = true;
    await syncNow(A);
    s = await status(A);
    assert.equal(s.state, 'error');
    assert.equal(s.error.message, SAYS.cannotResume);
    assert.equal(google.files.size, files, 'an unfinished session makes no file');
    await settings(A);
    assert.equal(await A.textContent('#sync-state .sync-state-text'), `Sync stopped: ${SAYS.cannotResume} It is tried again at the next check.`);
    google.hideRange = false;
    await syncNow(A);
    assert.equal((await status(A)).state, 'synced');
    assert.equal(google.refused.length, 0);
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
    assert.equal(await lastToast(A), 'Reconnected to the cloud storage.');
    assert.equal(google.asks.length, asks + 1);
    assert.equal(google.asks[google.asks.length - 1].login_hint, EMAIL, 'Google is offered the account signed in with before');
    assert.equal((await status(A)).state, 'synced');
    // B's token ran out too (one account): B says so at its next check and reconnects the same way.
    await syncNow(B);
    assert.equal((await status(B)).state, 'needs-sign-in');
    assert.equal(await titleOf(B, 'ALPHA'), 'Alpha, edited on the PC', 'nothing was received while signed out');
    await clearToasts(B);
    await B.click('#sync-indicator');
    await B.waitForFunction(() => [...document.querySelectorAll('#toasts .toast span:last-child')].some((t) => t.textContent === 'Reconnected to the cloud storage.'));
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
