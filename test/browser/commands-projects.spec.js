/* commands-projects.spec.js — the Project and Milestone dialogs, driven through a real browser.
 *
 * The rules themselves are proven in test/unit/commands-projects.test.js. What only a browser can
 * show is the other half: that each dialog hands its command the right fields, that a refusal
 * leaves the dialog open with the field marked and nothing stored, that a confirmation appears
 * (red button on Cancel for a destructive one) with a name escaped exactly once, that answering
 * one question does not answer the next, and that the screens re-render with what was saved.
 */
'use strict';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, setFlagScript, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('Project and milestone dialogs save through the command layer', { skip }, () => {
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
    page.setDefaultTimeout(8000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
    // Fixtures that differ from each other in exactly one way.
    await page.evaluate(() => {
      const person = (name, type, retired) => DB.run('INSERT INTO people (name, type, is_retired) VALUES (?,?,?)', [name, type, retired ? 1 : 0]);
      person('Pia Pi', 'PI', 0);
      person('Quentin Other', 'PhD', 0);
      person('Rex Retiree', 'Postdoc', 1);
      person('Tia Team', 'Student', 0);
      person("Nell O'Namesake <b>", 'PhD', 0);
      DB.run("INSERT INTO instruments (name, status) VALUES ('Spec Scope','Available')");
      DB.run("INSERT INTO instruments (name, status) VALUES ('Spare Scope','Available')");
      DB.run("INSERT INTO instruments (name, status, is_retired) VALUES ('Old Spec Scope','Available',1)");
      DB.run("INSERT INTO grants (name, number) VALUES ('Spec Grant','SG-1')");
      DB.run("INSERT INTO projects (code, title, status, is_archived) VALUES ('ARCH-S','Arch O''Proj <i>','Active',1)");
    });
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => { UI.closeAllModals(); App.route('projects'); });
    await page.waitForTimeout(150);
  });

  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });
  const modalCount = () => page.evaluate(() => document.querySelectorAll('.modal').length);
  const countRows = (table) => page.evaluate((t) => DB.row(`SELECT COUNT(*) AS c FROM ${t}`).c, table);
  const lastLog = () => page.evaluate(() => DB.row('SELECT actor, command, entity_id FROM change_log ORDER BY id DESC LIMIT 1'));
  const logCount = () => countRows('change_log');
  const personId = (name) => page.evaluate((n) => DB.row('SELECT id FROM people WHERE name=?', [n]).id, name);
  const instId = (name) => page.evaluate((n) => DB.row('SELECT id FROM instruments WHERE name=?', [n]).id, name);
  const projectId = (title) => page.evaluate((n) => DB.row('SELECT id FROM projects WHERE title=?', [n]).id, title);
  const projectRow = (id) => page.evaluate((i) => DB.row('SELECT * FROM projects WHERE id=?', [i]), id);
  const projectCount = (title) => page.evaluate((n) => DB.row('SELECT COUNT(*) AS c FROM projects WHERE title=?', [n]).c, title);
  const team = (pid) => page.evaluate((p) => DB.rows('SELECT person_id, role FROM project_people WHERE project_id=? ORDER BY person_id', [p]), pid);
  const links = (pid) => page.evaluate((p) => DB.rows('SELECT instrument_id FROM project_instruments WHERE project_id=? ORDER BY instrument_id', [p]).map((r) => r.instrument_id), pid);
  const msRow = (name) => page.evaluate((n) => DB.row('SELECT * FROM milestones WHERE name=?', [n]), name);
  const msOwners = (id) => page.evaluate((m) => DB.rows('SELECT person_id FROM milestone_owners WHERE milestone_id=? ORDER BY person_id', [m]).map((r) => r.person_id), id);
  const msInsts = (id) => page.evaluate((m) => DB.rows('SELECT instrument_id FROM milestone_instruments WHERE milestone_id=? ORDER BY instrument_id', [m]).map((r) => r.instrument_id), id);
  const isDanger = (sel) => page.evaluate((s) => document.querySelector(s).classList.contains('btn-danger'), sel);
  const invalid = (sel) => page.evaluate((s) => document.querySelector(s).classList.contains('is-invalid'), sel);
  const hash = () => page.evaluate(() => location.hash);
  const top = '.modal-dim:last-child';
  const openProject = async (id) => { await page.evaluate((i) => { App.route('dashboard'); App.route('project', i); }, id); await page.waitForTimeout(250); };
  const optionsOf = (sel) => page.evaluate((s) => [...document.querySelectorAll(`${s} option`)].map((o) => o.textContent.trim()), sel);
  const makeProject = (o) => page.evaluate((x) => {
    DB.run('INSERT INTO projects (code, title, status, priority, pi_id, is_archived) VALUES (?,?,?,?,?,?)', [x.code, x.title, x.status || 'Active', x.priority || 'Medium', x.pi || null, x.archived ? 1 : 0]);
    const id = DB.row('SELECT last_insert_rowid() AS id').id;
    if (x.pi) DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Principal Investigator')", [id, x.pi]);
    return id;
  }, o);
  const clickNewProject = async () => { await page.click('[data-act="new-project"]'); await page.waitForSelector('.modal #np-title'); };
  const clickEditProject = async (id) => { await openProject(id); await page.click('[data-act="edit-project"]'); await page.waitForSelector('.modal #ep-title'); };

  /* ------------------------------ New Project ------------------------------ */

  test('new project: a blank title is refused; toast, field marked, dialog stays open, nothing stored', async () => {
    const before = await countRows('projects'); const logs = await logCount();
    await clickNewProject();
    await page.click('.modal [data-act="np-save"]');
    assert.equal(await lastToast(), 'Project title is required');
    assert.equal(await invalid('.modal #np-title'), true);
    assert.equal(await modalCount(), 1);
    assert.equal(await countRows('projects'), before);
    assert.equal(await logCount(), logs);
    assert.deepEqual(errors, []);
  });

  test('new project: an end date before the start date is refused and marks the end date', async () => {
    const before = await countRows('projects');
    await clickNewProject();
    await page.fill('.modal #np-title', 'Backwards Dates');
    await page.fill('.modal #np-start', '2026-05-10');
    await page.fill('.modal #np-end', '2026-05-01');
    await page.click('.modal [data-act="np-save"]');
    assert.equal(await lastToast(), 'End date cannot be before the start date');
    assert.equal(await invalid('.modal #np-end'), true);
    assert.equal(await modalCount(), 1);
    assert.equal(await countRows('projects'), before);
    assert.deepEqual(errors, []);
  });

  test('new project with an existing PI: every field reaches the database, the PI joins the team, the change is logged, the project opens', async () => {
    const pia = await personId('Pia Pi');
    const grant = await page.evaluate(() => DB.row("SELECT id FROM grants WHERE name='Spec Grant'").id);
    await clickNewProject();
    await page.fill('.modal #np-title', "  Spec O'Project <b> ");
    await page.selectOption('.modal #np-status', 'Active');
    await page.selectOption('.modal #np-priority', 'High');
    await page.selectOption('.modal #np-pi', String(pia));
    await page.selectOption('.modal #np-modality', 'Confocal');
    await page.selectOption('.modal #np-funding', 'NIH');
    await page.selectOption('.modal #np-sample', 'Cells');
    await page.selectOption('.modal #np-grant', String(grant));
    await page.click('.modal [data-flag="Blocked"]');
    await page.click('.modal [data-flag="At-risk"]');
    await page.fill('.modal #np-start', '2026-03-01');
    await page.fill('.modal #np-end', '2026-09-30');
    await page.fill('.modal #np-tags', ' live-cell, aim-1 ');
    await page.fill('.modal #np-notes', ' Imaging notes ');
    await page.click('.modal [data-act="np-save"]');

    assert.equal(await lastToast(), 'Project created successfully');
    assert.equal(await modalCount(), 0);
    const id = await projectId("Spec O'Project <b>");
    const p = await projectRow(id);
    assert.deepEqual(
      [p.status, p.priority, p.pi_id, p.grant_id, p.modality, p.funding, p.sample, p.flags, p.start_date, p.end_date, p.tags, p.notes, p.is_archived],
      ['Active', 'High', pia, grant, 'Confocal', 'NIH', 'Cells', 'At-risk,Blocked', '2026-03-01', '2026-09-30', 'live-cell, aim-1', 'Imaging notes', 0]
    );
    assert.match(p.code, /^PRJ-\d{4}-\d{3}$/);
    assert.deepEqual(await team(id), [{ person_id: pia, role: 'Principal Investigator' }]);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'projects.create', entity_id: id });
    assert.equal(await hash(), `#/project/${id}`, 'the new project is opened');
    assert.match(await page.textContent('.project-title'), /Spec O'Project <b>/);
    assert.deepEqual(errors, []);
  });

  test('new project with a new PI typed in: the person is registered, becomes the PI, and the select\'s choice is ignored', async () => {
    const people = await countRows('people');
    await clickNewProject();
    await page.fill('.modal #np-title', 'Inline PI Project');
    await page.selectOption('.modal #np-pi', String(await personId('Quentin Other')));
    await page.fill('.modal #np-p-first', ' Elena ');
    await page.fill('.modal #np-p-last', ' Rostova ');
    await page.selectOption('.modal #np-p-type', 'PI');
    await page.fill('.modal #np-p-email', 'elena@example.org');
    await page.click('.modal [data-act="np-save"]');

    assert.equal(await lastToast(), 'Project created successfully');
    assert.equal(await modalCount(), 0);
    assert.equal(await countRows('people'), people + 1);
    const elena = await page.evaluate(() => DB.row("SELECT * FROM people WHERE name='Elena Rostova'"));
    assert.ok(elena, 'the name is stored trimmed');
    assert.deepEqual([elena.type, elena.email], ['PI', 'elena@example.org']);
    const id = await projectId('Inline PI Project');
    assert.equal((await projectRow(id)).pi_id, elena.id, 'the typed person, not the select, is the PI');
    assert.deepEqual(await team(id), [{ person_id: elena.id, role: 'Principal Investigator' }]);
    const toasts = await page.evaluate(() => [...document.querySelectorAll('#toasts .toast span:last-child')].map((s) => s.textContent));
    assert.ok(toasts.includes('Registered Elena Rostova (PI)'), 'the registration is announced: ' + toasts.join(' | '));
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'projects.create', entity_id: id });
    assert.deepEqual(errors, []);
  });

  test('new project with a new PI: a last name alone is enough; a refused project leaves no person behind', async () => {
    const people = await countRows('people'); const projects = await countRows('projects');
    await clickNewProject();
    await page.fill('.modal #np-p-last', 'Solo');
    await page.fill('.modal #np-p-email', 'solo@example.org');
    await page.fill('.modal #np-end', '2020-01-01');
    await page.fill('.modal #np-start', '2026-01-01');
    await page.fill('.modal #np-title', 'Refused With New PI');
    await page.click('.modal [data-act="np-save"]');
    assert.equal(await lastToast(), 'End date cannot be before the start date');
    assert.equal(await modalCount(), 1);
    assert.equal(await countRows('people'), people, 'nobody was registered');
    assert.equal(await countRows('projects'), projects);

    await page.fill('.modal #np-end', '2026-12-01');
    await page.click('.modal [data-act="np-save"]');
    assert.equal(await lastToast(), 'Project created successfully');
    assert.equal(await page.evaluate(() => DB.row("SELECT COUNT(*) AS c FROM people WHERE name='Solo'").c), 1);
    assert.deepEqual(errors, []);
  });

  test('new project with a new PI who already has a namesake: the question is asked, escaped once; Cancel stores nothing', async () => {
    const people = await countRows('people'); const projects = await countRows('projects');
    await clickNewProject();
    await page.fill('.modal #np-title', 'Namesake PI Only');
    await page.fill('.modal #np-p-first', "Nell");
    await page.fill('.modal #np-p-last', "O'Namesake <b>");
    await page.fill('.modal #np-p-email', 'nell@example.org');
    await page.click('.modal [data-act="np-save"]');
    assert.equal(await page.textContent(`${top} .head`), 'Duplicate Name');
    assert.match(await page.textContent(`${top} .body`), /^There is already a person named "Nell O'Namesake <b>"\. Continue anyway\?/);
    assert.equal(await isDanger(`${top} [data-act="no"]`), false);
    await page.click(`${top} [data-act="no"]`);
    assert.equal(await countRows('people'), people);
    assert.equal(await countRows('projects'), projects);
    assert.equal(await modalCount(), 1, 'the New Project dialog stays open');
    assert.deepEqual(errors, []);
  });

  test('new project where the title AND the new PI both collide: two separate questions; one yes does not answer the second', async () => {
    await page.evaluate(() => DB.run("INSERT INTO projects (code, title, status) VALUES ('NS-1','Namesake O''Project <i>','Active')"));
    const people = await countRows('people'); const projects = await countRows('projects');
    await clickNewProject();
    await page.fill('.modal #np-title', "namesake o'project <I>");
    await page.fill('.modal #np-p-first', 'Nell');
    await page.fill('.modal #np-p-last', "O'Namesake <b>");
    await page.fill('.modal #np-p-email', 'nell@example.org');
    await page.click('.modal [data-act="np-save"]');

    // First question: the person. Yes.
    assert.equal(await page.textContent(`${top} .head`), 'Duplicate Name');
    assert.match(await page.textContent(`${top} .body`), /^There is already a person named "Nell O'Namesake <b>"/);
    await page.click(`${top} [data-act="yes"]`);
    // Second question: the project. It is asked separately, with its own wording.
    await page.waitForFunction(() => /project named/.test((document.querySelector('.modal-dim:last-child .body') || {}).textContent || ''));
    assert.equal(await page.textContent(`${top} .head`), 'Duplicate Name');
    assert.match(await page.textContent(`${top} .body`), /^There is already a project named "Namesake O'Project <i>"/);
    // Answer only the first: Cancel the second. Nothing may have been created, neither project nor person.
    await page.click(`${top} [data-act="no"]`);
    assert.equal(await countRows('people'), people, 'the first yes did not create the person');
    assert.equal(await countRows('projects'), projects);
    assert.equal(await modalCount(), 1);

    // Answer both: created.
    await page.click('.modal [data-act="np-save"]');
    await page.click(`${top} [data-act="yes"]`);
    await page.waitForFunction(() => /project named/.test((document.querySelector('.modal-dim:last-child .body') || {}).textContent || ''));
    await page.click(`${top} [data-act="yes"]`);
    await page.waitForTimeout(200);
    assert.equal(await lastToast(), 'Project created successfully');
    assert.equal(await countRows('people'), people + 1);
    assert.equal(await countRows('projects'), projects + 1);
    assert.equal(await modalCount(), 0);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Edit Project ------------------------------ */

  test('edit project: opens with the stored values; a blank title and a code another project uses (any capitals) are refused', async () => {
    const pia = await personId('Pia Pi');
    const id = await makeProject({ code: 'EDIT-1', title: 'Edit Me', pi: pia });
    await makeProject({ code: 'Taken-Code', title: 'Holds A Code' });
    await clickEditProject(id);
    assert.equal(await page.inputValue('.modal #ep-title'), 'Edit Me');
    assert.equal(await page.inputValue('.modal #ep-code'), 'EDIT-1');
    assert.equal(await page.inputValue('.modal #ep-pi'), String(pia));

    await page.fill('.modal #ep-title', '');
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'Title is required');
    assert.equal(await invalid('.modal #ep-title'), true);
    assert.equal(await modalCount(), 1);

    await page.fill('.modal #ep-title', 'Edit Me');
    await page.fill('.modal #ep-code', 'TAKEN-code');
    const logs = await logCount();
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'The code "TAKEN-code" is already used by another project');
    assert.equal(await invalid('.modal #ep-code'), true);
    assert.equal(await modalCount(), 1);
    assert.equal((await projectRow(id)).code, 'EDIT-1', 'nothing was stored');
    assert.equal(await logCount(), logs);

    await page.fill('.modal #ep-code', 'EDIT-1');
    await page.fill('.modal #ep-start', '2026-06-10');
    await page.fill('.modal #ep-end', '2026-06-01');
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'End date cannot be before the start date');
    assert.equal(await invalid('.modal #ep-end'), true);
    assert.deepEqual(errors, []);
  });

  test('edit project: every field is saved; a blank code is replaced by a generated one; the change is logged; the screen re-renders', async () => {
    const id = await projectId('Edit Me');
    await clickEditProject(id);
    await page.fill('.modal #ep-title', "Edited O'Title <b>");
    await page.fill('.modal #ep-code', '  ');
    await page.selectOption('.modal #ep-status', 'On-hold');
    await page.selectOption('.modal #ep-priority', 'Low');
    await page.selectOption('.modal #ep-modality', 'SEM');
    await page.selectOption('.modal #ep-funding', 'NSF');
    await page.selectOption('.modal #ep-sample', 'Tissue');
    await page.click('.modal [data-flag="Needs-review"]');
    await page.fill('.modal #ep-start', '2026-02-02');
    await page.fill('.modal #ep-end', '2026-04-04');
    await page.fill('.modal #ep-tags', 't1, t2');
    await page.fill('.modal #ep-notes', 'line one\nline two');
    await page.click('.modal [data-act="ep-save"]');

    assert.equal(await lastToast(), 'Project updated');
    assert.equal(await modalCount(), 0);
    const p = await projectRow(id);
    assert.deepEqual(
      [p.title, p.status, p.priority, p.modality, p.funding, p.sample, p.flags, p.start_date, p.end_date, p.tags, p.notes],
      ["Edited O'Title <b>", 'On-hold', 'Low', 'SEM', 'NSF', 'Tissue', 'Needs-review', '2026-02-02', '2026-04-04', 't1, t2', 'line one\nline two']
    );
    assert.match(p.code, /^PRJ-\d{4}-\d{3}$/, 'a blank code is replaced');
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'projects.update', entity_id: id });
    assert.match(await page.textContent('.project-title'), /Edited O'Title <b>/);
    assert.deepEqual(errors, []);
  });

  test('edit project: saving with no change leaves the team exactly as it was (PI row and another role kept)', async () => {
    const pia = await personId('Pia Pi'); const tia = await personId('Tia Team');
    const id = await makeProject({ code: 'NOCHG-1', title: 'No Change', pi: pia });
    await page.evaluate(([p, t]) => DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Student')", [p, t]), [id, tia]);
    const before = await team(id);
    await clickEditProject(id);
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'Project updated');
    assert.deepEqual(await team(id), before);
    assert.equal((await projectRow(id)).pi_id, pia);
    assert.deepEqual(errors, []);
  });

  test('edit project: changing the PI removes the old PI row and gives the new PI the PI role (a member under another role is promoted)', async () => {
    const pia = await personId('Pia Pi'); const tia = await personId('Tia Team'); const quentin = await personId('Quentin Other');
    const id = await projectId('No Change');
    await clickEditProject(id);
    await page.selectOption('.modal #ep-pi', String(tia));
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'Project updated');
    assert.equal((await projectRow(id)).pi_id, tia);
    assert.deepEqual(await team(id), [{ person_id: tia, role: 'Principal Investigator' }], 'Pia\'s row is gone, Tia (was Student) is now PI');

    await clickEditProject(id);
    await page.selectOption('.modal #ep-pi', String(quentin));
    await page.click('.modal [data-act="ep-save"]');
    assert.deepEqual(await team(id), [{ person_id: quentin, role: 'Principal Investigator' }], 'only the new PI holds the PI role');
    assert.equal(pia > 0, true);
    assert.deepEqual(errors, []);
  });

  test('edit project: clearing the PI removes the PI team row and nulls the PI', async () => {
    const id = await projectId('No Change');
    await clickEditProject(id);
    await page.selectOption('.modal #ep-pi', '');
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'Project updated');
    assert.equal((await projectRow(id)).pi_id, null);
    assert.deepEqual(await team(id), []);
    assert.match(await page.textContent('.project-header-card'), /PI:\s*None/);
    assert.deepEqual(errors, []);
  });

  test('edit project: a retired PI stays selected and stays the PI when another field is saved', async () => {
    const rex = await personId('Rex Retiree');
    const id = await makeProject({ code: 'RETPI-1', title: 'Retired PI Project', pi: rex });
    await clickEditProject(id);
    assert.equal(await page.inputValue('.modal #ep-pi'), String(rex));
    await page.fill('.modal #ep-tags', 'only a tag');
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'Project updated');
    assert.equal((await projectRow(id)).pi_id, rex);
    assert.deepEqual(await team(id), [{ person_id: rex, role: 'Principal Investigator' }]);
    assert.deepEqual(errors, []);
  });

  test('edit project: renaming onto another project\'s title asks first; Cancel keeps the old title, an unchanged title does not ask', async () => {
    const id = await projectId('Holds A Code');
    await clickEditProject(id);
    await page.fill('.modal #ep-title', "edited o'title <B>");
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await page.textContent(`${top} .head`), 'Duplicate Name');
    assert.match(await page.textContent(`${top} .body`), /^There is already a project named "Edited O'Title <b>"\. Continue anyway\?/);
    await page.click(`${top} [data-act="no"]`);
    assert.equal((await projectRow(id)).title, 'Holds A Code');
    assert.equal(await modalCount(), 1);

    await page.fill('.modal #ep-title', 'Holds A Code');
    await page.fill('.modal #ep-tags', 'no question');
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'Project updated');
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Status ------------------------------ */

  test('quick status: a status button changes the status, toasts, and the badge re-renders; one change_log row', async () => {
    const id = await projectId('Holds A Code');
    await openProject(id);
    const logs = await logCount();
    await page.click('[data-act="set-project-status"][data-status="Completed"]');
    assert.equal(await lastToast(), 'Status updated to Completed');
    assert.equal((await projectRow(id)).status, 'Completed');
    assert.equal(await page.locator('[data-act="set-project-status"][data-status="Completed"].btn-primary').count(), 1, 'the bar re-rendered');
    assert.equal(await logCount(), logs + 1);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'projects.setStatus', entity_id: id });
    assert.deepEqual(errors, []);
  });

  test('quick status: works on an archived project without asking', async () => {
    const id = await projectId("Arch O'Proj <i>");
    await openProject(id);
    await page.click('[data-act="set-project-status"][data-status="Completed"]');
    assert.equal(await lastToast(), 'Status updated to Completed');
    assert.equal(await modalCount(), 0);
    assert.equal((await projectRow(id)).status, 'Completed');
    assert.equal((await projectRow(id)).is_archived, 1);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Archive, restore, delete ------------------------------ */

  test('archive a project with history: a neutral Archive confirmation, escaped once; Cancel keeps it active, Archive archives and returns to the list', async () => {
    const pia = await personId('Pia Pi');
    const id = await makeProject({ code: 'HIST-1', title: "Hist O'Ry <b>", pi: pia });
    await openProject(id);
    await page.click('[data-act="archive-project"]');
    assert.equal(await page.textContent('.modal .head'), 'Archive Project');
    const body = await page.textContent('.modal .body');
    assert.match(body, /^"Hist O'Ry <b>" holds 1 team member\./);
    assert.match(body, /nothing is deleted, and you can restore it at any time\.$/);
    assert.equal(await page.textContent('.modal [data-act="yes"]'), 'Archive');
    assert.equal(await isDanger('.modal [data-act="no"]'), false, 'archiving is reversible, so Cancel is not red');

    await page.click('.modal [data-act="no"]');
    assert.equal((await projectRow(id)).is_archived, 0);
    assert.equal(await hash(), `#/project/${id}`);

    const logs = await logCount();
    await page.click('[data-act="archive-project"]');
    await page.click('.modal [data-act="yes"]');
    await page.waitForTimeout(200);
    assert.equal(await lastToast(), 'Project archived');
    assert.equal((await projectRow(id)).is_archived, 1);
    assert.deepEqual(await team(id), [{ person_id: pia, role: 'Principal Investigator' }], 'archiving touches no team row');
    assert.equal(await hash(), '#/projects');
    assert.equal(await logCount(), logs + 1);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'projects.archive', entity_id: id });
    assert.deepEqual(errors, []);
  });

  test('restore an archived project: no question, the project is active again and the banner is gone', async () => {
    const id = await projectId("Hist O'Ry <b>");
    await openProject(id);
    assert.equal(await page.locator('.archived-banner').count(), 1);
    await page.click('[data-act="restore-project"]');
    assert.equal(await lastToast(), "Hist O'Ry <b> restored");
    assert.equal((await projectRow(id)).is_archived, 0);
    assert.equal(await page.locator('.archived-banner').count(), 0);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'projects.restore', entity_id: id });
    assert.deepEqual(errors, []);
  });

  test('delete a project nothing refers to: a red Cancel on the Delete confirmation, escaped once; Cancel keeps it, Delete removes it', async () => {
    const id = await makeProject({ code: 'EMPTY-1', title: "Empty O'Proj <i>" });
    await openProject(id);
    await page.click('[data-act="archive-project"]');
    assert.equal(await page.textContent('.modal .head'), 'Delete Project');
    assert.match(await page.textContent('.modal .body'), /^"Empty O'Proj <i>" has no team, instruments, milestones, bookings, files or custom fields recorded against it/);
    assert.equal(await page.textContent('.modal [data-act="yes"]'), 'Delete');
    assert.equal(await isDanger('.modal [data-act="no"]'), true, 'the red button is the way out');
    assert.equal(await isDanger('.modal [data-act="yes"]'), false);
    await page.click('.modal [data-act="no"]');
    assert.equal(await projectCount("Empty O'Proj <i>"), 1);

    await page.click('[data-act="archive-project"]');
    await page.click('.modal [data-act="yes"]');
    await page.waitForTimeout(200);
    assert.equal(await lastToast(), 'Project deleted');
    assert.equal(await projectCount("Empty O'Proj <i>"), 0);
    assert.equal(await hash(), '#/projects');
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'projects.archive', entity_id: id });
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Duplicate ------------------------------ */

  test('duplicate: a source with a retired team member and a retired owner — the copy leaves them out, says so, and opens', async () => {
    const pia = await personId('Pia Pi'); const rex = await personId('Rex Retiree'); const tia = await personId('Tia Team');
    const spec = await instId('Spec Scope'); const old = await instId('Old Spec Scope');
    const id = await makeProject({ code: 'DUP-1', title: "Dup O'Source <b>", pi: pia });
    await page.evaluate(([p, r, t, s, o]) => {
      DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Postdoc')", [p, r]);
      DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Student')", [p, t]);
      DB.run('INSERT INTO project_instruments (project_id, instrument_id) VALUES (?,?)', [p, s]);
      DB.run('INSERT INTO project_instruments (project_id, instrument_id) VALUES (?,?)', [p, o]);
      DB.run("INSERT INTO milestones (project_id, name, due_date, status) VALUES (?,'Dup Milestone','2026-01-01','done')", [p]);
      const m = DB.row("SELECT id FROM milestones WHERE name='Dup Milestone'").id;
      DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m, r]);
    }, [id, rex, tia, spec, old]);
    await openProject(id);

    await page.click('[data-act="duplicate-project"]');
    assert.equal(await page.textContent('.modal .head'), 'Duplicate Project');
    assert.match(await page.textContent('.modal .body'), /^Create a copy of "Dup O'Source <b>" as a new template\?/);
    assert.equal(await isDanger('.modal [data-act="no"]'), false);
    await page.click('.modal [data-act="no"]');
    assert.equal(await projectCount("Dup O'Source <b> (Copy)"), 0, 'Cancel copies nothing');

    const logs = await logCount();
    await page.click('[data-act="duplicate-project"]');
    await page.click('.modal [data-act="yes"]');
    await page.waitForTimeout(250);
    assert.equal(await lastToast(), 'Project duplicated (3 retired assignees left out)');
    const copy = await projectId("Dup O'Source <b> (Copy)");
    assert.equal(await hash(), `#/project/${copy}`, 'the copy is opened');
    const c = await projectRow(copy);
    assert.deepEqual([c.status, c.is_archived, c.pi_id], ['Initiated', 0, pia]);
    assert.deepEqual(await team(copy), [{ person_id: pia, role: 'Principal Investigator' }, { person_id: tia, role: 'Student' }].sort((a, b) => a.person_id - b.person_id));
    assert.deepEqual(await links(copy), [spec]);
    const m = await page.evaluate((p) => DB.row('SELECT id, status, due_date FROM milestones WHERE project_id=?', [p]), copy);
    assert.deepEqual([m.status, m.due_date], ['pending', null]);
    assert.deepEqual(await msOwners(m.id), [], 'the retired owner was not carried over');
    assert.equal(await logCount(), logs + 1);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'projects.duplicate', entity_id: copy });
    assert.deepEqual(errors, []);
  });

  test('duplicate: when the "(Copy)" title exists the person is asked a second time; Cancel on that makes nothing', async () => {
    const id = await projectId("Dup O'Source <b>");
    await openProject(id);
    await page.click('[data-act="duplicate-project"]');
    await page.click('.modal [data-act="yes"]');
    await page.waitForFunction(() => /already a project named/.test((document.querySelector('.modal-dim:last-child .body') || {}).textContent || ''));
    assert.equal(await page.textContent(`${top} .head`), 'Duplicate Name');
    assert.match(await page.textContent(`${top} .body`), /^There is already a project named "Dup O'Source <b> \(Copy\)"/);
    await page.click(`${top} [data-act="no"]`);
    assert.equal(await projectCount("Dup O'Source <b> (Copy)"), 1);
    assert.equal(await hash(), `#/project/${id}`);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Team ------------------------------ */

  test('team: the PI row has no Remove control; another member does', async () => {
    const pia = await personId('Pia Pi'); const tia = await personId('Tia Team');
    const id = await makeProject({ code: 'TEAM-1', title: 'Team Project', pi: pia });
    await page.evaluate(([p, t]) => DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Student')", [p, t]), [id, tia]);
    await openProject(id);
    assert.equal(await page.locator(`[data-act="remove-project-person"][data-id="${pia}"]`).count(), 0);
    assert.equal(await page.locator(`[data-act="remove-project-person"][data-id="${tia}"]`).count(), 1);
    assert.deepEqual(errors, []);
  });

  test('add team member: the picker hides current members and retired people; the role list has no Principal Investigator', async () => {
    const id = await projectId('Team Project');
    await openProject(id);
    await page.click('[data-act="add-project-person"]');
    const people = (await optionsOf('.modal #app-person-id')).join('|');
    assert.doesNotMatch(people, /Pia Pi/);
    assert.doesNotMatch(people, /Tia Team/);
    assert.doesNotMatch(people, /Rex Retiree/);
    assert.match(people, /Quentin Other/);
    const roles = await optionsOf('.modal #app-person-role');
    assert.ok(roles.includes('Co-PI') && roles.includes('Technician'));
    assert.equal(roles.includes('Principal Investigator'), false);
    // The term is only left out of this dialog's list; it is still in the Role vocabulary.
    assert.equal(await page.evaluate(() => DB.vocabList('ROLE').includes('Principal Investigator')), true);
    assert.deepEqual(errors, []);
  });

  test('add team member: a valid add stores the person with the role, closes, re-renders and is logged', async () => {
    const id = await projectId('Team Project'); const q = await personId('Quentin Other');
    await openProject(id);
    await page.click('[data-act="add-project-person"]');
    const logs = await logCount();
    await page.selectOption('.modal #app-person-id', String(q));
    await page.selectOption('.modal #app-person-role', 'Technician');
    await page.click('.modal [data-act="app-person-save"]');
    assert.equal(await lastToast(), 'Team member added');
    assert.equal(await modalCount(), 0);
    assert.ok((await team(id)).some((r) => r.person_id === q && r.role === 'Technician'));
    assert.equal(await page.locator(`[data-act="remove-project-person"][data-id="${q}"]`).count(), 1, 'the card re-rendered');
    assert.equal(await logCount(), logs + 1);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'projects.addMember', entity_id: id });
    assert.deepEqual(errors, []);
  });

  test('add team member: someone added behind the dialog\'s back is refused; the dialog stays open and the field is marked', async () => {
    const id = await projectId('Team Project'); const n = await personId("Nell O'Namesake <b>");
    await openProject(id);
    await page.click('[data-act="add-project-person"]');
    await page.selectOption('.modal #app-person-id', String(n));
    await page.evaluate(([p, x]) => DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Other')", [p, x]), [id, n]);
    const logs = await logCount();
    await page.click('.modal [data-act="app-person-save"]');
    assert.equal(await lastToast(), "Nell O'Namesake <b> is already on this project's team");
    assert.equal(await invalid('.modal #app-person-id'), true);
    assert.equal(await modalCount(), 1);
    assert.equal(await logCount(), logs);
    assert.deepEqual(errors, []);
  });

  test('remove team member: asks first; Cancel keeps the row, Remove removes it, toasts, re-renders; the PI is not offered', async () => {
    const id = await projectId('Team Project'); const q = await personId('Quentin Other');
    await openProject(id);
    await page.click(`[data-act="remove-project-person"][data-id="${q}"]`);
    assert.equal(await page.textContent('.modal .head'), 'Remove Team Member');
    await page.click('.modal [data-act="no"]');
    assert.equal(await modalCount(), 0);
    assert.equal((await team(id)).some((r) => r.person_id === q), true, 'Cancel keeps the member');
    const logs = await logCount();
    await page.click(`[data-act="remove-project-person"][data-id="${q}"]`);
    await page.click('.modal [data-act="yes"]');
    await page.waitForTimeout(200);
    assert.equal(await lastToast(), 'Member removed');
    assert.equal((await team(id)).some((r) => r.person_id === q), false);
    assert.equal(await page.locator(`[data-act="remove-project-person"][data-id="${q}"]`).count(), 0);
    assert.equal(await logCount(), logs + 1);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'projects.removeMember', entity_id: id });
    assert.deepEqual(errors, []);
  });

  test('the command still refuses removing the PI if it is reached some other way (the Remove control is only hidden)', async () => {
    const id = await projectId('Team Project'); const pia = await personId('Pia Pi');
    await openProject(id);
    const res = await page.evaluate(([p, x]) => { const r = Commands.run('projects.removeMember', { projectId: p, personId: x }, { actor: 'ui' }); return { ok: r.ok, msg: r.ok ? '' : r.errors[0].message }; }, [id, pia]);
    assert.deepEqual(res, { ok: false, msg: 'Pia Pi is the PI of this project. Choose another PI first.' });
  });

  test('team on an archived project: adding asks "Project Archived" first (Cancel adds nothing, Add Anyway adds); removing asks only to remove', async () => {
    const arch = await projectId("Arch O'Proj <i>"); const tia = await personId('Tia Team');
    await openProject(arch);
    await page.click('[data-act="add-project-person"]');
    await page.selectOption('.modal #app-person-id', String(tia));
    await page.selectOption('.modal #app-person-role', 'Student');
    await page.click('.modal [data-act="app-person-save"]');
    assert.equal(await page.textContent(`${top} .head`), 'Project Archived');
    assert.equal(await page.textContent(`${top} .body`), `"Arch O'Proj <i>" is archived. Add this to it anyway?`);
    assert.equal(await page.textContent(`${top} [data-act="yes"]`), 'Add Anyway');
    await page.click(`${top} [data-act="no"]`);
    assert.deepEqual(await team(arch), []);
    assert.equal(await modalCount(), 1);

    await page.click('.modal [data-act="app-person-save"]');
    await page.click(`${top} [data-act="yes"]`);
    await page.waitForTimeout(200);
    assert.equal(await lastToast(), 'Team member added');
    assert.deepEqual(await team(arch), [{ person_id: tia, role: 'Student' }]);

    await page.click(`[data-act="remove-project-person"][data-id="${tia}"]`);
    assert.equal(await page.textContent(`${top} .head`), 'Remove Team Member', 'only the removal question, not "Project Archived"');
    await page.click(`${top} [data-act="yes"]`);
    await page.waitForTimeout(200);
    assert.equal(await modalCount(), 0);
    assert.equal(await lastToast(), 'Member removed');
    assert.deepEqual(await team(arch), []);
    assert.deepEqual(errors, []);
  });

  test('"New Person" inside Add Team Member: registers the person, returns to Add Team Member with them listed and chosen, keeps the role, opens no Edit Project and leaves the PI alone', async () => {
    const pia = await personId('Pia Pi');
    const id = await makeProject({ code: 'NP-A', title: 'New Person From Team', pi: pia });
    await openProject(id);
    await page.click('[data-act="add-project-person"]');
    await page.selectOption('.modal #app-person-role', 'Technician');
    assert.equal(await modalCount(), 1);
    await page.click('.modal [data-act="app-add-person"]');
    await page.waitForSelector('.modal #p-name');
    assert.equal(await modalCount(), 2, 'the registration dialog is stacked on Add Team Member');
    await page.fill('.modal #p-name', 'Stacked Newcomer');
    await page.fill('.modal #p-email', 'stacked@example.org');
    await page.click('.modal [data-act="p-save"]');
    await page.waitForTimeout(300);

    const newId = await personId('Stacked Newcomer');
    assert.equal(await modalCount(), 1, 'only Add Team Member is left open');
    assert.equal(await page.locator('#ep-title').count(), 0, 'no Edit Project dialog was opened');
    assert.equal(await page.locator('.modal #app-person-id').count(), 1, 'the open dialog is Add Team Member');
    assert.equal(await page.inputValue('.modal #app-person-id'), String(newId), 'the new person is in the list and chosen');
    assert.equal(await page.inputValue('.modal #app-person-role'), 'Technician', 'the role already picked is untouched');
    assert.equal((await projectRow(id)).pi_id, pia, 'the PI did not change');

    await page.click('.modal [data-act="app-person-save"]');
    assert.equal(await lastToast(), 'Team member added');
    assert.deepEqual((await team(id)).filter((r) => r.person_id === newId), [{ person_id: newId, role: 'Technician' }]);
    assert.equal((await projectRow(id)).pi_id, pia, 'the PI is still the same after the member is added');
    assert.equal(await modalCount(), 0);
    assert.deepEqual(errors, []);
  });

  test('"New Person" inside Add Team Member when nobody else is available: the placeholder goes, the new person is chosen and Add Member is enabled', async () => {
    const pia = await personId('Pia Pi');
    const id = await makeProject({ code: 'NP-B', title: 'Nobody Left', pi: pia });
    const hidden = await page.evaluate(() => {
      const ids = DB.rows('SELECT id FROM people WHERE is_retired=0').map((r) => r.id);
      ids.forEach((i) => DB.run('UPDATE people SET is_retired=1 WHERE id=?', [i]));
      return ids;
    });
    try {
      await openProject(id);
      await page.click('[data-act="add-project-person"]');
      assert.equal(await page.isDisabled('.modal [data-act="app-person-save"]'), true);
      await page.click('.modal [data-act="app-add-person"]');
      await page.fill('.modal #p-name', 'Only Choice');
      await page.fill('.modal #p-email', 'only@example.org');
      await page.click('.modal [data-act="p-save"]');
      await page.waitForTimeout(300);
      const newId = await personId('Only Choice');
      assert.equal(await modalCount(), 1);
      assert.equal(await page.inputValue('.modal #app-person-id'), String(newId));
      assert.equal(await page.locator('.modal #app-person-id option[value=""]').count(), 0, 'the placeholder is gone');
      assert.equal(await page.isDisabled('.modal [data-act="app-person-save"]'), false);
    } finally {
      await page.evaluate((ids) => { UI.closeAllModals(); ids.forEach((i) => DB.run('UPDATE people SET is_retired=0 WHERE id=?', [i])); }, hidden);
    }
    assert.deepEqual(errors, []);
  });

  test('"New Member" inside Edit Project: the new person joins the PI select of the SAME open form and is chosen; everything typed stays; no second Edit Project; nothing saved yet', async () => {
    const pia = await personId('Pia Pi');
    const id = await makeProject({ code: 'NP-C', title: 'New Member From Edit', pi: pia });
    await clickEditProject(id);
    await page.fill('.modal #ep-title', 'Typed But Unsaved');
    await page.fill('.modal #ep-tags', 'typed-tags');
    await page.selectOption('.modal #ep-priority', 'High');
    await page.click('.modal [data-flag="Blocked"]');
    await page.click('.modal [data-act="ep-add-person"]');
    await page.waitForSelector('.modal #p-name');
    assert.equal(await modalCount(), 2);
    await page.fill('.modal #p-name', 'Edit Form Newcomer');
    await page.fill('.modal #p-email', 'editform@example.org');
    await page.click('.modal [data-act="p-save"]');
    await page.waitForTimeout(300);

    const newId = await personId('Edit Form Newcomer');
    assert.equal(await modalCount(), 1, 'no second Edit Project dialog');
    assert.equal(await page.locator('#ep-title').count(), 1);
    assert.equal(await page.inputValue('.modal #ep-pi'), String(newId), 'the new person is chosen in the PI select');
    assert.ok((await optionsOf('.modal #ep-pi')).some((t) => t.startsWith('Edit Form Newcomer')), 'and is listed there');
    assert.equal(await page.inputValue('.modal #ep-title'), 'Typed But Unsaved');
    assert.equal(await page.inputValue('.modal #ep-tags'), 'typed-tags');
    assert.equal(await page.inputValue('.modal #ep-priority'), 'High');
    assert.equal(await page.locator('.modal [data-flag="Blocked"].on').count(), 1);
    let r = await projectRow(id);
    assert.deepEqual([r.title, r.pi_id, r.tags], ['New Member From Edit', pia, ''], 'nothing is saved until Save Changes');

    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'Project updated');
    r = await projectRow(id);
    assert.deepEqual([r.title, r.pi_id, r.tags, r.priority, r.flags], ['Typed But Unsaved', newId, 'typed-tags', 'High', 'Blocked']);
    assert.equal(await modalCount(), 0);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Instrument links ------------------------------ */

  test('assign instrument: the picker hides retired and already-assigned instruments; a valid assign stores, closes, re-renders and logs', async () => {
    const id = await projectId('Team Project'); const spec = await instId('Spec Scope');
    await openProject(id);
    await page.click('[data-act="add-project-instrument"]');
    const opts = (await optionsOf('.modal #app-inst-id')).join('|');
    assert.match(opts, /Spec Scope/);
    assert.doesNotMatch(opts, /Old Spec Scope/);
    const logs = await logCount();
    await page.selectOption('.modal #app-inst-id', String(spec));
    await page.click('.modal [data-act="app-inst-save"]');
    assert.equal(await lastToast(), 'Instrument assigned');
    assert.equal(await modalCount(), 0);
    assert.deepEqual(await links(id), [spec]);
    assert.equal(await page.locator(`[data-act="remove-project-instrument"][data-id="${spec}"]`).count(), 1);
    assert.equal(await logCount(), logs + 1);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'projects.addInstrument', entity_id: id });

    await page.click('[data-act="add-project-instrument"]');
    assert.doesNotMatch((await optionsOf('.modal #app-inst-id')).join('|'), /Spec Scope \(/, 'now assigned, so not offered');
    await page.evaluate(() => UI.closeAllModals());
    assert.deepEqual(errors, []);
  });

  test('assign instrument: one linked behind the dialog\'s back is refused; the dialog stays open', async () => {
    const id = await projectId('Team Project'); const spare = await instId('Spare Scope');
    await openProject(id);
    await page.click('[data-act="add-project-instrument"]');
    await page.selectOption('.modal #app-inst-id', String(spare));
    await page.evaluate(([p, i]) => DB.run('INSERT INTO project_instruments (project_id, instrument_id) VALUES (?,?)', [p, i]), [id, spare]);
    await page.click('.modal [data-act="app-inst-save"]');
    assert.equal(await lastToast(), 'Spare Scope is already assigned to this project');
    assert.equal(await modalCount(), 1);
    await page.evaluate(() => UI.closeAllModals());
    assert.deepEqual(errors, []);
  });

  test('unassign instrument: removes the link, toasts, re-renders, logs', async () => {
    const id = await projectId('Team Project'); const spec = await instId('Spec Scope');
    await openProject(id);
    const logs = await logCount();
    await page.click(`[data-act="remove-project-instrument"][data-id="${spec}"]`);
    await page.click('.modal [data-act="yes"]');
    await page.waitForTimeout(200);
    assert.equal(await lastToast(), 'Instrument unassigned');
    assert.equal((await links(id)).includes(spec), false);
    assert.equal(await page.locator(`[data-act="remove-project-instrument"][data-id="${spec}"]`).count(), 0);
    assert.equal(await logCount(), logs + 1);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'projects.removeInstrument', entity_id: id });
    assert.deepEqual(errors, []);
  });

  test('instruments on an archived project: assigning asks "Project Archived" first; unassigning asks only to remove', async () => {
    const arch = await projectId("Arch O'Proj <i>"); const spec = await instId('Spec Scope');
    await openProject(arch);
    await page.click('[data-act="add-project-instrument"]');
    await page.selectOption('.modal #app-inst-id', String(spec));
    await page.click('.modal [data-act="app-inst-save"]');
    assert.equal(await page.textContent(`${top} .head`), 'Project Archived');
    await page.click(`${top} [data-act="no"]`);
    assert.deepEqual(await links(arch), []);
    await page.click('.modal [data-act="app-inst-save"]');
    await page.click(`${top} [data-act="yes"]`);
    await page.waitForTimeout(200);
    assert.equal(await lastToast(), 'Instrument assigned');
    assert.deepEqual(await links(arch), [spec]);

    await page.click(`[data-act="remove-project-instrument"][data-id="${spec}"]`);
    assert.equal(await page.textContent(`${top} .head`), 'Remove Instrument', 'only the removal question, not "Project Archived"');
    await page.click(`${top} [data-act="yes"]`);
    await page.waitForTimeout(200);
    assert.equal(await modalCount(), 0);
    assert.equal(await lastToast(), 'Instrument unassigned');
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Milestones ------------------------------ */

  test('add milestone: a blank title is refused; toast, field marked, dialog open, nothing stored', async () => {
    const id = await projectId('Team Project');
    await openProject(id);
    const before = await countRows('milestones'); const logs = await logCount();
    await page.click('[data-act="add-milestone"]');
    await page.fill('.modal #ms-due', '');
    await page.click('.modal [data-act="ms-save"]');
    assert.equal(await lastToast(), 'Milestone title required');
    assert.equal(await invalid('.modal #ms-name'), true);
    assert.equal(await modalCount(), 1);
    assert.equal(await countRows('milestones'), before);
    assert.equal(await logCount(), logs);
    assert.deepEqual(errors, []);
  });

  test('add milestone: the chips offer active people and instruments only; every field, owner and instrument is stored; the row re-renders and is logged', async () => {
    const id = await projectId('Team Project');
    const pia = await personId('Pia Pi'); const q = await personId('Quentin Other'); const rex = await personId('Rex Retiree');
    const spec = await instId('Spec Scope'); const old = await instId('Old Spec Scope');
    await openProject(id);
    await page.click('[data-act="add-milestone"]');
    assert.equal(await page.locator(`.modal [data-owner="${rex}"]`).count(), 0, 'a retired person is not offered');
    assert.equal(await page.locator(`.modal [data-inst="${old}"]`).count(), 0, 'a retired instrument is not offered');
    await page.fill('.modal #ms-name', "  Ms O'Title <b> ");
    await page.fill('.modal #ms-due', '2026-01-15');
    await page.selectOption('.modal #ms-status', 'in-progress');
    await page.fill('.modal #ms-note', ' criteria ');
    await page.click(`.modal [data-owner="${pia}"]`);
    await page.click(`.modal [data-owner="${q}"]`);
    await page.click(`.modal [data-inst="${spec}"]`);
    const logs = await logCount();
    await page.click('.modal [data-act="ms-save"]');
    assert.equal(await lastToast(), 'Milestone added');
    assert.equal(await modalCount(), 0);
    const m = await msRow("Ms O'Title <b>");
    assert.deepEqual([m.project_id, m.due_date, m.status, m.note], [id, '2026-01-15', 'in-progress', 'criteria']);
    assert.deepEqual(await msOwners(m.id), [pia, q].sort((a, b) => a - b));
    assert.deepEqual(await msInsts(m.id), [spec]);
    assert.equal(await page.locator(`.ms[data-ms-id="${m.id}"]`).count(), 1, 'the timeline re-rendered');
    assert.equal(await logCount(), logs + 1);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'milestones.create', entity_id: m.id });
    assert.deepEqual(errors, []);
  });

  test('add milestone to an archived project asks "Project Archived" first; Cancel adds nothing, Add Anyway adds', async () => {
    const arch = await projectId("Arch O'Proj <i>");
    await openProject(arch);
    const before = await countRows('milestones');
    await page.click('[data-act="add-milestone"]');
    await page.fill('.modal #ms-name', 'Late Milestone');
    await page.click('.modal [data-act="ms-save"]');
    assert.equal(await page.textContent(`${top} .head`), 'Project Archived');
    assert.equal(await page.textContent(`${top} [data-act="yes"]`), 'Add Anyway');
    await page.click(`${top} [data-act="no"]`);
    assert.equal(await countRows('milestones'), before);
    assert.equal(await modalCount(), 1);
    await page.click('.modal [data-act="ms-save"]');
    await page.click(`${top} [data-act="yes"]`);
    await page.waitForTimeout(200);
    assert.equal(await lastToast(), 'Milestone added');
    assert.equal((await msRow('Late Milestone')).project_id, arch);
    assert.deepEqual(errors, []);
  });

  test('edit milestone: a due date stored as 2026/11/05 survives an edit of the note; a shown due date that is cleared is cleared', async () => {
    const ids = await page.evaluate(() => {
      DB.run("INSERT INTO milestones (project_id, name, due_date, status) VALUES (1,'Odd Due Ms','2026/11/05','pending')");
      const a = DB.row('SELECT last_insert_rowid() AS id').id;
      DB.run("INSERT INTO milestones (project_id, name, due_date, status) VALUES (1,'Clear Due Ms','2026-03-05','pending')");
      return [a, DB.row('SELECT last_insert_rowid() AS id').id];
    });
    await openProject(1);
    await page.click(`[data-act="edit-milestone"][data-id="${ids[0]}"]`);
    assert.equal(await page.inputValue('.modal #mse-due'), '');
    await page.fill('.modal #mse-note', 'only the note');
    await page.click('.modal [data-act="ms-edit-save"]');
    assert.equal(await lastToast(), 'Milestone updated');
    let r = await msRow('Odd Due Ms');
    assert.deepEqual([r.note, r.due_date], ['only the note', '2026/11/05'], 'the stored date was left alone');

    await page.click(`[data-act="edit-milestone"][data-id="${ids[1]}"]`);
    assert.equal(await page.inputValue('.modal #mse-due'), '2026-03-05');
    await page.fill('.modal #mse-due', '');
    await page.click('.modal [data-act="ms-edit-save"]');
    assert.equal(await lastToast(), 'Milestone updated');
    r = await msRow('Clear Due Ms');
    assert.ok(r.due_date === null || r.due_date === '', 'a date the person cleared is cleared');
    assert.deepEqual(errors, []);
  });

  test('edit project: dates stored as 2026/11/05 survive an edit of another field; a shown date that is cleared is cleared', async () => {
    const odd = await page.evaluate(() => {
      DB.run("INSERT INTO projects (code, title, status, priority, start_date, end_date) VALUES ('ODD-D','Odd Dated Project','Active','Medium','2026/11/05','2027/01/09')");
      DB.run("INSERT INTO projects (code, title, status, priority, start_date, end_date) VALUES ('OK-D','Fine Dated Project','Active','Medium','2026-03-05','2026-09-01')");
      return DB.row("SELECT id FROM projects WHERE code='ODD-D'").id;
    });
    await clickEditProject(odd);
    assert.equal(await page.inputValue('.modal #ep-start'), '');
    await page.fill('.modal #ep-tags', 'only-tags');
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'Project updated');
    let r = await projectRow(odd);
    assert.deepEqual([r.tags, r.start_date, r.end_date], ['only-tags', '2026/11/05', '2027/01/09']);

    const ok = await projectId('Fine Dated Project');
    await clickEditProject(ok);
    assert.equal(await page.inputValue('.modal #ep-end'), '2026-09-01');
    await page.fill('.modal #ep-end', '');
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'Project updated');
    r = await projectRow(ok);
    assert.deepEqual([r.start_date, r.end_date || ''], ['2026-03-05', '']);
    assert.deepEqual(errors, []);
  });

  test('edit milestone: opens with the stored values; a blank title is refused; owners and instruments are replaced by the chips shown', async () => {
    const m = await msRow("Ms O'Title <b>");
    const pia = await personId('Pia Pi'); const q = await personId('Quentin Other'); const tia = await personId('Tia Team');
    const spec = await instId('Spec Scope'); const spare = await instId('Spare Scope');
    await openProject(m.project_id);
    await page.click(`[data-act="edit-milestone"][data-id="${m.id}"]`);
    assert.equal(await page.inputValue('.modal #mse-name'), "Ms O'Title <b>");
    assert.equal(await page.inputValue('.modal #mse-due'), '2026-01-15');
    assert.equal(await page.inputValue('.modal #mse-status'), 'in-progress');

    await page.fill('.modal #mse-name', '');
    await page.click('.modal [data-act="ms-edit-save"]');
    assert.equal(await lastToast(), 'Milestone title required');
    assert.equal(await invalid('.modal #mse-name'), true);
    assert.equal(await modalCount(), 1);
    assert.equal((await msRow("Ms O'Title <b>")).id, m.id, 'nothing was stored');

    await page.fill('.modal #mse-name', 'Ms Renamed');
    await page.fill('.modal #mse-due', '2026-02-20');
    await page.selectOption('.modal #mse-status', 'pending');
    await page.fill('.modal #mse-note', 'new note');
    await page.click(`.modal [data-owner="${pia}"]`); // off
    await page.click(`.modal [data-owner="${tia}"]`); // on
    await page.click(`.modal [data-inst="${spec}"]`); // off
    await page.click(`.modal [data-inst="${spare}"]`); // on
    const logs = await logCount();
    await page.click('.modal [data-act="ms-edit-save"]');
    assert.equal(await lastToast(), 'Milestone updated');
    assert.equal(await modalCount(), 0);
    const after = await msRow('Ms Renamed');
    assert.deepEqual([after.id, after.due_date, after.status, after.note], [m.id, '2026-02-20', 'pending', 'new note']);
    assert.deepEqual(await msOwners(m.id), [q, tia].sort((a, b) => a - b));
    assert.deepEqual(await msInsts(m.id), [spare]);
    assert.equal(await logCount(), logs + 1);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'milestones.update', entity_id: m.id });
    assert.deepEqual(errors, []);
  });

  test('edit milestone: a retired owner and a retired instrument already assigned keep their chips and survive an unrelated edit', async () => {
    const id = await projectId('Team Project');
    const rex = await personId('Rex Retiree'); const old = await instId('Old Spec Scope'); const q = await personId('Quentin Other');
    const mid = await page.evaluate(([p, r, o, qq]) => {
      DB.run("INSERT INTO milestones (project_id, name, status) VALUES (?,'Retired Hands','pending')", [p]);
      const m = DB.row("SELECT id FROM milestones WHERE name='Retired Hands'").id;
      DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m, r]);
      DB.run('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [m, qq]);
      DB.run('INSERT INTO milestone_instruments (milestone_id, instrument_id) VALUES (?,?)', [m, o]);
      return m;
    }, [id, rex, old, q]);
    await openProject(id);
    await page.click(`[data-act="edit-milestone"][data-id="${mid}"]`);
    assert.equal(await page.locator(`.modal [data-owner="${rex}"].on`).count(), 1, 'the retired owner is still shown, ticked');
    assert.match(await page.textContent(`.modal [data-owner="${rex}"]`), /Rex Retiree \(Retired\)/);
    assert.equal(await page.locator(`.modal [data-inst="${old}"].on`).count(), 1);
    await page.fill('.modal #mse-note', 'only the note changed');
    await page.click('.modal [data-act="ms-edit-save"]');
    assert.equal(await lastToast(), 'Milestone updated');
    assert.deepEqual(await msOwners(mid), [rex, q].sort((a, b) => a - b));
    assert.deepEqual(await msInsts(mid), [old]);
    // And a retired owner who is NOT on a milestone cannot be added: no chip for them.
    await page.click(`[data-act="edit-milestone"][data-id="${(await msRow("Ms Renamed")).id}"]`);
    assert.equal(await page.locator(`.modal [data-owner="${rex}"]`).count(), 0);
    await page.evaluate(() => UI.closeAllModals());
    assert.deepEqual(errors, []);
  });

  test('milestone status picker: choosing a status saves it, closes the picker, re-renders and logs; Cancel changes nothing', async () => {
    const m = await msRow('Ms Renamed');
    await openProject(m.project_id);
    await page.click(`.ms[data-ms-id="${m.id}"] .badge[data-act="toggle-ms-status"]`);
    assert.equal(await modalCount(), 1);
    await page.click('.modal [data-act="close"]');
    assert.equal((await msRow('Ms Renamed')).status, 'pending');

    const logs = await logCount();
    await page.click(`.ms[data-ms-id="${m.id}"] .badge[data-act="toggle-ms-status"]`);
    await page.click('.modal .ms-status-choice[data-status="done"]');
    assert.equal(await lastToast(), 'Milestone marked done');
    assert.equal(await modalCount(), 0);
    assert.equal((await msRow('Ms Renamed')).status, 'done');
    assert.match(await page.textContent(`.ms[data-ms-id="${m.id}"] .badge[data-act="toggle-ms-status"]`), /Done/i);
    assert.equal(await logCount(), logs + 1);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'milestones.setStatus', entity_id: m.id });
    assert.deepEqual(errors, []);
  });

  test('delete milestone: a red Cancel on the confirmation, name escaped once; Cancel keeps it, Delete removes it and its owner and instrument links', async () => {
    const m = await msRow('Ms Renamed');
    await openProject(m.project_id);
    await page.click(`[data-act="ms-del"][data-id="${m.id}"]`);
    assert.equal(await page.textContent('.modal .head'), 'Delete Milestone');
    assert.equal(await page.textContent('.modal .body'), 'Delete milestone "Ms Renamed"? This cannot be undone.');
    assert.equal(await isDanger('.modal [data-act="no"]'), true);
    assert.equal(await isDanger('.modal [data-act="yes"]'), false);
    await page.click('.modal [data-act="no"]');
    assert.ok(await msRow('Ms Renamed'));

    const logs = await logCount();
    await page.click(`[data-act="ms-del"][data-id="${m.id}"]`);
    await page.click('.modal [data-act="yes"]');
    await page.waitForTimeout(200);
    assert.equal(await lastToast(), 'Milestone removed');
    assert.equal(await msRow('Ms Renamed'), null);
    assert.deepEqual(await msOwners(m.id), []);
    assert.deepEqual(await msInsts(m.id), []);
    assert.equal(await page.locator(`.ms[data-ms-id="${m.id}"]`).count(), 0);
    assert.equal(await logCount(), logs + 1);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'milestones.delete', entity_id: m.id });
    assert.deepEqual(errors, []);
  });

  test('delete milestone: a name with quote and tag characters is escaped exactly once in the confirmation', async () => {
    const id = await projectId('Team Project');
    const mid = await page.evaluate((p) => { DB.run("INSERT INTO milestones (project_id, name, status) VALUES (?,?,'pending')", [p, "Q'uote <b>bold</b>"]); return DB.row('SELECT last_insert_rowid() AS id').id; }, id);
    await openProject(id);
    await page.click(`[data-act="ms-del"][data-id="${mid}"]`);
    assert.equal(await page.textContent('.modal .body'), 'Delete milestone "Q\'uote <b>bold</b>"? This cannot be undone.');
    assert.equal(await page.locator('.modal .body b').count(), 0, 'no tag was injected');
    await page.click('.modal [data-act="no"]');
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Values a form cannot show must survive an unrelated edit ------------------------------ */

  // A project row with a value the Edit Project form has no ordinary choice for, written the way an
  // older version of the app could have left it. Then: open Edit Project, change only the tags, save.
  const legacyProject = (o) => page.evaluate((x) => {
    DB.run('INSERT INTO projects (code, title, status, priority, flags, grant_id) VALUES (?,?,?,?,?,?)', [x.code, x.title, x.status, x.priority, x.flags, x.grant == null ? null : x.grant]);
    return DB.row('SELECT last_insert_rowid() AS id').id;
  }, Object.assign({ status: 'Active', priority: 'Medium', flags: '' }, o));
  const editTagsOnly = async (id) => {
    await clickEditProject(id);
    await page.fill('.modal #ep-tags', 'only-tags');
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'Project updated');
    return projectRow(id);
  };

  test('edit project: a stored priority outside Low / Medium / High, and a blank one, survive an edit of the tags', async () => {
    const odd = await legacyProject({ code: 'LEG-P1', title: 'Legacy Priority', priority: 'Urgent' });
    await clickEditProject(odd);
    assert.equal(await page.inputValue('.modal #ep-priority'), 'Urgent', 'the stored value is the selected option');
    assert.deepEqual(await optionsOf('.modal #ep-priority'), ['Urgent', 'Low', 'Medium', 'High'], 'no blank choice for a stored value');
    await page.evaluate(() => UI.closeAllModals());
    let r = await editTagsOnly(odd);
    assert.deepEqual([r.priority, r.tags], ['Urgent', 'only-tags']);

    const blank = await legacyProject({ code: 'LEG-P2', title: 'Blank Priority', priority: '' });
    await clickEditProject(blank);
    assert.equal(await page.inputValue('.modal #ep-priority'), '');
    assert.deepEqual(await optionsOf('.modal #ep-priority'), ['-- Not Set --', 'Low', 'Medium', 'High']);
    await page.evaluate(() => UI.closeAllModals());
    r = await editTagsOnly(blank);
    assert.deepEqual([r.priority, r.tags], ['', 'only-tags']);

    // A project with an ordinary priority gets neither extra option, and a chosen priority still saves.
    const fine = await legacyProject({ code: 'LEG-P3', title: 'Ordinary Priority', priority: 'High' });
    await clickEditProject(fine);
    assert.deepEqual(await optionsOf('.modal #ep-priority'), ['Low', 'Medium', 'High']);
    await page.selectOption('.modal #ep-priority', 'Low');
    await page.click('.modal [data-act="ep-save"]');
    assert.equal((await projectRow(fine)).priority, 'Low');
    assert.deepEqual(errors, []);
  });

  test('edit project: a stored flag that is not on the chip list stays a selected chip and survives an edit of the tags; clicking it off removes it', async () => {
    const id = await legacyProject({ code: 'LEG-F1', title: 'Legacy Flag', flags: 'Blocked,Legacy-flag <b>' });
    await clickEditProject(id);
    assert.equal(await page.locator('.modal [data-flag="Legacy-flag <b>"].on').count(), 1, 'a selected chip for the unknown flag');
    assert.equal(await page.textContent('.modal [data-flag="Legacy-flag <b>"]'), 'Legacy-flag <b>');
    assert.equal(await page.locator('.modal .chips b').count(), 0, 'its text is escaped');
    assert.equal(await page.locator('.modal [data-flag="Blocked"].on').count(), 1);
    assert.equal(await page.locator('.modal [data-flag="At-risk"].on').count(), 0);
    await page.evaluate(() => UI.closeAllModals());
    let r = await editTagsOnly(id);
    assert.deepEqual([r.flags, r.tags], ['Blocked,Legacy-flag <b>', 'only-tags']);

    await clickEditProject(id);
    await page.click('.modal [data-flag="Legacy-flag <b>"]');
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'Project updated');
    assert.equal((await projectRow(id)).flags, 'Blocked', 'the person can still remove it on purpose');
    assert.deepEqual(errors, []);
  });

  test('edit project: a grant id whose grant no longer exists stays selected, labelled as missing, and survives an edit of the tags', async () => {
    const id = await legacyProject({ code: 'LEG-G1', title: 'Legacy Grant', grant: 9999 });
    await clickEditProject(id);
    assert.equal(await page.inputValue('.modal #ep-grant'), '9999');
    assert.equal(await page.textContent('.modal #ep-grant option:checked'), 'Grant no longer on record');
    await page.evaluate(() => UI.closeAllModals());
    const r = await editTagsOnly(id);
    assert.deepEqual([r.grant_id, r.tags], [9999, 'only-tags']);

    // A project with a real grant, or none, gets no such option; choosing "No Grant" still clears it.
    const real = await page.evaluate(() => DB.row("SELECT id FROM grants WHERE name='Spec Grant'").id);
    const withGrant = await legacyProject({ code: 'LEG-G2', title: 'Real Grant', grant: real });
    await clickEditProject(withGrant);
    assert.equal(await page.locator('.modal #ep-grant option', { hasText: 'no longer on record' }).count(), 0);
    await page.selectOption('.modal #ep-grant', '');
    await page.click('.modal [data-act="ep-save"]');
    assert.equal((await projectRow(withGrant)).grant_id, null);
    assert.deepEqual(errors, []);
  });

  test('edit project: a stored status of Other (or off the list) stays selected and survives an edit of the tags', async () => {
    const other = await legacyProject({ code: 'LEG-S1', title: 'Status Other', status: 'Other' });
    await clickEditProject(other);
    assert.equal(await page.inputValue('.modal #ep-status'), 'Other');
    await page.evaluate(() => UI.closeAllModals());
    let r = await editTagsOnly(other);
    assert.deepEqual([r.status, r.tags], ['Other', 'only-tags']);

    const off = await legacyProject({ code: 'LEG-S2', title: 'Status Off List', status: 'Legacy Phase' });
    await clickEditProject(off);
    assert.equal(await page.inputValue('.modal #ep-status'), 'Legacy Phase');
    await page.evaluate(() => UI.closeAllModals());
    r = await editTagsOnly(off);
    assert.deepEqual([r.status, r.tags], ['Legacy Phase', 'only-tags']);

    // Choosing another status still works from a stored 'Other'.
    await clickEditProject(other);
    await page.selectOption('.modal #ep-status', 'Completed');
    await page.click('.modal [data-act="ep-save"]');
    assert.equal((await projectRow(other)).status, 'Completed');
    assert.deepEqual(errors, []);
  });

  const legacyMilestone = (name, status) => page.evaluate(([n, st]) => {
    DB.run("INSERT INTO milestones (project_id, name, due_date, status) VALUES (1,?,'2030-01-01',?)", [n, st]);
    return DB.row('SELECT last_insert_rowid() AS id').id;
  }, [name, status]);

  test('edit milestone: a stored status outside pending / in-progress / done (or blank) survives an edit of the note; the status picker shows it as current and Cancel keeps it', async () => {
    const odd = await legacyMilestone('Legacy Status Ms', 'blocked');
    await openProject(1);
    await page.click(`[data-act="edit-milestone"][data-id="${odd}"]`);
    assert.equal(await page.inputValue('.modal #mse-status'), 'blocked', 'the stored status is the selected option');
    assert.deepEqual(await optionsOf('.modal #mse-status'), ['blocked', 'Pending', 'In Progress', 'Done']);
    await page.fill('.modal #mse-note', 'only the note');
    await page.click('.modal [data-act="ms-edit-save"]');
    assert.equal(await lastToast(), 'Milestone updated');
    let r = await msRow('Legacy Status Ms');
    assert.deepEqual([r.status, r.note], ['blocked', 'only the note']);

    // The picker shows it as the current status (not a choice), and opening then cancelling changes nothing.
    await page.click(`.ms[data-ms-id="${odd}"] .badge[data-act="toggle-ms-status"]`);
    assert.equal(await modalCount(), 1);
    assert.equal((await page.textContent('.modal .ms-status-current')).trim(), 'blocked');
    assert.equal(await page.isDisabled('.modal .ms-status-current'), true);
    assert.equal(await page.locator('.modal .ms-status-choice.btn-primary').count(), 0, 'none of the three is marked current');
    assert.equal(await page.locator('.modal .ms-status-choice').count(), 3);
    await page.click('.modal [data-act="close"]');
    assert.equal((await msRow('Legacy Status Ms')).status, 'blocked');
    // Choosing one of the three still works from there.
    await page.click(`.ms[data-ms-id="${odd}"] .badge[data-act="toggle-ms-status"]`);
    await page.click('.modal .ms-status-choice[data-status="in-progress"]');
    assert.equal((await msRow('Legacy Status Ms')).status, 'in-progress');

    const blank = await legacyMilestone('Blank Status Ms', '');
    await openProject(1);
    await page.click(`[data-act="edit-milestone"][data-id="${blank}"]`);
    assert.equal(await page.inputValue('.modal #mse-status'), '');
    assert.deepEqual(await optionsOf('.modal #mse-status'), ['-- Not Set --', 'Pending', 'In Progress', 'Done']);
    await page.fill('.modal #mse-note', 'blank stays');
    await page.click('.modal [data-act="ms-edit-save"]');
    r = await msRow('Blank Status Ms');
    assert.deepEqual([r.status, r.note], ['', 'blank stays']);
    await page.click(`.ms[data-ms-id="${blank}"] .badge[data-act="toggle-ms-status"]`);
    assert.equal((await page.textContent('.modal .ms-status-current')).trim(), 'Not Set');
    await page.click('.modal [data-act="close"]');
    assert.equal((await msRow('Blank Status Ms')).status, '');
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Today's Agenda follows what is changed on top of it ------------------------------ */

  const openAgenda = async () => {
    await page.evaluate(() => App.route('calendar'));
    await page.waitForTimeout(150);
    await page.click('[data-act="open-today-modal"]');
    await page.waitForSelector('.modal:has-text("Today\'s Agenda")');
  };
  const agendaText = () => page.evaluate(() => document.querySelector('.modal[data-agenda="today"]').innerText);
  const todayMilestone = (name) => page.evaluate((n) => {
    DB.run("INSERT INTO milestones (project_id, name, due_date, status) VALUES (1,?,?,'pending')", [n, UI.today()]);
    return DB.row('SELECT last_insert_rowid() AS id').id;
  }, name);

  test('Today\'s Agenda: a status changed in the picker opened on top of it shows in the agenda without closing it', async () => {
    const id = await todayMilestone('Agenda Status Ms');
    await openAgenda();
    const badge = `.modal[data-agenda="today"] [data-act="toggle-ms-status"][data-id="${id}"]`;
    assert.match(await page.textContent(badge), /Pending/);
    await page.click(badge);
    assert.equal(await modalCount(), 2, 'the picker stacks on the agenda');
    await page.click('.modal-dim:last-child .ms-status-choice[data-status="done"]');
    await page.waitForTimeout(200);
    assert.equal(await modalCount(), 1, 'the agenda is still open');
    assert.match(await page.textContent(badge), /Done/, 'and shows the new status');
    assert.equal((await msRow('Agenda Status Ms')).status, 'done');
    assert.deepEqual(errors, []);
  });

  test('Today\'s Agenda: a milestone edited in Edit Milestone on top of it shows its new title and status; an edited booking shows its new title', async () => {
    const id = await todayMilestone('Agenda Edit Ms');
    const bk = await page.evaluate(() => {
      DB.run("INSERT INTO meetings (project_id, title, date, start_time, end_time, attendees, note, actions) VALUES (1,'Agenda Edit Booking',?,'09:00','10:00','','','')", [UI.today()]);
      return DB.row('SELECT last_insert_rowid() AS id').id;
    });
    await openAgenda();
    await page.evaluate(() => { document.querySelector('.modal[data-agenda="today"] .body').scrollTop = 0; });
    await page.click(`.modal[data-agenda="today"] [data-act="edit-milestone"][data-id="${id}"]`);
    await page.waitForSelector('#mse-name');
    await page.fill('#mse-name', 'Agenda Edit Ms Renamed');
    await page.selectOption('#mse-status', 'in-progress');
    await page.click(`${top} [data-act="ms-edit-save"]`);
    await page.waitForTimeout(200);
    assert.equal(await modalCount(), 1);
    let text = await agendaText();
    assert.match(text, /Agenda Edit Ms Renamed/);
    assert.doesNotMatch(text, /Agenda Edit Ms(?! Renamed)/);
    assert.match(await page.textContent(`.modal[data-agenda="today"] [data-act="toggle-ms-status"][data-id="${id}"]`), /In Progress/);

    await page.click(`.modal[data-agenda="today"] [data-act="edit-booking"][data-id="${bk}"]`);
    await page.waitForSelector('#bke-title');
    await page.fill('#bke-title', 'Agenda Edit Booking Renamed');
    await page.click(`${top} [data-act="booking-edit-save"]`);
    await page.waitForTimeout(300);
    assert.equal(await modalCount(), 1);
    text = await agendaText();
    assert.match(text, /Agenda Edit Booking Renamed/);
    assert.doesNotMatch(text, /Agenda Edit Booking(?! Renamed)/);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Removing a member or an instrument asks first ------------------------------ */

  test('remove team member: the question names the person (escaped once), the red button is Cancel, Cancel keeps the member, Remove removes exactly that one', async () => {
    const pia = await personId('Pia Pi'); const nell = await personId("Nell O'Namesake <b>"); const tia = await personId('Tia Team'); const q = await personId('Quentin Other');
    const id = await makeProject({ code: 'RM-1', title: 'Remove Members', pi: pia });
    await page.evaluate(([p, a, b, c]) => [a, b, c].forEach((x) => DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Student')", [p, x])), [id, nell, tia, q]);
    await openProject(id);
    await page.click(`[data-act="remove-project-person"][data-id="${nell}"]`);
    assert.equal(await page.textContent('.modal .head'), 'Remove Team Member');
    assert.equal(await page.textContent('.modal .body'), "Remove Nell O'Namesake <b> from this project's team? Their milestones and bookings are not affected.");
    assert.equal(await page.locator('.modal .body b').count(), 0, 'no tag was injected');
    assert.equal(await page.textContent('.modal [data-act="yes"]'), 'Remove');
    assert.equal(await isDanger('.modal [data-act="no"]'), true, 'the red button is Cancel');
    assert.equal(await isDanger('.modal [data-act="yes"]'), false);
    const logs = await logCount();
    await page.click('.modal [data-act="no"]');
    assert.equal(await modalCount(), 0);
    assert.deepEqual((await team(id)).map((r) => r.person_id).sort(), [pia, nell, tia, q].sort(), 'Cancel keeps everyone');
    assert.equal(await logCount(), logs);

    await page.click(`[data-act="remove-project-person"][data-id="${nell}"]`);
    await page.click('.modal [data-act="yes"]');
    await page.waitForTimeout(200);
    assert.equal(await lastToast(), 'Member removed');
    assert.deepEqual((await team(id)).map((r) => r.person_id).sort(), [pia, tia, q].sort(), 'exactly one member went');
    assert.equal(await logCount(), logs + 1);
    assert.deepEqual(errors, []);
  });

  test('remove team member: a double click on the remove icon removes one member at most, never the one who moves up into its place', async () => {
    const pia = await personId('Pia Pi'); const nell = await personId("Nell O'Namesake <b>"); const tia = await personId('Tia Team'); const q = await personId('Quentin Other');
    const id = await makeProject({ code: 'RM-2', title: 'Double Click Members', pi: pia });
    await page.evaluate(([p, a, b, c]) => [a, b, c].forEach((x) => DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'Student')", [p, x])), [id, nell, tia, q]);
    await openProject(id);
    await page.dblclick(`[data-act="remove-project-person"][data-id="${nell}"]`);
    await page.waitForTimeout(300);
    const left = async () => (await team(id)).map((r) => r.person_id);
    // Whether the second click lands on the dialog's backdrop (dismissing it) or on the dialog, the
    // question is the only thing the double click can have produced; nobody is gone yet.
    assert.deepEqual((await left()).sort(), [pia, nell, tia, q].sort(), 'a double click removes nobody by itself');
    if (await modalCount()) {
      await page.click('.modal [data-act="yes"]');
      await page.waitForTimeout(200);
    }
    const after = await left();
    assert.ok(after.includes(tia) && after.includes(q) && after.includes(pia), 'the members who moved up are still there');
    assert.ok(after.length >= 3);
    assert.deepEqual(errors, []);
  });

  test('remove instrument: the question names the instrument (escaped once), the red button is Cancel, Cancel keeps it, Remove unlinks exactly that one', async () => {
    const pia = await personId('Pia Pi');
    const id = await makeProject({ code: 'RM-3', title: 'Remove Instruments', pi: pia });
    const [odd, spec, spare] = await page.evaluate(([p]) => {
      DB.run("INSERT INTO instruments (name, status) VALUES (?, 'Available')", ["Scope O'Odd <b>"]);
      const a = DB.row('SELECT last_insert_rowid() AS id').id;
      const b = DB.row("SELECT id FROM instruments WHERE name='Spec Scope'").id;
      const c = DB.row("SELECT id FROM instruments WHERE name='Spare Scope'").id;
      [a, b, c].forEach((x) => DB.run('INSERT INTO project_instruments (project_id, instrument_id) VALUES (?,?)', [p, x]));
      return [a, b, c];
    }, [id]);
    await openProject(id);
    await page.click(`[data-act="remove-project-instrument"][data-id="${odd}"]`);
    assert.equal(await page.textContent('.modal .head'), 'Remove Instrument');
    assert.equal(await page.textContent('.modal .body'), "Remove Scope O'Odd <b> from this project? Milestones that mention it and past bookings are not affected.");
    assert.equal(await page.locator('.modal .body b').count(), 0, 'no tag was injected');
    assert.equal(await page.textContent('.modal [data-act="yes"]'), 'Remove');
    assert.equal(await isDanger('.modal [data-act="no"]'), true, 'the red button is Cancel');
    assert.equal(await isDanger('.modal [data-act="yes"]'), false);
    await page.click('.modal [data-act="no"]');
    assert.deepEqual((await links(id)).sort(), [odd, spec, spare].sort(), 'Cancel keeps all three');

    await page.click(`[data-act="remove-project-instrument"][data-id="${odd}"]`);
    await page.click('.modal [data-act="yes"]');
    await page.waitForTimeout(200);
    assert.equal(await lastToast(), 'Instrument unassigned');
    assert.deepEqual((await links(id)).sort(), [spec, spare].sort(), 'exactly one instrument went');
    assert.deepEqual(errors, []);
  });

  test('remove instrument: a double click on the remove icon cannot remove the next instrument as the cards move up', async () => {
    const pia = await personId('Pia Pi');
    const id = await makeProject({ code: 'RM-4', title: 'Double Click Instruments', pi: pia });
    const [spec, spare] = [await instId('Spec Scope'), await instId('Spare Scope')];
    await page.evaluate(([p, a, b]) => [a, b].forEach((x) => DB.run('INSERT INTO project_instruments (project_id, instrument_id) VALUES (?,?)', [p, x])), [id, spec, spare]);
    await openProject(id);
    await page.dblclick(`[data-act="remove-project-instrument"][data-id="${spec}"]`);
    await page.waitForTimeout(300);
    assert.deepEqual((await links(id)).sort(), [spec, spare].sort(), 'a double click removes nothing by itself');
    if (await modalCount()) { await page.click('.modal [data-act="yes"]'); await page.waitForTimeout(200); }
    assert.ok((await links(id)).includes(spare), 'the instrument that moved up is still there');
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Screens re-render ------------------------------ */

  test('the dashboard and the project screens show what the dialogs saved, with no JavaScript error', async () => {
    // An overdue milestone on an active project, saved through the dialog, must reach the dashboard.
    const id = await projectId('Team Project');
    await openProject(id);
    await page.click('[data-act="add-milestone"]');
    await page.fill('.modal #ms-name', 'Dashboard Overdue Marker');
    await page.fill('.modal #ms-due', '2020-01-01');
    await page.click('.modal [data-act="ms-save"]');
    assert.equal(await lastToast(), 'Milestone added');

    await page.evaluate(() => App.route('dashboard'));
    await page.waitForTimeout(250);
    assert.match(await page.textContent('#view, main, body'), /Dashboard Overdue Marker/);

    await page.evaluate(() => App.route('projects'));
    await page.waitForTimeout(200);
    assert.match(await page.textContent('body'), /Team Project/);
    assert.match(await page.textContent('body'), /Inline PI Project/);

    await openProject(id);
    assert.match(await page.textContent('body'), /Dashboard Overdue Marker/);
    assert.deepEqual(errors, []);
  });

  /* Second review of ruling H1 (N2): an Edit dialog echoes the whole flag list back, and a stored flag that
     holds a hidden character is not "changed" by being sent back. */
  test('edit project: an untouched save keeps a stored flag that holds a hidden character; no refusal, nobody flagged', async () => {
    const id = await makeProject({ code: 'H1-FLAG', title: 'Stored Odd Flag', pi: await personId('Pia Pi') });
    await page.evaluate((i) => { DB.run("UPDATE projects SET flags=? WHERE id=?", ['At-risk,Old\u202EFlag', i]); DB.run('DELETE FROM security_flags'); }, id);
    await clickEditProject(id);
    await page.fill('.modal #ep-notes', 'saved with the odd flag');
    await page.click('.modal [data-act="ep-save"]');
    assert.equal(await lastToast(), 'Project updated');
    assert.equal(await modalCount(), 0, 'the dialog closed: nothing was refused');
    const row = await projectRow(id);
    assert.equal(row.flags, 'At-risk,Old\u202EFlag', 'the stored flag is exactly as it was');
    assert.equal(row.notes, 'saved with the odd flag');
    assert.equal(await countRows('security_flags'), 0, 'a stored value sent back is not an attempt');
    assert.deepEqual(errors, []);
  });

});
