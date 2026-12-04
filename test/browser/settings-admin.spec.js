/* settings-admin.spec.js — Settings → Cancellation Billing Rules needs Admin Mode.
 *
 * The owner's rulings B13, B17 and S4 say a charge that stands can be waived only with Admin Mode.
 * That is undone if anyone can change the rule itself: set "Cancelling After Start Time" to
 * "Charge Dropped", cancel, and every started booking's charge is waived without Admin Mode. So
 * the card's two selects and its Save button are disabled with a one-line hint while Admin Mode is
 * off, and saveCancellationRules refuses even when a disabled control is switched back on from the
 * page. Turning Admin Mode on or off re-renders the card in the right state.
 */
'use strict';

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('Settings: the cancellation rules need Admin Mode', { skip }, () => {
  let browser, srv, page;
  const errors = [];
  const BEFORE = '#cfg-cancel-before-charge';
  const AFTER = '#cfg-cancel-after-charge';
  const SAVE = '[data-act="save-cancellation-rules"]';
  const HINT = '#cfg-cancel-admin-hint';
  const HINT_TEXT = 'Turn on Admin Mode to change these rules.';

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => {
      UI.closeAllModals();
      UI.storage.setItem('admin-mode', '0');
      DB.setConfig('cancel_before_start_charge', 0);
      DB.setConfig('cancel_after_start_charge', 1);
      App.route('dashboard');
    });
    await page.waitForTimeout(100);
  });

  afterEach(() => {
    assert.deepEqual(errors, [], 'no JavaScript error may reach the page');
  });

  const openSettings = async () => {
    await page.evaluate(() => App.route('settings'));
    await page.waitForSelector(BEFORE, { state: 'attached' });
  };
  const state = () => page.evaluate(([b, a, s, h]) => ({
    before: document.querySelector(b).disabled,
    after: document.querySelector(a).disabled,
    save: document.querySelector(s).disabled,
    hint: document.querySelector(h) ? document.querySelector(h).textContent.trim() : null
  }), [BEFORE, AFTER, SAVE, HINT]);
  const rules = () => page.evaluate(() => [DB.getConfigNum('cancel_before_start_charge', 0), DB.getConfigNum('cancel_after_start_charge', 1)]);
  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });

  test('Admin Mode off: both selects and the Save button are disabled, with a one-line hint', async () => {
    await openSettings();
    assert.deepEqual(await state(), { before: true, after: true, save: true, hint: HINT_TEXT });
  });

  test('Admin Mode on: the controls are enabled and the hint is gone', async () => {
    await page.evaluate(() => UI.storage.setItem('admin-mode', '1'));
    await openSettings();
    assert.deepEqual(await state(), { before: false, after: false, save: false, hint: null });
  });

  test('switching Admin Mode on and off on the Settings screen re-renders the card in the right state', async () => {
    await openSettings();
    assert.equal((await state()).save, true);
    await page.click('#pref-admin-mode');
    await page.waitForFunction(() => !document.querySelector('[data-act="save-cancellation-rules"]').disabled);
    assert.deepEqual(await state(), { before: false, after: false, save: false, hint: null });
    await page.click('#pref-admin-mode');
    await page.waitForFunction(() => document.querySelector('[data-act="save-cancellation-rules"]').disabled);
    assert.deepEqual(await state(), { before: true, after: true, save: true, hint: HINT_TEXT });
  });

  test('a disabled control switched back on from the page still cannot save: nothing is stored, and the person is told why', async () => {
    await openSettings();
    await page.evaluate(([b, a, s]) => {
      document.querySelector(a).disabled = false; document.querySelector(a).value = '0'; // "charge dropped" after start
      document.querySelector(b).disabled = false; document.querySelector(b).value = '1';
      document.querySelector(s).disabled = false;
    }, [BEFORE, AFTER, SAVE]);
    await page.click(SAVE);
    assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to change the cancellation rules.');
    assert.deepEqual(await rules(), [0, 1], 'neither value changed');
  });

  test('with Admin Mode on, a change saves — and the next cancellation follows it', async () => {
    // A booking that has started and carries a charge.
    const id = await page.evaluate(() => {
      DB.run("INSERT INTO instruments (name, status, cost, cost_unit) VALUES ('Rule Scope', 'Available', 100, 'time')");
      const inst = DB.row('SELECT last_insert_rowid() AS id').id;
      const r = Commands.run('bookings.create', { title: 'Rule Booking', date: '2020-01-06', start: '09:00', end: '11:00', instruments: [{ id: inst }] }, { actor: 'ui', admin: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.id;
    });
    await page.evaluate(() => UI.storage.setItem('admin-mode', '1'));
    await openSettings();
    await page.selectOption(AFTER, '0');
    await page.click(SAVE);
    assert.equal(await lastToast(), 'Cancellation rules saved');
    assert.deepEqual(await rules(), [0, 0]);
    // Back to no Admin Mode: the rule now in force drops the charge of a started booking.
    const res = await page.evaluate((i) => {
      UI.storage.setItem('admin-mode', '0');
      return Commands.run('bookings.cancel', { id: i }, { actor: 'ui', admin: false, confirmed: ['cancel'] });
    }, id);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.billingRetained, false, 'the changed rule is applied to the next cancellation');
  });
});
