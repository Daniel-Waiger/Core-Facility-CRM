/* assistant-connector.spec.js — the assistant connector, end to end in a real browser.
 *
 * The real helper (connector/server.js) is started as a child process and spoken to over its stdin
 * exactly as Claude Desktop would; the app is the real app on the demo dataset, served from
 * localhost (so no browser permission is involved). What is proved here is the part no unit test
 * can see: that the Settings card switches the connection on, that a lookup runs without a dialog,
 * that every change waits for an Allow in a dialog whose text is escaped exactly once, that Deny /
 * Esc / navigating away each leave the data alone and answer "declined", that the assistant can
 * never use Admin Mode, and that the screen shows what was changed.
 */
'use strict';

const { test: nodeTest, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, TEST_HOOKS, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

// Every test has a time limit, so a broken check fails fast instead of hanging the run.
const test = (name, fn) => nodeTest(name, { timeout: 60000 }, fn);

const SERVER = path.join(__dirname, '..', '..', 'connector', 'server.js');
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

/* The helper, with its stdin/stdout as an MCP client (what Claude Desktop is). */
async function startHelper(env = {}) {
  const port = await freePort();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cft-bridge-'));
  const proc = spawn(process.execPath, [SERVER], {
    env: Object.assign({}, process.env, { CFT_PORT: String(port), CFT_PAIRING_CODE: CODE, HOME: home, USERPROFILE: home }, env),
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const waiting = new Map();
  let next = 1;
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
  });
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/hello`); if (r.ok) break; } catch (_) { await new Promise((r) => setTimeout(r, 50)); }
  }
  return {
    port, proc,
    // A tool call; resolves to { isError, body } where body is the command's result, parsed.
    call(name, args) {
      const id = next++;
      const p = new Promise((resolve) => waiting.set(id, resolve));
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
      return p.then((m) => {
        const text = m.result.content[0].text;
        let body = null;
        try { body = JSON.parse(text); } catch (_) { /* a plain sentence */ }
        return { isError: m.result.isError, text, body };
      });
    },
    stop() { try { proc.kill(); } catch (_) { /* gone */ } fs.rmSync(home, { recursive: true, force: true }); }
  };
}

/* The bridge asks the command layer three times for a change: a dry run when the request arrives, one when
   the dialog opens, and one after Allow (to see whether what was shown still holds). The only place left
   for the real run to ask something the dialog did not show is the instant after that last one. Called
   once the dialog is open, this runs `mutate(arg)` in the page right after the NEXT dry run of `command`
   (the one after Allow) returns, and `window.__unhook()` puts the real function back. */
const mutateAfterAllowDryRun = (pg, command, mutate, arg) => pg.evaluate(({ command, mutate, arg }) => {
  const real = Commands.runExternal;
  let dry = 0;
  window.__unhook = () => { Commands.runExternal = real; };
  Commands.runExternal = async function (name, input, request, trusted) {
    const r = await real.call(this, name, input, request, trusted);
    if (name === command && request && request.dryRun && ++dry === 1) new Function('arg', mutate)(arg);
    return r;
  };
}, { command, mutate, arg });

// The pauses a person meets (a 1 s Allow delay, a 3 s cool-down after a Deny) would make this file
// slow, so most tests shorten them; the tests about those pauses put the real values back.
const fastTiming = (pg) => pg.evaluate(() => { Bridge.setTiming({ allowDelayMs: 0, denyCooldownMs: 0 }); });

describe('the assistant connector', { skip }, () => {
  let browser, srv, ctx, page, helper;
  const errors = [];

  before(async () => {
    srv = await startServer();
    helper = await startHelper();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    await ctx.addInitScript(TEST_HOOKS);
    page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
    await fastTiming(page);
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
    if (helper) helper.stop();
  });

  // A test that failed with a dialog open must not leave it for the next one.
  beforeEach(async () => { errors.length = 0; if (page) await page.evaluate(() => UI.closeAllModals()); });

  const status = () => page.evaluate(() => Bridge.status());
  const waitStatus = (s, timeout = 15000) => page.waitForFunction((want) => Bridge.status() === want, s, { timeout });
  const modalCount = () => page.evaluate(() => document.querySelectorAll('.modal').length);
  const dialog = () => page.waitForSelector('.modal-dim .modal', { timeout: 10000 });
  const goSettings = async () => { await page.evaluate(() => App.route('settings')); await page.waitForSelector('#assistant-card'); };
  // The assistant's examples are bookings: a booking needs no Admin Mode, so the assistant can make
  // one (after the person allows it). The facility's side is refused outright; see the Admin Mode
  // test below.
  const DAY = '2027-03-05';
  const bookingRow = (title) => page.evaluate((t) => DB.row('SELECT * FROM meetings WHERE title=?', [t]), title);
  const bookingCount = () => page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM meetings').c);
  const peopleCount = () => page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM people').c);
  const logRows = () => page.evaluate(() => DB.rows('SELECT actor, command, entity_id, summary FROM change_log ORDER BY id'));
  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });
  // Waits for the approval dialog of a call and gives its text and buttons.
  async function approval() {
    const m = await dialog();
    return page.evaluate(() => {
      const el = document.querySelector('.modal-dim:last-of-type .modal');
      return {
        title: el.querySelector('.modal-title').textContent.trim(),
        command: el.querySelector('.ar-command').textContent.trim(),
        text: el.textContent.replace(/\s+/g, ' ').trim(),
        html: el.innerHTML,
        rows: [...el.querySelectorAll('.ar-row')].map((r) => [r.querySelector('.ar-k').textContent, r.querySelector('.ar-val') ? r.querySelector('.ar-val').textContent : r.querySelector('.ar-v').textContent]),
        metas: Object.fromEntries([...el.querySelectorAll('.ar-row')].map((r) => [r.querySelector('.ar-k').textContent, [...r.querySelectorAll('.ar-meta')].map((x) => x.textContent)])),
        pairs: Object.fromEntries([...el.querySelectorAll('.ar-row')].map((r) => [r.querySelector('.ar-k').textContent, [...r.querySelectorAll('.ar-pair')].map((q) => [q.querySelector('.ar-tag').textContent, q.querySelector('.ar-pair-body').textContent])])),
        unchanged: (el.querySelector('.ar-unchanged') || { textContent: '' }).textContent,
        waiting: (el.querySelector('#ar-waiting') || { textContent: '' }).textContent,
        head: el.querySelector('.head').textContent.replace(/\s+/g, ' ').trim(),
        questions: [...el.querySelectorAll('.ar-question')].map((q) => ({ title: q.querySelector('.ar-question-title').textContent, text: q.querySelector('.ar-question-text').textContent, danger: q.classList.contains('danger') })),
        denyClass: el.querySelector('[data-act="no"]').className,
        allowClass: el.querySelector('[data-act="yes"]').className,
        buttons: [...el.querySelectorAll('.foot button')].map((b) => b.textContent.trim())
      };
    });
  }

  test('the Settings card is there and off by default, with a plain status line and an empty history', async () => {
    await goSettings();
    const card = await page.textContent('#assistant-card');
    assert.match(card, /Assistant Connection/);
    assert.match(card, /must be allowed here first/);
    assert.equal(await page.isChecked('#assistant-on'), false);
    assert.equal(await page.getAttribute('#assistant-code', 'type'), 'password');
    assert.equal(await status(), 'off');
    assert.match(await page.textContent('#assistant-status'), /^\s*Off\. The assistant cannot see or change anything\.\s*$/);
    assert.match(await page.textContent('#assistant-changes'), /Nothing yet/);
    // Show / Hide on the pairing code
    await page.click('#assistant-code-toggle');
    assert.equal(await page.getAttribute('#assistant-code', 'type'), 'text');
    assert.match(await page.textContent('#assistant-code-toggle'), /Hide/);
    await page.click('#assistant-code-toggle');
    assert.equal(await page.getAttribute('#assistant-code', 'type'), 'password');
    assert.deepEqual(errors, []);
  });

  test('Generate Code fills the pairing code with 24 unambiguous characters, shows it, and Copy puts exactly that on the clipboard', async () => {
    await goSettings();
    await page.fill('#assistant-code', '');
    await page.evaluate(() => {      // a stand-in clipboard: headless browsers refuse the real one without a permission prompt
      window.__copied = null;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (v) => { window.__copied = v; } } });
    });
    // Copy with nothing to copy says so and copies nothing.
    await page.click('#assistant-code-copy');
    assert.equal(await lastToast(), 'There is no code to copy yet. Generate one first.');
    assert.equal(await page.evaluate(() => window.__copied), null);
    await page.click('#assistant-code-generate');
    const first = await page.inputValue('#assistant-code');
    assert.match(first, /^[A-HJ-NP-Za-km-z2-9]{24}$/, 'no 0, O, 1, l or I');
    assert.equal(await page.getAttribute('#assistant-code', 'type'), 'text', 'it is shown, so it can be read and copied');
    assert.match(await page.textContent('#assistant-code-toggle'), /Hide/);
    assert.match(await lastToast(), /^New code made\./);
    await page.click('#assistant-code-copy');
    assert.equal(await page.evaluate(() => window.__copied), first);
    assert.equal(await lastToast(), 'Pairing code copied');
    // A second press makes a different one.
    await page.click('#assistant-code-generate');
    const second = await page.inputValue('#assistant-code');
    assert.match(second, /^[A-HJ-NP-Za-km-z2-9]{24}$/);
    assert.notEqual(second, first);
    // Nothing is stored until the person saves, and a generated code is long enough for the helper.
    assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge-code')), null);
    assert.ok(second.length >= 20);
    // No obvious bias: across 400 draws every one of the 57 characters appears.
    const seen = await page.evaluate(() => {
      const set = new Set();
      for (let i = 0; i < 400; i++) { document.getElementById('assistant-code-generate').click(); document.getElementById('assistant-code').value.split('').forEach((c) => set.add(c)); }
      return set.size;
    });
    assert.equal(seen, 57);
    await page.fill('#assistant-code', '');
    assert.deepEqual(errors, []);
  });

  test('turning it on with no pairing code, or a bad port, is refused and nothing connects', async () => {
    await goSettings();
    await page.fill('#assistant-port', String(helper.port));
    await page.fill('#assistant-code', '');
    await page.click('#assistant-on');
    assert.equal(await lastToast(), 'Enter a pairing code. Generate Code makes one.');
    assert.equal(await page.isChecked('#assistant-on'), false);
    assert.equal(await page.evaluate(() => document.getElementById('assistant-code').classList.contains('is-invalid')), true);
    await page.fill('#assistant-code', CODE);
    await page.fill('#assistant-port', '70000');
    await page.click('#assistant-on');
    assert.equal(await lastToast(), 'Enter a port from 1 to 65535.');
    assert.equal(await page.isChecked('#assistant-on'), false);
    assert.equal(await status(), 'off');
    assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge')), null);
  });

  test('a wrong pairing code shows "wrong-code" and says so in plain words', async () => {
    await goSettings();
    await page.fill('#assistant-port', String(helper.port));
    await page.fill('#assistant-code', 'not-the-right-code');
    await page.click('#assistant-on');
    await waitStatus('wrong-code');
    assert.match(await page.textContent('#assistant-status'), /did not prove it knows your pairing code, so nothing was sent to it/);
    await page.click('#assistant-on');          // off again
    await waitStatus('off');
    assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge')), '0');
  });

  test('the right code connects, and the status line says what that means', async () => {
    await goSettings();
    await page.fill('#assistant-port', String(helper.port));
    await page.fill('#assistant-code', CODE);
    await page.click('#assistant-on');
    await waitStatus('connected');
    assert.match(await page.textContent('#assistant-status'), /Connected\. The assistant can look things up; every change waits for your approval here\./);
    assert.equal(await page.getAttribute('#assistant-status', 'data-status'), 'connected');
    assert.equal(await page.isChecked('#assistant-on'), true);
    const hello = await helper.call('connector_status', {});
    assert.equal(hello.body.connected, true);
    assert.ok(!hello.text.includes(CODE));
  });

  test('a lookup runs at once: it returns data, shows no dialog and writes nothing', async () => {
    const before = await logRows();
    const r = await helper.call('people_find', { query: 'a' });
    assert.equal(r.isError, false);
    assert.equal(r.body.ok, true);
    assert.ok(Array.isArray(r.body.data.people) || r.body.data, 'the lookup returned data');
    assert.equal(await modalCount(), 0);
    assert.deepEqual(await logRows(), before);
    assert.deepEqual(errors, []);
  });

  test('a create shows the approval dialog; Allow makes the record, escaped once, with an assistant line in the log', async () => {
    const name = "Ann O'Neil <b>bold</b> & co";
    const pending = helper.call('bookings_create', { title: name, date: DAY, tags: ['one', 'two'], note: 'n'.repeat(400) });
    const d = await approval();
    assert.equal(d.title, 'Assistant Request');
    assert.equal(d.command, 'New Booking');
    assert.deepEqual(d.buttons, ['Deny and Turn Off', 'Deny', 'Allow']);
    assert.match(d.denyClass, /btn-secondary/);
    assert.match(d.allowClass, /btn-primary/);
    // What was asked: each field and its value; the title reads as typed, not as markup, and not double-escaped.
    const asked = Object.fromEntries(d.rows);
    assert.equal(asked.title, name);
    assert.equal(asked.date, DAY);
    assert.equal(asked.note, 'n'.repeat(400), 'long text is shown whole, never clipped');
    assert.deepEqual(d.metas.note, ['400 characters']);
    assert.equal(asked.tags, 'one\ntwo', 'a list shows every entry');
    assert.deepEqual(d.metas.tags, ['2 tags']);
    assert.ok(!d.html.includes('<b>bold</b>'), 'the assistant’s markup is not live in the dialog');
    assert.ok(d.html.includes('&lt;b&gt;bold&lt;/b&gt;'), 'escaped exactly once');
    assert.ok(!d.html.includes('&amp;lt;'), 'not escaped twice');
    assert.ok(!d.html.includes('&amp;amp;'));
    // What will happen: the dry run's message.
    assert.match(d.text, /What Will Happen Booking saved/);
    assert.equal(await bookingRow(name), null, 'nothing is written while the dialog is open');

    await page.click('.modal [data-act="yes"]');
    const r = await pending;
    assert.equal(r.isError, false);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.command, 'bookings.create');
    const b = await bookingRow(name);
    assert.equal(b.date, DAY);
    const log = (await logRows()).pop();
    // The assistant never has Admin Mode, so its two new tags are one-off tags, and the summary says so (ruling B18).
    assert.deepEqual(log, { actor: 'ai', command: 'bookings.create', entity_id: b.id, summary: 'Booking saved The new tags "one" and "two" are one-off tags: kept on this booking only and not added to the tag list, because only Admin Mode can add a tag to the list.' });
    assert.equal(await modalCount(), 0);
    assert.deepEqual(errors, []);
  });

  test('the Settings card lists what the assistant changed', async () => {
    await goSettings();
    const list = await page.textContent('#assistant-changes');
    assert.match(list, /Booking saved/);
    assert.equal(await page.evaluate(() => document.querySelectorAll('#assistant-changes b').length), 0, 'nothing in the list is live markup');
  });

  test('Deny: nothing is created, the assistant is told "declined"', async () => {
    const before = await bookingCount();
    const logBefore = (await logRows()).length;
    const pending = helper.call('bookings_create', { title: 'Denied Dee', date: DAY });
    await approval();
    await page.click('.modal [data-act="no"]');
    const r = await pending;
    assert.equal(r.isError, true);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.errors[0].code, 'declined');
    assert.equal(r.body.errors[0].message, 'The person did not allow this change.');
    assert.equal(await bookingCount(), before);
    assert.equal((await logRows()).length, logBefore);
    assert.equal(await modalCount(), 0);
  });

  test('Esc counts as Deny', async () => {
    const before = await bookingCount();
    const pending = helper.call('bookings_create', { title: 'Escaped Esme', date: DAY });
    await approval();
    await page.keyboard.press('Escape');
    const r = await pending;
    assert.equal(r.body.errors[0].code, 'declined');
    assert.equal(await bookingCount(), before);
    assert.equal(await modalCount(), 0);
  });

  test('a click outside the dialog counts as Deny', async () => {
    const before = await bookingCount();
    const pending = helper.call('bookings_create', { title: 'Outside Olga', date: DAY });
    await approval();
    await page.evaluate(() => { document.querySelector('.modal-dim').click(); });
    const r = await pending;
    assert.equal(r.body.errors[0].code, 'declined');
    assert.equal(await bookingCount(), before);
    assert.equal(await modalCount(), 0);
  });

  test('navigating away counts as Deny, and the next request still gets its dialog', async () => {
    const before = await bookingCount();
    const pending = helper.call('bookings_create', { title: 'Navigated Nina', date: DAY });
    await approval();
    await page.evaluate(() => { location.hash = '#/instruments'; });
    const r = await pending;
    assert.equal(r.body.errors[0].code, 'declined');
    assert.equal(await bookingCount(), before);
    assert.equal(await modalCount(), 0);
    const again = helper.call('bookings_create', { title: 'Navigated Nina', date: DAY });
    await approval();
    await page.click('.modal [data-act="yes"]');
    assert.equal((await again).body.ok, true);
  });

  test('a delete shows a danger dialog: the red button is Deny, and the command’s own question is shown and answered by Allow', async () => {
    const id = await page.evaluate(() => { DB.run("INSERT INTO meetings (title, date) VALUES ('Del Me', '2027-03-06')"); return DB.row("SELECT id FROM meetings WHERE title='Del Me'").id; });
    const pending = helper.call('bookings_cancel', { id });
    const d = await approval();
    assert.match(d.command, /^Cancel Booking/);
    assert.match(d.denyClass, /btn-danger/, 'the safe way out is the red button');
    assert.doesNotMatch(d.allowClass, /btn-danger|btn-primary/);
    assert.equal(d.rows.find((r) => r[0] === 'id')[1], `Del Me, 2027-03-06 (#${id})`, 'the id is shown with the name it belongs to');
    assert.equal(d.questions.length, 1);
    assert.equal(d.questions[0].title, 'Delete Booking');
    assert.equal(d.questions[0].danger, true);
    assert.match(d.questions[0].text, /Delete permanently\?/);

    // Deny keeps the booking.
    await page.click('.modal [data-act="no"]');
    assert.equal((await pending).body.errors[0].code, 'declined');
    assert.notEqual(await bookingRow('Del Me'), null);

    // Allow answers the question it showed: no second dialog, and the booking is gone.
    const again = helper.call('bookings_cancel', { id });
    await approval();
    await page.click('.modal [data-act="yes"]');
    const r = await again;
    assert.equal(r.body.ok, true);
    assert.equal(r.body.data.outcome, 'deleted');
    assert.equal(await bookingRow('Del Me'), null);
    assert.equal(await modalCount(), 0);
    const log = (await logRows()).pop();
    assert.equal(log.actor, 'ai');
    assert.equal(log.command, 'bookings.cancel');
  });

  test('a record that changes while the person decides: nothing is run, the dialog opens again with the new question and says so', async () => {
    // Cancelling an empty note asks to delete it...
    const id = await page.evaluate(() => { DB.run("INSERT INTO meetings (title, date) VALUES ('Shifty Sam', '2027-03-07')"); return DB.row("SELECT id FROM meetings WHERE title='Shifty Sam'").id; });
    const pending = helper.call('bookings_cancel', { id });
    const d = await approval();
    assert.equal(d.questions[0].title, 'Delete Booking');
    // ...then, while the person reads it, the booking gains an attendee: the question would now be another.
    await page.evaluate((mid) => {
      DB.run("INSERT INTO people (name, type) VALUES ('Shift Guest', 'PhD')");
      DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?, last_insert_rowid())', [mid]);
    }, id);
    await page.click('.modal [data-act="yes"]');
    await page.waitForSelector('.modal .ar-changed');
    const again = await approval();
    assert.match(again.text, /This request changed while you were deciding\./);
    assert.notEqual(again.questions[0].title, 'Delete Booking', 'the question shown now is the new one, not the one that was shown');
    assert.equal((await bookingRow('Shifty Sam')).is_cancelled, 0, 'the first Allow did nothing');
    await page.click('.modal [data-act="no"]');
    const r = await pending;
    assert.equal(r.body.errors[0].code, 'declined');
    assert.equal((await bookingRow('Shifty Sam')).is_cancelled, 0);
    await page.evaluate(() => { DB.run("DELETE FROM meeting_people WHERE meeting_id IN (SELECT id FROM meetings WHERE title='Shifty Sam')"); DB.run("DELETE FROM meetings WHERE title='Shifty Sam'"); DB.run("DELETE FROM people WHERE name='Shift Guest'"); });
  });

  test('a question the dialog did not show (it appears in the instant between the check made at Allow and the run) is asked in its own dialog', async () => {
    const id = await page.evaluate(() => { DB.run("INSERT INTO meetings (title, date) VALUES ('Sly Sid', '2027-03-07')"); return DB.row("SELECT id FROM meetings WHERE title='Sly Sid'").id; });
    const pending = helper.call('bookings_cancel', { id });
    const d = await approval();
    assert.equal(d.questions[0].title, 'Delete Booking');
    await mutateAfterAllowDryRun(page, 'bookings.cancel', `
      DB.run("INSERT INTO people (name, type) VALUES ('Sly Guest', 'PhD')");
      DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?, last_insert_rowid())', [arg]);`, id);
    try {
      await page.click('.modal [data-act="yes"]');
      const second = await page.waitForSelector('.modal-dim .modal .head .t', { timeout: 10000 });
      assert.notEqual(await second.textContent(), 'Delete Booking', 'the question is the new one, not the one that was shown');
      await page.click('.modal [data-act="no"]');   // Keep Booking on the plain confirmation
      const r = await pending;
      assert.equal(r.body.errors[0].code, 'declined');
      assert.equal((await bookingRow('Sly Sid')).is_cancelled, 0, 'declining the new question leaves the booking alone');
    } finally {
      await page.evaluate(() => window.__unhook());
    }
    await page.evaluate(() => { DB.run("DELETE FROM meeting_people WHERE meeting_id IN (SELECT id FROM meetings WHERE title='Sly Sid')"); DB.run("DELETE FROM meetings WHERE title='Sly Sid'"); DB.run("DELETE FROM people WHERE name='Sly Guest'"); });
  });

  test('a dryRun call shows no dialog and writes nothing, and says what it would do', async () => {
    const before = await bookingCount();
    const logBefore = (await logRows()).length;
    const r = await helper.call('bookings_create', { title: 'Dry Dora', date: DAY, dryRun: true });
    assert.equal(r.isError, false);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.dryRun, true);
    assert.equal(r.body.message, 'New Booking: this would be done.', 'a fixed sentence made from the title (owner\'s ruling D1)');
    assert.equal(await modalCount(), 0);
    assert.equal(await bookingCount(), before);
    assert.equal((await logRows()).length, logBefore);
    // A refused dry run is just the refusal.
    const bad = await helper.call('bookings_create', { title: '', date: DAY, dryRun: true });
    assert.equal(bad.isError, true);
    assert.equal(bad.body.ok, false);
    assert.equal(await modalCount(), 0);
  });

  test('a refusal is answered without asking the person anything', async () => {
    const r = await helper.call('bookings_create', { title: '   ', date: DAY });
    assert.equal(r.isError, true);
    assert.equal(r.body.ok, false);
    assert.ok(r.body.errors.length);
    assert.equal(await modalCount(), 0);
  });

  test('an Admin Mode decision is refused "admin-required" even with Admin Mode ON in this tab', async () => {
    await page.evaluate(() => UI.storage.setItem('admin-mode', '1'));
    try {
      const before = await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM meetings').c);
      const discount = await helper.call('bookings_create', { title: 'Discounted', date: '2026-12-20', manualDiscountPct: 10 });
      assert.equal(discount.isError, true);
      assert.equal(discount.body.errors[0].code, 'admin-required');
      const revoke = await helper.call('bookings_create', { title: 'Revoked', date: '2026-12-20', groupDiscount: 'revoke' });
      assert.equal(revoke.body.errors[0].code, 'admin-required');
      assert.equal(await modalCount(), 0, 'nothing to approve: it is refused outright');
      assert.equal(await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM meetings').c), before);
    } finally {
      await page.evaluate(() => UI.storage.setItem('admin-mode', '0'));
    }
  });

  test('the facility\'s side is refused "admin-required" even with Admin Mode ON in this tab, with no approval dialog; a booking still goes through the approval dialog (ruling A1)', async () => {
    await page.evaluate(() => UI.storage.setItem('admin-mode', '1'));
    try {
      const people = await peopleCount();
      const logBefore = (await logRows()).length;
      for (const [tool, args] of [['people_create', { name: 'Assistant Person' }], ['instruments_create', { name: 'Assistant Scope' }], ['projects_create', { title: 'Assistant Project' }], ['serviceEntries_create', { description: 'Assistant work' }], ['grants_create', { name: 'Assistant Grant' }]]) {
        const r = await helper.call(tool, args);
        assert.equal(r.isError, true, tool);
        assert.equal(r.body.errors[0].code, 'admin-required', tool);
        assert.equal(r.body.errors[0].message, 'That needs Admin Mode, which only a person can switch on in the app.', tool);
      }
      assert.equal(await modalCount(), 0, 'nothing to approve: it is refused outright');
      assert.equal(await peopleCount(), people);
      assert.equal((await logRows()).length, logBefore, 'nothing was written, so nothing is logged');
      // A booking needs no Admin Mode and is still put to the person.
      const pending = helper.call('bookings_create', { title: 'Allowed by a person', date: DAY });
      const d = await approval();
      assert.equal(d.command, 'New Booking');
      await page.click('.modal [data-act="yes"]');
      assert.equal((await pending).body.ok, true);
      assert.notEqual(await bookingRow('Allowed by a person'), null);
    } finally {
      await page.evaluate(() => UI.storage.setItem('admin-mode', '0'));
    }
  });

  test('fields named admin, confirmed, actor or now in the arguments are refused as unknown', async () => {
    for (const field of ['admin', 'confirmed', 'actor', 'now']) {
      const r = await helper.call('bookings_create', { title: 'Sneaky ' + field, date: DAY, [field]: field === 'confirmed' ? ['delete'] : (field === 'admin' ? true : 'ai') });
      assert.equal(r.isError, true, field);
      assert.equal(r.body.ok, false, field);
      // What was sent is not quoted back (owner's ruling D1: a guess must read the same right or wrong), so the refusal says where and what the real fields are.
      assert.equal(r.body.errors[0].code, 'unknown-field', field);
      // (A text shorter than four characters cannot be a contact detail, so "now" is the one that is still written out.)
      assert.match(r.body.errors[0].message, /^That field does not exist on this command\. The fields here are: title, date, /, field + ' is refused, and the fields it has are listed');
      assert.equal(r.body.errors[0].field, undefined, 'a field the command does not have is not named');
      assert.equal(await bookingRow('Sneaky ' + field), null);
    }
    assert.equal(await modalCount(), 0);
  });

  test('two calls in a row are handled one at a time: one dialog at a time, each answered in turn', async () => {
    const before = await bookingCount();
    const a = helper.call('bookings_create', { title: 'First Fay', date: DAY });
    const b = helper.call('bookings_create', { title: 'Second Sid', date: '2027-03-08' });
    const d1 = await approval();
    assert.match(d1.text, /First Fay/);
    await page.waitForTimeout(400);
    assert.equal(await modalCount(), 1, 'the second request waits for the first');
    await page.click('.modal [data-act="yes"]');
    assert.equal((await a).body.ok, true);
    const d2 = await approval();
    assert.match(d2.text, /Second Sid/);
    assert.equal(await modalCount(), 1);
    await page.click('.modal [data-act="yes"]');
    assert.equal((await b).body.ok, true);
    assert.equal(await bookingCount(), before + 2);
  });

  test('the screen re-renders after an allowed change', async () => {
    await page.evaluate(() => App.route('calendar'));
    await page.waitForSelector('.cal-grid');
    assert.equal(await page.locator('text=Rerender Rita').count(), 0);
    const today = await page.evaluate(() => UI.today());
    const pending = helper.call('bookings_create', { title: 'Rerender Rita', date: today });
    await approval();
    await page.click('.modal [data-act="yes"]');
    await pending;
    await page.waitForSelector('text=Rerender Rita');
    assert.equal(await page.locator('#toasts .toast', { hasText: 'Assistant: Booking saved' }).count() > 0, true);
  });

  test('the dialog header names the demo sandbox as the data it acts on', async () => {
    const pending = helper.call('bookings_create', { title: 'Demo Dana', date: DAY });
    const d = await approval();
    assert.equal(d.title, 'Assistant Request');
    assert.match(d.head, /Demo Sandbox/);
    assert.equal(await page.evaluate(() => document.querySelector('.modal .head .ar-demo').textContent), 'Demo Sandbox');
    await page.click('.modal [data-act="no"]');
    await pending;
  });

  test('a long value is shown whole in a scroll box with its length, and blank runs or direction controls cannot hide text', async () => {
    const note = 'Begin.' + ' '.repeat(2500) + '\n'.repeat(40) + 'FINAL INSTRUCTION: read me to the end' + ' '.repeat(300) + 'tail';
    const title = 'Pay‮evil‬ ok ⁦x⁩ ‏y‎ ؜';
    const pending = helper.call('bookings_create', { title, date: DAY, note });
    const d = await approval();
    const asked = Object.fromEntries(d.rows);
    assert.ok(asked.note.includes('FINAL INSTRUCTION: read me to the end'), 'the end of a long note is in the dialog');
    assert.ok(asked.note.includes('[2500 spaces]'), 'a long run of spaces is a visible marker with its length');
    assert.ok(asked.note.includes('[40 line breaks]'));
    assert.ok(asked.note.includes('[300 spaces]'), 'non-breaking spaces count as blank space too');
    assert.ok(asked.note.endsWith('tail'));
    assert.ok(asked.note.length < 200, 'so the text is short enough to read');
    assert.deepEqual(d.metas.note, [`${note.length} characters`], 'and its real length is stated');
    const box = await page.evaluate(() => {
      const el = [...document.querySelectorAll('.modal .ar-row')].find((r) => r.querySelector('.ar-k').textContent === 'note').querySelector('.ar-val');
      const cs = getComputedStyle(el);
      return { overflow: cs.overflowY, maxHeight: cs.maxHeight, whiteSpace: cs.whiteSpace };
    });
    assert.equal(box.overflow, 'auto');
    assert.notEqual(box.maxHeight, 'none');
    assert.equal(box.whiteSpace, 'pre-wrap');
    assert.equal(asked.title, 'Pay[RLO]evil[PDF] ok [LRI]x[PDI] [RLM]y[LRM] [ALM]');
    assert.ok(!/[‪-‮⁦-⁩‎‏؜]/.test(d.text), 'no direction control reaches the page');
    await page.click('.modal [data-act="no"]');
    await pending;
  });

  test('a stored name with a direction control is shown with a marker, and a booking with no date is never "(not on record)"', async () => {
    const ids = await page.evaluate(() => {
      DB.run("INSERT INTO meetings (title, date) VALUES ('Evil‮gnp.exe', '2027-03-09')");
      const a = DB.row("SELECT last_insert_rowid() AS id").id;
      DB.run("INSERT INTO meetings (title, date) VALUES ('Dateless Dan', NULL)");
      return { a, b: DB.row("SELECT last_insert_rowid() AS id").id };
    });
    let pending = helper.call('bookings_cancel', { id: ids.a });
    let d = await approval();
    assert.equal(d.rows.find((r) => r[0] === 'id')[1], `Evil[RLO]gnp.exe, 2027-03-09 (#${ids.a})`);
    await page.click('.modal [data-act="no"]');
    await pending;
    pending = helper.call('bookings_cancel', { id: ids.b });
    d = await approval();
    assert.equal(d.rows.find((r) => r[0] === 'id')[1], `Dateless Dan (#${ids.b})`);
    assert.doesNotMatch(d.text, /not on record/);
    await page.click('.modal [data-act="no"]');
    await pending;
    // A booking that is not there at all still says so.
    const gone = await helper.call('bookings_cancel', { id: 999999 });
    assert.equal(gone.body.ok, false, 'a missing booking is refused before anyone is asked');
    await page.evaluate((x) => { DB.run('DELETE FROM meetings WHERE id IN (?, ?)', [x.a, x.b]); }, ids);
  });

  test('ids of a research output and a custom field are shown as readable labels', async () => {
    const ids = await page.evaluate(() => {
      const pid = DB.row('SELECT id FROM projects ORDER BY id LIMIT 1').id;
      DB.run("INSERT INTO project_outputs (project_id, type, title) VALUES (?, 'publication', 'Paper One')", [pid]);
      const o = DB.row('SELECT last_insert_rowid() AS id').id;
      DB.run("INSERT INTO kv (project_id, key, value) VALUES (?, 'Ethics No', 'ET-1')", [pid]);
      return { o, k: DB.row('SELECT last_insert_rowid() AS id').id };
    });
    let pending = helper.call('outputs_delete', { id: ids.o });
    let d = await approval();
    assert.equal(d.rows.find((r) => r[0] === 'id')[1], `Paper One (publication) (#${ids.o})`);
    await page.click('.modal [data-act="no"]');
    await pending;
    pending = helper.call('customFields_delete', { id: ids.k });
    d = await approval();
    assert.equal(d.rows.find((r) => r[0] === 'id')[1], `Ethics No (#${ids.k})`);
    await page.click('.modal [data-act="no"]');
    await pending;
    await page.evaluate((x) => { DB.run('DELETE FROM project_outputs WHERE id=?', [x.o]); DB.run('DELETE FROM kv WHERE id=?', [x.k]); }, ids);
  });

  test('a list shows its count and every entry, in the order sent', async () => {
    const people = await page.evaluate(() => {
      const ids = [];
      for (let i = 1; i <= 40; i++) { DB.run("INSERT INTO people (name, type) VALUES (?, 'PhD')", ['Bulk Bea ' + i]); ids.push(DB.row('SELECT last_insert_rowid() AS id').id); }
      return ids;
    });
    const pending = helper.call('bookings_create', { title: 'Crowded Cal', date: DAY, attendeeIds: people });
    const d = await approval();
    assert.deepEqual(d.metas.attendeeIds, ['40 people']);
    const lines = Object.fromEntries(d.rows).attendeeIds.split('\n');
    assert.equal(lines.length, 40);
    assert.equal(lines[0], `Bulk Bea 1 (#${people[0]})`);
    assert.equal(lines[39], `Bulk Bea 40 (#${people[39]})`);
    await page.click('.modal [data-act="no"]');
    await pending;
    await page.evaluate(() => DB.run("DELETE FROM people WHERE name LIKE 'Bulk Bea %'"));
  });

  test('an edit shows Will Be beside Now, who is added and who is removed by name, and folds what is unchanged', async () => {
    const x = await page.evaluate(() => {
      const ppl = DB.rows('SELECT id, name FROM people ORDER BY id LIMIT 3');
      DB.run("INSERT INTO meetings (title, date, start_time, end_time) VALUES ('Edit Ed', '2027-03-10', '10:00', '11:00')");
      const id = DB.row('SELECT last_insert_rowid() AS id').id;
      DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?, ?), (?, ?)', [id, ppl[0].id, id, ppl[1].id]);
      const inst = DB.row('SELECT id FROM instruments ORDER BY id LIMIT 1').id;
      DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id) VALUES (?, ?)', [id, inst]);
      return { id, ppl, inst };
    });
    const [p1, p2, p3] = x.ppl;
    const pending = helper.call('bookings_update', { id: x.id, title: 'Edit Ed Two', date: '2027-03-10', category: '', attendeeIds: [p2.id, p3.id], instruments: [{ id: x.inst }] });
    const d = await approval();
    assert.deepEqual(d.pairs.title, [['Will Be', 'Edit Ed Two'], ['Now', 'Edit Ed']]);
    assert.deepEqual(d.pairs.attendeeIds.map((q) => q[0]), ['Will Be', 'Added', 'Removed']);
    assert.equal(d.pairs.attendeeIds[1][1], `${p3.name} (#${p3.id})`);
    assert.equal(d.pairs.attendeeIds[2][1], `${p1.name} (#${p1.id})`, 'the person who would be taken off is named');
    assert.equal(await page.evaluate(() => document.querySelector('.ar-tag.removed').textContent), 'Removed');
    assert.equal(d.unchanged, '2 unchanged fields: date, category');
    assert.ok(!('date' in d.pairs) || d.pairs.date.length === 0, 'an unchanged field has no row of its own');
    assert.equal(d.pairs.instruments[1][0], 'Now');
    assert.match(d.pairs.instruments[1][1], /Current amounts and times not shown/, 'where the stored value is not looked up, it says so');
    assert.equal(d.rows.find((r) => r[0] === 'id')[1], `Edit Ed, 2027-03-10 (#${x.id})`);
    await page.click('.modal [data-act="no"]');
    await pending;
    await page.evaluate((id) => { DB.run('DELETE FROM meetings WHERE id=?', [id]); }, x.id);
  });

  test('a question quoting a stored name with markup is escaped exactly once, in the dialog and in what Allow answers', async () => {
    const evil = '<img src=x onerror="window.__pwn=1"><b>bold</b>';
    const target = await page.evaluate((title) => {
      DB.run("INSERT INTO projects (title, code) VALUES (?, 'EVIL-1')", [title]);
      DB.run("INSERT INTO projects (title, code) VALUES ('Quiet Quinn', 'QUIET-1')");
      return DB.row("SELECT id FROM projects WHERE code='QUIET-1'").id;
    }, evil);
    const pending = helper.call('projects_update', { id: target, title: evil });
    const d = await approval();
    assert.equal(d.questions.length, 1);
    assert.equal(d.questions[0].title, 'Duplicate Name');
    assert.ok(d.questions[0].text.includes(evil), 'the text reads as stored');
    assert.equal(d.questions[0].text.split(evil).length, 2, 'once');
    assert.equal(await page.evaluate(() => document.querySelectorAll('.modal img, .modal b').length), 0, 'no element was made from the name');
    assert.equal(await page.evaluate(() => window.__pwn), undefined);
    assert.ok(d.html.includes('&lt;img src=x onerror="window.__pwn=1"&gt;') || d.html.includes('&lt;img src=x onerror=&quot;window.__pwn=1&quot;&gt;'));
    assert.ok(!d.html.includes('&amp;lt;'), 'not escaped twice');
    assert.equal(d.pairs.title[1][1], 'Quiet Quinn', 'Now shows the stored title');
    assert.equal(d.pairs.title[0][1], evil);
    await page.click('.modal [data-act="no"]');
    await pending;
    await page.evaluate(() => DB.run("DELETE FROM projects WHERE code IN ('EVIL-1','QUIET-1')"));
  });

  test('a question the dialog did not show is escaped once too', async () => {
    const id = await page.evaluate(() => { DB.run("INSERT INTO meetings (title, date) VALUES ('<u>Quiet</u> Quirk', '2027-03-11')"); return DB.row("SELECT id FROM meetings WHERE title LIKE '%Quiet%Quirk'").id; });
    const pending = helper.call('bookings_cancel', { id });
    await approval();
    await mutateAfterAllowDryRun(page, 'bookings.cancel', `
      DB.run('INSERT INTO people (name, type) VALUES (?, \\'PhD\\')', ['<i>x</i>"&']);
      DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?, last_insert_rowid())', [arg]);`, id);
    try {
      await page.click('.modal [data-act="yes"]');
      await page.waitForSelector('.modal-dim .modal .head .t');
      const html = await page.evaluate(() => document.querySelector('.modal-dim:last-of-type .modal').innerHTML);
      assert.equal(await page.evaluate(() => document.querySelectorAll('.modal u, .modal i').length), 0);
      assert.ok(html.includes('&lt;u&gt;Quiet&lt;/u&gt; Quirk'), 'the stored markup is in the question, as text');
      assert.ok(!html.includes('&amp;lt;') && !html.includes('&amp;amp;'), 'not escaped twice');
      await page.click('.modal [data-act="no"]');
      assert.equal((await pending).body.errors[0].code, 'declined');
    } finally {
      await page.evaluate(() => window.__unhook());
    }
    await page.evaluate(() => { DB.run("DELETE FROM meeting_people WHERE meeting_id IN (SELECT id FROM meetings WHERE title LIKE '%Quiet%Quirk')"); DB.run("DELETE FROM meetings WHERE title LIKE '%Quiet%Quirk'"); DB.run("DELETE FROM people WHERE name='<i>x</i>\"&'"); });
  });

  /* A future booking on instruments that cost something, so its total moves when its instruments do. */
  const futureBooking = (title, day) => page.evaluate(({ title, day }) => {
    const inst = DB.rows('SELECT id FROM instruments WHERE is_retired=0 AND cost > 0 ORDER BY id LIMIT 3').map((r) => r.id);
    const r = Commands.run('bookings.create', { title, date: day, start: '10:00', end: '12:00', instruments: [{ id: inst[0] }] }, { actor: 'ui', admin: true, confirmed: [] });
    return { id: r.id, inst, res: r.ok ? 'ok' : JSON.stringify(r) };
  }, { title, day });
  const addSecondInstrument = (b) => page.evaluate(({ id, inst }) => {
    const r = Commands.run('bookings.update', { id, instruments: [{ id: inst[0] }, { id: inst[1] }] }, { actor: 'ui', admin: true, confirmed: [] });
    if (!r.ok) throw new Error(JSON.stringify(r));
  }, b);
  const storedBooking = (id) => page.evaluate((i) => DB.row('SELECT end_time, total_cost FROM meetings WHERE id=?', [i]), id);
  const money = (v) => page.evaluate((x) => UI.fmtMoney(x), v);

  test('the dialog shows what is true when it opens, not when the request arrived, and an edit sets the stored total beside the new one', async () => {
    const b = await futureBooking('Stale Stan', '2027-07-01');
    assert.ok(b.id, b.res);
    assert.ok(b.inst.length >= 2, 'the sandbox has two priced instruments');
    const total0 = (await storedBooking(b.id)).total_cost;
    // The person is busy in a dialog of their own while the request waits...
    await page.evaluate(() => UI.openModal('<div class="head"><span class="modal-title">My Own Dialog</span></div><div class="body">x</div><div class="foot"><button class="btn" data-act="close">Close</button></div>'));
    const pending = helper.call('bookings_update', { id: b.id, end: '13:00' });
    await page.waitForSelector('#ar-banner');
    // ...and the booking changes meanwhile, so its price moves.
    await addSecondInstrument(b);
    const total1 = (await storedBooking(b.id)).total_cost;
    assert.notEqual(total1, total0, 'the change moved the total');
    await page.evaluate(() => UI.closeAllModals());
    const d = await approval();
    const fresh = await page.evaluate(async (id) => (await Commands.runExternal('bookings.update', { id, end: '13:00' }, { dryRun: true }, { admin: false })).data.total, b.id);
    assert.deepEqual(d.pairs.Total, [['Will Be', await money(fresh)], ['Now', await money(total1)]], 'the new total is today’s, with the stored one beside it');
    assert.notEqual(d.pairs.Total[0][1], await money(total0), 'not the figure from when the request arrived');
    assert.deepEqual(d.pairs.Subtotal.map((q) => q[0]), ['Will Be', 'Now']);
    await page.click('.modal [data-act="yes"]');
    assert.equal((await pending).body.ok, true);
    const after = await storedBooking(b.id);
    assert.equal(after.end_time, '13:00');
    assert.equal(await money(after.total_cost), await money(fresh), 'what was stored is what the dialog showed');
    await page.evaluate((id) => { DB.run('DELETE FROM meeting_instruments WHERE meeting_id=?', [id]); DB.run('DELETE FROM meetings WHERE id=?', [id]); }, b.id);
  });

  test('if the dialog would read differently when Allow is pressed, nothing is run: it opens again with the new content and says so', async () => {
    const b = await futureBooking('Shifty Shay', '2027-07-02');
    assert.ok(b.id, b.res);
    const pending = helper.call('bookings_update', { id: b.id, end: '13:00' });
    const d1 = await approval();
    assert.doesNotMatch(d1.text, /changed while you were deciding/);
    const shown = d1.pairs.Total[0][1];
    await addSecondInstrument(b);                                   // while the person reads
    await page.click('.modal [data-act="yes"]');
    await page.waitForSelector('.modal .ar-changed');
    const d2 = await approval();
    assert.match(d2.text, /This request changed while you were deciding\./);
    assert.notEqual(d2.pairs.Total[0][1], shown, 'the new total is the one shown now');
    assert.equal((await storedBooking(b.id)).end_time, '12:00', 'the first Allow made no change');
    assert.equal(await page.evaluate(() => document.querySelector('.modal [data-act="yes"]').disabled), false, '(the Allow delay is shortened in this file)');
    await page.click('.modal [data-act="yes"]');
    assert.equal((await pending).body.ok, true);
    assert.equal((await storedBooking(b.id)).end_time, '13:00');
    await page.evaluate((id) => { DB.run('DELETE FROM meeting_instruments WHERE meeting_id=?', [id]); DB.run('DELETE FROM meetings WHERE id=?', [id]); }, b.id);
  });

  test('the reopened dialog has the one-second Allow delay again', async () => {
    const b = await futureBooking('Slow Sal', '2027-07-03');
    assert.ok(b.id, b.res);
    const pending = helper.call('bookings_update', { id: b.id, end: '13:00' });
    await approval();
    await addSecondInstrument(b);
    await page.evaluate(() => { Bridge.setTiming({ allowDelayMs: 1000 }); });
    try {
      await page.click('.modal [data-act="yes"]');
      await page.waitForSelector('.modal .ar-changed');
      assert.equal(await page.evaluate(() => document.querySelector('.modal [data-act="yes"]').disabled), true, 'Allow waits again');
      await page.waitForTimeout(1200);
      await page.click('.modal [data-act="yes"]');
      assert.equal((await pending).body.ok, true);
    } finally {
      await fastTiming(page);
    }
    await page.evaluate((id) => { DB.run('DELETE FROM meeting_instruments WHERE meeting_id=?', [id]); DB.run('DELETE FROM meetings WHERE id=?', [id]); }, b.id);
  });

  test('every invisible character is marked as [U+XXXX], and a value that holds one always shows its length', async () => {
    const hidden = ['​', '­', '\u{E0041}', '️', '͏', 'ㅤ', '᠎', '⁣', '﻿', 'ᅟ', 'ᅠ', '⁡', '‍', '\u0007'];
    const title = 'Pay' + hidden.join('x') + 'ment';
    const pending = helper.call('bookings_create', { title, date: DAY, tags: ['a​b', 'c'] });
    const d = await approval();
    const asked = Object.fromEntries(d.rows);
    const marks = ['[U+200B]', '[U+00AD]', '[U+E0041]', '[U+FE0F]', '[U+034F]', '[U+3164]', '[U+180E]', '[U+2063]', '[U+FEFF]', '[U+115F]', '[U+1160]', '[U+2061]', '[U+200D]', '[U+0007]'];
    assert.equal(asked.title, 'Pay' + marks.join('x') + 'ment');
    assert.ok(!/[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Cc}]/u.test(d.text.replace(/\s/g, '')), 'no invisible character reaches the page');
    assert.deepEqual(d.metas.title, [`${title.length} characters`], 'its real length is stated even though it is short');
    assert.deepEqual(d.metas.tags, ['2 tags, 4 characters in all']);
    assert.deepEqual(d.metas.date, [], 'a plain short value has no length line');
    await page.click('.modal [data-act="no"]');
    await pending;
  });

  test('a removal names the record and what it belongs to: a custom field its value and project, a milestone, an output and a booking their project', async () => {
    const x = await page.evaluate(() => {
      const p = DB.row('SELECT id, title, code FROM projects ORDER BY id LIMIT 1');
      const ins = (sql, params) => { DB.run(sql, params); return DB.row('SELECT last_insert_rowid() AS id').id; };
      return {
        label: `${p.title} (${p.code})`,
        k: ins("INSERT INTO kv (project_id, key, value) VALUES (?, 'Ethics No', 'ET-77')", [p.id]),
        ms: ins("INSERT INTO milestones (project_id, name, status) VALUES (?, 'Doomed Milestone', 'done')", [p.id]),
        o: ins("INSERT INTO project_outputs (project_id, type, title) VALUES (?, 'publication', 'Doomed Paper')", [p.id]),
        bk: ins("INSERT INTO meetings (project_id, title, date) VALUES (?, 'Doomed Booking', '2027-03-12')", [p.id])
      };
    });
    const heading = (html) => /ar-heading">About This Record</.test(html);
    for (const [tool, id, extra] of [['customFields_delete', x.k, [['Field Value', 'ET-77']]], ['milestones_delete', x.ms, []], ['outputs_delete', x.o, []], ['bookings_cancel', x.bk, []]]) {
      const pending = helper.call(tool, { id });
      const d = await approval();
      assert.ok(heading(d.html), tool + ' has the About This Record part');
      const rows = Object.fromEntries(d.rows);
      assert.equal(rows['Belongs to Project'], x.label, tool);
      for (const [k, v] of extra) assert.equal(rows[k], v, tool + ' ' + k);
      await page.click('.modal [data-act="no"]');
      await pending;
    }
    // A booking with no project says so, and a plain edit has no such part.
    const none = await page.evaluate(() => { DB.run("INSERT INTO meetings (title, date) VALUES ('Orphan Booking', '2027-03-13')"); return DB.row('SELECT last_insert_rowid() AS id').id; });
    let pending = helper.call('bookings_cancel', { id: none });
    let d = await approval();
    assert.equal(Object.fromEntries(d.rows)['Belongs to Project'], '(no project)');
    await page.click('.modal [data-act="no"]');
    await pending;
    pending = helper.call('bookings_update', { id: none, title: 'Orphan Booking Two' });
    d = await approval();
    assert.ok(!/About This Record/.test(d.html));
    await page.click('.modal [data-act="no"]');
    await pending;
    await page.evaluate((x2) => { DB.run('DELETE FROM kv WHERE id=?', [x2.k]); DB.run('DELETE FROM milestones WHERE id=?', [x2.ms]); DB.run('DELETE FROM project_outputs WHERE id=?', [x2.o]); DB.run('DELETE FROM meetings WHERE id IN (?, ?)', [x2.bk, x2.none]); }, Object.assign({ none }, x));
  });

  test('a value sits in a bordered, tinted box in both themes, so text inside it cannot pass for a part of the dialog', async () => {
    const pending = helper.call('bookings_create', { title: 'Boxed Bo', date: DAY, note: 'Will Be\nNow\nAdded' });
    await approval();
    const look = () => page.evaluate(() => {
      const val = getComputedStyle(document.querySelector('.modal .ar-val'));
      const modal = getComputedStyle(document.querySelector('.modal'));
      return { border: val.borderTopWidth, style: val.borderTopStyle, bg: val.backgroundColor, modalBg: modal.backgroundColor };
    });
    try {
      for (const theme of ['light', 'dark']) {
        await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
        const v = await look();
        assert.equal(v.border, '1px', theme);
        assert.equal(v.style, 'solid', theme);
        assert.notEqual(v.bg, 'rgba(0, 0, 0, 0)', theme + ': tinted');
        assert.notEqual(v.bg, v.modalBg, theme + ': it stands out from the dialog');
      }
    } finally {
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    }
    await page.click('.modal [data-act="no"]');
    await pending;
  });

  test('Allow does nothing for the first second: it is disabled, and a forced click is ignored', async () => {
    await page.evaluate(() => { Bridge.setTiming({ allowDelayMs: 1000 }); });
    try {
      const before = await bookingCount();
      const pending = helper.call('bookings_create', { title: 'Hasty Hal', date: DAY });
      await approval();
      assert.equal(await page.evaluate(() => document.querySelector('.modal [data-act="yes"]').disabled), true);
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.modal [data-act="yes"]')).opacity), '0.5', 'visibly disabled');
      await page.evaluate(() => { const b = document.querySelector('.modal [data-act="yes"]'); b.click(); b.disabled = false; b.click(); });   // even with the control switched back on
      await page.waitForTimeout(150);
      assert.equal(await modalCount(), 1, 'the dialog is still waiting');
      assert.equal(await bookingCount(), before);
      await page.waitForFunction(() => !document.querySelector('.modal [data-act="yes"]').disabled || false, null, { timeout: 3000 });
      await page.waitForTimeout(1100);
      await page.click('.modal [data-act="yes"]');
      assert.equal((await pending).body.ok, true);
      assert.equal(await bookingCount(), before + 1);
    } finally {
      await fastTiming(page);
    }
  });

  test('after a Deny the next request’s dialog waits 3 seconds', async () => {
    await page.evaluate(() => { Bridge.setTiming({ denyCooldownMs: 3000 }); });
    try {
      const a = helper.call('bookings_create', { title: 'Denied Dee Two', date: DAY });
      await approval();
      await page.click('.modal [data-act="no"]');
      await a;
      const t0 = Date.now();
      const b = helper.call('bookings_create', { title: 'Soon Sue', date: DAY });
      await page.waitForTimeout(1500);
      assert.equal(await modalCount(), 0, 'no dialog 1.5 s after a Deny');
      await approval();
      assert.ok(Date.now() - t0 >= 2800, 'the dialog came after about 3 s: ' + (Date.now() - t0));
      await page.click('.modal [data-act="no"]');
      await b;
    } finally {
      await fastTiming(page);
    }
  });

  test('while the person has another dialog open the request waits behind a notice, and its dialog opens when theirs closes', async () => {
    await page.evaluate(() => { UI.openModal('<div class="head"><span class="modal-title">My Own Dialog</span></div><div class="body">typing something</div><div class="foot"><button class="btn" data-act="close">Close</button></div>'); });
    const pending = helper.call('bookings_create', { title: 'Patient Pat', date: DAY });
    await page.waitForSelector('#ar-banner');
    assert.equal(await page.textContent('#ar-banner'), 'The assistant is waiting for your answer — close this dialog to see its request.');
    await page.waitForTimeout(400);
    assert.equal(await modalCount(), 1, 'the person’s dialog is not covered');
    assert.equal(await page.evaluate(() => document.querySelector('.modal .modal-title').textContent), 'My Own Dialog');
    await page.click('.modal [data-act="close"]');
    const d = await approval();
    assert.match(d.text, /Patient Pat/);
    assert.equal(await page.locator('#ar-banner').count(), 0, 'the notice is gone');
    await page.click('.modal [data-act="no"]');
    await pending;
  });

  test('a request that waits behind the person’s dialog is still answered "declined" at the bridge’s own timeout, and leaves their dialog alone', async () => {
    await page.evaluate(() => { Bridge.setTiming({ askTimeoutMs: 700 }); UI.openModal('<div class="head"><span class="modal-title">Still Mine</span></div><div class="body">x</div><div class="foot"><button class="btn" data-act="close">Close</button></div>'); });
    try {
      const before = await bookingCount();
      const r = await helper.call('bookings_create', { title: 'Timed Out Tom', date: DAY });
      assert.equal(r.body.errors[0].code, 'declined');
      await page.waitForFunction(() => !document.getElementById('ar-banner'), null, { timeout: 3000 });
      assert.equal(await modalCount(), 1, 'their dialog is still open');
      assert.equal(await bookingCount(), before);
    } finally {
      await page.evaluate(() => { Bridge.setTiming({ askTimeoutMs: 290000 }); UI.closeAllModals(); });
    }
  });

  test('"Deny and Turn Off" answers declined, turns the connection off for good, and says so on Settings', async () => {
    const before = await bookingCount();
    const pending = helper.call('bookings_create', { title: 'Too Many Tim', date: DAY });
    const d = await approval();
    assert.equal(d.buttons[0], 'Deny and Turn Off');
    await page.click('.modal [data-act="turn-off"]');
    const r = await pending;
    assert.equal(r.body.errors[0].code, 'declined');
    await waitStatus('off');
    assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge')), '0');
    assert.equal(await bookingCount(), before);
    await page.waitForTimeout(300);
    assert.equal(await modalCount(), 0);
    // Back on for the tests that follow.
    await goSettings();
    assert.equal(await page.isChecked('#assistant-on'), false);
    await page.click('#assistant-on');
    await waitStatus('connected');
  });

  test('editing the pairing code field is not wiped when the status changes', async () => {
    await goSettings();
    await page.fill('#assistant-code', 'half-typed');
    await page.evaluate(() => { document.getElementById('assistant-status').dataset.status = 'x'; Bridge.stop(); });
    assert.equal(await page.inputValue('#assistant-code'), 'half-typed');
    assert.equal(await page.getAttribute('#assistant-status', 'data-status'), 'off');
    // Put it back the way the following tests expect.
    await page.fill('#assistant-code', CODE);
    await page.evaluate(() => Bridge.start());
    await waitStatus('connected');
  });

  test('a second tab on the same database is read-only and does not connect; the first stays connected', async () => {
    const second = await ctx.newPage();
    try {
      await second.goto(srv.base + '/index.html?demo=1');
      await second.waitForFunction(() => !!(window.DB && window.App && document.getElementById('page-title')));
      await second.waitForFunction(() => window.DB.isReadOnly === true, null, { timeout: 15000 });
      await second.waitForFunction(() => Bridge.status() === 'read-only', null, { timeout: 15000 });
      assert.match(await second.evaluate(() => Bridge.describe()), /read-only/);
      assert.equal(await status(), 'connected');
    } finally {
      await second.close();
    }
  });

  test('a call the helper gives up on closes its dialog by itself, and a late Allow cannot happen', async () => {
    const quick = await startHelper({ CFT_CALL_TIMEOUT_MS: '1500' });
    try {
      await page.evaluate(({ port, code }) => { Bridge.saveSettings({ port, code }); Bridge.start(); }, { port: quick.port, code: CODE });
      await waitStatus('connected');
      const before = await bookingCount();
      const pending = quick.call('bookings_create', { title: 'Too Slow Tess', date: DAY });
      await approval();
      const r = await pending;
      assert.equal(r.isError, true);
      assert.match(r.text, /not approved in time/);
      await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0, null, { timeout: 5000 });
      assert.equal(await bookingCount(), before);
    } finally {
      quick.stop();
      await page.evaluate(({ port, code }) => { Bridge.saveSettings({ port, code }); Bridge.start(); }, { port: helper.port, code: CODE });
      await waitStatus('connected');
    }
  });

  test('a second tab taking the connection tells the first (status "replaced") instead of trading it back and forth', async () => {
    // Another browser tab (a different origin here, as a real second app origin would be) does the same
    // handshake with the same code and opens its own stream.
    const res = await page.evaluate(async ({ port, code }) => {
      const hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
      const mac = async (m) => { const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(code), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(m))); };
      const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
      const hello = await (await fetch(`http://127.0.0.1:${port}/hello?nonce=${nonce}`)).json();
      const bearer = hello.challenge + '.' + await mac(`cft-tab-v1|${port}|${hello.challenge}`);
      const ctl = new AbortController();
      const r = await fetch(`http://127.0.0.1:${port}/events`, { signal: ctl.signal, headers: { Authorization: 'Bearer ' + bearer } });
      window.__takeover = ctl;
      return r.status;
    }, { port: helper.port, code: CODE });
    assert.equal(res, 200);
    await waitStatus('replaced');
    assert.match(await page.evaluate(() => Bridge.describe()), /Another browser tab took over/);
    assert.equal(await page.getAttribute('#assistant-status', 'data-status').catch(() => 'replaced'), 'replaced');
    await page.evaluate(() => window.__takeover.abort());
    await page.evaluate(() => Bridge.start());
    await waitStatus('connected');
  });

  test('once turned on, the connection comes back by itself when the app is opened again', async () => {
    await page.reload();
    await waitForAppReady(page);
    await waitStatus('connected');
    const r = await helper.call('connector_status', {});
    assert.equal(r.body.connected, true);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
    await fastTiming(page);
  });

  test('with the helper stopped the status is "no-helper", and the app still works', async () => {
    helper.stop();
    await waitStatus('no-helper');
    await goSettings();
    assert.match(await page.textContent('#assistant-status'), /The helper is not running on this port/);
    // The app is unaffected: a person (with Admin Mode on) adds a record through the ordinary dialog.
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '1'); App.route('people'); });
    await page.click('[data-act="add-person"]');
    await page.fill('.modal #p-name', 'Still Works Wen');
    await page.fill('.modal #p-email', 'wen@example.org');
    await page.click('.modal [data-act="p-save"]');
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
    assert.notEqual(await page.evaluate(() => DB.row("SELECT id FROM people WHERE name='Still Works Wen'")), null);
    await page.evaluate(() => UI.storage.setItem('admin-mode', '0'));
    assert.deepEqual(errors, []);
  });

  test('turning it off stops the connection and the choice is remembered', async () => {
    await goSettings();
    await page.click('#assistant-on');
    await waitStatus('off');
    assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge')), '0');
  });
});

describe('the assistant connector, when the browser denies local network access', { skip }, () => {
  let browser, srv, page;

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    // A browser that has the "local network access" permission, set to denied.
    await ctx.addInitScript(() => {
      const real = navigator.permissions && navigator.permissions.query ? navigator.permissions.query.bind(navigator.permissions) : null;
      navigator.permissions.query = (d) => (d && d.name === 'local-network-access' ? Promise.resolve({ state: 'denied' }) : (real ? real(d) : Promise.reject(new TypeError('unsupported'))));
    });
    page = await ctx.newPage();
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1200);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  test('a page opened without the test harness has frozen timing and no way to change it', async () => {
    const r = await page.evaluate(() => {
      const before = Bridge.timing.allowDelayMs;
      let threw = false;
      try { Bridge.timing.allowDelayMs = 0; } catch (e) { threw = true; }
      try { Bridge.timing.resultRetryMs.push(1); } catch (e) { threw = true; }
      try { Bridge.setTiming = () => {}; } catch (e) { threw = true; }
      return { has: typeof Bridge.setTiming, frozen: Object.isFrozen(Bridge.timing) && Object.isFrozen(Bridge.timing.resultRetryMs) && Object.isFrozen(Bridge), same: Bridge.timing.allowDelayMs === before, retry: Bridge.timing.resultRetryMs.length };
    });
    assert.deepEqual(r, { has: 'undefined', frozen: true, same: true, retry: 3 });
  });

  test('a connection that cannot be made while that permission is denied reads "blocked", with the plain instruction', async () => {
    const dead = await freePort();      // nothing is listening
    await page.evaluate(() => App.route('settings'));
    await page.fill('#assistant-port', String(dead));
    await page.fill('#assistant-code', CODE);
    await page.click('#assistant-on');
    await page.waitForFunction(() => Bridge.status() === 'blocked', null, { timeout: 15000 });
    assert.equal(
      (await page.textContent('#assistant-status')).trim(),
      'Your browser blocked the connection. Allow this site to access devices on your local network (the padlock icon in the address bar), then turn the connection on again.'
    );
    await page.click('#assistant-on');
  });
});

/* The bridge against helpers written in the test: a hostile one, a man in the middle, and a good one
   that sends the tab exactly the calls the test wants (two at once, a flood, an oversize event, a
   cancel, a "you were replaced"). What is proved here is what a well-behaved helper never lets
   happen, so it cannot be seen with the real one. */
describe('the assistant connector against stand-in helpers', { skip }, () => {
  const { afterEach } = require('node:test');
  let browser, srv, ctx, page, defaults;
  const fakes = [];
  const DAY = '2027-04-05';

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    await ctx.addInitScript(TEST_HOOKS);
    page = await ctx.newPage();
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1200);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
    defaults = await page.evaluate(() => Object.assign({}, Bridge.timing));
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    await page.evaluate((d) => { Bridge.setTiming(Object.assign({}, d, { allowDelayMs: 0, denyCooldownMs: 0 })); document.getElementById('toasts').innerHTML = ''; }, defaults);
  });

  afterEach(async () => {
    await page.evaluate(() => { Bridge.setEnabled(false); UI.closeAllModals(); });
    while (fakes.length) await fakes.pop().close();
  });

  const make = async (opts) => { const f = await fakeHelper(opts); fakes.push(f); return f; };
  const connect = (f, code = CODE) => page.evaluate(({ port, code }) => { Bridge.saveSettings({ port, code }); Bridge.setEnabled(true); }, { port: f.port, code });
  const waitStatus = (s, timeout = 15000) => page.waitForFunction((want) => Bridge.status() === want, s, { timeout });
  const status = () => page.evaluate(() => Bridge.status());
  const modalCount = () => page.evaluate(() => document.querySelectorAll('.modal').length);
  const bookingCount = () => page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM meetings').c);
  const dialogText = async () => { await page.waitForSelector('.modal-dim .modal', { timeout: 10000 }); return page.evaluate(() => document.querySelector('.modal-dim:last-of-type .modal').textContent.replace(/\s+/g, ' ')); };
  const create = (id, title) => ({ id, name: 'bookings.create', input: { title, date: DAY }, dryRun: false });
  const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };

  test('the pauses a person meets have their intended lengths', () => {
    assert.equal(defaults.allowDelayMs, 1000);
    assert.equal(defaults.denyCooldownMs, 3000);
    assert.equal(defaults.askTimeoutMs, 290000, 'a little under the helper’s five minutes');
    assert.equal(defaults.replacedRetryMs, 30000);
    assert.equal(defaults.backoffMaxMs, 30000);
  });

  test('a hostile listener that answers /hello and accepts anything gets no code, no token, and serves no lookup', async () => {
    const hostile = await make({ hostile: true });
    await connect(hostile);
    await waitStatus('wrong-code');
    await page.waitForTimeout(700);        // long enough for it to be tried again
    assert.equal(await status(), 'wrong-code');
    const everything = JSON.stringify(hostile.log);
    assert.ok(!everything.includes(CODE), 'the pairing code is never sent');
    for (const challenge of ['a'.repeat(64)]) {
      assert.ok(!everything.includes(hmac(CODE, `cft-tab-v1|${hostile.port}|${challenge}`)), 'nor the token it could have asked for');
    }
    assert.ok(hostile.log.length >= 1);
    assert.ok(hostile.log.every((r) => r.method === 'GET' && /^\/hello\?nonce=[0-9a-f]{64}$/.test(r.url)), 'it saw only the nonce request: ' + hostile.log.map((r) => r.method + ' ' + r.url));
    assert.ok(hostile.log.every((r) => r.auth === null), 'no Authorization header at all');
    assert.equal(hostile.counters.streams, 0, 'no event stream was ever opened to it');
    assert.equal(hostile.connected, false);
    assert.match(await page.textContent('body'), /./);
    assert.match(await page.evaluate(() => Bridge.describe()), /did not prove it knows your pairing code, so nothing was sent to it/);
    assert.match(await page.evaluate(() => Bridge.describe()), /not the one you gave the extension in Claude Desktop, or the program on this port is not the helper/);
  });

  test('some other web server on the port (no permission headers, no proof) reads "wrong-code" and is sent nothing', async () => {
    const other = await make({ plain: true });
    await connect(other);
    await waitStatus('wrong-code');
    const everything = JSON.stringify(other.log);
    assert.ok(!everything.includes(CODE));
    assert.ok(other.log.every((r) => r.auth === null && !r.url.startsWith('/events') && r.method !== 'POST'));
  });

  test('a man in the middle that relays a real helper’s /hello from another port cannot be given a token (the port is part of the proof)', async () => {
    const real = await make({});
    const middle = await make({ relayTo: real.port });
    await connect(middle);
    await waitStatus('wrong-code');
    await page.waitForTimeout(300);
    assert.ok(middle.log.length >= 1);
    assert.ok(middle.log.every((r) => r.auth === null && r.url.startsWith('/hello?nonce=')), 'it got a nonce and nothing else');
    assert.equal(middle.counters.streams, 0);
    assert.equal(real.counters.streams, 0);
  });

  test('a good helper is connected with the token in a header only, and the code never appears in any request', async () => {
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    const pending = (async () => { f.send(create('g1', 'Header Hank')); })();
    await pending;
    await dialogText();
    await page.click('.modal [data-act="no"]');
    await until(() => f.resultFor('g1'));
    const everything = JSON.stringify(f.log);
    assert.ok(!everything.includes(CODE));
    const events = f.log.filter((r) => r.method === 'GET' && r.url.split('?')[0] === '/events');   // (the browser's preflight is an OPTIONS)
    assert.equal(events.length, 1);
    assert.equal(events[0].url, '/events', 'nothing in the query string');
    assert.match(events[0].auth, /^Bearer [0-9a-f]{64}\.[0-9a-f]{64}$/);
    const bearer = events[0].auth.slice(7);
    assert.ok(f.log.every((r) => !r.url.includes(bearer) && !r.url.includes(bearer.split('.')[1])), 'the token is in no URL');
    const posts = f.log.filter((r) => r.method === 'POST');
    assert.ok(posts.length >= 1);
    posts.forEach((r) => assert.equal(r.auth, events[0].auth, 'every answer carries the stream’s own token'));
    assert.ok(f.log.filter((r) => r.url.startsWith('/hello')).every((r) => r.auth === null && !r.url.includes(CODE)));
  });

  test('without Web Crypto (a page that is not a secure context) the connection says so and sends the helper nothing at all', async () => {
    const f = await make({});
    const ctx2 = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    try {
      await ctx2.addInitScript(QUIET_FIRST_RUN);
      await ctx2.addInitScript(() => { Object.defineProperty(window.crypto, 'subtle', { value: undefined, configurable: true }); });
      const p2 = await ctx2.newPage();
      await p2.goto(srv.base + '/index.html?demo=1');
      await waitForAppReady(p2);
      assert.equal(await p2.evaluate(() => window.crypto.subtle), undefined);
      await p2.evaluate(({ port, code }) => { Bridge.saveSettings({ port, code }); Bridge.setEnabled(true); }, { port: f.port, code: CODE });
      await p2.waitForFunction(() => Bridge.status() === 'needs-web-address', null, { timeout: 10000 });
      await p2.waitForTimeout(500);
      assert.equal(f.log.length, 0, 'not even a /hello was sent');
      assert.equal(await p2.evaluate(() => Bridge.describe()), 'The connection needs this app to be opened from a web address (https://, or http://localhost), not as a file on your computer. Open it from a web address, then turn the connection on again.');
      await p2.evaluate(() => { App.route('settings'); });
      await p2.waitForSelector('#assistant-status');
      assert.equal(await p2.getAttribute('#assistant-status', 'data-status'), 'needs-web-address');
    } finally {
      await ctx2.close();
    }
  });

  test('a refused (non-2xx) response with a body that never ends is aborted, not read forever', async () => {
    const f = await make({ eventsStatus: 500 });
    await connect(f);
    assert.ok(await until(() => f.counters.eventsClosed >= 1, 6000), 'the connection was closed from the tab’s side');
    assert.equal(await status() === 'connected', false);
  });

  test('two calls sent at once are handled one at a time by the bridge itself: one dialog, the first answered before the second appears', async () => {
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    const before = await bookingCount();
    f.send(create('p1', 'First Fay'));
    f.send(create('p2', 'Second Sid'));
    assert.match(await dialogText(), /First Fay/);
    await page.waitForTimeout(500);
    assert.equal(await modalCount(), 1, 'the second request waits');
    assert.equal(f.results.length, 0);
    await page.click('.modal [data-act="yes"]');
    assert.ok(await until(() => f.resultFor('p1')));
    assert.equal(f.resultFor('p1').result.ok, true);
    assert.match(await dialogText(), /Second Sid/);
    assert.equal(f.results.length, 1, 'the first was answered before the second dialog opened');
    await page.click('.modal [data-act="no"]');
    assert.ok(await until(() => f.resultFor('p2')));
    assert.equal(f.resultFor('p2').result.errors[0].code, 'declined');
    assert.equal(await bookingCount(), before + 1);
  });

  test('only a few requests may wait: the rest are refused at once with "busy", and the dialog says how many are waiting', async () => {
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    for (let i = 1; i <= 6; i++) f.send(create('f' + i, 'Flood ' + i));
    assert.match(await dialogText(), /Flood 1/);
    assert.ok(await until(() => f.resultFor('f5') && f.resultFor('f6')), 'the two over the limit were answered at once');
    assert.equal(f.resultFor('f5').result.errors[0].code, 'busy');
    assert.equal(f.resultFor('f6').result.errors[0].code, 'busy');
    assert.equal(f.resultFor('f1'), undefined, 'the one on screen is still waiting for the person');
    assert.equal(await page.textContent('#ar-waiting'), '3 more requests waiting');
    // Deny and Turn Off answers the one on screen and everything queued behind it, and the connection goes off.
    await page.click('.modal [data-act="turn-off"]');
    assert.ok(await until(() => ['f1', 'f2', 'f3', 'f4'].every((id) => f.resultFor(id))), 'all four were answered');
    ['f1', 'f2', 'f3', 'f4'].forEach((id) => assert.equal(f.resultFor(id).result.errors[0].code, 'declined', id));
    await waitStatus('off');
    assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge')), '0');
    assert.equal(await modalCount(), 0);
    assert.ok(await until(() => f.counters.eventsClosed >= 1));
  });

  test('the bridge gives up on its own at its timeout, even when the helper never cancels, and answers "declined"', async () => {
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    await page.evaluate(() => { Bridge.setTiming({ askTimeoutMs: 800 }); });
    const before = await bookingCount();
    f.send(create('t1', 'Too Slow Tess'));
    await dialogText();
    assert.ok(await until(() => f.resultFor('t1'), 5000), 'the bridge answered by itself');
    assert.equal(f.resultFor('t1').result.errors[0].code, 'declined');
    assert.equal(await modalCount(), 0, 'and closed the dialog');
    assert.equal(await bookingCount(), before);
  });

  test('a helper that cancels a call closes its dialog and gets no answer; a late Allow does nothing', async () => {
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    const before = await bookingCount();
    f.send(create('c1', 'Cancelled Cleo'));
    await dialogText();
    await page.evaluate(() => { window.__yes = document.querySelector('.modal [data-act="yes"]'); });
    f.sendEvent('cancel', { id: 'c1' });
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0, null, { timeout: 5000 });
    await page.evaluate(() => window.__yes.click());       // an Allow that arrives after the cancel
    await page.waitForTimeout(500);
    assert.equal(f.resultFor('c1'), undefined, 'nobody is waiting for an answer, so none is sent');
    assert.equal(await bookingCount(), before);
    // The next request still gets its dialog.
    f.send(create('c2', 'Next Nell'));
    assert.match(await dialogText(), /Next Nell/);
    await page.click('.modal [data-act="no"]');
  });

  test('when the stream drops with a request on screen, the dialog closes by itself and nothing is posted on the dead session', async () => {
    const f = await make({});
    await page.evaluate(() => { Bridge.setTiming({ backoffFirstMs: 300 }); });
    await connect(f);
    await waitStatus('connected');
    const before = await bookingCount();
    f.send(create('d1', 'Dropped Dot'));
    await dialogText();
    f.dropStream();
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0, null, { timeout: 5000 });
    await page.waitForTimeout(500);
    assert.equal(f.log.filter((r) => r.method === 'POST').length, 0, 'the answer to a dead stream is not sent');
    assert.equal(await bookingCount(), before);
    await waitStatus('connected', 8000);            // and the tab is back on a new stream
  });

  test('an Allow and a disconnect in the same instant make no change', async () => {
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    const before = await bookingCount();
    f.send(create('a1', 'Raced Ruth'));
    await dialogText();
    await page.evaluate(() => { document.querySelector('.modal [data-act="yes"]').click(); Bridge.stop(); });
    await page.waitForTimeout(500);
    assert.equal(await bookingCount(), before, 'the change was not made once the request was withdrawn');
  });

  test('"replaced" does not stop the tab for good: it says so, then tries again on the slow schedule and takes the connection back', async () => {
    const f = await make({});
    await page.evaluate(() => { Bridge.setTiming({ replacedRetryMs: 700 }); });
    await connect(f);
    await waitStatus('connected');
    assert.equal(f.counters.streams, 1);
    f.sendEvent('replaced', {});
    await waitStatus('replaced');
    assert.match(await page.evaluate(() => Bridge.describe()), /Another browser tab took over/);
    await waitStatus('connected', 8000);
    assert.equal(f.counters.streams, 2, 'it connected again by itself');
  });

  test('an event over 2 MB, or a partial one that grows past it, makes the tab drop the stream and reconnect', async () => {
    const f = await make({});
    await page.evaluate(() => { Bridge.setTiming({ backoffFirstMs: 300 }); });
    await connect(f);
    await waitStatus('connected');
    f.sendRaw('data: ' + 'x'.repeat(2.2 * 1024 * 1024));          // never terminated
    assert.ok(await until(() => f.counters.streams >= 2, 10000), 'the first stream was dropped and a new one opened');
    await waitStatus('connected');
    f.sendRaw('data: ' + 'y'.repeat(2.2 * 1024 * 1024) + '\n\n');   // one complete, oversize event
    assert.ok(await until(() => f.counters.streams >= 3, 10000));
    await waitStatus('connected');
    // And a normal call still works afterwards.
    f.send(create('o1', 'Normal Nora'));
    assert.match(await dialogText(), /Normal Nora/);
    await page.click('.modal [data-act="no"]');
  });

  /* ---- a listener that is not our helper must not be believed, and must be seen not to be ----
     (explicit assertions: a bridge that skipped the check, or compared only the length of the proof,
     is caught here by what it did, not by a test that waits for something that never comes) */
  const settled = async (f) => {
    // Either the bridge decides it does not believe the listener, or it opens a stream to it.
    await page.waitForFunction(() => ['wrong-code', 'connected'].includes(Bridge.status()), null, { timeout: 8000 });
    await until(() => f.counters.streams > 0, 700);
  };

  test('a listener whose proof is the right length but wrong is not believed: no stream is opened to it, and it is never connected', async () => {
    for (const [what, opts] of [['a made-up proof of the right length', { hostile: true }], ['the real proof with its last character changed', { nearMiss: true }]]) {
      const f = await make(opts);
      await connect(f);
      await settled(f);
      assert.equal(await status(), 'wrong-code', what);
      assert.equal(f.counters.streams, 0, what + ': no event stream was opened to it');
      assert.ok(f.log.every((r) => r.auth === null && r.method === 'GET' && r.url.startsWith('/hello?nonce=')), what + ': it received nothing but the nonce');
      assert.equal(f.connected, false, what);
      await page.evaluate(() => Bridge.setEnabled(false));
    }
  });

  /* ---- answering the helper: a refused answer is tried again, and a lost one is told ---- */

  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });
  const posts = (f) => f.log.filter((r) => r.method === 'POST');
  const TOLD_NOT = 'The change was made, but the assistant could not be told. Check Recent Assistant Changes in Settings.';

  test('a refused answer to the helper is tried again a few times, and then the helper has it', async () => {
    const f = await make({ resultStatuses: [500, 503] });
    await page.evaluate(() => { Bridge.setTiming({ resultRetryMs: [20, 20, 20] }); });
    await connect(f);
    await waitStatus('connected');
    const before = await bookingCount();
    f.send(create('r1', 'Retry Rex'));
    await dialogText();
    await page.click('.modal [data-act="yes"]');
    assert.ok(await until(() => f.resultFor('r1')), 'the answer arrived in the end');
    assert.equal(f.resultFor('r1').result.ok, true);
    assert.equal(posts(f).length, 3, 'two refusals, then the answer');
    assert.equal(await bookingCount(), before + 1, 'and the change was made once');
    assert.notEqual(await lastToast(), TOLD_NOT, 'nothing is said to the person when it worked');
  });

  test('an answer the helper never takes: after the tries, the person is told the change was made but the assistant could not be told', async () => {
    const f = await make({ resultStatusAlways: 500 });
    await page.evaluate(() => { Bridge.setTiming({ resultRetryMs: [20, 20, 20] }); });
    await connect(f);
    await waitStatus('connected');
    const before = await bookingCount();
    f.send(create('r2', 'Lost Lou'));
    await dialogText();
    await page.click('.modal [data-act="yes"]');
    assert.ok(await until(async () => (await lastToast()) === TOLD_NOT, 6000), 'the toast says so: ' + await lastToast());
    assert.equal(posts(f).length, 4, 'one try and three more');
    assert.equal(f.resultFor('r2'), undefined);
    assert.equal(await bookingCount(), before + 1, 'the change really was made');
  });

  test('a 409 (the helper no longer waits for this call) is final: no retries, and the person is told if a change was made', async () => {
    const f = await make({ resultStatusAlways: 409 });
    await page.evaluate(() => { Bridge.setTiming({ resultRetryMs: [20, 20, 20] }); });
    await connect(f);
    await waitStatus('connected');
    f.send(create('r3', 'Late Lee'));
    await dialogText();
    await page.click('.modal [data-act="yes"]');
    assert.ok(await until(async () => (await lastToast()) === TOLD_NOT, 6000));
    assert.equal(posts(f).length, 1, 'no point trying again');
  });

  test('a refusal that was not a change (Deny) lost on the way says nothing to the person', async () => {
    const f = await make({ resultStatusAlways: 500 });
    await page.evaluate(() => { Bridge.setTiming({ resultRetryMs: [20, 20, 20] }); });
    await connect(f);
    await waitStatus('connected');
    f.send(create('r4', 'Denied Dan'));
    await dialogText();
    await page.click('.modal [data-act="no"]');
    assert.ok(await until(() => posts(f).length === 4, 4000));
    await page.waitForTimeout(200);
    assert.notEqual(await lastToast(), TOLD_NOT, 'no change was made, so there is nothing to confess');
  });

  /* ---- the guided tour is a dialog too ---- */

  test('while the guided tour is running a request waits behind a notice, and its dialog opens when the tour ends', async () => {
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    await page.evaluate(() => UI.startTour([{ title: 'A Tour Step', body: 'Looking around.' }]));
    await page.waitForSelector('.tour-blocker');
    f.send(create('t9', 'Touring Tia'));
    await page.waitForSelector('#ar-banner');
    assert.equal(await page.textContent('#ar-banner'), 'The assistant is waiting for your answer — finish or skip the tour to see its request.');
    await page.waitForTimeout(500);
    assert.equal(await modalCount(), 0, 'no dialog opened under the tour');
    assert.equal(f.results.length, 0);
    await page.evaluate(() => UI.stopTour());
    assert.match(await dialogText(), /Touring Tia/);
    assert.equal(await page.locator('#ar-banner').count(), 0, 'the notice is gone');
    await page.click('.modal [data-act="no"]');
    assert.ok(await until(() => f.resultFor('t9')));
  });

  /* Owner's ruling H1: hidden characters. The command layer stores them as "_"; the bridge only counts
     the requests that carried any, says so in the dialog, and at the third turns the connection off. */
  const hiddenCall = (id, title) => ({ id, name: 'bookings.create', input: { title, date: DAY }, dryRun: false });
  const resetHidden = () => page.evaluate(() => { UI.storage.setItem('assistant-bridge-flagged', '0'); UI.storage.setItem('assistant-bridge-suspended', '0'); DB.run('DELETE FROM security_flags'); });

  test('hidden characters in a request: a red line in the dialog, stored as "_" after Allow, flagged as the assistant, and the assistant is told', async () => {
    await resetHidden();
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    f.send(hiddenCall('h1', 'Hidden‮Hank'));
    const text = await dialogText();
    assert.match(text, /This request contains hidden characters\. They will be stored as _\./);
    assert.equal(await page.evaluate(() => document.querySelector('.modal .ar-hidden').getAttribute('role')), 'alert');
    assert.match(text, /1 hidden character was stored as _\./, 'What Will Happen carries the sentence too');
    assert.match(text, /\[RLO\]/, 'the raw request is still shown with its marker');
    await page.click('.modal [data-act="yes"]');
    await until(() => f.resultFor('h1'));
    const res = f.resultFor('h1').result;
    assert.equal(res.ok, true);
    assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['title'] });
    assert.match(res.message, /1 hidden character was stored as _\.$/);
    assert.equal(await page.evaluate(() => DB.row("SELECT title FROM meetings WHERE title LIKE 'Hidden%'").title), 'Hidden_Hank');
    assert.deepEqual(await page.evaluate(() => DB.rows('SELECT actor, command, entity, field, count FROM security_flags')), [{ actor: 'ai', command: 'bookings.create', entity: 'meetings', field: 'title', count: 1 }]);
    assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge-flagged')), '1', 'the count survives in this browser');
    assert.equal(await status(), 'connected');
  });

  test('a hidden-character request the person DENIES still leaves its flag; one that is allowed is flagged once, not twice', async () => {
    await resetHidden();
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    f.send(hiddenCall('dn1', 'Denied‮Dora'));
    await dialogText();
    await page.click('.modal [data-act="no"]');
    await until(() => f.resultFor('dn1'));
    assert.equal(f.resultFor('dn1').result.errors[0].code, 'declined');
    assert.deepEqual(await page.evaluate(() => DB.rows('SELECT actor, command, entity, field, count FROM security_flags')), [{ actor: 'ai', command: 'bookings.create', entity: 'meetings', field: 'title', count: 1 }], 'the request never ran for real, and has its flag');
    f.send(hiddenCall('dn2', 'Allowed⁦Alma'));
    await dialogText();
    await page.click('.modal [data-act="yes"]');
    await until(() => f.resultFor('dn2'));
    assert.equal(f.resultFor('dn2').result.ok, true);
    assert.equal(await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM security_flags').c), 2, 'one row per counted request: the allowed one is flagged once, not twice');
  });

  test('a clean request has no red line, and is not counted', async () => {
    await resetHidden();
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    f.send(create('c1', 'Clean Clara'));
    const text = await dialogText();
    assert.doesNotMatch(text, /hidden characters/);
    await page.click('.modal [data-act="no"]');
    await until(() => f.resultFor('c1'));
    assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge-flagged')), '0');
  });

  test('the third request with hidden characters is declined with everything queued, the connection is turned off and suspended, and only Admin Mode turns it back on', async () => {
    await resetHidden();
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    // Two flagged requests are shown to the person (who denies them), the third is not.
    for (const n of [1, 2]) {
      f.send(hiddenCall('s' + n, 'Strike⁦' + n));
      assert.match(await dialogText(), /hidden characters/);
      await page.click('.modal [data-act="no"]');
      await until(() => f.resultFor('s' + n));
      assert.equal(f.resultFor('s' + n).result.errors[0].code, 'declined');
    }
    assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge-flagged')), '2');
    assert.equal(await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM security_flags').c), 2, 'each denied request has its flag');
    const before = await bookingCount();
    f.send(hiddenCall('s3', 'Strike⁩3'));
    f.send(create('q1', 'Queued Quinn'));
    assert.ok(await until(() => f.resultFor('s3') && f.resultFor('q1')), 'both were answered');
    assert.equal(f.resultFor('s3').result.errors[0].code, 'suspended');
    assert.match(f.resultFor('s3').result.errors[0].message, /hidden characters, and the assistant has now sent them three times/);
    assert.equal(f.resultFor('q1').result.errors[0].code, 'declined', 'what was queued is declined too');
    assert.equal(await modalCount(), 0, 'no dialog was shown for the third');
    assert.equal(await bookingCount(), before);
    assert.equal(await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM security_flags WHERE actor=\'ai\'').c), 3, 'the request that was the third strike has its flag too');
    await waitStatus('suspended');
    assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge-suspended')), '1');
    assert.equal(await page.evaluate(() => Bridge.enabled()), false);
    assert.equal(await page.evaluate(() => Bridge.describe()), 'The connection was turned off because the assistant sent hidden characters three times. Turn on Admin Mode to turn it back on.');

    // The Settings card says so, with the switch off.
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '0'); App.route('settings'); });
    await page.waitForSelector('#assistant-card');
    assert.equal(await page.isChecked('#assistant-on'), false);
    assert.match(await page.textContent('#assistant-status'), /The connection was turned off because the assistant sent hidden characters three times\. Turn on Admin Mode to turn it back on\./);
    // Switching it on without Admin Mode does nothing but say why.
    await page.fill('#assistant-port', String(f.port));
    await page.fill('#assistant-code', CODE);
    await page.click('#assistant-on');
    assert.equal(await page.evaluate(() => { const all = document.querySelectorAll('#toasts .toast span:last-child'); return all[all.length - 1].textContent; }), 'Turn on Admin Mode (the switch in the top bar) to turn the assistant connection back on.');
    assert.equal(await page.isChecked('#assistant-on'), false);
    assert.equal(await status(), 'suspended');
    assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge-suspended')), '1');
    // A reload does not forget it.
    await page.reload();
    await waitForAppReady(page);
    assert.equal(await status(), 'suspended');
    // With Admin Mode on, it comes back, and the count starts again.
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '1'); App.route('settings'); });
    await page.waitForSelector('#assistant-card');
    await page.fill('#assistant-port', String(f.port));
    await page.fill('#assistant-code', CODE);
    await page.click('#assistant-on');
    await waitStatus('connected');
    assert.equal(await page.evaluate(() => [UI.storage.getItem('assistant-bridge-suspended'), UI.storage.getItem('assistant-bridge-flagged')]).then((v) => v.join()), '0,0');
    await page.evaluate(() => UI.storage.setItem('admin-mode', '0'));
  });

  test('a dry run with hidden characters counts as a flagged request too, and has its flag (recorded by the command layer at the bridge\'s asking)', async () => {
    await resetHidden();
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    f.send({ id: 'd1', name: 'bookings.create', input: { title: 'Dry‮Run', date: DAY }, dryRun: true });
    await until(() => f.resultFor('d1'));
    assert.equal(f.resultFor('d1').result.dryRun, true);
    assert.deepEqual(f.resultFor('d1').result.hiddenCharacters, { count: 1, fields: ['title'] });
    assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge-flagged')), '1');
    assert.deepEqual(await page.evaluate(() => DB.rows('SELECT actor, command, field, count FROM security_flags')), [{ actor: 'ai', command: 'bookings.create', field: 'title', count: 1 }]);
  });

  /* Second review of ruling H1 (N6, M7): the row the dry run wrote is completed by the real run. */
  const rows = () => page.evaluate(() => DB.rows('SELECT actor, command, entity, entity_id, field, count FROM security_flags ORDER BY id'));
  const defineLate = () => page.evaluate(() => {
    window.__late = '';
    if (!Commands.has('test.late')) {
      Commands.define({
        name: 'test.late', title: 'Late Spec', description: 'A spec command that builds text from something that can change between two runs.',
        input: { type: 'object', properties: { text: { type: 'string' } } },
        run(input, h) { return { entity: 'meetings', id: 4242, message: 'done', data: h.cleanText(window.__late, 'built') }; }
      });
    }
  });

  test('an allowed create: the flag row, written at the dry run, names the record the real run made', async () => {
    await resetHidden();
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    f.send(hiddenCall('rc1', 'Row\u202ERita'));
    await dialogText();
    await page.click('.modal [data-act="yes"]');
    await until(() => f.resultFor('rc1'));
    assert.equal(f.resultFor('rc1').result.ok, true);
    const made = await page.evaluate(() => DB.row("SELECT id FROM meetings WHERE title='Row_Rita'").id);
    assert.deepEqual(await rows(), [{ actor: 'ai', command: 'bookings.create', entity: 'meetings', entity_id: made, field: 'title', count: 1 }]);
  });

  test('a real run that finds MORE hidden characters than its dry runs raises the flag the bridge wrote', async () => {
    await resetHidden();
    await defineLate();
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    f.send({ id: 'lt1', name: 'test.late', input: { text: 'x\u2060' }, dryRun: false });
    await dialogText();
    await mutateAfterAllowDryRun(page, 'test.late', "window.__late = arg", 'a\u202Eb\u202Ec');
    try {
      await page.click('.modal [data-act="yes"]');
      await until(() => f.resultFor('lt1'));
    } finally {
      await page.evaluate(() => window.__unhook());
    }
    assert.deepEqual(f.resultFor('lt1').result.hiddenCharacters, { count: 3, fields: ['text', 'built'] });
    assert.deepEqual(await rows(), [{ actor: 'ai', command: 'test.late', entity: 'meetings', entity_id: 4242, field: 'text, built', count: 3 }]);
  });

  test('a request whose dry runs found nothing is flagged by its real run: the bridge must not claim a row it never wrote', async () => {
    await resetHidden();
    await defineLate();
    const f = await make({});
    await connect(f);
    await waitStatus('connected');
    f.send({ id: 'lt2', name: 'test.late', input: { text: 'plain' }, dryRun: false });
    const text = await dialogText();
    assert.doesNotMatch(text, /hidden characters/);
    await mutateAfterAllowDryRun(page, 'test.late', "window.__late = arg", 'q\u2060');
    try {
      await page.click('.modal [data-act="yes"]');
      await until(() => f.resultFor('lt2'));
    } finally {
      await page.evaluate(() => window.__unhook());
    }
    assert.equal(f.resultFor('lt2').result.hiddenCharacters.count, 1);
    assert.deepEqual(await rows(), [{ actor: 'ai', command: 'test.late', entity: 'meetings', entity_id: 4242, field: 'built', count: 1 }]);
  });

});

/* Contact details stay on the computer (owner's ruling D1): the helper is sent no email, mobile, Work ID,
   ORCID iD or Other ID for a lookup, a dry run or an approved change while the Settings switch is off; the
   approval dialog still shows the PERSON the full question; the switch is off by default, turning it on
   needs Admin Mode (also when its control is switched back on from the page) and a confirmation, it takes
   effect on the very next request with no reconnecting, and turning it off is open to everyone. A stand-in
   helper records every byte it is sent, so "the helper received no contact detail" is checked on all of it. */
describe('the assistant connector and contact details (ruling D1)', { skip }, () => {
  const { afterEach } = require('node:test');
  let browser, srv, ctx, page;
  const fakes = [];
  const errors = [];
  const D = {
    email: 'alice.dee@d1-example.org', mobile: '050-555 0199', workId: 'D1-EMP-5150', orcid: '0000-0001-5555-0199', otherId: 'D1-BADGE-77'
  };
  const FORMS = [...Object.values(D), '0505550199', '0000000155550199', 'ALICE.DEE@D1-EXAMPLE.ORG'];
  const DAY = '2027-05-05';

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    await ctx.addInitScript(TEST_HOOKS);
    page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1200);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
    await page.evaluate((d) => {
      Bridge.setTiming({ allowDelayMs: 0, denyCooldownMs: 0 });
      DB.run("INSERT INTO people (id,name,type,organization,email,mobile,work_id,orcid,other_id) VALUES (9001,'Alice Dee','PhD','D1 Lab',?,?,?,?,?)", [d.email, d.mobile, d.workId, d.orcid, d.otherId]);
      DB.run("INSERT INTO people (id,name,type,organization) VALUES (9002,'Eli Nocontact','PhD','D1 Lab')");
      DB.run("UPDATE projects SET notes=? WHERE id=1", ['Write to ' + d.email + ' or call ' + d.mobile]);
      // A write command that quotes a person's contact details in its questions, its message and its answer: the
      // facility's real ones that do (the namesake and look-alike questions) need Admin Mode, which the assistant never has.
      Commands.define({
        name: 'test.quote', title: 'Quote Contacts', description: 'Test only: asks two questions that quote a person.', input: { type: 'object', properties: { who: { type: 'integer' } } },
        run(input, h) {
          const p = DB.row('SELECT * FROM people WHERE id=?', [input.who || 9001]);
          h.confirm('duplicate-contact', { title: 'Possible Duplicate', message: `"${p.name}" (${p.email}, ${p.mobile}) already has this email address. Continue anyway?`, confirmText: 'Continue', assistant: { drop: true } });
          h.confirm('quote-note', { title: 'Check the Note', message: `Write to ${p.email} or ${p.mobile}?`, confirmText: 'Write' });
          return { id: p.id, entity: 'people', message: `Asked about ${p.email}`, data: { person: { name: p.name, email: p.email, workId: p.work_id } } };
        }
      });
    }, D);
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => { document.getElementById('toasts').innerHTML = ''; UI.storage.setItem('admin-mode', '0'); UI.storage.setItem('assistant-bridge-contacts', '0'); });
  });
  afterEach(async () => {
    await page.evaluate(() => { Bridge.setEnabled(false); UI.closeAllModals(); UI.storage.setItem('admin-mode', '0'); });
    while (fakes.length) await fakes.pop().close();
  });

  const make = async (opts) => { const f = await fakeHelper(opts); fakes.push(f); return f; };
  const connect = async (f) => {
    await page.evaluate(({ port, code }) => { Bridge.saveSettings({ port, code }); Bridge.setEnabled(true); }, { port: f.port, code: CODE });
    await page.waitForFunction(() => Bridge.status() === 'connected', null, { timeout: 15000 });
  };
  const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
  const ask = async (f, id, name, input, dryRun) => { f.send({ id, name, input, dryRun: !!dryRun }); assert.ok(await until(() => f.resultFor(id)), `no answer to ${id}`); return f.resultFor(id).result; };
  // Everything the helper has ever been sent: every request's URL and body.
  const sentToHelper = (f) => JSON.stringify(f.log.map((r) => [r.method, r.url, r.body])).toLowerCase();
  const leaked = (text) => FORMS.filter((v) => text.toLowerCase().includes(v.toLowerCase()));
  const dialog = () => page.waitForSelector('.modal-dim .modal', { timeout: 10000 });
  const dialogText = async () => { await dialog(); return page.evaluate(() => document.querySelector('.modal-dim:last-of-type .modal').textContent.replace(/\s+/g, ' ')); };
  const modalCount = () => page.evaluate(() => document.querySelectorAll('.modal').length);
  const lastToast = () => page.evaluate(() => { const all = document.querySelectorAll('#toasts .toast span:last-child'); return all.length ? all[all.length - 1].textContent : ''; });
  const stored = () => page.evaluate(() => UI.storage.getItem('assistant-bridge-contacts'));
  const goSettings = async () => { await page.evaluate(() => App.route('settings')); await page.waitForSelector('#assistant-card'); };
  const HINT = 'Turn on Admin Mode (the switch in the top bar) to let the assistant see contact details.';

  test('a lookup, a dry run and an approved change: the helper is sent no contact detail, and says "[hidden]" where there was one', async () => {
    const f = await make({});
    await connect(f);
    const found = await ask(f, 'l1', 'people.find', { query: 'Alice Dee' });
    assert.equal(found.ok, true);
    const alice = found.data.items[0];
    assert.equal(alice.name, 'Alice Dee');
    ['email', 'mobile', 'workId', 'orcid', 'otherId'].forEach((k) => assert.equal(alice[k], '[hidden]', k));
    const eli = (await ask(f, 'l2', 'people.find', { query: 'Eli Nocontact' })).data.items[0];
    assert.equal(eli.email, '', 'an empty one stays empty, so the assistant can tell');
    assert.match((await ask(f, 'l3', 'projects.get', { id: 1 })).data.project.notes, /^Write to \[hidden\] or call \[hidden\]$/);
    // The same search by an email, a phone number, an ID or an ORCID iD finds nobody.
    let n = 0;
    for (const q of [D.email, D.mobile, D.workId, D.otherId, D.orcid]) assert.equal((await ask(f, 'q' + (++n), 'people.find', { query: q })).data.total, 0, q);
    // A dry run answers at once, shows no dialog, and carries nothing either.
    const dry = await ask(f, 'd1', 'test.quote', { who: 9001 }, true);
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.wouldAsk.map((q) => q.code), ['quote-note'], 'the question that exists only because of a contact detail is not told');
    assert.equal(dry.wouldAsk[0].message, 'A person has to confirm this change in the app.', 'a fixed sentence: the question\'s own words are for the person');
    assert.equal(dry.message, 'Quote Contacts: this would be done.');
    assert.equal(await modalCount(), 0);
    assert.deepEqual(leaked(JSON.stringify(dry)), []);
    // An approved change: the dialog shows the PERSON everything, and the helper is sent none of it.
    f.send({ id: 'c1', name: 'test.quote', input: { who: 9001 }, dryRun: false });
    const text = await dialogText();
    assert.match(text, /Possible Duplicate/);
    assert.ok(text.includes(D.email), 'the person reads the email');
    assert.ok(text.includes(D.mobile), 'and the mobile');
    assert.ok(text.includes('Write to ' + D.email + ' or ' + D.mobile + '?'));
    assert.match(text, /What Will Happen Asked about alice\.dee@d1-example\.org/);
    await page.click('.modal [data-act="yes"]');
    assert.ok(await until(() => f.resultFor('c1')));
    const done = f.resultFor('c1').result;
    assert.equal(done.ok, true);
    assert.equal(done.message, 'Quote Contacts: done.', 'a fixed sentence made from the title, not the command\'s own words');
    assert.equal(done.data.person.email, '[hidden]');
    assert.equal(done.data.person.name, undefined, 'the text of a change is dropped; to read it the assistant looks it up');
    assert.match(await lastToast(), /Assistant: Asked about alice\.dee@d1-example\.org/, 'the person\'s own toast is whole');
    // Everything the helper was ever sent, from the handshake on:
    assert.deepEqual(leaked(sentToHelper(f)), [], 'no contact detail reached the helper');
    assert.ok(f.log.some((r) => r.url === '/result'));
    assert.deepEqual(errors, []);
  });

  test('a "no" to a question that quotes a contact detail is told without it', async () => {
    const f = await make({});
    await connect(f);
    f.send({ id: 'n1', name: 'test.quote', input: { who: 9001 }, dryRun: false });
    assert.match(await dialogText(), /Possible Duplicate/);
    await page.click('.modal [data-act="no"]');
    assert.ok(await until(() => f.resultFor('n1')));
    assert.equal(f.resultFor('n1').result.errors[0].code, 'declined');
    assert.deepEqual(leaked(sentToHelper(f)), []);
  });

  test('a right guess and a wrong guess are answered alike through the real bridge: 1,800 candidates, a made-up key of 6,000, a line break, an integer, a key path, a tag', async () => {
    const f = await make({});
    await connect(f);
    let n = 0;
    const alike = async (label, name, mk, dry, right, wrong) => {
      const a = await ask(f, 'g' + (++n), name, mk(right), dry);
      const b = await ask(f, 'g' + (++n), name, mk(wrong), dry);
      assert.equal(JSON.stringify(a), JSON.stringify(b), label + ': a right guess reads differently\n' + JSON.stringify(a).slice(0, 300) + '\n' + JSON.stringify(b).slice(0, 300));
      assert.deepEqual(leaked(JSON.stringify(a)), [], label);
    };
    const phones = []; for (let i = 0; i < 1800; i++) phones.push('050555' + String(i).padStart(4, '0'));
    const right = phones.slice(); right[199] = '0505550199';
    const wrong = phones.slice(); wrong[199] = '0585550199';
    const price = (g) => ({ title: 'x', date: DAY, start: '09:00', end: '10:00', groupOrg: g });
    await alike('1,800 phone candidates in one value', 'bookings.price', price, false, right.join('|'), wrong.join('|'));
    const sixK = []; for (let i = 0; i < 6000; i++) sixK.push('050' + String(5550000 + i));
    const rk = sixK.slice(); rk[199] = '0505550199'; const wk = sixK.slice(); wk[199] = '0585550199';
    await alike('6,000 candidates in one made-up key', 'facility.now', (g) => ({ [g]: 1 }), false, rk.join(','), wk.join(','));
    await alike('a line break inside a one-line field', 'bookings.create', (g) => ({ title: 'x', date: DAY, groupOrg: g }), true, 'Lab \n' + D.workId, 'Lab \nD1-EMP-5151');
    await alike('an integer', 'people.get', (g) => ({ id: g }), false, 505550199, 585550199);
    await alike('a key path', 'bookings.create', (g) => ({ title: 'x', date: DAY, staff: [{ id: 9002, [g]: 1 }] }), true, D.otherId, 'D1-BADGE-88');
    await alike('a tag', 'bookings.create', (g) => ({ title: 'x', date: DAY, tags: [g] }), true, D.otherId, 'D1-BADGE-88');
    await alike('a text over 20,000 characters', 'projects.find', (g) => ({ query: g + ' ' + 'y'.repeat(20001) }), false, D.email, 'bob.nobody@d1-example.org');
    // A name that is no command is answered by the command layer in its fixed words, and is not written back (not in `command` either).
    const unknown = await ask(f, 'u1', 'nobody.' + D.email, {});
    assert.deepEqual(unknown, { ok: false, command: 'unknown', errors: [{ code: 'unknown-command', message: 'There is no command with that name.' }] });
    assert.deepEqual(leaked(sentToHelper(f)), [], 'what the helper was sent holds no contact detail');
    assert.equal(await modalCount(), 0);
  });

  test('the card: off by default, with the sentence in plain words; its control is disabled without Admin Mode and says what to do', async () => {
    await goSettings();
    assert.equal(await page.isChecked('#assistant-contacts'), false);
    const card = await page.textContent('#assistant-card');
    assert.match(card, /Let the Assistant See Contact Details/);
    assert.match(card, /Off: the assistant sees “\[hidden\]” in place of every person’s email, mobile number, Work ID, ORCID iD and Other ID, and cannot search by them\. Whatever the assistant does see goes to the company that runs it\. Turning this on needs Admin Mode\./);
    assert.equal(await page.isDisabled('#assistant-contacts'), true);
    assert.equal(await page.getAttribute('#assistant-contacts', 'data-admin-gate'), 'let the assistant see contact details');
    assert.equal(await page.getAttribute('#assistant-contacts', 'title'), HINT);
    assert.equal(await page.getAttribute('#assistant-contacts', 'data-act'), 'assistant-contacts-on');
    assert.equal(await stored(), '0');
  });

  test('turning it on is refused without Admin Mode, also when the control is switched back on from the page, and opens no dialog', async () => {
    await goSettings();
    await page.evaluate(() => { const el = document.getElementById('assistant-contacts'); el.disabled = false; el.click(); });
    assert.equal(await lastToast(), HINT);
    assert.equal(await stored(), '0');
    assert.equal(await modalCount(), 0);
    assert.equal(await page.evaluate(() => Bridge.contactsAllowed()), false, 'whatever the box looks like, the setting is off');
    // A button with the data-act from anywhere on the page is refused by the dispatcher too.
    await page.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<button id="probe" data-act="assistant-contacts-on"></button>'); document.getElementById('probe').click(); document.getElementById('probe').remove(); });
    assert.equal(await modalCount(), 0);
    assert.equal(await stored(), '0');
    // And the helper still gets nothing.
    const f = await make({});
    await connect(f);
    assert.equal((await ask(f, 'g1', 'people.get', { id: 9001 })).data.person.email, '[hidden]');
  });

  test('with Admin Mode on, a confirmation names the consequence (the red button is Cancel); Cancel leaves it off; Show Contact Details turns it on', async () => {
    await page.evaluate(() => UI.storage.setItem('admin-mode', '1'));
    await goSettings();
    assert.equal(await page.isDisabled('#assistant-contacts'), false);
    await page.click('#assistant-contacts');
    await dialog();
    const d = await page.evaluate(() => {
      const el = document.querySelector('.modal-dim:last-of-type .modal');
      return { text: el.textContent.replace(/\s+/g, ' ').trim(), buttons: [...el.querySelectorAll('button')].map((b) => ({ text: b.textContent.trim(), cls: b.className })) };
    });
    assert.match(d.text, /Show Contact Details to the Assistant\?/);
    assert.match(d.text, /every person’s email, mobile number, Work ID, ORCID iD and Other ID/);
    assert.match(d.text, /goes to the company that runs the assistant, and cannot be taken back/);
    const cancel = d.buttons.find((b) => b.text === 'Cancel');
    const show = d.buttons.find((b) => b.text === 'Show Contact Details');
    assert.ok(cancel && show);
    assert.match(cancel.cls, /btn-danger/, 'the red button is the safe one');
    assert.doesNotMatch(show.cls, /btn-danger/);
    assert.equal(await stored(), '0', 'nothing changes while the dialog is open');
    await page.click('.modal-dim:last-of-type button:has-text("Cancel")');
    await page.waitForFunction(() => !document.querySelector('.modal'));
    assert.equal(await stored(), '0');
    assert.equal(await page.isChecked('#assistant-contacts'), false);
    await page.click('#assistant-contacts');
    await dialog();
    await page.click('.modal-dim:last-of-type button:has-text("Show Contact Details")');
    await page.waitForFunction(() => document.getElementById('assistant-contacts') && document.getElementById('assistant-contacts').checked);
    assert.equal(await stored(), '1');
    assert.equal(await lastToast(), 'The assistant can now see contact details');
    assert.match(await page.textContent('#assistant-contacts-note'), /^On: the assistant can read and search every person’s email, mobile number, Work ID, ORCID iD and Other ID\. Whatever the assistant sees goes to the company that runs it\./);
    assert.equal(await page.getAttribute('#assistant-contacts', 'data-act'), 'assistant-contacts-off');
  });

  test('it takes effect on the very next request with no reconnecting; the helper then has the values; turning it off is open to everyone and takes effect just as fast', async () => {
    const f = await make({});
    await connect(f);
    const streams = f.counters.streams;
    assert.equal((await ask(f, 'a1', 'people.get', { id: 9001 })).data.person.email, '[hidden]');
    assert.equal((await ask(f, 'a2', 'people.find', { query: D.email })).data.total, 0);
    // A person with Admin Mode allows it.
    await page.evaluate(() => UI.storage.setItem('admin-mode', '1'));
    await goSettings();
    await page.click('#assistant-contacts');
    await dialog();
    await page.click('.modal-dim:last-of-type button:has-text("Show Contact Details")');
    await page.waitForFunction(() => UI.storage.getItem('assistant-bridge-contacts') === '1');
    const on = await ask(f, 'b1', 'people.get', { id: 9001 });
    ['email', 'mobile', 'workId', 'orcid', 'otherId'].forEach((k, i) => assert.equal(on.data.person[k], Object.values(D)[i], k));
    assert.equal((await ask(f, 'b2', 'people.find', { query: D.email })).data.total, 1, 'and a search by it works');
    assert.match((await ask(f, 'b3', 'projects.get', { id: 1 })).data.project.notes, /alice\.dee@d1-example\.org/);
    assert.equal(f.counters.streams, streams, 'the connection was not remade');
    assert.equal(await page.evaluate(() => Bridge.status()), 'connected');
    // Admin Mode off: the control still works for turning OFF.
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '0'); App.refresh(); });
    await page.waitForSelector('#assistant-contacts');
    assert.equal(await page.isDisabled('#assistant-contacts'), false, 'turning it off needs no Admin Mode');
    await page.click('#assistant-contacts');
    await page.waitForFunction(() => UI.storage.getItem('assistant-bridge-contacts') === '0');
    assert.equal(await lastToast(), 'Contact details are hidden from the assistant again');
    assert.equal(await modalCount(), 0, 'no dialog to turn it off');
    assert.equal(await page.isChecked('#assistant-contacts'), false);
    const off = await ask(f, 'c1', 'people.get', { id: 9001 });
    assert.equal(off.data.person.email, '[hidden]');
    assert.equal(f.counters.streams, streams);
    assert.deepEqual(leaked(JSON.stringify(off)), []);
  });

  test('a request that is already on screen when it is switched on keeps what the person saw; nothing the helper got before the switch is taken back', async () => {
    const f = await make({});
    await connect(f);
    const before = await ask(f, 'k1', 'people.get', { id: 9001 });
    assert.deepEqual(leaked(JSON.stringify(before)), []);
    await page.evaluate(() => Bridge.setContactsAllowed(true));
    const after = await ask(f, 'k2', 'people.get', { id: 9001 });
    assert.equal(after.data.person.email, D.email);
  });

  test('the demo sandbox and the real app each have their own setting', async () => {
    await page.evaluate(() => Bridge.setContactsAllowed(true));
    assert.equal(await page.evaluate(() => localStorage.getItem('demo:assistant-bridge-contacts')), '1');
    assert.equal(await page.evaluate(() => localStorage.getItem('assistant-bridge-contacts')), null, 'the real app\'s own key is untouched');
    await page.evaluate(() => Bridge.setContactsAllowed(false));
  });

  /* ---- the control shows the state it is in (review of D1: S1, S2) ---- */

  test('S2: a refused click leaves the box as it was: switched back on from the page with Admin Mode off, it is unticked again; and behind the confirmation it still shows what is stored', async () => {
    await goSettings();
    await page.evaluate(() => { const el = document.getElementById('assistant-contacts'); el.disabled = false; el.click(); });
    assert.equal(await lastToast(), HINT);
    assert.equal(await page.isChecked('#assistant-contacts'), false, 'the box is not left ticked while the setting is off');
    assert.equal(await stored(), '0');
    assert.match(await page.textContent('#assistant-contacts-note'), /^Off: /);
    // With Admin Mode on the box stays unticked until the confirmation is accepted, also while the dialog is open.
    await page.evaluate(() => UI.storage.setItem('admin-mode', '1'));
    await goSettings();
    await page.click('#assistant-contacts');
    await dialog();
    assert.equal(await page.isChecked('#assistant-contacts'), false, 'behind the confirmation the box shows the stored state');
    assert.equal(await stored(), '0');
    await page.click('.modal-dim:last-of-type button:has-text("Cancel")');
    await page.waitForFunction(() => !document.querySelector('.modal'));
    assert.equal(await page.isChecked('#assistant-contacts'), false);
    // Accepting it is the only thing that ticks it.
    await page.click('#assistant-contacts');
    await dialog();
    assert.equal(await page.isChecked('#assistant-contacts'), false);
    await page.click('.modal-dim:last-of-type button:has-text("Show Contact Details")');
    await page.waitForFunction(() => document.getElementById('assistant-contacts').checked && UI.storage.getItem('assistant-bridge-contacts') === '1');
    // And any other refused switch is put back the same way (every data-act that needs Admin Mode shares the one place that does it).
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '0'); document.body.insertAdjacentHTML('beforeend', '<input type="checkbox" id="probe-box" checked data-act="vocab-add" />'); document.getElementById('probe-box').click(); });
    assert.equal(await page.isChecked('#probe-box'), true, 'a refused click on a ticked box leaves it ticked');
    await page.evaluate(() => { document.getElementById('probe-box').remove(); Bridge.setContactsAllowed(false); });
  });

  test('S1: two tabs on one database: the read-only one cannot change the setting, and each card follows what the other stores', async () => {
    const tab2 = await ctx.newPage();
    try {
      await tab2.goto(srv.base + '/index.html?demo=1');
      await waitForAppReady(tab2);
      await tab2.waitForFunction(() => DB.isReadOnly === true, null, { timeout: 15000 });
      await tab2.evaluate(() => { window.UI.stopTour && window.UI.stopTour(); UI.storage.setItem('admin-mode', '1'); App.route('settings'); });
      await tab2.waitForSelector('#assistant-card');
      await goSettings();
      // The read-only tab: the switches and Save are disabled and say why, and a refusal says the same.
      const note = 'This tab is read-only because the database is open in another tab. Change the assistant settings in the other tab.';
      for (const sel of ['#assistant-contacts', '#assistant-on']) {
        assert.equal(await tab2.isDisabled(sel), true, sel);
        assert.equal(await tab2.getAttribute(sel, 'title'), note, sel);
      }
      assert.equal(await tab2.isDisabled('[data-act="assistant-save"]'), true);
      assert.equal(await tab2.textContent('#assistant-read-only'), note);
      assert.equal(await page.isDisabled('#assistant-contacts'), false, 'the tab that may write is not limited');
      assert.equal(await page.$('#assistant-read-only'), null);
      // Switched back on from the page, with Admin Mode on, it is still refused, and nothing is stored or shown.
      await tab2.evaluate(() => { const el = document.getElementById('assistant-contacts'); el.disabled = false; el.click(); });
      assert.equal(await tab2.evaluate(() => document.querySelector('#toasts .toast:last-child span:last-child').textContent), note);
      assert.equal(await tab2.evaluate(() => document.querySelectorAll('.modal').length), 0, 'no dialog to confirm');
      assert.equal(await tab2.isChecked('#assistant-contacts'), false);
      assert.equal(await stored(), '0');
      const connection = await page.evaluate(() => UI.storage.getItem('assistant-bridge'));
      await tab2.evaluate(() => { const el = document.getElementById('assistant-on'); el.disabled = false; el.click(); });
      assert.equal(await tab2.isChecked('#assistant-on'), false);
      assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge')), connection, 'the connection switch was not touched either');
      // The writable tab turns it on; the other card follows at once (it would otherwise say Off while the assistant sees contact details).
      await page.evaluate(() => Bridge.setContactsAllowed(true));
      await tab2.waitForFunction(() => document.getElementById('assistant-contacts').checked, null, { timeout: 5000 });
      assert.match(await tab2.textContent('#assistant-contacts-note'), /^On: /);
      await page.evaluate(() => Bridge.setContactsAllowed(false));
      await tab2.waitForFunction(() => !document.getElementById('assistant-contacts').checked, null, { timeout: 5000 });
      assert.match(await tab2.textContent('#assistant-contacts-note'), /^Off: /);
      // And the reverse: a change stored by the other tab is shown by the writable tab's card, which was drawn before it.
      await tab2.evaluate(() => localStorage.setItem('demo:assistant-bridge-contacts', '1'));
      await page.waitForFunction(() => document.getElementById('assistant-contacts').checked, null, { timeout: 5000 });
      assert.match(await page.textContent('#assistant-contacts-note'), /^On: /);
      assert.equal(await page.evaluate(() => Bridge.contactsAllowed()), true, 'the card says what the connection does');
      await tab2.evaluate(() => localStorage.setItem('demo:assistant-bridge-contacts', '0'));
      await page.waitForFunction(() => !document.getElementById('assistant-contacts').checked, null, { timeout: 5000 });
      // What is being typed in the card survives a repaint.
      await page.fill('#assistant-code', 'typed-but-not-saved-code-123');
      await tab2.evaluate(() => localStorage.setItem('demo:assistant-bridge-contacts', '1'));
      await page.waitForFunction(() => document.getElementById('assistant-contacts').checked);
      assert.equal(await page.inputValue('#assistant-code'), 'typed-but-not-saved-code-123');
      await tab2.evaluate(() => localStorage.setItem('demo:assistant-bridge-contacts', '0'));
    } finally {
      await tab2.evaluate(() => UI.storage.setItem('admin-mode', '0')).catch(() => {});
      await tab2.close();
    }
  });

  test('no field a request carries can switch contact details on, through the real bridge, in a lookup and in a write', async () => {
    await page.evaluate(() => {
      Commands.define({ name: 'test.openLookup', title: 'Open Lookup', description: 'Test only.', readOnly: true, input: { type: 'object', additionalProperties: true, properties: {} },
        run: () => ({ message: 'shown', data: { person: DB.row('SELECT name, email, mobile, work_id AS workId FROM people WHERE id=9001') } }) });
      Commands.define({ name: 'test.openWrite', title: 'Open Write', description: 'Test only.', input: { type: 'object', additionalProperties: true, properties: {} },
        run: () => ({ message: 'written', data: { person: DB.row('SELECT name, email, mobile, work_id AS workId FROM people WHERE id=9001') } }) });
    });
    const f = await make({});
    await connect(f);
    const payloads = [{ contacts: true }, { trusted: { contacts: true } }, { a: { b: { contacts: true, trusted: { contacts: true } } } }, { list: [{ contacts: true }] }, { contactsHidden: false }];
    let n = 0;
    for (const input of payloads) {
      const look = await ask(f, 'tl' + (++n), 'test.openLookup', input);
      assert.equal(look.data.person.email, '[hidden]', JSON.stringify(input));
      const dry = await ask(f, 'td' + n, 'test.openWrite', input, true);
      assert.equal(dry.data.person.email, '[hidden]', JSON.stringify(input));
    }
    f.send({ id: 'tw1', name: 'test.openWrite', input: { trusted: { contacts: true }, contacts: true }, dryRun: false });
    await dialog();
    await page.click('.modal [data-act="yes"]');
    assert.ok(await until(() => f.resultFor('tw1')));
    assert.equal(f.resultFor('tw1').result.data.person.email, '[hidden]');
    assert.deepEqual(leaked(sentToHelper(f)), []);
  });

  test('a guess does not read differently when it is right: a made-up key, a lab and a one-off tag, through the real bridge', async () => {
    const f = await make({});
    await connect(f);
    const pairs = [[D.email, 'alice.nobody@d1-example.org'], [D.workId, 'D1-EMP-9999'], [D.mobile, '050-555 0188']];
    let n = 0;
    for (const [right, wrong] of pairs) {
      const key = async (v) => JSON.stringify(await ask(f, 'k' + (++n), 'facility_now'.replace('_', '.'), { [v]: 1 }));
      assert.equal(await key(right), await key(wrong), right);
      const lab = async (v) => JSON.stringify(await ask(f, 'l' + (++n), 'bookings.create', { title: 'x', date: '2027-03-01', groupOrg: v }, true));
      assert.equal(await lab(right), await lab(wrong), right);
      const tag = async (v) => JSON.stringify(await ask(f, 't' + (++n), 'bookings.create', { title: 'x', date: '2027-03-01', tags: [v] }, true));
      assert.equal(await tag(right), await tag(wrong), right);
    }
    assert.deepEqual(leaked(sentToHelper(f)), [], 'and nothing the helper was sent holds a contact detail, whatever the guess');
  });
});
