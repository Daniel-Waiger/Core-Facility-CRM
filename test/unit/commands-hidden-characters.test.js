/* commands-hidden-characters.test.js — owner's ruling H1: hidden characters are stored as an
 * underscore, and the attempt is flagged.
 *
 * The rule lives in ONE place (js/commands.js): Commands.run / Commands.runExternal clean every
 * string anywhere in a command's input before the handler sees it, for every actor. These tests
 * prove what is replaced and flagged, what is dropped silently, what is kept, that the flag
 * survives a refused command (it is written outside the command's own transaction), that a dry run
 * and a lookup write nothing, that a stored value with such a character is not touched until a
 * person changes it, and that nothing here holds a copy of the hidden text.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');

let shared; let app; let Commands; let DB;
before(async () => { shared = await sharedCommands(); });
beforeEach(() => {
  app = shared.reset();
  Commands = app.Commands; DB = app.DB;
  seedFixture(DB);
});

const ADMIN = { admin: true };
const flags = () => DB.rows('SELECT * FROM security_flags ORDER BY id');
const person = (id) => DB.row('SELECT * FROM people WHERE id=?', [id]);

// A throwaway command that hands back exactly what it received, with a list and nested lines.
function probe(fn) {
  Commands.define({
    name: 'test.echo', title: 'Echo', description: 'Returns its input.',
    input: { type: 'object', properties: {
      text: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } },
      lines: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' } } } },
      id: { type: ['integer', 'null'] }
    } },
    run(input, h) { return { data: fn ? fn(input, h) : input, message: 'Echoed' }; }
  });
}
const echo = (input, ctx) => Commands.run('test.echo', input, ctx);

describe('what is replaced and flagged', () => {
  const REPLACED = {
    'a tag character': '\u{E0041}', 'a direction override (RLO)': '‮', 'a direction embedding (LRE)': '‪',
    'a direction isolate': '⁦', 'the word joiner': '⁠', 'an invisible operator': '⁤', 'the byte-order mark': '﻿',
    'a Hangul filler': 'ᅟ', 'the Hangul jungseong filler': 'ᅠ',
    'U+3164': 'ㅤ', 'U+FFA0': 'ﾠ', 'the Mongolian vowel separator': '᠎',
    'a variation selector from the supplement': '\u{E0100}', 'a NUL': '\u0000', 'a bell': '\u0007',
    'DEL': '\u007F', 'a C1 control': '\u0085', 'the last C1 control': '\u009F'
  };
  for (const [what, ch] of Object.entries(REPLACED)) {
    test(`${what} becomes one underscore, is counted and is flagged`, () => {
      probe();
      const res = echo({ text: `A${ch}B` });
      assert.equal(res.ok, true);
      assert.equal(res.data.text, 'A_B');
      assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['text'] });
      assert.equal(res.message, 'Echoed 1 hidden character was stored as _.');
      assert.equal(flags().length, 1);
    });
  }

  test('a run of them is ONE underscore, however long, and the count is the characters', () => {
    probe();
    const res = echo({ text: 'A‮‭⁦‬B' });
    assert.equal(res.data.text, 'A_B');
    assert.equal(res.hiddenCharacters.count, 4);
    assert.equal(res.message, 'Echoed 4 hidden characters were stored as _.');
  });

  test('a silently removed character between two of them does not make two underscores', () => {
    probe();
    assert.equal(echo({ text: 'A‮​‮B' }).data.text, 'A_B');
  });

  test('the whole input is cleaned, at any depth: list items, nested lines and the field paths say where', () => {
    probe();
    const res = echo({ text: 'ok', tags: ['fine', 'bad\u2060'], lines: [{ label: 'x' }, { label: 'y⁠⁠' }] });
    assert.deepEqual(res.data.tags, ['fine', 'bad_']);
    assert.deepEqual(res.data.lines, [{ label: 'x' }, { label: 'y_' }]);
    assert.deepEqual(res.hiddenCharacters, { count: 3, fields: ['tags[1]', 'lines[1].label'] });
    assert.deepEqual(flags().map((f) => [f.field, f.count]), [['tags[1], lines[1].label', 3]], 'one row for the whole save, naming its fields');
  });

  test('the check reads what would be stored: a value of only hidden characters is not "blank"', () => {
    const res = Commands.run('people.create', { name: '‮', email: 'a@x.org' }, ADMIN);
    assert.equal(res.ok, true);
    assert.equal(person(res.id).name, '_');
  });

  test('real people commands are covered with no rule of their own: a name and an email', () => {
    const res = Commands.run('people.create', { name: 'Dana‮ Levi', email: 'dana⁦@x.org' }, ADMIN);
    const p = person(res.id);
    assert.deepEqual([p.name, p.email], ['Dana_ Levi', 'dana_@x.org']);
    assert.match(res.message, /^Registered Dana_ Levi 2 hidden characters were stored as _\.$/);
    assert.deepEqual(flags().map((f) => [f.actor, f.command, f.entity, f.entity_id, f.field, f.kind, f.count]),
      [['ui', 'people.create', 'people', res.id, 'name, email', 'hidden-characters', 2]]);
  });
});

describe('what is dropped silently, and what is kept', () => {
  test('a soft hyphen and a zero-width space are removed with no flag and no sentence', () => {
    probe();
    const res = echo({ text: 'Da­na​ Levi' });
    assert.equal(res.data.text, 'Dana Levi');
    assert.equal(res.hiddenCharacters, undefined);
    assert.equal(res.message, 'Echoed');
    assert.equal(flags().length, 0);
  });

  // Each kept mark is shown WHERE IT HAS A JOB (the finding of the second review: a mark kept anywhere can
  // carry a message, so a mark is kept only in its place). The same marks in the wrong place are in the
  // "kept only by position" group of tests below.
  const KEPT = {
    'the left-to-right mark, beside a Latin word': '\u05DE\u05D3\u05D2\u05DD \u200ELeica SP8',
    'the right-to-left mark, after a digit': '\u05D7\u05D3\u05E8 118\u200F',
    'the Arabic letter mark, after a digit': '\u0631\u0642\u0645 118\u061C',
    'the zero-width non-joiner, inside a Persian word': '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645',
    'the zero-width joiner, inside an emoji sequence': '\u{1F468}\u200D\u{1F469}',
    'an emoji variation selector, after an emoji': '\u2764\uFE0F',
    'the text-style variation selector, after an emoji': '\u2764\uFE0E'
  };
  for (const [what, text] of Object.entries(KEPT)) {
    test(`${what} is stored as typed and never flagged`, () => {
      probe();
      const res = echo({ text });
      assert.equal(res.data.text, text);
      assert.equal(res.hiddenCharacters, undefined);
      assert.equal(flags().length, 0);
    });
  }

  test('an emoji that needs joiners and a variation selector survives whole', () => {
    probe();
    const family = '👨‍👩‍👧'; const heart = '❤️';
    assert.equal(echo({ text: family + heart }).data.text, family + heart);
  });

  test('tab, line feed and carriage return are kept', () => {
    probe();
    assert.equal(echo({ text: 'a\tb\nc\r\nd' }).data.text, 'a\tb\nc\r\nd');
    assert.equal(flags().length, 0);
  });

  test('Hebrew with marks next to digits and Latin words is untouched', () => {
    probe();
    const t = 'חדר 118‏ (Leica SP8)‎ מתאריך 5/3';
    assert.equal(echo({ text: t }).data.text, t);
  });

  test('Commands.fold still treats a mark, a soft hyphen and a zero-width space as nothing', () => {
    assert.equal(Commands.fold('‏Da­​na‮'), 'dana');
    assert.equal(Commands.fold('ÉMILIE'), 'émilie');
  });
});

describe('every actor is cleaned, and the actor is recorded', () => {
  test('an outside caller\'s input is cleaned and flagged as "ai"', async () => {
    const res = await Commands.runExternal('bookings.create', { title: 'Run‮1', date: '2027-03-02' }, {}, { admin: false, approve: async () => true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(DB.row('SELECT title FROM meetings').title, 'Run_1');
    assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['title'] });
    assert.match(res.message, / 1 hidden character was stored as _\.$/);
    assert.deepEqual(flags().map((f) => [f.actor, f.command, f.entity, f.field]), [['ai', 'bookings.create', 'meetings', 'title']]);
  });

  test('a request that needed two questions is flagged ONCE, not once per run', async () => {
    DB.run("INSERT INTO people (name, type, organization) VALUES ('Pat', 'PhD', 'Bio Lab')");
    const res = await Commands.runExternal('projects.create', { title: 'Live\u2060', newPi: { firstName: 'Pat', lastName: '', email: 'pat.new@x.org' } }, {}, { admin: true, approve: async () => true });
    // (the new person is a namesake of Pat, so the command asks; Admin Mode asks too)
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(flags().length, 1);
    assert.equal(flags()[0].actor, 'ai');
  });

  test('a person\'s save that is confirmed and run again is flagged once', () => {
    DB.run("INSERT INTO people (name, type, email) VALUES ('Dana', 'PhD', 'a@x.org')");
    const first = Commands.run('people.create', { name: 'Dana', note: 'x\u2060', email: 'b@x.org' }, ADMIN);
    assert.equal(first.ok, false);
    assert.equal(first.confirm.code, 'duplicate-name');
    assert.equal(first.hiddenCharacters.count, 1, 'the question carries the report too');
    const again = Commands.run('people.create', { name: 'Dana', note: 'x\u2060', email: 'b@x.org' }, { admin: true, confirmed: ['duplicate-name'] });
    assert.equal(again.ok, true);
    assert.equal(flags().length, 1);
  });
});

describe('the flag survives a refusal', () => {
  test('a command that is refused still leaves its flag, and nothing else', () => {
    const before = DB.row('SELECT COUNT(*) AS c FROM people').c;
    const res = Commands.run('people.create', { name: 'Dana\u2060', email: 'a@x.org', rate: -5 }, ADMIN);
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'negative');
    assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['name'] });
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM people').c, before, 'nothing was stored');
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM change_log').c, 0, 'nothing was logged');
    assert.deepEqual(flags().map((f) => [f.command, f.entity, f.field, f.count]), [['people.create', 'people', 'name', 1]]);
    assert.ok(!res.errors[0].message.includes('hidden'), 'a refusal keeps its own wording');
  });

  test('a refusal for want of Admin Mode is flagged too, naming the record that was asked about', () => {
    const res = Commands.run('people.update', { id: 1, note: 'x\u2060' }, { admin: false });
    assert.equal(res.errors[0].code, 'admin-required');
    assert.deepEqual(flags().map((f) => [f.command, f.entity, f.entity_id]), [['people.update', 'people', 1]]);
  });

  test('a refusal by the input checker is flagged as well', () => {
    const res = Commands.run('people.create', { name: 'Dana', email: 'a@x.org', shoeSize: 'big\u2060' }, ADMIN);
    assert.equal(res.errors[0].code, 'unknown-field');
    assert.deepEqual(flags().map((f) => [f.command, f.field]), [['people.create', '(unknown field)']], 'a key the command does not have is never repeated');
  });

  test('a handler that throws still leaves the flag, and the error reaches the caller', () => {
    probe(() => { throw new Error('boom'); });
    assert.throws(() => echo({ text: 'x\u2060' }), /boom/);
    assert.equal(flags().length, 1);
  });

  test('the flag is written after the command\'s own transaction ends, so a rollback cannot take it', () => {
    probe((input, h) => { h.fail('nope', 'Refused'); });
    assert.equal(echo({ text: 'x\u2060' }).errors[0].code, 'nope');
    assert.equal(flags().length, 1);
  });
});

describe('what never writes a flag', () => {
  test('a dry run is cleaned and reports hiddenCharacters, but writes nothing', () => {
    const res = Commands.run('people.create', { name: 'Dana\u2060', email: 'a@x.org' }, { admin: true, dryRun: true });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['name'] });
    assert.match(res.message, /1 hidden character was stored as _\.$/);
    assert.equal(flags().length, 0);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM people WHERE name LIKE ?', ['Dana%']).c, 0);
  });

  test('an outside caller\'s dry run writes nothing either', async () => {
    const res = await Commands.runExternal('bookings.create', { title: 'T\u2060', date: '2027-03-02' }, { dryRun: true }, { admin: false });
    assert.equal(res.ok, true);
    assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['title'] });
    assert.equal(flags().length, 0);
  });

  test('a lookup is cleaned (a search still works) but never flagged or annotated', () => {
    DB.run("INSERT INTO people (name, type) VALUES ('Ann_Bee', 'PhD')");
    const res = Commands.run('people.find', { query: 'Ann‮Bee' }, { actor: 'ai' });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.items.map((p) => p.name), ['Ann_Bee']);
    assert.equal(res.hiddenCharacters, undefined);
    assert.equal(flags().length, 0);
  });

  test('a clean request writes no flag and carries no hiddenCharacters', () => {
    const res = Commands.run('people.create', { name: 'Clean Person', email: 'c@x.org' }, ADMIN);
    assert.equal(res.hiddenCharacters, undefined);
    assert.equal(res.message, 'Registered Clean Person');
    assert.equal(flags().length, 0);
  });
});

describe('the flag holds no copy of the text, and is bounded', () => {
  test('no column of any flag row contains the hidden text or the text around it', () => {
    Commands.run('people.create', { name: 'Secret Name‮\u{E0041}', email: 'secret@x.org' }, ADMIN);
    const dump = JSON.stringify(flags());
    for (const needle of ['Secret', '\u2060', '\u{E0041}', 'secret@x.org']) assert.ok(!dump.includes(needle), `the flag holds "${needle}"`);
    assert.deepEqual(DB.rows("SELECT name FROM pragma_table_info('security_flags') ORDER BY cid").map((c) => c.name),
      ['id', 'at', 'actor', 'command', 'entity', 'entity_id', 'field', 'kind', 'count']);
  });

  test('the table has no REFERENCES: it outlives the record it describes', () => {
    assert.equal(DB.rows("SELECT * FROM pragma_foreign_key_list('security_flags')").length, 0);
    const res = Commands.run('people.create', { name: 'Gone\u2060', email: 'g@x.org' }, ADMIN);
    DB.run('DELETE FROM people WHERE id=?', [res.id]);
    assert.equal(flags().length, 1);
  });

  test('only the newest 500 rows are kept', () => {
    for (let i = 0; i < 499; i++) DB.run("INSERT INTO security_flags (at, actor, command, field, kind, count) VALUES ('2026-01-01T00:00:00.000Z','ui','x.y','f','hidden-characters',1)");
    probe();
    echo({ text: 'a\u2060' });
    echo({ text: 'a\u2060', tags: ['b\u2060', 'c\u2060'] });
    const rows = flags();
    assert.equal(rows.length, 500);
    assert.equal(rows[rows.length - 1].field, 'text, tags[0], tags[1]', 'the newest is kept');
    assert.equal(rows.filter((r) => r.command === 'x.y').length, 498, 'the two oldest went');
  });

  test('a request with very many flagged fields writes ONE row that names 25 of them and says how many more', () => {
    probe();
    const tags = Array.from({ length: 40 }, () => 'x\u2060');
    const res = echo({ tags });
    assert.equal(res.hiddenCharacters.count, 40);
    assert.equal(res.hiddenCharacters.fields.length, 25);
    const rows = flags();
    assert.equal(rows.length, 1, 'one save, one row: it cannot push older flags out');
    assert.equal(rows[0].count, 40);
    assert.equal(rows[0].field.split(', ').length, 26, '25 names and the "(15 more fields)" note');
    assert.ok(rows[0].field.endsWith(', (15 more fields)'), rows[0].field);
  });

  test('Clear All Data empties the flags like any other table', async () => {
    Commands.run('people.create', { name: 'X\u2060', email: 'x@x.org' }, ADMIN);
    assert.equal(flags().length, 1);
    await DB.clearAllData();
    assert.equal(flags().length, 0);
  });
});

describe('security.flags (a lookup that needs Admin Mode)', () => {
  test('without Admin Mode it is refused first; with it, it lists the flags newest first', () => {
    Commands.run('people.create', { name: 'X\u2060', email: 'x@x.org' }, ADMIN);
    probe();
    echo({ text: 'y\u2060' }, { actor: 'ai' });
    const refused = Commands.run('security.flags', {}, { admin: false });
    assert.deepEqual(refused.errors.map((e) => e.code), ['admin-required']);
    const res = Commands.run('security.flags', {}, ADMIN);
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.items.map((f) => [f.actor, f.command, f.field, f.count, f.kind]), [['ai', 'test.echo', 'text', 1, 'hidden-characters'], ['ui', 'people.create', 'name', 1, 'hidden-characters']]);
    assert.equal(res.data.items[1].entity, 'people');
    assert.equal(Commands.run('security.flags', { actor: 'ui' }, ADMIN).data.total, 1);
  });

  test('an outside caller can never use it: it is unknown to the assistant by name, whatever Admin Mode it is granted (ruling A2)', async () => {
    for (const trusted of [{ admin: false }, { admin: true }]) {
      const res = await Commands.runExternal('security.flags', {}, {}, trusted);
      assert.equal(res.errors[0].code, 'unknown-command');
    }
  });
});

describe('a stored value that already holds such a character', () => {
  test('is not touched when the same text comes back with an edit of something else', () => {
    const old = 'Old‮Name';
    DB.run("INSERT INTO people (name, type, email, note) VALUES (?, 'PhD', 'old@x.org', 'n')", [old]);
    const id = DB.row("SELECT id FROM people WHERE email='old@x.org'").id;
    const res = Commands.run('people.update', { id, name: old, email: 'old@x.org', note: 'changed' }, ADMIN);
    assert.equal(res.ok, true, JSON.stringify(res));
    const p = DB.row("SELECT * FROM people WHERE email='old@x.org'");
    assert.equal(p.name, old, 'the stored name is exactly as it was');
    assert.equal(p.note, 'changed');
    assert.equal(res.hiddenCharacters, undefined);
    assert.equal(flags().length, 0);
  });

  test('is cleaned the moment a person changes that field', () => {
    DB.run("INSERT INTO people (name, type, email) VALUES ('Old‮Name', 'PhD', 'old@x.org')");
    const id = DB.row("SELECT id FROM people WHERE email='old@x.org'").id;
    const res = Commands.run('people.update', { id, name: 'Other‮Name' }, ADMIN);
    assert.equal(person(id).name, 'Other_Name');
    assert.equal(res.hiddenCharacters.count, 1);
    assert.equal(flags().length, 1);
  });

  test('an echo cannot be used to smuggle a value that is NOT stored in that record', () => {
    DB.run("INSERT INTO people (name, type, email) VALUES ('Plain', 'PhD', 'p@x.org')");
    const id = DB.row("SELECT id FROM people WHERE email='p@x.org'").id;
    Commands.run('people.update', { id, note: 'new‮hidden' }, ADMIN);
    assert.equal(person(id).note, 'new_hidden');
  });
});
