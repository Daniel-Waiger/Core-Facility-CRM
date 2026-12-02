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

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const readline = require('node:readline');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

const SERVER = path.join(__dirname, '..', '..', 'connector', 'server.js');
const CODE = 'browser-test-code';

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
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
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
    if (helper) helper.stop();
  });

  beforeEach(() => { errors.length = 0; });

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
        rows: [...el.querySelectorAll('.ar-row')].map((r) => [r.querySelector('.ar-k').textContent, r.querySelector('.ar-v').textContent]),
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

  test('turning it on with no pairing code, or a bad port, is refused and nothing connects', async () => {
    await goSettings();
    await page.fill('#assistant-port', String(helper.port));
    await page.fill('#assistant-code', '');
    await page.click('#assistant-on');
    assert.equal(await lastToast(), 'Enter the pairing code the helper shows.');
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
    assert.match(await page.textContent('#assistant-status'), /did not accept the pairing code/);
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
    assert.deepEqual(d.buttons, ['Deny', 'Allow']);
    assert.match(d.denyClass, /btn-secondary/);
    assert.match(d.allowClass, /btn-primary/);
    // What was asked: each field and its value; the title reads as typed, not as markup, and not double-escaped.
    const asked = Object.fromEntries(d.rows);
    assert.equal(asked.title, name);
    assert.equal(asked.date, DAY);
    assert.equal(asked.note.length, 301, 'long text is clipped to 300 characters and an ellipsis');
    assert.ok(asked.note.endsWith('…'));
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
      await page.evaluate(({ port }) => { Bridge.saveSettings({ port, code: 'browser-test-code' }); Bridge.start(); }, { port: quick.port });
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
      await page.evaluate(({ port }) => { Bridge.saveSettings({ port, code: 'browser-test-code' }); Bridge.start(); }, { port: helper.port });
      await waitStatus('connected');
    }
  });

  test('a second tab taking the connection tells the first (status "replaced") instead of trading it back and forth', async () => {
    // Another browser tab (a different origin here, as a real second app origin would be) connects with the code.
    const res = await page.evaluate(async ({ port }) => {
      const ctl = new AbortController();
      const r = await fetch(`http://127.0.0.1:${port}/events?token=browser-test-code`, { signal: ctl.signal });
      window.__takeover = ctl;
      return r.status;
    }, { port: helper.port });
    assert.equal(res, 200);
    await waitStatus('replaced');
    assert.match(await page.evaluate(() => Bridge.describe()), /Another browser tab took over/);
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
