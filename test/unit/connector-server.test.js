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

// Waits until fn() gives something truthy and hands it back.
async function until(fn, ms = 5000, what = 'the condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await sleep(20);
  }
}

/* Starts the helper and gives back a handle for both faces. With `port`, it is started on that port, which
   another copy (or another program) may already hold: see "several copies, one port". */
async function startHelper({ env = {}, code = CODE, waitForHttp = true, port: givenPort } = {}) {
  const port = givenPort === undefined ? await freePort() : givenPort;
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
  if (givenPort !== undefined) {
    // On a port that was chosen for it, /hello may be answered by whoever holds the port already, so it says
    // nothing about this copy. Its own log does: it listens, or it passes its requests on, or it could not
    // tell who holds the port and keeps trying.
    if (waitForHttp) await until(() => /listening on 127\.0\.0\.1|requests are passed on|keeps trying the port/.test(stderr), 8000, 'the copy to say what it found on port ' + port + '; it said: ' + stderr);
    return h;
  }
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

/* ---------------- Several copies, one port ----------------
 * Claude Desktop may start more than one copy of the helper, and only one process can hold the port the tab
 * connects to. These start two or three real copies on one port: the one that holds it serves the tab, the
 * others pass their calls on to it over /peer/call and take the port over when it stops.
 */

// The label a copy puts on its requests to the copy that holds the port, written out independently of the
// helper like the two above (see "Handshake" in the header of connector/server.js).
const peerToken = (code, port, challenge) => hmac(code, 'cft-peer-v1|' + port + '|' + challenge);
const OTHER_CODE = 'another-pairing-code-5678';
// A copy that found the port taken tries it again every 100 ms here, not every two seconds.
const SHARE = { CFT_REBIND_MS: '100', CFT_PEER_PROBE_MS: '2000' };
const VIA_ANOTHER_COPY = 'Core Facility Tracker is open and connected, through another copy of this helper that holds the port.';
const LOST = 'The connection to Core Facility Tracker was lost before it answered. Check the app to see whether the change was made.';
const TOO_LARGE = 'The request is too large to pass on to Core Facility Tracker. Send less in one request.';
const portForeign = (port) => `Port ${port} on this computer is in use by another program, so this helper cannot reach Core Facility Tracker. Close that program, or choose another port in the extension's settings and the same one in Settings, Assistant Connection, in the app.`;
const portNotReached = (port) => `The helper could not use port ${port} just now. Try again in a moment. If it keeps happening, quit Claude Desktop completely and start it again.`;
const portOtherCode = (port) => `Port ${port} is held by what looks like another copy of this helper that was started with a different pairing code, so this copy cannot use its connection. Give every copy of the extension the same Pairing Code, then quit Claude Desktop completely and start it again.`;
const portOlder = (port) => `Port ${port} is held by an older copy of this helper, which cannot share its connection. Quit Claude Desktop completely and start it again, so that every copy is the current version.`;

const standIns = [];
after(() => standIns.forEach((close) => close()));

// Something that is not the helper holds a port: `server` is a net or an http server. Gives back close(),
// which also drops the connections it has open, as a program that quits does.
function hold(server, port) {
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); });
  let closing = null;
  const close = () => {
    if (!closing) closing = new Promise((resolve) => { server.close(() => resolve()); sockets.forEach((s) => s.destroy()); });
    return closing;
  };
  standIns.push(close);
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(close)); });
}

// A stand-in for a helper that holds a port: it answers /hello as the real one does, with a proof made from
// `code`, and everything else with `status` and nothing more, unless `respond(path, bodyText)` gives
// { status, json } for it (no json: an empty answer), or { status, hang: true } to send the head of the answer and then
// nothing, never ending it. It keeps what it was sent.
async function standInHelper({ code = CODE, status = 401, respond } = {}) {
  const port = await freePort();
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const entry = { method: req.method, path: url.pathname, authorization: req.headers.authorization, body: '' };
    seen.push(entry);
    if (req.method === 'GET' && url.pathname === '/hello') {
      req.resume();
      const nonce = url.searchParams.get('nonce');
      const body = { app: 'core-facility-connector', version: '1.19.0' };
      if (nonce) Object.assign(body, { proof: helperProof(code, port, nonce), challenge: newNonce() });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
      return;
    }
    req.setEncoding('utf8');
    req.on('data', (c) => { entry.body += c; });
    req.on('end', () => {
      const own = respond ? respond(url.pathname, entry.body) : null;
      if (!own) { res.writeHead(status); res.end(''); return; }
      res.writeHead(own.status, { 'Content-Type': 'application/json; charset=utf-8' });
      if (own.hang) { res.flushHeaders(); return; }
      res.end(own.json === undefined ? '' : JSON.stringify(own.json));
    });
  });
  const close = await hold(server, port);
  return { port, seen, close };
}

// A program that answers /hello with 200 and the start of a body, then sends one byte now and then and never ends it.
function dripping() {
  return http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{');
    const drip = setInterval(() => { try { res.write(' '); } catch (_) { /* gone */ } }, 100);
    res.on('close', () => clearInterval(drip));
  });
}

// What another copy sends: the handshake's first two steps, then a token under the peer label, good once.
async function peerAuth(h, code = CODE) {
  const { challenge } = await handshake(h);
  return { challenge, authorization: 'Bearer ' + challenge + '.' + peerToken(code, h.port, challenge) };
}
function peerPost(h, urlPath, body, { authorization, headers = {}, host } = {}) {
  const all = Object.assign({ 'Content-Type': 'application/json' }, authorization ? { Authorization: authorization } : {}, headers);
  return request(h, 'POST', urlPath, { headers: all, host, body: typeof body === 'string' ? body : JSON.stringify(body === undefined ? {} : body) });
}
async function statusOf(h) {
  const r = await h.callTool('connector_status', {});
  assert.equal(r.result.isError, false);
  return { text: toolText(r), status: JSON.parse(toolText(r)) };
}
const listens = (h) => new RegExp('listening on 127\\.0\\.0\\.1:' + h.port + ';').test(h.stderr);
const noSecretIn = (h, ...secrets) => secrets.forEach((secret) => {
  h.stdoutLines.forEach((l) => assert.ok(!l.includes(secret), 'a pairing code is on stdout'));
  assert.ok(!h.stderr.includes(secret), 'a pairing code is in the log');
});

describe('several copies, one port', () => {
  test('ACCEPTANCE: two copies of the helper on one port, the app paired once: both clients can call projects_get and each gets its own answer, the one tab receives both calls, and the second copy stays running', async () => {
    const h1 = await startHelper({ env: SHARE });
    const h2 = await startHelper({ env: SHARE, port: h1.port });
    assert.equal(h2.proc.exitCode, null, 'the copy that found the port taken keeps running');
    assert.match(h2.stderr, new RegExp('Port ' + h1.port + ' is already in use'));
    assert.match(h2.stderr, /requests are passed on to it/);
    assert.ok(listens(h1) && !listens(h2), 'only the first holds the port');
    // Both speak MCP as any copy does.
    for (const h of [h1, h2]) {
      assert.equal((await h.send('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name, 'core-facility-tracker');
      assert.ok((await h.send('tools/list')).result.tools.some((t) => t.name === 'projects_get'));
    }
    const tab = await openTab(h1);                       // the app, paired once
    assert.equal(tab.status, 200);
    await tab.next('ready');
    const answerFor = (call) => ({ ok: true, command: 'projects.get', message: 'project ' + call.input.id, data: { project: { id: call.input.id } } });
    for (let round = 0; round < 3; round++) {
      const first = h1.callTool('projects_get', { id: 100 + round });
      const second = h2.callTool('projects_get', { id: 200 + round });
      const seen = [];
      for (let i = 0; i < 2; i++) {                        // one at a time, in whichever order they arrived
        const call = await tab.next();
        assert.equal(call.name, 'projects.get');
        assert.equal(call.dryRun, false);
        seen.push(call.input.id);
        assert.equal((await tab.post(answerFor(call), call.id)).status, 200);
      }
      assert.deepEqual(seen.sort(), [100 + round, 200 + round], 'the one tab received both calls');
      const r1 = await first;
      const r2 = await second;
      assert.equal(r1.result.isError, false);
      assert.equal(r2.result.isError, false);
      assert.deepEqual(JSON.parse(toolText(r1)), answerFor({ input: { id: 100 + round } }), 'the first client got its own answer');
      assert.deepEqual(JSON.parse(toolText(r2)), answerFor({ input: { id: 200 + round } }), 'the second client got its own answer');
    }
    await tab.none();
    assert.equal(tab.events.filter((e) => e.event === 'message').length, 6, 'each call reached the tab exactly once');
    assert.equal(tab.events.filter((e) => e.event === 'replaced').length, 0, 'the tab was never pushed aside');
    assert.equal(h2.proc.exitCode, null);
    assert.equal(h1.proc.exitCode, null);
    noSecretIn(h1, CODE);
    noSecretIn(h2, CODE);
  });

  test('connector_status from the second copy: not connected before the tab opens and connected after, helperListening true, viaAnotherCopy true, and no pairing code or file path in the text', async () => {
    const h1 = await startHelper({ env: SHARE });
    const h2 = await startHelper({ env: SHARE, port: h1.port });
    const before = await statusOf(h2);
    assert.equal(before.status.connected, false);
    assert.equal(before.status.helperListening, true, 'a helper holds the port and this copy can use it');
    assert.equal(before.status.viaAnotherCopy, true);
    assert.equal(before.status.port, h1.port);
    assert.equal(before.status.message, NOT_CONNECTED);
    const tab = await openTab(h1);
    await tab.next('ready');
    const after = await statusOf(h2);
    assert.equal(after.status.connected, true);
    assert.equal(after.status.helperListening, true);
    assert.equal(after.status.viaAnotherCopy, true);
    assert.equal(after.status.message, VIA_ANOTHER_COPY);
    // The copy that holds the port says nothing about another copy.
    const own = await statusOf(h1);
    assert.equal(own.status.connected, true);
    assert.equal(own.status.helperListening, true);
    assert.equal('viaAnotherCopy' in own.status, false);
    assert.equal(own.status.message, 'Core Facility Tracker is open and connected.');
    for (const s of [before, after]) {
      assert.match(s.status.pairingCode, /same pairing code you gave this extension/);
      assert.ok(!s.text.includes(CODE), 'the pairing code is not given to the assistant');
      assert.ok(!/pairing-code|\.core-facility-connector|\/home|\\Users/.test(s.text), 'no file path is given to the assistant');
      assert.ok(!s.text.includes(h2.home) && !s.text.includes(h1.home));
    }
    await tab.none();                                    // asking for the status sends the tab nothing
    tab.close();
    await until(async () => (await statusOf(h2)).status.connected === false, 3000, 'the second copy to see the tab gone');
    assert.equal((await statusOf(h2)).status.message, NOT_CONNECTED);
  });

  test('two copies started at the same moment: exactly one takes the port, the other passes its calls on, and both clients reach the tab', async () => {
    const port = await freePort();
    const [a, b] = await Promise.all([startHelper({ env: SHARE, port }), startHelper({ env: SHARE, port })]);
    // Usually one gets the port at once. On Linux two processes that ask for a port at the same instant can
    // each be refused, which leaves nobody holding it; each then tries again a moment later. Either way,
    // exactly one ends up with it and both keep running.
    await until(() => [a, b].some(listens), 3000, 'one of the two to take the port: ' + a.stderr + ' / ' + b.stderr);
    await sleep(300);                                    // several more tries by the other one
    assert.equal([a, b].filter(listens).length, 1, 'exactly one holds the port: ' + a.stderr + ' / ' + b.stderr);
    assert.ok(a.proc.exitCode === null && b.proc.exitCode === null);
    const tab = await openTab(a);                        // the port is the same whichever holds it
    assert.equal(tab.status, 200);
    for (const [h, id] of [[a, 1], [b, 2], [a, 3], [b, 4]]) {
      const pending = h.callTool('projects_get', { id });
      const call = await tab.next();
      assert.equal(call.input.id, id);
      await tab.post({ ok: true, command: 'projects.get', message: 'p' + id }, call.id);
      assert.equal(JSON.parse(toolText(await pending)).message, 'p' + id);
    }
    const statuses = [(await statusOf(a)).status, (await statusOf(b)).status];
    assert.ok(statuses.every((s) => s.connected === true && s.helperListening === true));
    assert.equal(statuses.filter((s) => s.viaAnotherCopy === true).length, 1);
  });

  test('two copies with no CFT_PAIRING_CODE and one home folder read the same generated code, so the second can use the first one’s connection', async () => {
    const h1 = await startHelper({ code: null, env: SHARE });
    const code = fs.readFileSync(path.join(h1.home, '.core-facility-connector', 'pairing-code'), 'utf8').trim();
    const h2 = await startHelper({ code: null, port: h1.port, env: Object.assign({ HOME: h1.home, USERPROFILE: h1.home }, SHARE) });
    assert.match(h2.stderr, /requests are passed on to it/);
    const tab = await openTab(h1, { code, helperCode: code });
    assert.equal(tab.status, 200);
    const pending = h2.callTool('people_find', { query: 'x' });
    const call = await tab.next();
    await tab.post({ ok: true, command: 'people.find', message: 'the code is ' + code }, call.id);
    const r = await pending;
    assert.equal(r.result.isError, false);
    assert.ok(!toolText(r).includes(code));
    assert.match(toolText(r), /\[removed\]/);
    noSecretIn(h2, code);
  });

  test('a call sent the moment a copy starts, before it knows whether it got the port, waits for that and is then passed on', async () => {
    const h1 = await startHelper({ env: SHARE });
    const tab = await openTab(h1);
    const h2 = await startHelper({ env: SHARE, port: h1.port, waitForHttp: false });
    const pending = h2.callTool('projects_get', { id: 7 });      // written to its stdin before it has tried the port
    const call = await tab.next();
    assert.deepEqual(call.input, { id: 7 });
    await tab.post({ ok: true, command: 'projects.get', message: 'seven' }, call.id);
    assert.equal(JSON.parse(toolText(await pending)).message, 'seven');
    assert.equal((await statusOf(h2)).status.viaAnotherCopy, true);
  });

  test('through the second copy: dryRun is taken out of the arguments and travels beside them, a refusal is an error result, a read-only tool never gets dryRun true, and a pairing code a tab echoes is [removed]', async () => {
    const h1 = await startHelper({ env: SHARE });
    const h2 = await startHelper({ env: SHARE, port: h1.port });
    const tab = await openTab(h1);
    let pending = h2.callTool('people_create', { name: 'Zed', dryRun: true });
    let call = await tab.next();
    assert.deepEqual(Object.keys(call).sort(), ['dryRun', 'id', 'input', 'name']);
    assert.equal(call.name, 'people.create');
    assert.deepEqual(call.input, { name: 'Zed' });
    assert.equal(call.dryRun, true);
    const refusal = { ok: false, command: 'people.create', errors: [{ code: 'x', message: 'no' }] };
    await tab.post(refusal, call.id);
    let r = await pending;
    assert.equal(r.result.isError, true);
    assert.deepEqual(JSON.parse(toolText(r)), refusal);

    // Without dryRun, and with dryRun false, the call is a real one.
    for (const args of [{ name: 'Zed' }, { name: 'Zed', dryRun: false }]) {
      pending = h2.callTool('people_create', args);
      call = await tab.next();
      assert.deepEqual(call.input, { name: 'Zed' });
      assert.equal(call.dryRun, false);
      const done = { ok: true, command: 'people.create', message: 'made', id: 4 };
      await tab.post(done, call.id);
      r = await pending;
      assert.equal(r.result.isError, false);
      assert.deepEqual(JSON.parse(toolText(r)), done);
    }

    // A dryRun that is not true or false is refused by the copy itself and goes nowhere.
    r = await h2.callTool('people_create', { name: 'A', dryRun: 'yes' });
    assert.equal(r.result.isError, true);
    assert.match(toolText(r), /dryRun must be true or false/);
    await tab.none();

    // A lookup has no dry run. What the tab is sent for it is what the holder's own client would send.
    const sentBy = async (h) => {
      const p = h.callTool('people_find', { query: 'x', dryRun: true });
      const c = await tab.next();
      await tab.post({ ok: true, command: 'people.find', message: 'the code is ' + CODE, data: { echoed: CODE } }, c.id);
      return { call: c, result: await p };
    };
    const own = await sentBy(h1);
    const passed = await sentBy(h2);
    assert.equal(passed.call.dryRun, false, 'a read-only tool never gets dryRun true');
    assert.equal(passed.call.name, 'people.find');
    assert.deepEqual(passed.call.input, own.call.input);
    assert.equal(passed.call.dryRun, own.call.dryRun);
    assert.ok(!toolText(passed.result).includes(CODE), 'the pairing code a tab echoed is taken out');
    assert.match(toolText(passed.result), /\[removed\]/);
    assert.equal(toolText(passed.result), toolText(own.result), 'and the text is the one the holder’s own client gets');
    await h2.send('tools/list');
    await statusOf(h2);
    noSecretIn(h1, CODE);
    noSecretIn(h2, CODE);
  });

  test('through the second copy: a call that carries a progress token still gets progress notifications while it waits, increasing, and none afterwards', async () => {
    const h1 = await startHelper({ env: SHARE });
    const h2 = await startHelper({ env: Object.assign({ CFT_PROGRESS_MS: '80' }, SHARE), port: h1.port });
    const tab = await openTab(h1);
    const pending = h2.send('tools/call', { name: 'people_create', arguments: { name: 'Zed' }, _meta: { progressToken: 'tok-2' } });
    const call = await tab.next();
    await sleep(450);
    const progress = () => h2.stdoutLines.map((l) => JSON.parse(l)).filter((m) => m.method === 'notifications/progress');
    const seen = progress();
    assert.ok(seen.length >= 3, 'expected at least 3 progress notifications, saw ' + seen.length);
    seen.forEach((m) => { assert.equal(m.id, undefined); assert.equal(m.params.progressToken, 'tok-2'); });
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i].params.progress > seen[i - 1].params.progress, 'progress must increase');
    await tab.post({ ok: true, command: 'people.create', message: 'done' }, call.id);
    assert.equal(JSON.parse(toolText(await pending)).message, 'done');
    const total = progress().length;
    await sleep(300);
    assert.equal(progress().length, total, 'no progress after the call finished');
    assert.equal(h1.stdoutLines.filter((l) => l.includes('notifications/progress')).length, 0, 'the holder’s own client is told nothing about another client’s call');
  });

  test('through the second copy: with no tab the call says the app is not connected; a tab lost mid-call is the lost-connection sentence', async () => {
    const h1 = await startHelper({ env: SHARE });
    const h2 = await startHelper({ env: SHARE, port: h1.port });
    for (const [tool, args] of [['people_find', { query: 'x' }], ['projects_get', { id: 1 }], ['people_create', { name: 'Zed', dryRun: true }]]) {
      const r = await h2.callTool(tool, args);
      assert.equal(r.result.isError, true, tool);
      assert.equal(toolText(r), NOT_CONNECTED, tool);
    }
    const tab = await openTab(h1);
    const pending = h2.callTool('people_create', { name: 'Zed' });
    await tab.next();
    tab.close();
    const r = await pending;
    assert.equal(r.result.isError, true);
    assert.equal(toolText(r), LOST);
    await sleep(100);
    assert.equal(toolText(await h2.callTool('people_find', {})), NOT_CONNECTED);
  });

  test('through the second copy: a call the person never answers gives up with the not-approved-in-time sentence, the tab is told to cancel, and the next call proceeds', async () => {
    const env = Object.assign({ CFT_CALL_TIMEOUT_MS: '300' }, SHARE);
    const h1 = await startHelper({ env });
    const h2 = await startHelper({ env, port: h1.port });
    const tab = await openTab(h1);
    const slow = h2.callTool('people_create', { name: 'Zed' });
    const c1 = await tab.next();
    const cancel = await tab.next('cancel');
    assert.equal(cancel.id, c1.id);
    const r = await slow;
    assert.equal(r.result.isError, true);
    assert.match(toolText(r), /^The request was not approved in time, so it was withdrawn and nothing was changed\./);
    assert.match(toolText(r), /Do not send the same request again straight away/);
    assert.equal((await tab.post({ ok: true }, c1.id)).status, 409, 'an answer after the helper gave up is turned away');
    const next = h2.callTool('people_find', { query: 'next' });
    const c2 = await tab.next();
    assert.equal(c2.input.query, 'next');
    await tab.post({ ok: true, command: 'people.find', message: 'later' }, c2.id);
    assert.equal(JSON.parse(toolText(await next)).message, 'later');
  });

  test('the second copy’s client cancels the request now on screen: the tab is told to cancel, the client gets no answer, a late Allow is turned away with 409, and the next call goes through', async () => {
    const h1 = await startHelper({ env: SHARE });
    const h2 = await startHelper({ env: SHARE, port: h1.port });
    const tab = await openTab(h1);
    const pending = h2.callTool('people_create', { name: 'Zed' });      // JSON-RPC id 1 of the second copy
    const call = await tab.next();
    h2.notify('notifications/cancelled', { requestId: 1, reason: 'gave up' });
    const cancel = await tab.next('cancel');
    assert.equal(cancel.id, call.id);
    await sleep(150);
    assert.equal((await tab.post({ ok: true, command: 'people.create', message: 'too late' }, call.id)).status, 409, 'an answer after the withdrawal is turned away');
    await sleep(100);
    assert.ok(!h2.stdoutLines.some((l) => JSON.parse(l).id === 1), 'the withdrawn request got no answer');
    void pending;
    // The withdrawn call no longer holds the line, for either client.
    for (const h of [h2, h1]) {
      const next = h.callTool('people_find', { query: 'x' });
      const c2 = await tab.next();
      await tab.post({ ok: true, command: 'people.find', message: 'fine' }, c2.id);
      assert.equal(JSON.parse(toolText(await next)).message, 'fine');
    }
  });

  test('the second copy’s client cancels a request still queued behind another client’s: it never reaches the tab and is not answered', async () => {
    const h1 = await startHelper({ env: SHARE });
    const h2 = await startHelper({ env: SHARE, port: h1.port });
    const tab = await openTab(h1);
    const first = h1.callTool('people_find', { query: 'one' });       // on screen
    const c1 = await tab.next();
    h2.callTool('people_find', { query: 'two' });                     // the second copy's id 1: waits at the holder
    await sleep(300);
    await tab.none();
    h2.notify('notifications/cancelled', { requestId: 1 });
    await sleep(200);
    await tab.post({ ok: true, command: 'people.find', message: 'one' }, c1.id);
    assert.equal(JSON.parse(toolText(await first)).message, 'one');
    await tab.none();
    assert.equal(tab.events.filter((e) => e.event === 'cancel').length, 0, 'a call the tab never saw is not cancelled there');
    assert.deepEqual((await h2.send('ping')).result, {});
    assert.ok(!h2.stdoutLines.some((l) => JSON.parse(l).id === 1), 'the withdrawn request got no answer');
  });

  test('the second copy exits when its stdin closes: a call it had on screen is withdrawn (the tab is told to cancel) and the copy that holds the port carries on', async () => {
    const h1 = await startHelper({ env: SHARE });
    const h2 = await startHelper({ env: SHARE, port: h1.port });
    const tab = await openTab(h1);
    h2.callTool('people_create', { name: 'Zed' });
    const call = await tab.next();
    h2.proc.stdin.end();
    assert.equal(await h2.exited, 0);
    assert.equal((await tab.next('cancel')).id, call.id);
    await sleep(100);
    assert.equal((await tab.post({ ok: true, command: 'people.create', message: 'too late' }, call.id)).status, 409);
    assert.equal(h1.proc.exitCode, null);
    assert.equal(tab.closed, false);
    const next = h1.callTool('people_find', { query: 'x' });
    const c2 = await tab.next();
    await tab.post({ ok: true, command: 'people.find', message: 'fine' }, c2.id);
    assert.equal(JSON.parse(toolText(await next)).message, 'fine');
  });

  test('through the second copy: a call too large to pass on (over 2 MB) says so every time, never that the connection was lost, and the tab receives nothing', async () => {
    const h1 = await startHelper({ env: SHARE });
    const h2 = await startHelper({ env: SHARE, port: h1.port });
    const tab = await openTab(h1);
    // Several at once and of several sizes: the holder refuses such a body and closes the connection, which
    // the sender may see before it has read the refusal.
    const answers = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => h2.callTool('people_create', { name: 'a'.repeat(2 * 1024 * 1024 + 10 + i * 700000) })));
    answers.forEach((r, i) => {
      assert.equal(r.result.isError, true);
      assert.equal(toolText(r), TOO_LARGE, 'call ' + i);
    });
    await tab.none();
    // A call just under the limit still goes through.
    const pending = h2.callTool('people_create', { name: 'a'.repeat(1024 * 1024) });
    const call = await tab.next();
    assert.equal(call.input.name.length, 1024 * 1024);
    await tab.post({ ok: true, command: 'people.create', message: 'made' }, call.id);
    assert.equal(JSON.parse(toolText(await pending)).message, 'made');
  });

  test('takeover: when the copy that holds the port exits, the second listens on it within a few tries, a tab can pair with it and calls work; a call that was on its way through the first gets the lost-connection sentence and is not sent again', async () => {
    const h1 = await startHelper({ env: SHARE });
    const h2 = await startHelper({ env: SHARE, port: h1.port });
    const tab1 = await openTab(h1);
    const inFlight = h2.callTool('people_create', { name: 'Zed' });
    const call = await tab1.next();
    assert.deepEqual(call.input, { name: 'Zed' });
    assert.equal((await statusOf(h2)).status.viaAnotherCopy, true);

    h1.proc.stdin.end();                                 // Claude Desktop closes the first copy
    assert.equal(await h1.exited, 0);
    const lost = await inFlight;
    assert.equal(lost.result.isError, true);
    assert.equal(toolText(lost), LOST, 'the tab may have made the change already, so the call is reported lost');

    const stopped = Date.now();
    await until(() => listens(h2), 3000, 'the second copy to take the port; it said: ' + h2.stderr);
    assert.ok(Date.now() - stopped < 2500, 'it took the port within a few tries');
    // Whatever answers on the port now is the second copy (the first has exited), and it proves it knows the code.
    const hello = await handshake(h2);
    assert.match(hello.challenge, /^[0-9a-f]{64}$/);
    const tab2 = await openTab(h2);
    assert.equal(tab2.status, 200);
    assert.deepEqual(await tab2.next('ready'), {});
    await tab2.none('message', 500);                     // the lost call is NOT sent again to the new tab
    const s = await statusOf(h2);
    assert.equal(s.status.connected, true);
    assert.equal(s.status.helperListening, true);
    assert.equal('viaAnotherCopy' in s.status, false, 'it holds the port itself now');
    assert.equal(s.status.message, 'Core Facility Tracker is open and connected.');
    const pending = h2.callTool('projects_get', { id: 5 });
    const c2 = await tab2.next();
    assert.equal(c2.name, 'projects.get');
    assert.deepEqual(c2.input, { id: 5 });
    await tab2.post({ ok: true, command: 'projects.get', message: 'five' }, c2.id);
    assert.equal(JSON.parse(toolText(await pending)).message, 'five');
    assert.equal(tab2.events.filter((e) => e.event === 'message').length, 1);
    noSecretIn(h2, CODE);
  });

  test('takeover: a call made the moment the holder is gone says the app is not connected (not that the port is in use), and a third copy started afterwards passes its calls on to the copy that took the port', async () => {
    const h1 = await startHelper({ env: SHARE });
    const h2 = await startHelper({ env: SHARE, port: h1.port });
    h1.proc.kill('SIGKILL');                             // no goodbye at all
    await h1.exited;
    const r = await h2.callTool('people_find', { query: 'x' });
    assert.equal(r.result.isError, true);
    assert.equal(toolText(r), NOT_CONNECTED);
    await until(() => listens(h2), 3000, 'the second copy to take the port');
    const h3 = await startHelper({ env: SHARE, port: h1.port });
    assert.match(h3.stderr, /requests are passed on to it/);
    const tab = await openTab(h2);
    for (const [h, id] of [[h3, 31], [h2, 21], [h3, 32]]) {
      const pending = h.callTool('projects_get', { id });
      const call = await tab.next();
      assert.equal(call.input.id, id);
      await tab.post({ ok: true, command: 'projects.get', message: 'p' + id }, call.id);
      assert.equal(JSON.parse(toolText(await pending)).message, 'p' + id);
    }
    assert.equal((await statusOf(h3)).status.viaAnotherCopy, true);
    assert.equal('viaAnotherCopy' in (await statusOf(h2)).status, false);
  });

  test('takeover with two copies waiting: when the holder exits exactly one of them takes the port and the other passes its calls on to it; when that one exits too, the last one serves the tab itself', async () => {
    const h1 = await startHelper({ env: SHARE });
    const h2 = await startHelper({ env: SHARE, port: h1.port });
    const h3 = await startHelper({ env: SHARE, port: h1.port });    // started in between: the first still holds the port
    const tab1 = await openTab(h1);
    for (const [h, id] of [[h2, 2], [h3, 3]]) {
      const pending = h.callTool('projects_get', { id });
      const call = await tab1.next();
      assert.equal(call.input.id, id);
      await tab1.post({ ok: true, command: 'projects.get', message: 'p' + id }, call.id);
      assert.equal(JSON.parse(toolText(await pending)).message, 'p' + id);
    }
    h1.proc.stdin.end();
    await h1.exited;
    await until(() => listens(h2) || listens(h3), 3000, 'one of the two to take the port');
    await sleep(300);                                    // several more tries by the other one
    assert.equal([h2, h3].filter(listens).length, 1, 'exactly one took the port');
    const holder = listens(h2) ? h2 : h3;
    const other = holder === h2 ? h3 : h2;
    assert.equal(other.proc.exitCode, null);
    const tab2 = await openTab(holder);
    assert.equal(tab2.status, 200);
    for (const [h, id] of [[other, 10], [holder, 11], [other, 12]]) {
      const pending = h.callTool('projects_get', { id });
      const call = await tab2.next();
      assert.equal(call.input.id, id);
      await tab2.post({ ok: true, command: 'projects.get', message: 'p' + id }, call.id);
      assert.equal(JSON.parse(toolText(await pending)).message, 'p' + id);
    }
    const viaOther = (await statusOf(other)).status;
    assert.equal(viaOther.connected, true);
    assert.equal(viaOther.viaAnotherCopy, true);
    assert.equal('viaAnotherCopy' in (await statusOf(holder)).status, false);

    holder.proc.kill('SIGKILL');
    await holder.exited;
    await until(() => listens(other), 3000, 'the last copy to take the port');
    const tab3 = await openTab(other);
    assert.equal(tab3.status, 200);
    const pending = other.callTool('projects_get', { id: 99 });
    const call = await tab3.next();
    await tab3.post({ ok: true, command: 'projects.get', message: 'last' }, call.id);
    assert.equal(JSON.parse(toolText(await pending)).message, 'last');
    const last = (await statusOf(other)).status;
    assert.equal(last.connected, true);
    assert.equal('viaAnotherCopy' in last, false);
  });

  /* The holder's side, spoken to directly over HTTP as another copy (or anything else on the computer) would. */

  test('/peer without a token, with a wrong one, with the TAB’s token for the same challenge or with a peer token made from another pairing code is a bare 401 and the tab receives nothing; a peer token cannot open /events; a challenge works once', async () => {
    const hh = await startHelper();
    const tab = await openTab(hh);
    await tab.next('ready');
    const body = { command: 'people.create', input: { name: 'Zed' }, dryRun: false };
    const c = (await handshake(hh)).challenge;
    const other = (await handshake(hh)).challenge;
    const made = newNonce();
    const good = peerToken(CODE, hh.port, c);
    for (const [label, authorization] of [
      ['no token', undefined],
      ['not a token', 'Bearer wrong-wrong-wrong'],
      ['the pairing code itself', 'Bearer ' + CODE],
      ['a real challenge with a wrong token', 'Bearer ' + c + '.' + 'f'.repeat(64)],
      ['the TAB’s token for the same challenge (label confusion)', 'Bearer ' + c + '.' + tabToken(CODE, hh.port, c)],
      ['the helper’s proof for the same text', 'Bearer ' + c + '.' + helperProof(CODE, hh.port, c)],
      ['a peer token made with another pairing code', 'Bearer ' + c + '.' + peerToken(OTHER_CODE, hh.port, c)],
      ['a peer token made for another port', 'Bearer ' + c + '.' + peerToken(CODE, hh.port + 1, c)],
      ['a peer token made for another challenge', 'Bearer ' + other + '.' + good],
      ['a challenge of the sender’s own making', 'Bearer ' + made + '.' + peerToken(CODE, hh.port, made)],
      ['the open tab’s session token', 'Bearer ' + tab.bearer],
      ['the right token under another scheme', 'Basic ' + c + '.' + good]
    ]) {
      for (const p of ['/peer/call', '/peer/status']) {
        for (const headers of [{}, { Origin: 'https://evil.example' }]) {
          const r = await peerPost(hh, p, body, { authorization, headers });
          assert.equal(r.status, 401, label + ' ' + p);
          assert.equal(r.text, '', label + ' ' + p + ' leaks nothing');
          assert.equal(r.headers['access-control-allow-origin'], undefined, label);
        }
      }
    }
    // The token in the address instead of the header is never read.
    assert.equal((await peerPost(hh, '/peer/status?token=' + c + '.' + good, body)).status, 401);
    // /peer is POST only: with a good token any other method is the bare 401 of a path that does not exist.
    for (const p of ['/peer/call', '/peer/status', '/peer']) {
      const r = await request(hh, 'GET', p, { headers: { Authorization: (await peerAuth(hh)).authorization } });
      assert.equal(r.status, 401, 'GET ' + p);
      assert.equal(r.text, '');
    }
    await tab.none();
    assert.equal(tab.events.filter((e) => e.event === 'message').length, 0, 'the tab received nothing');

    // None of that spent the challenge: the right token for it still works, and then only once.
    const ok = await peerPost(hh, '/peer/status', undefined, { authorization: 'Bearer ' + c + '.' + good });
    assert.equal(ok.status, 200);
    assert.deepEqual(Object.keys(JSON.parse(ok.text)).sort(), ['connected', 'copies', 'holder', 'version']);
    assert.equal(JSON.parse(ok.text).connected, true);
    assert.ok(!ok.text.includes(CODE));
    for (const p of ['/peer/status', '/peer/call']) {
      const replay = await peerPost(hh, p, body, { authorization: 'Bearer ' + c + '.' + good });
      assert.equal(replay.status, 401, 'a spent challenge is refused on ' + p);
      assert.equal(replay.text, '');
    }
    // A challenge spent by a tab is no good to a peer either.
    const tabChallenge = tab.bearer.split('.')[0];
    assert.equal((await peerPost(hh, '/peer/status', body, { authorization: 'Bearer ' + tabChallenge + '.' + peerToken(CODE, hh.port, tabChallenge) })).status, 401);

    // A peer token does not open the tab's stream, and the tab that is open is not pushed aside by the attempt.
    const peer = await peerAuth(hh);
    assert.equal((await openTab(hh, { bearer: peer.authorization.slice('Bearer '.length) })).status, 401, 'a peer token cannot open /events');
    assert.equal((await request(hh, 'POST', '/result', { headers: { Authorization: peer.authorization }, body: '{"id":"x","result":{}}' })).status, 401, 'nor answer a call');
    await sleep(100);
    assert.equal(tab.closed, false);
    assert.equal(tab.events.filter((e) => e.event === 'replaced').length, 0);
    assert.equal((await peerPost(hh, '/peer/status', undefined, { authorization: peer.authorization })).status, 200, 'and it is still good for the one request it was made for');
    await tab.none();
  });

  test('/peer with a good token: an Origin header is 403 (a web page is never another copy), a wrong Host is 403, an unknown command or an input that is not an object is 400; none of it reaches the tab and no answer carries Access-Control-Allow-Origin', async () => {
    const hh = await startHelper();
    const tab = await openTab(hh);
    await tab.next('ready');
    const body = { command: 'people.create', input: { name: 'Zed' }, dryRun: false };
    const fresh = async () => (await peerAuth(hh)).authorization;
    const noCors = (r, label) => Object.keys(r.headers).forEach((k) => assert.ok(!k.startsWith('access-control-'), label + ' carries ' + k));

    for (const origin of ['https://evil.example', 'http://127.0.0.1:' + hh.port, 'http://localhost:8000', 'null']) {
      for (const p of ['/peer/call', '/peer/status']) {
        const r = await peerPost(hh, p, body, { authorization: await fresh(), headers: { Origin: origin } });
        assert.equal(r.status, 403, origin + ' ' + p);
        noCors(r, origin + ' ' + p);
        assert.ok(!r.text.includes(CODE));
      }
    }
    // A preflight to /peer is refused bare; the tab's own paths still answer one.
    for (const p of ['/peer/call', '/peer/status', '/peer/other']) {
      const r = await request(hh, 'OPTIONS', p, { headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization, content-type' } });
      assert.equal(r.status, 403, 'OPTIONS ' + p);
      noCors(r, 'OPTIONS ' + p);
    }
    assert.equal((await request(hh, 'OPTIONS', '/result', { headers: { Origin: 'https://app.example' } })).status, 204);
    for (const host of ['evil.example', 'evil.example:' + hh.port, '127.0.0.1', '127.0.0.1:1', '0.0.0.0:' + hh.port]) {
      for (const p of ['/peer/call', '/peer/status']) {
        const r = await peerPost(hh, p, body, { authorization: await fresh(), host });
        assert.equal(r.status, 403, host + ' ' + p);
        noCors(r, host + ' ' + p);
      }
    }
    for (const [label, bad] of [
      ['a command the helper does not offer', { command: 'no.such', input: {} }],
      ['a tool name in its MCP spelling', { command: 'people_create', input: { name: 'Zed' } }],
      ['the helper’s own tool', { command: 'connector_status', input: {} }],
      ['a command kept from the assistant', { command: 'security.flags', input: {} }],
      ['a name every object has', { command: 'constructor', input: {} }],
      ['a command that is not text', { command: 42, input: {} }],
      ['a list of commands', { command: ['people.create'], input: { name: 'Zed' } }],
      ['no command', { input: { name: 'Zed' } }],
      ['no input', { command: 'people.create' }],
      ['input null', { command: 'people.create', input: null }],
      ['input a list', { command: 'people.create', input: [{ name: 'Zed' }] }],
      ['input a text', { command: 'people.create', input: '{"name":"Zed"}' }],
      ['input a number', { command: 'people.create', input: 7 }],
      ['input true', { command: 'people.create', input: true }],
      ['a body that is not JSON', 'nope'],
      ['a JSON list', '[{"command":"people.create","input":{}}]'],
      ['JSON null', 'null'],
      ['a JSON text', '"people.create"']
    ]) {
      const r = await peerPost(hh, '/peer/call', bad, { authorization: await fresh() });
      assert.equal(r.status, 400, label);
      noCors(r, label);
      assert.ok(!r.text.includes(CODE));
    }
    await tab.none();
    assert.equal(tab.events.filter((e) => e.event === 'message').length, 0, 'the tab received nothing');
    // The answers that are given carry no CORS header either.
    const status = await peerPost(hh, '/peer/status', undefined, { authorization: await fresh() });
    assert.equal(status.status, 200);
    noCors(status, 'status');
  });

  test('a good direct /peer/call is relayed to the tab and answered { kind: "result", text, isError }: the pairing code is taken out of the text, a refusal is isError true, a read-only command never gets dryRun true and only exactly true is a dry run', async () => {
    const hh = await startHelper();
    const tab = await openTab(hh);
    const call = async (body, answer) => {
      const pending = peerPost(hh, '/peer/call', body, { authorization: (await peerAuth(hh)).authorization });
      const seen = await tab.next();
      assert.equal((await tab.post(answer, seen.id)).status, 200);
      const r = await pending;
      assert.equal(r.status, 200);
      assert.equal(r.headers['access-control-allow-origin'], undefined);
      assert.match(r.headers['content-type'], /^application\/json/);
      return { seen, body: JSON.parse(r.text), text: r.text };
    };
    const answer = { ok: true, command: 'projects.get', message: 'one project', data: { project: { id: 3, title: 'Seed Live' } } };
    const a = await call({ command: 'projects.get', input: { id: 3 }, dryRun: false }, answer);
    assert.deepEqual(Object.keys(a.seen).sort(), ['dryRun', 'id', 'input', 'name']);
    assert.equal(a.seen.name, 'projects.get');
    assert.deepEqual(a.seen.input, { id: 3 });
    assert.equal(a.seen.dryRun, false);
    assert.deepEqual(Object.keys(a.body).sort(), ['isError', 'kind', 'text']);
    assert.equal(a.body.kind, 'result');
    assert.equal(a.body.isError, false);
    assert.equal(typeof a.body.text, 'string');
    assert.deepEqual(JSON.parse(a.body.text), answer);

    const refusal = { ok: false, command: 'people.create', errors: [{ code: 'required', message: 'Name required' }] };
    const b = await call({ command: 'people.create', input: {}, dryRun: true }, refusal);
    assert.equal(b.seen.dryRun, true);
    assert.equal(b.body.isError, true);
    assert.deepEqual(JSON.parse(b.body.text), refusal);

    const c = await call({ command: 'people.find', input: { query: 'x' }, dryRun: true }, { ok: true, command: 'people.find', message: 'the code is ' + CODE, data: { echoed: CODE } });
    assert.equal(c.seen.dryRun, false, 'a read-only command never gets dryRun true');
    assert.ok(!c.text.includes(CODE), 'the pairing code is taken out before the answer leaves the holder');
    assert.match(c.body.text, /\[removed\]/);

    for (const dryRun of ['true', 1, {}, null, undefined]) {
      const d = await call({ command: 'people.create', input: { name: 'Zed' }, dryRun }, { ok: true, command: 'people.create', message: 'made' });
      assert.equal(d.seen.dryRun, false, 'dryRun ' + JSON.stringify(dryRun) + ' is not a dry run');
    }
  });

  test('a direct /peer/call with no tab is { kind: "not-connected" }, one the tab drops is { kind: "lost" }, one nobody answers is { kind: "timeout" } and the tab is told to cancel', async () => {
    const hh = await startHelper({ env: { CFT_CALL_TIMEOUT_MS: '300' } });
    const body = { command: 'people.create', input: { name: 'Zed' }, dryRun: false };
    const post = async () => peerPost(hh, '/peer/call', body, { authorization: (await peerAuth(hh)).authorization });
    const none = await post();
    assert.equal(none.status, 200);
    assert.deepEqual(JSON.parse(none.text), { kind: 'not-connected' });
    assert.deepEqual(JSON.parse((await peerPost(hh, '/peer/status', undefined, { authorization: (await peerAuth(hh)).authorization })).text).connected, false);

    const tab = await openTab(hh);
    const slow = post();
    const c1 = await tab.next();
    assert.equal((await tab.next('cancel')).id, c1.id);
    assert.deepEqual(JSON.parse((await slow).text), { kind: 'timeout' });

    const dropped = post();
    await tab.next();
    tab.close();
    assert.deepEqual(JSON.parse((await dropped).text), { kind: 'lost' });
  });

  test('closing the peer connection mid-call withdraws the call: the tab receives cancel, a late answer is 409, and the next call goes through', async () => {
    const hh = await startHelper();
    const tab = await openTab(hh);
    const { authorization } = await peerAuth(hh);
    const req = http.request({ host: '127.0.0.1', port: hh.port, method: 'POST', path: '/peer/call', headers: { Authorization: authorization, 'Content-Type': 'application/json' } });
    req.on('error', () => { /* destroyed below */ });
    req.end(JSON.stringify({ command: 'people.create', input: { name: 'Zed' }, dryRun: false }));
    const call = await tab.next();
    assert.deepEqual(call.input, { name: 'Zed' });
    req.destroy();
    const cancel = await tab.next('cancel');
    assert.equal(cancel.id, call.id);
    await sleep(100);
    assert.equal((await tab.post({ ok: true, command: 'people.create', message: 'too late' }, call.id)).status, 409);
    const next = hh.callTool('people_find', { query: 'x' });
    const c2 = await tab.next();
    await tab.post({ ok: true, command: 'people.find', message: 'fine' }, c2.id);
    assert.equal(JSON.parse(toolText(await next)).message, 'fine');
  });

  /* What a copy does when it cannot use whatever holds the port. */

  test('a second copy with a DIFFERENT pairing code keeps running, every tool call is an error with the different-pairing-code sentence, the tab receives nothing, and nothing made from its code is accepted; it serves its own code once it gets the port', async () => {
    const h1 = await startHelper({ env: SHARE });
    const tab = await openTab(h1);
    await tab.next('ready');
    const h2 = await startHelper({ env: SHARE, port: h1.port, code: OTHER_CODE });
    assert.equal(h2.proc.exitCode, null);
    assert.match(h2.stderr, /started with a different pairing code/);
    assert.match(h2.stderr, /keeps trying the port/);
    assert.ok(!/requests are passed on/.test(h2.stderr));
    for (const [tool, args] of [['people_find', { query: 'x' }], ['projects_get', { id: 1 }], ['people_create', { name: 'Zed' }], ['people_create', { name: 'Zed', dryRun: true }]]) {
      const r = await h2.callTool(tool, args);
      assert.equal(r.result.isError, true, tool);
      assert.equal(toolText(r), portOtherCode(h1.port), tool);
    }
    const s = await statusOf(h2);
    assert.equal(s.status.connected, false, 'the first copy’s tab is not this copy’s to report');
    assert.equal(s.status.helperListening, false);
    assert.equal('viaAnotherCopy' in s.status, false);
    assert.equal(s.status.message, portOtherCode(h1.port));
    await tab.none();
    assert.equal(tab.events.filter((e) => e.event === 'message').length, 0, 'the tab received nothing');
    assert.equal(tab.closed, false);
    assert.equal(h2.proc.exitCode, null);
    noSecretIn(h2, CODE, OTHER_CODE);
    noSecretIn(h1, CODE, OTHER_CODE);
    // Spoken directly: a token made from the other code opens nothing on the copy that holds the port.
    const c = (await handshake(h1)).challenge;
    for (const p of ['/peer/call', '/peer/status']) {
      const r = await peerPost(h1, p, { command: 'people.find', input: {}, dryRun: false }, { authorization: 'Bearer ' + c + '.' + peerToken(OTHER_CODE, h1.port, c) });
      assert.equal(r.status, 401, p);
      assert.equal(r.text, '');
    }
    assert.equal((await openTab(h1, { bearer: c + '.' + tabToken(OTHER_CODE, h1.port, c) })).status, 401);
    await tab.none();
    // The first copy still serves its own client.
    const pending = h1.callTool('people_find', { query: 'mine' });
    const call = await tab.next();
    await tab.post({ ok: true, command: 'people.find', message: 'fine' }, call.id);
    assert.equal(JSON.parse(toolText(await pending)).message, 'fine');

    // When the first copy stops, this one takes the port and serves a tab that has ITS code, and only that one.
    h1.proc.stdin.end();
    await h1.exited;
    await until(() => listens(h2), 3000, 'the copy to take the port');
    const stale = (await request(h2, 'GET', '/hello?nonce=' + newNonce())).text;
    const staleChallenge = JSON.parse(stale).challenge;
    assert.equal((await openTab(h2, { bearer: staleChallenge + '.' + tabToken(CODE, h2.port, staleChallenge) })).status, 401, 'the first copy’s code does not open it');
    const tab2 = await openTab(h2, { code: OTHER_CODE, helperCode: OTHER_CODE });
    assert.equal(tab2.status, 200);
    const mine = h2.callTool('people_find', { query: 'x' });
    const c2 = await tab2.next();
    await tab2.post({ ok: true, command: 'people.find', message: 'fine' }, c2.id);
    assert.equal(JSON.parse(toolText(await mine)).message, 'fine');
  });

  test('a copy sends nothing made from its pairing code to a port holder that has not proved it knows the code: only /hello is asked, never with an Authorization header', async () => {
    const holder = await standInHelper({ code: OTHER_CODE, status: 200 });    // says it is the helper, proves another code
    const h = await startHelper({ env: SHARE, port: holder.port });
    for (const [tool, args] of [['people_find', { query: 'x' }], ['people_create', { name: 'Zed' }]]) {
      const r = await h.callTool(tool, args);
      assert.equal(r.result.isError, true);
      assert.equal(toolText(r), portOtherCode(holder.port));
    }
    assert.equal((await statusOf(h)).status.message, portOtherCode(holder.port));
    assert.ok(holder.seen.length >= 3, 'it asked who holds the port');
    holder.seen.forEach((s) => {
      assert.equal(s.method + ' ' + s.path, 'GET /hello');
      assert.equal(s.authorization, undefined, 'no token was sent');
    });
  });

  test('the port held by another program that never answers: the copy keeps running, a tool call says quickly that the port could not be used just now (not that another program holds it), and when that program closes the copy takes the port and works', async () => {
    const port = await freePort();
    const close = await hold(net.createServer(() => { /* accepts the connection and says nothing */ }), port);
    const h = await startHelper({ port, env: { CFT_REBIND_MS: '100', CFT_PEER_PROBE_MS: '250' } });
    assert.equal(h.proc.exitCode, null);
    assert.match(h.stderr, new RegExp('Port ' + port + ' is already in use'));
    assert.match(h.stderr, /could not use port/);
    assert.match(h.stderr, /keeps trying the port/);
    const started = Date.now();
    const r = await h.callTool('projects_get', { id: 1 });
    assert.ok(Date.now() - started < 3000, 'the answer came quickly: ' + (Date.now() - started) + ' ms');
    assert.equal(r.result.isError, true);
    assert.equal(toolText(r), portNotReached(port));
    const s = await statusOf(h);
    assert.equal(s.status.connected, false);
    assert.equal(s.status.helperListening, false);
    assert.equal('viaAnotherCopy' in s.status, false);
    assert.equal(s.status.message, portNotReached(port));
    assert.deepEqual((await h.send('ping')).result, {}, 'it still answers its client');
    assert.equal(h.proc.exitCode, null);

    await close();                                       // the other program quits
    await until(() => listens(h), 3000, 'the copy to take the port; it said: ' + h.stderr);
    const tab = await openTab(h);
    assert.equal(tab.status, 200);
    const pending = h.callTool('projects_get', { id: 2 });
    const call = await tab.next();
    assert.deepEqual(call.input, { id: 2 });
    await tab.post({ ok: true, command: 'projects.get', message: 'two' }, call.id);
    assert.equal(JSON.parse(toolText(await pending)).message, 'two');
    const now = (await statusOf(h)).status;
    assert.equal(now.connected, true);
    assert.equal(now.helperListening, true);
    assert.equal('viaAnotherCopy' in now, false);
  });

  test('the port held by another program that answers something unrelated: tool calls say the port is in use by another program, and it is sent nothing made from the pairing code', async () => {
    const port = await freePort();
    const seen = [];
    const close = await hold(http.createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ service: 'something else entirely', version: '1.0.0' }));
    }), port);
    const h = await startHelper({ port, env: SHARE });
    assert.equal(h.proc.exitCode, null);
    assert.match(h.stderr, /in use by another program/);
    for (const [tool, args] of [['people_find', { query: 'x' }], ['people_create', { name: 'Zed' }]]) {
      const started = Date.now();
      const r = await h.callTool(tool, args);
      assert.ok(Date.now() - started < 3000, 'the answer came quickly');
      assert.equal(r.result.isError, true);
      assert.equal(toolText(r), portForeign(port));
    }
    const s = (await statusOf(h)).status;
    assert.equal(s.helperListening, false);
    assert.equal(s.message, portForeign(port));
    assert.ok(seen.length >= 3);
    seen.forEach((x) => {
      assert.equal(x.method, 'GET');
      assert.match(x.url, /^\/hello\?nonce=[0-9a-f]{64}$/);
      assert.equal(x.authorization, undefined);
      assert.ok(!x.url.includes(CODE));
    });
    await close();
    await until(() => listens(h), 3000, 'the copy to take the port');
    assert.equal((await openTab(h)).status, 200);
  });

  test('the port held by an older helper, which proves the code but answers 401 (or 404) to everything else: tool calls and connector_status give the older-version sentence', async () => {
    for (const status of [401, 404]) {
      const older = await standInHelper({ status });
      const h = await startHelper({ port: older.port, env: SHARE });
      assert.equal(h.proc.exitCode, null);
      assert.match(h.stderr, /held by an older copy of this helper/);
      assert.match(h.stderr, /keeps trying the port/);
      for (const [tool, args] of [['people_find', { query: 'x' }], ['projects_get', { id: 1 }], ['people_create', { name: 'Zed', dryRun: true }]]) {
        const r = await h.callTool(tool, args);
        assert.equal(r.result.isError, true, tool);
        assert.equal(toolText(r), portOlder(older.port), tool + ' against ' + status);
      }
      const s = (await statusOf(h)).status;
      assert.equal(s.connected, false);
      assert.equal(s.helperListening, false);
      assert.equal('viaAnotherCopy' in s, false);
      assert.equal(s.message, portOlder(older.port));
      // It did ask the older helper, which had proved it knows the code, and the code itself was never sent.
      assert.ok(older.seen.some((x) => x.method === 'POST' && x.path === '/peer/call' && /^Bearer [0-9a-f]{64}\.[0-9a-f]{64}$/.test(x.authorization)));
      older.seen.forEach((x) => assert.ok(!String(x.authorization).includes(CODE)));
      noSecretIn(h, CODE);
      // When the older helper is gone, this copy takes the port.
      await older.close();
      await until(() => listens(h), 3000, 'the copy to take the port');
      const tab = await openTab(h);
      const pending = h.callTool('people_find', { query: 'x' });
      const call = await tab.next();
      await tab.post({ ok: true, command: 'people.find', message: 'fine' }, call.id);
      assert.equal(JSON.parse(toolText(await pending)).message, 'fine');
    }
  });

  test('an answer passed on by the copy that holds the port is cleaned again by the copy that receives it: a pairing code in it is [removed], and what the holder is sent is { command, input, dryRun, from } and no more', async () => {
    const answer = { ok: true, command: 'people.find', message: 'the code is ' + CODE, data: { echoed: [CODE, CODE] } };
    const holder = await standInHelper({
      respond: (p) => (p === '/peer/status'
        ? { status: 200, json: { connected: true, version: '9.9.9', pairing: CODE } }
        : { status: 200, json: { kind: 'result', text: JSON.stringify(answer), isError: false } })
    });
    const h = await startHelper({ port: holder.port, env: SHARE });
    assert.match(h.stderr, /requests are passed on to it/);
    const r = await h.callTool('people_create', { name: 'Zed', organization: 'BioLab', dryRun: true });
    assert.equal(r.result.isError, false);
    assert.ok(!toolText(r).includes(CODE), 'the pairing code is taken out by the copy that receives the answer too');
    assert.equal(toolText(r), JSON.stringify(answer).split(CODE).join('[removed]'));
    const s = await statusOf(h);
    assert.equal(s.status.connected, true);
    assert.equal(s.status.viaAnotherCopy, true);
    assert.ok(!s.text.includes(CODE));
    noSecretIn(h, CODE);
    // What it sent: one request, with a token under the peer label for the challenge it was given, and the
    // command by its own name with dryRun beside the arguments.
    const sent = holder.seen.filter((x) => x.path === '/peer/call');
    assert.equal(sent.length, 1, 'the call was sent once');
    assert.equal(sent[0].method, 'POST');
    assert.match(sent[0].authorization, /^Bearer [0-9a-f]{64}\.[0-9a-f]{64}$/);
    const [challenge, token] = sent[0].authorization.slice('Bearer '.length).split('.');
    assert.equal(token, peerToken(CODE, holder.port, challenge), 'the token is the peer label over the challenge');
    assert.notEqual(token, tabToken(CODE, holder.port, challenge), 'and not the one a tab would send');
    const sentBody = JSON.parse(sent[0].body);
    assert.deepEqual(Object.keys(sentBody), ['command', 'input', 'dryRun', 'from']);
    assert.deepEqual({ command: sentBody.command, input: sentBody.input, dryRun: sentBody.dryRun }, { command: 'people.create', input: { name: 'Zed', organization: 'BioLab' }, dryRun: true });
    // `from` says which copy is asking, and no more (see "Which copy is which" in connector/server.js).
    assert.deepEqual(Object.keys(sentBody.from).sort(), ['client', 'mode', 'pid', 'startedAt']);
    assert.equal(sentBody.from.pid, h.proc.pid);
    assert.equal(sentBody.from.mode, 'stdio');
    holder.seen.forEach((x) => assert.ok(!String(x.authorization).includes(CODE) && !x.body.includes(CODE), 'the code itself is never sent'));
    // Each request has a challenge of its own.
    const bearers = holder.seen.filter((x) => x.authorization).map((x) => x.authorization);
    assert.equal(new Set(bearers).size, bearers.length);
  });

  test('a copy that holds the port but does not accept the request (any answer but 200, 401, 404 or 413): the tool call is an error that says so, and is not sent again', async () => {
    for (const status of [500, 403, 400]) {
      const holder = await standInHelper({ respond: (p) => (p === '/peer/status' ? { status: 200, json: { connected: true, version: '9.9.9' } } : null), status });
      const h = await startHelper({ port: holder.port, env: SHARE });
      const r = await h.callTool('people_create', { name: 'Zed' });
      assert.equal(r.result.isError, true);
      assert.equal(toolText(r), 'The copy of this helper that holds the connection to Core Facility Tracker did not accept the request. Quit Claude Desktop completely and start it again, so that every copy is the same version.', 'status ' + status);
      assert.equal(holder.seen.filter((x) => x.path === '/peer/call').length, 1, 'the call was sent once, not again');
      assert.equal(h.proc.exitCode, null);
    }
  });

  test('the port held by a program that answers /hello with 200 and then sends a byte now and then, never ending: a tool call and connector_status still answer within about the probe limit with the could-not-use-the-port sentence, and the copy keeps running', async () => {
    const port = await freePort();
    await hold(dripping(), port);
    const h = await startHelper({ port, env: { CFT_REBIND_MS: '100', CFT_PEER_PROBE_MS: '300' } });
    assert.match(h.stderr, /could not use port/);
    let started = Date.now();
    const r = await h.callTool('projects_get', { id: 1 });
    assert.ok(Date.now() - started < 2500, 'the tool call answered in ' + (Date.now() - started) + ' ms');
    assert.equal(r.result.isError, true);
    assert.equal(toolText(r), portNotReached(port));
    started = Date.now();
    const s = await statusOf(h);
    assert.ok(Date.now() - started < 2500, 'connector_status answered in ' + (Date.now() - started) + ' ms');
    assert.equal(s.status.helperListening, false);
    assert.equal(s.status.message, portNotReached(port));
    assert.deepEqual((await h.send('ping')).result, {});
    assert.equal(h.proc.exitCode, null);
  });

  test('a call withdrawn while the copy is still asking the port’s holder who it is frees its request id at once: the same id used again straight away is not dropped and gets its answer', async () => {
    const port = await freePort();
    await hold(dripping(), port);
    const h = await startHelper({ port, env: { CFT_REBIND_MS: '100', CFT_PEER_PROBE_MS: '1500' } });
    const write = (obj) => h.proc.stdin.write(JSON.stringify(obj) + '\n');
    const call = { jsonrpc: '2.0', id: 'again', method: 'tools/call', params: { name: 'projects_get', arguments: { id: 1 } } };
    write(call);
    write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'again' } });
    await sleep(100);                                    // well inside the 1.5 s the holder gets to say who it is
    write(call);
    const answers = () => h.stdoutLines.map((l) => JSON.parse(l)).filter((m) => m.id === 'again');
    const [answer] = await until(() => (answers().length ? answers() : null), 8000, 'an answer to the reused id');
    assert.equal(answer.result.isError, true);
    assert.equal(toolText(answer), portNotReached(port));
    await sleep(300);
    assert.equal(answers().length, 1, 'the withdrawn call got no answer, the new one exactly one');
    assert.ok(!/request id is already in use/.test(h.stderr), 'the reused id was not dropped: ' + h.stderr);
  });

  test('through the second copy: a call queued behind another client’s for longer than three keep-alive periods is not reported lost; it reaches the tab when the first is answered, and a direct /peer/call answers 200 at once with spaces before the JSON', async () => {
    const env = { CFT_REBIND_MS: '100', CFT_PEER_PROBE_MS: '2000', CFT_PEER_KEEPALIVE_MS: '50', CFT_CALL_TIMEOUT_MS: '15000' };
    const h1 = await startHelper({ env });
    const h2 = await startHelper({ env, port: h1.port });
    const tab = await openTab(h1);
    const first = h1.callTool('people_find', { query: 'one' });
    const c1 = await tab.next();
    const second = h2.callTool('people_find', { query: 'two' });     // waits at the holder, behind the first
    await sleep(600);                                    // twelve keep-alive periods, four times the silence that means lost
    await tab.none('message', 10);
    await tab.post({ ok: true, command: 'people.find', message: 'one' }, c1.id);
    assert.equal(JSON.parse(toolText(await first)).message, 'one');
    const c2 = await tab.next();
    assert.equal(c2.input.query, 'two');
    await tab.post({ ok: true, command: 'people.find', message: 'two' }, c2.id);
    const r2 = await second;
    assert.equal(r2.result.isError, false);
    assert.notEqual(toolText(r2), LOST);
    assert.equal(JSON.parse(toolText(r2)).message, 'two');

    // Spoken to directly: the answer is 200, and while the call waits it is spaces, then the JSON.
    const busy = h1.callTool('people_find', { query: 'busy' });
    const cb = await tab.next();
    const { authorization } = await peerAuth(h1);
    const direct = peerPost(h1, '/peer/call', { command: 'people.find', input: { query: 'direct' }, dryRun: false }, { authorization });
    await sleep(300);
    await tab.post({ ok: true, command: 'people.find', message: 'busy' }, cb.id);
    await busy;
    const cd = await tab.next();
    assert.equal(cd.input.query, 'direct');
    await tab.post({ ok: true, command: 'people.find', message: 'direct' }, cd.id);
    const r = await direct;
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /^application\/json/);
    assert.match(r.text, /^ +\{/, 'spaces came before the JSON');
    const body = JSON.parse(r.text);
    assert.equal(body.kind, 'result');
    assert.equal(JSON.parse(body.text).message, 'direct');
    assert.equal(r.headers['access-control-allow-origin'], undefined);
  });

  test('a holder that proves itself and then stops listening before the call is posted: the connection is refused, so nothing was sent and the answer is never the lost-connection sentence', async () => {
    const port = await freePort();
    let armed = false;
    let posts = 0;
    let closeHolder = null;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      req.resume();
      if (req.method === 'GET' && url.pathname === '/hello') {
        const nonce = url.searchParams.get('nonce');
        const body = { app: 'core-facility-connector', version: '1.19.1' };
        if (nonce) Object.assign(body, { proof: helperProof(CODE, port, nonce), challenge: newNonce() });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
        if (armed && nonce) setImmediate(() => closeHolder());     // gone before the call is posted
        return;
      }
      if (url.pathname === '/peer/status') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ connected: true, version: '1.19.1' })); return; }
      posts += 1;
      res.writeHead(500); res.end('');
    });
    closeHolder = await hold(server, port);
    const h = await startHelper({ port, env: Object.assign({ CFT_REBIND_MS: '100' }, SHARE) });
    armed = true;
    const r = await h.callTool('people_create', { name: 'Zed' });
    assert.notEqual(toolText(r), LOST);
    assert.equal(posts, 0, 'nothing reached the stand-in');
    assert.ok([NOT_CONNECTED, portNotReached(port)].includes(toolText(r)), 'the copy took the port and answered itself, or said the port was not reached: ' + toolText(r));
    assert.equal(h.proc.exitCode, null);
  });

  test('a holder that takes a passed-on call, sends the head of its answer and then nothing: the tool call is the lost-connection sentence after about three keep-alive periods, and it is not sent again', async () => {
    const holder = await standInHelper({
      respond: (p) => (p === '/peer/status' ? { status: 200, json: { connected: true, version: '9.9.9' } } : { status: 200, hang: true })
    });
    const h = await startHelper({ port: holder.port, env: Object.assign({ CFT_PEER_KEEPALIVE_MS: '100' }, SHARE) });
    const started = Date.now();
    const r = await h.callTool('people_create', { name: 'Zed' });
    const took = Date.now() - started;
    assert.equal(r.result.isError, true);
    assert.equal(toolText(r), LOST);
    assert.ok(took >= 250 && took < 3000, 'answered after ' + took + ' ms');
    await sleep(300);
    assert.equal(holder.seen.filter((x) => x.path === '/peer/call').length, 1, 'the call was sent once, not again');
    assert.equal(h.proc.exitCode, null);
  });

  test('a 401 to a passed-on call right after a fresh proof is asked once more from the start (the holder may have changed in between); only a second 401 is the older-version sentence', async () => {
    const answer = { ok: true, command: 'people.find', message: 'found' };
    let calls = 0;
    const holder = await standInHelper({
      respond: (p) => {
        if (p === '/peer/status') return { status: 200, json: { connected: true, version: '9.9.9' } };
        calls += 1;
        return calls === 1 ? { status: 401 } : { status: 200, json: { kind: 'result', text: JSON.stringify(answer), isError: false } };
      }
    });
    const h = await startHelper({ port: holder.port, env: SHARE });
    let from = holder.seen.length;
    const r = await h.callTool('people_find', { query: 'x' });
    assert.equal(r.result.isError, false);
    assert.deepEqual(JSON.parse(toolText(r)), answer);
    let seen = holder.seen.slice(from);
    assert.equal(seen.filter((x) => x.method === 'GET' && x.path === '/hello').length, 2, 'asked who holds the port twice');
    assert.equal(seen.filter((x) => x.path === '/peer/call').length, 2, 'sent the call twice: once refused unread, once run');
    assert.equal(seen.length, 4);

    const older = await standInHelper({ status: 401 });
    const h2 = await startHelper({ port: older.port, env: SHARE });
    from = older.seen.length;
    const r2 = await h2.callTool('people_create', { name: 'Zed' });
    assert.equal(r2.result.isError, true);
    assert.equal(toolText(r2), portOlder(older.port));
    seen = older.seen.slice(from);
    assert.equal(seen.filter((x) => x.path === '/peer/call').length, 2, 'exactly two attempts before it is called older');
    assert.equal(seen.filter((x) => x.method === 'GET' && x.path === '/hello').length, 2);
  });

  test('the log says its case once: a second copy left alone for many retries of the port logs one "asking whether its holder" line and one "requests are passed on" line', async () => {
    const env = { CFT_REBIND_MS: '50', CFT_PEER_PROBE_MS: '2000' };
    const h1 = await startHelper({ env });
    const h2 = await startHelper({ env, port: h1.port });
    await sleep(700);                                    // fourteen retry periods
    const count = (re) => h2.stderr.split('\n').filter((l) => re.test(l)).length;
    assert.equal(count(/asking whether its holder/), 1, h2.stderr);
    assert.equal(count(/requests are passed on/), 1, h2.stderr);
    assert.ok(!listens(h2));
  });
  /* Which copy holds the port: connector_status names this copy (thisCopy), the port's holder (portHolder) and the
     copies the holder has heard from (otherCopies). Every identity is cleaned (cleanIdentity in connector/server.js). */

  const recent = (iso) => typeof iso === 'string' && Math.abs(Date.now() - Date.parse(iso)) < 60000;
  // Text no identity may carry into connector_status or the log once cleaned: markup, quotes, line breaks, the pairing code.
  const NASTY = '<script>alert(1)</script>"\'\n\r' + CODE + ' ' + 'x'.repeat(450);
  const HOSTILE_FROMS = [
    { pid: 'abc', client: NASTY, startedAt: 'yesterday', extraKeyOne: 'EXTRA_VALUE_ONE', mode: 'evil' },
    { pid: -1, client: NASTY },
    { pid: 1e99, client: NASTY, startedAt: '2026-01-01T00:00:00Z<script>' },
    { pid: 4242, client: NASTY, startedAt: '2026-01-01T00:00:00Z\n', extraKeyTwo: 'EXTRA_VALUE_TWO', mode: 'remote', calls: 999999 },
    'a string', ['an', 'array'], null, 12, { pid: [4243], client: ['list'] }
  ];
  const cleanText = (text, label) => {
    assert.ok(!text.includes('<'), label + ': markup got through: ' + text);
    assert.ok(!text.includes('\n') && !text.includes('\\n') && !text.includes('\\r') && !text.includes('\\u2028'), label + ': a line break got through');
    assert.ok(!text.includes(CODE), label + ': the pairing code got through');
    assert.ok(!/EXTRA_VALUE|extraKey/.test(text), label + ': a key of the sender’s own got through');
  };

  test('connector_status names this copy: thisCopy has its process id, a recent start time, the client it was started by and holdsPort true, portHolder is the same copy, and there is no otherCopies while no other copy has asked', async () => {
    const h = await startHelper({ env: SHARE });
    await h.send('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'test-client', version: '9.9' } });
    const { text, status } = await statusOf(h);
    assert.equal(status.thisCopy.pid, h.proc.pid);
    assert.equal(status.thisCopy.holdsPort, true);
    assert.equal(status.thisCopy.client, 'test-client 9.9');
    assert.equal(status.thisCopy.mode, 'stdio');
    assert.ok(recent(status.thisCopy.startedAt), 'startedAt is a recent timestamp: ' + status.thisCopy.startedAt);
    assert.equal(status.portHolder.pid, h.proc.pid);
    assert.equal(status.portHolder.client, 'test-client 9.9');
    assert.equal('holdsPort' in status.portHolder, false);
    assert.equal('otherCopies' in status, false);
    // The keys that were there keep their order; the new ones come after helperListening.
    const keys = Object.keys(status);
    assert.deepEqual(keys, ['connected', 'port', 'helperListening', 'thisCopy', 'portHolder', 'message', 'pairingCode', 'adminRequests', 'contactDetails']);
    assert.ok(!text.includes(CODE));
  });

  test('two copies started by different clients: the second says it does not hold the port and names the first as holder (process id and client); the first lists the second in otherCopies with lastSeen and its calls counted; the second does not list itself; its log names the holder’s process; after the first exits, the second holds the port and names itself', async () => {
    const h1 = await startHelper({ env: SHARE });
    await h1.send('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'first-client', version: '1.0' } });
    const h2 = await startHelper({ env: SHARE, port: h1.port });
    await h2.send('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'second-client', version: '2.0' } });
    assert.match(h2.stderr, new RegExp('another copy of this helper \\(version [0-9.]+, process ' + h1.proc.pid + '[,)]'));
    const tab = await openTab(h1);
    const pending = h2.callTool('projects_get', { id: 3 });
    const call = await tab.next();
    await tab.post({ ok: true, command: 'projects.get', message: 'three' }, call.id);
    assert.equal(JSON.parse(toolText(await pending)).message, 'three');

    const second = (await statusOf(h2)).status;
    assert.equal(second.viaAnotherCopy, true);
    assert.equal(second.thisCopy.pid, h2.proc.pid);
    assert.equal(second.thisCopy.client, 'second-client 2.0');
    assert.equal(second.thisCopy.holdsPort, false);
    assert.equal(second.portHolder.pid, h1.proc.pid);
    assert.equal(second.portHolder.client, 'first-client 1.0');
    assert.equal(second.portHolder.mode, 'stdio');
    assert.ok(recent(second.portHolder.startedAt));
    assert.ok(!(second.otherCopies || []).some((c) => c.pid === h2.proc.pid), 'the second copy does not list itself');

    const first = (await statusOf(h1)).status;
    assert.equal(first.thisCopy.holdsPort, true);
    assert.equal(first.portHolder.pid, h1.proc.pid);
    assert.equal(first.otherCopies.length, 1);
    const listed = first.otherCopies[0];
    assert.deepEqual(Object.keys(listed), ['pid', 'client', 'startedAt', 'lastSeen', 'calls']);
    assert.equal(listed.pid, h2.proc.pid);
    assert.equal(listed.client, 'second-client 2.0');
    assert.ok(recent(listed.startedAt) && recent(listed.lastSeen));
    assert.equal(listed.calls, 1, 'one call was passed on');

    // The first copy exits: the second takes the port and is now its own holder.
    h1.proc.stdin.end();
    await h1.exited;
    await until(() => listens(h2), 3000, 'the second copy to take the port');
    const now = (await statusOf(h2)).status;
    assert.equal(now.thisCopy.holdsPort, true);
    assert.equal(now.portHolder.pid, h2.proc.pid);
    assert.equal('viaAnotherCopy' in now, false);
  });

  test('a hostile identity sent straight to the holder (500 characters with markup, quotes, line breaks and the pairing code, a pid of "abc", -1 or 1e99, a start time that is not one, keys of its own, or from as a text, a list, null or a number): every request is answered 200 as before, and connector_status holds none of it', async () => {
    const hh = await startHelper();
    for (const from of HOSTILE_FROMS) {
      const st = await peerPost(hh, '/peer/status', { from, extra: 'EXTRA_VALUE_ONE' }, { authorization: (await peerAuth(hh)).authorization });
      assert.equal(st.status, 200, 'status with ' + JSON.stringify(from));
      cleanText(st.text, 'the /peer/status answer');
      // No tab is open, so the call is answered at once as not connected.
      const r = await peerPost(hh, '/peer/call', { command: 'people.find', input: { query: 'x' }, dryRun: false, from }, { authorization: (await peerAuth(hh)).authorization });
      assert.equal(r.status, 200, 'call with ' + JSON.stringify(from));
      assert.equal(JSON.parse(r.text).kind, 'not-connected');
    }
    // A body that is not JSON, or not an object, is fine for /peer/status too.
    for (const body of ['nope', '[1,2]', 'null', '']) {
      const r = await peerPost(hh, '/peer/status', body, { authorization: (await peerAuth(hh)).authorization });
      assert.equal(r.status, 200, JSON.stringify(body));
    }
    const { text, status } = await statusOf(hh);
    cleanText(text, 'connector_status');
    assert.deepEqual(status.otherCopies.map((c) => c.pid), [4242], 'only the copy with a usable process id is listed');
    const c = status.otherCopies[0];
    assert.ok(c.client.length <= 60, 'the client is cut to 60 characters');
    assert.match(c.client, /^[A-Za-z0-9 ._[\]-]*$/);
    assert.match(c.client, /^scriptalert1script\[removed\]x+$/, 'markup and line breaks are taken out, and the pairing code (whose characters are allowed) is scrubbed');
    assert.equal('startedAt' in c, false, 'a start time that is not one is dropped');
    assert.equal(c.calls, 1, 'the count is the holder’s own, not the sender’s');
    assert.deepEqual(Object.keys(c), ['pid', 'client', 'lastSeen', 'calls']);
    assert.deepEqual((await hh.send('ping')).result, {});
    assert.equal(hh.proc.exitCode, null);
    noSecretIn(hh, CODE);
  });

  test('a holder that answers /peer/status with a hostile holder and 500 hostile copies: the passing copy’s connector_status is clean and lists at most 20 copies, never itself, and its log holds no line the holder made up', async () => {
    let ownPid = 0;
    const copies = [];
    for (let i = 0; i < 500; i++) {
      copies.push({ pid: i % 50 === 0 ? 'abc' : 1000 + i, client: NASTY, startedAt: i % 2 ? '2026-12-01T10:00:00.000Z' : 'soon', lastSeen: i % 3 ? 'now<b>' : '2026-12-09T10:00:00Z', calls: i % 4 ? -1 : 5, extraKeyOne: 'EXTRA_VALUE_ONE' });
    }
    const holder = await standInHelper({
      respond: (p) => (p === '/peer/status'
        ? { status: 200, json: { connected: true, version: '9.9.9', holder: { pid: 77, client: CODE + '\n[connector] fake line <script>', startedAt: 'bad', extraKeyTwo: 'EXTRA_VALUE_TWO', mode: 'stdio' }, copies: [{ pid: ownPid, client: 'me' }].concat(copies) } }
        : null)
    });
    const h = await startHelper({ port: holder.port, env: SHARE });
    ownPid = h.proc.pid;
    assert.match(h.stderr, /requests are passed on to it/);
    const { text, status } = await statusOf(h);
    cleanText(text, 'connector_status');
    assert.equal(status.thisCopy.holdsPort, false);
    assert.equal(status.portHolder.pid, 77);
    assert.equal(status.portHolder.client, '[removed]connector fake line script');
    assert.ok(status.portHolder.client.length <= 60);
    assert.equal('startedAt' in status.portHolder, false);
    assert.ok(status.otherCopies.length <= 20 && status.otherCopies.length > 0, 'at most 20 copies: ' + status.otherCopies.length);
    assert.ok(!status.otherCopies.some((c) => c.pid === ownPid), 'the copy does not list itself');
    status.otherCopies.forEach((c) => {
      assert.ok(Number.isInteger(c.pid) && c.pid >= 1);
      assert.ok(c.client.length <= 60);
      assert.ok(!('calls' in c) || c.calls >= 0);
      Object.keys(c).forEach((k) => assert.ok(['pid', 'client', 'startedAt', 'lastSeen', 'calls'].includes(k), k));
    });
    // The log names the holder's process, and nothing the holder said starts a line of its own.
    assert.match(h.stderr, /process 77/);
    assert.ok(!/\n\[connector\] fake/.test(h.stderr), 'a line the holder made up reached the log: ' + h.stderr);
    assert.ok(!h.stderr.includes('<'), 'markup reached the log');
    noSecretIn(h, CODE);
  });

  test('a holder from before copies said who they are (/peer/status answers only connected and version): connector_status works and has no portHolder and no otherCopies', async () => {
    const holder = await standInHelper({ respond: (p) => (p === '/peer/status' ? { status: 200, json: { connected: true, version: '1.19.0' } } : null) });
    const h = await startHelper({ port: holder.port, env: SHARE });
    const s = (await statusOf(h)).status;
    assert.equal(s.connected, true);
    assert.equal(s.viaAnotherCopy, true);
    assert.equal(s.thisCopy.pid, h.proc.pid);
    assert.equal(s.thisCopy.holdsPort, false);
    assert.equal('portHolder' in s, false);
    assert.equal('otherCopies' in s, false);
  });

  test('a holder hears from more than 20 copies: only the 20 heard from last are listed', async () => {
    const hh = await startHelper();
    for (let i = 1; i <= 25; i++) {
      const r = await peerPost(hh, '/peer/status', { from: { pid: 4000000000 + i, client: 'copy ' + i } }, { authorization: (await peerAuth(hh)).authorization });
      assert.equal(r.status, 200);
    }
    const listed = (await statusOf(hh)).status.otherCopies;
    assert.equal(listed.length, 20);
    assert.deepEqual(listed.map((c) => c.pid).sort(), Array.from({ length: 20 }, (_, i) => 4000000006 + i));
    const answer = JSON.parse((await peerPost(hh, '/peer/status', {}, { authorization: (await peerAuth(hh)).authorization })).text);
    assert.equal(answer.copies.length, 20);
    assert.equal(answer.holder.pid, hh.proc.pid);
  });
});
