/* commands-outputs.test.js — project custom fields and research outputs (js/commands-outputs.js).
 *
 * Two kinds of test live here. The first group drives the commands directly and pins each rule an
 * outside caller must not be able to get around. The second group (PARITY) boots the real js/app.js
 * as well, drives its kvSave / kvEditSave / outputSave / outputEditSave with a fake dialog, and
 * checks that for every input both paths accept the stored rows are identical. Where a ruling
 * deliberately changes behaviour the test says so in its name and asserts the NEW behaviour.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { freshCommands, commandModules } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { installDomStubs } = require('./helpers/stub-dom');
const { sourcePath, REPO } = require('./helpers/load-module');

let Commands; let DB; let ids;
const run = (name, input, ctx) => Commands.run(name, input, ctx);
const count = (sql, params) => DB.row(`SELECT COUNT(*) AS c FROM ${sql}`, params || []).c;
const out = (id) => DB.row('SELECT * FROM project_outputs WHERE id=?', [id]);
const kv = (id) => DB.row('SELECT * FROM kv WHERE id=?', [id]);

/* The in-memory database is asm.js and each boot claims a fresh heap that is never given back, so a
   file of a hundred tests cannot boot one per test (it runs out of memory around the fiftieth).
   Boot once per group instead and wipe the data between tests — every table but the two the boot
   itself fills (app_config, category_policies) — so each test still starts from the same rows. */
function wipe() {
  DB.run('PRAGMA foreign_keys = OFF');
  for (const t of DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")) {
    if (t.name !== 'app_config' && t.name !== 'category_policies') DB.run(`DELETE FROM ${t.name}`);
  }
  DB.run('DELETE FROM sqlite_sequence');
  DB.run('PRAGMA foreign_keys = ON');
}

/* Fixture: seedFixture gives project 1 "Live" and project 2 "Old" (archived). Two files that
   differ only in which project they belong to; one custom field on each project with the SAME key,
   so a rule about "the same project" is pinned by the other project's twin. */
function seed() {
  ids = seedFixture(DB);
  DB.run("INSERT INTO files (project_id, name, kind) VALUES (1, 'report.pdf', 'upload')");
  DB.run("INSERT INTO files (project_id, name, kind) VALUES (2, 'report.pdf', 'upload')");
  DB.run("INSERT INTO kv (project_id, key, value) VALUES (1, 'Grant Number', 'LIVE-1')");
  DB.run("INSERT INTO kv (project_id, key, value) VALUES (2, 'Grant Number', 'OLD-1')");
  ids.liveFile = 1; ids.oldFile = 2; ids.liveKv = 1; ids.oldKv = 2;
}

describe('commands', () => {
  before(async () => {
    const app = await freshCommands();
    Commands = app.Commands;
    DB = app.DB;
  });
  beforeEach(() => { wipe(); seed(); });

  describe('customFields.create', () => {
    test('stores the trimmed key and value on the project and returns the new id', () => {
      const res = run('customFields.create', { projectId: 1, key: '  Ethics Protocol # ', value: ' ET-9 ' });
      assert.equal(res.ok, true);
      assert.equal(res.message, 'Field added');
      assert.deepEqual(kv(res.id), { id: res.id, project_id: 1, key: 'Ethics Protocol #', value: 'ET-9' });
    });

    test('line breaks are removed from a custom field\'s key and value', () => {
      const res = run('customFields.create', { projectId: 1, key: 'Ethics\nNo.', value: 'ET\r\n9' });
      assert.deepEqual([kv(res.id).key, kv(res.id).value], ['EthicsNo.', 'ET9']);
      run('customFields.update', { id: res.id, value: 'a\nb' });
      assert.equal(kv(res.id).value, 'ab');
    });

    test('a blank key or a blank value is refused with the dialog\'s wording and nothing is stored', () => {
      const before = count('kv');
      for (const input of [{ key: '  ', value: 'x' }, { key: 'k', value: '' }]) {
        const res = run('customFields.create', Object.assign({ projectId: 1 }, input));
        assert.equal(res.errors[0].code, 'required');
        assert.equal(res.errors[0].message, 'Both field name and value are required');
      }
      assert.equal(count('kv'), before);
    });

    test('an unknown project is refused as not-found (G2: no silent success)', () => {
      const res = run('customFields.create', { projectId: 999, key: 'k', value: 'v' });
      assert.deepEqual(res.errors, [{ code: 'not-found', message: 'Project 999 was not found', field: 'projectId' }]);
    });

    test('ruling G8: adding to an archived project asks first; confirmed, it is added', () => {
      const res = run('customFields.create', { projectId: ids.archivedProject, key: 'Lab Code', value: 'L1' });
      assert.deepEqual(
        [res.confirm.code, res.confirm.title, res.confirm.message, res.confirm.confirmText],
        ['archived-project', 'Project Archived', '"Old" is archived. Add this to it anyway?', 'Add Anyway']
      );
      assert.equal(count("kv WHERE key='Lab Code'"), 0);
      assert.equal(run('customFields.create', { projectId: ids.archivedProject, key: 'Lab Code', value: 'L1' }, { confirmed: ['archived-project'] }).ok, true);
      assert.equal(count("kv WHERE key='Lab Code' AND project_id=2"), 1);
    });

    test('ruling G8: the live project, with the same inputs, is not asked', () => {
      assert.equal(run('customFields.create', { projectId: ids.liveProject, key: 'Lab Code', value: 'L1' }).ok, true);
    });

    test('ruling G9: a key the same project already has asks first, ignoring case and spaces', () => {
      const res = run('customFields.create', { projectId: 1, key: '  grant number ', value: 'NEW' });
      assert.equal(res.confirm.code, 'duplicate-name');
      assert.equal(res.confirm.message, 'There is already a custom field named "grant number". Continue anyway?');
      assert.equal(count('kv WHERE project_id=1'), 1);
      assert.equal(run('customFields.create', { projectId: 1, key: 'grant number', value: 'NEW' }, { confirmed: ['duplicate-name'] }).ok, true);
      assert.equal(count('kv WHERE project_id=1'), 2);
    });

    test('ruling G9: the same key on a DIFFERENT project is not a duplicate', () => {
      DB.run('DELETE FROM kv WHERE project_id=1'); // project 2 still holds "Grant Number"
      assert.equal(run('customFields.create', { projectId: 1, key: 'Grant Number', value: 'NEW' }).ok, true);
    });

    test('an archived-project confirmation does not authorise a duplicate, and the other way round', () => {
      DB.run("INSERT INTO kv (project_id, key, value) VALUES (2, 'Dup', 'x')");
      assert.equal(run('customFields.create', { projectId: 2, key: 'Dup', value: 'y' }, { confirmed: ['duplicate-name'] }).confirm.code, 'archived-project');
      assert.equal(run('customFields.create', { projectId: 2, key: 'Dup', value: 'y' }, { confirmed: ['archived-project'] }).confirm.code, 'duplicate-name');
    });

    test('an unrecognised field is refused rather than ignored', () => {
      assert.equal(run('customFields.create', { projectId: 1, key: 'k', value: 'v', name: 'x' }).errors[0].code, 'unknown-field');
    });

    test('a dry run stores nothing', () => {
      const res = run('customFields.create', { projectId: 1, key: 'k', value: 'v' }, { dryRun: true });
      assert.equal(res.dryRun, true);
      assert.equal(count('kv'), 2);
    });
  });

  describe('customFields.update', () => {
    test('changes only what was sent, trimmed', () => {
      assert.equal(run('customFields.update', { id: ids.liveKv, value: ' NEW ' }).message, 'Field updated');
      assert.deepEqual(kv(ids.liveKv), { id: 1, project_id: 1, key: 'Grant Number', value: 'NEW' });
      run('customFields.update', { id: ids.liveKv, key: ' Award ' });
      assert.deepEqual(kv(ids.liveKv), { id: 1, project_id: 1, key: 'Award', value: 'NEW' });
      assert.deepEqual(kv(ids.oldKv), { id: 2, project_id: 2, key: 'Grant Number', value: 'OLD-1' }, 'the twin on the other project is untouched');
    });

    test('blanking the key or the value is refused with the dialog\'s wording', () => {
      for (const patch of [{ key: '' }, { value: '   ' }]) {
        const res = run('customFields.update', Object.assign({ id: ids.liveKv }, patch));
        assert.equal(res.errors[0].message, 'Both field name and value are required');
      }
      assert.equal(kv(ids.liveKv).value, 'LIVE-1');
    });

    test('ruling G2: an id that does not exist is not-found, not a silent success', () => {
      assert.deepEqual(run('customFields.update', { id: 999, value: 'x' }).errors, [{ code: 'not-found', message: 'Custom field 999 was not found', field: 'id' }]);
    });

    test('ruling G9: renaming onto a key another field of the same project has asks first', () => {
      DB.run("INSERT INTO kv (project_id, key, value) VALUES (1, 'Award', 'A')");
      const res = run('customFields.update', { id: ids.liveKv, key: 'AWARD' });
      assert.equal(res.confirm.code, 'duplicate-name');
      assert.equal(kv(ids.liveKv).key, 'Grant Number');
      assert.equal(run('customFields.update', { id: ids.liveKv, key: 'AWARD' }, { confirmed: ['duplicate-name'] }).ok, true);
      assert.equal(kv(ids.liveKv).key, 'AWARD');
    });

    test('ruling G9: renaming onto a key that exists only on ANOTHER project does not ask', () => {
      DB.run("INSERT INTO kv (project_id, key, value) VALUES (2, 'Award', 'A')");
      assert.equal(run('customFields.update', { id: ids.liveKv, key: 'Award' }).ok, true);
    });

    test('ruling G9: an edit that does not change the key never asks, even when a namesake already exists', () => {
      DB.run("INSERT INTO kv (project_id, key, value) VALUES (1, 'Grant Number', 'twin')");
      assert.equal(run('customFields.update', { id: ids.liveKv, value: 'edited' }).ok, true);
      assert.equal(run('customFields.update', { id: ids.liveKv, key: ' grant NUMBER ' }).ok, true, 'a change of case or spacing is not a rename');
    });

    test('a field on an archived project can be edited without being asked (it already belongs there)', () => {
      assert.equal(run('customFields.update', { id: ids.oldKv, value: 'x' }).ok, true);
    });
  });

  describe('customFields.delete', () => {
    test('it first asks, with today\'s wording, as a danger confirmation', () => {
      const res = run('customFields.delete', { id: ids.liveKv });
      assert.deepEqual(res.confirm, {
        code: 'delete', title: 'Delete Field', message: 'Delete custom field "Grant Number"? This cannot be undone.',
        confirmText: 'Delete', danger: true
      });
      assert.ok(kv(ids.liveKv));
    });

    test('confirmed, it removes that field and only that one', () => {
      const res = run('customFields.delete', { id: ids.liveKv }, { confirmed: ['delete'] });
      assert.equal(res.message, 'Field deleted');
      assert.equal(kv(ids.liveKv), null);
      assert.ok(kv(ids.oldKv));
    });

    test('ruling G2: an unknown id is not-found rather than silently ignored', () => {
      assert.equal(run('customFields.delete', { id: 999 }, { confirmed: ['delete'] }).errors[0].code, 'not-found');
    });

    test('a dry run of the confirmed delete removes nothing', () => {
      assert.equal(run('customFields.delete', { id: ids.liveKv }, { confirmed: ['delete'], dryRun: true }).dryRun, true);
      assert.ok(kv(ids.liveKv));
    });
  });

  const PUB = {
    projectId: 1, type: 'publication', title: '  Islet mapping ', reference: ' J Cell Biol 2026 ', doi: 'https://doi.org/10.1000/xyz123',
    url: ' https://example.org/p ', authors: ' Cohen, A.; Levi, D. ', acknowledgesFacility: true, date: '2026-03-05', note: ' good '
  };

  describe('outputs.create', () => {
    test('stores every field column by column: trimmed, DOI normalised, acknowledgement as 1', () => {
      const res = run('outputs.create', Object.assign({ fileId: ids.liveFile }, PUB));
      assert.equal(res.ok, true);
      assert.equal(res.message, 'Output added');
      const o = out(res.id);
      assert.deepEqual(
        [o.project_id, o.type, o.title, o.reference, o.date, o.note, o.doi, o.url, o.authors, o.acknowledges_facility, o.file_id],
        [1, 'publication', 'Islet mapping', 'J Cell Biol 2026', '2026-03-05', 'good', '10.1000/xyz123', 'https://example.org/p', 'Cohen, A.; Levi, D.', 1, 1]
      );
    });

    test('type and title are enough; the rest is blank, not acknowledged, no file', () => {
      const o = out(run('outputs.create', { projectId: 1, type: 'dataset', title: 'Raw stacks' }).id);
      assert.deepEqual(
        [o.reference, o.date, o.note, o.doi, o.url, o.authors, o.acknowledges_facility, o.file_id],
        ['', '', '', '', '', '', 0, null]
      );
    });

    test('a blank type or a blank title is refused with the dialog\'s wording', () => {
      for (const patch of [{ type: '' }, { title: '   ' }, { type: undefined }]) {
        const res = run('outputs.create', Object.assign({}, PUB, patch));
        assert.deepEqual([res.errors[0].code, res.errors[0].message], ['required', 'Type and title are required']);
      }
      assert.equal(count('project_outputs'), 0);
    });

    test('a DOI that is not a DOI is refused with the dialog\'s wording', () => {
      const res = run('outputs.create', Object.assign({}, PUB, { doi: 'not a doi' }));
      assert.deepEqual(res.errors, [{ code: 'invalid-doi', message: 'Enter a valid DOI, e.g. 10.1000/xyz123', field: 'doi' }]);
    });

    test('a URL that is not http(s) is refused with the dialog\'s wording', () => {
      const res = run('outputs.create', Object.assign({}, PUB, { url: 'javascript:alert(1)' }));
      assert.deepEqual(res.errors, [{ code: 'invalid-url', message: 'Enter a full web address starting with http:// or https://', field: 'url' }]);
    });

    test('the date is a real calendar day: 2026-02-30 and 5/3/2026 are refused, blank is allowed', () => {
      assert.equal(run('outputs.create', Object.assign({}, PUB, { date: '2026-02-30' })).errors[0].code, 'invalid-date');
      assert.equal(run('outputs.create', Object.assign({}, PUB, { date: '5/3/2026' })).errors[0].code, 'invalid-date');
      assert.equal(out(run('outputs.create', Object.assign({}, PUB, { date: '' })).id).date, '');
    });

    test('ruling G2: an unknown project is not-found', () => {
      assert.deepEqual(run('outputs.create', Object.assign({}, PUB, { projectId: 999 })).errors, [{ code: 'not-found', message: 'Project 999 was not found', field: 'projectId' }]);
    });

    test('an unknown project is reported as not-found even when the other values are also wrong', () => {
      assert.equal(run('outputs.create', Object.assign({}, PUB, { projectId: 999, doi: 'bad' })).errors[0].code, 'not-found');
    });

    test('ruling G8: adding an output to an archived project asks first; the live project does not', () => {
      const res = run('outputs.create', Object.assign({}, PUB, { projectId: ids.archivedProject }));
      assert.equal(res.confirm.code, 'archived-project');
      assert.equal(count('project_outputs'), 0);
      assert.equal(run('outputs.create', Object.assign({}, PUB, { projectId: ids.archivedProject }), { confirmed: ['archived-project'] }).ok, true);
      assert.equal(run('outputs.create', PUB).ok, true);
    });

    test('invalid values are reported before the archived-project question, so a person is not asked twice', () => {
      const res = run('outputs.create', Object.assign({}, PUB, { projectId: 2, doi: 'bad' }));
      assert.equal(res.errors[0].code, 'invalid-doi');
    });

    test('the type must be on the Output Type list the form offers; one the facility added is accepted', () => {
      const res = run('outputs.create', Object.assign({}, PUB, { type: 'weird' }));
      assert.equal(res.errors[0].code, 'invalid-value');
      assert.equal(res.errors[0].field, 'type');
      assert.match(res.errors[0].message, /publication/);
      DB.addVocab('OUTPUT_TYPE', 'press release');
      assert.equal(run('outputs.create', Object.assign({}, PUB, { type: 'press release' })).ok, true);
    });

    test('the type match is exact: "Publication" is not "publication"', () => {
      assert.equal(run('outputs.create', Object.assign({}, PUB, { type: 'Publication' })).errors[0].code, 'invalid-value');
    });

    test('ruling O1: a DOI that is invalid but sits on a type that hides DOI no longer blocks the save', () => {
      const res = run('outputs.create', { projectId: 1, type: 'thesis', title: 'PhD thesis', doi: 'not a doi' });
      assert.equal(res.ok, true);
      assert.equal(out(res.id).doi, '');
    });

    test('ruling O1: fields the type does not use are stored blank even when a caller sends them', () => {
      // thesis, talk and poster hide only the DOI; the other optional fields they do use are kept
      for (const type of ['thesis', 'talk', 'poster']) {
        const o = out(run('outputs.create', Object.assign({}, PUB, { type, title: type })).id);
        assert.deepEqual([o.doi, o.reference, o.url, o.authors, o.acknowledges_facility], ['', 'J Cell Biol 2026', 'https://example.org/p', 'Cohen, A.; Levi, D.', 1], type);
      }
      const pub = out(run('outputs.create', Object.assign({}, PUB, { title: 'p' })).id);
      assert.equal(pub.doi, '10.1000/xyz123', 'a type that uses DOI keeps it');
    });

    test('ruling O1: the table of used fields is the one the dialog uses — a type it hides entirely is blanked too', () => {
      const saved = window.OUTPUT_TYPE_FIELDS.talk;
      window.OUTPUT_TYPE_FIELDS.talk = { fields: [], referenceLabel: 'Venue' };
      try {
        const o = out(run('outputs.create', Object.assign({}, PUB, { type: 'talk', title: 't' })).id);
        assert.deepEqual([o.doi, o.reference, o.url, o.authors, o.acknowledges_facility], ['', '', '', '', 0]);
      } finally { window.OUTPUT_TYPE_FIELDS.talk = saved; }
    });

    test('a type the facility added that the table does not know shows every field, like "other"', () => {
      DB.addVocab('OUTPUT_TYPE', 'press release');
      const o = out(run('outputs.create', Object.assign({}, PUB, { type: 'press release', title: 'pr' })).id);
      assert.deepEqual([o.doi, o.reference, o.acknowledges_facility], ['10.1000/xyz123', 'J Cell Biol 2026', 1]);
    });

    test('ruling O1: a linked file must belong to the same project', () => {
      const res = run('outputs.create', Object.assign({ fileId: ids.oldFile }, PUB));
      assert.equal(res.errors[0].code, 'wrong-project');
      assert.equal(res.errors[0].field, 'fileId');
      assert.equal(count('project_outputs'), 0);
      assert.equal(run('outputs.create', Object.assign({ fileId: ids.liveFile }, PUB)).ok, true);
    });

    test('a file that does not exist is not-found', () => {
      assert.equal(run('outputs.create', Object.assign({ fileId: 999 }, PUB)).errors[0].code, 'not-found');
    });

    test('fileId null means no file', () => {
      assert.equal(out(run('outputs.create', Object.assign({ fileId: null }, PUB)).id).file_id, null);
    });

    test('a dry run stores nothing', () => {
      assert.equal(run('outputs.create', PUB, { dryRun: true }).dryRun, true);
      assert.equal(count('project_outputs'), 0);
    });
  });

  describe('outputs.update', () => {
    let oid;
    beforeEach(() => { oid = run('outputs.create', Object.assign({ fileId: ids.liveFile }, PUB)).id; });

    test('changes only the fields that were sent', () => {
      const before = out(oid);
      const res = run('outputs.update', { id: oid, note: ' edited ' });
      assert.equal(res.message, 'Output updated');
      const after = out(oid);
      assert.equal(after.note, 'edited');
      assert.deepEqual(Object.assign({}, after, { note: before.note }), before);
    });

    test('the output stays on its project and keeps its file through an edit of something else', () => {
      run('outputs.update', { id: oid, title: 'Renamed' });
      const o = out(oid);
      assert.deepEqual([o.project_id, o.file_id], [1, ids.liveFile]);
    });

    test('ruling G2: an id that does not exist is not-found, not a silent success', () => {
      assert.deepEqual(run('outputs.update', { id: 999, note: 'x' }).errors, [{ code: 'not-found', message: 'Output 999 was not found', field: 'id' }]);
    });

    test('clearing the title or the type is refused with the dialog\'s wording', () => {
      assert.equal(run('outputs.update', { id: oid, title: '' }).errors[0].message, 'Type and title are required');
      assert.equal(run('outputs.update', { id: oid, type: '' }).errors[0].message, 'Type and title are required');
      assert.equal(out(oid).title, 'Islet mapping');
    });

    test('a bad DOI or URL is refused with the dialog\'s wording', () => {
      assert.equal(run('outputs.update', { id: oid, doi: '10.12/x' }).errors[0].message, 'Enter a valid DOI, e.g. 10.1000/xyz123');
      assert.equal(run('outputs.update', { id: oid, url: 'ftp://x' }).errors[0].message, 'Enter a full web address starting with http:// or https://');
      assert.equal(out(oid).doi, '10.1000/xyz123');
    });

    test('the date must be a real calendar day', () => {
      assert.equal(run('outputs.update', { id: oid, date: '2026-13-01' }).errors[0].code, 'invalid-date');
      assert.equal(run('outputs.update', { id: oid, date: '' }).ok, true);
      assert.equal(out(oid).date, '');
    });

    test('a type that is not on the list is refused, but a stored legacy type survives an edit of another field', () => {
      assert.equal(run('outputs.update', { id: oid, type: 'weird' }).errors[0].code, 'invalid-value');
      DB.run("UPDATE project_outputs SET type='weird' WHERE id=?", [oid]);
      assert.equal(run('outputs.update', { id: oid, note: 'still fine' }).ok, true);
      assert.equal(out(oid).type, 'weird');
      const other = run('outputs.create', Object.assign({}, PUB, { title: 'second' })).id;
      assert.equal(run('outputs.update', { id: other, type: 'weird' }).errors[0].code, 'invalid-value', 'only the output already holding it may keep it');
    });

    test('ruling O1: switching to a type that hides DOI clears the stored DOI', () => {
      const res = run('outputs.update', { id: oid, type: 'thesis' });
      assert.equal(res.ok, true);
      const o = out(oid);
      assert.deepEqual([o.type, o.doi, o.reference, o.url, o.authors, o.acknowledges_facility], ['thesis', '', 'J Cell Biol 2026', 'https://example.org/p', 'Cohen, A.; Levi, D.', 1]);
    });

    test('ruling O1 (revised): a note-only edit of a thesis holding a stale DOI neither validates nor erases it', () => {
      DB.run("UPDATE project_outputs SET type='thesis', doi='garbage', acknowledges_facility=1 WHERE id=?", [oid]);
      assert.equal(run('outputs.update', { id: oid, note: 'x' }).ok, true);
      const o = out(oid);
      assert.deepEqual([o.doi, o.acknowledges_facility, o.note], ['garbage', 1, 'x']);
    });

    test('ruling O1 (revised): changing the type clears the new type\'s unused field even if a different stale value sits there', () => {
      DB.run("UPDATE project_outputs SET type='thesis', doi='garbage' WHERE id=?", [oid]);
      run('outputs.update', { id: oid, type: 'poster' });
      assert.equal(out(oid).doi, '', 'thesis to poster: type changed, DOI unused, cleared');
    });

    test('a type that merely shares a name with an Object.prototype key falls back to showing every field', () => {
      DB.addVocab('OUTPUT_TYPE', 'toString');
      DB.addVocab('OUTPUT_TYPE', 'constructor');
      for (const type of ['toString', 'constructor']) {
        const res = run('outputs.create', Object.assign({}, PUB, { type, title: type }));
        assert.equal(res.ok, true, type);
        assert.equal(out(res.id).doi, '10.1000/xyz123');
      }
    });

    test('line breaks are removed from single-line fields (title, reference, doi, url) but kept in authors and note', () => {
      const res = run('outputs.create', Object.assign({}, PUB, { title: 'Is\nlet\r\nmap', reference: 'J\nCell', url: 'https://example.org/\np', authors: 'A\nB', note: 'l1\nl2' }));
      const o = out(res.id);
      assert.deepEqual([o.title, o.reference, o.url, o.authors, o.note], ['Isletmap', 'JCell', 'https://example.org/p', 'A\nB', 'l1\nl2']);
      const u = run('outputs.update', { id: res.id, title: 'x\ny' });
      assert.equal(out(res.id).title, 'xy');
      assert.equal(u.ok, true);
    });

    test('ruling O1: sending a DOI to a type that hides it is not validated and is stored blank', () => {
      DB.run("UPDATE project_outputs SET type='talk', doi='' WHERE id=?", [oid]);
      assert.equal(run('outputs.update', { id: oid, doi: 'nonsense' }).ok, true);
      assert.equal(out(oid).doi, '');
    });

    test('ruling O1 (revised): sending a value for an unused field stores it blank even when a stored value sits there', () => {
      DB.run("UPDATE project_outputs SET type='talk', doi='10.1000/abc' WHERE id=?", [oid]);
      assert.equal(run('outputs.update', { id: oid, doi: 'nonsense' }).ok, true);
      assert.equal(out(oid).doi, '');
    });

    test('ruling O1 (revised): with the type unchanged, every unused field that is not sent keeps its stored value; sent ones go blank', () => {
      const saved = window.OUTPUT_TYPE_FIELDS.talk;
      window.OUTPUT_TYPE_FIELDS.talk = { fields: [], referenceLabel: 'Venue' };
      try {
        DB.run("UPDATE project_outputs SET type='talk' WHERE id=?", [oid]);
        const before = out(oid);
        assert.equal(run('outputs.update', { id: oid, note: 'n2' }).ok, true);
        assert.deepEqual(out(oid), Object.assign({}, before, { note: 'n2' }), 'nothing but the note moved');
        run('outputs.update', { id: oid, authors: 'Z', acknowledgesFacility: true, url: 'https://e.org' });
        const o = out(oid);
        assert.deepEqual([o.authors, o.acknowledges_facility, o.url, o.reference, o.doi], ['', 0, '', 'J Cell Biol 2026', '10.1000/xyz123']);
      } finally { window.OUTPUT_TYPE_FIELDS.talk = saved; }
    });

    test('ruling O1: moving back to a type that uses DOI accepts a DOI again', () => {
      run('outputs.update', { id: oid, type: 'thesis' });
      assert.equal(run('outputs.update', { id: oid, type: 'dataset', doi: 'doi:10.5555/abc' }).ok, true);
      assert.equal(out(oid).doi, '10.5555/abc');
    });

    test('ruling O1: linking a file of another project is refused; of the same project is accepted', () => {
      const res = run('outputs.update', { id: oid, fileId: ids.oldFile });
      assert.equal(res.errors[0].code, 'wrong-project');
      assert.equal(out(oid).file_id, ids.liveFile);
      DB.run("INSERT INTO files (project_id, name) VALUES (1, 'second.pdf')");
      assert.equal(run('outputs.update', { id: oid, fileId: 3 }).ok, true);
      assert.equal(out(oid).file_id, 3);
    });

    test('sending back the file the output already holds is accepted even if it is a legacy link to another project (what the dialog round-trips)', () => {
      DB.run('UPDATE project_outputs SET file_id=? WHERE id=?', [ids.oldFile, oid]);
      assert.equal(run('outputs.update', { id: oid, fileId: ids.oldFile, note: 'x' }).ok, true);
      assert.equal(out(oid).file_id, ids.oldFile);
    });

    test('the file rule follows the OUTPUT\'s project, not project 1: on the archived project only its own file links', () => {
      const old = run('outputs.create', Object.assign({}, PUB, { projectId: 2, title: 'old' }), { confirmed: ['archived-project'] }).id;
      assert.equal(run('outputs.update', { id: old, fileId: ids.liveFile }).errors[0].code, 'wrong-project');
      assert.equal(run('outputs.update', { id: old, fileId: ids.oldFile }).ok, true);
      assert.equal(out(old).file_id, ids.oldFile);
    });

    test('fileId null unlinks the file and leaves the file itself in place', () => {
      assert.equal(run('outputs.update', { id: oid, fileId: null }).ok, true);
      assert.equal(out(oid).file_id, null);
      assert.equal(count('files WHERE id=?', [ids.liveFile]), 1);
    });

    test('an output that already carries a file from elsewhere keeps it through an edit of something else', () => {
      DB.run('UPDATE project_outputs SET file_id=? WHERE id=?', [ids.oldFile, oid]); // legacy: wrong-project file
      assert.equal(run('outputs.update', { id: oid, note: 'x' }).ok, true);
      assert.equal(out(oid).file_id, ids.oldFile);
    });

    test('an output on an archived project can be edited without being asked', () => {
      const old = run('outputs.create', Object.assign({}, PUB, { projectId: 2, title: 'old' }), { confirmed: ['archived-project'] }).id;
      assert.equal(run('outputs.update', { id: old, note: 'x' }).ok, true);
    });

    test('a dry run changes nothing', () => {
      const before = out(oid);
      run('outputs.update', { id: oid, title: 'Changed', type: 'thesis' }, { dryRun: true });
      assert.deepEqual(out(oid), before);
    });
  });

  describe('outputs.delete', () => {
    let oid;
    beforeEach(() => { oid = run('outputs.create', Object.assign({ fileId: ids.liveFile }, PUB)).id; });

    test('it first asks, with today\'s wording, as a danger confirmation', () => {
      const res = run('outputs.delete', { id: oid });
      assert.deepEqual(res.confirm, {
        code: 'delete', title: 'Delete Output', message: 'Delete research output "Islet mapping"? This cannot be undone.',
        confirmText: 'Delete', danger: true
      });
      assert.ok(out(oid));
    });

    test('confirmed, it removes the output and, as today, leaves the linked file attached to the project', () => {
      const res = run('outputs.delete', { id: oid }, { confirmed: ['delete'] });
      assert.equal(res.message, 'Output deleted');
      assert.equal(out(oid), null);
      assert.equal(count('files WHERE id=? AND project_id=1', [ids.liveFile]), 1);
    });

    test('ruling G2: an unknown id is not-found rather than silently ignored', () => {
      assert.equal(run('outputs.delete', { id: 999 }, { confirmed: ['delete'] }).errors[0].code, 'not-found');
    });

    test('a dry run of the confirmed delete removes nothing', () => {
      assert.equal(run('outputs.delete', { id: oid }, { confirmed: ['delete'], dryRun: true }).dryRun, true);
      assert.ok(out(oid));
    });
  });

  describe('every change is logged; a refusal is not', () => {
    test('one line per change, naming the actor and the command', () => {
      const made = run('outputs.create', PUB, { actor: 'ai' });
      run('outputs.create', Object.assign({}, PUB, { title: '' }), { actor: 'ai' });
      run('outputs.delete', { id: made.id });
      run('customFields.delete', { id: ids.liveKv }, { confirmed: ['delete'] });
      assert.deepEqual(
        DB.rows('SELECT actor, command, entity, entity_id, summary FROM change_log ORDER BY id'),
        [
          { actor: 'ai', command: 'outputs.create', entity: 'project_outputs', entity_id: made.id, summary: 'Output added' },
          { actor: 'ui', command: 'customFields.delete', entity: 'kv', entity_id: ids.liveKv, summary: 'Field deleted' }
        ]
      );
    });
  });
});

/* ---------------------------------------------------------------------------------------------
   PARITY. app.js keeps these save functions private, and test/unit/helpers/app-harness.js does not
   expose them, so this loader does what the harness does — read js/app.js as text, add one object
   literal before the closing `})(window);`, evaluate — for the six functions this domain replaces. */

async function bootWithApp() {
  const stubs = installDomStubs({ search: '', store: {} });
  const sink = () => ({ innerHTML: '', textContent: '', className: '', style: {}, appendChild() {}, remove() {}, setAttribute() {}, removeAttribute() {}, querySelector: () => sink(), querySelectorAll: () => [] });
  const idEls = {};
  stubs.document.getElementById = (id) => (idEls[id] = idEls[id] || sink());
  globalThis.initSqlJs = require(path.join(REPO, 'libs', 'sql-asm.js'));
  for (const name of ['consts', 'db', 'ui', 'commands', ...commandModules(), 'views', 'reports', 'exports']) {
    new Function(fs.readFileSync(sourcePath(name), 'utf8'))();
  }
  let src = fs.readFileSync(sourcePath('app'), 'utf8');
  const marker = '\n})(window);';
  const idx = src.lastIndexOf(marker);
  assert.ok(idx > -1, 'could not find the closing "})(window);" of app.js');
  src = src.slice(0, idx) + '\n  global.__OUT_INTERNALS__ = { kvSave: kvSave, kvEditSave: kvEditSave, outputSave: outputSave, outputEditSave: outputEditSave };\n' + src.slice(idx);
  new Function(src)();
  await globalThis.DB.boot();
  const toasts = [];
  globalThis.UI.toast = (m, kind) => toasts.push({ m, kind: kind || '' });
  globalThis.UI.closeDim = () => {};
  return { toasts, internals: globalThis.__OUT_INTERNALS__ };
}

// A stand-in for the open dialog: only what the four save functions read.
function fakeModal(fields, { checked = false, acts = {} } = {}) {
  return {
    closest: () => ({}),
    querySelector(sel) {
      let m = sel.match(/^#([\w-]+)$/);
      if (m) {
        if (!(m[1] in fields)) return null;
        return m[1].endsWith('-ack') ? { value: '', checked: !!checked } : { value: fields[m[1]] };
      }
      m = sel.match(/^\[data-act="([\w-]+)"\]$/);
      return m ? { dataset: acts[m[1]] || {} } : null;
    }
  };
}

// Once the dialogs call the commands, app.js no longer holds the old save logic and "parity" would
// compare a command with itself — so the group skips instead of passing vacuously.
const OLD_SAVERS_PRESENT = (() => {
  const src = fs.readFileSync(sourcePath('app'), 'utf8');
  const body = (name) => { const i = src.indexOf(`function ${name}(`); return i < 0 ? '' : src.slice(i, i + 3000); };
  return body('outputSave').includes('INSERT INTO project_outputs') && body('kvSave').includes('INSERT INTO kv')
    && body('outputEditSave').includes('UPDATE project_outputs') && body('kvEditSave').includes('UPDATE kv');
})();

describe('parity with the old dialog saves (js/app.js kvSave, kvEditSave, outputSave, outputEditSave)', {
  skip: OLD_SAVERS_PRESENT ? false : 'the dialogs in app.js no longer hold their own save logic, so there is nothing left to compare against'
}, () => {
  let app;
  const OUT_COLS = 'project_id, type, title, reference, date, note, doi, url, authors, acknowledges_facility, file_id';
  const rowsOut = () => DB.rows(`SELECT ${OUT_COLS} FROM project_outputs ORDER BY id`);

  before(async () => { app = await bootWithApp(); });
  beforeEach(() => {
    Commands = globalThis.Commands;
    DB = globalThis.DB;
    wipe(); seed();
    app.toasts.length = 0;
  });

  const dialogFields = (prefix, f) => ({
    [`${prefix}-type`]: f.type, [`${prefix}-title`]: f.title, [`${prefix}-reference`]: f.reference || '', [`${prefix}-doi`]: f.doi || '',
    [`${prefix}-url`]: f.url || '', [`${prefix}-authors`]: f.authors || '', [`${prefix}-date`]: f.date || '', [`${prefix}-note`]: f.note || '',
    [`${prefix}-file-id`]: f.fileId == null ? '' : String(f.fileId), [`${prefix}-ack`]: ''
  });
  const commandInput = (f) => {
    const o = { type: f.type, title: f.title, reference: f.reference || '', doi: f.doi || '', url: f.url || '', authors: f.authors || '', acknowledgesFacility: !!f.ack, date: f.date || '', note: f.note || '' };
    if (f.fileId != null) o.fileId = f.fileId;
    return o;
  };
  // Drive the old save, then the command, for the same form values; compare what each stored.
  function createBoth(projectId, f) {
    globalThis.UI.topModal = () => fakeModal(dialogFields('out', f), { checked: f.ack, acts: { 'output-save': { projectId: String(projectId) } } });
    app.internals.outputSave();
    const res = run('outputs.create', Object.assign({ projectId }, commandInput(f)), { confirmed: ['archived-project'] });
    assert.equal(res.ok, true, JSON.stringify(res));
    const rows = rowsOut();
    return rows.slice(-2);
  }

  const CASES = {
    'a full publication with a DOI link, URL, authors, acknowledgement, date, note and a file': { type: 'publication', title: ' Islet mapping ', reference: ' J Cell Biol ', doi: 'https://doi.org/10.1000/xyz123', url: 'https://example.org/p', authors: 'Cohen, A.; Levi, D.', ack: true, date: '2026-03-05', note: ' n ', fileId: 1 },
    'type and title only': { type: 'dataset', title: 'Raw stacks' },
    'an upper-case URL scheme and a doi: prefix on software': { type: 'software', title: 'Tool', url: 'HTTP://x.org/repo', doi: 'doi:10.5555/abc' },
    'a thesis that uses none of the hidden fields': { type: 'thesis', title: 'PhD', reference: 'TAU / PhD', authors: 'Cohen, A.', ack: true, date: '2025-12-31' },
    'a talk with no DOI': { type: 'talk', title: 'Keynote', reference: 'Venue', url: 'https://example.org/t' },
    'an output on the archived project (the command is told the person said yes)': { type: 'poster', title: 'Poster', project: 2 }
  };
  for (const [label, f] of Object.entries(CASES)) {
    test(`create: ${label} leaves identical rows`, () => {
      const [oldRow, newRow] = createBoth(f.project || 1, f);
      assert.deepEqual(newRow, oldRow);
      assert.equal(app.toasts.at(-1).m, 'Output added');
    });
  }

  for (const [label, f, message] of [
    ['a blank type', { type: '', title: 't' }, 'Type and title are required'],
    ['a blank title', { type: 'dataset', title: '  ' }, 'Type and title are required'],
    ['a bad DOI', { type: 'publication', title: 't', doi: '10.12/x' }, 'Enter a valid DOI, e.g. 10.1000/xyz123'],
    ['a javascript: URL', { type: 'publication', title: 't', url: 'javascript:alert(1)' }, 'Enter a full web address starting with http:// or https://']
  ]) {
    test(`create: ${label} is refused with the same words by both, and neither stores anything`, () => {
      globalThis.UI.topModal = () => fakeModal(dialogFields('out', f), { acts: { 'output-save': { projectId: '1' } } });
      app.internals.outputSave();
      assert.deepEqual(app.toasts.at(-1), { m: message, kind: 'error' });
      const res = run('outputs.create', Object.assign({ projectId: 1 }, commandInput(f)));
      assert.equal(res.errors[0].message, message);
      assert.equal(count('project_outputs'), 0);
    });
  }

  function seedTwin(fields) {
    for (let i = 0; i < 2; i++) {
      DB.run(`INSERT INTO project_outputs (${OUT_COLS}) VALUES (1,?,?,?,?,?,?,?,?,?,?)`,
        [fields.type, fields.title, fields.reference, fields.date, fields.note, fields.doi, fields.url, fields.authors, fields.ack, fields.file]);
    }
    return DB.rows('SELECT id FROM project_outputs ORDER BY id').map((r) => r.id);
  }
  const SEED = { type: 'publication', title: 'Original', reference: 'Ref', date: '2026-01-01', note: 'old', doi: '10.1000/abc', url: 'https://example.org/o', authors: 'A', ack: 0, file: 1 };

  const EDITS = {
    'every field changed, the file round-tripped': { type: 'dataset', title: ' New title ', reference: 'Repo', doi: 'doi:10.2000/new', url: 'https://example.org/n', authors: 'B; C', ack: true, date: '2026-04-01', note: ' new ', fileId: 1 },
    'a form saved untouched': { type: 'publication', title: 'Original', reference: 'Ref', date: '2026-01-01', note: 'old', doi: '10.1000/abc', url: 'https://example.org/o', authors: 'A', ack: false, fileId: 1 },
    'every optional field cleared': { type: 'other', title: 'Original', fileId: 1 },
    'the date cleared': { type: 'publication', title: 'Original', reference: 'Ref', doi: '10.1000/abc', url: 'https://example.org/o', authors: 'A', note: 'old', fileId: 1 }
  };
  for (const [label, f] of Object.entries(EDITS)) {
    test(`update: ${label} leaves identical rows`, () => {
      const [a, b] = seedTwin(SEED);
      globalThis.UI.topModal = () => fakeModal(dialogFields('oute', f), { checked: f.ack });
      app.internals.outputEditSave(a);
      const res = run('outputs.update', Object.assign({ id: b }, commandInput(f)));
      assert.equal(res.ok, true, JSON.stringify(res));
      const rows = DB.rows(`SELECT ${OUT_COLS} FROM project_outputs ORDER BY id`);
      assert.deepEqual(rows[1], rows[0]);
      assert.equal(app.toasts.at(-1).m, 'Output updated');
    });
  }

  for (const [label, f, message] of [
    ['a blank title', { type: 'dataset', title: '', fileId: 1 }, 'Type and title are required'],
    ['a bad DOI', { type: 'publication', title: 't', doi: 'x', fileId: 1 }, 'Enter a valid DOI, e.g. 10.1000/xyz123'],
    ['a bad URL', { type: 'publication', title: 't', url: 'ftp://x', fileId: 1 }, 'Enter a full web address starting with http:// or https://']
  ]) {
    test(`update: ${label} is refused with the same words by both, and neither changes the row`, () => {
      const [a, b] = seedTwin(SEED);
      globalThis.UI.topModal = () => fakeModal(dialogFields('oute', f));
      app.internals.outputEditSave(a);
      assert.deepEqual(app.toasts.at(-1), { m: message, kind: 'error' });
      assert.equal(run('outputs.update', Object.assign({ id: b }, commandInput(f))).errors[0].message, message);
      const rows = DB.rows(`SELECT ${OUT_COLS} FROM project_outputs ORDER BY id`);
      assert.deepEqual(rows[0], rows[1]);
      assert.equal(rows[0].title, 'Original');
    });
  }

  test('ruling O1 differs from today: a stale invalid DOI on a type that hides DOI blocks the old dialog but not the command', () => {
    const f = { type: 'thesis', title: 'PhD', doi: 'garbage' };
    globalThis.UI.topModal = () => fakeModal(dialogFields('out', f), { acts: { 'output-save': { projectId: '1' } } });
    app.internals.outputSave();
    assert.equal(app.toasts.at(-1).m, 'Enter a valid DOI, e.g. 10.1000/xyz123', 'today: refused');
    assert.equal(count('project_outputs'), 0);
    const res = run('outputs.create', Object.assign({ projectId: 1 }, commandInput(f)));
    assert.equal(res.ok, true, 'ruling: stored blank');
    assert.equal(out(res.id).doi, '');
  });

  test('ruling O1 differs from today: the old dialog stores a DOI on a thesis; the command stores it blank', () => {
    const f = { type: 'thesis', title: 'PhD', doi: '10.1000/abc' };
    const [oldRow, newRow] = createBoth(1, f);
    assert.equal(oldRow.doi, '10.1000/abc');
    assert.equal(newRow.doi, '');
    assert.deepEqual(Object.assign({}, newRow, { doi: oldRow.doi }), oldRow, 'every other column is identical');
  });

  test('ruling O1 differs from today: the old dialog accepts a file of another project; the command refuses it', () => {
    const f = { type: 'dataset', title: 't', fileId: 2 };
    globalThis.UI.topModal = () => fakeModal(dialogFields('out', f), { acts: { 'output-save': { projectId: '1' } } });
    app.internals.outputSave();
    assert.equal(count('project_outputs WHERE file_id=2'), 1, 'today: stored');
    assert.equal(run('outputs.create', Object.assign({ projectId: 1 }, commandInput(f))).errors[0].code, 'wrong-project');
    assert.equal(count('project_outputs WHERE file_id=2'), 1);
  });

  test('ruling G2 differs from today: editing an output that does not exist toasts success in the old dialog and is not-found in the command', () => {
    globalThis.UI.topModal = () => fakeModal(dialogFields('oute', { type: 'dataset', title: 't' }));
    app.internals.outputEditSave(999);
    assert.equal(app.toasts.at(-1).m, 'Output updated', 'today: a success toast for nothing');
    assert.equal(run('outputs.update', { id: 999, title: 't' }).errors[0].code, 'not-found');
  });

  test('ruling G8 differs from today: the old dialog adds an output to an archived project without asking; the command asks', () => {
    const f = { type: 'dataset', title: 't' };
    globalThis.UI.topModal = () => fakeModal(dialogFields('out', f), { acts: { 'output-save': { projectId: '2' } } });
    app.internals.outputSave();
    assert.equal(count('project_outputs WHERE project_id=2'), 1, 'today: stored without a question');
    assert.equal(run('outputs.create', Object.assign({ projectId: 2 }, commandInput(f))).confirm.code, 'archived-project');
  });

  /* ---- custom fields ---- */
  const kvRows = () => DB.rows('SELECT project_id, key, value FROM kv WHERE id > 2 ORDER BY id');

  test('kv create: leaves identical rows (the command is told the duplicate key was confirmed)', () => {
    const kvModal = () => fakeModal({ 'kv-k': '  Lab Code ', 'kv-v': ' L-7 ' }, { acts: { 'kv-save': { projectId: '1' } } });
    globalThis.UI.topModal = kvModal;
    app.internals.kvSave();
    assert.equal(run('customFields.create', { projectId: 1, key: '  Lab Code ', value: ' L-7 ' }, { confirmed: ['duplicate-name'] }).ok, true);
    const rows = kvRows();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[1], rows[0]);
    assert.equal(app.toasts.at(-1).m, 'Field added');
  });

  test('kv create: a blank key or value gets the same refusal from both', () => {
    for (const [k, v] of [['', 'x'], ['k', '  ']]) {
      globalThis.UI.topModal = () => fakeModal({ 'kv-k': k, 'kv-v': v }, { acts: { 'kv-save': { projectId: '1' } } });
      app.internals.kvSave();
      assert.deepEqual(app.toasts.at(-1), { m: 'Both field name and value are required', kind: 'error' });
      assert.equal(run('customFields.create', { projectId: 1, key: k, value: v }).errors[0].message, 'Both field name and value are required');
    }
    assert.equal(kvRows().length, 0);
  });

  test('kv edit: leaves identical rows', () => {
    DB.run("INSERT INTO kv (project_id, key, value) VALUES (1, 'Twin', 'a'), (1, 'Twin B', 'a')");
    globalThis.UI.topModal = () => fakeModal({ 'kve-k': ' Renamed ', 'kve-v': ' v2 ' });
    app.internals.kvEditSave(3);
    assert.equal(run('customFields.update', { id: 4, key: ' Renamed ', value: ' v2 ' }, { confirmed: ['duplicate-name'] }).ok, true);
    const [a, b] = kvRows();
    assert.deepEqual(b, a);
    assert.equal(app.toasts.at(-1).m, 'Field updated');
  });

  test('ruling G2 differs from today: editing a custom field that does not exist toasts success in the old dialog and is not-found in the command', () => {
    globalThis.UI.topModal = () => fakeModal({ 'kve-k': 'k', 'kve-v': 'v' });
    app.internals.kvEditSave(999);
    assert.equal(app.toasts.at(-1).m, 'Field updated');
    assert.equal(run('customFields.update', { id: 999, key: 'k', value: 'v' }).errors[0].code, 'not-found');
  });

  test('ruling G9 differs from today: the old dialog stores a second field with the same key silently; the command asks', () => {
    globalThis.UI.topModal = () => fakeModal({ 'kv-k': 'Grant Number', 'kv-v': 'dup' }, { acts: { 'kv-save': { projectId: '1' } } });
    app.internals.kvSave();
    assert.equal(count("kv WHERE project_id=1 AND key='Grant Number'"), 2, 'today: stored without a question');
    assert.equal(run('customFields.create', { projectId: 1, key: 'Grant Number', value: 'dup' }).confirm.code, 'duplicate-name');
  });

  test('ruling G8 differs from today: the old dialog adds a custom field to an archived project without asking; the command asks', () => {
    globalThis.UI.topModal = () => fakeModal({ 'kv-k': 'Lab Code', 'kv-v': 'x' }, { acts: { 'kv-save': { projectId: '2' } } });
    app.internals.kvSave();
    assert.equal(count("kv WHERE project_id=2 AND key='Lab Code'"), 1, 'today: stored without a question');
    assert.equal(run('customFields.create', { projectId: 2, key: 'Lab Code 2', value: 'x' }).confirm.code, 'archived-project');
  });
});
