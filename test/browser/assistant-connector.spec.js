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
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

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
   (a man in the middle); `plain` answers like some other web server that sends no permission headers. */
async function fakeHelper({ code = CODE, hostile = false, relayTo = null, plain = false, eventsStatus = 200 } = {}) {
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
        res.end(JSON.stringify({ app: APP_ID, version: '1', proof: hmac(code, 'cft-helper-v1|' + port + '|' + u.searchParams.get('nonce')), challenge }));
        return;
      }
      if (u.pathname === '/events') {
        const given = (/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1] || '';
        const m = /^([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(given);
        const good = hostile || (m && challenges.has(m[1]) && m[2] === hmac(code, 'cft-tab-v1|' + port + '|' + m[1]));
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
        if (!hostile && given !== sessionBearer) { res.writeHead(401, cors); res.end(); return; }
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

// The pauses a person meets (a 1 s Allow delay, a 3 s cool-down after a Deny) would make this file
// slow, so most tests shorten them; the tests about those pauses put the real values back.
const fastTiming = (pg) => pg.evaluate(() => { Bridge.timing.allowDelayMs = 0; Bridge.timing.denyCooldownMs = 0; });

describe('the assistant connector', { skip }, () => {
  let browser, srv, ctx, page, helper;
  const errors = [];

  before(async () => {
    srv = await startServer();
    helper = await startHelper();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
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
    assert.deepEqual(log, { actor: 'ai', command: 'bookings.create', entity_id: b.id, summary: 'Booking saved' });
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

  test('a question the dialog did not show (the record changed meanwhile) is asked in its own dialog', async () => {
    // Cancelling an empty note asks to delete it...
    const id = await page.evaluate(() => { DB.run("INSERT INTO meetings (title, date) VALUES ('Shifty Sam', '2027-03-07')"); return DB.row("SELECT id FROM meetings WHERE title='Shifty Sam'").id; });
    const pending = helper.call('bookings_cancel', { id });
    const d = await approval();
    assert.equal(d.questions[0].title, 'Delete Booking');
    // ...then, while the person reads it, the booking gains an attendee: the real run asks something else.
    await page.evaluate((mid) => {
      DB.run("INSERT INTO people (name, type) VALUES ('Shift Guest', 'PhD')");
      DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?, last_insert_rowid())', [mid]);
    }, id);
    await page.click('.modal [data-act="yes"]');
    const second = await page.waitForSelector('.modal-dim .modal .head .t', { timeout: 10000 });
    const title = await second.textContent();
    assert.notEqual(title, 'Delete Booking', 'the question is the new one, not the one that was shown');
    await page.click('.modal [data-act="no"]');   // Keep Booking on the plain confirmation
    const r = await pending;
    assert.equal(r.body.errors[0].code, 'declined');
    assert.equal((await bookingRow('Shifty Sam')).is_cancelled, 0, 'declining the new question leaves the booking alone');
    await page.evaluate(() => { DB.run("DELETE FROM meeting_people WHERE meeting_id IN (SELECT id FROM meetings WHERE title='Shifty Sam')"); DB.run("DELETE FROM meetings WHERE title='Shifty Sam'"); DB.run("DELETE FROM people WHERE name='Shift Guest'"); });
  });

  test('a dryRun call shows no dialog and writes nothing, and says what it would do', async () => {
    const before = await bookingCount();
    const logBefore = (await logRows()).length;
    const r = await helper.call('bookings_create', { title: 'Dry Dora', date: DAY, dryRun: true });
    assert.equal(r.isError, false);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.dryRun, true);
    assert.match(r.body.message, /Booking saved/);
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
        assert.match(r.body.errors[0].message, /^Only Admin Mode can /, tool);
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
      assert.match(JSON.stringify(r.body.errors), new RegExp(field), field + ' is named in the refusal');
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
    const evil = '<i>x</i>"&';
    const id = await page.evaluate(() => { DB.run("INSERT INTO meetings (title, date) VALUES ('Quiet Quirk', '2027-03-11')"); return DB.row("SELECT id FROM meetings WHERE title='Quiet Quirk'").id; });
    const pending = helper.call('bookings_cancel', { id });
    await approval();
    await page.evaluate((name) => {
      DB.run('INSERT INTO people (name, type) VALUES (?, \'PhD\')', [name]);
      DB.run('INSERT INTO meeting_people (meeting_id, person_id) SELECT m.id, last_insert_rowid() FROM meetings m WHERE m.title=\'Quiet Quirk\'');
      DB.run("UPDATE meetings SET title = '<u>Quiet</u> Quirk' WHERE title='Quiet Quirk'");
    }, evil);
    await page.click('.modal [data-act="yes"]');
    await page.waitForSelector('.modal-dim .modal .head .t');
    const html = await page.evaluate(() => document.querySelector('.modal-dim:last-of-type .modal').innerHTML);
    assert.equal(await page.evaluate(() => document.querySelectorAll('.modal u, .modal i').length), 0);
    assert.ok(!html.includes('&amp;lt;') && !html.includes('&amp;amp;'), 'not escaped twice');
    await page.click('.modal [data-act="no"]');
    assert.equal((await pending).body.errors[0].code, 'declined');
    await page.evaluate(() => { DB.run("DELETE FROM meeting_people WHERE meeting_id IN (SELECT id FROM meetings WHERE title LIKE '%Quiet%Quirk')"); DB.run("DELETE FROM meetings WHERE title LIKE '%Quiet%Quirk'"); DB.run("DELETE FROM people WHERE name='<i>x</i>\"&'"); });
  });

  test('Allow does nothing for the first second: it is disabled, and a forced click is ignored', async () => {
    await page.evaluate(() => { Bridge.timing.allowDelayMs = 1000; });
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
    await page.evaluate(() => { Bridge.timing.denyCooldownMs = 3000; });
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
    await page.evaluate(() => { Bridge.timing.askTimeoutMs = 700; UI.openModal('<div class="head"><span class="modal-title">Still Mine</span></div><div class="body">x</div><div class="foot"><button class="btn" data-act="close">Close</button></div>'); });
    try {
      const before = await bookingCount();
      const r = await helper.call('bookings_create', { title: 'Timed Out Tom', date: DAY });
      assert.equal(r.body.errors[0].code, 'declined');
      await page.waitForFunction(() => !document.getElementById('ar-banner'), null, { timeout: 3000 });
      assert.equal(await modalCount(), 1, 'their dialog is still open');
      assert.equal(await bookingCount(), before);
    } finally {
      await page.evaluate(() => { Bridge.timing.askTimeoutMs = 290000; UI.closeAllModals(); });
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
    await page.evaluate((d) => { Object.assign(Bridge.timing, d, { allowDelayMs: 0, denyCooldownMs: 0 }); }, defaults);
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

  test('a helper that says it is locked out (429) reads "locked"; its refused body is let go', async () => {
    const f = await make({ eventsStatus: 429 });
    await connect(f);
    await waitStatus('locked');
    assert.match(await page.evaluate(() => Bridge.describe()), /refusing connections for a minute/);
    assert.ok(await until(() => f.counters.eventsClosed >= 1, 4000), 'the tab let go of the refused response');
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
    await page.evaluate(() => { Bridge.timing.askTimeoutMs = 800; });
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
    await page.evaluate(() => { Bridge.timing.backoffFirstMs = 300; });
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
    await page.evaluate(() => { Bridge.timing.replacedRetryMs = 700; });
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
    await page.evaluate(() => { Bridge.timing.backoffFirstMs = 300; });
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
});
