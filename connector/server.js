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
 * Remote mode (`--remote` or CFT_REMOTE=1, see "Remote use from claude.ai" in connector/README.md): the same
 * helper also serves MCP over Streamable HTTP on 127.0.0.1:<CFT_REMOTE_PORT>/mcp, behind a bearer key, for an
 * ngrok tunnel. stdin is then not used. Changes still wait for the person's Allow in the app, at the PC.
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

const HELPER_VERSION = '1.19.0';   // the app's version: test/unit/connector-bundle.test.js keeps the two together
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
const OUTCOMES_SENTENCE = 'A person may also answer a change with Skip (the answer has the code \u201Cskipped\u201D: they judged the suggestion not relevant, so do not ask for it again and carry on with the rest) or Edit it and save their own version (the answer says the person edited it and saved it themselves, with the record\u2019s id: look the record up to read what was saved, and do not send the request again).';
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
function loadPairingCode({ create = true } = {}) {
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
  if (!create) return { code: '' };   // remote mode never invents a code: the person copies it from the app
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

/* ---------------- MCP face (shared by stdio and Streamable HTTP) ---------------- */

// The JSON-RPC handling knows nothing of where a message came from. handle(msg, send, ctx) answers through
// send(obj), which writes one message to whoever asked. ctx.pending (a Map) holds the withdrawal handles of the
// calls that transport has waiting, so a transport with several clients (HTTP: one map per session) keeps
// them apart; stdio uses the default one. `secrets` are texts that must never reach a tool answer.
function createMcpHandler({ relay, tools, byMcpName, pairing, port, statusInfo, secrets }) {
  const hidden = (secrets || []).filter((x) => typeof x === 'string' && x !== '');
  const defaultPending = new Map();
  const toolText = (text, isError) => ({ content: [{ type: 'text', text }], isError: !!isError });
  const scrub = (text) => hidden.reduce((t, secret) => t.split(secret).join('[removed]'), text);

  function statusText() {
    const connected = relay.connected();
    const info = statusInfo();
    return JSON.stringify({
      connected,
      port,
      helperListening: info.listening,
      message: connected
        ? 'Core Facility Tracker is open and connected.'
        : (info.listenError || NOT_CONNECTED),
      pairingCode: 'Enter the same pairing code you gave this extension, in Settings, Assistant Connection, in Core Facility Tracker. Settings has a Generate Code button that makes one.',
      adminRequests: ADMIN_SENTENCE,
      contactDetails: CONTACTS_SENTENCE
    });
  }

  async function callTool(msg, send, pendingByRequest) {
    const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
    const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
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
        send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: n, message: 'Still waiting for the person to answer in Core Facility Tracker.' } });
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
    // outside this process, and the one thing that must never reach the assistant is the code
    // (nor, in remote mode, the key that opens the public address).
    const text = scrub(JSON.stringify(result));
    return reply(msg.id, toolText(text, result.ok === false));
  }

  function handle(msg, send, ctx) {
    const pendingByRequest = (ctx && ctx.pending) || defaultPending;
    const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
    const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') {
      if (msg && typeof msg === 'object' && msg.id !== undefined && !('method' in msg)) return;   // a response to us; we never ask
      return fail(msg && msg.id !== undefined ? msg.id : null, -32600, 'Invalid request');
    }
    // A message without an id is a notification: it is never answered, whatever it says.
    const isRequest = msg.id !== undefined && msg.id !== null;
    if (msg.method === 'notifications/cancelled') {
      const cancel = pendingByRequest.get(msg.params && msg.params.requestId);
      if (cancel) cancel();
      // A notification is never answered; the same method sent as a request (with an id) is answered, so it cannot hang.
      if (isRequest) return fail(msg.id, -32600, 'notifications/cancelled is a notification and takes no id');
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
          instructions: 'These tools read and change a core facility’s records in the Core Facility Tracker app. Every change must be allowed by a person in the app before it happens, so expect a change to wait for them. ' + OUTCOMES_SENTENCE + ' ' + ADMIN_SENTENCE + ' ' + CONTACTS_SENTENCE + ' Use connector_status if a call says the app is not connected.'
        });
      }
      case 'ping': return reply(msg.id, {});
      case 'tools/list': return reply(msg.id, { tools });
      case 'tools/call': {
        // Two calls in flight under one request id would overwrite each other's withdrawal handle, and
        // a second answer under that id would be taken by the client for the first call's. The second
        // is dropped, with a line in the log: nothing is written to the client for it.
        if (pendingByRequest.has(msg.id)) { log('dropped a tools/call: its request id is already in use by a call still waiting'); return; }
        callTool(msg, send, pendingByRequest).catch((e) => { log('tools/call failed: ' + (e && e.stack || e)); fail(msg.id, -32603, 'Internal error'); });
        return;
      }
      default:
        return fail(msg.id, -32601, 'Method not found: ' + msg.method);
    }
  }

  return { handle };
}

/* ---------------- Remote mode: Streamable HTTP (MCP 2025-06-18) ---------------- */

const MAX_REMOTE_BODY = 1024 * 1024;
const MAX_SESSIONS = 50;
const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
const SSE_KEEPALIVE_MS = positive('CFT_SSE_KEEPALIVE_MS', 15 * 1000);
const MIN_KEY_LENGTH = 32;
const DEFAULT_ORIGINS = 'https://claude.ai,https://claude.com';
const ENV_FILE_KEYS = ['CFT_PAIRING_CODE', 'CFT_PORT', 'CFT_REMOTE_KEY', 'CFT_REMOTE_PORT', 'CFT_REMOTE_ORIGINS', 'NGROK_URL'];

// connector/remote/.env: KEY=value lines, # comments. A variable already in the environment wins.
function loadEnvFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return; }
  text.split(/\r?\n/).forEach((line) => {
    if (line.trim().startsWith('#')) return;
    const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || !ENV_FILE_KEYS.includes(m[1])) return;
    let value = m[2];
    if (value.length >= 2 && /^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    if (process.env[m[1]] === undefined || process.env[m[1]] === '') process.env[m[1]] = value;
  });
}

function createRemote({ handler, remoteKey, origins }) {
  const sessions = new Map();   // id -> { lastSeen, pending: Map, calls: Map(requestId -> end()) }

  function dropSession(id) {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    // End every answer still open for this session first (an SSE stream would otherwise keep sending keep-alives
    // forever: a cancelled call sends nothing), then withdraw its calls from the tab.
    Array.from(s.calls.values()).forEach((end) => end());
    s.pending.forEach((cancel) => cancel());
  }
  function prune() {
    const now = Date.now();
    for (const [id, s] of sessions) if (now - s.lastSeen > SESSION_IDLE_MS) dropSession(id);
  }
  function newSession() {
    prune();
    while (sessions.size >= MAX_SESSIONS) {
      let oldest = null;
      for (const [id, s] of sessions) if (oldest === null || s.lastSeen < sessions.get(oldest).lastSeen) oldest = id;
      dropSession(oldest);
    }
    const id = crypto.randomBytes(16).toString('hex');
    sessions.set(id, { lastSeen: Date.now(), pending: new Map(), calls: new Map() });
    return id;
  }

  const plain = (res, status, headers, body) => {
    res.writeHead(status, Object.assign({ 'Cache-Control': 'no-store' }, body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }, headers));
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const rpcError = (res, status, code, message) => plain(res, status, {}, { jsonrpc: '2.0', id: null, error: { code, message } });
  const scrubbed = (obj) => JSON.stringify(obj).split(remoteKey).join('[removed]');

  function readBody(req, res, cb) {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > MAX_REMOTE_BODY) {
        over = true;
        chunks.length = 0;
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
        res.end(JSON.stringify({ error: 'too large' }), () => { try { req.destroy(); } catch (_) { /* gone */ } });
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!over) cb(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', () => { /* the client went away */ });
  }

  return http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch (_) { plain(res, 400, {}, { error: 'bad url' }); return; }
    if (url.pathname !== '/mcp') { plain(res, 404, {}, { error: 'not found' }); return; }

    // Nothing is said about why: the same bare answer for a missing key and a wrong one. No lockout (see the
    // header): any stranger could set one off and the real client would then be turned away.
    const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization || '');
    if (!bearer || !sameToken(bearer[1], remoteKey)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Unauthorized');
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !origins.includes(origin)) { plain(res, 403, {}, { error: 'forbidden origin' }); return; }
    const version = req.headers['mcp-protocol-version'];
    if (version !== undefined && !KNOWN_PROTOCOLS.includes(version)) { plain(res, 400, {}, { error: 'unsupported protocol version' }); return; }

    const sid = req.headers['mcp-session-id'];
    prune();

    if (req.method === 'DELETE') {
      if (typeof sid !== 'string' || !sessions.has(sid)) { plain(res, 404, {}, { error: 'unknown session' }); return; }
      dropSession(sid);
      plain(res, 204, {});
      return;
    }
    if (req.method !== 'POST') { plain(res, 405, { Allow: 'POST, DELETE' }, { error: 'method not allowed' }); return; }
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] || '')) { plain(res, 415, {}, { error: 'content type must be application/json' }); return; }

    readBody(req, res, (text) => {
      let msg;
      try { msg = JSON.parse(text); } catch (_) { rpcError(res, 400, -32700, 'Parse error'); return; }
      if (Array.isArray(msg)) { rpcError(res, 400, -32600, 'Batches are not supported: send one message at a time'); return; }
      if (!msg || typeof msg !== 'object') { rpcError(res, 400, -32600, 'Invalid request'); return; }
      const isRequest = typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null;
      if (typeof msg.method !== 'string' && !('result' in msg || 'error' in msg)) { rpcError(res, 400, -32600, 'Invalid request'); return; }

      let session;
      let newId = null;
      if (isRequest && msg.method === 'initialize') {
        newId = newSession();
        session = sessions.get(newId);
      } else {
        session = typeof sid === 'string' ? sessions.get(sid) : undefined;
        if (!session) { plain(res, 404, {}, { error: 'unknown session' }); return; }
      }
      session.lastSeen = Date.now();

      if (!isRequest) {
        // A notification or a response from the client: nothing is answered. A withdrawal also ends the answer
        // that was waiting for the withdrawn call.
        handler.handle(msg, () => {}, { pending: session.pending });
        if (msg.method === 'notifications/cancelled' && msg.params) {
          const end = session.calls.get(msg.params.requestId);
          if (end) end();
        }
        res.writeHead(202, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      const isCall = msg.method === 'tools/call';
      const wantsStream = isCall && /text\/event-stream/i.test(req.headers.accept || '');
      let finished = false;
      let keepalive = null;
      const done = () => { finished = true; clearInterval(keepalive); session.calls.delete(msg.id); };
      if (isCall && session.calls.has(msg.id)) { rpcError(res, 400, -32600, 'That request id is already waiting for an answer'); return; }
      if (isCall) {
        session.calls.set(msg.id, () => { if (finished) return; done(); try { res.end(); } catch (_) { /* gone */ } });
        // The client closed the connection before the answer: withdraw the call, as notifications/cancelled does.
        res.on('close', () => {
          if (finished) return;
          done();
          const cancel = session.pending.get(msg.id);
          if (cancel) cancel();
        });
      }
      if (wantsStream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        keepalive = setInterval(() => { try { res.write(': keep-alive\n\n'); } catch (_) { /* gone */ } }, SSE_KEEPALIVE_MS);
      }
      const send = (obj) => {
        if (finished) return;
        if (typeof obj.method === 'string') {     // progress: only a stream can carry it
          if (wantsStream) { try { res.write('event: message\ndata: ' + scrubbed(obj) + '\n\n'); } catch (_) { /* gone */ } }
          return;
        }
        done();
        if (wantsStream) { try { res.write('event: message\ndata: ' + scrubbed(obj) + '\n\n'); res.end(); } catch (_) { /* gone */ } return; }
        const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
        if (newId) headers['Mcp-Session-Id'] = newId;
        res.writeHead(200, headers);
        res.end(scrubbed(obj));
      };
      try { handler.handle(msg, send, { pending: session.pending }); } catch (e) {
        log('handler failed: ' + (e && e.stack || e));
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal error' } });
      }
    });
  });
}

/* ---------------- main ---------------- */

function refuse(message) { log(message); process.exit(1); }

function main() {
  const remote = process.argv.includes('--remote') || process.env.CFT_REMOTE === '1';
  if (remote) loadEnvFile(process.env.CFT_REMOTE_ENV_FILE || path.join(__dirname, 'remote', '.env'));

  let pairing;
  try { pairing = loadPairingCode({ create: !remote }); } catch (e) { log(e.message); process.exit(1); }
  // No usable code: say why on stderr (for whoever reads the helper's log) and keep answering the
  // assistant, so it can tell the person what to do instead of just seeing the helper vanish.
  // Remote mode refuses instead: it would be a public address with nothing behind it.
  if (remote && pairing.problem) refuse('Remote mode cannot start: ' + pairing.problem);
  if (remote && !pairing.code) refuse('Remote mode cannot start: there is no pairing code. Put the code from Core Facility Tracker (Settings, Assistant Connection) in CFT_PAIRING_CODE in connector/remote/.env.');
  if (pairing.problem) log(pairing.problem + ' The helper is not listening for the app until that is fixed.');

  // An optional extension setting the person left empty may reach us as its own placeholder text
  // (UNVERIFIED how Claude Desktop substitutes an unset optional value), so that counts as unset.
  const portText = process.env.CFT_PORT;
  const portUnset = portText === undefined || portText.trim() === '' || /^\$\{user_config\./.test(portText);
  const port = portUnset ? DEFAULT_PORT : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) { log('CFT_PORT must be a whole number from 1 to 65535.'); process.exit(1); }

  let remoteKey = '';
  let remotePort = 3000;
  let origins = [];
  if (remote) {
    remoteKey = process.env.CFT_REMOTE_KEY || '';
    if (remoteKey.length < MIN_KEY_LENGTH) refuse('Remote mode cannot start: CFT_REMOTE_KEY is missing or shorter than ' + MIN_KEY_LENGTH + ' characters. Set a long random key in connector/remote/.env (start-remote.ps1 makes one).');
    if (remoteKey === pairing.code) refuse('Remote mode cannot start: CFT_REMOTE_KEY must not be the same as the pairing code. Use a different long random key.');
    const rp = (process.env.CFT_REMOTE_PORT || '').trim();
    remotePort = rp === '' ? 3000 : Number(rp);
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) refuse('Remote mode cannot start: CFT_REMOTE_PORT must be a whole number from 1 to 65535.');
    if (remotePort === port) refuse('Remote mode cannot start: CFT_REMOTE_PORT must differ from CFT_PORT.');
    origins = (process.env.CFT_REMOTE_ORIGINS || DEFAULT_ORIGINS).split(',').map((x) => x.trim()).filter(Boolean);
  }

  const { tools, byMcpName } = loadTools();
  const relay = createRelay();
  let listening = false;
  let listenError = '';

  const handler = createMcpHandler({
    relay, tools, byMcpName, pairing, port,
    statusInfo: () => ({ listening, listenError }),
    secrets: [pairing.code, remoteKey]
  });

  const server = pairing.problem ? null : createHttp({ relay, getCode: () => pairing.code, getPort: () => port });
  if (server) {
    server.on('error', (e) => {
      if (remote && e.code === 'EADDRINUSE') refuse(`Port ${port} is already in use, probably by Claude Desktop's own copy of this helper. Turn the extension off in Claude Desktop while remote mode runs, then start it again.`);
      listenError = e.code === 'EADDRINUSE'
        ? `Port ${port} is already in use, probably by another copy of this helper.`
        : `The helper could not listen on port ${port}: ${e.message}`;
      log(listenError);
      if (remote) process.exit(1);
    });
    server.listen(port, '127.0.0.1', () => {
      listening = true;
      log(`listening on 127.0.0.1:${port}; pairing code: ${pairing.source}`);
      if (!remote) return;
      const remoteServer = createRemote({ handler, remoteKey, origins });
      remoteServer.on('error', (e) => refuse(`Remote mode could not listen on port ${remotePort}: ${e.message}`));
      remoteServer.listen(remotePort, '127.0.0.1', () => log(`remote endpoint listening on 127.0.0.1:${remotePort}/mcp`));
    });
  }

  if (remote) return;   // remote mode does not use stdin for MCP, and does not stop when it closes

  const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch (_) { return out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    try { handler.handle(msg, out); } catch (e) {
      log('handler failed: ' + (e && e.stack || e));
      if (msg && msg.id !== undefined) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal error' } });
    }
  });
  rl.on('close', () => { if (server) server.close(); process.exit(0); });
}

module.exports = { main, loadTools, mcpName, HELPER_VERSION, NOT_CONNECTED, DRY_RUN_SENTENCE, CONTACTS_SENTENCE, ADMIN_SENTENCE, OUTCOMES_SENTENCE };
if (require.main === module) main();
