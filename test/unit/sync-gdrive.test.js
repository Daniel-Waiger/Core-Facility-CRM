/* sync-gdrive.test.js — the Google Drive connection's pure parts (js/sync-gdrive.js), as tables, plus the few promises that can be
 * checked without a browser: what loading the file does (and does not do), the client ID rule, the service worker leaving other origins
 * alone, and the adapter against a fake fetch. The browser spec test/browser/sync-gdrive.spec.js is the end-to-end proof against a
 * stand-in of Google.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readSource, loadApp, REPO } = require('./helpers/load-module');

const SRC = readSource('sync-gdrive');

/* Loads js/sync-gdrive.js against a window of our own. Every browser tool that could reach the network is a trap that records its use. */
function load(win = {}) {
  const touched = [];
  const trap = (name) => new Proxy(function () {}, {
    apply() { touched.push(name); throw new Error(name + ' used'); },
    construct() { touched.push(name); throw new Error(name + ' used'); },
    get(_, k) { touched.push(name + '.' + String(k)); return undefined; },
  });
  const registered = [];
  const w = Object.assign({
    Sync: { registerAdapter: (a) => registered.push(a) },
    fetch: trap('fetch'), XMLHttpRequest: trap('XMLHttpRequest'), document: trap('document'), sessionStorage: trap('sessionStorage'),
  }, win);
  new Function('window', SRC)(w);
  return { w, registered, touched, G: w.__CFT_SYNC_GDRIVE__ };
}
const H = load({ __CFT_TEST_HOOKS__: true }).G;

describe('loading the file', () => {
  test('registers one adapter, Google Drive, and touches nothing that could reach the network', () => {
    const { registered, touched, w } = load();
    assert.equal(registered.length, 1);
    assert.equal(registered[0].id, 'gdrive');
    assert.equal(registered[0].label, 'Google Drive');
    for (const f of ['signIn', 'signOut', 'account', 'list', 'get', 'put', 'remove']) assert.equal(typeof registered[0][f], 'function', f);
    assert.deepEqual(touched, [], 'no fetch, no XMLHttpRequest, no document, no storage at load');
    assert.deepEqual(Object.keys(w).sort(), ['Sync', 'XMLHttpRequest', 'document', 'fetch', 'sessionStorage'], 'nothing attached to window');
  });

  test('registers nothing in the demo sandbox, and nothing beside a stand-in a test hands over', () => {
    assert.equal(load({ IS_DEMO: true }).registered.length, 0);
    assert.equal(load({ __CFT_TEST_HOOKS__: true, __CFT_SYNC_TEST_ADAPTER__: {} }).registered.length, 0);
    assert.equal(load({ __CFT_SYNC_TEST_ADAPTER__: {} }).registered.length, 1, 'the stand-in counts only under the test hooks');
  });

  test('the test helpers exist only under __CFT_TEST_HOOKS__ === true', () => {
    assert.equal(load().w.__CFT_SYNC_GDRIVE__, undefined);
    assert.equal(load({ __CFT_TEST_HOOKS__: 'true' }).w.__CFT_SYNC_GDRIVE__, undefined);
    assert.equal(typeof H.chunkAt, 'function');
  });

  test('the built-in client ID is empty, and the card counts only a saved one: the two must change together', () => {
    assert.equal(H.DEFAULT_CLIENT_ID, '', 'DEFAULT_CLIENT_ID has a value now: make googleClientIdSaved (js/views.js) count it too, then change this test');
    assert.match(readSource('views'), /function googleClientIdSaved\(\) \{\s*const v = global\.UI\.storage\.getItem\(GOOGLE_CLIENT_ID_KEY\);/);
    assert.equal(H.CLIENT_ID_KEY, 'sync-gdrive-client-id');
    assert.match(readSource('views'), /const GOOGLE_CLIENT_ID_KEY = 'sync-gdrive-client-id';/);
  });

  test('Google\'s script is loaded from Google and from nowhere else; no Google address is in the service worker\'s list', () => {
    assert.equal((SRC.match(/https:\/\/accounts\.google\.com\/gsi\/client/g) || []).length, 1);
    assert.doesNotMatch(fs.readFileSync(path.join(REPO, 'sw.js'), 'utf8'), /googleapis|accounts\.google|gsi\/client/i);
  });

  test('the token is never written to localStorage, the console or an error message', () => {
    const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(code, /console\./);
    assert.doesNotMatch(code, /localStorage/);
    for (const m of code.match(/(failure|fail)\([^)]*\)/g) || []) assert.doesNotMatch(m.replace(/'[^']*'/g, "''"), /token/i, m);
  });
});

describe('classifyFailure: what a failed request means', () => {
  const rows = [
    [{ network: true }, { kind: 'offline', code: 'offline', retry: false }],
    [{ status: 401, reasons: ['authError'] }, { kind: 'auth', code: 'signed-out', retry: false }],
    [{ status: 401 }, { kind: 'auth', code: 'signed-out', retry: false }],
    [{ status: 429 }, { kind: 'other', code: 'rate-limited', retry: true }],
    [{ status: 403, reasons: ['rateLimitExceeded'] }, { kind: 'other', code: 'rate-limited', retry: true }],
    [{ status: 403, reasons: ['userRateLimitExceeded'] }, { kind: 'other', code: 'rate-limited', retry: true }],
    [{ status: 403, reasons: ['RATE_LIMIT_EXCEEDED'] }, { kind: 'other', code: 'rate-limited', retry: true }],
    [{ status: 403, reasons: ['storageQuotaExceeded'] }, { kind: 'other', code: 'storage-full', retry: false }],
    [{ status: 403, reasons: ['insufficientPermissions'] }, { kind: 'auth', code: 'scope-lost', retry: false }],
    [{ status: 403, reasons: ['dailyLimitExceeded'] }, { kind: 'other', code: 'bad-request', retry: false }],
    [{ status: 403 }, { kind: 'other', code: 'bad-request', retry: false }],
    [{ status: 404, reasons: ['notFound'] }, { kind: 'other', code: 'not-found', retry: false }],
    [{ status: 400 }, { kind: 'other', code: 'bad-request', retry: false }],
    [{ status: 500 }, { kind: 'other', code: 'server-error', retry: true }],
    [{ status: 502 }, { kind: 'other', code: 'server-error', retry: true }],
    [{ status: 503, reasons: ['backendError'] }, { kind: 'other', code: 'server-error', retry: true }],
    [{}, { kind: 'other', code: 'bad-request', retry: false }],
  ];
  for (const [input, want] of rows) test(JSON.stringify(input), () => assert.deepEqual(H.classifyFailure(input), want));
});

describe('backoffDelay: the wait before a repeat', () => {
  const rows = [
    // attempt, random, Retry-After (ms), wait
    [1, 0, null, 1000], [1, 0.5, null, 1500], [1, 0.999, null, 1999],
    [2, 0.25, null, 2250], [3, 0, null, 4000], [4, 0, null, 8000], [5, 0, null, 16000], [6, 0, null, 32000], [9, 0.5, null, 32500],
    [1, 0, 5000, 5000], [1, 0, 500, 1000], [1, 0, 120000, 60000],
    [0, 0, null, 1000], [1, -1, null, 1000], [1, 2, null, 1000],
  ];
  for (const [attempt, random, ra, want] of rows) {
    test(`attempt ${attempt}, random ${random}, Retry-After ${ra} → ${want} ms`, () => assert.equal(H.backoffDelay(attempt, random, ra), want));
  }
  test('the five tries of one request wait under 20 seconds in all', () => {
    let total = 0;
    for (let a = 1; a < 5; a++) total += H.backoffDelay(a, 0.999, null);
    assert.ok(total < 20000, String(total));
  });
  test('Retry-After is read in seconds; a date form is not used', () => {
    assert.equal(H.retryAfterMs('120'), 120000);
    assert.equal(H.retryAfterMs(' 3 '), 3000);
    assert.equal(H.retryAfterMs('Wed, 21 Oct 2026 07:28:00 GMT'), null);
    assert.equal(H.retryAfterMs(null), null);
  });
});

describe('chunkAt and chunkRanges: the pieces of a resumable upload', () => {
  const MB8 = 32 * H.PIECE;
  const rows = [
    [20000000, MB8, ['bytes 0-8388607/20000000', 'bytes 8388608-16777215/20000000', 'bytes 16777216-19999999/20000000']],
    [2 * MB8, MB8, ['bytes 0-8388607/16777216', 'bytes 8388608-16777215/16777216']],
    [5000001, MB8, ['bytes 0-5000000/5000001']],
    [H.PIECE + 1, H.PIECE, ['bytes 0-262143/262145', 'bytes 262144-262144/262145']],
    [1, H.PIECE, ['bytes 0-0/1']],
  ];
  for (const [total, size, headers] of rows) {
    test(`${total} bytes in pieces of ${size}`, () => {
      const pieces = H.chunkRanges(total, size);
      assert.deepEqual(pieces.map((p) => p.header), headers);
      pieces.forEach((p, i) => {
        assert.equal(p.last, i === pieces.length - 1);
        if (!p.last) assert.equal((p.end - p.start + 1) % H.PIECE, 0, 'every piece but the last is a multiple of 256 KB');
      });
      assert.equal(pieces.reduce((n, p) => n + p.end - p.start + 1, 0), total, 'every byte once');
    });
  }
  test('carrying on from where Google says', () => {
    assert.deepEqual(H.chunkAt(8388608, 20000000, MB8), { start: 8388608, end: 16777215, header: 'bytes 8388608-16777215/20000000', last: false });
  });
  test('refuses a piece size Google would refuse, and an offset outside the file', () => {
    assert.throws(() => H.chunkAt(0, 1000, 1000));
    assert.throws(() => H.chunkAt(0, 1000, H.PIECE + 1));
    assert.throws(() => H.chunkAt(1000, 1000, H.PIECE));
    assert.throws(() => H.chunkAt(-1, 1000, H.PIECE));
    assert.throws(() => H.chunkAt(0, 0, H.PIECE));
  });
});

describe('parseRange: how much Google holds', () => {
  const rows = [['bytes=0-524287', 524288], ['bytes=0-0', 1], [null, 0], ['', 0], ['bytes=1-5', NaN], ['bytes 0-5', NaN], ['bytes=0-', NaN]];
  for (const [text, want] of rows) test(String(text), () => assert.ok(Object.is(H.parseRange(text), want), String(H.parseRange(text))));
});

describe('multipartBody: a small file in one request', () => {
  const B = 'cft-sync-0123456789abcdef';
  test('is laid out exactly as Google asks', () => {
    const body = H.multipartBody({ name: 'snap-1', parents: ['appDataFolder'] }, new Uint8Array([1, 2, 3]), B);
    const want = Buffer.concat([
      Buffer.from(`--${B}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{"name":"snap-1","parents":["appDataFolder"]}\r\n--${B}\r\nContent-Type: application/octet-stream\r\n\r\n`),
      Buffer.from([1, 2, 3]),
      Buffer.from(`\r\n--${B}--`),
    ]);
    assert.ok(Buffer.from(body).equals(want), Buffer.from(body).toString('latin1'));
  });
  test('an empty file', () => {
    const body = Buffer.from(H.multipartBody({ name: 'x', parents: ['appDataFolder'] }, new Uint8Array(0), B)).toString('latin1');
    assert.ok(body.endsWith(`application/octet-stream\r\n\r\n\r\n--${B}--`));
  });
  test('refuses a boundary that occurs in the file, in the description, or is not a plain word', () => {
    const inside = new Uint8Array(Buffer.concat([Buffer.from([9, 9]), Buffer.from(B), Buffer.from([9])]));
    assert.throws(() => H.multipartBody({ name: 'x', parents: ['appDataFolder'] }, inside, B));
    assert.throws(() => H.multipartBody({ name: B, parents: ['appDataFolder'] }, new Uint8Array(1), B));
    assert.throws(() => H.multipartBody({ name: 'x' }, new Uint8Array(1), 'short'));
    assert.throws(() => H.multipartBody({ name: 'x' }, new Uint8Array(1), 'has space in it 0123456789'));
  });
  test('containsBytes', () => {
    const hay = new Uint8Array([1, 2, 3, 1, 2, 4]);
    assert.equal(H.containsBytes(hay, new Uint8Array([2, 4])), true);
    assert.equal(H.containsBytes(hay, new Uint8Array([2, 5])), false);
    assert.equal(H.containsBytes(hay, new Uint8Array([4, 1])), false);
    assert.equal(H.containsBytes(new Uint8Array(1), new Uint8Array(2)), false);
  });
});

describe('readListPage: a page of a listing is whole or it is an error', () => {
  test('sizes come as strings and leave as numbers; the next page is named', () => {
    assert.deepEqual(H.readListPage({ files: [{ id: 'a1', name: 'snap-1', size: '42' }, { id: 'b2', name: 'key-1' }], nextPageToken: 'tok' }),
      { files: [{ name: 'snap-1', ref: 'a1', size: 42 }, { name: 'key-1', ref: 'b2', size: null }], next: 'tok' });
    assert.deepEqual(H.readListPage({ files: [] }), { files: [], next: null });
    assert.deepEqual(H.readListPage({}), { files: [], next: null }, 'no "files" is an empty page');
    assert.deepEqual(H.readListPage({ files: [], nextPageToken: '' }), { files: [], next: null });
  });
  const bad = [
    [null, 'malformed'], [[], 'malformed'], ['text', 'malformed'], [{ files: {} }, 'malformed'],
    [{ files: [{ name: 'x' }] }, 'malformed'], [{ files: [{ id: 'a', name: 7 }] }, 'malformed'], [{ files: [{ id: 'a', name: 'x', size: '-1' }] }, 'malformed'],
    [{ files: [{ id: 'a', name: 'x', size: 'big' }] }, 'malformed'], [{ files: [], nextPageToken: 5 }, 'malformed'],
    [{ files: [{ id: 'a', name: 'x', size: '1' }], incompleteSearch: true }, 'incomplete-listing'],
  ];
  for (const [body, code] of bad) {
    test(`${JSON.stringify(body)} → ${code}`, () => {
      assert.throws(() => H.readListPage(body), (e) => e.kind === 'other' && e.code === code && e.message === H.SAYS[code]);
    });
  }
});

describe('readGoogleError: Google\'s error body, capped', () => {
  test('reasons from errors[], details[] and status; the message cut to 300 characters', () => {
    const r = H.readGoogleError({ error: { message: 'x'.repeat(500), status: 'PERMISSION_DENIED', errors: [{ reason: 'rateLimitExceeded' }], details: [{ reason: 'RATE_LIMIT_EXCEEDED' }] } });
    assert.deepEqual(r.reasons, ['rateLimitExceeded', 'RATE_LIMIT_EXCEEDED', 'PERMISSION_DENIED']);
    assert.equal(r.message.length, 300);
    assert.deepEqual(H.readGoogleError(null), { reasons: [], message: '' });
    assert.deepEqual(H.readGoogleError({ error: 'text' }), { reasons: [], message: '' });
  });
});

describe('the Google Client ID: one rule, used by the card\'s Save and by the connection', () => {
  const { Views } = loadApp(['consts', 'db', 'ui', 'views']);
  const ok = ['123456789012-abcdefghijklmnop.apps.googleusercontent.com', '  1-a_b.apps.googleusercontent.com  ', 'x.apps.googleusercontent.com'];
  const bad = [
    ['', 'Type the Google Client ID.'], ['   ', 'Type the Google Client ID.'], [null, 'Type the Google Client ID.'],
    ['123 456.apps.googleusercontent.com', 'A Google Client ID has no spaces in it.'],
    ['a\t.apps.googleusercontent.com', 'A Google Client ID has no spaces in it.'],
    ['123456789012-abc', 'A Google Client ID ends with .apps.googleusercontent.com — copy the whole of it from Google Cloud Console.'],
    ['.apps.googleusercontent.com', 'A Google Client ID ends with .apps.googleusercontent.com — copy the whole of it from Google Cloud Console.'],
    ['a.apps.googleusercontent.com.evil', 'A Google Client ID ends with .apps.googleusercontent.com — copy the whole of it from Google Cloud Console.'],
    ['<b>.apps.googleusercontent.com', 'A Google Client ID is made of letters, digits and dashes before .apps.googleusercontent.com.'],
    ['a&b=c.apps.googleusercontent.com', 'A Google Client ID is made of letters, digits and dashes before .apps.googleusercontent.com.'],
    ['a​.apps.googleusercontent.com', 'A Google Client ID is made of letters, digits and dashes before .apps.googleusercontent.com.'],
    ['x'.repeat(200) + '.apps.googleusercontent.com', 'That is too long to be a Google Client ID.'],
  ];
  for (const v of ok) test(`accepts ${JSON.stringify(v)}`, () => assert.equal(Views.googleClientIdProblem(v), null));
  for (const [v, said] of bad) test(`refuses ${JSON.stringify(v)}`, () => assert.equal(Views.googleClientIdProblem(v), said));

  test('the Save calls the rule, needs Admin Mode first, and stores the trimmed text', () => {
    const app = readSource('app');
    const m = /function saveGoogleClientId\(\) \{([\s\S]*?)\n  \}/.exec(app);
    assert.ok(m);
    const body = m[1];
    assert.ok(body.indexOf("requireAdmin('change the Google Client ID')") < body.indexOf('Views.googleClientIdProblem(el.value)'));
    assert.match(body, /if \(problem\) \{[^}]*return; \}/);
    assert.match(body, /UI\.storage\.setItem\(Views\.GOOGLE_CLIENT_ID_KEY, el\.value\.trim\(\)\)/);
  });

  test('the connection treats a stored value that fails the rule as no client ID', async () => {
    const store = { 'sync-gdrive-client-id': 'not a client id' };
    const { registered } = load({ UI: { storage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } } }, Views, sessionStorage: null });
    await assert.rejects(registered[0].signIn({ interactive: true }), (e) => e.kind === 'other' && e.code === 'no-client-id' && e.message === H.SAYS['no-client-id']);
  });
});

describe('the service worker leaves other origins alone', () => {
  function runWorker() {
    const listeners = {};
    const self = { location: { origin: 'https://facility.github.io' }, addEventListener: (t, fn) => { listeners[t] = fn; }, skipWaiting() {}, clients: { claim() {} } };
    const caches = { match: async () => null, open: async () => ({ put() {}, addAll: async () => {} }), keys: async () => [] };
    new Function('self', 'caches', 'fetch', fs.readFileSync(path.join(REPO, 'sw.js'), 'utf8'))(self, caches, () => Promise.reject(new Error('no network')));
    return (url, method = 'GET', mode = 'cors') => {
      let handled = false;
      listeners.fetch({ request: { url, method, mode }, respondWith: () => { handled = true; } });
      return handled;
    };
  }
  test('Google\'s requests pass by; the app\'s own files are still served', () => {
    const handles = runWorker();
    assert.equal(handles('https://accounts.google.com/gsi/client', 'GET', 'no-cors'), false);
    assert.equal(handles('https://www.googleapis.com/drive/v3/files?spaces=appDataFolder'), false);
    assert.equal(handles('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', 'POST'), false);
    assert.equal(handles('https://facility.github.io/js/app.js?v=1.16.3'), true);
    assert.equal(handles('https://facility.github.io/index.html', 'GET', 'navigate'), true);
  });
});

/* The adapter itself against a fake fetch (no browser): what a sign-in without a window does, a 401, pages, a removal of a file
   that is gone. Every request it makes is written down. */
describe('the adapter against a fake Drive', () => {
  const CLIENT = '1-a.apps.googleusercontent.com';
  function rig({ token = 'tok-1', life = 3600 * 1000, answers = [] } = {}) {
    const session = new Map();
    if (token) session.set('cft-sync-gdrive-token', JSON.stringify({ t: token, e: Date.now() + life, c: CLIENT }));
    const store = { 'sync-gdrive-client-id': CLIENT };
    const sent = [];
    const queue = answers.slice();
    const fetch = async (url, init) => {
      sent.push({ url, method: init.method, auth: init.headers && init.headers.Authorization });
      const a = queue.shift();
      if (!a) throw new Error('no answer queued for ' + url);
      if (a.network) throw new TypeError('Failed to fetch');
      return { status: a.status, headers: { get: (n) => (a.headers || {})[n] || null }, json: async () => a.body, body: null, arrayBuffer: async () => new Uint8Array(a.bytes || []).buffer };
    };
    const { Views } = loadApp(['consts', 'db', 'ui', 'views']);
    const w = load({
      UI: { storage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } } }, Views,
      sessionStorage: { getItem: (k) => session.get(k) || null, setItem: (k, v) => session.set(k, v), removeItem: (k) => session.delete(k) },
      fetch, setTimeout, clearTimeout, AbortController,
    });
    return { a: w.registered[0], sent, session, queue };
  }

  test('a sign-in without a window succeeds with a token held in this tab\'s session, and fails as "auth" without one', async () => {
    await rig().a.signIn({ interactive: false });
    const none = rig({ token: null });
    await assert.rejects(none.a.signIn({ interactive: false }), (e) => e.kind === 'auth' && e.message === H.SAYS['signed-out']);
    const dying = rig({ life: 30 * 1000 });
    await assert.rejects(dying.a.signIn({ interactive: false }), (e) => e.kind === 'auth', 'a token with less than a minute left is not used');
    assert.equal(dying.session.size, 0, 'and it is forgotten');
  });

  test('every page of a listing is read; the token is sent in the header and nowhere in the address', async () => {
    const r = rig({ answers: [
      { status: 200, body: { files: [{ id: 'a', name: 'snap-1', size: '10' }], nextPageToken: 'n1' } },
      { status: 200, body: { files: [{ id: 'b', name: 'snap-1', size: '10' }] } },
    ] });
    assert.deepEqual(await r.a.list(''), [{ name: 'snap-1', ref: 'a', size: 10 }, { name: 'snap-1', ref: 'b', size: 10 }]);
    assert.equal(r.sent.length, 2);
    assert.match(r.sent[0].url, /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\?spaces=appDataFolder&pageSize=1000&fields=/);
    assert.match(r.sent[1].url, /&pageToken=n1$/);
    for (const s of r.sent) { assert.equal(s.auth, 'Bearer tok-1'); assert.ok(!s.url.includes('tok-1')); }
  });

  test('a page that points back to an earlier one is an error, not an endless listing', async () => {
    const r = rig({ answers: [
      { status: 200, body: { files: [], nextPageToken: 'n1' } },
      { status: 200, body: { files: [], nextPageToken: 'n1' } },
    ] });
    await assert.rejects(r.a.list(''), (e) => e.code === 'malformed');
  });

  test('a 401 forgets the token and is "auth"; the next sign-in without a window then fails', async () => {
    const r = rig({ answers: [{ status: 401, body: { error: { code: 401, errors: [{ reason: 'authError' }] } } }] });
    await assert.rejects(r.a.list(''), (e) => e.kind === 'auth' && e.message === H.SAYS['signed-out']);
    assert.equal(r.session.size, 0);
    await assert.rejects(r.a.signIn({ interactive: false }), (e) => e.kind === 'auth');
  });

  test('no network is "offline"; a removal of a file that is already gone is done', async () => {
    const r = rig({ answers: [{ network: true }, { status: 404, body: { error: { code: 404 } } }, { status: 204 }] });
    await assert.rejects(r.a.list(''), (e) => e.kind === 'offline' && e.message === H.SAYS.offline);
    await r.a.remove('gone1');
    await r.a.remove('there1');
    assert.deepEqual(r.sent.slice(1).map((s) => s.method + ' ' + s.url), ['DELETE https://www.googleapis.com/drive/v3/files/gone1', 'DELETE https://www.googleapis.com/drive/v3/files/there1']);
  });

  test('a file named in a way Drive never names files is refused before anything is sent', async () => {
    const r = rig();
    await assert.rejects(r.a.get('../about'), (e) => e.kind === 'other');
    await assert.rejects(r.a.remove('a/b'), (e) => e.kind === 'other');
    assert.equal(r.sent.length, 0);
  });

  test('account() asks Drive once per token and answers null on any failure, never failing', async () => {
    const r = rig({ answers: [{ status: 403, body: { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } } }] });
    assert.equal(await r.a.account(), null);
    assert.equal(await r.a.account(), null);
    assert.equal(r.sent.length, 1, 'asked once');
    const ok = rig({ answers: [{ status: 200, body: { user: { emailAddress: 'a@b.org', displayName: 'A' } } }] });
    assert.equal(await ok.a.account(), 'a@b.org');
    assert.equal(await ok.a.account(), 'a@b.org');
    assert.equal(ok.sent.length, 1);
  });

  test('signOut forgets the token here and asks Google for nothing (no revoke)', async () => {
    const r = rig();
    await r.a.signOut();
    assert.equal(r.session.size, 0);
    assert.equal(r.sent.length, 0);
  });
});
