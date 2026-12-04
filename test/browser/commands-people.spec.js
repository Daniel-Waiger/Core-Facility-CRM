/* commands-people.spec.js — the People dialogs, driven through a real browser.
 *
 * The rules themselves are proven in test/unit/commands-people.test.js. What only a browser can
 * show is the other half: that the dialog hands the command the right fields, that a refusal
 * leaves the dialog open with the field marked, that a confirmation the command asks for really
 * appears (with the red button on Cancel for a delete), and that a name is escaped exactly once.
 */
'use strict';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, setFlagScript, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('People dialogs save through the command layer', { skip }, () => {
  let browser, srv, page;
  const errors = [];

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    // The facility's side needs Admin Mode (owner's ruling A1); a test about it being off turns it off itself.
    await ctx.addInitScript(setFlagScript('admin-mode', '1'));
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
  });

  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => window.UI.closeAllModals());
    await page.evaluate(() => App.route('people'));
    await page.waitForTimeout(150);
  });

  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });
  const personByName = (name) => page.evaluate((n) => DB.row('SELECT * FROM people WHERE name=?', [n]), name);
  const modalCount = () => page.evaluate(() => document.querySelectorAll('.modal').length);

  test('a blank name is refused: toast, field marked, dialog stays open, nothing stored', async () => {
    const before = await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM people').c);
    await page.click('[data-act="add-person"]');
    await page.click('.modal [data-act="p-save"]');
    assert.equal(await lastToast(), 'Name required');
    assert.equal(await page.evaluate(() => document.querySelector('.modal #p-name').classList.contains('is-invalid')), true);
    assert.equal(await modalCount(), 1);
    assert.equal(await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM people').c), before);
    assert.deepEqual(errors, []);
  });

  test('add: every field of the dialog reaches the database, and the change is logged', async () => {
    await page.click('[data-act="add-person"]');
    await page.fill('.modal #p-name', "  Zed O'Tester <b> ");
    await page.selectOption('.modal #p-type', 'PhD');
    await page.fill('.modal #p-email', 'zed@example.org');
    await page.fill('.modal #p-mobile', '050-0000000');
    await page.fill('.modal #p-campus', 'North');
    await page.fill('.modal #p-note', 'light sheet');
    await page.check('.modal #p-is-staff');
    await page.fill('.modal #p-rate', '75.5');
    await page.click('.modal [data-act="p-save"]');

    assert.equal(await lastToast(), "Registered Zed O'Tester <b>");
    assert.equal(await modalCount(), 0);
    const p = await personByName("Zed O'Tester <b>");
    assert.deepEqual(
      [p.type, p.email, p.mobile, p.campus, p.note, p.is_staff, p.rate],
      ['PhD', 'zed@example.org', '050-0000000', 'North', 'light sheet', 1, 75.5]
    );
    const log = await page.evaluate(() => DB.row('SELECT actor, command, entity_id FROM change_log ORDER BY id DESC LIMIT 1'));
    assert.deepEqual(log, { actor: 'ui', command: 'people.create', entity_id: p.id });
    // The new row is on screen, so the list re-rendered after the save.
    assert.equal(await page.locator(`[data-act="edit-person"][data-id="${p.id}"]`).count() > 0, true);
    assert.deepEqual(errors, []);
  });

  test('edit: the dialog opens with the stored values and saves a change', async () => {
    const p = await personByName("Zed O'Tester <b>");
    await page.click(`tr [data-act="edit-person"][data-id="${p.id}"]`);
    assert.equal(await page.inputValue('.modal #pe-name'), "Zed O'Tester <b>");
    assert.equal(await page.inputValue('.modal #pe-rate'), '75.5');
    await page.fill('.modal #pe-rate', '-1');
    await page.click('.modal [data-act="p-edit-save"]');
    assert.equal(await lastToast(), 'Rate cannot be negative');
    assert.equal(await modalCount(), 1);

    await page.fill('.modal #pe-rate', '80');
    await page.fill('.modal #pe-name', 'Zed Tester');
    await page.click('.modal [data-act="p-edit-save"]');
    assert.equal(await lastToast(), 'Person updated');
    assert.equal(await modalCount(), 0);
    const after = await page.evaluate((id) => DB.row('SELECT name, rate, type, email FROM people WHERE id=?', [id]), p.id);
    assert.deepEqual(after, { name: 'Zed Tester', rate: 80, type: 'PhD', email: 'zed@example.org' });
    assert.deepEqual(errors, []);
  });

  test('a person nothing refers to: a Delete confirmation with the red button on Cancel; Cancel keeps them, Delete removes them', async () => {
    await page.evaluate(() => { DB.run("INSERT INTO people (name, type) VALUES ('Ann O''Hara <i>', 'PhD')"); App.route('dashboard'); App.route('people'); });
    await page.waitForTimeout(200);
    const p = await personByName("Ann O'Hara <i>");
    const retire = `tr [data-act="retire-person"][data-id="${p.id}"]`;

    await page.click(retire);
    assert.equal(await page.textContent('.modal .head'), 'Delete Person');
    const body = await page.textContent('.modal .body');
    // Escaped exactly once: the quote and the angle brackets read as typed, not as &#39; or as a tag.
    assert.match(body, /^"Ann O'Hara <i>" isn't referenced by any project, milestone, booking or training record/);
    assert.equal(await page.evaluate(() => document.querySelector('.modal [data-act="no"]').classList.contains('btn-danger')), true);
    assert.equal(await page.textContent('.modal [data-act="yes"]'), 'Delete');
    await page.click('.modal [data-act="no"]');
    assert.ok(await personByName("Ann O'Hara <i>"), 'Cancel must keep the person');

    await page.click(retire);
    await page.click('.modal [data-act="yes"]');
    assert.equal(await lastToast(), 'Person deleted');
    assert.equal(await personByName("Ann O'Hara <i>"), null);
    assert.equal(await page.locator(retire).count(), 0);
    assert.deepEqual(errors, []);
  });

  test('leaving the screen with a confirmation open counts as Cancel, and saving still works afterwards', async () => {
    const id = await page.evaluate(() => DB.row('SELECT person_id AS id FROM meeting_people LIMIT 1').id);
    const retire = `tr [data-act="retire-person"][data-id="${id}"]`;
    await page.click(retire);
    assert.equal(await page.textContent('.modal .head'), 'Retire Person');
    // Navigate away and back while the confirmation is open: the app closes every dialog on a
    // route change. That has to settle the confirmation as "no" — otherwise the command that
    // asked is never finished, and every later save in this tab silently does nothing.
    await page.evaluate(() => { location.hash = '#/dashboard'; });
    await page.waitForTimeout(200);
    await page.evaluate(() => { location.hash = '#/people'; });
    await page.waitForTimeout(300);
    assert.equal(await modalCount(), 0);
    assert.equal(await page.evaluate((i) => DB.row('SELECT is_retired FROM people WHERE id=?', [i]).is_retired, id), 0, 'nothing was retired');

    await page.click(retire);
    assert.equal(await page.textContent('.modal .head'), 'Retire Person', 'the same button asks again');
    await page.click('.modal [data-act="no"]');

    await page.click('[data-act="add-person"]');
    await page.fill('.modal #p-name', 'After Navigation');
    await page.fill('.modal #p-email', 'after@example.org');
    await page.click('.modal [data-act="p-save"]');
    assert.equal(await lastToast(), 'Registered After Navigation');
    assert.ok(await personByName('After Navigation'));
    assert.deepEqual(errors, []);
  });

  test('a person with history: a Retire confirmation, then the flag is set and Restore clears it', async () => {
    const id = await page.evaluate(() => DB.row('SELECT person_id AS id FROM meeting_people LIMIT 1').id);
    const links = await page.evaluate((i) => DB.row('SELECT COUNT(*) AS c FROM meeting_people WHERE person_id=?', [i]).c, id);
    await page.click(`tr [data-act="retire-person"][data-id="${id}"]`);
    assert.equal(await page.textContent('.modal .head'), 'Retire Person');
    assert.equal(await page.textContent('.modal [data-act="yes"]'), 'Retire');
    assert.equal(await page.evaluate(() => document.querySelector('.modal [data-act="no"]').classList.contains('btn-danger')), false);
    await page.click('.modal [data-act="yes"]');
    assert.match(await lastToast(), / retired$/);
    assert.equal(await page.evaluate((i) => DB.row('SELECT is_retired FROM people WHERE id=?', [i]).is_retired, id), 1);
    assert.equal(await page.evaluate((i) => DB.row('SELECT COUNT(*) AS c FROM meeting_people WHERE person_id=?', [i]).c, id), links);

    await page.check('#people-retired-filter');
    await page.waitForTimeout(200);
    await page.click(`tr [data-act="restore-person"][data-id="${id}"]`);
    assert.match(await lastToast(), / restored$/);
    assert.equal(await page.evaluate((i) => DB.row('SELECT is_retired FROM people WHERE id=?', [i]).is_retired, id), 0);
    assert.deepEqual(errors, []);
  });

  /* ---- Owner's ruling P10: a person needs at least one of five identifiers ---- */
  const invalid = (sel) => page.evaluate((q) => document.querySelector(q).classList.contains('is-invalid'), sel);
  const IDS = ['email', 'mobile', 'workid', 'orcid', 'otherid'];

  test('P10: the dialog offers the five identifiers, and a person with none is refused: the owner\'s sentence, all five boxes marked, dialog open, nothing stored', async () => {
    const before = await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM people').c);
    await page.click('[data-act="add-person"]');
    const labels = await page.evaluate(() => [...document.querySelectorAll('.modal label[for^="p-"]')].map((l) => l.textContent.trim()));
    assert.deepEqual(labels, ['Email Address', 'Mobile', 'Work ID', 'ORCID iD', 'Other ID']);
    assert.match(await page.textContent('.modal'), /Fill in at least one of these five\./);
    await page.fill('.modal #p-name', 'No Identifier Nell');
    await page.click('.modal [data-act="p-save"]');
    assert.equal(await lastToast(), 'Give at least one of: email, mobile, work ID, ORCID iD or other ID.');
    for (const id of IDS) assert.equal(await invalid(`.modal #p-${id}`), true, id);
    assert.equal(await modalCount(), 1);
    assert.equal(await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM people').c), before);
    // A Work ID alone is enough, and every box reaches its column.
    await page.fill('.modal #p-workid', 'WK-77');
    await page.fill('.modal #p-otherid', 'visitor-3');
    await page.click('.modal [data-act="p-save"]');
    assert.equal(await lastToast(), 'Registered No Identifier Nell');
    const p = await personByName('No Identifier Nell');
    assert.deepEqual([p.email, p.mobile, p.work_id, p.orcid, p.other_id], ['', '', 'WK-77', '', 'visitor-3']);
    assert.deepEqual(errors, []);
  });

  test('P10: an ORCID iD typed as its address is stored with dashes; one that is not 16 characters is refused with its box marked', async () => {
    await page.click('[data-act="add-person"]');
    await page.fill('.modal #p-name', 'Orcid Olga');
    await page.fill('.modal #p-orcid', '1234');
    await page.click('.modal [data-act="p-save"]');
    assert.equal(await lastToast(), 'ORCID iD must be 16 characters: 15 digits and a final digit or X, for example 0000-0002-1825-0097.');
    assert.equal(await invalid('.modal #p-orcid'), true);
    assert.equal(await invalid('.modal #p-email'), false, 'only the ORCID box is marked');
    await page.fill('.modal #p-orcid', 'https://orcid.org/0000000212345678');
    await page.click('.modal [data-act="p-save"]');
    assert.equal((await personByName('Orcid Olga')).orcid, '0000-0002-1234-5678');
    assert.deepEqual(errors, []);
  });

  test('P10: the Edit dialog shows what is stored, and taking away the last identifier is refused; swapping it for another is not', async () => {
    await page.evaluate(() => DB.run("INSERT INTO people (name, type, email) VALUES ('Only Email Ed', 'PhD', 'ed@example.org')"));
    const id = (await personByName('Only Email Ed')).id;
    await page.evaluate(() => App.route('people'));
    await page.click(`tr [data-act="edit-person"][data-id="${id}"]`);
    assert.equal(await page.inputValue('.modal #pe-email'), 'ed@example.org');
    await page.fill('.modal #pe-email', '');
    await page.click('.modal [data-act="p-edit-save"]');
    assert.equal(await lastToast(), 'Give at least one of: email, mobile, work ID, ORCID iD or other ID.');
    assert.equal(await modalCount(), 1);
    assert.equal((await personByName('Only Email Ed')).email, 'ed@example.org');
    await page.fill('.modal #pe-workid', 'E-9');
    await page.click('.modal [data-act="p-edit-save"]');
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
    const p = await personByName('Only Email Ed');
    assert.deepEqual([p.email, p.work_id], ['', 'E-9']);
  });

  test('P10: a person saved with no identifier at all (an older record) can still be edited in the dialog, and the blank boxes are sent back unchanged', async () => {
    await page.evaluate(() => DB.run("INSERT INTO people (name, type, note) VALUES ('Old Timer Tom', 'PhD', 'old')"));
    const id = (await personByName('Old Timer Tom')).id;
    await page.evaluate(() => App.route('people'));
    await page.click(`tr [data-act="edit-person"][data-id="${id}"]`);
    await page.fill('.modal #pe-note', 'edited');
    await page.click('.modal [data-act="p-edit-save"]');
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
    assert.equal((await personByName('Old Timer Tom')).note, 'edited');
    assert.equal(await lastToast(), 'Person updated');
  });

  test('P10: the same Work ID under another name asks "Possible Duplicate" from the dialog', async () => {
    await page.evaluate(() => DB.run("INSERT INTO people (name, type, work_id) VALUES ('Twin Work Ida', 'PhD', 'DUP-1')"));
    await page.click('[data-act="add-person"]');
    await page.fill('.modal #p-name', 'Someone Else');
    await page.fill('.modal #p-workid', 'dup-1');
    await page.click('.modal [data-act="p-save"]');
    await page.waitForSelector('.modal-dim:last-of-type [data-act="yes"]');
    assert.equal(await page.textContent('.modal-dim:last-of-type .head'), 'Possible Duplicate');
    assert.match(await page.textContent('.modal-dim:last-of-type .body'), /already has this work ID\./);
    await page.click('.modal-dim:last-of-type [data-act="no"]');
    assert.equal(await personByName('Someone Else'), null);
  });

  test('P10: the profile shows Work ID, ORCID iD and Other ID, and the People search finds a person by them', async () => {
    await page.evaluate(() => DB.run("INSERT INTO people (name, type, work_id, orcid, other_id) VALUES ('Profile Pia', 'PhD', 'PW-5', '0000-0002-1825-0097', 'Badge-Pia')"));
    const id = (await personByName('Profile Pia')).id;
    await page.evaluate(() => App.route('people'));
    for (const [query, found] of [['pw-5', true], ['0000000218250097', true], ['0000-0002-1825-0097', true], ['badge-pia', true], ['no-such-id', false]]) {
      await page.fill('#people-search', query);
      await page.waitForTimeout(150);
      assert.equal(await page.evaluate(() => document.body.textContent.includes('Profile Pia')), found, query);
    }
    await page.evaluate((i) => App.route('person', i), id);
    await page.waitForTimeout(150);
    const text = await page.evaluate(() => [...document.querySelectorAll('.metadata-grid')].map((g) => g.textContent).join(' ').replace(/\s+/g, ' '));
    assert.match(text, /Work ID: PW-5/);
    assert.match(text, /ORCID iD: 0000-0002-1825-0097/);
    assert.match(text, /Other ID: Badge-Pia/);
    await page.evaluate(() => App.route('people'));
  });

  /* ---- Owner's ruling H1: hidden characters ---- */
  const goSettings = async () => { await page.evaluate(() => App.route('settings')); await page.waitForSelector('#security-flags-card'); };

  test('H1: a hidden character typed into a dialog is stored as "_", the toast says so, and the Security Flags card lists it', async () => {
    await page.evaluate(() => DB.run('DELETE FROM security_flags'));
    await page.click('[data-act="add-person"]');
    await page.fill('.modal #p-name', 'Zed‮Tester');
    await page.fill('.modal #p-email', 'zed.hidden@example.org');
    await page.click('.modal [data-act="p-save"]');
    assert.equal(await lastToast(), 'Registered Zed_Tester 1 hidden character was stored as _.');
    const p = await personByName('Zed_Tester');
    assert.ok(p, 'stored with an underscore, not the hidden character');
    await goSettings();
    const row = await page.evaluate(() => [...document.querySelectorAll('#security-flags-table tbody tr td')].map((td) => td.textContent.trim()));
    assert.equal(row[1], 'Person at This Computer');
    assert.equal(row[2], 'Add Person');
    assert.equal(row[3], `Person #${p.id}`);
    assert.equal(row[4], 'name');
    assert.equal(row[5], '1');
    assert.equal(await page.evaluate(() => document.body.textContent.includes('‮')), false, 'the flag shows no hidden text');
    assert.deepEqual(errors, []);
  });

  test('H1: a refused save is flagged too, with the field named', async () => {
    await page.evaluate(() => DB.run('DELETE FROM security_flags'));
    await page.click('[data-act="add-person"]');
    await page.fill('.modal #p-name', 'Refused⁠Rita');       // no identifier: refused
    await page.click('.modal [data-act="p-save"]');
    assert.match(await lastToast(), /^Give at least one of/);
    assert.deepEqual(await page.evaluate(() => DB.rows('SELECT command, field, count FROM security_flags')), [{ command: 'people.create', field: 'name', count: 1 }]);
  });

  test('H1: Clear Flags needs Admin Mode: disabled with a hint when off, refused if switched back on from the page, and it empties the list when on', async () => {
    await page.evaluate(() => { DB.run('DELETE FROM security_flags'); DB.run("INSERT INTO security_flags (at, actor, command, entity, entity_id, field, kind, count) VALUES ('2026-06-01T10:00:00.000Z','ai','bookings.create','meetings',4,'title','hidden-characters',2)"); });
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '0'); });
    await goSettings();
    const row = await page.evaluate(() => [...document.querySelectorAll('#security-flags-table tbody tr td')].map((td) => td.textContent.trim()));
    assert.deepEqual(row.slice(1), ['Assistant', 'New Booking', 'Booking #4', 'title', '2']);
    assert.equal(await page.isDisabled('[data-act="clear-security-flags"]'), true);
    assert.match(await page.getAttribute('[data-act="clear-security-flags"]', 'title'), /^Turn on Admin Mode \(the switch in the top bar\) to clear the security flags\.$/);
    await page.evaluate(() => { const b = document.querySelector('[data-act="clear-security-flags"]'); b.disabled = false; b.click(); });
    await page.waitForTimeout(200);
    assert.equal(await lastToast(), 'Turn on Admin Mode (the switch in the top bar) to clear the security flags.');
    assert.equal(await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM security_flags').c), 1, 'nothing was cleared');
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '1'); App.route('settings'); });
    await page.waitForSelector('[data-act="clear-security-flags"]:not([disabled])');
    await page.click('[data-act="clear-security-flags"]');
    await page.waitForSelector('#security-flags-empty');
    assert.equal(await page.textContent('#security-flags-empty'), 'Nothing has been flagged.');
    assert.equal(await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM security_flags').c), 0);
  });

  test('H1: a person registered from inside New Project (the inline form) is cleaned and flagged the same way, and without an identifier it is refused with all five boxes marked', async () => {
    await page.evaluate(() => { DB.run('DELETE FROM security_flags'); App.route('projects'); });
    await page.click('[data-act="new-project"]');
    await page.fill('.modal #np-title', 'Inline Identifier Project');
    await page.fill('.modal #np-p-last', 'Inliner\u2060');
    await page.click('.modal [data-act="np-save"]');
    assert.equal(await lastToast(), 'Give at least one of: email, mobile, work ID, ORCID iD or other ID.');
    for (const id of IDS) assert.equal(await invalid(`.modal #np-p-${id}`), true, id);
    assert.equal(await page.evaluate(() => DB.row("SELECT COUNT(*) AS c FROM projects WHERE title='Inline Identifier Project'").c), 0);
    await page.fill('.modal #np-p-workid', 'INL-1');
    await page.click('.modal [data-act="np-save"]');
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0);
    const pi = await personByName('Inliner_');
    assert.equal(pi.work_id, 'INL-1');
    assert.equal(await page.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM security_flags WHERE command=\'projects.create\'').c), 2, 'the refused try and the saved one, each flagged once');
  });
});
