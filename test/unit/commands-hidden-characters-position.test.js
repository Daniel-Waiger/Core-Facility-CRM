/* commands-hidden-characters-position.test.js — what the SECOND independent review of ruling H1 found
 * (hidden characters), each with the case that broke it.
 *
 * The first rule was a hand-written list of bad characters, and it was short: a dozen invisible
 * format characters passed, and the characters it KEPT (variation selectors, the two joiners, the
 * direction marks) could repeat without limit and spell a message ("HELLO" in variation selectors, a
 * bit-string in joiners). The rule is now "every invisible format character, unless it is on a short
 * list of ones that have a job here, and then only where the job is" (the header of js/commands.js).
 * The rest of the file: the lab and project-code comparisons that mixed up two different names, input
 * nested so deep it overflowed the stack, the flag row an allowed create left half-filled, field names
 * and the change log cut at an unsafe place. Decisions: docs/plans/1.14.0-command-layer/rulings.md (H1).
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
const trusted = { admin: false, approve: async () => true };
const trustedAdmin = { admin: true, approve: async () => true };
const hex = (s) => Array.from(s).map((c) => 'U+' + c.codePointAt(0).toString(16).toUpperCase()).join(' ');

function echoCommand() {
  if (Commands.has('test.echo')) return;
  Commands.define({
    name: 'test.echo', title: 'Echo', description: 'Returns its input.',
    input: { type: 'object', properties: { text: { type: 'string' }, id: { type: ['integer', 'null'] } } },
    run(input) { return { data: input, message: 'Echoed' }; }
  });
}
// What the text becomes, and what was reported (null when nothing was flagged).
function stored(text, ctx) {
  echoCommand();
  const r = Commands.run('test.echo', { text }, ctx || {});
  assert.equal(r.ok, true, JSON.stringify(r));
  return [r.data.text, r.hiddenCharacters ? r.hiddenCharacters.count : null];
}

/* ---------------------------------------------------------------------------------------------- N1 */

describe('N1: every invisible format character is flagged, whichever one it is', () => {
  // The ones the review named, which the old list missed, and a few of each kind the new rule covers.
  const MISSED = {
    'interlinear annotation anchor U+FFF9': 0xFFF9, 'interlinear annotation separator U+FFFA': 0xFFFA,
    'interlinear annotation terminator U+FFFB': 0xFFFB, 'musical begin beam U+1D173': 0x1D173, 'musical end beam U+1D174': 0x1D174,
    'Mongolian free variation selector U+180B': 0x180B, 'Mongolian free variation selector U+180F': 0x180F,
    'Khmer inherent vowel U+17B4': 0x17B4, 'Khmer inherent vowel U+17B5': 0x17B5, 'reserved invisible U+2065': 0x2065,
    'reserved invisible U+FFF0': 0xFFF0, 'Egyptian hieroglyph format U+13430': 0x13430,
    'shorthand format U+1BCA0': 0x1BCA0, 'shorthand format U+1BCA3': 0x1BCA3,
    'Arabic number sign U+0600': 0x0600, 'a private-use character U+E000': 0xE000, 'a noncharacter U+FFFE': 0xFFFE,
    'a noncharacter U+10FFFF': 0x10FFFF, 'a variation selector in the middle of the range U+FE05': 0xFE05
  };

  for (const [what, cp] of Object.entries(MISSED)) {
    const ch = String.fromCodePoint(cp);

    test(`${what}: stored as "_" and flagged in a booking title, a name, a tag and a project code`, async () => {
      const t = await Commands.runExternal('bookings.create', { title: `T${ch}x`, date: '2027-03-01', tags: [`tag${ch}one`] }, {}, trusted);
      assert.equal(t.ok, true, JSON.stringify(t));
      const m = DB.row('SELECT title, tags FROM meetings WHERE id=?', [t.id]);
      assert.equal(m.title, 'T_x', hex(m.title));
      assert.equal(m.tags, 'tag_one', hex(m.tags));
      assert.deepEqual(t.hiddenCharacters, { count: 2, fields: ['title', 'tags[0]'] });

      const p = await Commands.runExternal('people.create', { name: `Nora${ch}Levi`, email: 'nora@x.org' }, {}, trustedAdmin);
      assert.equal(p.ok, true, JSON.stringify(p));
      assert.equal(DB.row('SELECT name FROM people WHERE id=?', [p.id]).name, 'Nora_Levi');
      assert.deepEqual(p.hiddenCharacters, { count: 1, fields: ['name'] });

      const proj = Commands.run('projects.create', { title: 'Code carrier', piId: 1 }, ADMIN);
      assert.equal(proj.ok, true, JSON.stringify(proj));
      const u = await Commands.runExternal('projects.update', { id: proj.id, code: `IMG${ch}2024` }, {}, trusted);
      assert.equal(u.ok, true, JSON.stringify(u));
      assert.equal(DB.row('SELECT code FROM projects WHERE id=?', [proj.id]).code, 'IMG_2024');
      assert.deepEqual(u.hiddenCharacters, { count: 1, fields: ['code'] });
      assert.equal(flags().filter((f) => f.actor === 'ai').length, 3, 'one flag row per request');
    });
  }

  test('a run of different ones is ONE underscore, counted by the characters', () => {
    assert.deepEqual(stored('A\uFFF9\u{1D173}\u180B\u2065B'), ['A_B', 4]);
  });

  test('unassigned code points are not flagged (they are letters not yet written down)', () => {
    assert.deepEqual(stored('a\u0378b'), ['a\u0378b', null]);
  });
});

describe('N1: a mark that may be kept can never carry a message', () => {
  // HELLO, one byte at a time, as two variation selectors (the high and the low nibble).
  const vsMessage = Array.from(Buffer.from('HELLO')).map((b) => String.fromCodePoint(0xFE00 + (b >> 4)) + String.fromCodePoint(0xFE00 + (b & 15))).join('');
  // The same word as a string of non-joiners (0) and joiners (1).
  const bitMessage = Array.from(Buffer.from('HELLO')).map((b) => b.toString(2).padStart(8, '0')).join('').replace(/0/g, '\u200C').replace(/1/g, '\u200D');

  test('a message spelled in variation selectors is replaced and flagged, in a title, a name and a tag', async () => {
    const t = await Commands.runExternal('bookings.create', { title: 'Dana' + vsMessage, date: '2027-03-01', tags: ['t' + vsMessage] }, {}, trusted);
    assert.equal(t.ok, true, JSON.stringify(t));
    assert.deepEqual(DB.row('SELECT title, tags FROM meetings WHERE id=?', [t.id]), { title: 'Dana_', tags: 't_' });
    assert.equal(t.hiddenCharacters.count, 20);
    const p = Commands.run('people.create', { name: 'Dana' + vsMessage, email: 'v@x.org' }, ADMIN);
    assert.equal(DB.row('SELECT name FROM people WHERE id=?', [p.id]).name, 'Dana_');
  });

  test('a bit-string of joiners and non-joiners is replaced and flagged', async () => {
    const t = await Commands.runExternal('bookings.create', { title: 'Dana' + bitMessage, date: '2027-03-01' }, {}, trusted);
    assert.equal(DB.row('SELECT title FROM meetings WHERE id=?', [t.id]).title, 'Dana_');
    assert.equal(t.hiddenCharacters.count, 40);
    assert.equal(flags().length, 1);
  });

  test('the same marks laid between emoji or between Persian letters are still limited: one at a time, in their place', () => {
    // A variation selector after each of two emoji is fine; a second one in a row is not.
    assert.deepEqual(stored('\u2764\uFE0F \u2B50\uFE0F'), ['\u2764\uFE0F \u2B50\uFE0F', null]);
    assert.deepEqual(stored('\u2764\uFE0F\uFE0F'), ['\u2764_', 2]);
    assert.deepEqual(stored('\u2764\uFE0F\uFE0E'), ['\u2764_', 2]);
    // A joiner after a joiner is not between two emoji.
    assert.deepEqual(stored('\u{1F468}\u200D\u200D\u{1F469}'), ['\u{1F468}_\u{1F469}', 2]);
  });

  test('a variation selector is flagged anywhere but directly after an emoji', () => {
    assert.deepEqual(stored('a\uFE0F'), ['a_', 1], 'after a letter');
    assert.deepEqual(stored('\uFE0Fa'), ['_a', 1], 'at the start');
    assert.deepEqual(stored('\u05D0\uFE00\u05D1'), ['\u05D0_\u05D1', 1], 'a text-style variation selector after a letter');
    assert.deepEqual(stored('1\uFE0F'), ['1_', 1], 'a digit is an emoji only inside a keycap');
    assert.deepEqual(stored('1\uFE0F\u20E3'), ['1\uFE0F\u20E3', null], 'the keycap');
    assert.deepEqual(stored('#\uFE0F\u20E3 *\uFE0F\u20E3'), ['#\uFE0F\u20E3 *\uFE0F\u20E3', null]);
    assert.deepEqual(stored('\uFE01\uFE02\uFE03'), ['_', 3], 'the rest of the range, always');
  });

  test('a joiner is flagged unless it sits between two emoji', () => {
    assert.deepEqual(stored('a\u200Db'), ['a_b', 1]);
    assert.deepEqual(stored('\u200D'), ['_', 1]);
    assert.deepEqual(stored('\u{1F468}\u200D'), ['\u{1F468}_', 1], 'at the end');
    assert.deepEqual(stored('\u{1F468}\u200Da'), ['\u{1F468}_a', 1], 'before a letter');
    // The sequences people really write.
    for (const ok of ['\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', '\u2764\uFE0F\u200D\u{1F525}', '\u{1F469}\u{1F3FD}\u200D\u{1F9B0}', '\u{1F3F3}\uFE0F\u200D\u{1F308}', '\u{1F3C3}\u200D\u2640\uFE0F']) {
      assert.deepEqual(stored(ok), [ok, null], hex(ok));
    }
  });

  test('a non-joiner is flagged unless it sits between two letters of a script that uses one', () => {
    assert.deepEqual(stored('a\u200Cb'), ['a_b', 1], 'Latin');
    assert.deepEqual(stored('\u05D0\u200C\u05D1'), ['\u05D0_\u05D1', 1], 'Hebrew');
    assert.deepEqual(stored('Dana\u200C Levi'), ['Dana_ Levi', 1], 'before a space');
    assert.deepEqual(stored('\u200Cx'), ['_x', 1], 'at the start');
    const persian = '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645';
    assert.deepEqual(stored(persian), [persian, null]);
    const indic = '\u0915\u094D\u200C\u0937';           // a virama, then the non-joiner, then a letter
    assert.deepEqual(stored(indic), [indic, null]);
    assert.deepEqual(stored('\u0645\u200C\u200C\u062E'), ['\u0645_\u062E', 2], 'two in a row');
  });

  test('a direction mark is kept once, where the direction changes or beside a space, digit or edge; never two, never between letters of one direction', () => {
    const strict = (text) => stored(text, { actor: 'ai' });     // the position rule is the assistant's (W-C); a person's marks: commands-hidden-characters-people.test.js
    assert.deepEqual(strict('\u05D7\u05D3\u05E8 118\u200F (Leica SP8)\u200E'), ['\u05D7\u05D3\u05E8 118\u200F (Leica SP8)\u200E', null]);
    assert.deepEqual(strict('\u200F\u05D3\u05E0\u05D4'), ['\u200F\u05D3\u05E0\u05D4', null], 'one at the start (pasted Hebrew has it)');
    assert.deepEqual(strict('\u05E9\u05DC\u05D5\u05DD\u200F'), ['\u05E9\u05DC\u05D5\u05DD\u200F', null], 'one at the end');
    assert.deepEqual(strict('\u05D0\u200Eb'), ['\u05D0\u200Eb', null], 'between Hebrew and a Latin letter, where the direction changes');
    assert.deepEqual(strict('a \u200E\u200F b'), ['a _ b', 2], 'two in a row');
    assert.deepEqual(strict('\u200E\u200F\u061C'), ['_', 3]);
    assert.deepEqual(strict('\u05D0\u200F\u05D1'), ['\u05D0_\u05D1', 1], 'between two Hebrew letters it does nothing');
    assert.deepEqual(strict('a\u200Eb'), ['a_b', 1], 'between two Latin letters it does nothing');
  });

  test('only the offending characters are replaced: the legitimate neighbours stay', () => {
    assert.deepEqual(stored('\u{1F468}\u200D\u{1F469} x\u200Dy \u2764\uFE0F'), ['\u{1F468}\u200D\u{1F469} x_y \u2764\uFE0F', 1]);
  });

  test('the Welsh flag stays whole; a black flag followed by OTHER tag letters is replaced (M7)', () => {
    const welsh = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}';
    assert.deepEqual(stored('Team ' + welsh), ['Team ' + welsh, null]);
    // gb + "xyz": the three letters of no flag. A widened pattern that kept any tag letters would keep this.
    const other = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0078}\u{E0079}\u{E007A}\u{E007F}';
    assert.deepEqual(stored(other), ['\u{1F3F4}_', 6]);
    const longer = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E0041}\u{E007F}';
    assert.deepEqual(stored(longer), ['\u{1F3F4}_', 7], 'the flag plus one more letter is not the flag');
    const bare = '\u{1F3F4}\u{E0041}\u{E007F}';
    assert.deepEqual(stored(bare), ['\u{1F3F4}_', 2]);
  });
});

describe('N1: realistic text stays as typed and unflagged', () => {
  const REAL = {
    'Hebrew with niqqud and cantillation': '\u05D1\u05B0\u05BC\u05E8\u05B5\u05D0\u05E9\u05C1\u05B4\u05D9\u05EA \u05E9\u05C1\u05B8\u05DC\u05D5\u05B9\u05DD \u05DC\u05B5\u05D5\u05B4\u05D9 \u05D1\u05B8\u05BC\u05E8\u05B8\u05D0\u0596',
    'Persian with a non-joiner between letters': '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645 \u06A9\u062A\u0627\u0628\u200C\u0647\u0627',
    'emoji with a colour selector': '\u2764\uFE0F \u2B50\uFE0F \u26A0\uFE0F ok',
    'a family emoji': 'Family \u{1F468}\u200D\u{1F469}\u200D\u{1F467}',
    'a keycap': 'Room 1\uFE0F\u20E3',
    'the Welsh flag': 'Team \u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F} Cymru',
    'the Scottish flag': '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}',
    'the English flag': '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}',
    'Hebrew with one right-to-left mark': '\u05D7\u05D3\u05E8 118 \u05DC\u05D0\u05D9\u05D9\u05E7\u05D4\u200F (SP8)',
    'Hebrew with a leading mark': '\u200F\u05D3\u05E0\u05D4 \u05DC\u05D5\u05D9',
    'a Word-pasted byte-order mark, soft hyphen and zero-width space': '\uFEFFDr Da\u00ADna\u200B Levi'
  };
  for (const [what, text] of Object.entries(REAL)) {
    test(what, async () => {
      const [out, count] = stored(text);
      const want = text.replace(/^\uFEFF/, '').replace(/[\u00AD\u200B]/g, '');
      assert.equal(out, want, hex(out));
      assert.equal(count, null);
      // Through a real command too, as the assistant would send it.
      const t = await Commands.runExternal('bookings.create', { title: text, date: '2027-03-01' }, {}, trusted);
      assert.equal(DB.row('SELECT title FROM meetings WHERE id=?', [t.id]).title, want);
      assert.equal(t.hiddenCharacters, undefined);
      assert.equal(flags().length, 0);
    });
  }
});

describe('N1: hidden characters cannot make a duplicate look new', () => {
  test('Commands.fold and foldLoose drop every default-ignorable character, whatever its position', () => {
    for (const ch of ['\u200C', '\uFE0F', '\u2065', '\u180B', '\u{1D173}', '\uFFF9', '\u17B4', '\u200D', '\u200E', '\u061C', '\uFE05']) {
      assert.equal(Commands.fold('Dana' + ch + ' Levi'), 'dana levi', hex(ch));
      assert.equal(Commands.foldLoose('Dana' + ch + ' Levi'), 'dana levi', hex(ch));
    }
    assert.equal(Commands.fold('IMG\u200C2024'), 'img2024');
    assert.equal(Commands.fold('ÉMILIE'), 'émilie');
  });

  test('a namesake with one of them in it asks the Duplicate Name question (the person on record is untouched)', () => {
    Commands.run('people.create', { name: 'Dana Levi', email: 'dana@x.org' }, ADMIN);
    for (const ch of ['\u200C', '\uFE0F', '\u2065', '\u180B', '\u{1D173}']) {
      const res = Commands.run('people.create', { name: 'Dana' + ch + ' Levi', email: 'o' + ch.codePointAt(0) + '@y.org' }, ADMIN);
      assert.equal(res.ok, false, hex(ch) + ' ' + JSON.stringify(res));
      assert.equal(res.confirm.code, 'duplicate-name', hex(ch));
      assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['name'] });
    }
  });

  test('a project code stored with one of them (an older record) is the same code as the plain one', () => {
    DB.run("INSERT INTO projects (code, title, pi_id) VALUES ('IMG\u200C2024', 'Old', 1)");
    const other = Commands.run('projects.create', { title: 'New', piId: 1 }, ADMIN).id;
    const res = Commands.run('projects.update', { id: other, code: 'IMG2024' }, {});
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'duplicate-code');
  });

  test('a new project code with a hidden character is stored with the "_" and flagged', () => {
    const id = Commands.run('projects.create', { title: 'New', piId: 1 }, ADMIN).id;
    const res = Commands.run('projects.update', { id, code: 'IMG\u200C2024' }, {});
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(DB.row('SELECT code FROM projects WHERE id=?', [id]).code, 'IMG_2024');
    assert.equal(flags().length, 1);
  });
});

/* ---------------------------------------------------------------------------------------------- N3, N4 */

describe('N3: a lab is matched exactly first; "Bio_Lab" and "BioLab" are two labs', () => {
  beforeEach(() => {
    DB.addVocab('ORG', 'Bio_Lab');
    DB.addVocab('ORG', 'BioLab');
    DB.run("INSERT INTO people (name, type, organization, email) VALUES ('Bea', 'PhD', 'Bio_Lab', 'bea@x.org')");
  });
  const book = (groupOrg) => Commands.run('bookings.create', { title: 'Lab', date: '2027-03-01', groupOrg }, {});

  test('each lab name is stored as sent', () => {
    for (const lab of ['BioLab', 'Bio_Lab', 'biolab']) {
      const res = book(lab);
      assert.equal(res.ok, true, lab + ' ' + JSON.stringify(res));
      assert.equal(DB.row('SELECT group_org FROM meetings WHERE id=?', [res.id]).group_org, lab === 'biolab' ? 'BioLab' : lab);
    }
  });

  test('a name with a hidden character around it, where it matches only one lab loosely, is that lab', () => {
    DB.addVocab('ORG', 'Phys Lab');
    const res = book('\u202EPhys Lab\u202C');
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(DB.row('SELECT group_org FROM meetings WHERE id=?', [res.id]).group_org, 'Phys Lab');
  });

  test('a loose match that fits several labs is refused in plain words, not guessed', () => {
    const res = book('Bio\u202E_Lab');       // cleaned to "Bio__Lab"; loosely it is both Bio_Lab and BioLab
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.errors[0].code, 'invalid-value');
    assert.match(res.errors[0].message, /could be any of "Bio_Lab", "BioLab"/);
    assert.equal(res.errors[0].field, 'groupOrg');
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM meetings').c, 0);
  });
});

describe('N4: a project code and an email address are compared exactly', () => {
  test('with IMG2024 stored, IMG_2024 is a different code', () => {
    const a = Commands.run('projects.create', { title: 'Alpha', piId: 1 }, ADMIN).id;
    const b = Commands.run('projects.create', { title: 'Beta', piId: 1 }, ADMIN).id;
    assert.equal(Commands.run('projects.update', { id: a, code: 'IMG2024' }, {}).ok, true);
    const res = Commands.run('projects.update', { id: b, code: 'IMG_2024' }, {});
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(DB.row('SELECT code FROM projects WHERE id=?', [b]).code, 'IMG_2024');
    // ...and the same code, in any case, is still a clash.
    const c = Commands.run('projects.create', { title: 'Gamma', piId: 1 }, ADMIN).id;
    assert.equal(Commands.run('projects.update', { id: c, code: 'img2024' }, {}).errors[0].code, 'duplicate-code');
  });

  test('ab@x.org is not "the same email address" as a_b@x.org', () => {
    Commands.run('people.create', { name: 'Ann', email: 'a_b@x.org' }, ADMIN);
    const res = Commands.run('people.create', { name: 'Bob', email: 'ab@x.org' }, ADMIN);
    assert.equal(res.ok, true, JSON.stringify(res));
    const same = Commands.run('people.create', { name: 'Cy', email: 'AB@x.org' }, ADMIN);
    assert.equal(same.confirm.code, 'duplicate-contact', 'the same address in capitals still asks');
    assert.match(same.confirm.message, /already has this email address/);
  });

  test('a work ID and another ID are compared exactly too', () => {
    Commands.run('people.create', { name: 'Ann', workId: 'AB12' }, ADMIN);
    assert.equal(Commands.run('people.create', { name: 'Bob', workId: 'A_B12' }, ADMIN).ok, true);
    assert.equal(Commands.run('people.create', { name: 'Cy', workId: 'ab12' }, ADMIN).confirm.code, 'duplicate-contact');
  });

  test('a name still asks the Duplicate Name question when the only difference is a "_" a hidden character left', () => {
    Commands.run('people.create', { name: 'Dana Levi', email: 'dana@x.org' }, ADMIN);
    const res = Commands.run('people.create', { name: 'Dana\u202E Levi', email: 'other@x.org' }, ADMIN);
    assert.equal(res.confirm.code, 'duplicate-name');
  });
});

/* ---------------------------------------------------------------------------------------------- N5 */

describe('N5: deep input is refused before anything walks it; a huge string is cleaned', () => {
  const nest = (depth, inner) => { let v = inner; for (let i = 0; i < depth; i++) v = [v]; return v; };

  test('depth 40 is refused with invalid-input by run and by runExternal, for a change and for a lookup', async () => {
    const deep = nest(40, 'x\u202E');
    for (const [name, input] of [['bookings.create', { title: 'd', date: '2027-03-01', tags: deep }], ['people.find', { query: deep }]]) {
      const a = Commands.run(name, input, ADMIN);
      assert.equal(a.ok, false);
      assert.equal(a.errors[0].code, 'invalid-input', name);
      assert.match(a.errors[0].message, /nested too deeply/);
      const b = await Commands.runExternal(name, input, {}, trusted);
      assert.equal(b.errors[0].code, 'invalid-input', name);
      assert.equal(b.hiddenCharacters, undefined, 'refused before it was read');
    }
    assert.equal(flags().length, 0);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM meetings').c, 0);
  });

  test('depth 3,000 and 50,000 are refused without a throw out of runExternal or run', async () => {
    for (const depth of [3000, 50000]) {
      const input = { title: 'd', date: '2027-03-01', tags: nest(depth, 'x\u202E') };
      const b = await Commands.runExternal('bookings.create', input, { dryRun: true }, trusted);
      assert.equal(b.ok, false, depth);
      assert.equal(b.errors[0].code, 'invalid-input', depth);
      const a = Commands.run('bookings.create', input, {});
      assert.equal(a.errors[0].code, 'invalid-input', depth);
    }
  });

  test('the deepest real input (a booking with staff lines) is far below the limit', () => {
    const res = Commands.run('bookings.create', { title: 'ok', date: '2027-03-01', start: '09:00', end: '11:00', staff: [{ id: 2, start: '09:00', end: '10:00' }] }, {});
    assert.equal(res.ok, true, JSON.stringify(res));
  });

  test('a 10-million-character value full of hidden characters is cleaned, in bounded time, without an error', () => {
    echoCommand();
    const t0 = Date.now();
    const r = Commands.run('test.echo', { text: '\u202E'.repeat(10e6) }, {});
    assert.equal(r.ok, true);
    assert.equal(r.data.text, '_');
    assert.equal(r.hiddenCharacters.count, 10e6);
    const r2 = Commands.run('test.echo', { text: 'a\u200D'.repeat(5e6) + '\u{1F600}' }, {});
    assert.equal(r2.data.text, '_'.repeat(0) + Array.from({ length: 5e6 }, () => 'a_').join('') + '\u{1F600}');
    assert.equal(r2.hiddenCharacters.count, 5e6);
    assert.ok(Date.now() - t0 < 60000, `took ${Date.now() - t0} ms`);
  });
});

/* ---------------------------------------------------------------------------------------------- N6, M7 */

describe('N6 and M7: the flag row of an assistant request is completed by its real run', () => {
  function lateCommand(box) {
    Commands.define({
      name: 'test.late', title: 'Late', description: 'Builds text from something that can change between two runs.',
      input: { type: 'object', properties: { text: { type: 'string' } } },
      run(input, h) { return { entity: 'meetings', id: 7, message: 'ok', data: h.cleanText(box.value, 'built') }; }
    });
  }

  test('an allowed create: the row the dry run wrote gets the record the real run made', async () => {
    const token = {};
    const dry = await Commands.runExternal('bookings.create', { title: 'T\u2060', date: '2027-03-01' }, { dryRun: true }, trusted);
    assert.equal(Commands.recordExternalFlag('bookings.create', dry.hiddenCharacters, { title: 'T\u2060' }, token), true);
    assert.equal(flags()[0].entity_id, null, 'there is no record yet at the dry run');
    const real = await Commands.runExternal('bookings.create', { title: 'T\u2060', date: '2027-03-01' }, {}, { admin: false, approve: async () => true, flagRecorded: token });
    assert.equal(real.ok, true);
    const rows = flags();
    assert.equal(rows.length, 1, 'still one row');
    assert.deepEqual([rows[0].entity, rows[0].entity_id, rows[0].count, rows[0].field], ['meetings', real.id, 1, 'title']);
  });

  test('a real run that finds MORE than the dry run raises the count and the fields; it never lowers them', async () => {
    const box = { value: '' };
    lateCommand(box);
    const token = {};
    const dry = await Commands.runExternal('test.late', { text: 'x\u2060' }, { dryRun: true }, trusted);
    assert.deepEqual(dry.hiddenCharacters, { count: 1, fields: ['text'] });
    Commands.recordExternalFlag('test.late', dry.hiddenCharacters, {}, token);
    box.value = 'a\u202Eb\u202Ec';                      // the records changed while the person decided
    const real = await Commands.runExternal('test.late', { text: 'x\u2060' }, {}, { admin: false, approve: async () => true, flagRecorded: token });
    assert.deepEqual(real.hiddenCharacters, { count: 3, fields: ['text', 'built'] });
    const rows = flags();
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].count, rows[0].field, rows[0].entity, rows[0].entity_id], [3, 'text, built', 'meetings', 7]);
    // Fewer the second time: the row keeps the larger figure.
    box.value = '';
    await Commands.runExternal('test.late', { text: 'x\u2060' }, {}, { admin: false, approve: async () => true, flagRecorded: token });
    assert.equal(flags()[0].count, 3);
  });

  test('a request that was NOT recorded is flagged by its real run, with what the real run found', async () => {
    const box = { value: '' };
    lateCommand(box);
    const dry = await Commands.runExternal('test.late', { text: 'clean' }, { dryRun: true }, trusted);
    assert.equal(dry.hiddenCharacters, undefined, 'nothing at the dry run, so the bridge counted nothing');
    box.value = 'q\u2060';
    // flagRecorded false: nothing was recorded, so the real run must record its own.
    const real = await Commands.runExternal('test.late', { text: 'clean' }, {}, { admin: false, approve: async () => true, flagRecorded: false });
    assert.equal(real.hiddenCharacters.count, 1);
    assert.deepEqual(flags().map((f) => [f.actor, f.command, f.count, f.field]), [['ai', 'test.late', 1, 'built']]);
  });

  test('a request the bridge recorded is not flagged a second time, and the legacy "true" still means recorded', async () => {
    const real = await Commands.runExternal('bookings.create', { title: 'T\u2060', date: '2027-03-01' }, {}, { admin: false, approve: async () => true, flagRecorded: true });
    assert.equal(real.ok, true);
    assert.equal(flags().length, 0);
  });
});

/* ---------------------------------------------------------------------------------------------- N7 */

describe('N7: field names are capped; the change log is cut at a safe place', () => {
  test('a long field name in a result and a flag is cut at 60 code points, by code point', () => {
    const long = 'f'.repeat(30) + '\u{1F600}'.repeat(40);
    Commands.define({
      name: 'test.longname', title: 'Long name', description: 'D',
      input: { type: 'object', properties: { [long]: { type: 'string' } } },
      run() { return { message: 'ok' }; }
    });
    const res = Commands.run('test.longname', { [long]: 'x\u2060' }, {});
    const name = res.hiddenCharacters.fields[0];
    assert.equal(Array.from(name).length, 61, '60 code points and the ellipsis');
    assert.ok(name.endsWith('…'));
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(name), 'no half of a pair');
    assert.equal(flags()[0].field, name);
  });

  test('a name from the bridge is capped the same way, by code point', () => {
    const long = 'g'.repeat(59) + '\u{1F600}' + 'tail';
    Commands.recordExternalFlag('people.update', { count: 1, fields: [long] }, { id: 1 });
    const f = flags()[0].field;
    assert.equal(f, 'g'.repeat(59) + '\u{1F600}' + '…');
  });

  test('the change log is cut on a code point, and never through the tag letters of a flag emoji', () => {
    Commands.define({ name: 'test.long', title: 'Long', description: 'D', input: { type: 'object', properties: { text: { type: 'string' } } }, run() { return { message: 'ok', entity: 'x', id: 1 }; } });
    const welsh = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}';
    // Walk the cut across every position inside the sequence: no tag character may end the logged text.
    for (let pad = 3980; pad <= 3995; pad++) {
      Commands.run('test.long', { text: 'a'.repeat(pad) + welsh + 'tail' }, {});
    }
    const rows = DB.rows("SELECT input FROM change_log WHERE command='test.long'");
    assert.equal(rows.length, 16);
    rows.forEach((r) => {
      assert.ok(!/[\u{E0000}-\u{E007F}]…$/u.test(r.input) && !/[\u{E0000}-\u{E007F}]$/u.test(r.input), 'no stray tag characters at the cut');
      assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(r.input), 'no lone half');
    });
  });
});
