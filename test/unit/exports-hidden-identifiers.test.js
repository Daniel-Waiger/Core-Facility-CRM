/* exports-hidden-identifiers.test.js — an identifier written to a file carries no hidden characters (1.16.1, third review, finding 6).
 *
 * A record saved before 1.16.1 may still hold a direction mark inside an email address, a mobile number, a Work ID, an ORCID iD, an Other ID, a project
 * code, a grant number, a DOI or a web address. Email Attendees already copied them without it; the People sheet, the Activity Certificate, the project
 * report's PI and team and the rest of the exports did not. Every sheet and paragraph below is scanned for any hidden character. The stored value is
 * never changed: the last test reads it back.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { loadApp, REPO } = require('./helpers/load-module');
const { seedFixture } = require('./helpers/sqlite');

const RLM = '‏', ZWSP = '​', LRE = '‪';
const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

async function freshApp() {
  const app = loadApp(['consts', 'db', 'ui', 'views', 'reports', 'exports']);
  globalThis.initSqlJs = require(path.join(REPO, 'libs', 'sql-asm.js'));
  await app.DB.boot();
  globalThis.DOMParser = function () { this.parseFromString = () => ({ body: { childNodes: [] } }); };
  globalThis.Blob = globalThis.Blob || class { constructor(parts, opts) { this.parts = parts; this.opts = opts; } };
  globalThis.URL.createObjectURL = () => 'blob:test';
  globalThis.URL.revokeObjectURL = () => {};
  app.UI.sanitizeHtml = (h) => h || '';
  app.UI.toast = () => {};
  const XLSX = require(path.join(REPO, 'libs', 'xlsx.full.min.js'));
  globalThis.XLSX = XLSX;
  const captured = [];
  const realWrite = XLSX.write;
  XLSX.write = function (wb, opts) { captured.push(wb); return realWrite.call(XLSX, wb, opts); };
  const paragraphs = [];
  const docx = {
    Document: function (o) { return { o }; }, Packer: { toBlob: () => Promise.resolve({}) },
    Paragraph: function (o) { paragraphs.push(String(o && o.text != null ? o.text : '')); return { o }; },
    TextRun: function (o) { paragraphs.push(String(o && o.text != null ? o.text : '')); return { o }; },
    HeadingLevel: { TITLE: 'TITLE', SUBTITLE: 'SUBTITLE', HEADING_2: 'HEADING_2', HEADING_3: 'HEADING_3' },
    Table: function () {}, TableRow: function () {}, TableCell: function () {}, WidthType: { PERCENTAGE: 'PERCENTAGE' }, BorderStyle: { SINGLE: 'SINGLE' }
  };
  global.docx = docx;
  return { ...app, XLSX, captured, paragraphs };
}

// Every cell of every sheet of a workbook, as text.
const cells = (XLSX, wb) => Object.entries(wb.Sheets).flatMap(([name, ws]) => XLSX.utils.sheet_to_json(ws, { header: 1 }).flat().map((v) => [name, String(v == null ? '' : v)]));

function plant(DB, liveProject) {
  const lastId = () => DB.row('SELECT last_insert_rowid() AS id').id;
  DB.run('INSERT INTO people (name, type, organization, email, mobile, work_id, orcid, other_id, is_staff, rate) VALUES (?,?,?,?,?,?,?,?,0,0)',
    ['Leg Acy', 'PI', 'Old Lab', `leg${RLM}acy@lab.org`, `054 123${RLM} 4567`, `W${ZWSP}-77`, `0000-0002-1825-009${LRE}7`, `O${RLM}-9`]);
  const pi = lastId();
  DB.run('UPDATE projects SET pi_id=?, code=? WHERE id=?', [pi, `LEG${RLM}-1`, liveProject]);
  DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,'PI')", [liveProject, pi]);
  DB.run('INSERT INTO grants (name, number) VALUES (?, ?)', ['Old Grant', `R01${RLM}-5`]);
  const grant = lastId();
  DB.run('UPDATE projects SET grant_id=? WHERE id=?', [grant, liveProject]);
  DB.run("INSERT INTO project_outputs (project_id, type, title, doi, url, date) VALUES (?, 'publication', 'Old Paper', ?, ?, '2026-01-01')", [liveProject, `10.1000${RLM}/x`, `https://example.org/${ZWSP}p`]);
  DB.run("INSERT INTO meetings (project_id, grant_id, title, date, start_time, end_time) VALUES (?, ?, 'Old Booking', '2026-02-02', '09:00', '10:00')", [liveProject, grant]);
  const mt = lastId();
  DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?,?)', [mt, pi]);
  DB.run("INSERT INTO milestones (project_id, name, status, due_date) VALUES (?, 'Old Milestone', 'pending', '2026-03-03')", [liveProject]);
  return { pi, grant };
}

describe('exports carry no hidden character from an old record\'s identifiers', () => {
  test('the per-project XLSX and DOCX (PI and team email, project code, grant number, DOI, web address)', async () => {
    const app = await freshApp();
    const { DB, Exports, XLSX } = app;
    const { liveProject } = seedFixture(DB);
    plant(DB, liveProject);
    Exports.exportXlsx(liveProject);
    const wb = app.captured[app.captured.length - 1];
    const bad = cells(XLSX, wb).filter(([, v]) => HIDDEN.test(v));
    assert.deepEqual(bad, [], 'no cell holds a hidden character');
    const all = cells(XLSX, wb).map(([, v]) => v).join('\n');
    assert.ok(all.includes('leg' + 'acy@lab.org'), 'the address is there, without the mark');
    assert.ok(all.includes('LEG-1'), 'the project code is there, without the mark');
    Exports.exportDocx(liveProject);
    assert.deepEqual(app.paragraphs.filter((t) => HIDDEN.test(t)), [], 'no DOCX paragraph holds a hidden character');
    assert.ok(app.paragraphs.some((t) => t.includes('<legacy@lab.org>')), 'the team line carries the address');
  });

  test('the facility-wide XLSX (the People sheet with email, mobile, Work ID, ORCID iD and Other ID)', async () => {
    const app = await freshApp();
    const { DB, Exports, XLSX } = app;
    const { liveProject } = seedFixture(DB);
    plant(DB, liveProject);
    Exports.exportAllXlsx();
    const wb = app.captured[app.captured.length - 1];
    assert.deepEqual(cells(XLSX, wb).filter(([, v]) => HIDDEN.test(v)), []);
    const people = XLSX.utils.sheet_to_json(wb.Sheets['People'], { header: 1 }).find((r) => r[0] === 'Leg Acy');
    assert.ok(people, 'the person is on the People sheet');
    assert.deepEqual([people[5], people[6], people[7], people[8], people[9]], ['legacy@lab.org', '054 123 4567', 'W-77', '0000-0002-1825-0097', 'O-9']);
  });

  test('the Activity Certificate', async () => {
    const app = await freshApp();
    const { DB, Exports, XLSX } = app;
    const { liveProject } = seedFixture(DB);
    const { pi } = plant(DB, liveProject);
    Exports.exportActivityCertificate(pi, '2026-01-01', '2026-12-31');
    const wb = app.captured[app.captured.length - 1];
    assert.deepEqual(cells(XLSX, wb).filter(([, v]) => HIDDEN.test(v)), []);
  });

  test('the stored values are untouched', async () => {
    const app = await freshApp();
    const { DB, Exports } = app;
    const { liveProject } = seedFixture(DB);
    const { pi } = plant(DB, liveProject);
    Exports.exportAllXlsx();
    const row = DB.row('SELECT email, mobile, work_id, orcid, other_id FROM people WHERE id=?', [pi]);
    assert.equal(row.email, `leg${RLM}acy@lab.org`);
    assert.equal(row.mobile, `054 123${RLM} 4567`);
    assert.equal(DB.row('SELECT code FROM projects WHERE id=?', [liveProject]).code, `LEG${RLM}-1`);
  });
});
