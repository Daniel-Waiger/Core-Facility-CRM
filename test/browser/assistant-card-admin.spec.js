/* assistant-card-admin.spec.js — owner's ruling A1 says EVERY Settings change needs Admin Mode, and the Assistant Connection card was left open.
 * Release 1.16.1 gates it:
 *   - turning the connection ON, "Save Connection Settings" (port and pairing code), "Generate Code", "Copy" and "Show" need Admin Mode:
 *     the controls are drawn disabled with the usual hint, the dispatcher refuses the data-act when the control is switched back on from the
 *     page, and a refused click puts the box back;
 *   - turning the connection OFF stays open to everyone, and so does "Deny and Turn Off" in the approval dialog, and hiding the code again;
 *   - a connection that is already on keeps working when Admin Mode is turned off;
 *   - a read-only tab still cannot change anything, and the demo sandbox has its own state.
 * The two older switches (contact details, admin requests) are unchanged and tested in assistant-connector.spec.js and
 * assistant-admin-requests.spec.js.
 */
'use strict';

const { test: nodeTest, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, TEST_HOOKS, waitForAppReady } = require('./helpers/browser');
const { CODE, fakeHelper } = require('./helpers/assistant-helper');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';
const test = (name, fn) => nodeTest(name, { timeout: 60000 }, fn);

const hint = (what) => `Turn on Admin Mode (the switch in the top bar) to ${what}.`;
const WHAT = {
  on: 'turn on the assistant connection', save: 'change the assistant connection settings', generate: 'make a new pairing code',
  copy: 'copy the pairing code', show: 'show the pairing code'
};
const NOTE = 'Turning the connection on, saving its settings and making, showing or copying the pairing code need Admin Mode. Turning the connection off never does. Turn on Admin Mode with the switch in the top bar.';

describe('the Assistant Connection card needs Admin Mode (ruling A1, release 1.16.1)', { skip }, () => {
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
    await page.evaluate(() => { document.getElementById('toasts').innerHTML = ''; UI.closeAllModals(); Bridge.setEnabled(false); UI.storage.setItem('admin-mode', '0'); ['assistant-bridge', 'assistant-bridge-code', 'assistant-bridge-port'].forEach((k) => localStorage.removeItem('demo:' + k)); });
  });
  afterEach(async () => {
    await page.evaluate(() => { Bridge.setEnabled(false); UI.closeAllModals(); UI.storage.setItem('admin-mode', '0'); });
    while (fakes.length) await fakes.pop().close();
  });

  const make = async () => { const f = await fakeHelper({}); fakes.push(f); return f; };
  const admin = (on) => page.evaluate((v) => { UI.storage.setItem('admin-mode', v ? '1' : '0'); App.refresh(); }, on);
  const goSettings = async () => { await page.evaluate(() => App.route('settings')); await page.waitForSelector('#assistant-card'); };
  const lastToast = () => page.evaluate(() => { const all = document.querySelectorAll('#toasts .toast span:last-child'); return all.length ? all[all.length - 1].textContent : ''; });
  const waitStatus = (s) => page.waitForFunction((want) => Bridge.status() === want, s, { timeout: 15000 });
  const stored = (key) => page.evaluate((k) => UI.storage.getItem(k), key);
  const modalCount = () => page.evaluate(() => document.querySelectorAll('.modal').length);
  // Switches a control on again from the page (what a person with the developer tools can do) and clicks it.
  const force = (sel) => page.evaluate((s) => { const el = document.querySelector(s); el.disabled = false; el.click(); }, sel);
  const fill = async (f) => { await page.fill('#assistant-port', String(f.port)); await page.fill('#assistant-code', CODE); };

  describe('without Admin Mode', () => {
    test('the card says what to do, and the five controls and the two boxes are disabled with the usual hint', async () => {
      await goSettings();
      assert.equal(await page.textContent('#assistant-connection-note'), NOTE);
      const found = await page.evaluate(() => Object.fromEntries(['#assistant-on', '[data-act="assistant-save"]', '#assistant-code-generate', '#assistant-code-copy', '#assistant-code-toggle', '#assistant-port', '#assistant-code']
        .map((s) => { const el = document.querySelector(s); return [s, { disabled: el.disabled, gate: el.getAttribute('data-admin-gate'), title: el.getAttribute('title') }]; })));
      const expect = { '#assistant-on': WHAT.on, '[data-act="assistant-save"]': WHAT.save, '#assistant-code-generate': WHAT.generate, '#assistant-code-copy': WHAT.copy, '#assistant-code-toggle': WHAT.show, '#assistant-port': WHAT.save, '#assistant-code': WHAT.save };
      for (const [sel, what] of Object.entries(expect)) assert.deepEqual(found[sel], { disabled: true, gate: what, title: hint(what) }, sel);
      assert.equal(await page.getAttribute('#assistant-on', 'data-act'), 'assistant-on');
    });

    test('turning it on is refused, also when the box is switched back on from the page or a button carries the data-act; nothing connects and the box is put back', async () => {
      const f = await make();
      await goSettings();
      await page.evaluate(({ port, code }) => { for (const [id, v] of [['assistant-port', port], ['assistant-code', code]]) { const el = document.getElementById(id); el.disabled = false; el.value = v; } }, { port: String(f.port), code: CODE });
      await force('#assistant-on');
      assert.equal(await lastToast(), hint(WHAT.on));
      assert.equal(await page.isChecked('#assistant-on'), false, 'the box is put back');
      assert.equal(await stored('assistant-bridge'), null);
      assert.equal(await page.evaluate(() => Bridge.status()), 'off');
      await page.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<button id="probe" data-act="assistant-on"></button>'); document.getElementById('probe').click(); document.getElementById('probe').remove(); });
      assert.equal(await lastToast(), hint(WHAT.on));
      assert.equal(f.counters.streams, 0, 'the helper was never contacted');
      assert.equal(await modalCount(), 0);
    });

    test('Save, Generate Code and Copy are refused when switched back on from the page; the code box is not touched and nothing is stored', async () => {
      await goSettings();
      await page.evaluate(() => { for (const id of ['assistant-port', 'assistant-code']) document.getElementById(id).disabled = false; });
      await page.fill('#assistant-code', 'typed-by-a-person-with-devtools');
      await force('[data-act="assistant-save"]');
      assert.equal(await lastToast(), hint(WHAT.save));
      assert.equal(await stored('assistant-bridge-code'), null);
      await force('#assistant-code-generate');
      assert.equal(await lastToast(), hint(WHAT.generate));
      assert.equal(await page.inputValue('#assistant-code'), 'typed-by-a-person-with-devtools', 'no code was made');
      await page.evaluate(() => { window.__copied = null; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (v) => { window.__copied = v; } } }); });
      await force('#assistant-code-copy');
      assert.equal(await lastToast(), hint(WHAT.copy));
      assert.equal(await page.evaluate(() => window.__copied), null, 'nothing was copied');
      await force('#assistant-code-toggle');
      assert.equal(await lastToast(), hint(WHAT.show));
      assert.equal(await page.getAttribute('#assistant-code', 'type'), 'password', 'the code stays hidden');
    });
  });

  describe('with Admin Mode', () => {
    test('a person makes a code, shows it, copies it, saves, and turns the connection on; the card then follows Admin Mode off without disconnecting', async () => {
      const f = await make();
      await admin(true);
      await goSettings();
      assert.equal(await page.$('#assistant-connection-note'), null, 'no hint when nothing is gated');
      await page.evaluate(() => { window.__copied = null; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (v) => { window.__copied = v; } } }); });
      await page.click('#assistant-code-generate');
      const code = await page.inputValue('#assistant-code');
      assert.match(code, /^[A-HJ-NP-Za-km-z2-9]{24}$/);
      await page.click('#assistant-code-copy');
      assert.equal(await page.evaluate(() => window.__copied), code);
      await page.click('#assistant-code-toggle');                     // Hide
      assert.equal(await page.getAttribute('#assistant-code', 'type'), 'password');
      await page.click('#assistant-code-toggle');                     // Show
      assert.equal(await page.getAttribute('#assistant-code', 'type'), 'text');
      await page.fill('#assistant-code', CODE);
      await page.fill('#assistant-port', String(f.port));
      await page.click('[data-act="assistant-save"]');
      assert.equal(await stored('assistant-bridge-code'), CODE);
      await goSettings();
      await page.click('#assistant-on');
      await waitStatus('connected');
      assert.equal(await stored('assistant-bridge'), '1');
      // Admin Mode off: the connection is not dropped, the gated controls are disabled again, and the switch to turn it off is open.
      await admin(false);
      await page.waitForSelector('#assistant-connection-note');
      assert.equal(await page.evaluate(() => Bridge.status()), 'connected', 'a connection that is already on keeps working');
      assert.equal(await page.isChecked('#assistant-on'), true);
      assert.equal(await page.isDisabled('#assistant-on'), false, 'turning it off needs no Admin Mode');
      assert.equal(await page.getAttribute('#assistant-on', 'data-act'), 'assistant-off');
      for (const sel of ['[data-act="assistant-save"]', '#assistant-code-generate', '#assistant-code-copy', '#assistant-code-toggle']) assert.equal(await page.isDisabled(sel), true, sel);
      assert.equal(await page.getAttribute('#assistant-code', 'type'), 'password', 'the code is hidden again');
    });

    test('showing the code needs Admin Mode but hiding it again never does: a code shown while Admin Mode goes off can be hidden', async () => {
      await admin(true);
      await goSettings();
      await page.fill('#assistant-code', CODE);
      await page.click('#assistant-code-toggle');
      assert.equal(await page.getAttribute('#assistant-code', 'type'), 'text');
      // Admin Mode is switched off in the storage only (no redraw): the Hide button is still there and still works, and Show is refused again.
      await page.evaluate(() => UI.storage.setItem('admin-mode', '0'));
      await page.click('#assistant-code-toggle');
      assert.equal(await page.getAttribute('#assistant-code', 'type'), 'password');
      assert.equal(await lastToast() === hint(WHAT.show), false, 'hiding was not refused');
      await force('#assistant-code-toggle');
      assert.equal(await lastToast(), hint(WHAT.show));
      assert.equal(await page.getAttribute('#assistant-code', 'type'), 'password');
    });
  });

  describe('turning it off, and the dialog’s own way out, never need Admin Mode', () => {
    test('with Admin Mode off, the switch of a connected tab turns the connection off, and the choice is remembered', async () => {
      const f = await make();
      await page.evaluate(({ port, code }) => { Bridge.saveSettings({ port, code }); Bridge.setEnabled(true); }, { port: f.port, code: CODE });
      await waitStatus('connected');
      await goSettings();
      assert.equal(await page.isDisabled('#assistant-on'), false);
      await page.click('#assistant-on');
      await waitStatus('off');
      assert.equal(await stored('assistant-bridge'), '0');
      assert.equal(await lastToast(), 'Assistant connection turned off');
      assert.equal(await page.isChecked('#assistant-on'), false);
      // And it cannot be turned on again from the same place.
      assert.equal(await page.isDisabled('#assistant-on'), true);
    });

    test('"Deny and Turn Off" in the approval dialog works with Admin Mode off', async () => {
      const f = await make();
      await page.evaluate(({ port, code }) => { Bridge.saveSettings({ port, code }); Bridge.setEnabled(true); }, { port: f.port, code: CODE });
      await waitStatus('connected');
      f.send({ id: 'c1', name: 'bookings.create', input: { title: 'Asked', date: '2027-03-05' }, dryRun: false });
      await page.waitForSelector('.modal-dim .modal', { timeout: 10000 });
      await page.click('.modal [data-act="turn-off"]');
      await waitStatus('off');
      assert.equal(await page.evaluate(() => DB.row("SELECT COUNT(*) AS c FROM meetings WHERE title='Asked'").c), 0);
    });
  });

  describe('a read-only tab, and the demo sandbox', () => {
    test('a read-only tab still cannot change anything on the card, with Admin Mode on, and says why', async () => {
      const tab2 = await ctx.newPage();
      try {
        await tab2.goto(srv.base + '/index.html?demo=1');
        await waitForAppReady(tab2);
        await tab2.waitForFunction(() => DB.isReadOnly === true, null, { timeout: 15000 });
        await tab2.evaluate(() => { window.UI.stopTour && window.UI.stopTour(); UI.storage.setItem('admin-mode', '1'); App.route('settings'); });
        await tab2.waitForSelector('#assistant-card');
        const note = 'This tab is read-only because the database is open in another tab. Change the assistant settings in the other tab.';
        for (const sel of ['#assistant-on', '[data-act="assistant-save"]']) {
          assert.equal(await tab2.isDisabled(sel), true, sel);
          assert.equal(await tab2.getAttribute(sel, 'title'), note, sel);
        }
        await tab2.evaluate(() => { for (const id of ['assistant-port', 'assistant-code']) document.getElementById(id).disabled = false; });
        await tab2.fill('#assistant-code', CODE);
        await tab2.evaluate(() => { const el = document.getElementById('assistant-on'); el.disabled = false; el.click(); });
        assert.equal(await tab2.evaluate(() => document.querySelector('#toasts .toast:last-child span:last-child').textContent), note);
        assert.equal(await tab2.isChecked('#assistant-on'), false);
        await tab2.evaluate(() => { const el = document.querySelector('[data-act="assistant-save"]'); el.disabled = false; el.click(); });
        assert.equal(await tab2.evaluate(() => document.querySelector('#toasts .toast:last-child span:last-child').textContent), note);
        assert.equal(await stored('assistant-bridge'), null, 'nothing was switched on');
        assert.equal(await stored('assistant-bridge-code'), null, 'nothing was saved');
      } finally {
        await tab2.evaluate(() => UI.storage.setItem('admin-mode', '0')).catch(() => {});
        await tab2.close();
      }
    });

    test('the demo sandbox and the real app each have their own Admin Mode and their own connection', async () => {
      await admin(true);
      await page.evaluate(() => { Bridge.saveSettings({ port: 47999, code: 'demo-code-0123456789-0123456789' }); });
      assert.equal(await page.evaluate(() => localStorage.getItem('demo:assistant-bridge-port')), '47999');
      assert.equal(await page.evaluate(() => localStorage.getItem('assistant-bridge-port')), null, 'the real app’s key is untouched');
      const real = await ctx.newPage();
      try {
        await real.goto(srv.base + '/index.html');
        await waitForAppReady(real);
        await real.evaluate(() => { window.UI.stopTour && window.UI.stopTour(); UI.closeAllModals(); App.route('settings'); });
        await real.waitForSelector('#assistant-card');
        // The sandbox's Admin Mode does not open the real app's card.
        assert.equal(await real.evaluate(() => UI.storage.getItem('admin-mode')), null);
        assert.equal(await real.isDisabled('#assistant-on'), true);
        assert.equal(await real.isDisabled('[data-act="assistant-save"]'), true);
        assert.equal(await real.textContent('#assistant-connection-note'), NOTE);
        assert.equal(await real.inputValue('#assistant-port'), '47821', 'the sandbox’s port is not the real app’s');
        await real.evaluate(() => { const el = document.getElementById('assistant-on'); el.disabled = false; el.click(); });
        assert.equal(await real.evaluate(() => document.querySelector('#toasts .toast:last-child span:last-child').textContent), hint(WHAT.on));
        assert.equal(await real.evaluate(() => localStorage.getItem('assistant-bridge')), null);
        // And the real app's own Admin Mode opens it, in the real app only.
        await real.evaluate(() => { UI.storage.setItem('admin-mode', '1'); App.refresh(); });
        assert.equal(await real.isDisabled('#assistant-on'), false);
        await real.evaluate(() => UI.storage.setItem('admin-mode', '0'));
      } finally {
        await real.evaluate(() => { localStorage.removeItem('admin-mode'); localStorage.removeItem('assistant-bridge-port'); }).catch(() => {});
        await real.close();
      }
    });
  });
});
