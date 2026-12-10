/* assistant-approval-edit.spec.js — Skip and Edit in the assistant's approval dialog (1.19.0). Real browser, real bridge, a stand-in helper written in
 * the test (it records every answer the tab sends it).
 *
 * What is proved here, through the real bridge and dialog:
 *   - Skip writes nothing, answers the assistant with ONE fixed sentence (code `skipped`) and touches neither the strike counter nor the suspension nor
 *     the connection; Deny keeps its own sentence; on a danger dialog Deny stays the red button and Skip is a plain one;
 *   - Edit turns the simple fields into boxes (prefilled with what was typed), Check Changes redraws the whole dialog from a dry run of what was typed,
 *     a refusal is shown in the dialog and the dialog stays open, Cancel Edit returns to the request, Allow is ignored for a moment after each redraw;
 *   - an edited request is saved as the PERSON's change (change history actor `ui`), by the person's hidden-character rule (a direction mark is kept
 *     and not flagged), and the assistant is told one fixed sentence and the record's id and none of what was typed;
 *   - an edited request that needs Admin Mode is refused while Admin Mode is off (at Check Changes, and again after Allow);
 *   - an Allow with no edit is exactly what it was (actor `ai`, the command's own answer).
 */
'use strict';

const { test: nodeTest, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, TEST_HOOKS, waitForAppReady } = require('./helpers/browser');
const { CODE, fakeHelper } = require('./helpers/assistant-helper');
const { SEED } = require('../unit/helpers/assistant-requests');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';
const test = (name, fn) => nodeTest(name, { timeout: 90000 }, fn);

const SKIP_SENTENCE = 'Skipped: the person read this suggestion and skipped it as not relevant. Nothing was changed. Do not ask for it again; continue with the rest.';
const EDITED_SENTENCE = 'Done by the person: they edited this request and saved it themselves, so what was stored may differ from what you sent. Look the record up to read what was saved, and do not send this request again.';

describe('Skip and Edit in the approval dialog (1.19.0)', { skip }, () => {
  let browser; let srv; let ctx; let page;
  const fakes = [];
  const errors = [];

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
    await page.evaluate(() => Bridge.setTiming({ allowDelayMs: 0, denyCooldownMs: 0 }));
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    errors.length = 0;
    await reseed();
    await page.evaluate(() => { document.getElementById('toasts').innerHTML = ''; UI.storage.setItem('admin-mode', '0'); UI.storage.setItem('assistant-bridge-admin', '0'); UI.storage.setItem('assistant-bridge-contacts', '0'); UI.storage.setItem('assistant-bridge-flagged', '0'); UI.storage.setItem('assistant-bridge-suspended', '0'); });
  });
  afterEach(async () => {
    await page.evaluate(() => { Bridge.setEnabled(false); UI.closeAllModals(); UI.storage.setItem('admin-mode', '0'); UI.storage.setItem('assistant-bridge-admin', '0'); Bridge.setTiming({ allowDelayMs: 0, denyCooldownMs: 0, askTimeoutMs: 290000 }); });
    while (fakes.length) await fakes.pop().close();
    assert.deepEqual(errors, [], 'no page error');
  });

  async function reseed() {
    await page.evaluate((sql) => {
      const tables = DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name).filter((t) => !['app_config', 'category_policies'].includes(t));
      DB.run('PRAGMA foreign_keys = OFF');
      tables.forEach((t) => DB.run('DELETE FROM ' + t));
      try { DB.run('DELETE FROM sqlite_sequence'); } catch (_) { /* nothing inserted yet */ }
      DB.run('PRAGMA foreign_keys = ON');
      sql.split(';').map((s) => s.trim()).filter(Boolean).forEach((s) => DB.run(s));
    }, SEED);
  }
  const dump = () => page.evaluate(() => DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name + '=' + JSON.stringify(DB.rows('SELECT * FROM ' + r.name))).join('\n'));
  const make = async (opts) => { const f = await fakeHelper(opts); fakes.push(f); return f; };
  const connect = async (f) => {
    await page.evaluate(({ port, code }) => { Bridge.saveSettings({ port, code }); Bridge.setEnabled(true); }, { port: f.port, code: CODE });
    await page.waitForFunction(() => Bridge.status() === 'connected', null, { timeout: 15000 });
  };
  const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 40)); } return false; };
  let seq = 0;
  const send = (f, name, input) => { const id = 'e' + (++seq); f.send({ id, name, input, dryRun: false }); return id; };
  const answer = async (f, id, ms) => { assert.ok(await until(() => f.resultFor(id), ms || 10000), 'no answer to ' + id); return f.resultFor(id).result; };
  const dialog = () => page.waitForSelector('.modal-dim .modal', { timeout: 10000 });
  const admin = (on) => page.evaluate((v) => UI.storage.setItem('admin-mode', v ? '1' : '0'), on);
  const grant = async () => { await page.evaluate(() => { Bridge.setAdminRequestsAllowed(true); UI.storage.setItem('admin-mode', '1'); }); };
  const row = (sql, params) => page.evaluate(({ sql, params }) => DB.row(sql, params || []), { sql, params });
  const lastLog = (command) => row('SELECT actor, command, entity_id FROM change_log WHERE command = ? ORDER BY id DESC LIMIT 1', [command]);
  const clickDialog = (act) => page.click('.modal [data-act="' + act + '"]');
  const view = () => page.evaluate(() => {
    const el = document.querySelector('.modal-dim:last-of-type .modal');
    return {
      text: el.textContent.replace(/\s+/g, ' ').trim(),
      title: el.querySelector('.modal-title').textContent.trim(),
      edited: !!el.querySelector('[data-ar="edited"]'),
      buttons: [...el.querySelectorAll('.foot button')].map((b) => ({ act: b.dataset.act, label: b.textContent.trim(), cls: b.className })),
      pairs: Object.fromEntries([...el.querySelectorAll('.ar-row')].map((r) => [r.querySelector('.ar-k').textContent, [...r.querySelectorAll('.ar-pair')].map((q) => [q.querySelector('.ar-tag').textContent, q.querySelector('.ar-pair-body').textContent])])),
      headings: [...el.querySelectorAll('.ar-heading')].map((h) => h.textContent)
    };
  });
  const box = (v, key, tag) => { const p = (v.pairs[key] || []).find((x) => x[0] === tag); return p ? p[1] : null; };
  const button = (v, act) => v.buttons.find((b) => b.act === act);
  const field = (key) => page.locator('.modal .ar-row', { has: page.locator('.ar-k', { hasText: new RegExp('^' + key + '$') }) }).locator('input, textarea, select');
  const editError = () => page.evaluate(() => { const e = document.querySelector('.modal [data-ar="edit-error"]'); return e && !e.hidden ? e.textContent : null; });
  const MS = { id: 1, name: 'Assistant Name' };       // milestones.update: open to everyone, one simple field

  describe('Skip', () => {
    test('it writes nothing, answers with the one fixed sentence, and touches neither the strike counter, the suspension nor the connection', async () => {
      const f = await make({}); await connect(f);
      await page.evaluate(() => UI.storage.setItem('assistant-bridge-flagged', '2'));
      const before = await dump();
      const id = send(f, 'milestones.update', MS);
      await dialog();
      const v = await view();
      assert.deepEqual(v.buttons.map((b) => b.label), ['Deny and Turn Off', 'Edit', 'Skip', 'Deny', 'Allow']);
      assert.ok(/btn-secondary/.test(button(v, 'skip').cls) && !/btn-danger|btn-primary/.test(button(v, 'skip').cls), 'Skip is a plain button');
      await clickDialog('skip');
      const res = await answer(f, id);
      assert.deepEqual(res, { ok: false, command: 'milestones.update', errors: [{ code: 'skipped', message: SKIP_SENTENCE }] });
      assert.ok(!JSON.stringify(res).includes('Assistant Name'), 'nothing of the request is repeated');
      assert.equal(await dump(), before, 'nothing was written, not even a change-history line');
      assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge-flagged')), '2', 'the strike counter is untouched');
      assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge-suspended')), '0');
      assert.equal(await page.evaluate(() => Bridge.status() + ' ' + Bridge.enabled()), 'connected true', 'the connection stays');
      assert.equal(await page.evaluate(() => document.querySelectorAll('.modal').length), 0);
    });

    test('Deny keeps its own sentence, and Skip is not offered on a lookup (there is no dialog)', async () => {
      const f = await make({}); await connect(f);
      const id = send(f, 'milestones.update', MS);
      await dialog();
      await clickDialog('no');
      const res = await answer(f, id);
      assert.equal(res.errors[0].code, 'declined');
      assert.equal(res.errors[0].message, 'The person did not allow this change.');
      const look = send(f, 'projects.find', {});
      const looked = await answer(f, look);
      assert.equal(looked.ok, true);
      assert.equal(await page.evaluate(() => document.querySelectorAll('.modal').length), 0, 'a lookup opens no dialog');
    });

    test('on a danger dialog Deny stays red and Skip is plain; Esc is still Deny', async () => {
      const f = await make({}); await connect(f);
      const id = send(f, 'milestones.delete', { id: 1 });
      await dialog();
      const v = await view();
      assert.ok(/btn-danger/.test(button(v, 'no').cls), 'Deny is red');
      assert.ok(!/btn-danger/.test(button(v, 'skip').cls), 'Skip is not');
      assert.ok(!button(v, 'edit-request'), 'a request with nothing to edit has no Edit');
      await page.keyboard.press('Escape');
      const res = await answer(f, id);
      assert.equal(res.errors[0].code, 'declined');
      assert.equal((await row('SELECT COUNT(*) AS n FROM milestones')).n, 1, 'nothing was deleted');
    });

    test('the next request waits after a Skip as it does after a Deny', async () => {
      const f = await make({}); await connect(f);
      await page.evaluate(() => Bridge.setTiming({ denyCooldownMs: 900 }));
      const first = send(f, 'milestones.update', MS);
      await dialog();
      await clickDialog('skip');
      await answer(f, first);
      const second = send(f, 'milestones.update', { id: 1, name: 'Second' });
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => document.querySelectorAll('.modal').length), 0, 'still cooling down');
      await dialog();
      await clickDialog('no');
      await answer(f, second);
    });
  });

  describe('Edit', () => {
    test('Edit shows the simple fields as boxes prefilled with what was typed; the id stays read-only with its note', async () => {
      const f = await make({}); await connect(f);
      send(f, 'milestones.update', MS);
      await dialog();
      await clickDialog('edit-request');
      assert.equal(await field('name').inputValue(), 'Assistant Name');
      const v = await view();
      assert.equal(v.title, 'Edit Assistant Request');
      assert.ok(v.text.includes('Change this in the app after saving.'));
      assert.deepEqual(v.buttons.map((b) => b.label), ['Cancel Edit', 'Check Changes']);
      assert.equal(await page.locator('.modal [data-ar-field]').count(), 1, 'only name is a box');
      await clickDialog('cancel-edit');
      await clickDialog('no');
    });

    test('Check Changes redraws the dialog from a dry run of the edited request; Allow saves it as the PERSON\'s change and the assistant gets one sentence and the id', async () => {
      const f = await make({}); await connect(f);
      const before = await dump();
      const id = send(f, 'milestones.update', MS);
      await dialog();
      assert.equal(box(await view(), 'name', 'Will Be'), 'Assistant Name', 'the first dialog is the request itself');
      await clickDialog('edit-request');
      await field('name').fill('Person Edited Name');
      await clickDialog('check-edit');
      await page.waitForSelector('.modal [data-ar="edited"]');
      const v = await view();
      assert.equal(v.title, 'Assistant Request');
      assert.equal(box(v, 'name', 'Will Be'), 'Person Edited Name');
      assert.equal(box(v, 'name', 'Now'), 'First Data');
      assert.deepEqual(v.buttons.map((b) => b.label), ['Deny and Turn Off', 'Cancel Edit', 'Edit', 'Deny', 'Allow']);
      assert.equal(await dump(), before, 'checking writes nothing');
      await clickDialog('yes');
      const res = await answer(f, id);
      assert.deepEqual(res, { ok: true, command: 'milestones.update', message: EDITED_SENTENCE, id: 1 });
      assert.ok(!JSON.stringify(res).includes('Person Edited Name') && !JSON.stringify(res).includes('Assistant Name'), 'no value, no message of the command');
      assert.equal((await row('SELECT name FROM milestones WHERE id = 1')).name, 'Person Edited Name');
      const log = await lastLog('milestones.update');
      assert.equal(log.actor, 'ui', 'the change history says the person made it');
      assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge-flagged')), '0');
    });

    test('a refusal is shown in the dialog, which stays open with the boxes as typed; fixing it and checking again works', async () => {
      const f = await make({}); await connect(f);
      const before = await dump();
      const id = send(f, 'milestones.update', MS);
      await dialog();
      await clickDialog('edit-request');
      await field('name').fill('');
      await clickDialog('check-edit');
      await page.waitForFunction(() => { const e = document.querySelector('.modal [data-ar="edit-error"]'); return e && !e.hidden && e.textContent.length > 0; });
      const msg = await editError();
      assert.match(msg, /required/i);
      assert.equal(await page.evaluate(() => document.querySelectorAll('.modal').length), 1, 'still one dialog');
      assert.equal(await field('name').inputValue(), '', 'the box is as typed');
      assert.equal(await dump(), before);
      await field('name').fill('Fixed Name');
      await clickDialog('check-edit');
      await page.waitForSelector('.modal [data-ar="edited"]');
      assert.equal(box(await view(), 'name', 'Will Be'), 'Fixed Name');
      await clickDialog('no');
      const res = await answer(f, id);
      assert.equal(res.errors[0].code, 'declined');
      assert.equal(await dump(), before);
    });

    test('Cancel Edit returns to the assistant\'s own request, and an Allow after it is the unedited path (actor ai, the command\'s own answer)', async () => {
      const f = await make({}); await connect(f);
      const id = send(f, 'milestones.update', MS);
      await dialog();
      await clickDialog('edit-request');
      await field('name').fill('Person Edited Name');
      await clickDialog('check-edit');
      await page.waitForSelector('.modal [data-ar="edited"]');
      await clickDialog('cancel-edit');
      await page.waitForFunction(() => !document.querySelector('.modal [data-ar="edited"]') && document.querySelector('.modal [data-act="skip"]'));
      const v = await view();
      assert.equal(box(v, 'name', 'Will Be'), 'Assistant Name');
      assert.ok(!v.text.includes('Person Edited Name'));
      await clickDialog('yes');
      const res = await answer(f, id);
      assert.equal(res.ok, true);
      assert.notEqual(res.message, EDITED_SENTENCE);
      assert.equal((await row('SELECT name FROM milestones WHERE id = 1')).name, 'Assistant Name');
      assert.equal((await lastLog('milestones.update')).actor, 'ai');
    });

    test('an unedited Allow is exactly what it was: actor ai and the command\'s own answer', async () => {
      const f = await make({}); await connect(f);
      const id = send(f, 'milestones.update', MS);
      await dialog();
      await clickDialog('yes');
      const res = await answer(f, id);
      assert.equal(res.ok, true);
      assert.equal(res.command, 'milestones.update');
      assert.ok(res.message && res.message !== EDITED_SENTENCE);
      assert.equal((await lastLog('milestones.update')).actor, 'ai');
    });

    test('a direction mark the person types is kept by the person\'s rule, is not flagged, and is no strike against the assistant', async () => {
      const f = await make({}); await connect(f);
      const flags = (await row('SELECT COUNT(*) AS n FROM security_flags')).n;
      const id = send(f, 'milestones.update', MS);
      await dialog();
      await clickDialog('edit-request');
      await field('name').fill('Noa\u200F Cohen');
      await clickDialog('check-edit');
      await page.waitForSelector('.modal [data-ar="edited"]');
      assert.ok(!(await view()).text.includes('hidden characters'), 'no hidden-characters line for a person\'s mark');
      await clickDialog('yes');
      const res = await answer(f, id);
      assert.equal(res.message, EDITED_SENTENCE);
      assert.equal((await row('SELECT name FROM milestones WHERE id = 1')).name, 'Noa\u200F Cohen');
      assert.equal((await row('SELECT COUNT(*) AS n FROM security_flags')).n, flags, 'no flag row');
      assert.equal(await page.evaluate(() => UI.storage.getItem('assistant-bridge-flagged')), '0', 'no strike');
    });

    test('a hidden character the assistant sent is shown as _ in its box, and a list it carries is not a box', async () => {
      const f = await make({}); await connect(f);
      send(f, 'milestones.update', { id: 1, name: 'Zero\u200Bwidth', ownerIds: [1] });
      await dialog();
      await clickDialog('edit-request');
      assert.equal(await field('name').inputValue(), 'Zero_width');
      assert.equal(await page.locator('.modal [data-ar-field]').count(), 1, 'ownerIds is read-only');
      assert.ok((await view()).text.includes('Change this in the app after saving.'));
      await clickDialog('cancel-edit');
      await clickDialog('no');
    });

    test('Allow ignores the person for a moment after Check Changes redraws the dialog', async () => {
      const f = await make({}); await connect(f);
      await page.evaluate(() => Bridge.setTiming({ allowDelayMs: 700 }));
      send(f, 'milestones.update', MS);
      await dialog();
      await page.waitForFunction(() => !document.querySelector('.modal [data-act="yes"]').disabled);
      await clickDialog('edit-request');
      await field('name').fill('Slow Edit');
      await clickDialog('check-edit');
      await page.waitForSelector('.modal [data-ar="edited"]');
      assert.equal(await page.evaluate(() => document.querySelector('.modal [data-act="yes"]').disabled), true, 'Allow is disabled right after the redraw');
      await page.waitForFunction(() => !document.querySelector('.modal [data-act="yes"]').disabled);
      await clickDialog('no');
    });

    test('a value in a box is escaped: markup typed by the assistant is text, not an element', async () => {
      const f = await make({}); await connect(f);
      send(f, 'milestones.update', { id: 1, name: '"><img src=x onerror="window.__pwned=1"><b>bold</b>' });
      await dialog();
      await clickDialog('edit-request');
      assert.equal(await field('name').inputValue(), '"><img src=x onerror="window.__pwned=1"><b>bold</b>');
      assert.equal(await page.locator('.modal img, .modal b').count(), 0);
      await clickDialog('check-edit');
      await page.waitForSelector('.modal [data-ar="edited"]');
      assert.equal(await page.locator('.modal img').count(), 0);
      assert.equal(await page.evaluate(() => window.__pwned), undefined);
      await clickDialog('no');
    });
  });

  describe('Review of 1.19.0', () => {
    test('a request whose text held hidden characters is not offered Edit, also when they came as an HTML entity in a booking note', async () => {
      for (const [cmd, input] of [['milestones.update', { id: 1, name: 'Abc\u202Edef' }], ['bookings.update', { id: 1, title: 'X', note: 'abc&rlm;def' }]]) {
        const f = await make({}); await connect(f);
        send(f, cmd, input);
        await dialog();
        const v = await view();
        assert.ok(!button(v, 'edit-request'), cmd + ': no Edit when the request held hidden characters');
        assert.ok(button(v, 'skip') && button(v, 'yes') && button(v, 'no'), cmd + ': Allow, Skip and Deny stay');
        await clickDialog('no');
        await page.waitForTimeout(3200);
      }
    });

    test('a text with line breaks gets a multi-line box, so an untouched field keeps its breaks', async () => {
      const f = await make({}); await connect(f);
      await grant();
      const id = send(f, 'outputs.update', { id: 1, title: 'T', authors: 'A One\nB Two' });
      await dialog();
      await clickDialog('edit-request');
      assert.equal(await field('authors').evaluate((el) => el.tagName), 'TEXTAREA');
      await field('title').fill('Edited Title');
      await clickDialog('check-edit');
      await page.waitForSelector('.modal [data-ar="edited"]');
      await clickDialog('yes');
      await answer(f, id);
      const r = await row('SELECT title, authors FROM project_outputs WHERE id = 1');
      assert.equal(r.title, 'Edited Title');
      assert.equal(r.authors, 'A One\nB Two');
    });
  });

  describe('Edit and Admin Mode', () => {
    const PERSON = { id: 4, note: 'assistant note' };       // people.update needs Admin Mode

    test('the edited dialog of a change that needs Admin Mode is a danger dialog: Deny stays red', async () => {
      const f = await make({}); await connect(f);
      await grant();
      send(f, 'people.update', PERSON);
      await dialog();
      let v = await view();
      assert.ok(/btn-danger/.test(button(v, 'no').cls));
      await clickDialog('edit-request');
      assert.equal(await field('note').evaluate((el) => el.tagName), 'TEXTAREA', 'a note is a larger box');
      await field('note').fill('person note');
      await clickDialog('check-edit');
      await page.waitForSelector('.modal [data-ar="edited"]');
      v = await view();
      assert.ok(/btn-danger/.test(button(v, 'no').cls), 'Deny is red');
      assert.ok(!/btn-danger/.test(button(v, 'yes').cls), 'Allow is not');
      assert.equal(box(v, 'note', 'Will Be'), 'person note');
      await clickDialog('no');
    });

    test('with Admin Mode on it is saved by the person: the person\'s Admin Mode applies, actor ui, one fixed answer', async () => {
      const f = await make({}); await connect(f);
      await grant();
      const id = send(f, 'people.update', PERSON);
      await dialog();
      await clickDialog('edit-request');
      await field('note').fill('person note');
      await clickDialog('check-edit');
      await page.waitForSelector('.modal [data-ar="edited"]');
      await clickDialog('yes');
      const res = await answer(f, id);
      assert.deepEqual(res, { ok: true, command: 'people.update', message: EDITED_SENTENCE, id: 4 });
      assert.equal((await row('SELECT note FROM people WHERE id = 4')).note, 'person note');
      assert.equal((await lastLog('people.update')).actor, 'ui');
    });

    test('an edit is refused at Check Changes while Admin Mode is off, with the command\'s own words; nothing is written', async () => {
      const f = await make({}); await connect(f);
      await grant();
      const before = await dump();
      const id = send(f, 'people.update', PERSON);
      await dialog();
      await clickDialog('edit-request');
      await admin(false);                                   // switched off while the person edits
      await field('note').fill('person note');
      await clickDialog('check-edit');
      await page.waitForFunction(() => { const e = document.querySelector('.modal [data-ar="edit-error"]'); return e && !e.hidden && e.textContent.length > 0; });
      assert.match(await editError(), /Only Admin Mode can/);
      assert.equal(await dump(), before);
      await page.keyboard.press('Escape');            // Esc is Deny, also while editing
      assert.equal((await answer(f, id)).errors[0].code, 'declined');
    });

    test('Admin Mode switched off between Check Changes and Allow: nothing is written, the person is told, the assistant gets the not-saved sentence', async () => {
      const f = await make({}); await connect(f);
      await grant();
      const before = await dump();
      const id = send(f, 'people.update', PERSON);
      await dialog();
      await clickDialog('edit-request');
      await field('note').fill('person note');
      await clickDialog('check-edit');
      await page.waitForSelector('.modal [data-ar="edited"]');
      await admin(false);
      await clickDialog('yes');
      const res = await answer(f, id);
      assert.equal(res.ok, false);
      assert.equal(res.errors[0].code, 'edit-not-saved');
      assert.ok(!JSON.stringify(res).includes('person note'));
      assert.equal(await dump(), before);
    });
  });

  describe('Edit and the questions a command asks', () => {
    test('a question is put to the person as a dialog of the app, and the edited request is saved only after their yes', async () => {
      const f = await make({}); await connect(f);
      await grant();
      const id = send(f, 'people.create', { name: 'Brand New', email: 'brand.new@seed-example.org', type: 'PhD' });
      await dialog();
      await clickDialog('edit-request');
      await field('name').fill('Ada Adept');               // a namesake of a person on record
      await clickDialog('check-edit');
      await page.waitForSelector('.modal [data-ar="edited"]');
      const v = await view();
      assert.ok(v.headings.includes('You Will Be Asked'), v.headings.join('|'));
      assert.ok(v.text.includes('Duplicate Name'));
      const people = (await row('SELECT COUNT(*) AS n FROM people')).n;
      await clickDialog('yes');
      await page.waitForFunction(() => /Duplicate Name/.test((document.querySelector('.modal .t') || { textContent: '' }).textContent));
      assert.equal((await row('SELECT COUNT(*) AS n FROM people')).n, people, 'nothing is saved before the person answers the question');
      await clickDialog('yes');
      const res = await answer(f, id);
      assert.equal(res.ok, true);
      assert.equal(res.message, EDITED_SENTENCE);
      assert.equal(typeof res.id, 'number');
      assert.deepEqual(Object.keys(res).sort(), ['command', 'id', 'message', 'ok']);
      assert.equal((await row('SELECT COUNT(*) AS n FROM people')).n, people + 1);
      assert.equal((await lastLog('people.create')).actor, 'ui');
    });

    test('saying no to that question saves nothing and the assistant gets the not-saved sentence', async () => {
      const f = await make({}); await connect(f);
      await grant();
      const id = send(f, 'people.create', { name: 'Brand New', email: 'brand.new@seed-example.org', type: 'PhD' });
      await dialog();
      await clickDialog('edit-request');
      await field('name').fill('Ada Adept');
      await clickDialog('check-edit');
      await page.waitForSelector('.modal [data-ar="edited"]');
      const people = (await row('SELECT COUNT(*) AS n FROM people')).n;
      await clickDialog('yes');
      await page.waitForFunction(() => /Duplicate Name/.test((document.querySelector('.modal .t') || { textContent: '' }).textContent));
      await clickDialog('no');
      const res = await answer(f, id);
      assert.equal(res.errors[0].code, 'edit-not-saved');
      assert.equal((await row('SELECT COUNT(*) AS n FROM people')).n, people);
    });
  });
});
