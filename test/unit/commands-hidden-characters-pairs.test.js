/* commands-hidden-characters-pairs.test.js — 1.16.1, third review (findings 2 and 7): a kept pair of direction controls is only a way
 * for the text to read as it was copied. It must not change what compares, what the assistant is shown, or what a search finds.
 *   - fold and foldLoose: a name or an identifier with a kept pair is the same name and the same identifier;
 *   - the assistant's contact hiding: a note with a phone number or an address wrapped in a kept pair still reads [hidden] to the assistant;
 *   - search (people.find, bookings.list): what a person types is found in text that holds a kept pair;
 *   - the namesake and duplicate questions fire through a kept pair;
 *   - a run of different direction marks is not collapsed (finding 7), and the strict rule for the assistant is byte-identical.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { seedContacts } = require('./helpers/contact-data');

let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); });

const ADMIN = { admin: true };
const LRM = '‎'; const RLM = '‏'; const ALM = '؜';
const LRE = '‪'; const PDF = '‬'; const LRI = '⁦'; const RLI = '⁧'; const PDI = '⁩';
const H = '[hidden]';
const flags = () => DB.rows('SELECT * FROM security_flags ORDER BY id');

describe('a kept pair cannot make two names or two identifiers differ', () => {
  test('fold and foldLoose see through it', () => {
    for (const [a, b] of [
      [`דנה ${LRI}Levi${PDI} לוי`, 'דנה Levi לוי'],
      [`${RLE_PAIR('שלום')} עולם`, 'שלום עולם'],
      [`C${LRI}++${PDI}`, 'C++'],
      [`dana@${LRE}lab${PDF}.org`, 'dana@lab.org'],
      [`${LRI}a ${RLI}b${PDI} c${PDI}`, 'a b c']
    ]) {
      assert.equal(Commands.fold(a), Commands.fold(b), JSON.stringify(a));
      assert.equal(Commands.foldLoose(a), Commands.foldLoose(b), JSON.stringify(a));
    }
  });
  function RLE_PAIR(text) { return `‫${text}‬`; }

  test('the namesake question fires for a name that holds a kept pair, and the duplicate question for an identifier', () => {
    Commands.run('people.create', { name: 'דנה Levi', email: 'dana.levi@lab.org', workId: 'EMP 5' }, ADMIN);
    const name = Commands.run('people.create', { name: `דנה ${LRI}Levi${PDI}`, email: 'other@lab.org' }, ADMIN);
    assert.equal(name.ok, false);
    assert.equal(name.confirm.code, 'duplicate-name');
    assert.equal(name.hiddenCharacters, undefined, 'a kept pair is no reason to flag');
    const email = Commands.run('people.create', { name: 'Someone Else', email: `dana${LRM}.levi@lab.org` }, ADMIN);
    assert.equal(email.confirm.code, 'duplicate-contact');
    assert.equal(flags().length, 0);
  });
});

describe('the assistant is still shown [hidden] for a contact value a kept pair wraps', () => {
  const note = async (text) => {
    DB.run('UPDATE projects SET notes=? WHERE id=1', [text]);
    return (await Commands.runExternal('projects.get', { id: 1 }, {}, { admin: false })).data.project.notes;
  };

  test('a phone number, an address, a Work ID and an ORCID iD wrapped in a pair, in the middle of Hebrew', async () => {
    for (const stored of [
      `הטלפון של דנה ${LRI}050 123 4567${PDI} בבוקר`,
      `הטלפון של דנה ${LRI}050 123 4567${PDI}`,
      `כתובת ${LRI}alice.levi@lab-example.org${PDI} חדשה`,
      `מספר ${LRE}EMP 77123${PDF} עובד`,
      `ORCID ${LRI}0000-0002-1825-0097${PDI}`,
      `${LRI}050${PDI} ${LRI}123${PDI} ${LRI}4567${PDI}`                      // a pair round each group of digits
    ]) {
      const read = await note(stored);
      assert.ok(read.includes(H), `${JSON.stringify(stored)} -> ${JSON.stringify(read)}`);
      assert.ok(!/050|123 4567|alice\.levi|77123|1825/.test(read), `${JSON.stringify(stored)} -> ${JSON.stringify(read)}`);
      assert.equal(DB.row('SELECT notes FROM projects WHERE id=1').notes, stored, 'what is stored is untouched');
    }
  });

  test('a note a person saved through the app keeps its pair AND is hidden for the assistant', async () => {
    const asPerson = Commands.run('projects.update', { id: 1, notes: `הטלפון של דנה ${LRI}050 123 4567${PDI}` }, { admin: true, actor: 'ui' });
    assert.equal(asPerson.ok, true, JSON.stringify(asPerson));
    assert.equal(DB.row('SELECT notes FROM projects WHERE id=1').notes, `הטלפון של דנה ${LRI}050 123 4567${PDI}`, 'kept');
    const read = (await Commands.runExternal('projects.get', { id: 1 }, {}, { admin: false })).data.project.notes;
    assert.ok(read.includes(H) && !/050/.test(read), JSON.stringify(read));
  });
});

describe('a search finds text that holds a kept pair', () => {
  test('people.find by a name and by a part of it, typed plainly', () => {
    DB.run("INSERT INTO people (name, type, email) VALUES (?, 'PhD', 'wrapped@lab.org')", [`דנה ${LRI}Levi${PDI} לוי`]);
    const find = (query) => Commands.run('people.find', { query }, { actor: 'ui' }).data.items.map((p) => p.name);
    assert.ok(find('Levi').length >= 1, 'a part inside the pair');
    assert.ok(find('לוי').length >= 1);
    assert.ok(find(`דנה ${LRI}Levi${PDI}`).length >= 1, 'typed with the same pair');
    assert.equal(find('דנה Levi').length >= 1 ? 'found' : 'not found', 'found', 'typed without the pair, across it');
  });
});

describe('a run of DIFFERENT direction marks is not collapsed (finding 7)', () => {
  const probe = () => {
    if (Commands.has('test.echoP')) return;
    Commands.define({ name: 'test.echoP', title: 'Echo', description: 'Returns its input.', input: { type: 'object', properties: { text: { type: 'string' } } }, run(input) { return { data: input, message: 'Echoed' }; } });
  };
  const person = (t) => { probe(); return Commands.run('test.echoP', { text: t }, { actor: 'ui' }).data.text; };

  test('the same mark in a row is one; different marks stay, to four', () => {
    assert.equal(person(`a${LRM}${LRM}${LRM}b`), `a${LRM}b`);
    assert.equal(person(`a${LRM}${RLM}b`), `a${LRM}${RLM}b`, 'LRM then RLM is not LRM');
    assert.equal(person(`a${RLM}${LRM}${ALM}b`), `a${RLM}${LRM}${ALM}b`);
    assert.equal(person(`a${LRM}${LRM}${RLM}${RLM}${LRM}b`), `a${LRM}${RLM}${LRM}b`);
    assert.equal(person(`a${LRM}${RLM}${LRM}${RLM}${LRM}${RLM}b`), `a${LRM}${RLM}${LRM}${RLM}b`);
  });

  test('the assistant: unchanged, a mark beside another is replaced and flagged', async () => {
    probe();
    const r = await Commands.runExternal('test.echoP', { text: `a${LRM}${RLM}b` }, {}, { admin: false });
    assert.equal(r.ok, true);
    assert.ok(r.hiddenCharacters && r.hiddenCharacters.count >= 1);
  });
});
