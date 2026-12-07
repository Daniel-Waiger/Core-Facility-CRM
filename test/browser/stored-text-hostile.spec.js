/* stored-text-hostile.spec.js — stored text is never trusted as HTML (1.16.1, third review, finding 2).
 *
 * Every text a screen shows was typed by a person, restored from a backup or written by an older version, so any of it can be hostile.
 * This spec plants hostile text in EVERY column of EVERY table (the tables are read from sqlite_master, so a new table or column is
 * covered without a line here), then visits every screen and opens every dialog, and asserts that no script ran (`window.__pwned`),
 * that no element was made from stored text (an image with src "x", an event handler attribute, a link or frame with a script URL),
 * and that no page error was thrown.
 *
 * The planting goes in passes, because a hostile date also breaks the lookups that find a booking on the Calendar and would hide the
 * very chip that shows its start time:
 *   - one pass for the text columns of every table together,
 *   - one pass for each date column on its own,
 *   - one pass for the number columns (a number column can hold text too: SQLite does not stop it),
 *   - the web-address columns, with a script URL and with an address that is safe to open but has a hostile tail.
 */
'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, setFlagScript, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

// A text that breaks out of a double-quoted attribute, a single-quoted one, a text area, a title and a text node.
const HOSTILE = '"\'></textarea></title></style></script><img src=x onerror=window.__pwned=1><svg onload=window.__pwned=1>';
const SCRIPT_URL = 'javascript:window.__pwned=1';
const SAFE_URL_HOSTILE_TAIL = 'https://example.org/"\'><img src=x onerror=window.__pwned=1>';

// Columns the app itself branches on (a kind, a category key, an actor): hostile values there only switch a branch off.
const STRUCTURAL = new Set([
  'vocab.category', 'change_log.actor', 'change_log.command', 'change_log.entity', 'security_flags.actor', 'security_flags.kind',
  'former_contacts.kind', 'app_config.key', 'files.kind', 'project_outputs.type', 'security_flags.entity', 'security_flags.command'
]);
// Date and time columns that decide which row a screen finds: planted one at a time.
const DATE_COLUMNS = ['meetings.date', 'milestones.due_date', 'service_entries.date', 'project_outputs.date', 'person_instrument_training.trained_on',
  'person_instrument_training.expires_on', 'projects.start_date', 'projects.end_date', 'meetings.start_time', 'meetings.end_time', 'meeting_staff.start_time', 'meeting_staff.end_time'];
const URL_COLUMNS = ['files.path', 'project_outputs.url', 'project_outputs.doi', 'meetings.link'];

describe('stored text is never trusted as HTML', { skip }, () => {
  let browser, srv, page;
  const errors = [];

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    await ctx.addInitScript(setFlagScript('admin-mode', '1'));
    page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); });
    // The hostile image asks for http://127.0.0.1/x: that request failing is the point, not an error.
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1500);
    await page.evaluate(() => {
      UI.stopTour && UI.stopTour(); UI.closeAllModals(); window.__pwned = 0;
      // Rows the demo does not have, so every card that shows stored text has one.
      const p = DB.row('SELECT id FROM projects ORDER BY id LIMIT 1').id;
      DB.run("INSERT INTO files (project_id, name, kind, path) VALUES (?, 'A Link', 'link', 'https://example.org/a')", [p]);
      DB.run("INSERT INTO project_outputs (project_id, type, title, reference, date, doi, url, authors, note) VALUES (?, 'publication', 'A Paper', 'J. Test 1', '2026-01-02', '10.1000/xyz', 'https://example.org/p', 'A. One; B. Two', 'note')", [p]);
      DB.run("INSERT INTO security_flags (at, actor, command, entity, entity_id, field, kind, count) VALUES ('2026-01-01T00:00:00Z', 'ai', 'people.create', 'people', 1, 'name', 'hidden-characters', 1)");
      DB.run("INSERT INTO change_log (at, actor, command, entity, entity_id, summary, input) VALUES ('2026-01-01T00:00:00Z', 'ai', 'people.create', 'people', 1, 'made a person', '{}')");
      DB.run("INSERT INTO former_contacts (person_id, kind, value, at) VALUES (1, 'email', 'old@lab.org', '2026-01-01T00:00:00Z')");
      DB.addOneOffTag('one-off');
      const m = DB.row('SELECT id FROM meetings ORDER BY id LIMIT 1').id;
      DB.run("UPDATE meetings SET tags='one-off' WHERE id=?", [m]);
      DB.run('INSERT INTO instrument_tier_rates (instrument_id, tier_id, cost) SELECT (SELECT MIN(id) FROM instruments), MIN(id), 5 FROM pricing_tiers');
    });
  });
  after(async () => { if (browser) await browser.close(); if (srv) await srv.close(); });

  const schema = () => page.evaluate(() => {
    const out = [];
    for (const t of DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")) {
      for (const c of DB.rows(`PRAGMA table_info(${t.name})`)) out.push({ table: t.name, col: c.name, type: String(c.type || '').toUpperCase(), pk: !!c.pk });
    }
    return out;
  });

  // Plants `value` in the given columns (all rows), remembering what was there.
  const plant = (cols, valueFor) => page.evaluate(([cols, valueFor]) => {
    window.__planted = [];
    DB.run('PRAGMA foreign_keys = OFF'); // a number column that holds text cannot be a foreign key: that is the point of planting it
    for (const [t, c] of cols) {
      const rows = DB.rows(`SELECT rowid AS rid, ${c} AS v FROM ${t}`);
      window.__planted.push([t, c, rows]);
      DB.run(`UPDATE ${t} SET ${c} = ? || rowid`, [valueFor[`${t}.${c}`]]); // the row number keeps a UNIQUE column unique
    }
    return window.__planted.reduce((n, p) => n + p[2].length, 0);
  }, [cols, valueFor]);
  const restore = () => page.evaluate(() => {
    for (const [t, c, rows] of window.__planted) for (const r of rows) DB.run(`UPDATE ${t} SET ${c} = ? WHERE rowid = ?`, [r.v, r.rid]);
    window.__planted = [];
    DB.run('PRAGMA foreign_keys = ON');
  });

  /* Visits every screen and opens every dialog, with the page's own code, and returns what it found. */
  const visit = () => page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const found = [];
    const probe = (where) => {
      document.querySelectorAll('[onerror],[onload],[onmouseover],[onfocus],[onclick],[onmouseenter],[onfocusin],[onmouseout],[onblur]').forEach((e) => found.push(`${where}: <${e.tagName.toLowerCase()}> has an event handler attribute`));
      document.querySelectorAll('img[src="x"]').forEach(() => found.push(`${where}: an image made from stored text`));
      document.querySelectorAll('a[href], [src], iframe, object, embed, form[action], button[formaction]').forEach((e) => {
        const v = e.getAttribute('href') || e.getAttribute('src') || e.getAttribute('action') || e.getAttribute('formaction') || '';
        if (/^\s*javascript:/i.test(v)) found.push(`${where}: a script address in <${e.tagName.toLowerCase()}>`);
        if (/^(iframe|object|embed)$/i.test(e.tagName)) found.push(`${where}: <${e.tagName.toLowerCase()}> made from stored text`);
      });
      if (window.__pwned) { found.push(`${where}: script ran (__pwned=${window.__pwned})`); window.__pwned = 0; }
    };
    const go = async (name, id) => { UI.closeAllModals(); App.route(name, id); await sleep(70); probe('screen ' + name + (id ? '#' + id : '')); };
    const click = async (act, attrs, where, keepOpen) => {
      const b = document.createElement('button');
      b.dataset.act = act;
      Object.entries(attrs || {}).forEach(([k, v]) => { b.dataset[k] = v; });
      document.body.appendChild(b);
      try { b.click(); } catch (e) { found.push(`${where || act}: threw ${e.message}`); }
      b.remove();
      await sleep(25);
      probe(where || act);
      if (!keepOpen) UI.closeAllModals();
    };
    const ids = (sql) => DB.rows(sql).map((r) => r.id);
    UI.storage.setItem('admin-mode', '1');
    for (const s of ['dashboard', 'projects', 'people', 'instruments', 'reports', 'settings']) await go(s);
    await click('open-today-modal', {}, 'today agenda');
    for (const mode of ['month', 'week', 'timeline']) {
      await go('calendar');
      Views.setCalMode(mode); await sleep(60); probe('calendar ' + mode);
      for (let i = 0; i < 3; i++) { Views.navCalendar(i === 0 ? 0 : 1); await sleep(40); probe('calendar ' + mode + ' +' + i); }
      Views.calToday(); await sleep(40);
    }
    Views.setCalMode('month');
    for (const id of ids('SELECT id FROM projects')) {
      await go('project', id);
      for (const act of ['edit-project', 'add-milestone', 'add-file', 'add-service-entry', 'output-add', 'add-project-person', 'add-project-instrument', 'kv-add']) await click(act, { id, projectId: id }, `project ${id} ${act}`);
    }
    for (const id of ids('SELECT id FROM people')) {
      await go('person', id);
      await click('edit-person', { id }, `person ${id} edit`);
      await click('training-add', { personId: id }, `person ${id} training`);
    }
    for (const id of ids('SELECT id FROM instruments')) {
      await go('instrument', id);
      await click('edit-instrument', { id }, `instrument ${id} edit`);
    }
    await go('settings');
    for (const [act, sql] of [['edit-milestone', 'SELECT id FROM milestones'], ['toggle-ms-status', 'SELECT id FROM milestones LIMIT 2'], ['output-view', 'SELECT id FROM project_outputs'],
      ['output-edit', 'SELECT id FROM project_outputs'], ['kv-edit', 'SELECT id FROM kv'], ['edit-booking', 'SELECT id FROM meetings'], ['email-attendees', 'SELECT id FROM meetings LIMIT 6'],
      ['edit-grant', 'SELECT id FROM grants'], ['edit-tier', 'SELECT id FROM pricing_tiers'], ['edit-service-entry', 'SELECT id FROM service_entries'],
      ['training-edit', 'SELECT id FROM person_instrument_training']]) {
      for (const id of ids(sql)) {
        await click(act, { id }, `${act} ${id}`);
      }
    }
    await go('reports');
    await click('rep-custom', {}, 'custom report', true);
    await click('rep-custom-run', {}, 'custom report run');
    await click('new-booking', { date: UI.today() }, 'new booking');
    await click('add-person', {}, 'add person');
    await click('add-instrument', {}, 'add instrument');
    await click('add-grant', {}, 'add grant');
    await go('dashboard');
    await sleep(350); // an image that fails to load fires its error handler a moment later
    probe('after the last screen');
    return [...new Set(found)];
  });

  const columns = [];
  before(async () => { columns.push(...(await schema())); });

  const textCols = () => columns.filter((c) => !c.pk && /CHAR|CLOB|TEXT/.test(c.type) && !STRUCTURAL.has(`${c.table}.${c.col}`) && !DATE_COLUMNS.includes(`${c.table}.${c.col}`) && !URL_COLUMNS.includes(`${c.table}.${c.col}`));
  const numberCols = () => columns.filter((c) => !c.pk && /INT|REAL|NUM|FLOA|DOUB/.test(c.type) && !STRUCTURAL.has(`${c.table}.${c.col}`));

  async function runPass(label, cols, value) {
    const names = cols.map((c) => [c.table, c.col]);
    const map = {};
    cols.forEach((c) => { map[`${c.table}.${c.col}`] = typeof value === 'function' ? value(c) : value; });
    errors.length = 0;
    let found; let n = 0;
    try { n = await plant(names, map); found = await visit(); } finally { await restore(); }
    assert.ok(n > 0 || cols.length === 0, `${label}: nothing was planted`);
    await page.evaluate(() => { window.__pwned = 0; });
    found = [...new Set(found.map((f) => f.replace(/ \d+/g, ' #')))];
    assert.deepEqual(found, [], `${label}: stored text reached the page as markup or script`);
    assert.deepEqual(errors, [], `${label}: a page error was thrown`);
  }

  test('the schema is read from the database and holds the tables the app keeps', () => {
    const tables = new Set(columns.map((c) => c.table));
    for (const t of ['projects', 'people', 'meetings', 'meeting_staff', 'milestones', 'project_outputs', 'files', 'kv', 'instruments', 'grants', 'service_entries', 'vocab', 'app_config']) assert.ok(tables.has(t), t);
    assert.ok(textCols().length > 60, 'a good number of text columns are planted');
  });

  test('every text column of every table, planted together', async () => {
    await runPass('text columns', textCols(), HOSTILE);
  });

  // meetings.date decides which bookings the Calendar and the lists find, so it goes alone; the other date and time columns only show.
  test('meetings.date on its own', async () => {
    await runPass('meetings.date', columns.filter((x) => `${x.table}.${x.col}` === 'meetings.date'), HOSTILE);
  });
  test('every other date and time column, planted together', async () => {
    const cols = columns.filter((x) => DATE_COLUMNS.includes(`${x.table}.${x.col}`) && `${x.table}.${x.col}` !== 'meetings.date');
    assert.equal(cols.length, DATE_COLUMNS.length - 1, 'every listed date column exists');
    await runPass('date and time columns', cols, HOSTILE);
  });

  test('every number column, holding text', async () => {
    await runPass('number columns', numberCols(), HOSTILE);
  });

  test('the web-address columns, with a script address', async () => {
    await runPass('script URLs', columns.filter((c) => URL_COLUMNS.includes(`${c.table}.${c.col}`)), SCRIPT_URL);
  });

  test('the web-address columns, with an address that is safe to open and a hostile tail', async () => {
    await runPass('safe URL, hostile tail', columns.filter((c) => URL_COLUMNS.includes(`${c.table}.${c.col}`)), SAFE_URL_HOSTILE_TAIL);
  });

  test('the structural columns, planted together', async () => {
    await runPass('structural columns', columns.filter((c) => !c.pk && STRUCTURAL.has(`${c.table}.${c.col}`) && c.table !== 'app_config'), HOSTILE);
  });
});
