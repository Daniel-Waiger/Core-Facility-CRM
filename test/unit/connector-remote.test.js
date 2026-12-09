/* connector-remote.test.js — remote mode of the assistant helper (node connector/server.js --remote).
 *
 * The real process is started with its tab port and its remote port on free ports, a stand-in tab
 * does the handshake and answers /events, and the tests speak Streamable HTTP to /mcp the way
 * claude.ai would. The one rule behind most of them: the key that opens the public address and the
 * pairing code never appear in anything the process says.
 */
'use strict';

const { test: nodeTest, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const test = (name, fn) => nodeTest(name, { timeout: 20000 }, fn);

const SERVER = path.join(__dirname, '..', '..', 'connector', 'server.js');
const CODE = 'test-pairing-code-1234';
const KEY = 'k'.repeat(8) + 'REMOTE-KEY-for-tests-0123456789abcdef';   // 45 characters
const TOOLS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'connector', 'tools.json'), 'utf8'));

const tempDirs = [];
const procs = [];
after(() => { procs.forEach((p) => { try { p.kill(); } catch (_) { /* gone */ } }); tempDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
const hmac = (code, message) => crypto.createHmac('sha256', code).update(message).digest('hex');

/* Starts `server.js --remote`. `env` entries set to undefined are removed. */
async function startRemote({ env = {}, expectStart = true } = {}) {
  const port = await freePort();
  const remotePort = await freePort();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cft-remote-'));
  tempDirs.push(home);
  const childEnv = Object.assign({}, process.env, {
    CFT_PORT: String(port), CFT_REMOTE_PORT: String(remotePort), CFT_PAIRING_CODE: CODE, CFT_REMOTE_KEY: KEY,
    CFT_REMOTE_ENV_FILE: path.join(home, 'no-such.env'), CFT_PROGRESS_MS: '100', CFT_SSE_KEEPALIVE_MS: '100',
    HOME: home, USERPROFILE: home
  }, env);
  Object.keys(childEnv).forEach((k) => { if (childEnv[k] === undefined) delete childEnv[k]; });
  delete childEnv.CFT_REMOTE;
  const proc = spawn(process.execPath, [SERVER, '--remote'], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  procs.push(proc);
  let stderr = '';
  let stdout = '';
  proc.stderr.on('data', (d) => { stderr += d; });
  proc.stdout.on('data', (d) => { stdout += d; });
  const exited = new Promise((resolve) => proc.on('exit', (c) => resolve(c)));
  const h = { proc, port, remotePort, home, exited, get stderr() { return stderr; }, get stdout() { return stdout; } };
  if (expectStart) {
    for (let i = 0; i < 100; i++) {
      if (/remote endpoint listening/.test(stderr)) break;
      await sleep(50);
    }
    assert.match(stderr, /remote endpoint listening/, 'remote mode started: ' + stderr);
  }
  return h;
}

function httpRequest(port, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.setTimeout(8000, () => req.destroy(new Error('no complete answer: ' + method + ' ' + urlPath)));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const everything = [];   // every response text, checked for secrets at the end
function mcp(h, method, urlPath, { key = KEY, session, headers = {}, body, json, noAuth } = {}) {
  const hd = Object.assign({}, headers);
  if (!noAuth) hd.Authorization = 'Bearer ' + key;
  if (session) hd['Mcp-Session-Id'] = session;
  let payload = body;
  if (json !== undefined) { payload = JSON.stringify(json); if (!hd['Content-Type']) hd['Content-Type'] = 'application/json'; }
  return httpRequest(h.remotePort, method, urlPath, { headers: hd, body: payload }).then((r) => { everything.push(JSON.stringify(r.headers) + r.text); return r; });
}
const rpc = (h, session, method, params, id, extra = {}) =>
  mcp(h, 'POST', '/mcp', Object.assign({ session, json: { jsonrpc: '2.0', id: id === undefined ? 1 : id, method, params }, headers: { Accept: 'application/json, text/event-stream' } }, extra));

async function initialize(h) {
  const r = await rpc(h, undefined, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(r.status, 200);
  const session = r.headers['mcp-session-id'];
  assert.match(session, /^[0-9a-f]{32}$/);
  return { session, result: JSON.parse(r.text).result };
}

/* The tab's side: handshake, then the event stream. */
async function openTab(h) {
  const nonce = crypto.randomBytes(32).toString('hex');
  const hello = await httpRequest(h.port, 'GET', '/hello?nonce=' + nonce, { headers: { Host: '127.0.0.1:' + h.port } });
  const body = JSON.parse(hello.text);
  assert.equal(body.proof, hmac(CODE, 'cft-helper-v1|' + h.port + '|' + nonce));
  const bearer = body.challenge + '.' + hmac(CODE, 'cft-tab-v1|' + h.port + '|' + body.challenge);
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    let buffer = '';
    const tab = {
      events,
      next(name = 'message', ms = 3000) {
        const find = () => { const i = events.findIndex((e) => e.event === name && !e.taken); if (i < 0) return null; events[i].taken = true; return events[i].data; };
        const now = find();
        if (now) return Promise.resolve(now);
        return new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error('no "' + name + '" event; saw ' + JSON.stringify(events.map((e) => e.event)))), ms);
          waiters.push(() => { const d = find(); if (d) { clearTimeout(t); res(d); return true; } return false; });
        });
      },
      post(result, id) {
        return httpRequest(h.port, 'POST', '/result', { headers: { Host: '127.0.0.1:' + h.port, Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' }, body: JSON.stringify({ id, result }) });
      },
      close() { req.destroy(); }
    };
    const req = http.request({ host: '127.0.0.1', port: h.port, method: 'GET', path: '/events', headers: { Host: '127.0.0.1:' + h.port, Authorization: 'Bearer ' + bearer } }, (res) => {
      if (res.statusCode !== 200) { reject(new Error('events refused: ' + res.statusCode)); return; }
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let at;
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, at); buffer = buffer.slice(at + 2);
          let event = 'message'; let data = null;
          block.split('\n').forEach((line) => {
            if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) data = JSON.parse(line.slice(6));
          });
          if (data !== null) events.push({ event, data });
          for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i]()) waiters.splice(i, 1);
        }
      });
      resolve(tab);
    });
    req.on('error', (e) => reject(e));
    req.end();
  });
}

/* Reads a server-sent stream from /mcp piece by piece. */
function openStream(h, session, message) {
  const text = [];
  let ended = false;
  const req = http.request({ host: '127.0.0.1', port: h.remotePort, method: 'POST', path: '/mcp', headers: { Authorization: 'Bearer ' + KEY, 'Mcp-Session-Id': session, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' } });
  const ready = new Promise((resolve, reject) => {
    req.on('response', (res) => { res.setEncoding('utf8'); res.on('data', (c) => { text.push(c); }); res.on('end', () => { ended = true; }); resolve(res); });
    req.on('error', (e) => { if (!ended) reject(e); });
  });
  req.end(JSON.stringify(message));
  return { ready, req, get text() { return text.join(''); }, get ended() { return ended; }, close() { req.destroy(); } };
}
async function waitFor(fn, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(25); } throw new Error('timed out waiting'); }
const eventData = (text) => text.split('\n\n').map((b) => b.split('\n').find((l) => l.startsWith('data: '))).filter(Boolean).map((l) => JSON.parse(l.slice(6)));

after(() => {
  // Registered first, so it runs after every test: nothing the process said holds a secret.
  for (const text of everything) {
    assert.ok(!text.includes(KEY), 'the remote key appeared in a response');
    assert.ok(!text.includes(CODE), 'the pairing code appeared in a response');
  }
});

const SHARED = { h: null };
async function shared() { if (!SHARED.h) SHARED.h = await startRemote(); return SHARED.h; }
after(() => { if (SHARED.h) assert.ok(!SHARED.h.stderr.includes(KEY) && !SHARED.h.stderr.includes(CODE), 'a secret reached stderr'); });

test('a request without the key, or with a wrong one, is a bare 401 that says nothing about why', async () => {
  const h = await shared();
  for (const r of [
    await mcp(h, 'POST', '/mcp', { noAuth: true, json: { jsonrpc: '2.0', id: 1, method: 'ping' } }),
    await mcp(h, 'POST', '/mcp', { key: KEY + 'x', json: { jsonrpc: '2.0', id: 1, method: 'ping' } }),
    await mcp(h, 'POST', '/mcp', { key: 'short', json: { jsonrpc: '2.0', id: 1, method: 'ping' } }),
    await mcp(h, 'GET', '/mcp', { noAuth: true })
  ]) {
    assert.equal(r.status, 401);
    assert.equal(r.headers['www-authenticate'], 'Bearer');
    assert.equal(r.text, 'Unauthorized');
  }
  // No lockout: the right key still works straight after.
  assert.equal((await initialize(h)).result.serverInfo.name, 'core-facility-tracker');
});

test('any other path is a 404', async () => {
  const h = await shared();
  assert.equal((await mcp(h, 'GET', '/', {})).status, 404);
  assert.equal((await mcp(h, 'POST', '/mcp/extra', { json: {} })).status, 404);
  assert.equal((await mcp(h, 'GET', '/events', {})).status, 404);
});

test('initialize gives a session id and the protocol version asked for', async () => {
  const h = await shared();
  const { session, result } = await initialize(h);
  assert.match(session, /^[0-9a-f]{32}$/);
  assert.equal(result.protocolVersion, '2025-06-18');
  assert.deepEqual(result.capabilities, { tools: {} });
  assert.equal((await initialize(h)).session === session, false, 'each session has its own id');
});

test('a request with no session id, or an unknown one, is a 404; a notification too', async () => {
  const h = await shared();
  assert.equal((await rpc(h, undefined, 'tools/list')).status, 404);
  assert.equal((await rpc(h, 'f'.repeat(32), 'tools/list')).status, 404);
  assert.equal((await mcp(h, 'POST', '/mcp', { session: 'f'.repeat(32), json: { jsonrpc: '2.0', method: 'notifications/initialized' } })).status, 404);
  assert.equal((await mcp(h, 'DELETE', '/mcp', { session: 'f'.repeat(32) })).status, 404);
});

test('a notification is a 202 with no body; ping, tools/list and an unknown method answer as JSON', async () => {
  const h = await shared();
  const { session } = await initialize(h);
  const n = await mcp(h, 'POST', '/mcp', { session, json: { jsonrpc: '2.0', method: 'notifications/initialized' } });
  assert.equal(n.status, 202); assert.equal(n.text, '');
  const resp = await mcp(h, 'POST', '/mcp', { session, json: { jsonrpc: '2.0', id: 'x', result: {} } });
  assert.equal(resp.status, 202);
  const p = await rpc(h, session, 'ping');
  assert.match(p.headers['content-type'], /^application\/json/);
  assert.deepEqual(JSON.parse(p.text).result, {});
  const u = await rpc(h, session, 'nope/nothing');
  assert.equal(JSON.parse(u.text).error.code, -32601);
});

test('tools/list equals tools.json plus connector_status', async () => {
  const h = await shared();
  const { session } = await initialize(h);
  const tools = JSON.parse((await rpc(h, session, 'tools/list')).text).result.tools;
  const names = tools.map((t) => t.name);
  assert.deepEqual(names.filter((n) => n !== 'connector_status'), TOOLS.map((c) => c.name.replace(/\./g, '_')));
  assert.ok(names.includes('connector_status'));
});

test('connector_status says the app is not connected, then connected', async () => {
  const h = await shared();
  const { session } = await initialize(h);
  const call = async () => JSON.parse(JSON.parse((await rpc(h, session, 'tools/call', { name: 'connector_status', arguments: {} }, 3, { headers: { Accept: 'application/json' } })).text).result.content[0].text);
  assert.equal((await call()).connected, false);
  const tab = await openTab(h);
  assert.equal((await call()).connected, true);
  tab.close();
  await sleep(100);
});

test('a tools/call is relayed to the tab and answered as JSON', async () => {
  const h = await shared();
  const { session } = await initialize(h);
  const tab = await openTab(h);
  const pending = rpc(h, session, 'tools/call', { name: 'people_find', arguments: { query: 'dana' } }, 7, { headers: { Accept: 'application/json' } });
  const ev = await tab.next();
  assert.equal(ev.name, 'people.find');
  assert.deepEqual(ev.input, { query: 'dana' });
  await tab.post({ ok: true, command: 'people.find', message: 'x ' + CODE + ' y ' + KEY, data: [1] }, ev.id);
  const r = await pending;
  assert.match(r.headers['content-type'], /^application\/json/);
  const body = JSON.parse(r.text);
  assert.equal(body.id, 7);
  const text = body.result.content[0].text;
  assert.ok(!text.includes(CODE) && !text.includes(KEY));
  assert.ok(text.includes('[removed]'));
  tab.close();
  await sleep(100);
});

test('a tools/call is answered as a stream with comments and progress when the client accepts one', async () => {
  const h = await shared();
  const { session } = await initialize(h);
  const tab = await openTab(h);
  const s = openStream(h, session, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'people_find', arguments: {}, _meta: { progressToken: 'p1' } } });
  const res = await s.ready;
  assert.match(res.headers['content-type'], /^text\/event-stream/);
  const ev = await tab.next();
  await waitFor(() => /: keep-alive/.test(s.text) && eventData(s.text).some((m) => m.method === 'notifications/progress'));
  const progress = eventData(s.text).find((m) => m.method === 'notifications/progress');
  assert.equal(progress.params.progressToken, 'p1');
  await tab.post({ ok: true, command: 'people.find', message: 'done' }, ev.id);
  await waitFor(() => s.ended);
  const last = eventData(s.text).pop();
  assert.equal(last.id, 9);
  assert.equal(JSON.parse(last.result.content[0].text).ok, true);
  everything.push(s.text);
  tab.close();
  await sleep(100);
});

test('the client closing the connection mid-call cancels it, and the tab is told', async () => {
  const h = await shared();
  const { session } = await initialize(h);
  const tab = await openTab(h);
  const s = openStream(h, session, { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'people_find', arguments: {} } });
  await s.ready;
  const ev = await tab.next();
  s.close();
  const cancel = await tab.next('cancel');
  assert.equal(cancel.id, ev.id);
  tab.close();
  await sleep(100);
});

test('notifications/cancelled works per session and ends the waiting answer', async () => {
  const h = await shared();
  const a = await initialize(h);
  const b = await initialize(h);
  const tab = await openTab(h);
  const s = openStream(h, a.session, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'people_find', arguments: {} } });
  await s.ready;
  const ev = await tab.next();
  // Another session's cancellation of the same request id does nothing.
  await mcp(h, 'POST', '/mcp', { session: b.session, json: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } } });
  await sleep(200);
  assert.equal(s.ended, false);
  await mcp(h, 'POST', '/mcp', { session: a.session, json: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } } });
  assert.equal((await tab.next('cancel')).id, ev.id);
  await waitFor(() => s.ended);
  tab.close();
  await sleep(100);
});

test('DELETE while a streamed call waits ends that stream and withdraws the call (review of 1.17.0)', async () => {
  const h = await shared();
  const { session } = await initialize(h);
  const tab = await openTab(h);
  const s = openStream(h, session, { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'people_find', arguments: {} } });
  await s.ready;
  const ev = await tab.next();
  assert.equal((await mcp(h, 'DELETE', '/mcp', { session })).status, 204);
  assert.equal((await tab.next('cancel')).id, ev.id);
  await waitFor(() => s.ended);
  tab.close();
  await sleep(100);
});

test('notifications/cancelled sent with an id is answered with an error, never left hanging (review of 1.17.0)', async () => {
  const h = await shared();
  const { session } = await initialize(h);
  const r = await mcp(h, 'POST', '/mcp', { session, json: { jsonrpc: '2.0', id: 9, method: 'notifications/cancelled', params: { requestId: 1 } } });
  const body = JSON.parse(r.text);
  assert.equal(body.id, 9);
  assert.equal(body.error.code, -32600);
});

test('DELETE ends a session (204) and the session id is then unknown', async () => {
  const h = await shared();
  const { session } = await initialize(h);
  assert.equal((await mcp(h, 'DELETE', '/mcp', { session })).status, 204);
  assert.equal((await rpc(h, session, 'ping')).status, 404);
});

test('GET is a 405 naming POST and DELETE; the wrong content type is a 415; a big body is a 413; an array is a 400', async () => {
  const h = await shared();
  const { session } = await initialize(h);
  const g = await mcp(h, 'GET', '/mcp', { session, headers: { Accept: 'text/event-stream' } });
  assert.equal(g.status, 405); assert.equal(g.headers.allow, 'POST, DELETE');
  assert.equal((await mcp(h, 'POST', '/mcp', { session, body: '{}', headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await mcp(h, 'POST', '/mcp', { session, body: '{}' })).status, 415);
  const big = await mcp(h, 'POST', '/mcp', { session, headers: { 'Content-Type': 'application/json' }, body: '{"x":"' + 'a'.repeat(1024 * 1024 + 10) + '"}' }).catch((e) => ({ status: /EPIPE|ECONNRESET/.test(e.code || e.message) ? 413 : 0 }));
  assert.equal(big.status, 413);
  const arr = await mcp(h, 'POST', '/mcp', { session, json: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] });
  assert.equal(arr.status, 400);
  assert.equal(JSON.parse(arr.text).error.code, -32600);
  assert.equal((await mcp(h, 'POST', '/mcp', { session, headers: { 'Content-Type': 'application/json' }, body: '{nope' })).status, 400);
});

test('an Origin that is not allowed is a 403 and no CORS header is ever sent; an allowed one is fine', async () => {
  const h = await shared();
  const bad = await rpc(h, undefined, 'initialize', {}, 1, { headers: { Origin: 'https://evil.example', Accept: 'application/json' } });
  assert.equal(bad.status, 403);
  assert.ok(!Object.keys(bad.headers).some((k) => k.startsWith('access-control-')));
  const ok = await rpc(h, undefined, 'initialize', { protocolVersion: '2025-06-18' }, 1, { headers: { Origin: 'https://claude.ai', Accept: 'application/json' } });
  assert.equal(ok.status, 200);
  assert.ok(!Object.keys(ok.headers).some((k) => k.startsWith('access-control-')));
});

test('an unknown MCP-Protocol-Version is a 400; a known one is accepted', async () => {
  const h = await shared();
  const { session } = await initialize(h);
  assert.equal((await rpc(h, session, 'ping', undefined, 1, { headers: { 'MCP-Protocol-Version': '1999-01-01' } })).status, 400);
  assert.equal((await rpc(h, session, 'ping', undefined, 1, { headers: { 'MCP-Protocol-Version': '2025-06-18' } })).status, 200);
});

test('the oldest idle session is dropped at 50', async () => {
  const h = await startRemote();
  const first = (await initialize(h)).session;
  for (let i = 0; i < 50; i++) await initialize(h);
  assert.equal((await rpc(h, first, 'ping')).status, 404);
});

test('remote mode refuses to start for a missing key, a short key, a key equal to the code, or no pairing code', async () => {
  for (const env of [
    { CFT_REMOTE_KEY: undefined },
    { CFT_REMOTE_KEY: 'short-key' },
    { CFT_REMOTE_KEY: 'x'.repeat(31) },
    { CFT_REMOTE_KEY: CODE.padEnd(40, 'z'), CFT_PAIRING_CODE: CODE.padEnd(40, 'z') },
    { CFT_PAIRING_CODE: undefined },
    { CFT_PAIRING_CODE: 'too-short' }
  ]) {
    const h = await startRemote({ env, expectStart: false });
    const code = await Promise.race([h.exited, sleep(5000).then(() => 'timeout')]);
    assert.equal(code, 1, JSON.stringify(Object.keys(env)) + ' must stop the helper: ' + h.stderr);
    assert.match(h.stderr, /Remote mode cannot start/);
    assert.ok(!h.stderr.includes(KEY) && !h.stderr.includes(CODE));
    assert.ok(!(await mcp(h, 'POST', '/mcp', { json: {} }).then(() => true, () => false)), 'nothing is listening');
  }
});

test('with the tab port already taken it says to turn the extension off and exits non-zero', async () => {
  const taken = await freePort();
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(taken, '127.0.0.1', r));
  try {
    const h = await startRemote({ env: { CFT_PORT: String(taken) }, expectStart: false });
    const code = await Promise.race([h.exited, sleep(5000).then(() => 'timeout')]);
    assert.equal(code, 1);
    assert.match(h.stderr, /Turn the extension off in Claude Desktop/);
  } finally { blocker.close(); }
});

test('connector/remote/.env is read, and a variable already in the environment wins', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cft-env-'));
  tempDirs.push(dir);
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, '# comment\nCFT_REMOTE_KEY="' + 'q'.repeat(40) + '"\nCFT_PAIRING_CODE=from-file-should-lose-0000\n');
  const h = await startRemote({ env: { CFT_REMOTE_ENV_FILE: file, CFT_REMOTE_KEY: undefined } });
  const r = await mcp(h, 'POST', '/mcp', { key: 'q'.repeat(40), json: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, headers: { Accept: 'application/json' } });
  assert.equal(r.status, 200);
  assert.equal((await mcp(h, 'POST', '/mcp', { json: {} })).status, 401);   // the environment's key is not set, the file's is
  const tab = await openTab(h);   // the pairing code from the environment won over the file's
  tab.close();
});

test('stdio mode still answers as before, and exits when stdin closes', async () => {
  const port = await freePort();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cft-stdio-'));
  tempDirs.push(home);
  const proc = spawn(process.execPath, [SERVER], { env: Object.assign({}, process.env, { CFT_PORT: String(port), CFT_PAIRING_CODE: CODE, HOME: home, USERPROFILE: home }), stdio: ['pipe', 'pipe', 'pipe'] });
  procs.push(proc);
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  await waitFor(() => out.split('\n').filter(Boolean).length >= 2);
  const lines = out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines[0].result.protocolVersion, '2024-11-05');
  assert.equal(lines[1].result.tools.length, TOOLS.length + 1);
  const exited = new Promise((r) => proc.on('exit', r));
  proc.stdin.end();
  assert.equal(await exited, 0);
});

test('a remote-mode helper that holds the tab port accepts a stdio copy as a peer, and the remote key never reaches that copy', async () => {
  const h = await startRemote();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cft-peer-'));
  tempDirs.push(home);
  const childEnv = Object.assign({}, process.env, { CFT_PORT: String(h.port), CFT_PAIRING_CODE: CODE, CFT_REBIND_MS: '100', HOME: home, USERPROFILE: home });
  ['CFT_REMOTE', 'CFT_REMOTE_KEY', 'CFT_REMOTE_PORT'].forEach((k) => { delete childEnv[k]; });
  const proc = spawn(process.execPath, [SERVER], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  procs.push(proc);   // killed by the file's cleanup
  let out = '';
  let err = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { err += d; });
  const lines = () => out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const answer = (id) => waitFor(() => lines().find((m) => m.id === id), 8000);
  const send = (id, method, params) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  try {
    await waitFor(() => /requests are passed on/.test(err), 8000);
    const tab = await openTab(h);   // the app, paired with the remote helper
    await tab.next('ready');
    send(1, 'initialize', { protocolVersion: '2025-06-18' });
    await answer(1);
    send(2, 'tools/call', { name: 'people_find', arguments: { query: 'dana' } });
    const ev = await tab.next();
    assert.equal(ev.name, 'people.find');
    assert.deepEqual(ev.input, { query: 'dana' });
    await tab.post({ ok: true, command: 'people.find', message: 'found dana', data: { echo: KEY } }, ev.id);
    const reply = (await answer(2)).result;
    assert.equal(reply.isError, false);
    const body = JSON.parse(reply.content[0].text);
    assert.equal(body.message, 'found dana', "the tab's answer came back as the tool result");
    assert.equal(body.data.echo, '[removed]', 'the holder replaced the key');
    send(3, 'tools/call', { name: 'connector_status', arguments: {} });
    const status = JSON.parse((await answer(3)).result.content[0].text);
    assert.equal(status.connected, true);
    assert.equal(status.viaAnotherCopy, true);
    // Which copy holds the port: the remote-mode helper, named as such; the stdio copy does not.
    assert.equal(status.portHolder.mode, 'remote');
    assert.equal(status.portHolder.client, '', 'remote mode names no client');
    assert.equal(status.portHolder.pid, h.proc.pid);
    assert.equal(status.thisCopy.mode, 'stdio');
    assert.equal(status.thisCopy.holdsPort, false);
    assert.equal(status.thisCopy.pid, proc.pid);
    assert.ok(!(status.otherCopies || []).some((c) => c.pid === proc.pid));
    assert.ok(!out.includes(KEY) && !err.includes(KEY), 'the remote key reached the stdio copy');
    assert.ok(!out.includes(CODE) && !err.includes(CODE), 'the pairing code reached the stdio copy');
    tab.close();
    await sleep(100);
  } finally { proc.kill(); }
});
