/* commands-instruments.spec.js — the Instrument and Instrument Training dialogs, driven through a
 * real browser.
 *
 * The rules themselves are proven in test/unit/commands-instruments.test.js. What only a browser
 * can show is the other half: that each dialog hands its command the right fields, that a refusal
 * leaves the dialog open with the field marked and nothing stored, that a confirmation appears
 * (red button on Cancel for a destructive one) with a name escaped exactly once, and that the
 * refusals this layer added are the ones a person actually meets.
 */
'use strict';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, setFlagScript, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('Instrument and training dialogs save through the command layer', { skip }, () => {
  let browser, srv, page;
  let demoTraining = [];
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
    // The demo's own training records, before any fixture is added (the upgrade sweep below).
    demoTraining = await page.evaluate(() => DB.rows('SELECT id FROM person_instrument_training ORDER BY id').map((r) => r.id));
    // Fixtures that differ from each other in exactly one way.
    await page.evaluate(() => {
      DB.run("INSERT INTO people (name, type, is_staff, is_retired) VALUES ('Sue Staff','Facility Staff',1,0)");
      DB.run("INSERT INTO people (name, type, is_staff, is_retired) VALUES ('Rex Retired','Facility Staff',1,1)");
      DB.run("INSERT INTO people (name, type, is_staff, is_retired) VALUES ('Nora Nonstaff','PhD',0,0)");
      DB.run("INSERT INTO people (name, type, is_staff, is_retired) VALUES ('Tom Trainee','PhD',0,0)");
      DB.run("INSERT INTO pricing_tiers (name, overhead_pct, is_retired) VALUES ('Spec Tier',0,0)");
    });
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => { UI.storage.setItem('admin-mode', '1'); UI.closeAllModals(); });
    await page.evaluate(() => App.route('instruments'));
    await page.waitForTimeout(150);
  });

  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });
  const instByName = (name) => page.evaluate((n) => DB.row('SELECT * FROM instruments WHERE name=?', [n]), name);
  const personId = (name) => page.evaluate((n) => DB.row('SELECT id FROM people WHERE name=?', [n]).id, name);
  const modalCount = () => page.evaluate(() => document.querySelectorAll('.modal').length);
  const countRows = (table) => page.evaluate((t) => DB.row(`SELECT COUNT(*) AS c FROM ${t}`).c, table);
  const lastLog = () => page.evaluate(() => DB.row('SELECT actor, command, entity_id FROM change_log ORDER BY id DESC LIMIT 1'));
  const invalid = (sel) => page.evaluate((s) => document.querySelector(s).classList.contains('is-invalid'), sel);
  const isDanger = (act) => page.evaluate((a) => document.querySelector(`.modal [data-act="${a}"]`).classList.contains('btn-danger'), act);
  const setSupervisors = (kind, ids) => page.evaluate(([k, v]) => document.querySelector(`.modal .token-picker[data-kind="${k}"]`)._setSelected(v), [kind, ids]);
  const supervisorsOf = (id) => page.evaluate((i) => DB.rows('SELECT person_id FROM instrument_staff WHERE instrument_id=? ORDER BY person_id', [i]).map((r) => r.person_id), id);

  /* ------------------------------ Add Instrument ------------------------------ */

  test('add: a blank name is refused with the field marked; nothing is stored', async () => {
    const before = await countRows('instruments');
    await page.click('[data-act="add-instrument"]');
    await page.click('.modal [data-act="i-save"]');
    assert.equal(await lastToast(), 'Instrument name required');
    assert.equal(await invalid('.modal #i-name'), true);
    assert.equal(await modalCount(), 1);
    assert.equal(await countRows('instruments'), before);
    assert.deepEqual(errors, []);
  });

  test('add: editing the minimum clears the red marker on the maximum too (and the other way round)', async () => {
    await page.click('[data-act="add-instrument"]');
    await page.fill('.modal #i-name', 'Never Saved Either');
    await page.fill('.modal #i-min-duration', '60');
    await page.fill('.modal #i-max-duration', '30');
    await page.click('.modal [data-act="i-save"]');
    assert.equal(await invalid('.modal #i-max-duration'), true);
    await page.fill('.modal #i-min-duration', '20');
    assert.equal(await invalid('.modal #i-max-duration'), false, 'fixing Min also clears the marker on Max');
    await page.fill('.modal #i-min-duration', '60');
    await page.click('.modal [data-act="i-save"]');
    assert.equal(await invalid('.modal #i-max-duration'), true);
    await page.fill('.modal #i-max-duration', '90');
    assert.equal(await invalid('.modal #i-max-duration'), false);
    assert.equal(await invalid('.modal #i-min-duration'), false);
    assert.equal(await modalCount(), 1);
    assert.deepEqual(errors, []);
  });

  test('add: a maximum duration below the minimum is refused, and the field is marked', async () => {
    const before = await countRows('instruments');
    await page.click('[data-act="add-instrument"]');
    await page.fill('.modal #i-name', 'Never Saved');
    await page.fill('.modal #i-min-duration', '60');
    await page.fill('.modal #i-max-duration', '30');
    await page.click('.modal [data-act="i-save"]');
    assert.equal(await lastToast(), 'Maximum duration cannot be shorter than the minimum duration');
    assert.equal(await invalid('.modal #i-max-duration'), true);
    assert.equal(await modalCount(), 1);
    assert.equal(await countRows('instruments'), before);
    assert.deepEqual(errors, []);
  });

  test('add: a negative cost is refused', async () => {
    await page.click('[data-act="add-instrument"]');
    await page.fill('.modal #i-name', 'Never Saved');
    await page.fill('.modal #i-cost', '-5');
    await page.click('.modal [data-act="i-save"]');
    assert.equal(await lastToast(), 'Cost cannot be negative');
    assert.equal(await invalid('.modal #i-cost'), true);
    assert.equal(await modalCount(), 1);
    assert.deepEqual(errors, []);
  });

  test('add: the supervisor picker offers only active facility staff', async () => {
    await page.click('[data-act="add-instrument"]');
    const offered = await page.evaluate(() => [...document.querySelectorAll('.modal .token-picker[data-kind="supervisor"] .token-select option')].map((o) => o.textContent));
    const joined = offered.join('|');
    assert.match(joined, /Sue Staff/);
    assert.doesNotMatch(joined, /Rex Retired/);
    assert.doesNotMatch(joined, /Nora Nonstaff/);
  });

  test('add: every field reaches the database, supervisors are linked, the change is logged', async () => {
    const sue = await personId('Sue Staff');
    await page.click('[data-act="add-instrument"]');
    await page.fill('.modal #i-name', "  Scope O'Test <b> ");
    await page.selectOption('.modal #i-kind', { index: 1 });
    const kind = await page.inputValue('.modal #i-kind');
    await page.selectOption('.modal #i-status', 'Maintenance');
    await page.fill('.modal #i-location', ' Room 9 ');
    await page.fill('.modal #i-note', ' 488nm ');
    await page.fill('.modal #i-cost', '42.5');
    await page.fill('.modal #i-min-duration', '15');
    await page.fill('.modal #i-max-duration', '120');
    await page.fill('.modal #i-min-gap', '10');
    await page.fill('.modal #i-min-notice', '1.5');
    await setSupervisors('supervisor', [sue]);
    await page.click('.modal [data-act="i-save"]');

    assert.equal(await lastToast(), 'Instrument added');
    assert.equal(await modalCount(), 0);
    const i = await instByName("Scope O'Test <b>");
    assert.ok(i, 'the name is stored trimmed and unescaped');
    assert.deepEqual(
      [i.kind, i.status, i.location, i.note, i.cost, i.cost_unit, i.min_duration_mins, i.max_duration_mins, i.min_gap_mins, i.min_notice_hours],
      [kind, 'Maintenance', 'Room 9', '488nm', 42.5, 'time', 15, 120, 10, 1.5]
    );
    assert.deepEqual(await supervisorsOf(i.id), [sue]);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'instruments.create', entity_id: i.id });
    assert.equal(await page.locator(`[data-act="edit-instrument"][data-id="${i.id}"]`).count() > 0, true, 'the list re-rendered');
    assert.deepEqual(errors, []);
  });

  test('add: a same-name instrument asks "Duplicate Name" first; Cancel adds nothing, Continue adds it', async () => {
    const before = await countRows('instruments');
    await page.click('[data-act="add-instrument"]');
    await page.fill('.modal #i-name', "scope o'test <B>");
    await page.click('.modal [data-act="i-save"]');
    assert.equal(await page.textContent('.modal-dim:last-child .head'), 'Duplicate Name');
    assert.match(await page.textContent('.modal-dim:last-child .body'), /^There is already an instrument named "Scope O'Test <b>"\. Continue anyway\?/);
    assert.equal(await page.textContent('.modal-dim:last-child [data-act="yes"]'), 'Continue');
    await page.click('.modal-dim:last-child [data-act="no"]');
    assert.equal(await countRows('instruments'), before);
    assert.equal(await modalCount(), 1, 'the add dialog stays open');

    await page.click('.modal [data-act="i-save"]');
    await page.click('.modal-dim:last-child [data-act="yes"]');
    assert.equal(await lastToast(), 'Instrument added');
    assert.equal(await countRows('instruments'), before + 1);
    assert.equal(await modalCount(), 0);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Edit Instrument ------------------------------ */

  test('edit: opens with stored values, refuses a bad change, then saves and keeps supervisors', async () => {
    const i = await instByName("Scope O'Test <b>");
    const sue = await personId('Sue Staff');
    await page.click(`tr [data-act="edit-instrument"][data-id="${i.id}"]`);
    assert.equal(await page.inputValue('.modal #ie-name'), "Scope O'Test <b>");
    assert.equal(await page.inputValue('.modal #ie-cost'), '42.5');

    await page.fill('.modal #ie-name', '');
    await page.click('.modal [data-act="i-edit-save"]');
    assert.equal(await lastToast(), 'Instrument name required');
    assert.equal(await invalid('.modal #ie-name'), true);
    assert.equal(await modalCount(), 1);

    await page.fill('.modal #ie-name', "Scope O'Test <b>");
    await page.fill('.modal #ie-max-duration', '5');
    await page.click('.modal [data-act="i-edit-save"]');
    assert.equal(await lastToast(), 'Maximum duration cannot be shorter than the minimum duration');
    assert.equal(await invalid('.modal #ie-max-duration'), true);
    assert.equal((await instByName("Scope O'Test <b>")).max_duration_mins, 120, 'nothing was stored');

    await page.fill('.modal #ie-max-duration', '90');
    await page.fill('.modal #ie-cost', '50');
    await page.selectOption('.modal #ie-status', 'Available');
    await page.click('.modal [data-act="i-edit-save"]');
    assert.equal(await lastToast(), 'Instrument updated');
    assert.equal(await modalCount(), 0);
    const after = await instByName("Scope O'Test <b>");
    assert.deepEqual([after.cost, after.max_duration_mins, after.status, after.min_notice_hours], [50, 90, 'Available', 1.5]);
    assert.deepEqual(await supervisorsOf(i.id), [sue]);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'instruments.update', entity_id: i.id });
    assert.deepEqual(errors, []);
  });

  test('edit: a supervisor who has since retired stays on the instrument when other fields are saved', async () => {
    const rex = await personId('Rex Retired');
    const iid = await page.evaluate((r) => {
      DB.run("INSERT INTO instruments (name, status) VALUES ('Rex Scope', 'Available')");
      const id = DB.row("SELECT id FROM instruments WHERE name='Rex Scope'").id;
      DB.run('INSERT INTO instrument_staff (instrument_id, person_id) VALUES (?,?)', [id, r]);
      App.route('dashboard'); App.route('instruments');
      return id;
    }, rex);
    await page.waitForTimeout(150);
    await page.click(`tr [data-act="edit-instrument"][data-id="${iid}"]`);
    await page.fill('.modal #ie-location', 'Basement');
    await page.click('.modal [data-act="i-edit-save"]');
    assert.equal(await lastToast(), 'Instrument updated');
    assert.deepEqual(await supervisorsOf(iid), [rex]);
    assert.deepEqual(errors, []);
  });

  test('edit: per-tier rate inputs are in the form; blank clears an override; a negative is refused and marked', async () => {
    const i = await instByName("Scope O'Test <b>");
    const tier = await page.evaluate(() => DB.row("SELECT id FROM pricing_tiers WHERE name='Spec Tier'").id);
    // Editing an instrument needs Admin Mode as a whole (ruling A1), so the rows are always in the
    // form, and saving something else leaves an existing override as it is.
    await page.evaluate(([id, t]) => DB.setInstrumentTierRate(id, t, 7), [i.id, tier]);
    await page.click(`tr [data-act="edit-instrument"][data-id="${i.id}"]`);
    assert.ok(await page.locator('.modal .tier-rate-input').count() > 0);
    await page.click('.modal [data-act="i-edit-save"]');
    assert.equal(await lastToast(), 'Instrument updated');
    assert.equal(await page.evaluate(([id, t]) => DB.listInstrumentTierRates(id).filter((r) => r.tier_id === t).length, [i.id, tier]), 1);

    await page.evaluate(() => UI.storage.setItem('admin-mode', '1'));
    await page.evaluate(() => { App.route('dashboard'); App.route('instruments'); });
    await page.waitForTimeout(150);
    await page.click(`tr [data-act="edit-instrument"][data-id="${i.id}"]`);
    const input = `.modal .tier-rate-input[data-tier-id="${tier}"]`;
    assert.equal(await page.inputValue(input), '7');
    await page.fill(input, '-2');
    await page.click('.modal [data-act="i-edit-save"]');
    assert.equal(await lastToast(), 'Tier Rate cannot be negative');
    assert.equal(await invalid(input), true);
    assert.equal(await modalCount(), 1);
    assert.equal(await page.evaluate(([id, t]) => DB.listInstrumentTierRates(id).find((r) => r.tier_id === t).cost, [i.id, tier]), 7);

    await page.fill(input, '12.5');
    await page.click('.modal [data-act="i-edit-save"]');
    assert.equal(await page.evaluate(([id, t]) => DB.listInstrumentTierRates(id).find((r) => r.tier_id === t).cost, [i.id, tier]), 12.5);

    await page.click(`tr [data-act="edit-instrument"][data-id="${i.id}"]`);
    await page.fill(input, '');
    await page.click('.modal [data-act="i-edit-save"]');
    assert.equal(await page.evaluate(([id, t]) => DB.listInstrumentTierRates(id).filter((r) => r.tier_id === t).length, [i.id, tier]), 0);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Retire, delete, restore ------------------------------ */

  test('an instrument nothing refers to: a Delete confirmation, red button on Cancel; Cancel keeps it, Delete removes it', async () => {
    const sue = await personId('Sue Staff');
    await page.evaluate((s) => {
      DB.run("INSERT INTO instruments (name) VALUES ('Del O''Hara <i>')");
      const id = DB.row("SELECT id FROM instruments WHERE name='Del O''Hara <i>'").id;
      DB.run('INSERT INTO instrument_staff (instrument_id, person_id) VALUES (?,?)', [id, s]);
      App.route('dashboard'); App.route('instruments');
    }, sue);
    await page.waitForTimeout(200);
    const i = await instByName("Del O'Hara <i>");
    const btn = `tr [data-act="retire-instrument"][data-id="${i.id}"]`;

    await page.click(btn);
    assert.equal(await page.textContent('.modal .head'), 'Delete Instrument');
    assert.match(await page.textContent('.modal .body'), /^"Del O'Hara <i>" isn't assigned to any project, milestone, booking or training record/);
    assert.equal(await isDanger('no'), true);
    assert.equal(await isDanger('yes'), false);
    assert.equal(await page.textContent('.modal [data-act="yes"]'), 'Delete');
    await page.click('.modal [data-act="no"]');
    assert.ok(await instByName("Del O'Hara <i>"), 'Cancel must keep it');

    await page.click(btn);
    await page.click('.modal [data-act="yes"]');
    assert.equal(await lastToast(), 'Instrument deleted');
    assert.equal(await instByName("Del O'Hara <i>"), null);
    assert.deepEqual(await supervisorsOf(i.id), [], 'its supervisor rows went with it');
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'instruments.retire', entity_id: i.id });
    assert.equal(await page.locator(btn).count(), 0);
    assert.deepEqual(errors, []);
  });

  test('an instrument with history: a Retire confirmation (neutral Cancel), then Restore; the two buttons are never shown together', async () => {
    const id = await page.evaluate(() => DB.row('SELECT instrument_id AS id FROM meeting_instruments LIMIT 1').id);
    const links = await page.evaluate((i) => DB.row('SELECT COUNT(*) AS c FROM meeting_instruments WHERE instrument_id=?', [i]).c, id);
    const retire = `tr [data-act="retire-instrument"][data-id="${id}"]`;
    const restore = `tr [data-act="restore-instrument"][data-id="${id}"]`;
    assert.equal(await page.locator(retire).count(), 1);
    assert.equal(await page.locator(restore).count(), 0);

    await page.click(retire);
    assert.equal(await page.textContent('.modal .head'), 'Retire Instrument');
    assert.equal(await page.textContent('.modal [data-act="yes"]'), 'Retire');
    assert.equal(await isDanger('no'), false);
    await page.click('.modal [data-act="no"]');
    assert.equal(await page.evaluate((i) => DB.row('SELECT is_retired FROM instruments WHERE id=?', [i]).is_retired, id), 0, 'Cancel leaves it');

    await page.click(retire);
    await page.click('.modal [data-act="yes"]');
    assert.match(await lastToast(), / retired$/);
    assert.equal(await page.evaluate((i) => DB.row('SELECT is_retired FROM instruments WHERE id=?', [i]).is_retired, id), 1);
    assert.equal(await page.evaluate((i) => DB.row('SELECT COUNT(*) AS c FROM meeting_instruments WHERE instrument_id=?', [i]).c, id), links);

    await page.check('#inst-retired-filter');
    await page.waitForTimeout(200);
    assert.equal(await page.locator(retire).count(), 0);
    await page.click(restore);
    assert.match(await lastToast(), / restored$/);
    assert.equal(await page.evaluate((i) => DB.row('SELECT is_retired FROM instruments WHERE id=?', [i]).is_retired, id), 0);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Instrument training ------------------------------ */

  const openProfile = async (name) => {
    const id = await personId(name);
    await page.evaluate((i) => App.route('person', i), id);
    await page.waitForTimeout(200);
    return id;
  };

  test('training: a blank instrument, then an expiry before the training date, are refused; nothing is stored', async () => {
    await openProfile('Tom Trainee');
    const before = await countRows('person_instrument_training');
    await page.click('[data-act="training-add"]');
    await page.click('.modal [data-act="training-save"]');
    assert.equal(await lastToast(), 'Choose an instrument');
    assert.equal(await invalid('.modal #tr-instrument'), true);
    assert.equal(await modalCount(), 1);

    await page.selectOption('.modal #tr-instrument', { index: 1 });
    await page.fill('.modal #tr-trained-on', '2026-03-10');
    await page.fill('.modal #tr-expires-on', '2026-03-01');
    await page.click('.modal [data-act="training-save"]');
    assert.equal(await lastToast(), 'Expiry cannot be before the training date');
    assert.equal(await invalid('.modal #tr-expires-on'), true);
    assert.equal(await modalCount(), 1);

    await page.fill('.modal #tr-trained-on', '');
    await page.fill('.modal #tr-expires-on', '');
    await page.click('.modal [data-act="training-save"]');
    assert.equal(await lastToast(), 'Training date required');
    assert.equal(await invalid('.modal #tr-trained-on'), true);
    assert.equal(await countRows('person_instrument_training'), before);
    assert.deepEqual(errors, []);
  });

  test('training: the trainer list never offers the trainee, and every field reaches the database', async () => {
    const tom = await openProfile('Tom Trainee');
    const sue = await personId('Sue Staff');
    const inst = await page.evaluate(() => DB.row("SELECT id FROM instruments WHERE name=\"Scope O'Test <b>\"").id);
    await page.click('[data-act="training-add"]');
    const trainers = await page.evaluate(() => [...document.querySelectorAll('.modal #tr-trainer option')].map((o) => o.textContent));
    assert.equal(trainers.includes('Tom Trainee'), false);
    assert.equal(trainers.includes('Sue Staff'), true);

    await page.selectOption('.modal #tr-instrument', String(inst));
    await page.selectOption('.modal #tr-level', 'Super User');
    await page.fill('.modal #tr-trained-on', '2026-03-10');
    await page.selectOption('.modal #tr-trainer', String(sue));
    await page.fill('.modal #tr-expires-on', '2027-03-10');
    await page.fill('.modal #tr-note', ' first session ');
    await page.click('.modal [data-act="training-save"]');

    assert.equal(await lastToast(), 'Training record saved');
    assert.equal(await modalCount(), 0);
    const t = await page.evaluate((p) => DB.row('SELECT * FROM person_instrument_training WHERE person_id=? ORDER BY id DESC LIMIT 1', [p]), tom);
    assert.deepEqual(
      [t.instrument_id, t.level, t.trained_on, t.trainer_id, t.expires_on, t.note],
      [inst, 'Super User', '2026-03-10', sue, '2027-03-10', 'first session']
    );
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'training.create', entity_id: t.id });
    assert.equal(await page.locator(`[data-act="training-edit"][data-id="${t.id}"]`).count(), 1, 'the profile re-rendered');
    assert.deepEqual(errors, []);
  });

  test('training edit: opens with the stored record, saves a change, and the trainee does not change', async () => {
    const tom = await openProfile('Tom Trainee');
    const t = await page.evaluate((p) => DB.row('SELECT * FROM person_instrument_training WHERE person_id=?', [p]), tom);
    await page.click(`[data-act="training-edit"][data-id="${t.id}"]`);
    assert.equal(await page.inputValue('.modal #tr-level'), 'Super User');
    assert.equal(await page.inputValue('.modal #tr-expires-on'), '2027-03-10');
    await page.fill('.modal #tr-expires-on', '2026-01-01');
    await page.click('.modal [data-act="training-save"]');
    assert.equal(await lastToast(), 'Expiry cannot be before the training date');
    assert.equal(await modalCount(), 1);

    await page.fill('.modal #tr-expires-on', '');
    await page.selectOption('.modal #tr-trainer', '');
    await page.selectOption('.modal #tr-level', 'Regular');
    await page.click('.modal [data-act="training-save"]');
    assert.equal(await lastToast(), 'Training record saved');
    assert.equal(await modalCount(), 0);
    const after = await page.evaluate((i) => DB.row('SELECT * FROM person_instrument_training WHERE id=?', [i]), t.id);
    assert.deepEqual([after.person_id, after.level, after.trainer_id, after.expires_on], [tom, 'Regular', null, '']);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'training.update', entity_id: t.id });
    assert.deepEqual(errors, []);
  });

  test('training edit: dates stored as 2026/11/05 survive an edit of the note; a shown expiry that is cleared is cleared', async () => {
    const tom = await openProfile('Tom Trainee');
    const rec = await page.evaluate((p) => {
      const inst = DB.row('SELECT instrument_id AS i FROM person_instrument_training WHERE person_id=?', [p]).i;
      DB.run("INSERT INTO person_instrument_training (person_id, instrument_id, level, trained_on, expires_on, note) VALUES (?,?,?,?,?,?)", [p, inst, 'Basic', '2026/11/05', '2027/01/09', 'odd']);
      return DB.row('SELECT last_insert_rowid() AS id').id;
    }, tom);
    await openProfile('Tom Trainee');
    await page.click(`[data-act="training-edit"][data-id="${rec}"]`);
    assert.equal(await page.inputValue('.modal #tr-trained-on'), '', 'the input cannot show it');
    await page.fill('.modal #tr-note', 'odd, noted');
    await page.click('.modal [data-act="training-save"]');
    assert.equal(await lastToast(), 'Training record saved');
    const row = () => page.evaluate((i) => DB.row('SELECT trained_on, expires_on, note FROM person_instrument_training WHERE id=?', [i]), rec);
    assert.deepEqual(await row(), { trained_on: '2026/11/05', expires_on: '2027/01/09', note: 'odd, noted' });

    await page.evaluate((i) => DB.run("UPDATE person_instrument_training SET trained_on='2026-03-10', expires_on='2027-03-10' WHERE id=?", [i]), rec);
    await openProfile('Tom Trainee');
    await page.click(`[data-act="training-edit"][data-id="${rec}"]`);
    assert.equal(await page.inputValue('.modal #tr-expires-on'), '2027-03-10');
    await page.fill('.modal #tr-expires-on', '');
    await page.click('.modal [data-act="training-save"]');
    assert.deepEqual(await row(), { trained_on: '2026-03-10', expires_on: '', note: 'odd, noted' });
    assert.deepEqual(errors, []);
  });

  /* An old record is editable (CLAUDE.md, "Sent versus changed"): the Edit dialog sends both dates back
     every time, and a rule that fired on "was it sent" refused the demo's own record #8 (no training
     day recorded) for any edit at all, even of its note. */
  const openTrainingEdit = async (id) => {
    await page.evaluate((i) => {
      document.querySelectorAll('.modal-dim').forEach((d) => d.remove());
      const b = document.createElement('button');
      b.dataset.act = 'training-edit'; b.dataset.id = String(i);
      document.body.appendChild(b); b.click(); b.remove();
    }, id);
    await page.waitForSelector('.modal #tr-note');
  };
  test('training edit: the demo\'s record with no training day opens blank, saves a note change, and its dates stay exactly as stored', async () => {
    const rec = await page.evaluate(() => DB.row('SELECT * FROM person_instrument_training WHERE trained_on IS NULL ORDER BY id LIMIT 1'));
    assert.ok(rec, 'the demo carries a record with no training day');
    await openTrainingEdit(rec.id);
    assert.equal(await page.inputValue('.modal #tr-trained-on'), '', 'a blank stored day is shown blank, not replaced by today');
    await page.fill('.modal #tr-note', rec.note + ' (checked)');
    await page.click('.modal [data-act="training-save"]');
    assert.equal(await lastToast(), 'Training record saved');
    const after = await page.evaluate((i) => DB.row('SELECT * FROM person_instrument_training WHERE id=?', [i]), rec.id);
    assert.deepEqual(after, Object.assign({}, rec, { note: rec.note + ' (checked)' }), 'nothing but the note moved — the NULL stayed NULL');
    // putting a day in is accepted; blanking it again is refused with the dialog's words
    await openTrainingEdit(rec.id);
    await page.fill('.modal #tr-trained-on', '2026-02-03');
    await page.click('.modal [data-act="training-save"]');
    assert.equal(await lastToast(), 'Training record saved');
    await openTrainingEdit(rec.id);
    await page.fill('.modal #tr-trained-on', '');
    await page.click('.modal [data-act="training-save"]');
    assert.equal(await lastToast(), 'Training date required');
    assert.equal(await invalid('.modal #tr-trained-on'), true);
    assert.deepEqual(errors, []);
  });

  test('training edit: an expiry stored before the training day lets the note change; moving a date without fixing the pair is refused and marked', async () => {
    const tom = await openProfile('Tom Trainee');
    const rec = await page.evaluate((p) => {
      const inst = DB.row('SELECT instrument_id AS i FROM person_instrument_training WHERE person_id=?', [p]).i;
      DB.run("INSERT INTO person_instrument_training (person_id, instrument_id, level, trained_on, expires_on, note) VALUES (?,?,?,?,?,?)", [p, inst, 'Regular', '2026-05-01', '2026-01-01', 'backwards']);
      return DB.row('SELECT last_insert_rowid() AS id').id;
    }, tom);
    await openTrainingEdit(rec);
    await page.fill('.modal #tr-note', 'backwards, noted');
    await page.click('.modal [data-act="training-save"]');
    assert.equal(await lastToast(), 'Training record saved');
    const row = () => page.evaluate((i) => DB.row('SELECT trained_on, expires_on, note FROM person_instrument_training WHERE id=?', [i]), rec);
    assert.deepEqual(await row(), { trained_on: '2026-05-01', expires_on: '2026-01-01', note: 'backwards, noted' });
    await openTrainingEdit(rec);
    await page.fill('.modal #tr-trained-on', '2026-06-01');
    await page.click('.modal [data-act="training-save"]');
    assert.equal(await lastToast(), 'Expiry cannot be before the training date');
    assert.equal(await invalid('.modal #tr-trained-on'), true, 'the date that moved is the one marked');
    assert.deepEqual(await row(), { trained_on: '2026-05-01', expires_on: '2026-01-01', note: 'backwards, noted' });
    assert.deepEqual(errors, []);
  });

  test('upgrade check: every training record the demo carries opens in Edit and saves a one-word change to its note, with no refusal', async () => {
    assert.ok(demoTraining.length >= 8, 'the demo has its training records');
    const refused = [];
    for (const id of demoTraining) {
      const before = await page.evaluate((i) => DB.row('SELECT * FROM person_instrument_training WHERE id=?', [i]), id);
      await openTrainingEdit(id);
      const noted = ((before.note || '') + ' ok').trim();
      await page.fill('.modal #tr-note', noted);
      await page.click('.modal [data-act="training-save"]');
      const toast = await lastToast();
      const after = await page.evaluate((i) => DB.row('SELECT * FROM person_instrument_training WHERE id=?', [i]), id);
      if (toast !== 'Training record saved') refused.push(`#${id}: ${toast}`);
      else assert.deepEqual(after, Object.assign({}, before, { note: noted }), `#${id}: only the note moved`);
    }
    assert.deepEqual(refused, []);
    assert.deepEqual(errors, []);
  });

  test('training delete: a Remove confirmation, red button on Cancel, name escaped once; Cancel keeps, Remove deletes', async () => {
    const tom = await openProfile('Tom Trainee');
    const t = await page.evaluate((p) => DB.row('SELECT * FROM person_instrument_training WHERE person_id=?', [p]), tom);
    const btn = `[data-act="training-del"][data-id="${t.id}"]`;
    await page.click(btn);
    assert.equal(await page.textContent('.modal .head'), 'Remove Training Record');
    assert.equal(await page.textContent('.modal .body'), `Remove the Regular training record on "Scope O'Test <b>"? This cannot be undone.`);
    assert.equal(await isDanger('no'), true);
    assert.equal(await page.textContent('.modal [data-act="yes"]'), 'Remove');
    await page.click('.modal [data-act="no"]');
    assert.equal(await page.evaluate((i) => DB.row('SELECT COUNT(*) AS c FROM person_instrument_training WHERE id=?', [i]).c, t.id), 1);

    await page.click(btn);
    await page.click('.modal [data-act="yes"]');
    assert.equal(await lastToast(), 'Training record removed');
    assert.equal(await page.evaluate((i) => DB.row('SELECT COUNT(*) AS c FROM person_instrument_training WHERE id=?', [i]).c, t.id), 0);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'training.delete', entity_id: t.id });
    assert.equal(await page.locator(btn).count(), 0);
    assert.deepEqual(errors, []);
  });

  test('a retired person: no Add Training button, but an existing record can still be edited and removed', async () => {
    const rex = await personId('Rex Retired');
    const inst = await page.evaluate(() => DB.row('SELECT id FROM instruments WHERE is_retired=0 LIMIT 1').id);
    const tid = await page.evaluate(([p, i]) => {
      DB.run("INSERT INTO person_instrument_training (person_id, instrument_id, level, trained_on, trainer_id, expires_on, note) VALUES (?,?,'Regular','2026-01-05',NULL,'','old')", [p, i]);
      return DB.row('SELECT MAX(id) AS id FROM person_instrument_training').id;
    }, [rex, inst]);
    await openProfile('Rex Retired');
    assert.equal(await page.locator('[data-act="training-add"]').count(), 0);

    await page.click(`[data-act="training-edit"][data-id="${tid}"]`);
    await page.fill('.modal #tr-note', 'still editable');
    await page.click('.modal [data-act="training-save"]');
    assert.equal(await lastToast(), 'Training record saved');
    assert.equal(await page.evaluate((i) => DB.row('SELECT note FROM person_instrument_training WHERE id=?', [i]).note, tid), 'still editable');

    await page.click(`[data-act="training-del"][data-id="${tid}"]`);
    await page.click('.modal [data-act="yes"]');
    assert.equal(await lastToast(), 'Training record removed');
    assert.equal(await page.locator('[data-act="training-add"]').count(), 0);
    assert.deepEqual(errors, []);
  });

  test('an instrument whose stored status is not one of the four built-in ones keeps it through an unrelated edit', async () => {
    const id = await page.evaluate(() => {
      DB.run("INSERT INTO instruments (name, status, cost_unit) VALUES ('Old Status Scope', 'Decommissioning', 'time')");
      const row = DB.row("SELECT id FROM instruments WHERE name='Old Status Scope'");
      App.route('dashboard'); App.route('instruments');
      return row.id;
    });
    await page.waitForTimeout(200);
    await page.evaluate((i) => document.querySelector(`[data-act="edit-instrument"][data-id="${i}"]`).click(), id);
    await page.waitForSelector('.modal #ie-status');
    assert.equal(await page.inputValue('.modal #ie-status'), 'Decommissioning', 'the edit form shows the stored status');
    await page.fill('.modal #ie-location', 'Basement');
    await page.click('.modal [data-act="i-edit-save"]');
    await page.waitForTimeout(200);
    const row = await page.evaluate((i) => DB.row('SELECT status, location FROM instruments WHERE id=?', [i]), id);
    assert.deepEqual(row, { status: 'Decommissioning', location: 'Basement' });
  });
});
