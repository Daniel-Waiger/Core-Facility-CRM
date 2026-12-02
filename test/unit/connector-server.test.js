/* connector-server.test.js — the assistant helper (connector/server.js), run as the real process.
 *
 * The helper has two faces and this speaks to both: MCP over its stdin/stdout, the way Claude
 * Desktop does, and HTTP/Server-Sent Events on 127.0.0.1, the way the app's tab does. Each test
 * that needs a fresh helper starts one on a free port with a fixed pairing code and a throwaway
 * home folder; nothing here needs a network or an install.
 */
'use strict';

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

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

/* Starts the helper and gives back a handle for both faces. */
async function startHelper({ env = {}, code = CODE } = {}) {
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
  // Wait until the HTTP face answers.
  for (let i = 0; i < 100; i++) {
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
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/* Acts as the browser tab: opens the event stream and collects what the helper sends. */
function openTab(h, { token = CODE, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    let buffer = '';
    let closed = false;
    const tab = {
      events,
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
      post(result, id, { auth = 'Bearer ' + CODE } = {}) {
        return request(h, 'POST', '/result', { headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ id, result }) });
      },
      close() { req.destroy(); }
    };
    const req = http.request({ host: '127.0.0.1', port: h.port, method: 'GET', path: '/events?token=' + encodeURIComponent(token), headers: Object.assign({ Host: `127.0.0.1:${h.port}` }, headers) }, (res) => {
      if (res.statusCode !== 200) { res.resume(); resolve({ status: res.statusCode }); return; }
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
    assert.match(status.pairingCode, /extension/);
    assert.ok(!toolText(s).includes(CODE));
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
  test('GET /hello needs no token and names the helper', async () => {
    h = await startHelper();
    const r = await request(h, 'GET', '/hello');
    assert.equal(r.status, 200);
    const body = JSON.parse(r.text);
    assert.equal(body.app, 'core-facility-connector');
    assert.equal(typeof body.version, 'string');
    assert.equal(r.headers['access-control-allow-origin'], undefined, 'no cross-origin read without a token');
  });

  test('without the token, or with a wrong one, every other request is 401 and says nothing', async () => {
    for (const [method, p, headers] of [
      ['GET', '/events', {}],
      ['GET', '/events?token=wrong-wrong-wrong', {}],
      ['GET', '/events?token=', {}],
      ['POST', '/result', {}],
      ['POST', '/result', { Authorization: 'Bearer wrong-wrong-wrong' }],
      ['POST', '/result', { Authorization: 'Basic ' + CODE }],
      ['GET', '/anything-else', {}],
      ['POST', '/hello', {}]
    ]) {
      const r = await request(h, method, p, { headers, body: method === 'POST' ? '{}' : undefined });
      assert.equal(r.status, 401, method + ' ' + p);
      assert.equal(r.text, '', method + ' ' + p + ' leaks nothing');
      assert.equal(r.headers['access-control-allow-origin'], undefined);
    }
  });

  test('a token in the query string is accepted for /events only, not for /result', async () => {
    const r = await request(h, 'POST', '/result?token=' + CODE, { headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 401);
  });

  test('a Host header other than 127.0.0.1:<port> or localhost:<port> is refused (DNS rebinding)', async () => {
    for (const host of ['evil.example', 'evil.example:' + h.port, '127.0.0.1', '127.0.0.1:1', '0.0.0.0:' + h.port]) {
      for (const p of ['/hello', '/events?token=' + CODE]) {
        const r = await request(h, 'GET', p, { host });
        assert.equal(r.status, 403, host + ' ' + p);
        assert.ok(!r.text.includes(CODE));
      }
    }
    assert.equal((await request(h, 'GET', '/hello', { host: 'localhost:' + h.port })).status, 200);
    assert.equal((await request(h, 'OPTIONS', '/events', { host: 'evil.example' })).status, 403);
  });

  test('a preflight is answered without a token; the origin is echoed only for a request with the token', async () => {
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
    const r = await request(h, 'POST', '/result', { headers: { Authorization: 'Bearer ' + CODE, 'Content-Type': 'application/json' }, body: '{"id":"x","result":{"pad":"' + 'a'.repeat(2 * 1024 * 1024 + 10) + '"}}' }).catch((e) => ({ status: 'reset:' + e.code }));
    assert.ok(r.status === 413 || String(r.status).startsWith('reset'), 'got ' + r.status);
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
    const r = await request(h, 'POST', '/result', { headers: { Authorization: 'Bearer ' + CODE }, body: '{"id":1}' });
    assert.equal(r.status, 400);
    const r2 = await request(h, 'POST', '/result', { headers: { Authorization: 'Bearer ' + CODE }, body: 'nope' });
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
    assert.equal(toolText(r), 'The request was not approved in time. Nothing was changed.');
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
    assert.ok(status.pairingCode.includes(file), 'the person is told where the file is');
    assert.ok(!JSON.stringify(status).includes(code), 'but not given the code');
    const tab = await openTab(h, { token: code });
    assert.equal(tab.status, 200, 'the generated code works');
    tab.close();
    h.stop();
    // A second start with the same home reads the same code instead of making another.
    const again = await startHelper({ code: null, env: { HOME: h.home, USERPROFILE: h.home } });
    assert.equal(fs.readFileSync(file, 'utf8').trim(), code);
    const tab2 = await openTab(again, { token: code });
    assert.equal(tab2.status, 200);
    tab2.close();
  });

  test('a CFT_PAIRING_CODE shorter than 8 characters stops the helper with a message', async () => {
    const port = await freePort();
    const proc = spawn(process.execPath, [SERVER], { env: Object.assign({}, process.env, { CFT_PORT: String(port), CFT_PAIRING_CODE: 'short' }), stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    proc.stderr.on('data', (d) => { err += d; });
    const code = await new Promise((r) => proc.on('exit', r));
    assert.equal(code, 1);
    assert.match(err, /at least 8 characters/);
  });

  test('the helper exits when its stdin closes', async () => {
    const h = await startHelper();
    h.proc.stdin.end();
    assert.equal(await h.exited, 0);
  });
});
