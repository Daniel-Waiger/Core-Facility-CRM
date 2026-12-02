#!/usr/bin/env node
/* server.js — the helper for the assistant connector. Plain Node 18+, no dependencies.
 *
 * One process, two faces:
 *
 *   MCP over stdio    Claude Desktop starts this file and speaks JSON-RPC 2.0 to it, one JSON object
 *                     per line. The helper holds no data and no rules: every tool call is handed to
 *                     the Core Facility Tracker tab the person has open, which runs it through
 *                     Commands.runExternal and answers. Log to stderr only — stdout is the protocol.
 *   HTTP on 127.0.0.1 For that browser tab, and for nothing else:
 *                       GET  /hello            detection only; no token
 *                       GET  /events?token=…   Server-Sent Events: each pending call, one at a time
 *                       POST /result           the tab's answer to a call (Authorization: Bearer …)
 *
 * The tools are connector/tools.json, a snapshot of Commands.list() written by build-tools.js; a
 * unit test fails when the snapshot and the live command list differ.
 *
 * The pairing token is never sent to the tab and never put in a tool result.
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');

const HELPER_VERSION = '1.0.0';
const APP_ID = 'core-facility-connector';
const DEFAULT_PORT = 47821;
const MAX_BODY = 2 * 1024 * 1024;
const NOT_CONNECTED = 'Core Facility Tracker is not connected. Open it in your browser, go to Settings, and turn on Assistant Connection.';
const NOT_APPROVED = 'The request was not approved in time. Nothing was changed.';
const LOST = 'The connection to Core Facility Tracker was lost before it answered. Check the app to see whether the change was made.';
const DRY_RUN_SENTENCE = 'Set dryRun to true to see what this would do without changing anything.';
const STATUS_TOOL = 'connector_status';

const CALL_TIMEOUT_MS = Number(process.env.CFT_CALL_TIMEOUT_MS) > 0 ? Number(process.env.CFT_CALL_TIMEOUT_MS) : 5 * 60 * 1000;
const HEARTBEAT_MS = Number(process.env.CFT_HEARTBEAT_MS) > 0 ? Number(process.env.CFT_HEARTBEAT_MS) : 20 * 1000;

function log(...args) { process.stderr.write('[connector] ' + args.join(' ') + '\n'); }

/* ---------------- Pairing code ---------------- */

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
function generateCode() {
  let s = '';
  for (let i = 0; i < 24; i++) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return s;
}

// Returns { code, source } where source is a sentence fragment telling the person where to find it.
function loadPairingCode() {
  const fromEnv = process.env.CFT_PAIRING_CODE;
  if (fromEnv !== undefined && fromEnv !== '') {
    if (fromEnv.length < 8) throw new Error('CFT_PAIRING_CODE must be at least 8 characters.');
    return { code: fromEnv, source: 'the code you entered in the extension’s settings' };
  }
  const dir = path.join(os.homedir(), '.core-facility-connector');
  const file = path.join(dir, 'pairing-code');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 8) return { code: existing, source: 'the file ' + file };
  } catch (_) { /* first start */ }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const code = generateCode();
  fs.writeFileSync(file, code + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (_) { /* best effort on platforms without modes */ }
  return { code, source: 'the file ' + file };
}

function sameToken(given, expected) {
  if (typeof given !== 'string') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/* ---------------- Tools ---------------- */

const mcpName = (commandName) => commandName.replace(/\./g, '_');

function loadTools() {
  const snapshot = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools.json'), 'utf8'));
  const byMcpName = new Map();
  const tools = snapshot.map((c) => {
    const name = mcpName(c.name);
    if (name === STATUS_TOOL || byMcpName.has(name)) throw new Error('Two tools would be called "' + name + '"');
    byMcpName.set(name, c);
    const write = !c.readOnly;
    const inputSchema = JSON.parse(JSON.stringify(c.inputSchema));
    if (write) {
      inputSchema.properties = Object.assign({}, inputSchema.properties, {
        dryRun: { type: 'boolean', description: 'When true, shows what this would do and changes nothing.' }
      });
    }
    return {
      name,
      title: c.title,
      description: write ? (c.description + ' ' + DRY_RUN_SENTENCE) : c.description,
      inputSchema,
      annotations: { title: c.title, readOnlyHint: !!c.readOnly, destructiveHint: !!c.destructive }
    };
  });
  tools.push({
    name: STATUS_TOOL,
    title: 'Connection Status',
    description: 'Says whether Core Facility Tracker is open in a browser and connected to this helper, and what the person must do if it is not.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'Connection Status', readOnlyHint: true, destructiveHint: false }
  });
  return { tools, byMcpName };
}

/* ---------------- The one open tab, and the queue of calls to it ---------------- */

function createRelay() {
  let tab = null;          // { res, heartbeat }
  let inflight = null;     // the entry the tab is working on
  const queue = [];

  function connected() { return !!tab; }

  function sseSend(res, event, data) {
    try { res.write((event ? 'event: ' + event + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n'); } catch (_) { /* gone */ }
  }

  function attach(res) {
    if (tab) {
      // A second tab replaces the first. Tell it, so it does not simply reconnect and take the
      // connection back (two tabs would then trade it forever).
      sseSend(tab.res, 'replaced', {});
      detach(tab, true);
    }
    const mine = { res, heartbeat: null };
    mine.heartbeat = setInterval(() => { try { res.write(': keep-alive\n\n'); } catch (_) { /* gone */ } }, HEARTBEAT_MS);
    tab = mine;
    res.on('close', () => detach(mine, false));
    sseSend(res, 'ready', {});
    return mine;
  }

  function detach(which, endIt) {
    clearInterval(which.heartbeat);
    if (endIt) { try { which.res.end(); } catch (_) { /* gone */ } }
    if (tab !== which) return;
    tab = null;
    if (inflight) finish(inflight, { kind: 'lost' });
    pump();
  }

  function finish(entry, outcome) {
    if (entry.done) return;
    entry.done = true;
    clearTimeout(entry.timer);
    if (inflight === entry) inflight = null;
    entry.resolve(outcome);
  }

  function pump() {
    while (!inflight && queue.length) {
      const entry = queue.shift();
      if (entry.done) continue;
      if (!tab) { finish(entry, { kind: 'not-connected' }); continue; }
      inflight = entry;
      entry.timer = setTimeout(() => {
        if (tab) sseSend(tab.res, 'cancel', { id: entry.id });
        finish(entry, { kind: 'timeout' });
        pump();
      }, CALL_TIMEOUT_MS);
      sseSend(tab.res, null, { id: entry.id, name: entry.command, input: entry.input, dryRun: entry.dryRun });
    }
  }

  // Returns { promise, cancel }: the promise settles with { kind, result? }; cancel() withdraws the call.
  function call(command, input, dryRun) {
    let entry;
    const promise = new Promise((resolve) => {
      entry = { id: crypto.randomUUID(), command, input, dryRun, resolve, done: false, timer: null };
    });
    const cancel = () => {
      if (entry.done) return;
      if (inflight === entry && tab) sseSend(tab.res, 'cancel', { id: entry.id });
      finish(entry, { kind: 'cancelled' });
      pump();
    };
    if (!tab) { finish(entry, { kind: 'not-connected' }); return { promise, cancel }; }
    queue.push(entry);
    pump();
    return { promise, cancel };
  }

  function answer(id, result) {
    if (!inflight || inflight.id !== id) return false;
    finish(inflight, { kind: 'result', result });
    pump();
    return true;
  }

  return { attach, call, answer, connected };
}

/* ---------------- HTTP face ---------------- */

function createHttp({ relay, getToken, getPort }) {
  const hostOk = (host) => {
    if (typeof host !== 'string') return false;
    const h = host.toLowerCase();
    const p = getPort();
    return h === '127.0.0.1:' + p || h === 'localhost:' + p;
  };

  function corsHeaders(req, withToken, preflight) {
    const h = { Vary: 'Origin' };
    const origin = req.headers.origin;
    if (origin && (withToken || preflight)) h['Access-Control-Allow-Origin'] = origin;
    if (preflight) {
      h['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
      h['Access-Control-Allow-Headers'] = 'authorization, content-type';
      h['Access-Control-Allow-Private-Network'] = 'true';
      h['Access-Control-Max-Age'] = '600';
    }
    return h;
  }

  function send(res, status, headers, body) {
    const payload = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(status, Object.assign({ 'Cache-Control': 'no-store' }, typeof body === 'string' || body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }, headers));
    res.end(payload);
  }

  function readBody(req, res, cb) {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > MAX_BODY) {
        over = true;
        send(res, 413, {}, { error: 'too large' });
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!over) cb(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', () => { /* the client went away */ });
  }

  return http.createServer((req, res) => {
    if (!hostOk(req.headers.host)) { send(res, 403, {}, { error: 'bad host' }); return; }
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch (_) { send(res, 400, {}, { error: 'bad url' }); return; }

    if (req.method === 'OPTIONS') { send(res, 204, corsHeaders(req, false, true)); return; }

    if (req.method === 'GET' && url.pathname === '/hello') {
      send(res, 200, {}, { app: APP_ID, version: HELPER_VERSION });
      return;
    }

    // Everything else needs the pairing token, and without it gets a bare 401 and nothing more.
    const auth = req.headers.authorization || '';
    const bearer = /^Bearer (.+)$/i.exec(auth);
    const given = bearer ? bearer[1] : (url.pathname === '/events' ? url.searchParams.get('token') : null);
    if (!sameToken(given, getToken())) { send(res, 401, {}, ''); return; }
    const cors = corsHeaders(req, true, false);

    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, Object.assign({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }, cors));
      res.write(': connected\n\n');
      relay.attach(res);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/result') {
      readBody(req, res, (text) => {
        let msg;
        try { msg = JSON.parse(text); } catch (_) { send(res, 400, cors, { error: 'not json' }); return; }
        if (!msg || typeof msg.id !== 'string' || !msg.result || typeof msg.result !== 'object' || Array.isArray(msg.result)) {
          send(res, 400, cors, { error: 'expected { id, result }' });
          return;
        }
        if (!relay.answer(msg.id, msg.result)) { send(res, 409, cors, { error: 'no such call is waiting' }); return; }
        send(res, 200, cors, { ok: true });
      });
      return;
    }

    send(res, 404, cors, { error: 'not found' });
  });
}

/* ---------------- MCP face ---------------- */

function main() {
  let pairing;
  try { pairing = loadPairingCode(); } catch (e) { log(e.message); process.exit(1); }

  const portText = process.env.CFT_PORT;
  const port = portText === undefined || portText === '' ? DEFAULT_PORT : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) { log('CFT_PORT must be a whole number from 1 to 65535.'); process.exit(1); }

  const { tools, byMcpName } = loadTools();
  const relay = createRelay();
  let listening = false;
  let listenError = '';

  const server = createHttp({ relay, getToken: () => pairing.code, getPort: () => port });
  server.on('error', (e) => {
    listenError = e.code === 'EADDRINUSE'
      ? `Port ${port} is already in use, probably by another copy of this helper.`
      : `The helper could not listen on port ${port}: ${e.message}`;
    log(listenError);
  });
  server.listen(port, '127.0.0.1', () => { listening = true; log(`listening on 127.0.0.1:${port}; pairing code is in ${pairing.source}`); });

  const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const reply = (id, result) => out({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => out({ jsonrpc: '2.0', id, error: { code, message } });
  const toolText = (text, isError) => ({ content: [{ type: 'text', text }], isError: !!isError });

  function statusText() {
    const connected = relay.connected();
    return JSON.stringify({
      connected,
      port,
      helperListening: listening,
      message: connected
        ? 'Core Facility Tracker is open and connected.'
        : (listenError || NOT_CONNECTED),
      pairingCode: 'The pairing code is in ' + pairing.source + '. Enter it in Settings, Assistant Connection, in Core Facility Tracker.'
    });
  }

  const pendingByRequest = new Map();   // JSON-RPC id -> the queued call's cancel()

  async function callTool(msg) {
    const p = msg.params || {};
    if (typeof p.name !== 'string') return fail(msg.id, -32602, 'tools/call needs a tool name');
    if (p.name === STATUS_TOOL) return reply(msg.id, toolText(statusText(), false));
    const def = byMcpName.get(p.name);
    if (!def) return fail(msg.id, -32602, 'Unknown tool: ' + p.name);
    const args = p.arguments == null ? {} : p.arguments;
    if (typeof args !== 'object' || Array.isArray(args)) return reply(msg.id, toolText('The arguments must be an object.', true));
    const input = Object.assign({}, args);
    let dryRun = false;
    if (!def.readOnly && Object.prototype.hasOwnProperty.call(input, 'dryRun')) {
      if (typeof input.dryRun !== 'boolean') return reply(msg.id, toolText('dryRun must be true or false.', true));
      dryRun = input.dryRun;
      delete input.dryRun;
    }
    const pending = relay.call(def.name, input, dryRun);
    pendingByRequest.set(msg.id, pending.cancel);
    const outcome = await pending.promise;
    pendingByRequest.delete(msg.id);
    if (outcome.kind === 'cancelled') return;     // the client withdrew the request; no answer is expected
    if (outcome.kind === 'not-connected') return reply(msg.id, toolText(NOT_CONNECTED, true));
    if (outcome.kind === 'timeout') return reply(msg.id, toolText(NOT_APPROVED, true));
    if (outcome.kind === 'lost') return reply(msg.id, toolText(LOST, true));
    const result = outcome.result;
    // The token is never given to the tab, so it cannot come back — but a result is text from
    // outside this process, and the one thing that must never reach the assistant is the code.
    const text = JSON.stringify(result).split(pairing.code).join('[removed]');
    return reply(msg.id, toolText(text, result.ok === false));
  }

  function handle(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') {
      if (msg && typeof msg === 'object' && msg.id !== undefined && !('method' in msg)) return;   // a response to us; we never ask
      return fail(msg && msg.id !== undefined ? msg.id : null, -32600, 'Invalid request');
    }
    const isRequest = msg.id !== undefined && msg.id !== null;
    switch (msg.method) {
      case 'initialize': {
        const p = msg.params || {};
        return reply(msg.id, {
          protocolVersion: typeof p.protocolVersion === 'string' ? p.protocolVersion : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'core-facility-tracker', version: HELPER_VERSION },
          instructions: 'These tools read and change a core facility’s records in the Core Facility Tracker app. Every change must be allowed by a person in the app before it happens, so expect a change to wait for them. Use connector_status if a call says the app is not connected.'
        });
      }
      case 'notifications/initialized': return;
      case 'notifications/cancelled': {
        const cancel = pendingByRequest.get(msg.params && msg.params.requestId);
        if (cancel) cancel();
        return;
      }
      case 'ping': return isRequest ? reply(msg.id, {}) : undefined;
      case 'tools/list': return reply(msg.id, { tools });
      case 'tools/call': {
        if (!isRequest) return;
        callTool(msg).catch((e) => { log('tools/call failed: ' + (e && e.stack || e)); fail(msg.id, -32603, 'Internal error'); });
        return;
      }
      default:
        if (isRequest) return fail(msg.id, -32601, 'Method not found: ' + msg.method);
    }
  }

  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch (_) { return fail(null, -32700, 'Parse error'); }
    try { handle(msg); } catch (e) { log('handler failed: ' + (e && e.stack || e)); if (msg && msg.id !== undefined) fail(msg.id, -32603, 'Internal error'); }
  });
  rl.on('close', () => { server.close(); process.exit(0); });
}

module.exports = { loadTools, mcpName, HELPER_VERSION, NOT_CONNECTED, DRY_RUN_SENTENCE };
if (require.main === module) main();
