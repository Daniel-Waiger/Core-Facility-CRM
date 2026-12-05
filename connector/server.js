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
 *                       GET  /hello?nonce=…    the helper proves it knows the pairing code, and hands
 *                                              out a one-use challenge (no nonce: detection only)
 *                       GET  /events           Server-Sent Events: each pending call, one at a time
 *                       POST /result           the tab's answer to a call
 *                     /events and /result carry `Authorization: Bearer <session token>`; the token is
 *                     made by the tab from the pairing code and the challenge (see "Handshake").
 *
 * The tools are connector/tools.json, a snapshot of Commands.list({ assistant: true }) written by build-tools.js; a
 * unit test fails when the snapshot and the live command list differ.
 *
 * The pairing code itself is never sent over HTTP by either side and never put in a tool result.
 *
 * Handshake (HMAC-SHA-256, both directions labelled differently so neither proof can be replayed as
 * the other, and both bound to this helper's port so a stand-in on another port cannot relay them):
 *   tab    -> GET /hello?nonce=N                 N: 32 random bytes, hex
 *   helper -> { proof, challenge: C }            proof = HMAC(code, 'cft-helper-v1|<port>|N'); C: 64 hex characters,
 *                                                single-use, good for 60 s, and kept in no table (see "Challenges")
 *   tab verifies the proof; only then does it send anything derived from the code:
 *   tab    -> GET /events, Authorization: Bearer C.T      T = HMAC(code, 'cft-tab-v1|<port>|C')
 *   helper checks T in constant time, spends C, and T becomes the session token until that stream closes.
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');

const HELPER_VERSION = '1.16.0';   // the app's version: test/unit/connector-bundle.test.js keeps the two together
const APP_ID = 'core-facility-connector';
const DEFAULT_PORT = 47821;
const MAX_BODY = 2 * 1024 * 1024;
const NOT_CONNECTED = 'Core Facility Tracker is not connected. Open it in your browser, go to Settings, and turn on Assistant Connection.';
const NOT_APPROVED = 'The request was not approved in time, so it was withdrawn and nothing was changed. Do not send the same request again straight away: ask the person to look at Core Facility Tracker, and only try again if they say they are ready to answer it. Before assuming nothing happened, they can check Recent Assistant Changes in Settings.';
const LOST = 'The connection to Core Facility Tracker was lost before it answered. Check the app to see whether the change was made.';
const DRY_RUN_SENTENCE = 'Set dryRun to true to see what this would do without changing anything.';
const STATUS_TOOL = 'connector_status';
// Said to the assistant up front (owner's ruling D1): the helper cannot know whether the person has allowed
// contact details in the app, so it says what is true by default and where the person changes it. The rule
// itself is the app's (Commands.runExternal); the helper hides nothing and holds nothing.
const CONTACTS_SENTENCE = 'People\u2019s contact details (email, mobile, work ID, ORCID iD and other ID) read \u201C[hidden]\u201D and cannot be searched unless the person allows them in the app\u2019s Settings, so if you see \u201C[hidden]\u201D, tell the person it is private instead of guessing it, and never send text containing \u201C[hidden]\u201D back in a change (it is refused, because it would overwrite the detail you cannot see: leave that field out to keep what is stored). While they are hidden the app\u2019s answers to you are short on purpose: it never repeats what you sent (except the dates, times and record numbers you sent, each in a field of its own), a refusal gives a code, the field and one fixed sentence, a change says only that it was done and returns its numbers, dates, times and ids, and a lookup starts with one fixed sentence (its title and \u201Chere is the answer\u201D) with the counts, totals and amounts as plain numbers in its data, so look a record up to read what was saved and read the numbers from the data. The person sees the full wording in the app, and gets full answers back by allowing contact details in Settings.';
// Said to the assistant up front (owner's ruling A2): a tool whose description ends "Needs Admin Mode." is not closed to it, but
// the helper cannot know whether the person has allowed admin requests, so it says what is true and where the person decides.
// The rule is the app's (Commands.runExternal): the helper holds none, and the assistant cannot say it has Admin Mode.
const ADMIN_SENTENCE = 'A tool whose description ends \u201CNeeds Admin Mode.\u201D works only if the person has allowed admin requests in the app\u2019s Settings and Admin Mode is switched on in the app; otherwise it is refused with the code admin-required and nothing is asked of the person. Even then, every change waits for the person\u2019s Allow in the app, so expect it to wait, and never try to switch Admin Mode on yourself: you cannot.';
// What the assistant is told, in every tool answer, when the helper has no usable pairing code.
const PAIRING_PROBLEM = 'The Pairing Code in the extension\'s settings is missing or shorter than 20 characters. In Core Facility Tracker open Settings, Assistant Connection, press Generate Code, paste the code into the extension\'s settings, and restart the extension.';

const MIN_CODE_LENGTH = 20;
const KNOWN_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18'];
const positive = (name, fallback) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback);
// The environment overrides exist so the tests can run in milliseconds; none of them is a setting.
const CALL_TIMEOUT_MS = positive('CFT_CALL_TIMEOUT_MS', 5 * 60 * 1000);
const HEARTBEAT_MS = positive('CFT_HEARTBEAT_MS', 20 * 1000);
const PROGRESS_MS = positive('CFT_PROGRESS_MS', 15 * 1000);
const CHALLENGE_TTL_MS = positive('CFT_CHALLENGE_TTL_MS', 60 * 1000);

function log(...args) { process.stderr.write('[connector] ' + args.join(' ') + '\n'); }

/* ---------------- Pairing code ---------------- */

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
function generateCode() {
  let s = '';
  for (let i = 0; i < 24; i++) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return s;
}

// Returns { code, source } where source is a sentence fragment telling the person where to find it,
// or { problem } when the setting is not a usable code (too short, or the extension's own placeholder
// text that was never filled in). A problem does not stop the helper: it keeps speaking MCP, without
// opening its port, and says in plain words what to do (see main).
function loadPairingCode() {
  const fromEnv = process.env.CFT_PAIRING_CODE;
  if (fromEnv !== undefined && fromEnv !== '') {
    if (/^\$\{/.test(fromEnv)) {
      return { problem: 'CFT_PAIRING_CODE is still the extension\'s placeholder text, so no code was entered. Enter a long random code (at least ' + MIN_CODE_LENGTH + ' characters) in the extension\'s Pairing Code setting and in Settings, Assistant Connection.' };
    }
    if (fromEnv.length < MIN_CODE_LENGTH) {
      return { problem: 'CFT_PAIRING_CODE must be at least ' + MIN_CODE_LENGTH + ' characters. Choose a long random one (for example the output of: node -e "console.log(require(\'crypto\').randomBytes(24).toString(\'base64url\'))") and enter the same code in Settings, Assistant Connection.' };
    }
    return { code: fromEnv, source: 'the CFT_PAIRING_CODE setting' };
  }
  const dir = path.join(os.homedir(), '.core-facility-connector');
  const file = path.join(dir, 'pairing-code');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= MIN_CODE_LENGTH) return { code: existing, source: 'the file ' + file };
  } catch (_) { /* first start */ }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const code = generateCode();
  fs.writeFileSync(file, code + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (_) { /* best effort on platforms without modes */ }
  return { code, source: 'the file ' + file };
}

function sameToken(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/* ---------------- Handshake (see the header) ---------------- */

const hmacHex = (code, message) => crypto.createHmac('sha256', code).update(message).digest('hex');
const helperProof = (code, port, nonce) => hmacHex(code, 'cft-helper-v1|' + port + '|' + nonce);
const tabToken = (code, port, challenge) => hmacHex(code, 'cft-tab-v1|' + port + '|' + challenge);
const HEX64 = /^[0-9a-f]{64}$/;

/* Challenges. A challenge is 64 hex characters: 10 random bytes, the moment it stops being good (6 bytes,
   milliseconds since 1970), and the first 16 bytes of HMAC-SHA-256(a key made when the helper started,
   random || expiry). The helper can therefore recognise a challenge it issued without having kept it:
   asking for challenges, however many times, takes nothing from anyone else's. All that is kept is the
   list of challenges already spent, and only until their own expiry; a challenge goes onto it only
   when a valid token for it arrives, which needs the pairing code, so it cannot be filled by a stranger. */
function createChallenges() {
  const key = crypto.randomBytes(32);
  const spent = new Map();   // challenge -> expiry time, for challenges that have been used
  const mac = (head) => crypto.createHmac('sha256', key).update(head).digest('hex').slice(0, 32);
  const purge = () => { const now = Date.now(); for (const [c, until] of spent) if (until <= now) spent.delete(c); };
  const parse = (c) => {
    if (typeof c !== 'string' || !HEX64.test(c)) return null;
    const head = c.slice(0, 32);
    if (!sameToken(mac(head), c.slice(32))) return null;
    return { expires: parseInt(c.slice(20, 32), 16) };
  };
  return {
    issue() {
      const head = crypto.randomBytes(10).toString('hex') + (Date.now() + CHALLENGE_TTL_MS).toString(16).padStart(12, '0');
      return head + mac(head);
    },
    // Issued by this helper, not expired, and not used before.
    has(c) {
      const p = parse(c);
      if (!p || p.expires <= Date.now()) return false;
      purge();
      return !spent.has(c);
    },
    spend(c) { const p = parse(c); if (p) spent.set(c, p.expires); }
  };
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
    description: 'Says whether Core Facility Tracker is open in a browser and connected to this helper, and what the person must do if it is not. ' + ADMIN_SENTENCE + ' ' + CONTACTS_SENTENCE,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'Connection Status', readOnlyHint: true, destructiveHint: false }
  });
  return { tools, byMcpName };
}

/* ---------------- The one open tab, and the queue of calls to it ---------------- */

function createRelay() {
  let tab = null;          // { res, heartbeat, session } — session is this stream's token; it dies with the stream
  let inflight = null;     // the entry the tab is working on
  const queue = [];

  function connected() { return !!tab; }

  function sseSend(res, event, data) {
    try { res.write((event ? 'event: ' + event + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n'); } catch (_) { /* gone */ }
  }

  function attach(res, session) {
    if (tab) {
      // A second tab replaces the first. Tell it, so it does not simply reconnect and take the
      // connection back (two tabs would then trade it forever).
      sseSend(tab.res, 'replaced', {});
      detach(tab, true);
    }
    const mine = { res, heartbeat: null, session };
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

  // Is this the token of the stream that is open right now? A token of a closed stream never is.
  function sessionValid(given) { return !!tab && sameToken(given, tab.session); }

  return { attach, call, answer, connected, sessionValid };
}

/* ---------------- HTTP face ---------------- */

function createHttp({ relay, getCode, getPort }) {
  const challenges = createChallenges();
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
      const nonce = url.searchParams.get('nonce');
      if (nonce === null) { send(res, 200, {}, { app: APP_ID, version: HELPER_VERSION }); return; }
      if (!HEX64.test(nonce)) { send(res, 400, {}, { error: 'nonce must be 64 hex characters' }); return; }
      // Readable from a page, because the tab must read the proof. The proof tells a page nothing it
      // can use without the code.
      send(res, 200, corsHeaders(req, true, false), {
        app: APP_ID, version: HELPER_VERSION,
        proof: helperProof(getCode(), getPort(), nonce),
        challenge: challenges.issue()
      });
      return;
    }

    // Everything else needs the session token, and without it gets a bare 401 and nothing more. There
    // is no lockout: the token is a 256-bit HMAC, so guessing it is hopeless, and a lockout could be
    // set off by any web page and would then turn the real tab away.
    const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization || '');
    const given = bearer ? bearer[1] : '';
    let authorised = false;
    if (req.method === 'GET' && url.pathname === '/events') {
      // A new stream: the token is made from a challenge this helper issued, once, a moment ago.
      const m = /^([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(given);
      if (m && challenges.has(m[1]) && sameToken(m[2], tabToken(getCode(), getPort(), m[1]))) {
        challenges.spend(m[1]);
        authorised = true;
      }
    } else {
      authorised = relay.sessionValid(given);
    }
    if (!authorised) { send(res, 401, {}, ''); return; }
    const cors = corsHeaders(req, true, false);

    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, Object.assign({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }, cors));
      res.write(': connected\n\n');
      relay.attach(res, given);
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
  // No usable code: say why on stderr (for whoever reads the helper's log) and keep answering the
  // assistant, so it can tell the person what to do instead of just seeing the helper vanish.
  if (pairing.problem) log(pairing.problem + ' The helper is not listening for the app until that is fixed.');

  // An optional extension setting the person left empty may reach us as its own placeholder text
  // (UNVERIFIED how Claude Desktop substitutes an unset optional value), so that counts as unset.
  const portText = process.env.CFT_PORT;
  const portUnset = portText === undefined || portText.trim() === '' || /^\$\{user_config\./.test(portText);
  const port = portUnset ? DEFAULT_PORT : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) { log('CFT_PORT must be a whole number from 1 to 65535.'); process.exit(1); }

  const { tools, byMcpName } = loadTools();
  const relay = createRelay();
  let listening = false;
  let listenError = '';

  const server = pairing.problem ? null : createHttp({ relay, getCode: () => pairing.code, getPort: () => port });
  if (server) {
    server.on('error', (e) => {
      listenError = e.code === 'EADDRINUSE'
        ? `Port ${port} is already in use, probably by another copy of this helper.`
        : `The helper could not listen on port ${port}: ${e.message}`;
      log(listenError);
    });
    server.listen(port, '127.0.0.1', () => { listening = true; log(`listening on 127.0.0.1:${port}; pairing code: ${pairing.source}`); });
  }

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
      pairingCode: 'Enter the same pairing code you gave this extension, in Settings, Assistant Connection, in Core Facility Tracker. Settings has a Generate Code button that makes one.',
      adminRequests: ADMIN_SENTENCE,
      contactDetails: CONTACTS_SENTENCE
    });
  }

  const pendingByRequest = new Map();   // JSON-RPC id -> the queued call's cancel()

  async function callTool(msg) {
    const p = msg.params || {};
    if (typeof p.name !== 'string') return fail(msg.id, -32602, 'tools/call needs a tool name');
    const def = byMcpName.get(p.name);
    if (pairing.problem && (p.name === STATUS_TOOL || def)) return reply(msg.id, toolText(PAIRING_PROBLEM, true));
    if (p.name === STATUS_TOOL) return reply(msg.id, toolText(statusText(), false));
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
    // A client may give up on a request that stays quiet for a minute or so (UNVERIFIED for Claude
    // Desktop, see connector/README.md). When it asked for progress, say we are still waiting for the
    // person, so a client that restarts its clock on progress keeps waiting. Progress must increase.
    const token = p._meta && p._meta.progressToken;
    let ticker = null;
    if (typeof token === 'string' || Number.isInteger(token)) {
      let n = 0;
      ticker = setInterval(() => {
        n += 1;
        out({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: n, message: 'Still waiting for the person to answer in Core Facility Tracker.' } });
      }, PROGRESS_MS);
    }
    let outcome;
    try { outcome = await pending.promise; } finally { clearInterval(ticker); }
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
    // A message without an id is a notification: it is never answered, whatever it says.
    const isRequest = msg.id !== undefined && msg.id !== null;
    if (msg.method === 'notifications/cancelled') {
      const cancel = pendingByRequest.get(msg.params && msg.params.requestId);
      if (cancel) cancel();
      return;
    }
    if (!isRequest) return;
    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params && msg.params.protocolVersion;
        return reply(msg.id, {
          protocolVersion: KNOWN_PROTOCOLS.includes(asked) ? asked : KNOWN_PROTOCOLS[KNOWN_PROTOCOLS.length - 1],
          capabilities: { tools: {} },
          serverInfo: { name: 'core-facility-tracker', version: HELPER_VERSION },
          instructions: 'These tools read and change a core facility’s records in the Core Facility Tracker app. Every change must be allowed by a person in the app before it happens, so expect a change to wait for them. ' + ADMIN_SENTENCE + ' ' + CONTACTS_SENTENCE + ' Use connector_status if a call says the app is not connected.'
        });
      }
      case 'ping': return reply(msg.id, {});
      case 'tools/list': return reply(msg.id, { tools });
      case 'tools/call': {
        // Two calls in flight under one request id would overwrite each other's withdrawal handle, and
        // a second answer under that id would be taken by the client for the first call's. The second
        // is dropped, with a line in the log: nothing is written to the client for it.
        if (pendingByRequest.has(msg.id)) { log('dropped a tools/call: its request id is already in use by a call still waiting'); return; }
        callTool(msg).catch((e) => { log('tools/call failed: ' + (e && e.stack || e)); fail(msg.id, -32603, 'Internal error'); });
        return;
      }
      default:
        return fail(msg.id, -32601, 'Method not found: ' + msg.method);
    }
  }

  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch (_) { return fail(null, -32700, 'Parse error'); }
    try { handle(msg); } catch (e) { log('handler failed: ' + (e && e.stack || e)); if (msg && msg.id !== undefined) fail(msg.id, -32603, 'Internal error'); }
  });
  rl.on('close', () => { if (server) server.close(); process.exit(0); });
}

module.exports = { loadTools, mcpName, HELPER_VERSION, NOT_CONNECTED, DRY_RUN_SENTENCE, CONTACTS_SENTENCE, ADMIN_SENTENCE };
if (require.main === module) main();
