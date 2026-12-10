/* commands-lists.spec.js — 1.18.0: the Settings "Lists" card and the dialogs' "+ Add New" add a term through `lists.add`.
 *
 * The rules are proven in test/unit/commands-lists.test.js. What only a browser shows: the card lists every list the command accepts, its
 * controls are disabled with the usual hint without Admin Mode (and a control switched back on from the page still refuses), Add Term
 * hands the command the list's name and the typed term, shows a refusal in the usual toast and leaves nothing stored, redraws the card on
 * success, and escapes every term; and the "+ Add New" of a form puts the new term in the open select through the same command.
 */
'use strict';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('Settings Lists card and "+ Add New" add terms through lists.add', { skip }, () => {
  let browser, srv, page;
  const errors = [];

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
      UI.storage.setItem('admin-mode', '1');
      DB.run("DELETE FROM vocab WHERE category IN ('MODALITY','FUNDING','SERVICE_UNIT')");
      DB.run("DELETE FROM app_config WHERE key LIKE 'hidden_vocab_%'");
      DB.run("DELETE FROM change_log WHERE command='lists.add'");
      delete window.__pwned;
      App.route('dashboard');
    });
    await page.waitForTimeout(100);
  });

  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });
  const admin = (on) => page.evaluate((v) => { UI.storage.setItem('admin-mode', v ? '1' : '0'); App.route('settings'); }, on);
  const openSettings = async () => {
    await page.evaluate(() => App.route('settings'));
    await page.waitForSelector('#lists-card', { state: 'attached' });
  };
  const logRows = () => page.evaluate(() => DB.rows("SELECT actor, entity FROM change_log WHERE command='lists.add'"));
  const customTerms = (cat) => page.evaluate((c) => DB.rows('SELECT value FROM vocab WHERE category=? ORDER BY id', [c]).map((r) => r.value), cat);
  const termsOnCard = (name) => page.evaluate((n) => [...document.querySelectorAll(`#lists-terms-${n} .chip`)].map((c) => c.textContent), name);

  test('the card is titled Lists and has a box and an Add Term button for each of the ten lists the command accepts', async () => {
    await openSettings();
    assert.equal(await page.locator('#lists-card .card-title').innerText(), 'Lists');
    const lists = await page.evaluate(() => Commands.addableLists().map((l) => [l.name, l.label]));
    assert.equal(lists.length, 10);
    for (const [name, label] of lists) {
      assert.equal(await page.locator(`#lists-card [data-list="${name}"] label`).innerText(), label, name);
      assert.equal(await page.locator(`#lists-card #lists-input-${name}`).count(), 1, name);
      assert.equal(await page.locator(`#lists-card button[data-act="lists-add"][data-list="${name}"]`).innerText(), 'Add Term', name);
    }
    const labels = lists.map((l) => l[1]);
    assert.ok(labels.every((l) => /^[A-Z0-9]/.test(l)), 'Title Case labels');
    // The five new built-in modalities are listed.
    const modality = await termsOnCard('modality');
    for (const t of ['Micro-CT', 'Image analysis', 'Sample prep', '3D printing – FDM', '3D printing – Resin']) assert.ok(modality.includes(t), t);
    assert.ok(!modality.includes('Other'));
    assert.deepEqual(errors, []);
  });

  test('without Admin Mode every control is disabled with the hint; a control switched back on from the page still refuses and stores nothing', async () => {
    await admin(false);
    await page.waitForSelector('#lists-card', { state: 'attached' });
    assert.equal(await page.locator('#lists-admin-note').count(), 1);
    const gated = await page.evaluate(() => [...document.querySelectorAll('#lists-card input, #lists-card button')].map((el) => [el.disabled, el.dataset.adminGate]));
    assert.equal(gated.length, 20);
    assert.ok(gated.every(([d, g]) => d === true && g === 'add a term to a list'));
    await page.evaluate(() => document.querySelectorAll('#lists-card input, #lists-card button').forEach((el) => el.removeAttribute('disabled')));
    await page.fill('#lists-input-modality', 'Cryo-EM');
    await page.click('button[data-act="lists-add"][data-list="modality"]');
    assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to add a term to a list.');
    assert.deepEqual(await customTerms('MODALITY'), []);
    assert.deepEqual(await logRows(), []);
    assert.deepEqual(errors, []);
  });

  test('Add Term adds the term through lists.add: it appears on the card, in the list, in the change history, and the box is empty again', async () => {
    await openSettings();
    await page.fill('#lists-input-modality', '  Cryo-EM ');
    await page.click('button[data-act="lists-add"][data-list="modality"]');
    assert.equal(await lastToast(), '"Cryo-EM" added to the Modality / Technique list');
    assert.ok((await termsOnCard('modality')).includes('Cryo-EM'));
    assert.equal(await page.inputValue('#lists-input-modality'), '');
    assert.deepEqual(await customTerms('MODALITY'), ['Cryo-EM']);
    assert.deepEqual(await logRows(), [{ actor: 'ui', entity: 'vocab' }]);
    assert.equal(await page.evaluate(() => Commands.run('lists.get', { name: 'modality' }, { admin: false }).data.values.includes('Cryo-EM')), true);
    // Another list takes its own term, and the others are untouched.
    await page.fill('#lists-input-funding', 'Wellcome');
    await page.click('button[data-act="lists-add"][data-list="funding"]');
    assert.ok((await termsOnCard('funding')).includes('Wellcome'));
    assert.ok(!(await termsOnCard('sample-type')).includes('Wellcome'));
    assert.deepEqual(errors, []);
  });

  test('a refusal is the usual toast, marks the box, leaves the card as it was and stores nothing: a duplicate, "Other", an empty box', async () => {
    await openSettings();
    await page.fill('#lists-input-modality', 'micro-ct');
    await page.click('button[data-act="lists-add"][data-list="modality"]');
    assert.equal(await lastToast(), '"Micro-CT" is already on the Modality / Technique list');
    assert.equal(await page.evaluate(() => document.querySelector('#lists-input-modality').classList.contains('is-invalid')), true);
    assert.equal(await page.inputValue('#lists-input-modality'), 'micro-ct', 'what was typed is kept');
    await page.fill('#lists-input-modality', 'Other');
    await page.click('button[data-act="lists-add"][data-list="modality"]');
    assert.match(await lastToast(), /"Other" is the add-a-term option/);
    await page.fill('#lists-input-funding', '   ');
    await page.click('button[data-act="lists-add"][data-list="funding"]');
    assert.equal(await lastToast(), 'A value is required');
    assert.deepEqual(await customTerms('MODALITY'), []);
    assert.deepEqual(await customTerms('FUNDING'), []);
    assert.deepEqual(await logRows(), []);
    assert.deepEqual(errors, []);
  });

  test('a hostile term is shown as text and runs nothing (the card escapes every term)', async () => {
    await openSettings();
    const hostile = '<img src=x onerror="window.__pwned=1"><b>x</b>';
    await page.fill('#lists-input-service-unit', hostile);
    await page.click('button[data-act="lists-add"][data-list="service-unit"]');
    await page.waitForTimeout(200);
    assert.ok((await termsOnCard('service-unit')).includes(hostile));
    assert.equal(await page.locator('#lists-card img, #lists-card b').count(), 0);
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    assert.deepEqual(errors, []);
  });

  test('"+ Add New" in the New Instrument dialog adds the term through lists.add and selects it', async () => {
    await page.evaluate(() => App.route('instruments'));
    await page.click('[data-act="add-instrument"]');
    await page.click('.modal .vocab-add-btn[data-target="i-kind"]');
    await page.fill('#vocab-new-value', ' Cryo-EM ');
    await page.click('.modal [data-act="vocab-save"]');
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 1);
    assert.equal(await page.inputValue('.modal #i-kind'), 'Cryo-EM');
    assert.deepEqual(await customTerms('MODALITY'), ['Cryo-EM']);
    assert.deepEqual(await logRows(), [{ actor: 'ui', entity: 'vocab' }]);
    // The option sits before "Other", which stays last.
    const opts = await page.evaluate(() => [...document.querySelectorAll('.modal #i-kind option')].map((o) => o.value));
    assert.equal(opts[opts.length - 1], 'Other');
    assert.ok(opts.includes('Micro-CT') && opts.indexOf('Cryo-EM') < opts.length - 1);
    assert.deepEqual(errors, []);
  });

  test('"+ Add New": a refusal leaves the add dialog open with nothing stored; a term the list already has is chosen instead', async () => {
    await page.evaluate(() => App.route('instruments'));
    await page.click('[data-act="add-instrument"]');
    await page.click('.modal .vocab-add-btn[data-target="i-kind"]');
    await page.fill('#vocab-new-value', 'Other');
    await page.click('.modal [data-act="vocab-save"]');
    assert.match(await lastToast(), /"Other" is the add-a-term option/);
    assert.equal(await page.evaluate(() => document.querySelectorAll('.modal').length), 2, 'the add dialog stays open');
    assert.deepEqual(await customTerms('MODALITY'), []);
    await page.fill('#vocab-new-value', 'micro-ct');
    await page.click('.modal [data-act="vocab-save"]');
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 1);
    assert.equal(await page.inputValue('.modal #i-kind'), 'Micro-CT');
    assert.deepEqual(await customTerms('MODALITY'), []);
    assert.deepEqual(await logRows(), []);
    assert.deepEqual(errors, []);
  });

  test('"+ Add New" without Admin Mode (the dialog opened with it on, then it was switched off) stores nothing', async () => {
    await page.evaluate(() => App.route('instruments'));
    await page.click('[data-act="add-instrument"]');
    await page.click('.modal .vocab-add-btn[data-target="i-kind"]');
    await page.fill('#vocab-new-value', 'Cryo-EM');
    await page.evaluate(() => UI.storage.setItem('admin-mode', '0'));
    await page.click('.modal [data-act="vocab-save"]');
    assert.match(await lastToast(), /Turn on Admin Mode/);
    assert.deepEqual(await customTerms('MODALITY'), []);
    assert.deepEqual(errors, []);
  });
});
