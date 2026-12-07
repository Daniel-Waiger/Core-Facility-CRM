/* commands-hidden-characters-fourth.test.js — what the FOURTH independent review of ruling H1 found,
 * each with the case that broke it.
 *
 *   1. The direction rule ran on the raw HTML of a booking's note, so the letters of tags and entities
 *      (<b> </b>, <span></span>, &nbsp;) counted as English letters: a Hebrew or Arabic note with a tag
 *      between its words and a mark on each side kept about four bits a word gap, unflagged.
 *   2. A Word bullet (or an edge wrapper) in front of a lone direction mark or Braille blank got past the
 *      "only invisible" rule, which was asked before the bullet was dropped: the value was stored empty-looking.
 *   3. (commands-legacy-rows.test.js) a lab stored with a trailing space was turned into the lab without
 *      it by an edit of the title, and re-priced.
 *   5. A name that fits two labs differing only in capitals ("BioLab" 20%, "biolab" 0%) was silently filed
 *      under the first and took its discount.
 *   6. The size limit is applied before the text is scanned — and the old test could not tell (its text
 *      was as long after cleaning as before).
 *   7. A lookup of only a direction mark; Samaritan, Mandaic, Adlam and Hanifi Rohingya read right to left.
 * Decisions: docs/plans/1.14.0-command-layer/rulings.md (H1). The header of js/commands.js says what a
 * kept character can still carry.
 */
'use strict';

const { test, describe, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');

let shared; let app; let Commands; let DB; let UI;
before(async () => { shared = await sharedCommands(); });
beforeEach(() => {
  app = shared.reset();
  Commands = app.Commands; DB = app.DB; UI = app.UI;
  seedFixture(DB);
});

const NOW = new Date(2026, 5, 15, 10, 0, 0);
const ADMIN = { admin: true };
const trusted = { admin: false, approve: async () => true };
const flags = () => DB.rows('SELECT * FROM security_flags ORDER BY id');
const LRM = '‎'; const RLM = '‏'; const ALM = '؜';
const MARKS = /[‎‏؜]/g;
const marksIn = (s) => (s.match(MARKS) || []).length;
const BULLET = '';
const BLANK = '⠀';

/* ------------------------------------------------------------------------------ 1. markup is not text */

describe('1: the letters of a tag or an entity are not English letters (a booking note is HTML)', () => {
  // The real sanitiser needs a browser (test/browser/sanitize.spec.js runs these against it); this one
  // decodes entities as DOMParser does and leaves the tags alone, which is all the rule needs.
  let realSanitize;
  beforeEach(() => {
    realSanitize = UI.sanitizeHtml;
    UI.sanitizeHtml = (html) => String(html)
      .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)));
  });
  afterEach(() => { UI.sanitizeHtml = realSanitize; });

  let day = 0;
  const saveNote = (note, ctx) => {
    const res = Commands.run('bookings.create', { title: 'Note', date: '2027-04-' + String(++day).padStart(2, '0'), note }, ctx || { actor: 'ai', admin: false });   // the strict rule is the assistant's (W-C): a person's text is tested in commands-hidden-characters-people.test.js
    assert.equal(res.ok, true, JSON.stringify(res));
    return [DB.row('SELECT note FROM meetings WHERE id=?', [res.id]).note, res.hiddenCharacters ? res.hiddenCharacters.count : 0, res];
  };

  const HEBREW = 'הוזמן'; const HEBREW2 = 'מיקרוסקופ';
  const SHAPES = {
    '<b> </b>': (a, m, b) => `<p>${a}${m}<b> </b>${m}${b}</p>`,
    '<span></span>': (a, m, b) => `<p>${a}${m}<span></span>${m} ${b}</p>`,
    '&nbsp;': (a, m, b) => `<p>${a}${m}&nbsp;${m}${b}</p>`
  };

  for (const [shape, make] of Object.entries(SHAPES)) {
    test(`a Hebrew note with ${shape} between two words and a mark on each side: both marks are flagged`, () => {
      const [stored, count, res] = saveNote(make(HEBREW, RLM, HEBREW2));
      assert.equal(marksIn(stored), 0, stored);
      assert.equal(count, 2);
      assert.deepEqual(res.hiddenCharacters, { count: 2, fields: ['note'] });
      assert.equal(flags().length, 1);
    });
    test(`an English note with ${shape} between two words and a mark on each side: both marks are flagged`, () => {
      const [stored, count] = saveNote(make('ordered', LRM, 'scope'));
      assert.equal(marksIn(stored), 0, stored);
      assert.equal(count, 2);
    });
  }

  test('an Arabic note, the same way, with the three kinds of mark', () => {
    const [stored, count] = saveNote(`<p>حجز${ALM}<b> </b>${RLM}المجهر${LRM}&nbsp;${ALM}لمدة</p>`);
    assert.equal(marksIn(stored), 0, stored);
    assert.equal(count, 4);
  });

  test('the review\'s attack: a whole Hebrew note with a tag in every gap and two marks a gap keeps none', () => {
    const words = 'הוזמן מיקרוסקופ לשלוש שעות עבור הניסוי של דנה ביום שלישי בבוקר עם דגימות תאים חיים'.split(' ');
    const marks = ['', LRM, RLM, ALM];
    let html = words[0];
    words.slice(1).forEach((w, i) => { html += marks[(i + 1) % 4] + '<b> </b>' + marks[(i * 3 + 2) % 4] + w; });
    const [stored, count] = saveNote('<p>' + html + '</p>');
    assert.equal(marksIn(stored), 0, 'nothing is kept: no bits can be read back from the stored note');
    assert.ok(count >= words.length, String(count));
  });

  test('a mark inside a tag or an entity is not kept (it is not text)', () => {
    const [stored, count] = saveNote(`<p>a<b${RLM}>b</b> c&nb${RLM}sp;d</p>`);
    assert.equal(marksIn(stored), 0, stored);
    assert.equal(count, 2);
  });

  test('a Hebrew note with an English brand name in bold and ONE mark at the change stays, unflagged', () => {
    const note = `<p>הוזמן ${RLM}<b>Zeiss LSM 980</b> לשלוש שעות</p>`;
    const [stored, count, res] = saveNote(note);
    assert.equal(stored, note);
    assert.equal(count, 0);
    assert.equal(res.hiddenCharacters, undefined);
    assert.equal(flags().length, 0);
  });

  test('a mark in or just after the tag is judged by the text on each side of it, the tags skipped', () => {
    const inside = `<p>הוזמן <b>${RLM}Zeiss</b> לשלוש</p>`;                 // Hebrew | mark <b> | English
    assert.equal(saveNote(inside)[0], inside);
    const after = `<p>הוזמן <b>Zeiss</b>${LRM} לשלוש</p>`;                  // English </b> | mark | Hebrew
    assert.equal(saveNote(after)[0], after);
    const second = `<p>הוזמן ${RLM}<b>${RLM}Zeiss</b> לשלוש</p>`;           // two in one stretch: only the first
    const [stored, count] = saveNote(second);
    assert.equal(marksIn(stored), 1);
    assert.equal(count, 1);
  });

  test('a mark at a real change of direction stays, whatever tags stand on each side of it (reviewed: a rule that replaced it was withdrawn)', () => {
    day = 0;
    for (const [shape, note] of [
      ['Hebrew bold, mark, English italic', `<b>שלום</b>${LRM} <i>hello</i>`],
      ['English bold, mark, Hebrew bold', `<b>hello</b>${RLM}<b>שלום</b>`],
      ['paragraph, strong, mark, em', `<p><strong>שלום</strong>${LRM}<em>world</em></p>`],
      ['no tags at all', `שלום${LRM} <i>hello</i>`]
    ]) {
      const [kept, n, res] = saveNote(note);
      assert.equal(kept, note, shape);
      assert.equal(n, 0, shape);
      assert.equal(res.hiddenCharacters, undefined, shape);
    }
    day = 0;
  });

  test('where a kept mark stands among empty tags is one of its places, like its place among spaces: the stretch keeps the ONE mark, and a second is replaced', () => {
    day = 0;
    const empty = '<b></b>'.repeat(5);
    const space = ' '.repeat(10);
    const among = (k, pad, mark) => `<p>א${pad.repeat(k)}${mark}${pad.repeat(10 - k)}a</p>`;
    // Eleven places among empty tags and eleven among spaces keep the one mark; the count of marks is what is bounded.
    let tagKept = 0; let spaceKept = 0;
    for (let k = 0; k <= 10; k++) {
      tagKept += marksIn(saveNote(among(k, '<b></b>', RLM))[0]);
      spaceKept += marksIn(saveNote(among(k, ' ', RLM))[0]);
    }
    assert.equal(tagKept, 11);
    assert.equal(spaceKept, 11);
    const [stored, count] = saveNote(`<p>א${empty}${RLM}${empty}${RLM}a</p>`);
    assert.equal(marksIn(stored), 1, 'one mark in a stretch, the first');
    assert.equal(count, 1);
    assert.ok(space.length === 10);
    day = 0;
  });

  test('an English word in a Hebrew note at each change, in bold: a mark at each is kept', () => {
    const note = `<p>אחד ${RLM}<b>one</b>${LRM} שניים ${RLM}<i>two</i>${LRM} שלושה</p>`;
    const [stored, count] = saveNote(note);
    assert.equal(stored, note);
    assert.equal(count, 0);
  });

  test('the sanitiser cannot make a kept mark: an entity that decodes to one is judged where it ends up', () => {
    // Between two Hebrew words, through a tag: the entity is not a letter and not a mark until it is decoded,
    // and then the text around it decides (here: it is flagged, as the literal mark would be).
    const [stored, count, res] = saveNote(`<p>הוזמן&#x200F;<b> </b>&#x200F;מיקרוסקופ</p>`);
    assert.equal(marksIn(stored), 0, stored);
    assert.equal(count, 2);
    assert.deepEqual(res.hiddenCharacters, { count: 2, fields: ['note'] });
    // ...and where the text really changes direction, the decoded mark is kept.
    const legit = `<p>הוזמן &#x200F;<b>Zeiss</b> לשלוש</p>`;
    const [stored2, count2] = saveNote(legit);
    assert.equal(stored2, `<p>הוזמן ${RLM}<b>Zeiss</b> לשלוש</p>`);
    assert.equal(count2, 0);
  });

  test('through the assistant (and a dry run) it is the same', async () => {
    const note = `<p>${HEBREW}${RLM}<b> </b>${RLM}${HEBREW2}</p>`;
    const dry = await Commands.runExternal('bookings.create', { title: 'x', date: '2027-06-01', note }, { dryRun: true }, trusted);
    assert.deepEqual(dry.hiddenCharacters, { count: 2, fields: ['note'] });
    assert.equal(flags().length, 0);
    const r = await Commands.runExternal('bookings.create', { title: 'x', date: '2027-06-01', note }, {}, trusted);
    assert.equal(marksIn(DB.row('SELECT note FROM meetings WHERE id=?', [r.id]).note), 0);
    assert.deepEqual(r.hiddenCharacters, { count: 2, fields: ['note'] });
  });

  test('only the booking note is HTML: in any other field a tag is text, its letters count, and nothing changed', () => {
    // A person's note, an action line: "b" is an English letter there, so the mark beside it is at a change.
    const text = `${HEBREW}${RLM}<b> </b>${RLM}${HEBREW2}`;
    const r = Commands.run('bookings.create', { title: 'T', date: '2027-07-01', actions: text }, { actor: 'ui', admin: false });
    assert.equal(r.ok, true);
    assert.equal(DB.row('SELECT actions FROM meetings WHERE id=?', [r.id]).actions, text);
    const p = Commands.run('people.create', { name: 'Notey', email: 'notey@x.org', note: text }, ADMIN);
    assert.equal(DB.row('SELECT note FROM people WHERE id=?', [p.id]).note, text);
  });
});

/* ------------------------------------------------------------------------------ 2. only invisible, asked last */

describe('2: a value that is nothing but invisible once the paste leftovers are dropped is flagged', () => {
  const stored = (table, column, id) => DB.row(`SELECT ${column} AS v FROM ${table} WHERE id=?`, [id]).v;

  for (const [label, value] of [
    ['a bullet and a right-to-left mark', BULLET + RLM],
    ['a bullet and a Braille blank', BULLET + BLANK],
    ['a bullet and a left-to-right mark', BULLET + LRM],
    ['a bullet, a soft hyphen and a mark', BULLET + '­' + RLM],
    ['spaces, a bullet and a mark', '  ' + BULLET + RLM]
  ]) {
    test(`a booking title of ${label} is stored as _ and flagged`, async () => {
      const r = await Commands.runExternal('bookings.create', { title: value, date: '2027-03-01' }, {}, trusted);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(stored('meetings', 'title', r.id).trim(), '_');
      assert.deepEqual(r.hiddenCharacters, { count: 1, fields: ['title'] });
      assert.equal(flags().length, 1);
    });
  }

  test('the same in a tag and in a person\'s name', async () => {
    const r = await Commands.runExternal('bookings.create', { title: 'T', date: '2027-03-01', tags: [BULLET + RLM, 'real'] }, {}, trusted);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(stored('meetings', 'tags', r.id), '_, real');
    assert.deepEqual(r.hiddenCharacters, { count: 1, fields: ['tags[0]'] });
    const p = Commands.run('people.create', { name: BULLET + RLM, email: 'bm@x.org' }, ADMIN);
    assert.equal(p.ok, true, JSON.stringify(p));
    assert.equal(stored('people', 'name', p.id), '_');
    assert.deepEqual(p.hiddenCharacters, { count: 1, fields: ['name'] });
    const q = Commands.run('people.create', { name: BULLET + BLANK, email: 'bb@x.org' }, { admin: true, confirmed: ['duplicate-name'] });
    assert.equal(stored('people', 'name', q.id), '_');
  });

  test('a bullet with real text after it is still just dropped; a bullet alone is just dropped (nothing is left to hide)', async () => {
    const a = await Commands.runExternal('bookings.create', { title: BULLET + RLM + 'x', date: '2027-03-01' }, {}, trusted);
    assert.equal(stored('meetings', 'title', a.id), RLM + 'x', 'the bullet goes, and a mark at the start of a value stays');
    assert.equal(a.hiddenCharacters, undefined);
    const b = await Commands.runExternal('bookings.create', { title: 'T', date: '2027-03-02', actions: BULLET }, {}, trusted);
    assert.equal(stored('meetings', 'actions', b.id), '');
    assert.equal(b.hiddenCharacters, undefined);
  });

  test('a value that was already stored that way is left alone by an edit of something else', () => {
    const made = Commands.run('bookings.create', { title: 'T', date: '2027-03-01' }, { actor: 'ui', admin: false });
    DB.run('UPDATE meetings SET title=? WHERE id=?', [RLM, made.id]);
    const res = Commands.run('bookings.update', { id: made.id, title: RLM, actions: 'next' }, { actor: 'ui', admin: false, now: NOW });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(stored('meetings', 'title', made.id), RLM);
    assert.equal(res.hiddenCharacters, undefined);
  });
});

/* ------------------------------------------------------------------------------ 5. labs that differ only in capitals */

describe('5: a name that fits several labs is refused unless they bill the same', () => {
  const book = (groupOrg, ctx) => Commands.run('bookings.create', { title: 'Lab', date: '2027-03-01', groupOrg }, ctx || { actor: 'ui', admin: false, now: NOW });
  const lab = (id) => DB.row('SELECT group_org, group_discount_pct FROM meetings WHERE id=?', [id]);

  beforeEach(() => {
    DB.run("INSERT INTO people (name, organization, type) VALUES ('P1', 'BioLab', 'Internal')");
    DB.run("INSERT INTO people (name, organization, type) VALUES ('P2', 'biolab', 'Internal')");
  });

  test('"BioLab" 20% and "biolab" 0%: another spelling is refused in plain words, and nothing is stored', () => {
    DB.setGroupDiscount('BioLab', 20); DB.setGroupDiscount('biolab', 0);
    for (const v of ['BIOLAB', 'Biolab']) {
      const res = book(v);
      assert.equal(res.ok, false, v);
      assert.equal(res.errors[0].code, 'invalid-value');
      assert.equal(res.errors[0].field, 'groupOrg');
      assert.equal(res.errors[0].message, `"${v}" could be any of "biolab", "BioLab". Send the exact name of the lab.`);
    }
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM meetings').c, 0);
  });

  test('an exact spelling still wins, each with its own discount', () => {
    DB.setGroupDiscount('BioLab', 20); DB.setGroupDiscount('biolab', 0);
    assert.deepEqual(lab(book('BioLab').id), { group_org: 'BioLab', group_discount_pct: 20 });
    assert.deepEqual(lab(book('biolab').id), { group_org: 'biolab', group_discount_pct: 0 });
  });

  test('the same through the assistant', async () => {
    DB.setGroupDiscount('BioLab', 20); DB.setGroupDiscount('biolab', 0);
    const r = await Commands.runExternal('bookings.create', { title: 'Lab', date: '2027-03-01', groupOrg: 'BIOLAB' }, {}, trusted);
    assert.equal(r.ok, false);
    // What the assistant typed is not quoted back (owner's ruling D1); the labs it must choose between are told, in one sentence whatever the reason.
    // (Third review of 1.16.1: the labs are listed in the order of the shown text, capitals folded first and then exactly, so "BioLab" before "biolab"
    // whatever the database holds; the stored order used to decide this tie.)
    assert.equal(r.errors[0].message, 'That lab does not match exactly one lab on the list. Send the exact name of one of: Bio Lab, BioLab, biolab, Core.');
    assert.match(Commands.forPerson(r).errors[0].message, /^"BIOLAB" could be any of "biolab", "BioLab"\./, 'the person reads the whole of it');
  });

  test('the same discount and the same tier: it does not matter which, so the first is used', () => {
    DB.setGroupDiscount('BioLab', 7); DB.setGroupDiscount('biolab', 7);
    const res = book('BIOLAB');
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(lab(res.id), { group_org: Commands.knownLabs().find((l) => l.toLowerCase() === 'biolab'), group_discount_pct: 7 });
  });

  test('the same discount but a different pricing tier is a different bill: refused', () => {
    DB.setGroupDiscount('BioLab', 7); DB.setGroupDiscount('biolab', 7);
    DB.setGroupTier('BioLab', DB.upsertPricingTierByName('External', 40));
    assert.equal(book('BIOLAB').ok, false);
  });

  test('the booking\'s own lab, sent in another case, is that lab (nothing is being chosen)', () => {
    DB.setGroupDiscount('BioLab', 20); DB.setGroupDiscount('biolab', 0);
    const made = book('biolab');
    const res = Commands.run('bookings.update', { id: made.id, groupOrg: 'BIOLAB', title: 'again' }, { actor: 'ui', admin: false, now: NOW });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(lab(made.id), { group_org: 'biolab', group_discount_pct: 0 });
  });

  test('labs that differ by a hidden character are still never picked between, even when they bill the same', () => {
    DB.run("UPDATE people SET organization='Bio‎Lab' WHERE name='P2'");
    const res = book('BIOLAB');
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'invalid-value');
  });
});

/* ------------------------------------------------------------------------------ 6. size limit before cleaning */

describe('6: the size limit is applied before the text is cleaned', () => {
  // 20,002 characters that are ONE character once cleaned: a run of right-to-left overrides becomes a single "_".
  // A limit applied after cleaning would see 1 character and accept it; the old test text kept its length.
  const COLLAPSING = '‮'.repeat(20002);

  test('a collapsing text is refused as too large for the assistant', async () => {
    const r = await Commands.runExternal('bookings.create', { title: 'T', date: '2027-03-01', actions: COLLAPSING }, {}, trusted);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.errors[0].code, 'too-large');
    assert.equal(r.errors[0].field, 'actions');
    assert.equal(r.hiddenCharacters, undefined);
    assert.equal(flags().length, 0);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM meetings').c, 0);
  });

  test('and in a dry run, a list element and a nested value', async () => {
    const dry = await Commands.runExternal('bookings.create', { title: 'T', date: '2027-03-01', actions: COLLAPSING }, { dryRun: true }, trusted);
    assert.equal(dry.errors[0].code, 'too-large');
    const tag = await Commands.runExternal('bookings.create', { title: 'T', date: '2027-03-01', tags: ['ok', COLLAPSING] }, {}, trusted);
    assert.equal(tag.errors[0].code, 'too-large');
    assert.equal(tag.errors[0].field, 'tags[1]');
    const staff = await Commands.runExternal('bookings.price', { staff: [{ id: 1, start: COLLAPSING }] }, {}, trusted);
    assert.equal(staff.errors[0].code, 'too-large');
  });

  test('and for run() with the assistant as the actor', () => {
    const r = Commands.run('bookings.create', { title: 'T', date: '2027-03-01', actions: COLLAPSING }, { actor: 'ai', now: NOW });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.errors[0].code, 'too-large');
    assert.equal(r.hiddenCharacters, undefined);
    assert.equal(flags().length, 0);
  });

  test('a person\'s own dialog is not bounded: the same text is cleaned and flagged', () => {
    const r = Commands.run('bookings.create', { title: 'T', date: '2027-03-01', actions: COLLAPSING }, { actor: 'ui', admin: false, now: NOW });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(DB.row('SELECT actions FROM meetings WHERE id=?', [r.id]).actions, '_');
    assert.deepEqual(r.hiddenCharacters, { count: 20002, fields: ['actions'] });
  });

  test('a text exactly at the limit, made of such characters, is accepted', async () => {
    const r = await Commands.runExternal('bookings.create', { title: 'T', date: '2027-03-01', actions: '‮'.repeat(20000) }, {}, trusted);
    assert.equal(r.ok, true, JSON.stringify(r));
  });
});

/* ------------------------------------------------------------------------------ 7. smaller things */

describe('7c: Samaritan, Mandaic, Adlam and Hanifi Rohingya read right to left', () => {
  const sample = {
    Samaritan: 'ࠀࠁࠂ', Mandaic: 'ࡀࡁࡂ',
    Adlam: '\u{1E900}\u{1E901}\u{1E902}', 'Hanifi Rohingya': '\u{10D00}\u{10D01}\u{10D02}'
  };
  for (const [script, word] of Object.entries(sample)) {
    test(`${script} beside an English word: a mark at the change is kept`, () => {
      const text = `${word} ${RLM}Zeiss`;
      const r = Commands.run('bookings.create', { title: 'T', date: '2027-03-01', actions: text }, { actor: 'ui', admin: false });
      assert.equal(DB.row('SELECT actions FROM meetings WHERE id=?', [r.id]).actions, text);
      assert.equal(r.hiddenCharacters, undefined);
    });
    test(`${script} beside itself: a mark between its letters is not at a change and is flagged`, () => {
      const r = Commands.run('bookings.create', { title: 'T', date: '2027-03-01', actions: `${word} ${RLM}${word}` }, { actor: 'ai', admin: false });   // the strict rule is the assistant's (W-C)
      assert.equal(r.hiddenCharacters.count, 1);
    });
  }
});

describe('7d: a lookup of nothing but invisible characters is no query at all', () => {
  const names = (r) => r.data.items.map((i) => i.id || i.name);
  for (const [command, findAll] of [['people.find', {}], ['instruments.find', {}], ['projects.find', {}], ['grants.find', {}]]) {
    test(`${command}: a query that is only a direction mark (or a mark and a space, or a Braille blank) is the same as leaving it out`, () => {
      const all = Commands.run(command, findAll, { actor: 'ai' });
      assert.equal(all.ok, true, JSON.stringify(all));
      for (const query of [RLM, ' ' + LRM + ' ', BLANK, ALM + ALM, '‫' + RLM + '‬']) {
        const res = Commands.run(command, { query }, { actor: 'ai' });
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.deepEqual(names(res), names(all), JSON.stringify(query));
        assert.equal(res.hiddenCharacters, undefined, 'a lookup is never flagged');
      }
    });
  }

  test('a query with a name in it still finds that name (the marks around it are dropped as before)', () => {
    const res = Commands.run('people.find', { query: RLM + 'alice' + RLM }, { actor: 'ai' });
    assert.ok(res.data.items.some((p) => p.name === 'Alice'), JSON.stringify(res.data));
    assert.ok(res.data.items.length < Commands.run('people.find', {}, { actor: 'ai' }).data.items.length);
  });
});
