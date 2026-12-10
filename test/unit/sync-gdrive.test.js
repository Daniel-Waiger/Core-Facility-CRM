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
    for (const f of ['signIn', 'signOut', 'account', 'accountKey', 'list', 'get', 'put', 'remove']) assert.equal(typeof registered[0][f], 'function', f);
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
  test('without Retry-After, the five tries of one request wait under 20 seconds in all', () => {
    let total = 0;
    for (let a = 1; a < 5; a++) total += H.backoffDelay(a, 0.999, null);
    assert.ok(total < 20000, String(total));
  });
  test('with Retry-After each wait can be a minute, so the waits of one request are capped at 2 minutes together (retryWait)', () => {
    assert.equal(H.timing().callWaitMaxMs, 120000);
    let waited = 0; let tries = 1;
    for (let a = 1; a < H.LIMITS.MAX_TRIES; a++) {
      const w = H.retryWait(a, 0.999, 60000, waited);
      if (w === null) break;
      waited += w; tries++;
    }
    assert.equal(waited, 120000, 'two waits of a minute');
    assert.equal(tries, 3, 'the third repeat does not fit');
    // Without Retry-After every wait fits.
    let plain = 0;
    for (let a = 1; a < H.LIMITS.MAX_TRIES; a++) { const w = H.retryWait(a, 0.999, null, plain); assert.notEqual(w, null); plain += w; }
    assert.equal(H.retryWait(1, 0, null, 119001), null, 'a wait that would pass the cap is not waited');
    assert.equal(H.retryWait(1, 0, null, 119000), 1000, 'one that just fits is');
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

describe('uploadVerdict and downloadProblem: the limits of a large upload, and a download that is not the file', () => {
  const base = { failsHere: 0, failsAll: 0, requests: 1, pieces: 10, waitedMs: 0, nextWaitMs: 1000, elapsedMs: 0 };
  const rows = [
    [{}, 'go'],
    [{ failsHere: 4 }, 'go'], [{ failsHere: 5 }, 'upload-keeps-failing'],
    [{ failsAll: 19 }, 'go'], [{ failsAll: 20 }, 'upload-keeps-failing'],
    [{ requests: 59 }, 'go'], [{ requests: 60 }, 'upload-keeps-failing'],                  // two per piece and 40 more
    [{ waitedMs: 299000, nextWaitMs: 1000 }, 'go'], [{ waitedMs: 299001, nextWaitMs: 1000 }, 'upload-keeps-failing'],
    [{ elapsedMs: 2 * 3600 * 1000 - 1 }, 'go'], [{ elapsedMs: 2 * 3600 * 1000 }, 'upload-too-long'],
    [{ elapsedMs: 2 * 3600 * 1000, failsHere: 9 }, 'upload-too-long'],
  ];
  for (const [o, want] of rows) test(`${JSON.stringify(o)} → ${want}`, () => assert.equal(H.uploadVerdict(Object.assign({}, base, o)), want));
  test('the limits, by name', () => {
    assert.deepEqual(Object.assign({}, H.LIMITS), { UPLOAD_FAILS_HERE: 5, UPLOAD_FAILS_ALL: 20, UPLOAD_EXTRA_REQUESTS: 40, RESUME_KEEP: 16, MAX_TRIES: 5 });
    const t = H.timing();
    assert.equal(t.uploadWaitMaxMs, 5 * 60 * 1000);
    assert.equal(t.uploadMaxMs, 2 * 60 * 60 * 1000);
  });
  const dl = [
    [{ got: 5 }, null],
    [{ got: 5, expectedSize: 5 }, null],
    [{ got: 4, expectedSize: 5 }, 'short-download'],
    [{ got: 6, expectedSize: 5 }, 'short-download'],
    [{ got: 0, expectedSize: 0 }, null],
    [{ got: 5, expectedSize: null }, null],
    [{ got: 5, redirected: true, url: 'https://hotel.example/login' }, 'not-from-drive'],
    [{ got: 5, redirected: true, url: 'https://www.googleapis.com.evil.example/x' }, 'not-from-drive'],
    [{ got: 5, redirected: true, url: 'https://www.googleapis.com/drive/v3/files/a?alt=media' }, null],
    [{ got: 5, redirected: true, url: 'https://doc-0s-1a-docs.googleusercontent.com/x' }, null],
    [{ got: 5, redirected: false, url: 'https://hotel.example/login' }, null],
    [{ got: 5, contentType: 'text/html; charset=utf-8' }, 'not-from-drive'],
    [{ got: 5, contentType: 'application/octet-stream' }, null],
  ];
  for (const [o, want] of dl) test(`download ${JSON.stringify(o)} → ${want}`, () => assert.equal(H.downloadProblem(o), want));
});

/* A fake Google that fails the way real networks do. Drive's API (fetch) and the pieces of a resumable upload (XMLHttpRequest)
   follow Google's documented protocol (session start: 200 + Location; a piece: 308 + Range while bytes are missing, 200 + the file
   at the last byte; the question "how much do you hold?": an empty PUT with Content-Range "bytes * /total"). Failures are queued
   per kind of request ('list', 'get', 'delete', 'about', 'start', 'multipart', 'piece', 'status'):
     { network }      no answer at all (the request never reached Google)
     { lostAnswer }   Google did the work (stored the piece, made the file) but its answer was lost on the way back
     { status, reason, retryAfter }   an error answer
     { stallBody }    (fetch) the status line and headers arrive, the text never does: reading it waits until the request is aborted
     { noAnswer }     (fetch) nothing arrives until the request is aborted
     { cut: n }       (get) only the first n bytes arrive, then the transfer ends as if complete
     { redirect: u }  (get) the browser was sent on to u, which answers a web page
   `tokens` (token -> expiry by Date.now) makes Drive check tokens as Google does (401 for an unknown or expired one);
   `sessionNeedsAuth: false` lets the pieces of an upload in whatever token they carry (Google's documentation shows them sent
   without one); `accounts(token)` says which account a token belongs to (Drive's "about" answer). */
function fakeGoogle({ tokens = null, sessionNeedsAuth = true, onPiece = null, accounts = null } = {}) {
  const g = { sessions: new Map(), files: new Map(), next: 1, xhrs: 0, pieces: 0, statusQueries: 0, starts: 0, requests: [], failures: [], pieceAuth: [] };
  g.fail = (op, spec, times = 1) => g.failures.push(Object.assign({ op, times }, spec));
  const take = (op) => { const f = g.failures.find((x) => x.op === op && x.times > 0); if (f) f.times -= 1; return f || null; };
  const bearer = (h) => { const m = /^Bearer (\S+)$/.exec((h && (h.Authorization || h.authorization)) || ''); return m ? m[1] : null; };
  const tokenOk = (t) => !!t && (!tokens || (typeof tokens.get(t) === 'number' && tokens.get(t) > Date.now()));
  const errorText = (status, reason) => JSON.stringify({ error: { code: status, message: reason, errors: [{ reason }] } });
  const res = (status, { body = null, headers = {}, bytes = null, signal, stallBody = false, url = '', redirected = false } = {}) => {
    const waitAbort = () => new Promise((_, reject) => {
      if (!signal) return;
      if (signal.aborted) { reject(new DOMException('aborted', 'AbortError')); return; }
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
    const json = stallBody ? waitAbort : async () => { if (body === null) throw new SyntaxError('not JSON'); return body; };
    let stream = null;
    if (bytes) {
      let at = 0;
      stream = { getReader: () => ({
        read: async () => { if (at >= bytes.length) return { done: true }; const v = bytes.subarray(at, at + 65536); at += v.length; return { done: false, value: v }; },
        cancel() { at = bytes.length; },
      }) };
    }
    return { status, headers: { get: (n) => headers[n] || null }, json, body: stream, url, redirected, arrayBuffer: async () => (bytes || new Uint8Array(0)).slice().buffer };
  };
  g.fetch = async (url, init) => {
    const u = new URL(url);
    const signal = init.signal;
    let op = 'unknown';
    if (u.pathname === '/drive/v3/files' && init.method === 'GET') op = 'list';
    else if (u.pathname === '/drive/v3/about') op = 'about';
    else if (/^\/drive\/v3\/files\/[^/]+$/.test(u.pathname)) op = init.method === 'DELETE' ? 'delete' : 'get';
    else if (u.pathname === '/upload/drive/v3/files' && init.method === 'POST' && u.searchParams.get('uploadType') === 'resumable') op = 'start';
    g.requests.push({ op, url, method: init.method });
    const f = take(op);
    if (f && f.network) throw new TypeError('Failed to fetch');
    if (f && f.noAnswer) return new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); });
    if (f && f.stallBody) return res(200, { signal, stallBody: true });
    if (f && f.status) return res(f.status, { body: JSON.parse(errorText(f.status, f.reason || 'x')), headers: f.retryAfter ? { 'Retry-After': String(f.retryAfter) } : {}, signal });
    const tok = bearer(init.headers);
    if (!tokenOk(tok)) return res(401, { body: JSON.parse(errorText(401, 'authError')), signal });
    const acct = accounts ? accounts(tok) : { permissionId: 'PID-A', emailAddress: 'A@B.org' };
    switch (op) {
      case 'list': {
        const files = Array.from(g.files, ([id, x]) => ({ id, name: x.name, size: String(x.bytes.length) }));
        const pageSize = g.pageSize || 1000;
        const from = Number((u.searchParams.get('pageToken') || 'p0').slice(1));
        const out = { files: files.slice(from, from + pageSize) };
        if (from + pageSize < files.length) out.nextPageToken = 'p' + (from + pageSize);
        return res(200, { body: out, signal });
      }
      case 'about': return res(200, { body: { user: Object.assign({ displayName: 'A' }, acct) }, signal });
      case 'get': {
        const file = g.files.get(u.pathname.split('/').pop());
        if (!file) return res(404, { body: JSON.parse(errorText(404, 'notFound')), signal });
        if (f && f.redirect) return res(200, { bytes: new Uint8Array(64), signal, url: f.redirect, redirected: true, headers: { 'Content-Type': 'text/html' } });
        return res(200, { bytes: f && f.cut !== undefined ? file.bytes.subarray(0, f.cut) : file.bytes, signal, url, headers: { 'Content-Type': 'application/octet-stream' } });
      }
      case 'delete': {
        const id = u.pathname.split('/').pop();
        if (!g.files.has(id)) return res(404, { body: JSON.parse(errorText(404, 'notFound')), signal });
        g.files.delete(id);
        return res(204, { signal });
      }
      case 'start': {
        g.starts += 1;
        const sid = 's' + g.starts;
        g.sessions.set(sid, { total: Number(init.headers['X-Upload-Content-Length']), got: 0, fileId: null, name: JSON.parse(init.body).name, chunks: [] });
        return res(200, { headers: { Location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id&upload_id=${sid}` }, signal });
      }
      default: throw new Error('unexpected fetch ' + init.method + ' ' + url);
    }
  };
  // Answers one XMLHttpRequest; `lost` is set when Google did the work but its answer must not arrive.
  g.answer = (method, url, headers, body) => {
    g.xhrs += 1;
    const u = new URL(url);
    if (u.pathname === '/upload/drive/v3/files' && u.searchParams.get('uploadType') === 'multipart') {
      g.requests.push({ op: 'multipart', url });
      const f = take('multipart');
      if (f && f.network) return { network: true };
      if (f && f.status) return { status: f.status, text: errorText(f.status, f.reason || 'x'), headers: f.retryAfter ? { 'Retry-After': String(f.retryAfter) } : {} };
      if (!tokenOk(bearer(headers))) return { status: 401, text: errorText(401, 'authError') };
      const text = Buffer.from(body).toString('latin1');
      const name = JSON.parse(/\r\n\r\n(\{.*?\})\r\n/.exec(text)[1]).name;
      const b = /boundary=(\S+)$/.exec(headers['Content-Type'])[1];
      const startAt = text.indexOf('application/octet-stream\r\n\r\n') + 'application/octet-stream\r\n\r\n'.length;
      const bytes = Buffer.from(body).subarray(startAt, text.length - `\r\n--${b}--`.length);
      const id = 'file' + (g.next++);
      g.files.set(id, { name, bytes: Buffer.from(bytes) });
      return { status: 200, text: JSON.stringify({ id }), lost: !!(f && f.lostAnswer) };
    }
    const s = g.sessions.get(u.searchParams.get('upload_id'));
    const cr = headers['Content-Range'] || '';
    const isStatus = /^bytes \*\//.test(cr);
    const op = isStatus ? 'status' : 'piece';
    g.requests.push({ op, url, contentRange: cr });
    if (isStatus) g.statusQueries += 1; else { g.pieces += 1; g.pieceAuth.push(bearer(headers)); }
    const f = take(op);
    if (f && f.network) return { network: true };
    if (f && f.status) return { status: f.status, text: errorText(f.status, f.reason || 'x'), headers: f.retryAfter ? { 'Retry-After': String(f.retryAfter) } : {} };
    if (!isStatus && onPiece) { const a = onPiece({ g, s, cr }); if (a) return a; }
    if (!s) return { status: 404, text: errorText(404, 'notFound') };
    if (sessionNeedsAuth && !tokenOk(bearer(headers))) return { status: 401, text: errorText(401, 'authError') };
    const range = () => (s.got > 0 ? { Range: `bytes=0-${s.got - 1}` } : {});
    if (isStatus) {
      if (s.fileId) return { status: 200, text: JSON.stringify({ id: s.fileId }) };
      return { status: 308, headers: range() };
    }
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
    if (!m || Number(m[1]) !== s.got || Number(m[2]) - Number(m[1]) + 1 !== body.length) return { status: 400, text: errorText(400, 'badRequest') };
    s.chunks.push(Buffer.from(body));
    s.got = Number(m[2]) + 1;
    const lost = !!(f && f.lostAnswer);
    if (s.got === s.total) {
      s.fileId = 'file' + (g.next++);
      g.files.set(s.fileId, { name: s.name, bytes: Buffer.concat(s.chunks) });
      return { status: 200, text: JSON.stringify({ id: s.fileId }), lost };
    }
    return { status: 308, headers: range(), lost };
  };
  g.XHR = class {
    constructor() { this.upload = {}; this.status = 0; this.responseText = ''; this._h = {}; this._rh = {}; this._gone = false; }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(k, v) { this._h[k] = v; }
    getResponseHeader(n) { return Object.prototype.hasOwnProperty.call(this._rh, n) ? this._rh[n] : null; }
    abort() { if (this._gone) return; this._gone = true; if (this.onabort) this.onabort(); }
    send(body) {
      setImmediate(() => {
        if (this._gone) return;
        const a = g.answer(this.method, this.url, this._h, body);
        if (this._gone) return;
        this._gone = true;
        if (a.network || a.lost) { if (this.onerror) this.onerror(); return; }
        if (body && this.upload.onprogress) this.upload.onprogress({ loaded: body.length });
        this.status = a.status; this.responseText = a.text || ''; this._rh = a.headers || {};
        this.onload();
      });
    }
  };
  return g;
}

const GCLIENT = '1-a.apps.googleusercontent.com';
const GTOKEN_KEY = 'cft-sync-gdrive-token';
const PIECE = 256 * 1024;
// Loads the adapter against a fake Google, with the waits shortened to a few milliseconds and 256 KB pieces.
function rigGoogle(g, { token = 'tok-1', life = 3600 * 1000, extra = {}, timing = {} } = {}) {
  const session = new Map();
  if (token) session.set(GTOKEN_KEY, JSON.stringify({ t: token, e: Date.now() + life, c: GCLIENT }));
  const store = { 'sync-gdrive-client-id': GCLIENT };
  const w = Object.assign({
    __CFT_TEST_HOOKS__: true,
    Sync: { registerAdapter() {} },
    UI: { storage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } } },
    sessionStorage: { getItem: (k) => session.get(k) || null, setItem: (k, v) => session.set(k, v), removeItem: (k) => session.delete(k) },
    fetch: g.fetch, XMLHttpRequest: g.XHR, crypto: globalThis.crypto,
  }, extra);
  new Function('window', SRC)(w);
  const G = w.__CFT_SYNC_GDRIVE__;
  G.setTiming(Object.assign({ backoffBaseMs: 1, backoffJitterMs: 1, backoffMaxMs: 2, retryAfterMaxMs: 5, chunkBytes: PIECE }, timing));
  return { G, a: G.adapter, session, store, w };
}
const BIG = () => { const b = new Uint8Array(H.MULTIPART_MAX + 1); for (let i = 0; i < b.length; i += 4096) b[i] = (i / 4096) & 255; return b; };  // 20 pieces of 256 KB
const SMALL = () => new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const settles = (p, ms) => Promise.race([p.then(() => 'resolved', () => 'rejected'), new Promise((r) => setTimeout(() => r('still waiting'), ms))]);
const putToken = (session, t, ms = 3600 * 1000) => session.set(GTOKEN_KEY, JSON.stringify({ t, e: Date.now() + ms, c: GCLIENT }));

const RUNAWAY = 300;
const RUNAWAY_STOP = { status: 400, text: JSON.stringify({ error: { code: 400, message: 'runaway stopped by the test' } }) };
describe('a large upload always ends (review 2, finding 1)', () => {
  /* Before the fix: every 308 reset the failure count, including the one that answers the question asked after a failed piece,
     so "piece lost -> ask -> 308 -> piece lost ..." never ended: put() never returned, the engine's checks, Reconnect and Turn Off
     waited behind it for good, and 8 MiB went up about once a second. */
  test('every piece after the first lost on the way while every question answers 308: ends, with its sentence, no file', async () => {
    // RUNAWAY: past 300 requests the fake refuses outright, so a broken limit fails this test instead of hanging it.
    const g = fakeGoogle({ onPiece: ({ g: d, s }) => (d.xhrs > RUNAWAY ? RUNAWAY_STOP : s && s.got >= PIECE ? { network: true } : null) });
    const { a, G } = rigGoogle(g);
    await assert.rejects(a.put('snap-big', BIG()), (e) => e.kind === 'other' && e.code === 'upload-keeps-failing' && e.message === G.SAYS['upload-keeps-failing']);
    assert.ok(g.xhrs < 40, `the upload gave up only after ${g.xhrs} requests`);
    assert.equal(g.pieces, 1 + H.LIMITS.UPLOAD_FAILS_HERE, 'the first piece and five tries of the second');
    assert.equal(g.files.size, 0, 'an unfinished upload leaves no file');
  });

  test('Google answering 503 to every piece (the questions answered) also ends', async () => {
    const g = fakeGoogle({ onPiece: ({ g: d, s }) => (d.xhrs > RUNAWAY ? RUNAWAY_STOP : s && s.got >= PIECE ? { status: 503, text: JSON.stringify({ error: { code: 503, errors: [{ reason: 'backendError' }] } }) } : null) });
    const { a } = rigGoogle(g);
    await assert.rejects(a.put('snap-big', BIG()), (e) => e.code === 'upload-keeps-failing');
    assert.ok(g.xhrs < 40, `gave up only after ${g.xhrs} requests`);
  });

  test('pieces AND questions lost: ends after five tries at one place', { timeout: 20000 }, async () => {
    const g = fakeGoogle();
    g.fail('piece', { network: true }, 1000);
    g.fail('status', { network: true }, 1000);
    const { a } = rigGoogle(g);
    await assert.rejects(a.put('snap-big', BIG()), (e) => e.code === 'upload-keeps-failing');
    assert.equal(g.pieces, 1);
    assert.equal(g.statusQueries, 4, 'a piece, then four questions, each lost');
  });

  test('a network that loses every other piece is carried through, each lost piece found again by asking', async () => {
    let n = 0;
    const g = fakeGoogle({ onPiece: () => (++n % 2 === 0 ? { network: true } : null) });
    const { a } = rigGoogle(g);
    const bytes = BIG();   // 20 pieces: 19 losses
    const id = await a.put('file-x', bytes);
    assert.ok(Buffer.from(bytes).equals(g.files.get(id).bytes));
    assert.equal(g.starts, 1);
  });

  test('the losses in all are limited too: twenty, even when Google holds more after each', { timeout: 20000 }, async () => {
    let n = 0;
    const g = fakeGoogle({ onPiece: () => (++n % 2 === 0 ? { network: true } : null) });
    const { a } = rigGoogle(g);
    await assert.rejects(a.put('file-x', new Uint8Array(30 * PIECE)), (e) => e.code === 'upload-keeps-failing');   // 29 losses would be needed
    assert.equal(g.files.size, 0);
  });

  test('the waits double between tries (never a tight loop) and stop when they would pass the cap for one upload', async () => {
    const g = fakeGoogle();
    g.fail('piece', { network: true }, 1000);
    g.fail('status', { network: true }, 1000);
    // Waits of 10, 20, 40 and then 80 ms; with the cap at 100 ms in all, the fourth no longer fits.
    const { a } = rigGoogle(g, { timing: { backoffBaseMs: 10, backoffJitterMs: 1, backoffMaxMs: 1000, uploadWaitMaxMs: 100 } });
    const t0 = Date.now();
    await assert.rejects(a.put('snap-big', BIG()), (e) => e.code === 'upload-keeps-failing');
    const took = Date.now() - t0;
    assert.ok(took >= 65, `waited ${took} ms: the waits 10 + 20 + 40 were taken`);
    assert.equal(g.statusQueries, 3, 'a piece, three questions, then the next wait would pass the cap');
  });

  test('two hours after it began, a call stops as "upload-too-long", and the next call carries on from there', async () => {
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      const g = fakeGoogle({ onPiece: () => { clock += 10 * 60 * 1000; return null; } });   // ten minutes a piece
      const { a, G } = rigGoogle(g, { life: 24 * 3600 * 1000 });
      await assert.rejects(a.put('file-slow', BIG()), (e) => e.kind === 'other' && e.code === 'upload-too-long' && e.message === G.SAYS['upload-too-long']);
      assert.equal(g.pieces, 12);
      assert.equal(g.files.size, 0);
      const id = await a.put('file-slow', BIG());
      assert.ok(id);
      assert.equal(g.starts, 1, 'one session, carried on');
      assert.equal(g.pieces, 20, 'no piece sent twice');
    } finally { Date.now = realNow; }
  });
});

describe('a large upload carries on where it stopped (review 2, finding 2)', () => {
  /* Before the fix: an upload gave up with "auth" once under a minute of the sign-in was left, and the next put began a new
     session from byte 0, so a file that took longer than one sign-in (about an hour) never arrived, however often the person
     reconnected. (The fake asks for a token on every piece; see the next test for a Google that does not.) */
  test('a file that takes 80 minutes to send is stored after at most three sign-ins', async () => {
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      const tokens = new Map();
      const g = fakeGoogle({ tokens, onPiece: () => { clock += 4 * 60 * 1000; return null; } });   // each 256 KB piece takes 4 minutes
      const { a, session } = rigGoogle(g, { token: null });
      const bytes = BIG();
      let id = null; const outcomes = [];
      for (let signIn = 1; signIn <= 3 && !id; signIn++) {
        const t = 'tok-' + signIn;
        tokens.set(t, clock + 3600 * 1000);
        putToken(session, t);   // what a Reconnect leaves behind
        try { id = await a.put('file-big', bytes); outcomes.push('stored'); } catch (e) { outcomes.push(e.kind + ':' + e.code); }
      }
      assert.ok(id, `never stored: ${outcomes.join(', ')}; ${g.starts} sessions, ${g.pieces} pieces`);
      assert.deepEqual(outcomes, ['auth:signed-out', 'stored']);
      assert.equal(g.starts, 1, 'one session, carried on after the Reconnect');
      assert.equal(g.pieces, 21, 'twenty pieces and the one refused');
      assert.ok(Buffer.from(bytes).equals(g.files.get(id).bytes), 'the very same bytes');
    } finally { Date.now = realNow; }
  });

  test('the token is still sent in its last minute and not once it has run out; if Google needs none, one call finishes', async () => {
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      const g = fakeGoogle({ tokens: new Map([['tok-1', clock + 3630 * 1000]]), sessionNeedsAuth: false, onPiece: () => { clock += 4 * 60 * 1000; return null; } });
      const { a, session } = rigGoogle(g, { token: null });
      putToken(session, 'tok-1', 3630 * 1000);   // an hour and half a minute
      const id = await a.put('file-big', BIG());
      assert.ok(id);
      assert.equal(g.starts, 1);
      // Piece 16 starts at minute 60, half a minute before the token runs out: still sent with it. The last four, after, without.
      assert.equal(g.pieceAuth.map((t) => (t ? 'T' : '-')).join(''), 'T'.repeat(16) + '-'.repeat(4));
    } finally { Date.now = realNow; }
  });

  test('a piece refused 401 stops as "auth"; the same bytes after a new sign-in ask Google first and carry on', async () => {
    const tokens = new Map([['tok-1', Date.now() + 3600 * 1000]]);
    let n = 0;
    const g = fakeGoogle({ tokens, onPiece: () => { if (++n === 4) tokens.delete('tok-1'); return null; } });
    const { a, session } = rigGoogle(g);
    await assert.rejects(a.put('file-big', BIG()), (e) => e.kind === 'auth');
    assert.equal(session.size, 0, 'the refused token is forgotten');
    tokens.set('tok-2', Date.now() + 3600 * 1000);
    putToken(session, 'tok-2');
    const before = g.requests.length;
    assert.ok(await a.put('file-big', BIG()));
    assert.equal(g.starts, 1);
    const next = g.requests.slice(before).filter((r) => r.op === 'piece' || r.op === 'status');
    assert.equal(next[0].op, 'status', 'it asks Google how much it holds first');
    assert.match(next[1].contentRange, /^bytes 786432-/, 'and carries on from the three pieces Google holds');
  });

  test('other bytes under the same name begin their own upload; a session Google forgot is begun again, once', async () => {
    const g = fakeGoogle();
    g.fail('piece', { network: true }, 1);
    g.fail('status', { network: true }, 1000);
    const { a, G } = rigGoogle(g);
    await assert.rejects(a.put('file-big', BIG()), (e) => e.code === 'upload-keeps-failing');
    assert.equal(G.remembered(), 1);
    g.failures.length = 0;
    const other = BIG(); other[5] = 99;
    await a.put('file-big', other);
    assert.equal(g.starts, 2, 'different bytes: a new session');
    g.sessions.clear();   // Google forgets the first session (it keeps one about a week)
    assert.ok(await a.put('file-big', BIG()));
    assert.equal(g.starts, 3);
    assert.equal(G.remembered(), 0, 'a finished upload is forgotten');
  });

  test('after signing in to ANOTHER Google account an upload is begun again, never carried on into the first account\'s folder', async () => {
    const tokens = new Map([['tok-a', Date.now() + 3600 * 1000], ['tok-b', Date.now() + 3600 * 1000]]);
    // Two pieces arrive under account A, then the connection drops (Google is known to hold bytes: carrying on would be possible).
    let drop = true;
    const g = fakeGoogle({ tokens, accounts: (t) => ({ permissionId: t === 'tok-b' ? 'PID-B' : 'PID-A' }), onPiece: ({ s }) => (drop && s && s.got >= 2 * PIECE ? { network: true } : null) });
    const { a, session, G } = rigGoogle(g, { token: 'tok-a' });
    await assert.rejects(a.put('file-big', BIG()));
    assert.equal(G.remembered(), 1);
    drop = false;
    g.fail('list', { status: 401, reason: 'authError' });
    await assert.rejects(a.list(''), (e) => e.kind === 'auth');   // the sign-in ran out; Reconnect picks the other account
    putToken(session, 'tok-b');
    const before = g.requests.length;
    assert.ok(await a.put('file-big', BIG()));
    assert.equal(g.starts, 2, 'begun again under the other account');
    assert.ok(!g.requests.slice(before).some((r) => r.op === 'status'), 'the first account\'s session was not even asked');
  });

  test('signing out forgets every remembered upload', async () => {
    const g = fakeGoogle();
    g.fail('piece', { network: true }, 1);
    g.fail('status', { network: true }, 1000);
    const { a, G, session } = rigGoogle(g);
    await assert.rejects(a.put('file-big', BIG()));
    assert.equal(G.remembered(), 1);
    await a.signOut();
    assert.equal(G.remembered(), 0);
    assert.equal(session.size, 0);
  });

  /* The engine seals an attachment again (a fresh nonce) every time it sends it, so the bytes of a second put differ while the
     name and the size are the same. With resumeByName the upload carries on with the bytes it BEGAN with: the stored file is one
     whole sealed copy, never the start of one and the end of another. */
  test('resumeByName: other bytes of the same name and size carry on the upload with the bytes it began with', async () => {
    let lose = true; let n = 0;
    const g = fakeGoogle({ onPiece: () => (lose && ++n > 3 ? { network: true } : null) });   // three pieces arrive, then none
    const { a } = rigGoogle(g);
    const first = BIG(); first[0] = 1;
    await assert.rejects(a.put('file-att', first, { resumeByName: true }), (e) => e.code === 'upload-keeps-failing');
    lose = false;
    const second = BIG(); second[0] = 2; second[3 * PIECE + 1] = 77;   // sealed again: other bytes, the same size
    const before = g.requests.length;
    const id = await a.put('file-att', second, { resumeByName: true });
    assert.equal(g.starts, 1, 'carried on');
    assert.equal(g.requests[before].op, 'status');
    assert.ok(Buffer.from(first).equals(g.files.get(id).bytes), 'the stored file is the first copy, whole');
  });
  test('without resumeByName other bytes begin a new upload; with it, another size or another name does too', async () => {
    const cases = [
      [(b) => b, 'file-att', {}],                                                 // other bytes, no flag
      [(b) => { const c = new Uint8Array(b.length + 1); c.set(b); return c; }, 'file-att', { resumeByName: true }],   // another size
      [(b) => b, 'file-other', { resumeByName: true }],                           // another name
    ];
    for (const [shape, name, opts] of cases) {
      let drop = true;
      const g = fakeGoogle({ onPiece: ({ s }) => (drop && s && s.got >= PIECE ? { network: true } : null) });   // one piece arrives
      const { a } = rigGoogle(g);
      await assert.rejects(a.put('file-att', BIG(), { resumeByName: true }));
      drop = false;
      const other = BIG(); other[9] = 200;
      const id = await a.put(name, shape(other), opts);
      assert.equal(g.starts, 2, `${name} ${JSON.stringify(opts)}: a new session`);
      assert.ok(Buffer.from(shape(other)).equals(g.files.get(id).bytes));
    }
  });

  test('without a way to fingerprint the bytes nothing is remembered, and the upload still works', async () => {
    const g = fakeGoogle();
    const { a, G } = rigGoogle(g, { extra: { crypto: { getRandomValues: (x) => globalThis.crypto.getRandomValues(x) } } });
    assert.ok(await a.put('file-big', BIG()));
    assert.equal(G.remembered(), 0);
  });
});

describe('stored, but the answer was lost', () => {
  test('the last piece of a large upload: the question finds the file Google made; one file, the right size', async () => {
    const g = fakeGoogle();
    const bytes = new Uint8Array(H.MULTIPART_MAX + 11);
    const { a } = rigGoogle(g);
    const orig = g.answer;
    g.answer = (m, u, h, b) => { const out = orig(m, u, h, b); if (out.status === 200 && !/^bytes \*\//.test(h['Content-Range'] || '')) out.lost = true; return out; };
    const id = await a.put('file-x', bytes);
    assert.equal(g.files.size, 1);
    assert.equal(g.files.get(id).bytes.length, bytes.length);
    assert.equal(g.statusQueries, 1);
  });

  test('the last piece, and the questions lost too: the upload stops; the next put asks and finds the file, no second file', async () => {
    const g = fakeGoogle();
    const bytes = new Uint8Array(H.MULTIPART_MAX + 11);
    const { a } = rigGoogle(g);
    const orig = g.answer;
    let lose = true;
    g.answer = (m, u, h, b) => {
      if (lose && /^bytes \*\//.test(h['Content-Range'] || '')) return { network: true };
      const out = orig(m, u, h, b);
      if (lose && out.status === 200) out.lost = true;
      return out;
    };
    await assert.rejects(a.put('file-x', bytes), (e) => e.code === 'upload-keeps-failing');
    assert.equal(g.files.size, 1, 'Google holds it; the app could not hear so');
    lose = false;
    const id = await a.put('file-x', bytes);
    assert.equal(g.files.size, 1, 'no second file');
    assert.equal(g.files.get(id).bytes.length, bytes.length);
    assert.equal(g.starts, 1);
  });

  test('a small (multipart) file: the call fails as offline; the retry makes a second file of the same name and size (tolerated)', async () => {
    const g = fakeGoogle();
    g.fail('multipart', { lostAnswer: true }, 1);
    const { a } = rigGoogle(g);
    await assert.rejects(a.put('snap-1', SMALL()), (e) => e.kind === 'offline');
    assert.equal(g.files.size, 1);
    await a.put('snap-1', SMALL());
    const all = Array.from(g.files.values());
    assert.deepEqual(all.map((f) => f.name), ['snap-1', 'snap-1']);
    assert.deepEqual(all.map((f) => f.bytes.length), [10, 10], 'the same size, so the engine takes either');
    assert.deepEqual((await a.list('')).map((f) => [f.name, f.size]), [['snap-1', 10], ['snap-1', 10]]);
  });
});

describe('every request ends (review 2, finding 3)', () => {
  /* Before the fix the time limit ended when the answer's first line arrived, so reading its text could wait for ever. */
  test('list() ends (as offline) when the body never arrives', async () => {
    const g = fakeGoogle();
    g.fail('list', { stallBody: true });
    const { a, G } = rigGoogle(g, { timing: { requestTimeoutMs: 50 } });
    const p = a.list('');
    assert.equal(await settles(p, 1500), 'rejected');
    await assert.rejects(p, (e) => e.kind === 'offline' && e.message === G.SAYS.timeout);
  });

  test('remove() ends when the body of a failed answer never arrives', async () => {
    const fetch = async (url, init) => {
      const signal = init.signal;
      const body = () => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); });
      return { status: 503, headers: { get: () => null }, json: body, body: null };   // failureOf() reads the error body
    };
    const { a } = rigGoogle({ fetch, XHR: null }, { timing: { requestTimeoutMs: 50 } });
    assert.equal(await settles(a.remove('abc123'), 1500), 'rejected');
  });

  test('a listing\'s second page stalls: the listing ends as offline, never as a shorter list; the next is whole', async () => {
    const g = fakeGoogle();
    g.pageSize = 1;
    g.files.set('a1', { name: 'snap-1', bytes: Buffer.alloc(3) });
    g.files.set('b2', { name: 'snap-2', bytes: Buffer.alloc(3) });
    const orig = g.fetch;
    let n = 0;
    g.fetch = (u, i) => (/pageToken/.test(u) && ++n === 1 ? new Promise((_, rej) => i.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))) : orig(u, i));
    const { a } = rigGoogle(g, { timing: { requestTimeoutMs: 50 } });
    await assert.rejects(a.list(''), (e) => e.kind === 'offline' && e.code === 'timeout');
    assert.equal((await a.list('')).length, 2);
  });

  test('a body that ignores the abort is still given up at the time limit (the read is raced against it)', async () => {
    const fetch = async () => ({ status: 200, headers: { get: () => null }, json: () => new Promise(() => {}), body: null });
    const { a } = rigGoogle({ fetch, XHR: null }, { timing: { requestTimeoutMs: 50 } });
    const p = a.list('');
    assert.equal(await settles(p, 1500), 'rejected');
    await assert.rejects(p, (e) => e.kind === 'offline' && e.code === 'timeout');
  });

  test('account() ends (null) when the answer\'s text never arrives', async () => {
    const g = fakeGoogle();
    g.fail('about', { stallBody: true });
    const { a } = rigGoogle(g, { timing: { requestTimeoutMs: 50 } });
    assert.equal(await settles(a.account(), 1500), 'resolved');
    assert.equal(await a.account(), null);
  });

  test('a request with no answer at all ends as offline (timeout); a text that is not JSON is "malformed"; a cut-off text "offline"', async () => {
    const g = fakeGoogle();
    g.fail('list', { noAnswer: true });
    await assert.rejects(rigGoogle(g, { timing: { requestTimeoutMs: 50 } }).a.list(''), (e) => e.kind === 'offline' && e.code === 'timeout');
    const bad = { fetch: async () => ({ status: 200, headers: { get: () => null }, json: async () => { throw new SyntaxError('x'); } }) };
    await assert.rejects(rigGoogle(bad).a.list(''), (e) => e.code === 'malformed');
    const cut = { fetch: async () => ({ status: 200, headers: { get: () => null }, json: async () => { throw new TypeError('network error'); } }) };
    await assert.rejects(rigGoogle(cut).a.list(''), (e) => e.kind === 'offline');
  });

  test('Retry-After of a minute, twice: the third repeat would pass the cap on one request\'s waits, so it is said at once', async () => {
    const g = fakeGoogle();
    g.fail('list', { status: 429, reason: 'rateLimitExceeded', retryAfter: 60 }, 5);
    const { a, G } = rigGoogle(g, { timing: { retryAfterMaxMs: 40, callWaitMaxMs: 100 } });
    await assert.rejects(a.list(''), (e) => e.code === 'rate-limited' && e.message === G.SAYS['rate-limited']);
    assert.equal(g.requests.filter((r) => r.op === 'list').length, 3);
  });
});

describe('Google busy on a download, a removal and a question about an upload', () => {
  test('get: 503 twice then the file; 429 five times is said plainly', async () => {
    const g = fakeGoogle();
    g.files.set('f1', { name: 'snap-1', bytes: Buffer.from([1, 2, 3]) });
    g.fail('get', { status: 503, reason: 'backendError' }, 2);
    const { a } = rigGoogle(g);
    assert.deepEqual(Array.from(new Uint8Array(await a.get('f1', { expectedSize: 3 }))), [1, 2, 3]);
    g.fail('get', { status: 429, reason: 'rateLimitExceeded' }, 5);
    await assert.rejects(a.get('f1'), (e) => e.code === 'rate-limited');
  });
  test('delete: 500 then done; a 404 is done', async () => {
    const g = fakeGoogle();
    g.files.set('f1', { name: 'snap-1', bytes: Buffer.from([1]) });
    g.fail('delete', { status: 500, reason: 'backendError' }, 1);
    const { a } = rigGoogle(g);
    await a.remove('f1');
    assert.equal(g.files.size, 0);
    await a.remove('f1');
  });
  test('a lost piece, then the question answered 503 and 429: the upload still arrives whole', async () => {
    let n = 0;
    const g = fakeGoogle({ onPiece: () => (++n === 3 ? { network: true } : null) });   // the third piece is lost
    g.fail('status', { status: 503, reason: 'backendError' }, 1);
    g.fail('status', { status: 429, reason: 'rateLimitExceeded' }, 1);
    const { a } = rigGoogle(g);
    const bytes = BIG();
    const id = await a.put('file-x', bytes);
    assert.ok(Buffer.from(bytes).equals(g.files.get(id).bytes));
    assert.equal(g.starts, 1);
  });
  test('the FIRST piece lost, and Google says it holds nothing: a new session is begun (nothing to lose), the file arrives', async () => {
    const g = fakeGoogle();
    g.fail('piece', { network: true }, 1);
    const { a } = rigGoogle(g);
    const bytes = BIG();
    const id = await a.put('file-x', bytes);
    assert.ok(Buffer.from(bytes).equals(g.files.get(id).bytes));
    assert.equal(g.starts, 2);
  });
});

describe('a download that is not the file (review 2, finding 5)', () => {
  test('cut short, with the listed size given: refused as "short-download"; without it, as before', async () => {
    const g = fakeGoogle();
    g.files.set('f1', { name: 'snap-1', bytes: Buffer.alloc(200000, 7) });
    g.fail('get', { cut: 100000 }, 2);
    const { a, G } = rigGoogle(g);
    await assert.rejects(a.get('f1', { expectedSize: 200000 }), (e) => e.kind === 'other' && e.code === 'short-download' && e.message === G.SAYS['short-download']);
    assert.equal((await a.get('f1')).byteLength, 100000, 'without expectedSize the length is not checked');
    assert.equal((await a.get('f1', { expectedSize: 200000 })).byteLength, 200000);
    await assert.rejects(a.get('f1', { expectedSize: 199999 }), (e) => e.code === 'short-download', 'longer than listed');
  });
  test('sent on to another site: refused as "not-from-drive"', async () => {
    const g = fakeGoogle();
    g.files.set('f1', { name: 'snap-1', bytes: Buffer.alloc(10) });
    g.fail('get', { redirect: 'https://hotel.example/portal' }, 1);
    const { a, G } = rigGoogle(g);
    await assert.rejects(a.get('f1'), (e) => e.code === 'not-from-drive' && e.message === G.SAYS['not-from-drive']);
  });
});

describe('stopping: signing out and an AbortSignal stop what is on its way', () => {
  test('signOut during a large upload stops it at once, with no further request', async () => {
    const g = fakeGoogle();
    g.fail('piece', { network: true }, 1000);
    g.fail('status', { network: true }, 1000);
    const { a } = rigGoogle(g, { timing: { backoffBaseMs: 400, backoffMaxMs: 400 } });
    const p = a.put('file-big', BIG());
    p.catch(() => {});
    await new Promise((r) => setTimeout(r, 80));   // inside the first wait
    const sent = g.xhrs;
    await a.signOut();
    assert.equal(await settles(p, 100), 'rejected');
    await assert.rejects(p, (e) => e.kind === 'auth');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(g.xhrs, sent, 'nothing sent after signing out');
  });
  test('an AbortSignal stops an upload in the middle of a piece, as "cancelled"', async () => {
    const g = fakeGoogle();
    const { a, G } = rigGoogle(g);
    const ctl = new AbortController();
    let n = 0;
    const orig = g.XHR.prototype.send;
    g.XHR.prototype.send = function (body) { if (++n === 3) { setImmediate(() => ctl.abort()); return; } orig.call(this, body); };   // the third piece never answers
    try {
      await assert.rejects(a.put('file-big', BIG(), { signal: ctl.signal }), (e) => e.kind === 'other' && e.code === 'cancelled' && e.message === G.SAYS.cancelled);
    } finally { g.XHR.prototype.send = orig; }
    assert.equal(g.files.size, 0);
  });
  test('an AbortSignal already fired sends nothing; one fired during a wait or a request ends it', async () => {
    const g = fakeGoogle();
    const { a } = rigGoogle(g, { timing: { backoffBaseMs: 500, backoffMaxMs: 500 } });
    const ctl = new AbortController();
    ctl.abort();
    await assert.rejects(a.put('x', SMALL(), { signal: ctl.signal }), (e) => e.code === 'cancelled');
    assert.equal(g.xhrs, 0);
    g.fail('list', { status: 503, reason: 'backendError' }, 5);
    const c2 = new AbortController();
    const p = a.list('', { signal: c2.signal });
    setTimeout(() => c2.abort(), 50);
    assert.equal(await settles(p, 200), 'rejected');
    g.failures.length = 0;
    const c3 = new AbortController();
    g.files.set('f1', { name: 'n', bytes: Buffer.alloc(10) });
    g.fail('get', { noAnswer: true }, 1);
    const q = a.get('f1', { signal: c3.signal });
    setTimeout(() => c3.abort(), 30);
    await assert.rejects(q, (e) => e.code === 'cancelled');
  });
});

describe('sign-in answers that come late, twice, or to a window nobody waits for (review 2, finding 4)', () => {
  // A stand-in of Google's sign-in library; each window's two callbacks are kept, so the test answers when it likes.
  function gis() {
    const windows = [];
    const google = { accounts: { oauth2: {
      initTokenClient: (cfg) => ({ requestAccessToken: () => { windows.push(cfg); } }),
      hasGrantedAllScopes: (resp, scope) => String(resp.scope || '').split(' ').includes(scope),
    } } };
    const grant = (t) => ({ access_token: t, expires_in: 3599, scope: H.SCOPE, token_type: 'Bearer' });
    return { google, windows, grant };
  }
  const tick = () => new Promise((r) => setImmediate(r));
  test('a second answer to the same window is thrown away: the first token stays', async () => {
    const s = gis();
    const { a, session } = rigGoogle(fakeGoogle(), { token: null, extra: { google: s.google } });
    const p = a.signIn({ interactive: true });
    await tick();
    assert.equal(s.windows.length, 1);
    s.windows[0].callback(s.grant('first'));
    s.windows[0].callback(s.grant('second'));
    await p;
    assert.equal(JSON.parse(session.get(GTOKEN_KEY)).t, 'first');
  });
  test('an answer after the two-minute wait is thrown away: no token is kept', async () => {
    const s = gis();
    const { a, session } = rigGoogle(fakeGoogle(), { token: null, extra: { google: s.google }, timing: { signInTimeoutMs: 30 } });
    await assert.rejects(a.signIn({ interactive: true }), (e) => e.code === 'not-finished');
    s.windows[0].callback(s.grant('late'));
    assert.equal(session.size, 0);
    await assert.rejects(a.signIn({ interactive: false }), (e) => e.kind === 'auth');
  });
  test('turning sync off while the window is open ends the wait; the answer that follows is thrown away', async () => {
    const s = gis();
    const { a, session } = rigGoogle(fakeGoogle(), { token: null, extra: { google: s.google } });
    const p = a.signIn({ interactive: true });
    await tick();
    await a.signOut();
    await assert.rejects(p, (e) => e.kind === 'auth');
    s.windows[0].callback(s.grant('after-off'));
    assert.equal(session.size, 0);
  });
  test('a second click while the window is open opens no second window and waits for the first', async () => {
    const s = gis();
    const { a, session } = rigGoogle(fakeGoogle(), { token: null, extra: { google: s.google } });
    const p1 = a.signIn({ interactive: true });
    const p2 = a.signIn({ interactive: true });
    await tick();
    assert.equal(s.windows.length, 1);
    s.windows[0].callback(s.grant('one'));
    await Promise.all([p1, p2]);
    assert.equal(JSON.parse(session.get(GTOKEN_KEY)).t, 'one');
    await a.signIn({ interactive: true });   // a later click starts afresh; the token is held, so no window
    assert.equal(s.windows.length, 1);
  });
  test('an error answer after the token answer changes nothing', async () => {
    const s = gis();
    const { a, session } = rigGoogle(fakeGoogle(), { token: null, extra: { google: s.google } });
    const p = a.signIn({ interactive: true });
    await tick();
    s.windows[0].callback(s.grant('ok'));
    s.windows[0].error_callback({ type: 'popup_closed' });
    await p;
    assert.equal(JSON.parse(session.get(GTOKEN_KEY)).t, 'ok');
  });
});

describe('accountKey: which Google account is signed in (review 2, finding 6)', () => {
  test('Drive\'s permissionId when given; shares account()\'s one question per token', async () => {
    const g = fakeGoogle({ accounts: () => ({ permissionId: '0123456789', emailAddress: 'Dana@Lab.org' }) });
    const { a } = rigGoogle(g);
    assert.equal(await a.accountKey(), 'pid:0123456789');
    assert.equal(await a.account(), 'Dana@Lab.org');
    assert.equal(await a.accountKey(), 'pid:0123456789');
    assert.equal(g.requests.filter((r) => r.op === 'about').length, 1);
    assert.match(g.requests[0].url, /fields=user\(permissionId%2CemailAddress%2CdisplayName\)/);
  });
  test('the email address in lower case when only that is given; null when nothing can be learned; never a failure', async () => {
    assert.equal(await rigGoogle(fakeGoogle({ accounts: () => ({ emailAddress: 'Dana@Lab.org' }) })).a.accountKey(), 'email:dana@lab.org');
    const g2 = fakeGoogle();
    g2.fail('about', { status: 403, reason: 'insufficientPermissions' });
    assert.equal(await rigGoogle(g2).a.accountKey(), null);
    const g3 = fakeGoogle();
    g3.fail('about', { network: true });
    assert.equal(await rigGoogle(g3).a.accountKey(), null);
    assert.equal(await rigGoogle(fakeGoogle(), { token: null }).a.accountKey(), null, 'no one signed in');
    assert.equal(await rigGoogle(fakeGoogle({ accounts: () => ({ permissionId: 'has space', emailAddress: '' }) })).a.accountKey(), null, 'a permissionId of another shape is not used');
  });
  test('a new token asks again (another account may be behind it)', async () => {
    const tokens = new Map([['tok-a', Date.now() + 3600 * 1000], ['tok-b', Date.now() + 3600 * 1000]]);
    const g = fakeGoogle({ tokens, accounts: (t) => ({ permissionId: t === 'tok-b' ? 'PID-B' : 'PID-A' }) });
    const { a, session } = rigGoogle(g, { token: 'tok-a' });
    assert.equal(await a.accountKey(), 'pid:PID-A');
    g.fail('list', { status: 401, reason: 'authError' });
    await assert.rejects(a.list(''));
    putToken(session, 'tok-b');
    assert.equal(await a.accountKey(), 'pid:PID-B');
  });
});
