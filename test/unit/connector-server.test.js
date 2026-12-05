/* connector-server.test.js — the assistant helper (connector/server.js), run as the real process.
 *
 * The helper has two faces and this speaks to both: MCP over its stdin/stdout, the way Claude
 * Desktop does, and HTTP/Server-Sent Events on 127.0.0.1, the way the app's tab does. Each test
 * that needs a fresh helper starts one on a free port with a fixed pairing code and a throwaway
 * home folder; nothing here needs a network or an install.
 */
'use strict';

const { test: nodeTest, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const crypto = require('node:crypto');

// Every test has a time limit, so a broken check fails fast instead of hanging the run.
const test = (name, fn) => nodeTest(name, { timeout: 20000 }, fn);

const SERVER = path.join(__dirname, '..', '..', 'connector', 'server.js');
const CODE = 'test-pairing-code-1234';
const NOT_CONNECTED = 'Core Facility Tracker is not connected. Open it in your browser, go to Settings, and turn on Assistant Connection.';

const tempDirs = [];
const helpers = [];
after(() => { helpers.forEach((h) => h.stop()); tempDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The handshake, written out independently of the helper (see the header of connector/server.js).
const hmac = (code, message) => crypto.createHmac('sha256', code).update(message).digest('hex');
const helperProof = (code, port, nonce) => hmac(code, 'cft-helper-v1|' + port + '|' + nonce);
const tabToken = (code, port, challenge) => hmac(code, 'cft-tab-v1|' + port + '|' + challenge);
const newNonce = () => crypto.randomBytes(32).toString('hex');

/* Starts the helper and gives back a handle for both faces. */
async function startHelper({ env = {}, code = CODE, waitForHttp = true } = {}) {
  const port = await freePort();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cft-home-'));
  tempDirs.push(home);
  const childEnv = Object.assign({}, process.env, { CFT_PORT: String(port), HOME: home, USERPROFILE: home }, env);
  if (code) childEnv.CFT_PAIRING_CODE = code; else delete childEnv.CFT_PAIRING_CODE;
  const proc = spawn(process.execPath, [SERVER], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d; });
  const stdoutLines = [];
  const waiting = new Map();
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    stdoutLines.push(line);
    const msg = JSON.parse(line);          // every line on stdout must be a JSON object
    if (msg.id !== undefined && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
  });
  const exited = new Promise((resolve) => proc.on('exit', (c) => resolve(c)));
  let nextId = 1;
  const h = {
    proc, port, home, stdoutLines, exited,
    get stderr() { return stderr; },
    send(method, params) {
      const id = nextId++;
      const p = new Promise((resolve) => waiting.set(id, resolve));
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return p;
    },
    notify(method, params) { proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); },
    callTool(name, args) { return h.send('tools/call', { name, arguments: args }); },
    stop() { try { proc.kill(); } catch (_) { /* already gone */ } }
  };
  helpers.push(h);
  // Wait until the HTTP face answers (a helper with no usable pairing code never opens it).
  for (let i = 0; waitForHttp && i < 100; i++) {
    try { await request(h, 'GET', '/hello'); break; } catch (_) { await sleep(50); }
  }
  return h;
}

function request(h, method, urlPath, { headers = {}, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: h.port, method, path: urlPath, headers: Object.assign({ Host: host || `127.0.0.1:${h.port}` }, headers) }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    // A request that should have been refused must not hang the test if it is answered with a stream.
    req.setTimeout(4000, () => req.destroy(new Error('no complete answer within 4 s: ' + method + ' ' + urlPath)));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/* The tab's side of the handshake: asks /hello, checks the helper's proof, and makes the bearer. */
async function handshake(h, { code = CODE, helperCode = CODE, headers = {} } = {}) {
  const nonce = newNonce();
  const r = await request(h, 'GET', '/hello?nonce=' + nonce, { headers });
  assert.equal(r.status, 200);
  const body = JSON.parse(r.text);
  assert.equal(body.proof, helperProof(helperCode, h.port, nonce), 'the helper proves it knows the code');
  const bearer = body.challenge + '.' + tabToken(code, h.port, body.challenge);
  return { bearer, challenge: body.challenge, body };
}

/* Acts as the browser tab: does the handshake, opens the event stream and collects what the helper sends. */
async function openTab(h, { code = CODE, helperCode = CODE, headers = {}, bearer: forced } = {}) {
  const bearer = forced !== undefined ? forced : (await handshake(h, { code, helperCode })).bearer;
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    let buffer = '';
    let closed = false;
    const tab = {
      events, bearer,
      get closed() { return closed; },
      // The next event with this name ('message' is an unnamed data event) that has not been consumed.
      next(name = 'message', ms = 3000) {
        const find = () => { const i = events.findIndex((e) => e.event === name && !e.taken); if (i < 0) return null; events[i].taken = true; return events[i].data; };
        const now = find();
        if (now) return Promise.resolve(now);
        return new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error('no "' + name + '" event within ' + ms + 'ms; saw ' + JSON.stringify(events.map((e) => e.event)))), ms);
          waiters.push(() => { const d = find(); if (d) { clearTimeout(t); res(d); return true; } return false; });
        });
      },
      // Asserts nothing of this name arrives for a while.
      async none(name = 'message', ms = 300) { await sleep(ms); assert.equal(events.filter((e) => e.event === name && !e.taken).length, 0, 'unexpected "' + name + '" event'); },
      post(result, id, { auth = 'Bearer ' + bearer } = {}) {
        return request(h, 'POST', '/result', { headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ id, result }) });
      },
      close() { req.destroy(); }
    };
    const req = http.request({ host: '127.0.0.1', port: h.port, method: 'GET', path: '/events', headers: Object.assign({ Host: `127.0.0.1:${h.port}`, Authorization: 'Bearer ' + bearer }, headers) }, (res) => {
      if (res.statusCode !== 200) { res.resume(); resolve({ status: res.statusCode, headers: res.headers }); return; }
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let at;
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, at); buffer = buffer.slice(at + 2);
          let event = 'message'; let data = null; let comment = false;
          block.split('\n').forEach((line) => {
            if (line.startsWith(':')) comment = true;
            else if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) data = JSON.parse(line.slice(6));
          });
          if (data !== null) events.push({ event, data });
          else if (comment) events.push({ event: 'comment', data: block });
          for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i]()) waiters.splice(i, 1);
        }
      });
      res.on('close', () => { closed = true; });
      tab.status = res.statusCode;
      tab.headers = res.headers;
      resolve(tab);
    });
    req.on('error', (e) => { if (!closed) reject(e); });
    req.end();
  });
}

const toolText = (msg) => msg.result.content[0].text;

describe('MCP over stdio', () => {
  let h;
  test('initialize answers with the requested protocol version, tool capability and a name', async () => {
    h = await startHelper();
    const r = await h.send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(r.result.protocolVersion, '2024-11-05');
    assert.deepEqual(r.result.capabilities, { tools: {} });
    assert.equal(r.result.serverInfo.name, 'core-facility-tracker');
    h.notify('notifications/initialized');
    assert.deepEqual((await h.send('ping')).result, {});
  });

  test('owner\'s ruling A2: the instructions and connector_status say, in plain words, when a tool marked "Needs Admin Mode." works and that every change waits for the person; no tool description tells a caller it can pass admin', async () => {
    const server = require('../../connector/server.js');
    const r = await h.send('initialize', { protocolVersion: '2025-06-18' });
    const ins = r.result.instructions;
    assert.ok(ins.includes(server.ADMIN_SENTENCE), 'the instructions carry the sentence');
    assert.match(server.ADMIN_SENTENCE, /Needs Admin Mode\./);
    assert.match(server.ADMIN_SENTENCE, /the person has allowed admin requests in the app\u2019s Settings and Admin Mode is switched on in the app/);
    assert.match(server.ADMIN_SENTENCE, /refused with the code admin-required/);
    assert.match(server.ADMIN_SENTENCE, /every change waits for the person\u2019s Allow/);
    const status = JSON.parse(toolText(await h.callTool('connector_status', {})));
    assert.equal(status.adminRequests, server.ADMIN_SENTENCE);
    const tools = (await h.send('tools/list')).result.tools;
    assert.ok(tools.find((t) => t.name === 'connector_status').description.includes(server.ADMIN_SENTENCE));
    for (const t of tools.filter((x) => x.name !== 'connector_status')) {
      assert.ok(!/\b(pass|send|set|supply|provide)\b[^.]*\badmin\b/i.test(t.description), t.name + ' must not tell a caller it can pass admin');
      assert.ok(!('admin' in (t.inputSchema.properties || {})), t.name + ' has no admin field');
    }
  });

  test('initialize answers the client’s protocol version only if it is a known one, otherwise the newest known', async () => {
    const h2 = await startHelper();
    for (const known of ['2024-11-05', '2025-03-26', '2025-06-18']) {
      assert.equal((await h2.send('initialize', { protocolVersion: known })).result.protocolVersion, known);
    }
    for (const odd of ['1999-01-01', '2099-12-31', 'latest', 42, null]) {
      assert.equal((await h2.send('initialize', { protocolVersion: odd })).result.protocolVersion, '2025-06-18', String(odd));
    }
    assert.equal((await h2.send('initialize', {})).result.protocolVersion, '2025-06-18');
    assert.equal((await h2.send('initialize')).result.protocolVersion, '2025-06-18');
  });

  test('a message without an id is never answered, whatever its method', async () => {
    const h2 = await startHelper();
    const before = h2.stdoutLines.length;
    for (const method of ['initialize', 'tools/list', 'tools/call', 'ping', 'resources/list', 'no/such/method']) {
      h2.notify(method, { name: 'people_find', arguments: {}, protocolVersion: '2025-06-18' });
    }
    await sleep(300);
    assert.equal(h2.stdoutLines.length, before, 'nothing was written for a notification');
    assert.deepEqual((await h2.send('ping')).result, {}, 'and the helper still answers requests');
  });

  test('two calls waiting under one request id: the second is dropped with a line in the log and nothing is written for it, so the first call’s answer is never confused with another', async () => {
    const h2 = await startHelper();
    const tab = await openTab(h2);
    const write = (id, query) => h2.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'people_find', arguments: { query } } }) + '\n');
    write('same', 'first');
    const call = await tab.next();
    assert.equal(call.input.query, 'first');
    write('same', 'second');
    await sleep(250);
    const lines = () => h2.stdoutLines.map((l) => JSON.parse(l)).filter((m) => m.id === 'same');
    assert.equal(lines().length, 0, 'nothing at all was written under that id, not even an error the client could take for the first call’s answer');
    assert.match(h2.stderr, /dropped a tools\/call: its request id is already in use/);
    await tab.none();                                 // the second never reached the tab
    await tab.post({ ok: true, command: 'people.find', message: 'first one' }, call.id);
    await sleep(150);
    assert.equal(lines().length, 1, 'exactly one answer under the id');
    assert.equal(lines()[0].error, undefined);
    assert.equal(JSON.parse(lines()[0].result.content[0].text).message, 'first one', 'and it is the first call’s');
    assert.deepEqual((await h2.send('ping')).result, {}, 'the helper still answers');
  });

  test('an unknown method is "method not found"', async () => {
    const r = await h.send('resources/list');
    assert.equal(r.error.code, -32601);
  });

  test('tools/list: names are MCP-safe, dryRun is on write tools only, annotations match the commands', async () => {
    const r = await h.send('tools/list');
    const tools = r.result.tools;
    const commands = require('../../connector/tools.json');
    assert.equal(tools.length, commands.length + 1);
    tools.forEach((t) => assert.match(t.name, /^[A-Za-z0-9_-]+$/));
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.ok(by.connector_status, 'the helper’s own tool is listed');
    assert.equal(by.connector_status.annotations.readOnlyHint, true);
    assert.equal('dryRun' in by.connector_status.inputSchema.properties, false);
    for (const c of commands) {
      const t = by[c.name.replace(/\./g, '_')];
      assert.ok(t, c.name);
      assert.equal(t.title, c.title);
      assert.deepEqual(t.annotations, { title: c.title, readOnlyHint: !!c.readOnly, destructiveHint: !!c.destructive }, c.name);
      assert.equal(t.inputSchema.type, 'object');
      if (c.readOnly) {
        assert.equal('dryRun' in (t.inputSchema.properties || {}), false, c.name + ' is a lookup and has no dry run');
        assert.equal(t.description, c.description);
      } else {
        assert.equal(t.inputSchema.properties.dryRun.type, 'boolean', c.name);
        assert.ok(t.description.endsWith('Set dryRun to true to see what this would do without changing anything.'), c.name);
        assert.ok(!('dryRun' in (c.inputSchema.properties || {})), 'the snapshot itself has no dryRun');
      }
    }
    assert.equal(by.people_find.annotations.readOnlyHint, true);
    assert.equal(by.people_retire.annotations.destructiveHint, true);
    assert.equal(by.people_create.annotations.destructiveHint, false);
  });

  test('a call with no tab connected says so, as an error', async () => {
    const r = await h.callTool('people_find', { query: 'x' });
    assert.equal(r.result.isError, true);
    assert.equal(toolText(r), NOT_CONNECTED);
    const s = await h.callTool('connector_status', {});
    assert.equal(s.result.isError, false);
    const status = JSON.parse(toolText(s));
    assert.equal(status.connected, false);
    assert.equal(status.port, h.port);
    assert.match(status.pairingCode, /same pairing code you gave this extension/);
    assert.ok(!toolText(s).includes(CODE));
    assert.ok(!/pairing-code|\.core-facility-connector|\/home|\\Users/.test(toolText(s)), 'no file path is given to the assistant');
  });

  test('an unknown tool is a protocol error; arguments must be an object; dryRun must be a boolean', async () => {
    assert.equal((await h.callTool('nope_nothing', {})).error.code, -32602);
    assert.equal((await h.callTool('people_find', [])).result.isError, true);
    const r = await h.callTool('people_create', { name: 'A', dryRun: 'yes' });
    assert.equal(r.result.isError, true);
    assert.match(toolText(r), /dryRun must be true or false/);
  });

  test('unparseable input gets a parse error and the helper keeps going', async () => {
    h.proc.stdin.write('this is not json\n');
    await sleep(100);
    assert.deepEqual((await h.send('ping')).result, {});
    assert.ok(h.stdoutLines.some((l) => JSON.parse(l).error && JSON.parse(l).error.code === -32700));
  });
});

describe('HTTP face', () => {
  let h;
  test('GET /hello with no nonce is detection only: it names the helper and proves nothing', async () => {
    h = await startHelper();
    const r = await request(h, 'GET', '/hello');
    assert.equal(r.status, 200);
    const body = JSON.parse(r.text);
    assert.equal(body.app, 'core-facility-connector');
    assert.equal(typeof body.version, 'string');
    assert.equal(body.proof, undefined);
    assert.equal(body.challenge, undefined);
    assert.equal(r.headers['access-control-allow-origin'], undefined, 'no cross-origin read of the bare answer');
  });

  test('GET /hello?nonce= proves the helper knows the code, bound to its port, and hands out a fresh challenge each time', async () => {
    const nonce = newNonce();
    const r = await request(h, 'GET', '/hello?nonce=' + nonce, { headers: { Origin: 'https://app.example' } });
    assert.equal(r.status, 200);
    const body = JSON.parse(r.text);
    assert.equal(body.proof, helperProof(CODE, h.port, nonce));
    assert.notEqual(body.proof, helperProof(CODE, h.port + 1, nonce), 'the port is part of the proof');
    assert.notEqual(body.proof, helperProof('some-other-code-0123456789', h.port, nonce));
    assert.match(body.challenge, /^[0-9a-f]{64}$/);
    assert.equal(r.headers['access-control-allow-origin'], 'https://app.example', 'the tab must be able to read the proof');
    const again = JSON.parse((await request(h, 'GET', '/hello?nonce=' + nonce)).text);
    assert.notEqual(again.challenge, body.challenge);
    assert.ok(!r.text.includes(CODE));
    for (const bad of ['', 'abc', 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65)]) {
      assert.equal((await request(h, 'GET', '/hello?nonce=' + bad)).status, 400, 'nonce "' + bad + '"');
    }
  });

  test('the two directions are labelled apart: the tab’s token for a challenge is not the helper’s proof for the same text', async () => {
    const c = newNonce();
    const proof = JSON.parse((await request(h, 'GET', '/hello?nonce=' + c)).text).proof;
    assert.notEqual(proof, tabToken(CODE, h.port, c));
  });

  test('without a session token, or with a wrong one, every other request is 401 and says nothing', async () => {
    const hh = await startHelper();
    const hello = await handshake(hh);
    const other = await handshake(hh);
    const goodToken = hello.bearer.split('.')[1];
    for (const [method, p, headers] of [
      ['GET', '/events', {}],
      ['GET', '/events?token=wrong-wrong-wrong', {}],
      ['GET', '/events?token=' + CODE, {}],
      ['GET', '/events?token=' + hello.bearer, {}],          // a valid bearer, but in the URL: never read from there
      ['GET', '/events', { Authorization: 'Bearer ' + CODE }],
      ['GET', '/events', { Authorization: 'Bearer ' + hello.challenge + '.' + 'f'.repeat(64) }],
      ['GET', '/events', { Authorization: 'Bearer ' + other.challenge + '.' + goodToken }],    // a token made for a different challenge
      ['GET', '/events', { Authorization: 'Basic ' + hello.bearer }],
      ['POST', '/result', {}],
      ['POST', '/result', { Authorization: 'Bearer wrong-wrong-wrong' }],
      ['POST', '/result', { Authorization: 'Bearer ' + CODE }],
      ['POST', '/result', { Authorization: 'Bearer ' + hello.bearer }],     // no stream is open, so no session exists
      ['GET', '/anything-else', {}],
      ['POST', '/hello', {}]
    ]) {
      const r = await request(hh, method, p, { headers, body: method === 'POST' ? '{}' : undefined });
      assert.equal(r.status, 401, method + ' ' + p);
      assert.equal(r.text, '', method + ' ' + p + ' leaks nothing');
      assert.equal(r.headers['access-control-allow-origin'], undefined);
    }
    assert.equal((await openTab(hh, { bearer: hello.bearer })).status, 200, 'and the right bearer still works after all that');
  });

  test('a challenge works once, and not after it expires', async () => {
    const hh = await startHelper({ env: { CFT_CHALLENGE_TTL_MS: '400' } });
    const a = await handshake(hh);
    const first = await openTab(hh, { bearer: a.bearer });
    assert.equal(first.status, 200);
    first.close();
    await sleep(100);
    const replay = await openTab(hh, { bearer: a.bearer });
    assert.equal(replay.status, 401, 'a spent challenge is refused');
    const b = await handshake(hh);
    await sleep(600);
    assert.equal((await openTab(hh, { bearer: b.bearer })).status, 401, 'an expired challenge is refused');
  });

  test('the session token dies when its stream closes: a late result is refused', async () => {
    const hh = await startHelper();
    const tab = await openTab(hh);
    const pending = hh.callTool('people_find', { query: 'x' });
    const call = await tab.next();
    assert.equal((await tab.post({ ok: true }, 'not-a-call')).status, 409, 'while open the token is good');
    tab.close();
    await pending;
    await sleep(100);
    assert.equal((await tab.post({ ok: true, command: 'people.find' }, call.id)).status, 401);
  });

  test('a new stream replaces the old one and the old token stops working', async () => {
    const hh = await startHelper();
    const one = await openTab(hh);
    const two = await openTab(hh);
    await one.next('replaced');
    assert.equal((await one.post({ ok: true }, 'x')).status, 401, 'the replaced tab’s token is dead');
    assert.equal((await two.post({ ok: true }, 'x')).status, 409, 'the new one is live');
  });

  test('a challenge is recognised without being kept: any number of /hello calls cannot push the tab’s challenge out', async () => {
    const hh = await startHelper();
    const first = await handshake(hh);
    for (let i = 0; i < 300; i++) await request(hh, 'GET', '/hello?nonce=' + newNonce());
    assert.equal((await openTab(hh, { bearer: first.bearer })).status, 200, 'the oldest challenge still works after 300 more were handed out');
  });

  test('a challenge the helper did not issue, or one that was altered, is refused: its expiry and its random part are covered by a key only the helper has', async () => {
    const hh = await startHelper();
    const good = await handshake(hh);
    const flip = (hex, at) => hex.slice(0, at) + (hex[at] === '0' ? '1' : '0') + hex.slice(at + 1);
    const tokenFor = (challenge) => challenge + '.' + tabToken(CODE, hh.port, challenge);
    // Every position of the challenge counts: random part, expiry, and the helper's own mark.
    for (const at of [0, 19, 20, 31, 32, 63]) {
      assert.equal((await openTab(hh, { bearer: tokenFor(flip(good.challenge, at)) })).status, 401, 'position ' + at + ' altered');
    }
    // An expiry pushed far into the future, with the original mark.
    const longer = good.challenge.slice(0, 20) + 'ffffffffffff' + good.challenge.slice(32);
    assert.equal((await openTab(hh, { bearer: tokenFor(longer) })).status, 401, 'a longer life cannot be given to a challenge');
    // 64 hex characters of the tab’s own making, and one issued by another helper.
    assert.equal((await openTab(hh, { bearer: tokenFor(newNonce()) })).status, 401, 'a made-up challenge');
    const other = await startHelper();
    const theirs = (await handshake(other)).challenge;
    assert.equal((await openTab(hh, { bearer: tokenFor(theirs) })).status, 401, 'another helper’s challenge');
    assert.equal((await openTab(hh, { bearer: good.bearer })).status, 200, 'and the real one still works after all that');
  });

  test('a spent challenge stays spent until it would have expired anyway, and spending one does not touch the others', async () => {
    const hh = await startHelper();
    const a = await handshake(hh);
    const b = await handshake(hh);
    const first = await openTab(hh, { bearer: a.bearer });
    assert.equal(first.status, 200);
    first.close();
    await sleep(100);
    assert.equal((await openTab(hh, { bearer: a.bearer })).status, 401, 'used once');
    assert.equal((await openTab(hh, { bearer: b.bearer })).status, 200, 'the other is untouched');
  });

  test('there is no lockout: failed authentications, from anywhere, never turn the real tab away, and its answer to a call still gets through', async () => {
    const hh = await startHelper();
    const tab = await openTab(hh);
    const pending = hh.callTool('people_create', { name: 'Zed' });
    const call = await tab.next();
    // What a web page can do with no-cors fetches: any number of requests with no token or a wrong one.
    for (let i = 0; i < 60; i++) {
      const bad = await request(hh, i % 2 ? 'GET' : 'POST', i % 2 ? '/events' : '/result', { headers: { Origin: 'https://evil.example', Authorization: i % 3 ? 'Bearer nope' : '' }, body: i % 2 ? undefined : '{}' });
      assert.equal(bad.status, 401, 'attempt ' + i + ' is a plain 401, never a 429');
    }
    const answer = { ok: true, command: 'people.create', message: 'made' };
    const r = await tab.post(answer, call.id);
    assert.equal(r.status, 200, 'the real tab’s answer is taken');
    assert.deepEqual(JSON.parse(toolText(await pending)), answer, 'and reaches the assistant');
    // A new handshake and stream work too, straight after.
    assert.equal((await openTab(hh)).status, 200);
    assert.equal((await request(hh, 'GET', '/hello')).status, 200);
    assert.equal((await request(hh, 'OPTIONS', '/events')).status, 204);
  });

  test('a Host header other than 127.0.0.1:<port> or localhost:<port> is refused (DNS rebinding)', async () => {
    for (const host of ['evil.example', 'evil.example:' + h.port, '127.0.0.1', '127.0.0.1:1', '0.0.0.0:' + h.port]) {
      for (const p of ['/hello', '/hello?nonce=' + newNonce(), '/events']) {
        const r = await request(h, 'GET', p, { host });
        assert.equal(r.status, 403, host + ' ' + p);
        assert.ok(!r.text.includes(CODE));
      }
    }
    assert.equal((await request(h, 'GET', '/hello', { host: 'localhost:' + h.port })).status, 200);
    assert.equal((await request(h, 'OPTIONS', '/events', { host: 'evil.example' })).status, 403);
  });

  test('a preflight is answered without a token; the origin is echoed only for a request with a valid session', async () => {
    const pre = await request(h, 'OPTIONS', '/result', { headers: { Origin: 'https://app.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization, content-type' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers['access-control-allow-origin'], 'https://app.example');
    assert.match(pre.headers['access-control-allow-headers'], /authorization/);
    assert.match(pre.headers['access-control-allow-headers'], /content-type/);
    const noToken = await request(h, 'POST', '/result', { headers: { Origin: 'https://app.example', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(noToken.status, 401);
    assert.equal(noToken.headers['access-control-allow-origin'], undefined);
    const tab = await openTab(h, { headers: { Origin: 'https://app.example' } });
    assert.equal(tab.status, 200);
    assert.equal(tab.headers['access-control-allow-origin'], 'https://app.example');
    assert.match(tab.headers['content-type'], /text\/event-stream/);
    tab.close();
  });

  test('a body over 2 MB is refused', async () => {
    const tab = await openTab(h);
    const r = await request(h, 'POST', '/result', { headers: { Authorization: 'Bearer ' + tab.bearer, 'Content-Type': 'application/json' }, body: '{"id":"x","result":{"pad":"' + 'a'.repeat(2 * 1024 * 1024 + 10) + '"}}' }).catch((e) => ({ status: 'reset:' + e.code }));
    assert.ok(r.status === 413 || String(r.status).startsWith('reset'), 'got ' + r.status);
    tab.close();
  });

  test('the helper listens on 127.0.0.1 only', async () => {
    const other = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (!other) return;                      // a machine with no other address has nothing to check
    await assert.rejects(new Promise((resolve, reject) => {
      const req = http.request({ host: other.address, port: h.port, path: '/hello', timeout: 1000 }, resolve);
      req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout'))); req.end();
    }));
  });
});

describe('a call travels to the tab and back', () => {
  test('the tab receives { id, name, input, dryRun } and its answer becomes the tool result', async () => {
    const h = await startHelper();
    const tab = await openTab(h);
    assert.equal(tab.status, 200);
    assert.deepEqual(await tab.next('ready'), {});
    assert.equal(JSON.parse(toolText(await h.callTool('connector_status', {}))).connected, true);

    const pending = h.callTool('people_find', { query: 'Ann' });
    const call = await tab.next();
    assert.deepEqual(Object.keys(call).sort(), ['dryRun', 'id', 'input', 'name']);
    assert.equal(call.name, 'people.find');
    assert.deepEqual(call.input, { query: 'Ann' });
    assert.equal(call.dryRun, false);
    const answer = { ok: true, command: 'people.find', message: '1 match', data: { people: [{ id: 3, name: 'Ann' }] } };
    assert.equal((await tab.post(answer, call.id)).status, 200);
    const r = await pending;
    assert.equal(r.result.isError, false);
    assert.deepEqual(JSON.parse(toolText(r)), answer);
  });

  test('dryRun is taken out of the arguments and travels beside them; a refusal is an error result', async () => {
    const h = await startHelper();
    const tab = await openTab(h);
    const pending = h.callTool('people_create', { name: 'Zed', dryRun: true });
    const call = await tab.next();
    assert.equal(call.name, 'people.create');
    assert.deepEqual(call.input, { name: 'Zed' });
    assert.equal(call.dryRun, true);
    const refusal = { ok: false, command: 'people.create', errors: [{ code: 'x', message: 'no' }] };
    await tab.post(refusal, call.id);
    const r = await pending;
    assert.equal(r.result.isError, true);
    assert.deepEqual(JSON.parse(toolText(r)), refusal);
  });

  test('a result for a call nobody is waiting for is refused, and a malformed one too', async () => {
    const h = await startHelper();
    const tab = await openTab(h);
    assert.equal((await tab.post({ ok: true }, 'no-such-call')).status, 409);
    const r = await request(h, 'POST', '/result', { headers: { Authorization: 'Bearer ' + tab.bearer }, body: '{"id":1}' });
    assert.equal(r.status, 400);
    const r2 = await request(h, 'POST', '/result', { headers: { Authorization: 'Bearer ' + tab.bearer }, body: 'nope' });
    assert.equal(r2.status, 400);
  });

  test('calls reach the tab one at a time: the second waits until the first is answered', async () => {
    const h = await startHelper();
    const tab = await openTab(h);
    const first = h.callTool('people_find', { query: 'one' });
    const second = h.callTool('people_find', { query: 'two' });
    const c1 = await tab.next();
    assert.equal(c1.input.query, 'one');
    await tab.none();                                  // the second is held back
    await tab.post({ ok: true, command: 'people.find', message: 'one' }, c1.id);
    const c2 = await tab.next();
    assert.equal(c2.input.query, 'two');
    await tab.post({ ok: true, command: 'people.find', message: 'two' }, c2.id);
    assert.equal(JSON.parse(toolText(await first)).message, 'one');
    assert.equal(JSON.parse(toolText(await second)).message, 'two');
  });

  test('the pairing code never appears in anything the helper writes to the assistant, even if a tab echoes it', async () => {
    const h = await startHelper();
    const tab = await openTab(h);
    const pending = h.callTool('people_find', { query: 'x' });
    const call = await tab.next();
    await tab.post({ ok: true, command: 'people.find', message: 'the code is ' + CODE, data: { echoed: CODE } }, call.id);
    const r = await pending;
    assert.ok(!toolText(r).includes(CODE));
    assert.match(toolText(r), /\[removed\]/);
    await h.send('tools/list');
    await h.callTool('connector_status', {});
    assert.ok(h.stdoutLines.length >= 3);
    h.stdoutLines.forEach((l) => assert.ok(!l.includes(CODE), 'the code is on stdout'));
    assert.ok(!h.stderr.includes(CODE), 'the code is in the log');
  });

  test('a second tab replaces the first, which is told; the first does not get calls any more', async () => {
    const h = await startHelper();
    const one = await openTab(h);
    const two = await openTab(h);
    await one.next('replaced');
    await sleep(100);
    assert.equal(one.closed, true);
    const pending = h.callTool('people_find', { query: 'x' });
    const call = await two.next();
    await one.none();
    await two.post({ ok: true, command: 'people.find', message: 'm' }, call.id);
    assert.equal((await pending).result.isError, false);
  });

  test('losing the tab mid-call answers with a lost-connection error; the next call finds no tab', async () => {
    const h = await startHelper();
    const tab = await openTab(h);
    const pending = h.callTool('people_create', { name: 'Zed' });
    await tab.next();
    tab.close();
    const r = await pending;
    assert.equal(r.result.isError, true);
    assert.match(toolText(r), /connection to Core Facility Tracker was lost/);
    await sleep(100);
    assert.equal(toolText(await h.callTool('people_find', {})), NOT_CONNECTED);
  });

  test('a call the person never answers gives up (the tab is told to cancel) and the next one proceeds', async () => {
    const h = await startHelper({ env: { CFT_CALL_TIMEOUT_MS: '300' } });
    const tab = await openTab(h);
    const slow = h.callTool('people_create', { name: 'Zed' });
    const after = h.callTool('people_find', { query: 'next' });
    const c1 = await tab.next();
    const cancel = await tab.next('cancel');
    assert.equal(cancel.id, c1.id);
    const r = await slow;
    assert.equal(r.result.isError, true);
    assert.match(toolText(r), /^The request was not approved in time, so it was withdrawn and nothing was changed\./);
    assert.match(toolText(r), /Do not send the same request again straight away: ask the person to look at Core Facility Tracker/);
    assert.match(toolText(r), /Recent Assistant Changes/);
    const c2 = await tab.next();
    assert.equal(c2.input.query, 'next');
    await tab.post({ ok: true, command: 'people.find', message: 'later' }, c2.id);
    assert.equal(JSON.parse(toolText(await after)).message, 'later');
    // An answer that comes after the helper gave up is turned away.
    assert.equal((await tab.post({ ok: true }, c1.id)).status, 409);
  });

  test('a client that cancels a queued request is not answered, and the call never reaches the tab', async () => {
    const h = await startHelper();
    const tab = await openTab(h);
    const first = h.callTool('people_find', { query: 'one' });      // JSON-RPC id 1
    h.callTool('people_find', { query: 'two' });                    // id 2: queued behind the first, never answered
    const c1 = await tab.next();
    h.notify('notifications/cancelled', { requestId: 2 });
    await sleep(100);
    await tab.post({ ok: true, command: 'people.find', message: 'one' }, c1.id);
    await first;
    await tab.none();
    assert.deepEqual((await h.send('ping')).result, {});
    assert.ok(!h.stdoutLines.some((l) => JSON.parse(l).id === 2), 'the withdrawn request got no answer');
  });

  test('a client that cancels the request now on screen is not answered; the tab is told to cancel, and a late Allow is turned away', async () => {
    const h = await startHelper();
    const tab = await openTab(h);
    const pending = h.callTool('people_create', { name: 'Zed' });      // JSON-RPC id 1, now with the tab
    const call = await tab.next();
    h.notify('notifications/cancelled', { requestId: 1, reason: 'gave up' });
    const cancel = await tab.next('cancel');
    assert.equal(cancel.id, call.id);
    await sleep(100);
    assert.equal((await tab.post({ ok: true, command: 'people.create', message: 'too late' }, call.id)).status, 409, 'an answer after the withdrawal is turned away');
    assert.ok(!h.stdoutLines.some((l) => JSON.parse(l).id === 1), 'the withdrawn request got no answer');
    void pending;
    // The next call goes through: the withdrawn one no longer holds the line.
    const next = h.callTool('people_find', { query: 'x' });
    const c2 = await tab.next();
    await tab.post({ ok: true, command: 'people.find', message: 'fine' }, c2.id);
    assert.equal(JSON.parse(toolText(await next)).message, 'fine');
  });

  test('a call that carries a progress token gets a progress notification every so often while it waits, increasing, and none afterwards', async () => {
    const h = await startHelper({ env: { CFT_PROGRESS_MS: '80' } });
    const tab = await openTab(h);
    const pending = h.send('tools/call', { name: 'people_create', arguments: { name: 'Zed' }, _meta: { progressToken: 'tok-1' } });
    const call = await tab.next();
    await sleep(450);
    const progress = () => h.stdoutLines.map((l) => JSON.parse(l)).filter((m) => m.method === 'notifications/progress');
    const seen = progress();
    assert.ok(seen.length >= 3, 'expected at least 3 progress notifications, saw ' + seen.length);
    seen.forEach((m) => {
      assert.equal(m.id, undefined, 'a notification has no id');
      assert.equal(m.params.progressToken, 'tok-1');
      assert.equal(typeof m.params.message, 'string');
    });
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i].params.progress > seen[i - 1].params.progress, 'progress must increase');
    await tab.post({ ok: true, command: 'people.create', message: 'done' }, call.id);
    assert.equal(JSON.parse(toolText(await pending)).message, 'done');
    const total = progress().length;
    await sleep(300);
    assert.equal(progress().length, total, 'no progress after the call finished');
  });

  test('an integer progress token works (0 included); without a token, or with a bad one, no progress is sent', async () => {
    const h = await startHelper({ env: { CFT_PROGRESS_MS: '60' } });
    const tab = await openTab(h);
    const progress = () => h.stdoutLines.map((l) => JSON.parse(l)).filter((m) => m.method === 'notifications/progress');
    const zero = h.send('tools/call', { name: 'people_create', arguments: { name: 'A' }, _meta: { progressToken: 0 } });
    const c1 = await tab.next();
    await sleep(200);
    assert.ok(progress().length >= 1);
    assert.ok(progress().every((m) => m.params.progressToken === 0));
    await tab.post({ ok: true, command: 'people.create', message: 'a' }, c1.id);
    await zero;
    const before = progress().length;
    for (const meta of [undefined, {}, { progressToken: { x: 1 } }, { progressToken: 1.5 }, { progressToken: null }]) {
      const p = h.send('tools/call', { name: 'people_create', arguments: { name: 'B' }, _meta: meta });
      const c = await tab.next();
      await sleep(180);
      await tab.post({ ok: true, command: 'people.create', message: 'b' }, c.id);
      await p;
    }
    assert.equal(progress().length, before, 'nothing new was sent');
  });

  test('a call the client cancels stops its progress notifications', async () => {
    const h = await startHelper({ env: { CFT_PROGRESS_MS: '60' } });
    const tab = await openTab(h);
    h.send('tools/call', { name: 'people_create', arguments: { name: 'Zed' }, _meta: { progressToken: 'gone' } });
    await tab.next();
    await sleep(200);
    h.notify('notifications/cancelled', { requestId: 1 });
    await tab.next('cancel');
    await sleep(100);
    const count = () => h.stdoutLines.map((l) => JSON.parse(l)).filter((m) => m.method === 'notifications/progress').length;
    const at = count();
    assert.ok(at >= 1);
    await sleep(300);
    assert.equal(count(), at);
  });

  test('the events stream carries a keep-alive comment', async () => {
    const h = await startHelper({ env: { CFT_HEARTBEAT_MS: '100' } });
    const tab = await openTab(h);
    await sleep(350);
    assert.ok(tab.events.filter((e) => e.event === 'comment').length >= 2);
  });
});

describe('the pairing code', () => {
  test('with no CFT_PAIRING_CODE, 24 characters are generated into ~/.core-facility-connector/pairing-code (mode 600) and reused', async () => {
    const h = await startHelper({ code: null });
    const file = path.join(h.home, '.core-facility-connector', 'pairing-code');
    const code = fs.readFileSync(file, 'utf8').trim();
    assert.equal(code.length, 24);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const status = JSON.parse(toolText(await h.callTool('connector_status', {})));
    assert.ok(!JSON.stringify(status).includes(file), 'the assistant is not told where the file is');
    assert.ok(!JSON.stringify(status).includes(code), 'or given the code');
    assert.ok(h.stderr.includes(file), 'the person is told where the file is, in the helper’s own log');
    assert.ok(!h.stderr.includes(code));
    const tab = await openTab(h, { code, helperCode: code });
    assert.equal(tab.status, 200, 'the generated code works');
    tab.close();
    h.stop();
    // A second start with the same home reads the same code instead of making another.
    const again = await startHelper({ code: null, env: { HOME: h.home, USERPROFILE: h.home } });
    assert.equal(fs.readFileSync(file, 'utf8').trim(), code);
    const tab2 = await openTab(again, { code, helperCode: code });
    assert.equal(tab2.status, 200);
    tab2.close();
  });

  const PROBLEM = 'The Pairing Code in the extension\'s settings is missing or shorter than 20 characters. In Core Facility Tracker open Settings, Assistant Connection, press Generate Code, paste the code into the extension\'s settings, and restart the extension.';

  test('a CFT_PAIRING_CODE that is shorter than 20 characters, or an unfilled extension placeholder, does not stop the helper: no port is opened, and every tool says in plain words what to do', async () => {
    for (const bad of ['short', 'nineteen-chars-long', '${user_config.pairing_code}', '${user_config.pairing_code} and more than twenty']) {
      const hh = await startHelper({ code: bad, waitForHttp: false });
      await sleep(400);
      assert.equal(hh.proc.exitCode, null, 'it keeps running: ' + bad);
      // The MCP side answers.
      const init = await hh.send('initialize', { protocolVersion: '2025-06-18' });
      assert.equal(init.result.serverInfo.name, 'core-facility-tracker');
      assert.ok((await hh.send('tools/list')).result.tools.length > 10, 'the tools are still listed');
      // Every tool, the helper's own included, answers with the same sentence, as an error.
      for (const [tool, args] of [['connector_status', {}], ['people_find', { query: 'x' }], ['bookings_create', { title: 'T', date: '2027-01-01' }]]) {
        const r = await hh.callTool(tool, args);
        assert.equal(r.result.isError, true, tool);
        assert.equal(toolText(r), PROBLEM, tool);
      }
      // The HTTP port is not open at all.
      await assert.rejects(request(hh, 'GET', '/hello'), /ECONNREFUSED|ECONNRESET/, 'nothing listens on the port');
      // The developer's message goes to stderr, without the rejected value.
      assert.match(hh.stderr, /CFT_PAIRING_CODE/);
      assert.match(hh.stderr, /not listening for the app/);
      if (bad.length > 10) {            // (a word like "short" is inside the sentences themselves)
        assert.ok(!hh.stderr.includes(bad), 'the rejected value is not echoed in the log');
        assert.ok(!toolText(await hh.callTool('connector_status', {})).includes(bad), 'nor to the assistant');
      }
    }
    assert.equal('nineteen-chars-long'.length, 19);
    assert.equal('twenty-chars-exactly'.length, 20);
    const ok = await startHelper({ code: 'twenty-chars-exactly' });
    assert.equal(ok.proc.exitCode, null, 'a 20-character code starts the helper');
    assert.equal((await request(ok, 'GET', '/hello')).status, 200, 'and it listens');
    assert.equal(JSON.parse(toolText(await ok.callTool('connector_status', {}))).helperListening, true);
  });

  test('a stored pairing file shorter than 20 characters is replaced by a generated one', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cft-home-'));
    tempDirs.push(home);
    fs.mkdirSync(path.join(home, '.core-facility-connector'), { recursive: true });
    fs.writeFileSync(path.join(home, '.core-facility-connector', 'pairing-code'), 'oldcode123\n');
    const h2 = await startHelper({ code: null, env: { HOME: home, USERPROFILE: home } });
    assert.equal(fs.readFileSync(path.join(home, '.core-facility-connector', 'pairing-code'), 'utf8').trim().length, 24);
    assert.ok(h2.proc.exitCode === null);
  });

  test('a port setting left as the extension placeholder, or empty, means the default port; a real bad port still stops the helper', async () => {
    // Free the default port check is not needed: only that the helper reports it is listening there or that it starts at all.
    for (const odd of ['${user_config.port}', '  ']) {
      const proc = spawn(process.execPath, [SERVER], { env: Object.assign({}, process.env, { CFT_PORT: odd, CFT_PAIRING_CODE: CODE }), stdio: ['pipe', 'pipe', 'pipe'] });
      let err = '';
      proc.stderr.on('data', (d) => { err += d; });
      await sleep(600);
      const stillRunning = proc.exitCode === null;
      proc.kill();
      assert.ok(stillRunning || /already in use/.test(err), 'it did not reject the setting: ' + err);
      assert.ok(!/must be a whole number/.test(err), odd);
      assert.match(err, /127\.0\.0\.1:47821|already in use/);
    }
    const bad = spawn(process.execPath, [SERVER], { env: Object.assign({}, process.env, { CFT_PORT: 'abc', CFT_PAIRING_CODE: CODE }), stdio: ['pipe', 'pipe', 'pipe'] });
    let err2 = '';
    bad.stderr.on('data', (d) => { err2 += d; });
    assert.equal(await new Promise((r) => bad.on('exit', r)), 1);
    assert.match(err2, /whole number from 1 to 65535/);
  });

  test('the helper exits when its stdin closes', async () => {
    const h = await startHelper();
    h.proc.stdin.end();
    assert.equal(await h.exited, 0);
  });
});
