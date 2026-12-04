/* admin-gate.spec.js — owner's ruling A1: Admin Mode is the permission level.
 *
 * Without Admin Mode a person can make and change bookings and work inside an existing project;
 * everything on the facility's side is refused. The unit file commands-admin-gate.test.js proves
 * the commands refuse; this proves what a person sees and can do:
 *
 *   - the Admin Mode switch is in the top bar of every screen and the screen follows it;
 *   - every control that would always be refused is disabled and says why (found by the same
 *     `data-act` list the app refuses by, read from js/app.js, so a control added later without
 *     the gate fails here);
 *   - a booking and the work inside an existing project still work;
 *   - a control switched back on from the page is refused with the toast and stores nothing, one
 *     per kind (command-backed, Settings save, Restore Backup, Clear All Data);
 *   - with Admin Mode on each works;
 *   - a brand-new empty app explains how to start.
 */
'use strict';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady, REPO } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed';

// Every data-act the app refuses without Admin Mode, read from the source of js/app.js.
const ADMIN_ACTS = (() => {
  const src = fs.readFileSync(path.join(REPO, 'js', 'app.js'), 'utf8');
  const block = src.slice(src.indexOf('const ADMIN_ACTS = {'), src.indexOf('};', src.indexOf('const ADMIN_ACTS = {')));
  return [...block.matchAll(/'([a-z-]+)':/g)].map((m) => m[1]);
})();

// The same list with what each act says it does, for the exact words of the refusal.
const ADMIN_ACT_TEXT = (() => {
  const src = fs.readFileSync(path.join(REPO, 'js', 'app.js'), 'utf8');
  const block = src.slice(src.indexOf('const ADMIN_ACTS = {'), src.indexOf('};', src.indexOf('const ADMIN_ACTS = {')));
  return Object.fromEntries([...block.matchAll(/'([a-z-]+)': '([^']+)'/g)].map((m) => [m[1], m[2]]));
})();

const HINT = /^Turn on Admin Mode \(the switch in the top bar\) to /;

describe('Admin Mode gates the facility\'s side', { skip }, () => {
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
    // The demo sandbox has people, instruments, projects, service entries and training to point at,
    // and its Admin Mode starts off (its storage is its own).
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
    await page.evaluate(() => {
      // One service entry on project 1 and one training record, so those rows (and their buttons) exist.
      DB.run("INSERT INTO service_entries (project_id, date, description, qty, unit, rate, total_cost) VALUES (1, '2026-03-05', 'Gate entry', 2, 'hour', 50, 100)");
    });
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  const admin = (on) => page.evaluate((v) => { UI.storage.setItem('admin-mode', v ? '1' : '0'); App.refresh(); }, on);
  const route = async (name, id) => { await page.evaluate(([n, i]) => App.route(n, i), [name, id]); await page.waitForTimeout(120); };
  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });
  const modalCount = () => page.evaluate(() => document.querySelectorAll('.modal').length);
  const count = (sql, params) => page.evaluate(([q, p]) => DB.row(`SELECT COUNT(*) AS c FROM ${q}`, p || []).c, [sql, params]);
  const switchState = () => page.evaluate(() => {
    const el = document.getElementById('admin-switch');
    return el ? { text: el.textContent.replace(/\s+/g, ' ').trim(), checked: el.getAttribute('aria-checked'), role: el.getAttribute('role'), visible: !!(el.offsetWidth && el.offsetHeight) } : null;
  });

  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => { UI.closeAllModals(); UI.storage.setItem('admin-mode', '0'); });
    await route('dashboard');
  });

  // A screen's controls: every gated one is disabled with its reason; none of the acts the app
  // refuses is enabled; and the named controls are among them.
  async function assertGated(label, expected) {
    const found = await page.evaluate((acts) => {
      const gated = [...document.querySelectorAll('[data-admin-gate]')].map((el) => ({ act: el.dataset.act || el.id || el.className, disabled: el.disabled, title: el.getAttribute('title') || '', what: el.dataset.adminGate }));
      const enabledGated = [...document.querySelectorAll('[data-act]')].filter((el) => acts.includes(el.dataset.act) && !el.disabled).map((el) => el.dataset.act);
      return { gated, enabledGated };
    }, ADMIN_ACTS);
    assert.deepEqual(found.enabledGated, [], `${label}: these controls would be refused but are enabled`);
    for (const g of found.gated) {
      assert.equal(g.disabled, true, `${label}: ${g.act} is not disabled`);
      assert.match(g.title, HINT, `${label}: ${g.act} has no hint`);
      assert.ok(g.title.endsWith(`to ${g.what}.`), `${label}: ${g.act}: the hint names what it does`);
    }
    for (const sel of expected) {
      assert.ok(await page.locator(`${sel}[data-admin-gate]`).count() > 0, `${label}: no gated control matches ${sel}`);
    }
    return found.gated.length;
  }

  describe('the switch', () => {
    test('it is in the top bar of every screen, says Off in words, and the screen follows it', async () => {
      for (const name of ['dashboard', 'projects', 'people', 'instruments', 'calendar', 'reports', 'settings']) {
        await route(name);
        const s = await switchState();
        assert.ok(s && s.visible, `${name}: the switch is visible`);
        assert.equal(s.role, 'switch');
        assert.match(s.text, /Admin Mode\s*Off/, `${name}: the state is in words`);
        assert.equal(s.checked, 'false');
      }
      await route('people');
      assert.equal(await page.isDisabled('[data-act="add-person"]'), true);
      await page.click('#admin-switch');
      assert.match((await switchState()).text, /Admin Mode\s*On/);
      assert.equal((await switchState()).checked, 'true');
      assert.equal(await page.evaluate(() => UI.storage.getItem('admin-mode')), '1');
      assert.equal(await page.isDisabled('[data-act="add-person"]'), false, 'the screen followed the switch without a reload');
      assert.equal(await page.isDisabled('.sidebar-foot [data-act="new-project"]'), false, 'so did the sidebar button');
      await page.click('#admin-switch');
      assert.equal(await page.isDisabled('[data-act="add-person"]'), true);
      assert.equal(await page.isDisabled('.sidebar-foot [data-act="new-project"]'), true);
      assert.deepEqual(errors, []);
    });

    test('the Settings toggle and the top-bar switch are one setting', async () => {
      await route('settings');
      await page.click('#pref-admin-mode');
      assert.match((await switchState()).text, /Admin Mode\s*On/);
      await page.click('#admin-switch');
      assert.equal(await page.isChecked('#pref-admin-mode'), false);
      assert.deepEqual(errors, []);
    });

    test('the group discounts and the lab rename tool are visible but disabled, not hidden', async () => {
      await route('settings');
      assert.ok(await page.locator('.group-discount-input').count() > 0, 'the group discount inputs are drawn');
      assert.equal(await page.locator('.group-discount-input:not([disabled])').count(), 0);
      assert.equal(await page.isDisabled('#rename-org-to'), true);
      assert.equal(await page.isDisabled('[data-act="rename-org"]'), true);
      await admin(true);
      assert.equal(await page.locator('.group-discount-input:not([disabled])').count() > 0, true);
      assert.equal(await page.isDisabled('#rename-org-to'), false);
    });
  });

  describe('every control that would be refused is disabled, with its hint', () => {
    test('Projects and Project Detail', async () => {
      await route('projects');
      await assertGated('projects', ['[data-act="new-project"]']);
      assert.ok(await page.locator('#projects-admin-note').count() === 1, 'a one-line note says why');
      await route('project', 1);
      await assertGated('project detail', ['[data-act="duplicate-project"]', '[data-act="archive-project"]', '[data-act="add-service-entry"]', '[data-act="edit-service-entry"]', '[data-act="vocab-add"]']);
      // The open actions beside them are not.
      for (const act of ['edit-project', 'add-milestone', 'add-project-person', 'add-project-instrument', 'kv-add', 'output-add']) {
        assert.equal(await page.locator(`[data-act="${act}"]:not([disabled])`).count() > 0, true, `${act} is open`);
      }
    });

    test('People and a Person Profile', async () => {
      await route('people');
      await assertGated('people', ['[data-act="add-person"]', '[data-act="edit-person"]', '[data-act="retire-person"]']);
      assert.ok(await page.locator('#people-admin-note').count() === 1);
      await page.evaluate(() => { location.hash = '#/person/6'; });
      await page.waitForSelector('[data-act="training-add"]');
      await assertGated('person profile', ['[data-act="edit-person"]', '[data-act="training-add"]']);
    });

    test('Instruments and an Instrument Profile', async () => {
      await route('instruments');
      await assertGated('instruments', ['[data-act="add-instrument"]', '[data-act="edit-instrument"]', '[data-act="retire-instrument"]']);
      assert.ok(await page.locator('#instruments-admin-note').count() === 1);
      await page.evaluate(() => { location.hash = '#/instrument/1'; });
      await page.waitForSelector('[data-act="edit-instrument"]');
      await assertGated('instrument profile', ['[data-act="edit-instrument"]']);
    });

    test('Settings: every card', async () => {
      await route('settings');
      const n = await assertGated('settings', [
        '[data-act="add-tier"]', '[data-act="edit-tier"]', '[data-act="add-grant"]', '[data-act="edit-grant"]', '[data-act="retire-grant"]',
        '[data-act="save-grant-display"]', '[data-act="save-billing-rates"]', '[data-act="save-category-policies"]', '[data-act="save-group-discounts"]',
        '[data-act="save-cancellation-rules"]', '[data-act="rename-org"]', '[data-act="category-rename"]', '[data-act="restore"]', '[data-act="clear-data"]',
        '#cfg-tax', '#cfg-currency', '#cfg-grant-display', '.cat-staff-pct', '.cat-requires-staff', '.group-tier-select', '.group-discount-input', '#cfg-cancel-before-charge'
      ]);
      assert.ok(n > 20);
      assert.ok(await page.locator('#settings-admin-note').count() === 1);
      // What stays open: exporting a backup, the demo sandbox, the tour, preferences, the Admin Mode switch.
      for (const act of ['backup', 'load-sample-data', 'tour', 'open-startup-modal']) {
        assert.equal(await page.locator(`[data-act="${act}"]:not([disabled])`).count() > 0, true, `${act} stays open`);
      }
    });

    test('Reports: the service-entry buttons', async () => {
      await route('reports');
      await page.waitForSelector('[data-act="add-service-entry"]');
      await assertGated('reports', ['[data-act="add-service-entry"]']);
    });

    test('with Admin Mode on, nothing is disabled for that reason on any screen', async () => {
      await admin(true);
      for (const [name, id] of [['projects'], ['project', 1], ['people'], ['instruments'], ['settings'], ['reports']]) {
        await route(name, id);
        assert.equal(await page.locator('[data-admin-gate]').count(), 0, `${name}: nothing is gated`);
        assert.equal(await page.locator('[data-admin-note]').count(), 0, `${name}: no note`);
      }
    });
  });

  describe('what a person can still do without Admin Mode', () => {
    test('make a booking', async () => {
      await route('calendar');
      const before = await count('meetings');
      await page.evaluate(() => document.querySelector('[data-act="new-booking"]').click());
      await page.waitForSelector('.modal #bk-title');
      await page.fill('.modal #bk-title', 'Gate booking');
      await page.fill('.modal #bk-date', '2027-04-06');
      await page.click('.modal [data-act="booking-save"]');
      await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
      assert.equal(await count('meetings'), before + 1);
      assert.equal(await lastToast(), 'Booking saved');
      assert.deepEqual(errors, []);
    });

    test('edit a project and work inside it: milestone, team member, custom field, output', async () => {
      await route('project', 1);
      await page.click('[data-act="edit-project"]');
      await page.waitForSelector('.modal #ep-title');
      assert.equal(await page.isDisabled('.modal [data-act="ep-add-person"]'), true, 'registering a new person from inside Edit Project is disabled with the hint');
      assert.match(await page.getAttribute('.modal [data-act="ep-add-person"]', 'title'), HINT);
      assert.equal(await page.locator('.modal [data-act="vocab-add"]:not([disabled])').count(), 0, 'and so is every Add New');
      await page.fill('.modal #ep-title', 'Edited without Admin Mode');
      await page.click('.modal [data-act="ep-save"]');
      await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
      assert.equal(await page.evaluate(() => DB.row('SELECT title FROM projects WHERE id=1').title), 'Edited without Admin Mode');

      const ms = await count('milestones WHERE project_id=1');
      await page.click('[data-act="add-milestone"]');
      await page.fill('.modal #ms-name', 'Gate milestone');
      await page.click('.modal [data-act="ms-save"]');
      await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
      assert.equal(await count('milestones WHERE project_id=1'), ms + 1);

      const people = await page.evaluate(() => DB.rows('SELECT id FROM people WHERE is_retired=0 AND id NOT IN (SELECT person_id FROM project_people WHERE project_id=1) LIMIT 1'));
      assert.ok(people.length, 'someone is free to add');
      const team = await count('project_people WHERE project_id=1');
      await page.click('[data-act="add-project-person"]');
      await page.waitForSelector('.modal #app-person-id');
      assert.equal(await page.isDisabled('.modal [data-act="app-add-person"]'), true, 'New Person inside Add Team Member is disabled');
      await page.selectOption('.modal #app-person-id', String(people[0].id));
      await page.click('.modal [data-act="app-person-save"]');
      await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
      assert.equal(await count('project_people WHERE project_id=1'), team + 1);

      const kv = await count('project_kv WHERE project_id=1').catch(() => null);
      await page.click('[data-act="kv-add"]');
      await page.fill('.modal #kv-k', 'Gate key');
      await page.fill('.modal #kv-v', 'Gate value');
      await page.click('.modal [data-act="kv-save"]');
      await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
      assert.equal(await page.locator('text=Gate key').count() > 0, true);
      void kv;

      await page.click('[data-act="output-add"]');
      await page.waitForSelector('.modal #out-title');
      await page.fill('.modal #out-title', 'Gate output');
      await page.click('.modal [data-act="output-save"]');
      await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
      assert.equal(await count("project_outputs WHERE title='Gate output'"), 1);
      assert.deepEqual(errors, []);
    });

    test('Export Backup and the reports stay open', async () => {
      await route('reports');
      assert.equal(await page.locator('[data-act="export-reports-xlsx"]:not([disabled])').count() > 0, true);
      await route('settings');
      assert.equal(await page.isDisabled('[data-act="backup"]'), false);
    });
  });

  describe('the guided tour', () => {
    test('runs through with Admin Mode off: it opens the New Project, Register Person and Add Instrument dialogs, shows no refusal and throws nothing', async () => {
      await route('dashboard');
      await page.click('.sidebar-foot [data-act="tour"]');
      await page.waitForSelector('[data-tour="next"]');
      const dialogs = []; const refusals = [];
      for (let guard = 0; guard < 30 && await page.locator('[data-tour="next"]').count(); guard++) {
        dialogs.push(...await page.evaluate(() => [...document.querySelectorAll('.modal .modal-title')].map((e) => e.textContent.trim())));
        refusals.push(...await page.evaluate(() => [...document.querySelectorAll('#toasts .toast.error span:last-child')].map((e) => e.textContent)));
        const last = (await page.textContent('[data-tour="next"]')).trim() === 'Finish';
        await page.click('[data-tour="next"]');
        await page.waitForTimeout(400);
        if (last) break;
      }
      assert.ok(dialogs.some((t) => /Initiate Facility Project/.test(t)), 'New Project was shown');
      assert.ok(dialogs.some((t) => /Register Researcher/.test(t)), 'Register Person was shown');
      assert.ok(dialogs.some((t) => /Add Core Instrument/.test(t)), 'Add Instrument was shown');
      assert.deepEqual(refusals, []);
      assert.deepEqual(errors, []);
      assert.equal(await page.evaluate(() => UI.storage.getItem('admin-mode')), '0', 'the tour did not touch Admin Mode');
    });
  });

  describe('a control switched back on from the page is still refused, and stores nothing', () => {
    const reenable = (sel) => page.evaluate((s) => document.querySelectorAll(s).forEach((el) => el.removeAttribute('disabled')), sel);

    test('command-backed: the Add Person button, and a dialog that outlives the switch', async () => {
      await route('people');
      const people = await count('people');
      await reenable('[data-act="add-person"]');
      await page.click('[data-act="add-person"]');
      assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to add a person.');
      assert.equal(await modalCount(), 0, 'no dialog opened');
      // A dialog opened with Admin Mode on, then Admin Mode turned off before Save: the command refuses.
      await admin(true);
      await page.click('[data-act="add-person"]');
      await page.fill('.modal #p-name', 'Refused Person');
      await admin(false);
      await page.click('.modal [data-act="p-save"]');
      assert.equal(await lastToast(), 'Only Admin Mode can add a person. Turn on Admin Mode with the switch in the top bar.');
      assert.equal(await modalCount(), 1, 'the dialog stays open');
      assert.equal(await count('people'), people, 'nothing was stored');
      assert.equal(await count("change_log WHERE command='people.create'"), 0, 'nothing was logged');
      await page.evaluate(() => UI.closeAllModals());
      // And a dialog's own Add New / New Person buttons.
      await admin(true);
      await page.click('[data-act="add-person"]');
      await admin(false);
      await page.evaluate(() => document.querySelectorAll('.modal [data-act="vocab-add"]').forEach((el) => el.removeAttribute('disabled')));
      await page.click('.modal [data-act="vocab-add"]');
      assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to add a new list term.');
      assert.equal(await modalCount(), 1, 'no second dialog opened');
    });

    test('a Settings save: the tax rate does not change', async () => {
      await route('settings');
      const tax = await page.evaluate(() => DB.getConfigNum('tax_pct', 0));
      await reenable('#cfg-tax, [data-act="save-billing-rates"]');
      await page.fill('#cfg-tax', String(tax + 7));
      await page.click('[data-act="save-billing-rates"]');
      assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to change the billing rates.');
      assert.equal(await page.evaluate(() => DB.getConfigNum('tax_pct', 0)), tax);
    });

    test('a pricing tier, a grant display change and a lab rename are refused too', async () => {
      await route('settings');
      const tiers = await count('pricing_tiers');
      await reenable('[data-act="add-tier"], [data-act="save-grant-display"], [data-act="rename-org"]');
      await page.click('[data-act="add-tier"]');
      assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to add a pricing tier.');
      assert.equal(await modalCount(), 0);
      const display = await page.evaluate(() => DB.getConfig('grant_display', 'name'));
      await page.click('[data-act="save-grant-display"]');
      assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to change how grants are displayed.');
      assert.equal(await page.evaluate(() => DB.getConfig('grant_display', 'name')), display);
      await page.click('[data-act="rename-org"]');
      assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to rename or merge a lab.');
      assert.equal(await count('pricing_tiers'), tiers);
    });

    test('Restore Backup: no file is asked for and nothing is replaced; Clear All Data: no question, nothing is deleted', async () => {
      await route('settings');
      const people = await count('people');
      await reenable('[data-act="restore"], [data-act="clear-data"]');
      let chooser = false;
      page.once('filechooser', () => { chooser = true; });
      await page.click('[data-act="restore"]');
      assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to restore a backup.');
      await page.waitForTimeout(200);
      assert.equal(chooser, false, 'the file picker never opened');
      await page.click('[data-act="clear-data"]');
      assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to clear all data.');
      assert.equal(await modalCount(), 0, 'no confirmation was asked');
      assert.equal(await count('people'), people);
      // A confirmation that outlives the switch is refused when it is answered.
      await admin(true);
      await page.click('[data-act="clear-data"]');
      await page.waitForSelector('.modal-dim .modal');
      await admin(false);
      await page.evaluate(() => document.querySelector('.modal-dim:last-of-type [data-act="yes"]').click());
      await page.waitForTimeout(300);
      assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to clear all data.');
      assert.equal(await count('people'), people, 'nothing was deleted');
    });

    test('Create a project, archive and duplicate: refused before anything opens or changes', async () => {
      await route('projects');
      const projects = await count('projects');
      await reenable('[data-act="new-project"]');
      await page.click('.main [data-act="new-project"]');
      assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to create a project.');
      assert.equal(await modalCount(), 0);
      await route('project', 1);
      await reenable('[data-act="archive-project"], [data-act="duplicate-project"]');
      await page.click('[data-act="archive-project"]');
      assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to archive a project.');
      await page.click('[data-act="duplicate-project"]');
      assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to duplicate a project.');
      assert.equal(await modalCount(), 0);
      assert.equal(await count('projects'), projects);
      assert.equal(await page.evaluate(() => DB.row('SELECT is_archived FROM projects WHERE id=1').is_archived), 0);
    });

    test('the dispatcher itself refuses every gated act: a button with that data-act, clicked from the page with Admin Mode off, opens nothing and says what to do', async () => {
      await route('people');
      const acts = Object.keys(ADMIN_ACT_TEXT);
      assert.deepEqual(acts.sort(), [...ADMIN_ACTS].sort(), 'the test reads every act the app lists');
      assert.ok(acts.includes('edit-person'));
      const people = await count('people');
      for (const act of acts) {
        await page.evaluate(() => { document.getElementById('toasts').innerHTML = ''; });
        await page.evaluate((a) => {
          document.body.insertAdjacentHTML('beforeend', `<button id="gate-probe" data-act="${a}" data-id="1" data-cat="STATUS" data-target="" data-label="Status"></button>`);
          document.getElementById('gate-probe').click();
          document.getElementById('gate-probe').remove();
        }, act);
        await page.waitForTimeout(40);
        assert.equal(await lastToast(), `Turn on Admin Mode (the switch in the top bar) to ${ADMIN_ACT_TEXT[act]}.`, act);
        assert.equal(await modalCount(), 0, `${act}: nothing opened`);
      }
      assert.equal(await count('people'), people);
      assert.deepEqual(errors, []);
    });

    test('Restore Backup: Admin Mode switched off while the file is chosen and confirmed refuses the restore, and nothing is replaced', async () => {
      await route('settings');
      await admin(true);
      const backup = await page.evaluate(async () => JSON.stringify(await DB.buildBackup()));
      await page.evaluate(() => DB.run("INSERT INTO people (name, type) VALUES ('Marker After Backup', 'PhD')"));
      page.once('filechooser', (fc) => fc.setFiles({ name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(backup) }));
      await page.click('[data-act="restore"]');
      await page.waitForSelector('.modal-dim .modal');
      assert.match(await page.textContent('.modal-dim:last-of-type .head'), /Restore Facility Backup/);
      await admin(false);                                      // switched off while the question is open
      await page.evaluate(() => document.querySelector('.modal-dim:last-of-type [data-act="yes"]').click());
      await page.waitForTimeout(400);
      assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to restore a backup.');
      assert.equal(await count("people WHERE name='Marker After Backup'"), 1, 'the restore did not run');
      await page.evaluate(() => DB.run("DELETE FROM people WHERE name='Marker After Backup'"));
    });
  });

  describe('with Admin Mode on, each works', () => {
    beforeEach(async () => { await admin(true); });

    test('a person, an instrument, a grant, the billing rates and a pricing tier', async () => {
      await route('people');
      await page.click('[data-act="add-person"]');
      await page.fill('.modal #p-name', 'Gate Person');
      await page.fill('.modal #p-email', 'gate@example.org');
      await page.click('.modal [data-act="p-save"]');
      await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
      assert.equal(await count("people WHERE name='Gate Person'"), 1);

      await route('instruments');
      await page.click('[data-act="add-instrument"]');
      await page.fill('.modal #i-name', 'Gate Scope');
      await page.click('.modal [data-act="i-save"]');
      await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
      assert.equal(await count("instruments WHERE name='Gate Scope'"), 1);

      await route('settings');
      await page.click('[data-act="add-grant"]');
      await page.fill('.modal #g-name', 'Gate Grant');
      await page.click('.modal [data-act="g-save"]');
      await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
      assert.equal(await count("grants WHERE name='Gate Grant'"), 1);

      await page.fill('#cfg-tax', '12');
      await page.click('[data-act="save-billing-rates"]');
      assert.equal(await lastToast(), 'Billing rates saved');
      assert.equal(await page.evaluate(() => DB.getConfigNum('tax_pct', 0)), 12);

      await page.click('[data-act="add-tier"]');
      await page.fill('.modal #pt-name', 'Gate Tier');
      await page.click('.modal [data-act="pt-save"]');
      await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
      assert.equal(await count("pricing_tiers WHERE name='Gate Tier'"), 1);
      assert.deepEqual(errors, []);
    });

    test('a project: create, then archive it', async () => {
      await route('projects');
      await page.click('.main [data-act="new-project"]');
      await page.fill('.modal #np-title', 'Gate project');
      await page.click('.modal [data-act="np-save"]');
      await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
      assert.equal(await count("projects WHERE title='Gate project'"), 1);
      const id = await page.evaluate(() => DB.row("SELECT id FROM projects WHERE title='Gate project'").id);
      await route('project', id);
      await page.click('[data-act="archive-project"]');
      await page.click('.modal-dim:last-of-type [data-act="yes"]');
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate((i) => (DB.row('SELECT is_archived FROM projects WHERE id=?', [i]) || { is_archived: 'deleted' }).is_archived, id), 'deleted', 'a project with nothing in it is deleted, not archived');
      assert.deepEqual(errors, []);
    });

    test('Clear All Data still asks first, with the red button on Cancel', async () => {
      await route('settings');
      await page.click('[data-act="clear-data"]');
      await page.waitForSelector('.modal-dim .modal');
      assert.match(await page.textContent('.modal-dim:last-of-type .head'), /Clear All Facility Data/);
      await page.click('.modal-dim:last-of-type [data-act="no"]');
    });
  });
});

describe('a brand-new, empty app explains how to start', { skip }, () => {
  let browser, srv, ctx, page;
  const errors = [];

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    // No QUIET_FIRST_RUN: this is what a first-time visitor sees, except that the device notice and the
    // backup-folder question are kept away (they are not what is being looked at).
    await ctx.addInitScript(() => {
      try {
        localStorage.setItem('crm-seen-device-notice', '1');
        localStorage.setItem('crm-declined-backup-folder', '1');
        localStorage.setItem('auto-backup-enabled', '0');
      } catch (_) { /* nothing */ }
    });
    page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + '/index.html');
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  test('the welcome screen says Admin Mode is needed to add the first people and instruments, and where the switch is', async () => {
    await page.waitForSelector('.startup-modal-inner');
    const text = await page.textContent('#startup-admin-note');
    assert.match(text, /turn on Admin Mode with the switch in the top bar/);
    // Nothing is stored yet, so Start Fresh is open (there is nothing to delete).
    assert.equal(await page.isDisabled('[data-act="startup-fresh"]'), false);
    await page.click('[data-act="startup-fresh"]');
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
  });

  test('the empty People, Instruments and Projects screens say so, and the switch is on screen', async () => {
    assert.match(await page.textContent('#admin-switch'), /Admin Mode\s*Off/);
    for (const [route, noun] of [['people', 'No people yet'], ['instruments', 'No instruments yet'], ['projects', 'No projects yet']]) {
      await page.evaluate((r) => App.route(r), route);
      await page.waitForTimeout(120);
      const empty = await page.textContent('.empty');
      assert.match(empty, new RegExp(noun));
      assert.match(empty, /needs Admin Mode: turn it on with the switch in the top bar first/);
    }
  });

  test('following the instructions works: turn the switch on, then add the first instrument and person', async () => {
    await page.click('#admin-switch');
    await page.evaluate(() => App.route('instruments'));
    await page.click('[data-act="add-instrument"]');
    await page.fill('.modal #i-name', 'First Scope');
    await page.click('.modal [data-act="i-save"]');
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
    assert.equal(await page.evaluate(() => DB.row("SELECT COUNT(*) AS c FROM instruments WHERE name='First Scope'").c), 1);

    await page.evaluate(() => App.route('people'));
    await page.click('[data-act="add-person"]');
    await page.fill('.modal #p-name', 'First Person');
    await page.fill('.modal #p-email', 'first@example.org');
    await page.click('.modal [data-act="p-save"]');
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
    assert.equal(await page.evaluate(() => DB.row("SELECT COUNT(*) AS c FROM people WHERE name='First Person'").c), 1);
    assert.deepEqual(errors, []);
  });

  test('with data in the browser, Start with Clean Database on the welcome screen needs Admin Mode', async () => {
    await page.click('#admin-switch');                         // off again
    await page.evaluate(() => App.route('settings'));
    await page.click('[data-act="open-startup-modal"]');
    await page.waitForSelector('.startup-modal-inner');
    assert.equal(await page.isDisabled('[data-act="startup-fresh"]'), true);
    assert.match(await page.getAttribute('[data-act="startup-fresh"]', 'title'), /^Turn on Admin Mode \(the switch in the top bar\) to clear the data already in this browser\.$/);
    await page.evaluate(() => UI.closeAllModals());
  });

  test('a database the usual emptiness check calls empty, but that holds change history or tier rates, is not cleared without Admin Mode', async () => {
    await page.evaluate(() => {
      UI.storage.setItem('admin-mode', '0');
      UI.closeAllModals();
      ['meeting_people', 'meetings', 'people', 'instruments', 'change_log'].forEach((t) => DB.run('DELETE FROM ' + t));
    });
    // Everything the usual check counts is gone; what clearing would still remove is not.
    for (const [what, plant, probe] of [
      ['change history', () => DB.run("INSERT INTO change_log (at, actor, command, summary) VALUES ('2027-01-01T00:00:00.000Z', 'ui', 'bookings.update', 'Kept history')"), () => DB.row('SELECT COUNT(*) AS c FROM change_log').c],
      ['tier rates', () => { DB.run('PRAGMA foreign_keys = OFF'); DB.run('INSERT INTO instrument_tier_rates (instrument_id, tier_id, cost) VALUES (9999, 1, 5)'); DB.run('PRAGMA foreign_keys = ON'); }, () => DB.row('SELECT COUNT(*) AS c FROM instrument_tier_rates').c]
    ]) {
      await page.evaluate(() => { DB.run('DELETE FROM change_log'); DB.run('DELETE FROM instrument_tier_rates'); UI.closeAllModals(); });
      await page.evaluate(plant);
      await page.evaluate(() => App.route('settings'));
      await page.click('[data-act="open-startup-modal"]');
      await page.waitForSelector('.startup-modal-inner');
      assert.equal(await page.isDisabled('[data-act="startup-fresh"]'), true, `${what}: the button is disabled`);
      await page.evaluate(() => document.querySelector('[data-act="startup-fresh"]').removeAttribute('disabled'));
      await page.click('[data-act="startup-fresh"]');
      await page.waitForTimeout(300);
      assert.equal((await page.evaluate(() => [...document.querySelectorAll('#toasts .toast span:last-child')].pop().textContent)), 'Turn on Admin Mode (the switch in the top bar) to clear the data already in this browser.', `${what}: refused`);
      assert.equal(await page.evaluate(probe), 1, `${what}: still there`);
      await page.evaluate(() => UI.closeAllModals());
    }
    await page.evaluate(() => { DB.run('DELETE FROM change_log'); DB.run('DELETE FROM instrument_tier_rates'); });
  });
});
