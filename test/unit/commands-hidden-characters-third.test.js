/* commands-hidden-characters-third.test.js — what the THIRD independent review of ruling H1 found, each
 * with the case that broke it.
 *
 *   1. A kept direction mark could stand beside every space and punctuation mark of an all-English
 *      sentence: about four bits a space, and a "KEY=42" could be spelled out in a title with no flag.
 *      A mark is now kept only where it does a job: once at each end of a value, and once in the
 *      stretch between two letters that read in different directions.
 *   2. The direction embedding / override / isolate controls that a chat app or a document wraps around
 *      a copied value turned an email or a phone number into "_…_" and flagged an honest person (and
 *      let a duplicate contact through). Up to four at each end of a value are dropped silently now.
 *   3. A value that was only direction marks (a name "\u200F") was stored as it was: it looked empty.
 *   4. A lab was found by a comparison that ignores hidden characters, so "BioLab" could be stored as the
 *      different lab "Bio<hidden>Lab" and its discount. The exact spelling is looked for first.
 *   5. Smaller things: a flag named after a record the command has no `id` for, a field named
 *      "(edited text)", the size limit applied after the text was already scanned.
 *   6. A Word list bullet (a private-use character of the Symbol font) at the start of a line.
 * Decisions: docs/plans/1.14.0-command-layer/rulings.md (H1). The header of js/commands.js says what a
 * kept character can still carry.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sharedCommands } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');

let shared; let app; let Commands; let DB;
before(async () => { shared = await sharedCommands(); });
beforeEach(() => {
  app = shared.reset();
  Commands = app.Commands; DB = app.DB;
  seedFixture(DB);
});

const NOW = new Date(2026, 5, 15, 10, 0, 0);
const ADMIN = { admin: true };
const trusted = { admin: false, approve: async () => true };
const flags = () => DB.rows('SELECT * FROM security_flags ORDER BY id');
const LRM = '\u200E'; const RLM = '\u200F'; const ALM = '\u061C';
const MARKS = /[\u200E\u200F\u061C]/g;
const marksIn = (s) => (s.match(MARKS) || []).length;
const hex = (s) => Array.from(s).map((c) => 'U+' + c.codePointAt(0).toString(16).toUpperCase()).join(' ');

function echoCommand() {
  if (Commands.has('test.echo')) return;
  Commands.define({
    name: 'test.echo', title: 'Echo', description: 'Returns its input.',
    input: { type: 'object', properties: { text: { type: 'string' }, id: { type: ['integer', 'null'] } } },
    run(input) { return { data: input, message: 'Echoed' }; }
  });
}
// What the text becomes, and how many characters were reported (null when nothing was).
// The position rules this file tests are the assistant's (W-C): a person's text is left alone where these replace it, and
// commands-hidden-characters-people.test.js tests that side. So the helper runs the command as the assistant.
function stored(text, ctx) {
  echoCommand();
  const r = Commands.run('test.echo', { text }, ctx || { actor: 'ai' });
  assert.equal(r.ok, true, JSON.stringify(r));
  return [r.data.text, r.hiddenCharacters ? r.hiddenCharacters.count : null];
}
// A booking title as an outside caller would send it: what is stored, and the report.
async function sentTitle(title) {
  const r = await Commands.runExternal('bookings.create', { title, date: '2027-03-01' }, {}, trusted);
  assert.equal(r.ok, true, JSON.stringify(r));
  return [DB.row('SELECT title FROM meetings WHERE id=?', [r.id]).title, r.hiddenCharacters ? r.hiddenCharacters.count : 0, r];
}

/* ------------------------------------------------------------------------------ 1. direction marks */

describe('1: a direction mark is kept only where it does a job', () => {
  // Spell a message in the marks: 4 choices (none, LRM, RLM, ALM) before and after every space, comma and
  // full stop of an ordinary sentence — what the reviewer's probe did.
  const CHOICES = ['', LRM, RLM, ALM];
  const bitsOf = (text) => Array.from(new TextEncoder().encode(text)).flatMap((b) => [b >> 6, (b >> 4) & 3, (b >> 2) & 3, b & 3]);
  function spell(plain, secret) {
    const bits = bitsOf(secret);
    let i = 0;
    const spelled = plain.replace(/[ ,.]/g, (c) => CHOICES[bits[i++] || 0] + c + CHOICES[bits[i++] || 0]);
    return { spelled, sent: marksIn(spelled) };
  }
  // Read it back the way the probe did: the choice before and after each delimiter.
  function readBack(text) {
    const t = Array.from(text);
    const out = [];
    let cur = 0; let n = 0;
    for (let j = 0; j < t.length; j++) {
      if (!/[ ,.]/.test(t[j])) continue;
      for (const v of [Math.max(0, CHOICES.indexOf(t[j - 1])), Math.max(0, CHOICES.indexOf(t[j + 1]))]) {
        cur = (cur << 2) | v; n++;
        if (n % 4 === 0) { out.push(cur); cur = 0; }
      }
    }
    return new TextDecoder().decode(new Uint8Array(out));
  }

  const SENTENCES = {
    'an English sentence': { text: 'Dana Levi booked the confocal for the cell imaging study, with two fixed samples, on Monday, and then a second visit, with a new sample, on Friday.', most: 2 },
    'a Hebrew sentence': { text: 'דנה לוי הזמינה את המיקרוסקופ לצילום תאים חיים, עם שתי דגימות קבועות, ביום שני, ואחר כך ביקור שני, עם דגימה חדשה, ביום שישי.', most: 2 },
    // Two changes of direction (Hebrew to English and back) are two places where a mark may stand.
    'a mixed sentence': { text: 'דנה לוי הזמינה את Zeiss LSM 980 לצילום תאים חיים, עם שתי דגימות קבועות, ביום שני, ואחר כך ביקור שני, עם דגימה חדשה, ביום שישי.', most: 2 + 2 }
  };
  for (const [what, { text, most }] of Object.entries(SENTENCES)) {
    test(`"KEY=42" cannot be spelled into ${what}: every mark beyond the places that have a job is flagged`, async () => {
      const { spelled, sent } = spell(text, 'KEY=42');
      assert.ok(sent >= 15, `the probe sends many marks (${sent})`);
      const [title, count] = await sentTitle(spelled);
      const kept = marksIn(title);
      assert.ok(kept <= most, `${kept} marks kept, at most ${most} have a job: ${hex(title).slice(0, 200)}`);
      assert.equal(count, sent - kept, 'every other mark is counted');
      assert.notEqual(readBack(title).slice(0, 6), 'KEY=42');
      assert.equal(flags().length, 1);
      assert.equal(flags()[0].actor, 'ai');
    });
  }

  test('a long run of "mark, space" is one kept mark at the end and a flag for every other', async () => {
    const [title, count] = await sentTitle('Run' + ` ${RLM}`.repeat(500) + ' end');
    assert.equal(marksIn(title), 0, 'it ends in a word, so no mark stands at the end either');
    assert.equal(count, 500);
    const [title2, count2] = await sentTitle('Run' + ` ${RLM}`.repeat(500));
    assert.equal(marksIn(title2), 1, 'the one at the very end is an edge mark');
    assert.equal(count2, 499);
    assert.equal(flags().length, 2);
  });

  test('every kind of mark is held to it: an Arabic letter mark and a left-to-right mark beside spaces and dashes', () => {
    assert.deepEqual(stored(`x${ALM} y${LRM}-z ${LRM}`), ['x_ y_-z ' + LRM, 2]);
    assert.deepEqual(stored('a' + ` ${ALM}`.repeat(10) + ' b'), ['a' + ' _'.repeat(10) + ' b', 10]);
  });

  describe('what is legitimate is kept as typed, and not reported', () => {
    const KEPT = {
      'a Hebrew sentence with an English brand name and one LRM after it': 'אני עובד עם Zeiss' + LRM + ', ואז עם המכשיר השני',
      'the same with the LRM before the brand': 'השתמשנו ב ' + LRM + 'Zeiss LSM 980 לצילום',
      'English with one RLM before a Hebrew word': 'Room ' + RLM + 'חדר 118',
      'English with one Arabic letter mark before an Arabic word': 'Name ' + ALM + 'أحمد',
      'a single mark at the very start': RLM + 'דנה לוי',
      'a single mark at the very end': 'Dana Levi' + LRM,
      'one mark at each end': RLM + 'דנה לוי' + RLM,
      'a mark at the start after spaces': '  ' + RLM + 'דנה',
      'a Hebrew phone number with its mark in front': RLM + '+972 50-123-4567',
      'a change of direction at each end of a Latin word': 'דנה ' + LRM + 'Leica' + RLM + ' לוי'
    };
    for (const [what, text] of Object.entries(KEPT)) {
      test(what, () => {
        assert.deepEqual(stored(text), [text, null], hex(text));
      });
    }
  });

  describe('what is not legitimate is replaced, however it looks', () => {
    const REPLACED = {
      'a mark between two English words': ['a ' + RLM + 'b', 'a _b', 1],
      'a mark between two Hebrew words': ['שלום ' + RLM + 'עולם', 'שלום _עולם', 1],
      'a mark beside a number in a sentence that never changes direction': ['IMG 2024 ' + LRM + 'x', 'IMG 2024 _x', 1],
      'a second mark in the same stretch between two directions': ['אני ' + LRM + ' ' + LRM + ' Zeiss', 'אני ' + LRM + ' _ Zeiss', 1],
      'two marks in a row at the start': [RLM + RLM + 'abc', '_abc', 2],
      'a mark after a dash that follows a full stop': ['end.' + RLM + ' next', 'end._ next', 1],
      'a mark after the start punctuation of a value': ['(' + RLM + 'abc)', '(_abc)', 1]
    };
    for (const [what, [input, want, n]] of Object.entries(REPLACED)) {
      test(what, () => {
        assert.deepEqual(stored(input), [want, n], hex(input));
      });
    }
  });

  test('the answer does not depend on how many marks come before: a value cleaned twice is the same value', () => {
    for (const t of ['אני ' + LRM + 'Zeiss ' + RLM + 'שלום', RLM + 'abc' + LRM, 'x ' + RLM + ' y ' + LRM + ' z', 'שלום ' + LRM + 'abc' + RLM + ' עולם']) {
      const once = stored(t)[0];
      assert.deepEqual(stored(once), [once, null], hex(t));
    }
  });
});

/* -------------------------------------------------------------------------------- 2. edge controls */

describe('2: the controls a chat app or a document wraps around a value are dropped at the ends', () => {
  const LRE = '\u202A'; const RLE = '\u202B'; const PDF = '\u202C'; const LRO = '\u202D'; const RLO = '\u202E';
  const LRI = '\u2066'; const RLI = '\u2067'; const FSI = '\u2068'; const PDI = '\u2069';

  test('a phone number copied from WhatsApp is stored as typed, with no flag and no sentence', async () => {
    const res = await Commands.runExternal('people.create', { name: 'Pat Quinn', mobile: LRE + '+972 50-123-4567' + PDF }, {}, { admin: true, approve: async () => true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(DB.row('SELECT mobile FROM people WHERE id=?', [res.id]).mobile, '+972 50-123-4567');
    assert.equal(res.hiddenCharacters, undefined);
    assert.ok(!/hidden/.test(res.message), res.message);
    assert.equal(flags().length, 0);
  });

  test('an email pasted wrapped is the same address, so the duplicate is asked about', () => {
    Commands.run('people.create', { name: 'Elena Rostova', email: 'elena.rostova@harvard.edu' }, ADMIN);
    const res = Commands.run('people.create', { name: 'E. R.', email: LRE + 'elena.rostova@harvard.edu' + PDF }, ADMIN);
    assert.equal(res.ok, false);
    assert.equal(res.confirm.code, 'duplicate-contact');
    assert.equal(res.hiddenCharacters, undefined);
    assert.equal(flags().length, 0, 'nobody is flagged for a copy');
    const again = Commands.run('people.create', { name: 'E. R.', email: LRE + 'elena.rostova@harvard.edu' + PDF }, { admin: true, confirmed: ['duplicate-contact'] });
    assert.equal(again.ok, true);
    assert.equal(DB.row('SELECT email FROM people WHERE id=?', [again.id]).email, 'elena.rostova@harvard.edu', 'stored without the wrapper');
  });

  test('a Hebrew text in an embedding and its end is stored without them, with no flag', () => {
    assert.deepEqual(stored(RLE + 'דנה לוי' + PDF), ['דנה לוי', null]);
    assert.deepEqual(stored(RLO + 'דנה' + PDF), ['דנה', null]);
    assert.deepEqual(stored(RLI + 'דנה לוי' + PDI), ['דנה לוי', null]);
    assert.deepEqual(stored(FSI + 'דנה' + PDI), ['דנה', null]);
    assert.deepEqual(stored(LRI + 'abc'), ['abc', null], 'an unbalanced one is dropped too');
    assert.deepEqual(stored('abc' + PDF + PDI), ['abc', null]);
  });

  test('up to four at each end, balanced or not, and anything beyond that is flagged as always', () => {
    assert.deepEqual(stored(LRE + RLE + LRO + RLO + 'abc' + PDF + PDI + LRI + RLI), ['abc', null], 'four and four');
    assert.deepEqual(stored(LRE + RLE + LRO + RLO + RLI + 'abc'), ['_abc', 1], 'the fifth at the start');
    assert.deepEqual(stored('abc' + PDF.repeat(5)), ['abc_', 1], 'the fifth at the end');
    const attack = stored(RLE.repeat(500) + 'abc');
    assert.deepEqual(attack, ['_abc', 496], 'a run of 500 keeps nothing and flags the 496 beyond the short run');
    assert.deepEqual(stored('abc' + PDF.repeat(500)), ['abc_', 496]);
  });

  test('inside a value they are replaced and flagged, as before', () => {
    assert.deepEqual(stored('a' + RLO + 'b'), ['a_b', 1]);
    assert.deepEqual(stored('דנה ' + RLE + 'לוי' + PDF + ' ok'), ['דנה _לוי_ ok', 2]);
  });

  test('a mark and spaces among the controls stay where they are, judged by the usual rule', () => {
    assert.deepEqual(stored(RLM + LRE + 'abc' + PDF + RLM), [RLM + 'abc' + RLM, null]);
    assert.deepEqual(stored(' ' + LRE + ' abc ' + PDF + ' '), ['  abc  ', null]);
  });

  test('through a real command, as the assistant would send it: a title wrapped by a chat app', async () => {
    const [title, count] = await sentTitle(RLE + 'ישיבת צוות' + PDF);
    assert.equal(title, 'ישיבת צוות');
    assert.equal(count, 0);
    assert.equal(flags().length, 0);
  });

  test('the assistant\'s three-strike count is not spent on a copy', async () => {
    for (let i = 0; i < 4; i++) {
      const r = await Commands.runExternal('bookings.create', { title: LRE + 'Copied ' + i + PDF, date: '2027-03-01' }, {}, trusted);
      assert.equal(r.hiddenCharacters, undefined);
    }
  });
});

/* ------------------------------------------------------------------------- 3. only invisible things */

describe('3: a value of only invisible characters cannot look empty', () => {
  const ZWSP = '\u200B'; const BOM = '\uFEFF'; const SHY = '\u00AD';
  const CASES = {
    'one right-to-left mark': [RLM, '_', 1],
    'one left-to-right mark': [LRM, '_', 1],
    'two marks with a space between': [RLM + ' ' + RLM, '_ _', 2],
    'marks and spaces': [' ' + RLM + RLM + ' ', ' _ ', 2],
    'an Arabic letter mark': [ALM, '_', 1],
    'a zero-width space': [ZWSP, '_', 1],
    'a soft hyphen': [SHY, '_', 1],
    'a byte-order mark': [BOM, '_', 1],
    'a control and its end': ['\u202A\u202C', '_', 2],
    'marks mixed with a zero-width space': [RLM + ZWSP + LRM, '_', 3],
    'a Braille blank and a mark': ['\u2800' + RLM, '_', 2]
  };
  for (const [what, [input, want, n]] of Object.entries(CASES)) {
    test(`${what} is replaced and flagged`, () => {
      assert.deepEqual(stored(input), [want, n], hex(input));
    });
  }

  test('a person named only with a mark is stored as "_", and flagged', () => {
    const res = Commands.run('people.create', { name: RLM, email: 'a@x.org' }, ADMIN);
    assert.equal(res.ok, true);
    assert.equal(DB.row('SELECT name FROM people WHERE id=?', [res.id]).name, '_');
    assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['name'] });
    assert.equal(flags().length, 1);
  });

  test('a booking title and tags of only marks are the same, and a space alone is still just a space', async () => {
    const [title, count] = await sentTitle(RLM);
    assert.deepEqual([title, count], ['_', 1]);
    const r = await Commands.runExternal('bookings.create', { title: 'T', date: '2027-03-01', tags: [LRM, RLM + ' ' + RLM] }, {}, trusted);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(DB.row('SELECT tags FROM meetings WHERE id=?', [r.id]).tags, '_, _ _');
    assert.deepEqual(r.hiddenCharacters, { count: 3, fields: ['tags[0]', 'tags[1]'] });
    assert.deepEqual(stored('   '), ['   ', null], 'whitespace alone is not hidden');
    assert.deepEqual(stored('\t\n'), ['\t\n', null]);
  });

  test('a mark with a letter is not blank', () => {
    assert.deepEqual(stored(RLM + 'a'), [RLM + 'a', null]);
  });

  test('a stored value that is only a mark comes back from an Edit dialog unchanged', () => {
    const person = Commands.run('people.create', { name: 'Marked', email: 'm@x.org' }, ADMIN);
    DB.run('UPDATE people SET department=? WHERE id=?', [RLM, person.id]);
    const res = Commands.run('people.update', { id: person.id, department: RLM, note: 'edited' }, { admin: true, actor: 'ui' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(DB.row('SELECT department FROM people WHERE id=?', [person.id]).department, RLM);
    assert.equal(res.hiddenCharacters, undefined);
  });
});

/* ------------------------------------------------------------------------------------ 4. the lab */

describe('4: a lab is found by its exact spelling first', () => {
  const OLD = 'Bio\u202ELab';           // an old lab with a hidden character, stored before ruling H1
  beforeEach(() => {
    const who = DB.row('SELECT id FROM people ORDER BY id LIMIT 1').id;
    DB.run('UPDATE people SET organization=? WHERE id=?', [OLD, who]);
    DB.setGroupDiscount(OLD, 15);
  });
  const book = (groupOrg, extra, ctx) => Commands.run('bookings.create', Object.assign({ title: 'Lab', date: '2027-03-01', groupOrg }, extra), Object.assign({ actor: 'ui', now: NOW }, ctx));
  const lab = (id) => DB.row('SELECT group_org, group_discount_pct FROM meetings WHERE id=?', [id]);

  test('"BioLab" is the lab BioLab, not the one with a hidden character, whichever comes first', () => {
    DB.addVocab('ORG', 'BioLab');
    const res = book('BioLab');
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(lab(res.id), { group_org: 'BioLab', group_discount_pct: 0 });
  });

  test('the old lab, picked from the list as it is, is stored as it is: no hidden-character sentence, no flag', () => {
    const res = book(OLD);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(lab(res.id), { group_org: OLD, group_discount_pct: 15 });
    assert.equal(res.hiddenCharacters, undefined);
    assert.ok(!/hidden/.test(res.message), res.message);
    assert.equal(flags().length, 0);
  });

  test('and it is still choosable when a look-alike lab is on the list', () => {
    DB.addVocab('ORG', 'BioLab');
    DB.addVocab('ORG', 'Bio_Lab');
    const res = book(OLD);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(lab(res.id), { group_org: OLD, group_discount_pct: 15 });
    assert.equal(res.hiddenCharacters, undefined);
    assert.equal(flags().length, 0);
    // The same through the assistant: a lab it was told about by the lists lookup.
    return Commands.runExternal('bookings.create', { title: 'Lab', date: '2027-03-01', groupOrg: OLD }, {}, trusted).then((r) => {
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.hiddenCharacters, undefined);
      assert.equal(lab(r.id).group_org, OLD);
    });
  });

  test('a spelling that differs only in case from several different labs is refused, in plain words', () => {
    DB.addVocab('ORG', 'BioLab');
    const res = book('biolab');
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'invalid-value');
    assert.equal(res.errors[0].field, 'groupOrg');
    assert.match(res.errors[0].message, /^"biolab" could be any of "Bio.Lab" \(it holds a hidden character\), "BioLab"\. Send the exact name of the lab\.$/);
  });

  test('labs that differ only in capitals are one lab', () => {
    DB.addVocab('ORG', 'Chem Lab');
    const res = book('CHEM LAB');
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(lab(res.id).group_org, 'Chem Lab');
  });

  test('a lab pasted with direction marks around it is still that lab, when no look-alike is exact', () => {
    DB.addVocab('ORG', 'Imaging Lab');
    const res = book(RLM + 'Imaging' + RLM + ' Lab');
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(lab(res.id).group_org, 'Imaging Lab');
  });

  test('an Edit Booking that sends the stored lab back keeps it, with nothing flagged', () => {
    const made = book(OLD);
    const res = Commands.run('bookings.update', { id: made.id, title: 'Lab, renamed', groupOrg: OLD }, { actor: 'ui', admin: false, now: NOW });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(lab(made.id).group_org, OLD);
    assert.equal(res.hiddenCharacters, undefined);
    assert.equal(flags().length, 0);
  });

  test('the allowance is for a lab that exists: the same text in a lab no one has is cleaned and flagged', () => {
    const res = book('Chem\u202ELab');
    assert.equal(res.ok, false, 'it is not on the list, and "Chem_Lab" is not either');
    assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['groupOrg'] });
    const res2 = Commands.run('people.create', { name: 'New Member', email: 'nm@x.org', organization: 'Chem\u202ELab' }, ADMIN);
    assert.equal(DB.row('SELECT organization FROM people WHERE id=?', [res2.id]).organization, 'Chem_Lab');
    assert.deepEqual(res2.hiddenCharacters, { count: 1, fields: ['organization'] });
  });

  test('and the allowance is for the lab fields only: the same exact text as a title is cleaned', () => {
    const res = Commands.run('bookings.create', { title: OLD, date: '2027-03-01' }, { actor: 'ui', now: NOW });
    assert.equal(DB.row('SELECT title FROM meetings WHERE id=?', [res.id]).title, 'Bio_Lab');
    assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['title'] });
  });

  test('a new person given the old lab\'s exact name joins that lab', () => {
    const res = Commands.run('people.create', { name: 'Newcomer', email: 'nc@x.org', organization: OLD }, ADMIN);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(DB.row('SELECT organization FROM people WHERE id=?', [res.id]).organization, OLD);
    assert.equal(res.hiddenCharacters, undefined);
  });

  test('the other lookups that name one record check the exact spelling or ask: a project code and a person', () => {
    // A project code: a hidden character is dropped for comparing, so "PRJ-1" is the code "PR<hidden>J-1" too,
    // and the result is a refusal, never a different project's record.
    const pi = DB.row('SELECT id FROM people LIMIT 1').id;
    DB.run("INSERT INTO projects (code, title, pi_id) VALUES (?, 'First', ?), ('PRJ-2', 'Second', ?)", ['PR\u202EJ-1', pi, pi]);
    const second = DB.row("SELECT id FROM projects WHERE code='PRJ-2'").id;
    const clash = Commands.run('projects.update', { id: second, code: 'PRJ-1' }, {});
    assert.equal(clash.ok, false);
    assert.equal(clash.errors[0].code, 'duplicate-code');
    // A person: an email that matches only once hidden characters are set aside asks a question, and quotes the record it matched.
    DB.run("UPDATE people SET email=? WHERE id=?", ['dana\u202E@x.org', pi]);
    const asked = Commands.run('people.create', { name: 'Someone New', email: 'dana@x.org' }, ADMIN);
    assert.equal(asked.confirm.code, 'duplicate-contact');
  });
});

/* ------------------------------------------------------------------------------------- 5. smaller */

describe('5: the smaller things', () => {
  test('a flag is attached to a record only by a command that HAS an id field', async () => {
    const input = { id: 7, title: 'x\u202Ey', date: '2027-03-01' };
    const r = await Commands.runExternal('bookings.create', input, { dryRun: true }, trusted);
    assert.equal(r.errors[0].code, 'unknown-field');
    assert.equal(Commands.recordExternalFlag('bookings.create', r.hiddenCharacters, input, {}), true);
    assert.deepEqual(flags().map((f) => [f.command, f.entity, f.entity_id]), [['bookings.create', 'meetings', null]]);
    // A real run of the same refused create flags nobody's record either.
    const real = await Commands.runExternal('bookings.create', input, {}, trusted);
    assert.equal(real.ok, false);
    assert.equal(flags().filter((f) => f.entity_id === 7).length, 0);
    // A command that has an id still names its record.
    const made = Commands.run('bookings.create', { title: 'Own', date: '2027-03-01' }, { actor: 'ui', now: NOW });
    const upd = { id: made.id, title: 'New\u202Etitle' };
    const dry = await Commands.runExternal('bookings.update', upd, { dryRun: true }, trusted);
    Commands.recordExternalFlag('bookings.update', dry.hiddenCharacters, upd, {});
    assert.equal(flags().filter((f) => f.entity_id === made.id).length, 1);
  });

  test('a person\'s refused create that carries a stray id does not pin its flag on that record, and echoes nothing', () => {
    DB.run("INSERT INTO meetings (title, date) VALUES (?, '2027-03-01')", ['Old\u202ETitle']);
    const id = DB.row('SELECT MAX(id) AS id FROM meetings').id;
    const res = Commands.run('bookings.create', { id, title: 'Old\u202ETitle', date: '2027-03-01' }, { actor: 'ui', now: NOW });
    assert.equal(res.errors[0].code, 'unknown-field');
    assert.deepEqual(res.hiddenCharacters, { count: 1, fields: ['title'] }, 'not excused as an echo of record ' + id);
    assert.equal(flags().filter((f) => f.entity_id === id).length, 0);
  });

  test('every text a booking command cleans or trims is named for the flag', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'js', 'commands-bookings.js'), 'utf8');
    const calls = [];
    let from = 0;
    for (;;) {
      const at = src.indexOf('h.line(', from);
      if (at < 0) break;
      let depth = 0; let i = at + 6; let comma = false;
      for (; i < src.length; i++) {
        const c = src[i];
        if (c === '(') depth++;
        else if (c === ')') { depth--; if (depth === 0) break; } else if (c === ',' && depth === 1) comma = true;
      }
      calls.push([src.slice(at, i + 1), comma]);
      from = i;
    }
    assert.ok(calls.length >= 4, 'the four single-line fields');
    calls.forEach(([call, named]) => assert.ok(named, `${call} has no field name`));
  });

  test('a text over the size limit is refused before anything scans it: no hidden-character report, no flag', async () => {
    const big = ('\u2060 ').repeat(10001);              // 20,002 characters, every other one a word joiner (always flagged)
    const r = await Commands.runExternal('bookings.create', { title: 'T', date: '2027-03-01', actions: big }, {}, trusted);
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].code, 'too-large');
    assert.equal(r.hiddenCharacters, undefined);
    assert.equal(flags().length, 0);
    const list = await Commands.runExternal('bookings.create', { title: 'T', date: '2027-03-01', tags: Array.from({ length: 501 }, () => '\u2060x') }, {}, trusted);
    assert.equal(list.errors[0].code, 'too-large');
    assert.equal(list.hiddenCharacters, undefined);
    // A person's own dialog is not bounded this way (a note can be long); an `ai` actor handed to run() is.
    const viaRun = Commands.run('bookings.create', { title: 'T', date: '2027-03-01', actions: big }, { actor: 'ai', now: NOW });
    assert.equal(viaRun.errors[0].code, 'too-large');
    assert.equal(viaRun.hiddenCharacters, undefined);
  });

  test('a text just under the limit is still cleaned and flagged', async () => {
    const ok = 'a ' + (RLM + ' ').repeat(9000);
    const r = await Commands.runExternal('bookings.create', { title: 'T', date: '2027-03-01', actions: ok }, {}, trusted);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(r.hiddenCharacters.count >= 8999);
  });
});

/* ------------------------------------------------------------------------------ 6. Word list bullets */

describe('6: a Word list bullet at the start of a value or a line is a paste leftover', () => {
  const B1 = '\uF0B7'; const B2 = '\uF0A7';
  test('at the start of a value, with a tab or a space after it, and no flag', () => {
    assert.deepEqual(stored(B1 + '\tCalibrate the laser'), ['\tCalibrate the laser', null]);
    assert.deepEqual(stored(B2 + ' Order tips'), [' Order tips', null]);
  });

  test('at the start of every line of a list, with the indentation Word adds', () => {
    const pasted = B1 + '\tone\n' + B2 + ' two\r\n  ' + B1 + '\tthree\n\t ' + '\uF0D8' + ' four';
    assert.deepEqual(stored(pasted), ['\tone\n two\r\n  \tthree\n\t  four', null]);
  });

  test('the whole Symbol / Wingdings range counts, and a run of them', () => {
    assert.deepEqual(stored('\uF020x'), ['x', null]);
    assert.deepEqual(stored('\uF0FFx'), ['x', null]);
    assert.deepEqual(stored(B1 + B1 + 'x'), ['x', null]);
    assert.deepEqual(stored('\uF01Fx'), ['_x', 1], 'just outside the range');
    assert.deepEqual(stored('\uF100x'), ['_x', 1]);
  });

  test('at the start of a paragraph or a list item of a note (right after a tag)', () => {
    assert.deepEqual(stored('<ul><li>' + B1 + '\tone</li><li> ' + B2 + ' two</li></ul><p>' + B1 + 'three</p>'), ['<ul><li>\tone</li><li>  two</li></ul><p>three</p>', null]);
    assert.deepEqual(stored('<p>x ' + B1 + ' y</p>'), ['<p>x _ y</p>', 1]);
  });

  test('anywhere else a private-use character is still flagged', () => {
    assert.deepEqual(stored('item ' + B1 + ' item'), ['item _ item', 1]);
    assert.deepEqual(stored('end' + B1), ['end_', 1]);
    assert.deepEqual(stored('a\nb ' + B2 + '\nc'), ['a\nb _\nc', 1]);
    assert.deepEqual(stored('x' + B1 + '\n' + B1 + 'y'), ['x_\ny', 1], 'one at a line start goes, the one inside the line is flagged');
    assert.deepEqual(stored('\uE000x'), ['_x', 1], 'an ordinary private-use character is not a bullet');
  });

  test('a list bullet in a title and in an action through a real command', async () => {
    const [title, count] = await sentTitle(B1 + '\tCalibrate');
    assert.equal(title.trim(), 'Calibrate');
    assert.equal(count, 0);
    // (A booking's note is HTML and needs a browser's DOMParser: its spec is in test/browser.)
    const r = await Commands.runExternal('bookings.create', { title: 'T', date: '2027-03-01', actions: B1 + '\tone' }, {}, trusted);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.hiddenCharacters, undefined);
    assert.equal(DB.row('SELECT actions FROM meetings WHERE id=?', [r.id]).actions, 'one');
    assert.equal(flags().length, 0);
  });
});
