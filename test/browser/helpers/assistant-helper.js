/* assistant-helper.js (helper) — the stand-in helper the assistant specs talk to.
 *
 * A helper written in the test: it speaks the handshake (or pretends to), records every request it receives, and sends the tab whatever the
 * test wants. Shared by assistant-connector.spec.js and assistant-admin-requests.spec.js.
 */
'use strict';

const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');

const CODE = 'browser-test-code-0123456789';
const APP_ID = 'core-facility-connector';
const hmac = (code, message) => crypto.createHmac('sha256', code).update(message).digest('hex');

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/* A stand-in helper written in the test: it speaks the handshake (or pretends to), records every
   request it receives, and sends the tab whatever the test wants. `hostile` answers /hello with a
   made-up proof and accepts any token; `relayTo` forwards /hello to a real helper on another port
   (a man in the middle); `plain` answers like some other web server that sends no permission headers;
   `nearMiss` answers with the real proof except for its last character, and accepts any token;
   `resultStatuses` / `resultStatusAlways` make it answer POST /result with those statuses instead of 200. */
async function fakeHelper({ code = CODE, hostile = false, nearMiss = false, relayTo = null, plain = false, eventsStatus = 200, resultStatuses = [], resultStatusAlways = null } = {}) {
  const log = [];
  const results = [];
  const challenges = new Set();
  let stream = null;
  let sessionBearer = null;
  const counters = { streams: 0, eventsClosed: 0 };
  let port = 0;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      log.push({ method: req.method, url: req.url, auth: req.headers.authorization || null, body, headers: req.headers });
      if (plain) { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('hello from some other server'); return; }
      const cors = { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Headers': 'authorization, content-type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Private-Network': 'true' };
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
      if (u.pathname === '/hello') {
        if (relayTo) {
          const r = await fetch('http://127.0.0.1:' + relayTo + '/hello?nonce=' + u.searchParams.get('nonce'));
          res.writeHead(200, cors); res.end(await r.text()); return;
        }
        if (hostile) { res.writeHead(200, cors); res.end(JSON.stringify({ app: APP_ID, version: '1', proof: 'f'.repeat(64), challenge: 'a'.repeat(64) })); return; }
        const challenge = crypto.randomBytes(32).toString('hex');
        challenges.add(challenge);
        res.writeHead(200, cors);
        let proof = hmac(code, 'cft-helper-v1|' + port + '|' + u.searchParams.get('nonce'));
        if (nearMiss) proof = proof.slice(0, -1) + (proof.endsWith('0') ? '1' : '0');
        res.end(JSON.stringify({ app: APP_ID, version: '1', proof, challenge }));
        return;
      }
      if (u.pathname === '/events') {
        const given = (/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1] || '';
        const m = /^([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(given);
        const good = hostile || nearMiss || (m && challenges.has(m[1]) && m[2] === hmac(code, 'cft-tab-v1|' + port + '|' + m[1]));
        if (!good) { res.writeHead(401, cors); res.end(); return; }
        if (m) challenges.delete(m[1]);
        if (eventsStatus !== 200) {
          res.writeHead(eventsStatus, Object.assign({ 'Content-Type': 'text/plain' }, cors));
          res.write('x'.repeat(10));          // a body that never ends: the tab must let go of it
          counters.streams += 1;
          res.on('close', () => { counters.eventsClosed += 1; });
          return;
        }
        res.writeHead(200, Object.assign({ 'Content-Type': 'text/event-stream' }, cors));
        res.write(': connected\n\n');
        stream = res; sessionBearer = given; counters.streams += 1;
        res.on('close', () => { counters.eventsClosed += 1; if (stream === res) stream = null; });
        return;
      }
      if (u.pathname === '/result') {
        const given = (/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1];
        if (!hostile && !nearMiss && given !== sessionBearer) { res.writeHead(401, cors); res.end(); return; }
        const forced = resultStatusAlways || resultStatuses.shift() || null;
        if (forced) { res.writeHead(forced, Object.assign({ 'Content-Type': 'application/json' }, cors)); res.end('{"error":"forced"}'); return; }
        try { results.push(JSON.parse(body)); } catch (_) { /* ignore */ }
        res.writeHead(200, cors); res.end('{}');
        return;
      }
      res.writeHead(404, cors); res.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  port = srv.address().port;
  const conns = new Set();
  srv.on('connection', (c) => { conns.add(c); c.on('close', () => conns.delete(c)); });
  return {
    port, log, results, counters,
    get connected() { return !!stream; },
    send(call) { stream.write('data: ' + JSON.stringify(call) + '\n\n'); },
    sendEvent(name, data) { stream.write('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n'); },
    sendRaw(text) { stream.write(text); },
    dropStream() { stream.destroy(); },
    resultFor(id) { return results.find((r) => r.id === id); },
    close() { conns.forEach((c) => c.destroy()); return new Promise((r) => srv.close(r)); }
  };
}

module.exports = { CODE, APP_ID, hmac, freePort, fakeHelper };
