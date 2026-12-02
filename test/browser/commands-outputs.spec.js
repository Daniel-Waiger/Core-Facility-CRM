/* commands-outputs.spec.js — the project Custom Field and Research Output dialogs, driven through
 * a real browser.
 *
 * The rules themselves are proven in test/unit/commands-outputs.test.js. What only a browser can
 * show is the other half: that each dialog hands its command the right fields (and only the
 * fields it is showing), that a refusal leaves the dialog open with nothing stored, that a
 * confirmation appears (red button on Cancel for a delete) with a name escaped exactly once, and
 * that the refusals the owner added (archived projects and namesake fields ask first, a field the
 * type does not use is never checked, a linked file must belong to the same project) are the ones
 * a person actually meets. Uploads themselves are out of scope, but a PDF picked on the Research
 * Outputs card opens the Add dialog with a file already attached, so that path is walked too.
 */
'use strict';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('Custom field and research output dialogs save through the command layer', { skip }, () => {
  let browser, srv, page, arch;
  const errors = [];

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
    arch = await page.evaluate(() => {
      DB.run("INSERT INTO projects (code, title, status, is_archived) VALUES ('ARCH-1','Arch O''Proj <i>','Active',1)");
      return DB.row("SELECT id FROM projects WHERE code='ARCH-1'").id;
    });
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => UI.closeAllModals());
    await openProject(1);
  });

  const lastToast = () => page.evaluate(() => {
    const all = document.querySelectorAll('#toasts .toast span:last-child');
    return all.length ? all[all.length - 1].textContent : '';
  });
  const modalCount = () => page.evaluate(() => document.querySelectorAll('.modal').length);
  const countRows = (table) => page.evaluate((t) => DB.row(`SELECT COUNT(*) AS c FROM ${t}`).c, table);
  const lastLog = () => page.evaluate(() => DB.row('SELECT actor, command, entity_id FROM change_log ORDER BY id DESC LIMIT 1'));
  const logCount = () => countRows('change_log');
  const kvByKey = (pid, key) => page.evaluate(([p, k]) => DB.row('SELECT * FROM kv WHERE project_id=? AND key=?', [p, k]), [pid, key]);
  const outByTitle = (t) => page.evaluate((n) => DB.row('SELECT * FROM project_outputs WHERE title=?', [n]), t);
  const isDanger = (sel) => page.evaluate((s) => document.querySelector(s).classList.contains('btn-danger'), sel);
  const top = '.modal-dim:last-child';
  async function openProject(id) {
    await page.evaluate((i) => { App.route('dashboard'); App.route('project', i); }, id);
    await page.waitForTimeout(250);
  }
  const addKv = (pid, key, value) => page.evaluate(([p, k, v]) => { DB.run('INSERT INTO kv (project_id, key, value) VALUES (?,?,?)', [p, k, v]); return DB.row('SELECT last_insert_rowid() AS id').id; }, [pid, key, value]);
  const addOut = (o) => page.evaluate((x) => {
    DB.run('INSERT INTO project_outputs (project_id, type, title, reference, date, note, doi, url, authors, acknowledges_facility, file_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [x.project_id, x.type, x.title, x.reference || '', x.date || '', x.note || '', x.doi || '', x.url || '', x.authors || '', x.ack ? 1 : 0, x.file_id || null]);
    return DB.row('SELECT last_insert_rowid() AS id').id;
  }, o);
  const isHidden = (sel) => page.evaluate((s) => document.querySelector(s).closest('[data-out-field]').hidden, sel);

  /* ------------------------------ Custom fields ------------------------------ */

  test('add field: a blank name or value is refused; the dialog stays open and nothing is stored', async () => {
    const before = await countRows('kv'); const logs = await logCount();
    await page.click('[data-act="kv-add"]');
    await page.fill('.modal #kv-k', 'Only a name');
    await page.click('.modal [data-act="kv-save"]');
    assert.equal(await lastToast(), 'Both field name and value are required');
    await page.fill('.modal #kv-k', '');
    await page.fill('.modal #kv-v', 'Only a value');
    await page.click('.modal [data-act="kv-save"]');
    assert.equal(await lastToast(), 'Both field name and value are required');
    assert.equal(await modalCount(), 1);
    assert.equal(await countRows('kv'), before);
    assert.equal(await logCount(), logs);
    assert.deepEqual(errors, []);
  });

  test('add field: stored trimmed on the project the button sat on, logged, and the list re-rendered', async () => {
    await page.click('[data-act="kv-add"]');
    await page.fill('.modal #kv-k', " Ethics O'No <b> ");
    await page.fill('.modal #kv-v', ' ET-1 ');
    await page.click('.modal [data-act="kv-save"]');
    assert.equal(await lastToast(), 'Field added');
    assert.equal(await modalCount(), 0);
    const f = await kvByKey(1, "Ethics O'No <b>");
    assert.ok(f, 'the name is stored trimmed and unescaped');
    assert.equal(f.value, 'ET-1');
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'customFields.create', entity_id: f.id });
    assert.equal(await page.locator(`[data-act="kv-edit"][data-id="${f.id}"]`).count(), 1);
    assert.deepEqual(errors, []);
  });

  test('add field: a namesake on the same project asks "Duplicate Name"; Cancel adds nothing, Continue adds; another project is not asked', async () => {
    const before = await countRows('kv');
    await page.click('[data-act="kv-add"]');
    await page.fill('.modal #kv-k', "ethics o'no <B>");
    await page.fill('.modal #kv-v', 'second');
    await page.click('.modal [data-act="kv-save"]');
    assert.equal(await page.textContent(`${top} .head`), 'Duplicate Name');
    assert.match(await page.textContent(`${top} .body`), /^There is already a custom field named "Ethics O'No <b>"\. Continue anyway\?/);
    assert.equal(await page.textContent(`${top} [data-act="yes"]`), 'Continue');
    await page.click(`${top} [data-act="no"]`);
    assert.equal(await countRows('kv'), before);
    assert.equal(await modalCount(), 1, 'the dialog stays open');
    await page.click('.modal [data-act="kv-save"]');
    await page.click(`${top} [data-act="yes"]`);
    assert.equal(await lastToast(), 'Field added');
    assert.equal(await countRows('kv'), before + 1);

    await openProject(2);
    await page.click('[data-act="kv-add"]');
    await page.fill('.modal #kv-k', "Ethics O'No <b>");
    await page.fill('.modal #kv-v', 'other project');
    await page.click('.modal [data-act="kv-save"]');
    assert.equal(await lastToast(), 'Field added', 'no question: the name is free on this project');
    assert.equal(await modalCount(), 0);
    assert.deepEqual(errors, []);
  });

  test('add field to an archived project asks "Project Archived" first', async () => {
    await openProject(arch);
    const before = await countRows('kv');
    await page.click('[data-act="kv-add"]');
    await page.fill('.modal #kv-k', 'Archive note');
    await page.fill('.modal #kv-v', 'v');
    await page.click('.modal [data-act="kv-save"]');
    assert.equal(await page.textContent(`${top} .head`), 'Project Archived');
    assert.equal(await page.textContent(`${top} .body`), `"Arch O'Proj <i>" is archived. Add this to it anyway?`);
    assert.equal(await page.textContent(`${top} [data-act="yes"]`), 'Add Anyway');
    await page.click(`${top} [data-act="no"]`);
    assert.equal(await countRows('kv'), before);
    assert.equal(await modalCount(), 1);
    await page.click('.modal [data-act="kv-save"]');
    await page.click(`${top} [data-act="yes"]`);
    assert.equal(await lastToast(), 'Field added');
    assert.ok(await kvByKey(arch, 'Archive note'));
    assert.deepEqual(errors, []);
  });

  test('edit field: opens with stored values, refuses a blank, saves; renaming onto a namesake asks, an unchanged name does not', async () => {
    const a = await addKv(1, 'Edit Me', 'one');
    await addKv(1, 'Taken Name', 'two');
    await openProject(1);
    await page.click(`[data-act="kv-edit"][data-id="${a}"]`);
    assert.equal(await page.inputValue('.modal #kve-k'), 'Edit Me');
    assert.equal(await page.inputValue('.modal #kve-v'), 'one');
    await page.fill('.modal #kve-v', '');
    await page.click('.modal [data-act="kv-edit-save"]');
    assert.equal(await lastToast(), 'Both field name and value are required');
    assert.equal(await modalCount(), 1);
    assert.equal((await kvByKey(1, 'Edit Me')).value, 'one', 'nothing was stored');

    await page.fill('.modal #kve-k', 'taken name');
    await page.fill('.modal #kve-v', 'three');
    await page.click('.modal [data-act="kv-edit-save"]');
    assert.equal(await page.textContent(`${top} .head`), 'Duplicate Name');
    await page.click(`${top} [data-act="no"]`);
    assert.equal(await modalCount(), 1);
    assert.equal((await kvByKey(1, 'Edit Me')).value, 'one');

    await page.fill('.modal #kve-k', ' Edit Me ');
    await page.click('.modal [data-act="kv-edit-save"]');
    assert.equal(await lastToast(), 'Field updated');
    assert.equal(await modalCount(), 0, 'keeping the name asks nothing');
    assert.equal((await kvByKey(1, 'Edit Me')).value, 'three');
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'customFields.update', entity_id: a });
    assert.deepEqual(errors, []);
  });

  test('delete field: a Delete Field confirmation, red button on Cancel, name escaped once; Cancel keeps, Delete removes', async () => {
    const id = await addKv(1, "Del O'Hara <i>", 'v');
    await openProject(1);
    const btn = `[data-act="kv-del"][data-id="${id}"]`;
    await page.click(btn);
    assert.equal(await page.textContent(`${top} .head`), 'Delete Field');
    assert.equal(await page.textContent(`${top} .body`), `Delete custom field "Del O'Hara <i>"? This cannot be undone.`);
    assert.equal(await isDanger(`${top} [data-act="no"]`), true);
    assert.equal(await isDanger(`${top} [data-act="yes"]`), false);
    assert.equal(await page.textContent(`${top} [data-act="yes"]`), 'Delete');
    await page.click(`${top} [data-act="no"]`);
    assert.ok(await kvByKey(1, "Del O'Hara <i>"), 'Cancel keeps it');

    await page.click(btn);
    await page.click(`${top} [data-act="yes"]`);
    assert.equal(await lastToast(), 'Field deleted');
    assert.equal(await kvByKey(1, "Del O'Hara <i>"), null);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'customFields.delete', entity_id: id });
    assert.equal(await page.locator(btn).count(), 0);
    assert.deepEqual(errors, []);
  });

  /* ------------------------------ Research outputs ------------------------------ */

  test('add output: a missing title, a bad DOI and a bad web address are each refused; nothing is stored', async () => {
    const before = await countRows('project_outputs'); const logs = await logCount();
    await page.click('[data-act="output-add"]');
    await page.click('.modal [data-act="output-save"]');
    assert.equal(await lastToast(), 'Type and title are required');
    await page.fill('.modal #out-title', 'Never saved');
    await page.fill('.modal #out-doi', 'not a doi');
    await page.click('.modal [data-act="output-save"]');
    assert.equal(await lastToast(), 'Enter a valid DOI, e.g. 10.1000/xyz123');
    await page.fill('.modal #out-doi', '');
    await page.fill('.modal #out-url', 'ftp://nope');
    await page.click('.modal [data-act="output-save"]');
    assert.equal(await lastToast(), 'Enter a full web address starting with http:// or https://');
    assert.equal(await modalCount(), 1);
    assert.equal(await countRows('project_outputs'), before);
    assert.equal(await logCount(), logs);
    assert.deepEqual(errors, []);
  });

  test('add output: every field reaches the database (the DOI normalised), the change is logged, the list re-rendered', async () => {
    await page.click('[data-act="output-add"]');
    await page.selectOption('.modal #out-type', 'publication');
    await page.fill('.modal #out-title', "  Islets O'Neil <b>  ");
    await page.fill('.modal #out-reference', ' Nature 2026 ');
    await page.fill('.modal #out-doi', 'https://doi.org/10.1000/xyz123');
    await page.fill('.modal #out-url', 'https://example.org/paper');
    await page.fill('.modal #out-authors', 'A. One; B. Two');
    await page.check('.modal #out-ack');
    await page.fill('.modal #out-date', '2026-05-04');
    await page.fill('.modal #out-note', ' a note ');
    await page.click('.modal [data-act="output-save"]');

    assert.equal(await lastToast(), 'Output added');
    assert.equal(await modalCount(), 0);
    const o = await outByTitle("Islets O'Neil <b>");
    assert.ok(o, 'the title is stored trimmed and unescaped');
    assert.deepEqual(
      [o.project_id, o.type, o.reference, o.doi, o.url, o.authors, o.acknowledges_facility, o.date, o.note, o.file_id],
      [1, 'publication', 'Nature 2026', '10.1000/xyz123', 'https://example.org/paper', 'A. One; B. Two', 1, '2026-05-04', 'a note', null]
    );
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'outputs.create', entity_id: o.id });
    assert.equal(await page.locator(`[data-act="output-edit"][data-id="${o.id}"]`).count(), 1);
    assert.deepEqual(errors, []);
  });

  test('add output: a field the chosen type hides is not checked and is stored blank, even if something was typed under another type', async () => {
    await page.click('[data-act="output-add"]');
    await page.fill('.modal #out-title', 'Thesis with stray DOI');
    await page.fill('.modal #out-doi', 'garbage that is not a doi');
    await page.selectOption('.modal #out-type', 'thesis');
    assert.equal(await isHidden('.modal #out-doi'), true, 'a thesis has no DOI field');
    assert.equal(await isHidden('.modal #out-reference'), false);
    await page.fill('.modal #out-reference', 'Hebrew University, PhD');
    await page.click('.modal [data-act="output-save"]');
    assert.equal(await lastToast(), 'Output added', 'the hidden DOI was not validated');
    const o = await outByTitle('Thesis with stray DOI');
    assert.deepEqual([o.type, o.doi, o.reference], ['thesis', '', 'Hebrew University, PhD']);
    assert.deepEqual(errors, []);
  });

  test('add output to an archived project asks "Project Archived" first; Cancel stores nothing, Add Anyway stores it', async () => {
    await openProject(arch);
    const before = await countRows('project_outputs');
    await page.click('[data-act="output-add"]');
    await page.fill('.modal #out-title', 'On the archive');
    await page.click('.modal [data-act="output-save"]');
    assert.equal(await page.textContent(`${top} .head`), 'Project Archived');
    assert.equal(await page.textContent(`${top} .body`), `"Arch O'Proj <i>" is archived. Add this to it anyway?`);
    await page.click(`${top} [data-act="no"]`);
    assert.equal(await countRows('project_outputs'), before);
    assert.equal(await modalCount(), 1);
    await page.click('.modal [data-act="output-save"]');
    await page.click(`${top} [data-act="yes"]`);
    assert.equal(await lastToast(), 'Output added');
    assert.equal((await outByTitle('On the archive')).project_id, arch);
    assert.deepEqual(errors, []);
  });

  test('a PDF picked on the Outputs card opens Add Output with the file attached, and Save links it to the output', async () => {
    const before = await countRows('files');
    await page.locator('[data-output-file-input="1"]').setInputFiles({ name: 'islet-paper.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') });
    await page.waitForSelector('.modal #out-title');
    assert.equal(await page.inputValue('.modal #out-title'), 'islet-paper', 'the title falls back to the file name');
    assert.equal(await countRows('files'), before + 1);
    const fileId = await page.evaluate(() => DB.row("SELECT id FROM files WHERE name='islet-paper.pdf'").id);
    assert.equal(await page.inputValue('.modal #out-file-id'), String(fileId));
    await page.click('.modal [data-act="output-save"]');
    assert.equal(await lastToast(), 'Output added');
    const o = await outByTitle('islet-paper');
    assert.deepEqual([o.project_id, o.file_id], [1, fileId]);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'outputs.create', entity_id: o.id });
    assert.deepEqual(errors, []);
  });

  test('a linked file must belong to the same project: another project\'s file is refused, nothing stored', async () => {
    const foreign = await page.evaluate(() => {
      DB.run("INSERT INTO files (project_id, name, kind, path) VALUES (2, 'elsewhere.pdf', 'link', 'https://example.org/x.pdf')");
      return DB.row('SELECT last_insert_rowid() AS id').id;
    });
    const before = await countRows('project_outputs');
    await page.click('[data-act="output-add"]');
    await page.fill('.modal #out-title', 'Wrong file');
    await page.evaluate((f) => { document.querySelector('.modal #out-file-id').value = String(f); }, foreign);
    await page.click('.modal [data-act="output-save"]');
    assert.equal(await lastToast(), 'File "elsewhere.pdf" belongs to a different project and cannot be linked to this output');
    assert.equal(await modalCount(), 1);
    assert.equal(await countRows('project_outputs'), before);
    assert.deepEqual(errors, []);
  });

  test('edit output: opens with stored values; a bad DOI is refused; a change saves and keeps the linked file', async () => {
    const fileId = await page.evaluate(() => {
      DB.run("INSERT INTO files (project_id, name, kind, path) VALUES (1, 'linked.pdf', 'link', 'https://example.org/l.pdf')");
      return DB.row('SELECT last_insert_rowid() AS id').id;
    });
    const id = await addOut({ project_id: 1, type: 'publication', title: 'Edit this output', reference: 'J. Imaging', doi: '10.1000/abc', url: 'https://example.org/a', authors: 'X', ack: true, date: '2026-01-02', note: 'n', file_id: fileId });
    await openProject(1);
    await page.click(`[data-act="output-edit"][data-id="${id}"]`);
    assert.equal(await page.inputValue('.modal #oute-title'), 'Edit this output');
    assert.equal(await page.inputValue('.modal #oute-doi'), '10.1000/abc');
    assert.equal(await page.isChecked('.modal #oute-ack'), true);

    await page.fill('.modal #oute-doi', 'nope');
    await page.click('.modal [data-act="output-edit-save"]');
    assert.equal(await lastToast(), 'Enter a valid DOI, e.g. 10.1000/xyz123');
    assert.equal(await modalCount(), 1);
    assert.equal((await outByTitle('Edit this output')).doi, '10.1000/abc', 'nothing was stored');

    await page.fill('.modal #oute-doi', 'doi:10.1000/new');
    await page.fill('.modal #oute-title', 'Edited output');
    await page.uncheck('.modal #oute-ack');
    await page.fill('.modal #oute-note', 'changed');
    await page.click('.modal [data-act="output-edit-save"]');
    assert.equal(await lastToast(), 'Output updated');
    assert.equal(await modalCount(), 0);
    const o = await outByTitle('Edited output');
    assert.deepEqual([o.id, o.doi, o.acknowledges_facility, o.note, o.file_id, o.reference, o.date], [id, '10.1000/new', 0, 'changed', fileId, 'J. Imaging', '2026-01-02']);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'outputs.update', entity_id: id });
    assert.deepEqual(errors, []);
  });

  test('edit output: an unrelated edit of a record whose type does not use a stored DOI leaves that DOI alone; changing the type clears it', async () => {
    const id = await addOut({ project_id: 1, type: 'thesis', title: 'Old thesis', reference: 'Uni', doi: '10.1000/legacy' });
    await openProject(1);
    await page.click(`[data-act="output-edit"][data-id="${id}"]`);
    assert.equal(await isHidden('.modal #oute-doi'), true);
    await page.fill('.modal #oute-note', 'note only');
    await page.click('.modal [data-act="output-edit-save"]');
    assert.equal(await lastToast(), 'Output updated');
    let o = await outByTitle('Old thesis');
    assert.deepEqual([o.note, o.doi], ['note only', '10.1000/legacy'], 'the stored DOI survived a note-only edit');

    await page.click(`[data-act="output-edit"][data-id="${id}"]`);
    await page.selectOption('.modal #oute-type', 'poster');
    await page.click('.modal [data-act="output-edit-save"]');
    assert.equal(await lastToast(), 'Output updated');
    o = await outByTitle('Old thesis');
    assert.deepEqual([o.type, o.doi], ['poster', ''], 'a type change to one that does not use a DOI clears it');
    assert.deepEqual(errors, []);
  });

  test('edit output: a date stored as 2026/11/05 survives an edit of another field; a shown date that is cleared is cleared', async () => {
    const odd = await addOut({ project_id: 1, type: 'poster', title: 'Odd dated poster', date: '2026/11/05' });
    const ok = await addOut({ project_id: 1, type: 'poster', title: 'Fine dated poster', date: '2026-03-05' });
    await openProject(1);
    await page.click(`[data-act="output-edit"][data-id="${odd}"]`);
    assert.equal(await page.inputValue('.modal #oute-date'), '', 'the input cannot show the stored value');
    await page.fill('.modal #oute-note', 'note only');
    await page.click('.modal [data-act="output-edit-save"]');
    assert.equal(await lastToast(), 'Output updated');
    let o = await outByTitle('Odd dated poster');
    assert.deepEqual([o.note, o.date], ['note only', '2026/11/05'], 'the stored date was left alone');

    await page.click(`[data-act="output-edit"][data-id="${ok}"]`);
    assert.equal(await page.inputValue('.modal #oute-date'), '2026-03-05');
    await page.fill('.modal #oute-date', '');
    await page.click('.modal [data-act="output-edit-save"]');
    assert.equal(await lastToast(), 'Output updated');
    o = await outByTitle('Fine dated poster');
    assert.equal(o.date, '', 'a date the person cleared is cleared');
    assert.deepEqual(errors, []);
  });

  test('delete output: a Delete Output confirmation, red button on Cancel, title escaped once; Cancel keeps, Delete removes', async () => {
    const id = await addOut({ project_id: 1, type: 'dataset', title: "Del O'Hara <i>" });
    await openProject(1);
    const btn = `[data-act="output-del"][data-id="${id}"]`;
    await page.click(btn);
    assert.equal(await page.textContent(`${top} .head`), 'Delete Output');
    assert.equal(await page.textContent(`${top} .body`), `Delete research output "Del O'Hara <i>"? This cannot be undone.`);
    assert.equal(await isDanger(`${top} [data-act="no"]`), true);
    assert.equal(await isDanger(`${top} [data-act="yes"]`), false);
    assert.equal(await page.textContent(`${top} [data-act="yes"]`), 'Delete');
    await page.click(`${top} [data-act="no"]`);
    assert.ok(await outByTitle("Del O'Hara <i>"), 'Cancel keeps it');

    await page.click(btn);
    await page.click(`${top} [data-act="yes"]`);
    assert.equal(await lastToast(), 'Output deleted');
    assert.equal(await outByTitle("Del O'Hara <i>"), null);
    assert.deepEqual(await lastLog(), { actor: 'ui', command: 'outputs.delete', entity_id: id });
    assert.equal(await page.locator(btn).count(), 0);
    assert.deepEqual(errors, []);
  });

  test('edit output: an old record with no type keeps it blank through an edit of its note, instead of becoming a publication', async () => {
    const id = await addOut({ project_id: 1, type: '', title: 'No type on record', reference: 'Somewhere' });
    await openProject(1);
    await page.click(`[data-act="output-edit"][data-id="${id}"]`);
    assert.equal(await page.inputValue('.modal #oute-type'), '', 'the form shows the type as not set');
    await page.fill('.modal #oute-note', 'note only');
    await page.click('.modal [data-act="output-edit-save"]');
    assert.equal(await lastToast(), 'Output updated');
    const o = await outByTitle('No type on record');
    assert.deepEqual([o.type, o.note], ['', 'note only']);
    assert.deepEqual(errors, []);
  });
});
