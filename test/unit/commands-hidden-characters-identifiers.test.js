/* commands-hidden-characters-identifiers.test.js — 1.16.1, third review (finding 3): an IDENTIFIER never keeps a direction mark or control.
 *
 * Identifier fields: a person's email, mobile, Work ID, ORCID iD and Other ID (and the same five under `newPi` of a project command) and a
 * project's code. A kept mark inside one changes what it reads as and what is done with it: Email Attendees copied the mark into the address
 * (an invalid recipient), "054 123<RLM> 4567 89" displays "054 12389 4567", "<RLM>12 34" displays "34 12".
 *   - a person at the app: every mark, embedding and isolate control is dropped silently wherever it stands (an override is still replaced
 *     and flagged: nothing a chat app adds);
 *   - the assistant: replaced and flagged, the one mark the strict rule keeps at each end of a value included (the strict rule for every
 *     other field is unchanged);
 *   - a stored identifier that already holds a mark is left alone until it is changed ("changed, not sent").
 * The rule is in the core, by field (`Commands.identifierField`); the last block walks every command's schema so a new identifier field
 * cannot be missed.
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
const LRM = '‎'; const RLM = '‏'; const ALM = '؜';
const LRE = '‪'; const PDF = '‬'; const RLO = '‮'; const LRI = '⁦'; const PDI = '⁩';
const flags = () => DB.rows('SELECT * FROM security_flags ORDER BY id');
const person = (id) => DB.row('SELECT * FROM people WHERE id=?', [id]);
const trusted = { admin: true, approve: async () => true };
const hex = (s) => Array.from(String(s)).map((c) => (c.codePointAt(0) > 0x7E ? 'U+' + c.codePointAt(0).toString(16).toUpperCase() : c)).join(' ');

// People are created with one identifier at a time; the other four are absent.
const CASES = [
  // field, column, what is typed, what is stored
  ['email', 'email', `dana${RLM}.levi@lab.org`, 'dana.levi@lab.org'],
  ['mobile', 'mobile', `054 123${RLM} 4567 89`, '054 123 4567 89'],
  ['workId', 'work_id', `EMP${RLM} 12 34`, 'EMP 12 34'],
  ['workId', 'work_id', `${RLM}12 34`, '12 34'],
  ['workId', 'work_id', `12 34${RLM}`, '12 34'],
  ['otherId', 'other_id', `ID${LRM}${RLM}${ALM}-77`, 'ID-77'],
  ['orcid', 'orcid', `0000-0002-1825${RLM}-0097`, '0000-0002-1825-0097'],
  ['email', 'email', `${LRI}dana@lab.org${PDI}`, 'dana@lab.org'],                 // a wrapper at both edges
  ['mobile', 'mobile', `054 ${LRI}123 4567${PDI} 89`, '054 123 4567 89'],        // a PAIR inside: kept in other fields, dropped in an identifier
  ['workId', 'work_id', `A${LRE}B${PDF}C`, 'ABC']
];

describe('a person at the app: direction marks and controls are dropped silently from an identifier, wherever they stand', () => {
  for (const [field, column, typed, stored] of CASES) {
    test(`${field}: ${hex(typed)}`, () => {
      const r = Commands.run('people.create', { name: 'Ident Person', [field]: typed }, ADMIN);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(person(r.id)[column], stored, hex(person(r.id)[column]));
      assert.equal(r.hiddenCharacters, undefined);
      assert.equal(flags().length, 0, 'no flag');
    });
  }

  test('the same five under newPi of a new project', () => {
    const r = Commands.run('projects.create', {
      title: 'Marks Study',
      newPi: { firstName: 'New', lastName: 'Marks', email: `new${RLM}.pi@lab.org`, mobile: `054 1${RLM}23 4567`, workId: `W${RLM}1`, orcid: `0000-0002-1825-0097${LRM}`, otherId: `${RLM}O${LRM}2` }
    }, ADMIN);
    assert.equal(r.ok, true, JSON.stringify(r));
    const p = DB.row('SELECT * FROM projects WHERE id=?', [r.id]);
    const pi = person(p.pi_id);
    assert.deepEqual([pi.email, pi.mobile, pi.work_id, pi.orcid, pi.other_id], ['new.pi@lab.org', '054 123 4567', 'W1', '0000-0002-1825-0097', 'O2']);
    assert.equal(flags().length, 0);
  });

  test('a project code through projects.update', () => {
    const made = Commands.run('projects.create', { title: 'Code Study', piId: 1 }, ADMIN);
    assert.equal(made.ok, true, JSON.stringify(made));
    const r = Commands.run('projects.update', { id: made.id, code: `PRJ${RLM}-3` }, ADMIN);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(DB.row('SELECT code FROM projects WHERE id=?', [made.id]).code, 'PRJ-3');
    assert.equal(flags().length, 0);
  });

  test('an OVERRIDE is still replaced and flagged: a chat app does not add one', () => {
    const r = Commands.run('people.create', { name: 'Over Ride', workId: `AB${RLO}-12` }, ADMIN);
    assert.equal(person(r.id).work_id, 'AB_-12');
    assert.deepEqual(r.hiddenCharacters, { count: 1, fields: ['workId'] });
  });

  test('a wrapped identifier is the identifier on record: the duplicate is asked about', () => {
    Commands.run('people.create', { name: 'First One', workId: 'AB-12' }, ADMIN);
    const r = Commands.run('people.create', { name: 'Second One', workId: `AB${RLM}-12` }, ADMIN);
    assert.equal(r.ok, false);
    assert.equal(r.confirm.code, 'duplicate-contact');
  });

  test('every other field of the same command keeps its marks and pairs as before (the name, the note)', () => {
    const r = Commands.run('people.create', { name: `דנה${RLM} לוי`, email: 'x@lab.org', note: `שעות ${LRI}10:00 - 12:00${PDI} בבוקר` }, ADMIN);
    assert.equal(person(r.id).name, `דנה${RLM} לוי`);
    assert.equal(person(r.id).note, `שעות ${LRI}10:00 - 12:00${PDI} בבוקר`);
    assert.equal(flags().length, 0);
  });
});

describe('the assistant: replaced and flagged in an identifier, the mark the strict rule keeps at each end included', () => {
  const GO = async (input) => Commands.runExternal('people.create', input, {}, trusted);
  for (const [field, column, typed, stored] of [
    ['workId', 'work_id', `EMP${RLM} 12 34`, 'EMP_ 12 34'],
    ['workId', 'work_id', `${RLM}12 34`, '_12 34'],                    // the older gap: the leading mark was kept and "34 12" displayed
    ['workId', 'work_id', `12 34${RLM}`, '12 34_'],
    ['email', 'email', `dana${RLM}.levi@lab.org`, 'dana_.levi@lab.org'],
    ['mobile', 'mobile', `054 123${LRM} 4567 89`, '054 123_ 4567 89'],
    ['otherId', 'other_id', `${LRM}A${RLM}`, '_A_']
  ]) {
    test(`${field}: ${hex(typed)}`, async () => {
      const r = await GO({ name: 'Ident Assistant', [field]: typed });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(person(DB.row('SELECT id FROM people ORDER BY id DESC LIMIT 1').id)[column], stored);
      assert.ok(r.hiddenCharacters && r.hiddenCharacters.count >= 1, JSON.stringify(r.hiddenCharacters));
      assert.deepEqual(r.hiddenCharacters.fields, [field]);
      assert.equal(flags().length, 1);
    });
  }

  test('a wrapper at the edge is still dropped silently for the assistant (the strict rule), and the name keeps its one mark at each end', async () => {
    const r = await GO({ name: `${RLM}דנה לוי${RLM}`, workId: `${LRE}AB-12${PDF}` });
    assert.equal(r.ok, true, JSON.stringify(r));
    const p = DB.row('SELECT * FROM people ORDER BY id DESC LIMIT 1');
    assert.equal(p.work_id, 'AB-12');
    assert.equal(p.name, `${RLM}דנה לוי${RLM}`, 'the strict rule for a name is unchanged');
    assert.equal(r.hiddenCharacters, undefined);
  });

  test('newPi and the project code are covered for the assistant too', async () => {
    const r = await Commands.runExternal('projects.create', { title: 'Marks Assistant', newPi: { firstName: 'Pi', lastName: 'Marks', email: `pi${RLM}@lab.org` } }, {}, trusted);
    assert.equal(r.ok, true, JSON.stringify(r));
    const p = DB.row('SELECT * FROM projects WHERE id=?', [r.id]);
    assert.equal(person(p.pi_id).email, 'pi_@lab.org');
    assert.deepEqual(r.hiddenCharacters, { count: 1, fields: ['newPi.email'] });
    const u = await Commands.runExternal('projects.update', { id: r.id, code: `P${RLM}-9` }, {}, trusted);
    assert.equal(u.ok, true, JSON.stringify(u));
    assert.equal(DB.row('SELECT code FROM projects WHERE id=?', [r.id]).code, 'P_-9');
    assert.deepEqual(u.hiddenCharacters, { count: 1, fields: ['code'] });
  });
});

describe('legacy rows: a stored identifier that already holds a mark is left alone until it is changed', () => {
  test('a person: an edit of the note echoes the stored email, mobile and Work ID back and changes none of them, with no flag', () => {
    DB.run('INSERT INTO people (name, type, email, mobile, work_id) VALUES (?,?,?,?,?)', ['Old Timer', 'PhD', `dana${RLM}.levi@lab.org`, `054 123${RLM} 4567 89`, `EMP${RLM} 12 34`]);
    const id = DB.row('SELECT id FROM people WHERE name=?', ['Old Timer']).id;
    const before = person(id);
    const r = Commands.run('people.update', { id, name: 'Old Timer', type: 'PhD', email: before.email, mobile: before.mobile, workId: before.work_id, note: 'edited', isStaff: false, rate: 0 }, ADMIN);
    assert.equal(r.ok, true, JSON.stringify(r));
    const after = person(id);
    assert.deepEqual([after.email, after.mobile, after.work_id, after.note], [before.email, before.mobile, before.work_id, 'edited']);
    assert.equal(r.hiddenCharacters, undefined);
    assert.equal(flags().length, 0);
  });

  test('...and changing one of them stores the new value without its marks', () => {
    DB.run('INSERT INTO people (name, type, email) VALUES (?,?,?)', ['Old Timer', 'PhD', `dana${RLM}.levi@lab.org`]);
    const id = DB.row('SELECT id FROM people WHERE name=?', ['Old Timer']).id;
    const r = Commands.run('people.update', { id, name: 'Old Timer', type: 'PhD', email: `dana${RLM}.levi2@lab.org`, isStaff: false, rate: 0 }, ADMIN);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(person(id).email, 'dana.levi2@lab.org');
  });

  test('a project: an edit of the title echoes the stored code back and leaves it alone', () => {
    DB.run("INSERT INTO projects (code, title, status) VALUES (?, 'Old Project', 'Active')", [`PRJ${RLM}-7`]);
    const id = DB.row("SELECT id FROM projects WHERE title='Old Project'").id;
    const r = Commands.run('projects.update', { id, title: 'Old Project 2', code: `PRJ${RLM}-7` }, ADMIN);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(DB.row('SELECT code, title FROM projects WHERE id=?', [id]).code, `PRJ${RLM}-7`);
    assert.equal(r.hiddenCharacters, undefined);
    assert.equal(flags().length, 0);
  });
});

describe('the rule is in the core, by field: every identifier-named property of every command is covered', () => {
  const NAMES = ['email', 'mobile', 'workId', 'orcid', 'otherId', 'code'];
  function walk(schema, prefix, out) {
    if (!schema || typeof schema !== 'object') return out;
    Object.keys(schema.properties || {}).forEach((k) => {
      const at = prefix ? `${prefix}.${k}` : k;
      out.push(at);
      walk(schema.properties[k], at, out);
    });
    if (schema.items) walk(schema.items, prefix + '[]', out);
    return out;
  }
  test('a property of an identifier name is named by Commands.identifierField (a lookup\'s query fields are not input paths)', () => {
    const seen = [];
    Commands.list().forEach((c) => {
      walk(c.inputSchema, '', []).forEach((path) => {
        const last = path.split('.').pop();
        if (!NAMES.includes(last)) return;
        seen.push(`${c.name}:${path}`);
        assert.equal(Commands.identifierField(c.name, path), true, `${c.name} ${path} is an identifier-named field the core does not treat as one`);
      });
    });
    assert.ok(seen.length >= 11, seen.join(', '));
  });

  test('and nothing else is one: a name, a title, a note and a lab are not', () => {
    for (const path of ['name', 'title', 'note', 'organization', 'department', 'newPi.name', 'notes', 'codeName']) {
      assert.equal(Commands.identifierField('people.create', path), false, path);
    }
    assert.equal(Commands.identifierField('instruments.create', 'code'), false);
  });
});

/* Third review of 1.16.1: a grant's number and a research output's DOI and web address are identifiers too (a kept mark made
   "GM 123<RLM> 4567 89" read "GM 12389 4567", and broke a URL). Both actors, and a stored value that already holds a mark. */
describe('grants.number, outputs.doi and outputs.url keep no direction marks either', () => {
  const grantNumber = (id) => DB.row('SELECT number FROM grants WHERE id=?', [id]).number;
  const output = (id) => DB.row('SELECT doi, url FROM project_outputs WHERE id=?', [id]);
  const PROJECT = () => DB.row('SELECT id FROM projects ORDER BY id LIMIT 1').id;

  test('the core names them, by command: no other command\'s number, doi or url is touched', () => {
    assert.equal(Commands.identifierField('grants.create', 'number'), true);
    assert.equal(Commands.identifierField('grants.update', 'number'), true);
    assert.equal(Commands.identifierField('outputs.create', 'doi'), true);
    assert.equal(Commands.identifierField('outputs.update', 'url'), true);
    assert.equal(Commands.identifierField('people.create', 'number'), false);
    assert.equal(Commands.identifierField('grants.create', 'doi'), false);
    assert.equal(Commands.identifierField('outputs.create', 'number'), false);
    assert.equal(Commands.identifierField('instruments.create', 'url'), false);
  });

  describe('a person at the app: dropped silently, wherever they stand (an override is still replaced and flagged)', () => {
    test('grants.create number', () => {
      const r = Commands.run('grants.create', { name: 'G One', number: `GM 123${RLM} 4567 89` }, ADMIN);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(grantNumber(r.id), 'GM 123 4567 89');
      assert.equal(r.hiddenCharacters, undefined);
      assert.equal(flags().length, 0);
      const wrapped = Commands.run('grants.create', { name: 'G Two', number: `${LRI}GM 55${PDI}${LRM}` }, ADMIN);
      assert.equal(grantNumber(wrapped.id), 'GM 55');
      const over = Commands.run('grants.create', { name: 'G Three', number: `GM${RLO}77` }, ADMIN);
      assert.equal(grantNumber(over.id), 'GM_77');
      assert.deepEqual(over.hiddenCharacters, { count: 1, fields: ['number'] });
    });
    test('outputs.create doi and url', () => {
      const r = Commands.run('outputs.create', { projectId: PROJECT(), type: 'publication', title: 'A paper', doi: `10.1000/xyz${RLM}123`, url: `https://example.org/a${RLM}b` });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(output(r.id), { doi: '10.1000/xyz123', url: 'https://example.org/ab' });
      assert.equal(r.hiddenCharacters, undefined);
      assert.equal(flags().length, 0);
    });
  });

  describe('the assistant: replaced and flagged (the edge wrapper is still dropped silently)', () => {
    test('grants.create number', async () => {
      const r = await Commands.runExternal('grants.create', { name: 'G Assist', number: `GM 123${RLM} 4567 89` }, {}, trusted);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(grantNumber(r.id), 'GM 123_ 4567 89');
      assert.deepEqual(r.hiddenCharacters, { count: 1, fields: ['number'] });
      const edge = await Commands.runExternal('grants.create', { name: 'G Edge', number: `${RLM}GM 1` }, {}, trusted);
      assert.equal(grantNumber(edge.id), '_GM 1', 'a mark at an end is no longer the one mark the strict rule keeps');
      const wrapper = await Commands.runExternal('grants.create', { name: 'G Wrap', number: `${LRE}GM 2${PDF}` }, {}, trusted);
      assert.equal(grantNumber(wrapper.id), 'GM 2');
      assert.equal(wrapper.hiddenCharacters, undefined);
    });
    test('outputs.create doi and url', async () => {
      const r = await Commands.runExternal('outputs.create', { projectId: PROJECT(), type: 'publication', title: 'A paper', doi: `10.1000/xyz${RLM}123`, url: `https://example.org/a${RLM}b` }, {}, trusted);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(output(r.id), { doi: '10.1000/xyz_123', url: 'https://example.org/a_b' });
      assert.deepEqual(r.hiddenCharacters.fields.slice().sort(), ['doi', 'url']);
    });
  });

  describe('a stored value that already holds a mark is left alone until that field changes', () => {
    test('grants.update: an edit of the note echoes the number back and changes nothing, with no flag', () => {
      DB.run('INSERT INTO grants (name, number, note) VALUES (?,?,?)', ['Old Grant', `GM 12${RLM}3`, '']);
      const id = DB.row("SELECT id FROM grants WHERE name='Old Grant'").id;
      const r = Commands.run('grants.update', { id, name: 'Old Grant', number: `GM 12${RLM}3`, note: 'edited' }, ADMIN);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(grantNumber(id), `GM 12${RLM}3`);
      assert.equal(r.hiddenCharacters, undefined);
      assert.equal(flags().length, 0);
      const changed = Commands.run('grants.update', { id, number: `GM 12${RLM}4` }, ADMIN);
      assert.equal(grantNumber(id), 'GM 124');
      assert.equal(changed.hiddenCharacters, undefined);
    });
    test('outputs.update: an edit of the title echoes the DOI and the web address back and changes neither', () => {
      DB.run("INSERT INTO project_outputs (project_id, type, title, doi, url) VALUES (?,?,?,?,?)", [PROJECT(), 'publication', 'Old paper', `10.1000/ab${RLM}c`, `https://example.org/x${RLM}y`]);
      const id = DB.row("SELECT id FROM project_outputs WHERE title='Old paper'").id;
      const r = Commands.run('outputs.update', { id, title: 'Old paper 2', doi: `10.1000/ab${RLM}c`, url: `https://example.org/x${RLM}y` });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(output(id), { doi: `10.1000/ab${RLM}c`, url: `https://example.org/x${RLM}y` });
      assert.equal(r.hiddenCharacters, undefined);
      assert.equal(flags().length, 0);
    });
  });
});
