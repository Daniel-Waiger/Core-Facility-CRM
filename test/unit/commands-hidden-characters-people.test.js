/* commands-hidden-characters-people.test.js — ruling H1, addendum W-C (a DEFAULT the owner can reverse): the rule
 * depends on WHO sends the text.
 *
 * The strict rule (every position rule of the earlier reviews) defends against the ASSISTANT, whose request may
 * carry planted or covert text. A PERSON at the app pastes ordinary Hebrew, Arabic, Russian and English from Word,
 * the web and chat apps, and the strict rule altered that text and recorded a flag against them. So:
 *   - the assistant (actor 'ai', every request through runExternal): unchanged, strict;
 *   - a person (actor 'ui'): C1 direction marks are kept wherever they stand (a run collapses to one, silently);
 *     C2 a balanced pair of direction embedding / isolate controls round up to 64 characters is dropped silently;
 *     C3 an Arabic number sign before a digit, a joiner after a virama or between Indic letters, a variation
 *     selector after a Han ideograph or a kana, and a Mongolian free variation selector after a Mongolian letter
 *     are kept. Everything else is replaced and flagged for a person exactly as before.
 * C4 (the last block): every h.line / h.clean call in js/commands-<domain>.js names its field for the flag.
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

const ADMIN = { admin: true };
const trusted = { admin: false, approve: async () => true };
const flags = () => DB.rows('SELECT * FROM security_flags ORDER BY id');
const hex = (s) => Array.from(String(s)).map((c) => (c.codePointAt(0) > 0x7E ? 'U+' + c.codePointAt(0).toString(16).toUpperCase() : c)).join(' ');

const LRM = '\u200E'; const RLM = '\u200F'; const ALM = '\u061C';
const ZWJ = '\u200D'; const ZWNJ = '\u200C';
const LRE = '\u202A'; const RLE = '\u202B'; const PDF = '\u202C'; const LRO = '\u202D'; const RLO = '\u202E';
const LRI = '\u2066'; const RLI = '\u2067'; const FSI = '\u2068'; const PDI = '\u2069';

// A command that hands back what it received and remembers it (a result for the assistant carries no text).
let last;
function probe() {
  if (Commands.has('test.echoW')) return;
  Commands.define({
    name: 'test.echoW', title: 'Echo', description: 'Returns its input.',
    input: { type: 'object', properties: { text: { type: 'string' } } },
    run(input) { last = input.text; return { data: input, message: 'Echoed' }; }
  });
}
// What a person's save stores, what it reported, and how many flag rows it wrote.
function asPerson(text) {
  probe();
  const before = flags().length;
  const r = Commands.run('test.echoW', { text }, { actor: 'ui' });
  assert.equal(r.ok, true, JSON.stringify(r));
  return { text: r.data.text, hidden: r.hiddenCharacters || null, rows: flags().length - before, message: r.message };
}
// The same for the assistant, through runExternal.
async function asAssistant(text) {
  probe();
  const before = flags().length;
  const r = await Commands.runExternal('test.echoW', { text }, {}, trusted);
  assert.equal(r.ok, true, JSON.stringify(r));
  return { text: last, hidden: r.hiddenCharacters || null, rows: flags().length - before };
}

/* What a person pastes: Hebrew, Arabic, Russian and English text as Word, the web and chat apps write it. */
const PASTED = {
  'a number then a mark then Hebrew (the review: ל-3\u200F שעות)': `ל-3${RLM} שעות`,
  'a phone number then a mark': `054-1234567${RLM} של דנה`,
  'a date then a mark': `12.3.2026${RLM} בשעה`,
  'a time wrapped in left-to-right marks': `${LRM}10:00${LRM} בחדר`,
  'a room number then a mark': `חדר 2${RLM} קומה 3`,
  'a list number then a mark': `1.${RLM} הזמנה`,
  'a bracketed year and a comma': `(1990)${RLM},`,
  'an Arabic letter mark before digits': `حجز المجهر ${ALM}3 ساعات`,
  'a bracketed Hebrew name then a mark': `(דנה)${RLM} 3`,
  'a price then a mark then a currency sign': `250${RLM} ₪ לשעה`,
  'a citation': `ספר (1990)${RLM}, עמוד 3`,
  'Hebrew with an English brand name and marks as Word writes them': `קראתי את ${RLM}Microsoft${RLM} Word${RLM} ו-${LRM}Zeiss LSM 980${LRM} היום`,
  'Russian with a number and a mark': `Заказ №${LRM}12${LRM} на 3 часа`,
  'an English sentence with a stray mark': `Booked for 3 hours${LRM}, then 2 more`,
  'Arabic with an Arabic number sign': 'السنة \u0600٢٠٢٦ والمبلغ \u0601٥٠٠',
  'Devanagari half-form (ksha)': 'क\u094D\u200Dष',
  'Devanagari with a non-joiner after the virama, at the end of a word': 'क\u094D\u200C',
  'Sinhala (shri)': 'ශ\u0DCA\u200Dර\u0DD3',
  'Malayalam chillu': 'ന\u0D4D\u200D',
  'Bengali half-form': 'ক\u09CD\u200Dষ',
  'a Japanese name with an ideographic variation selector': '葛\u{E0100}城 太郎',
  'a Japanese name with a standardised variant selector': '渡\uFE00辺',
  'Mongolian with a free variation selector': 'ᠠ\u180Bᠨ'
};

describe('a person pastes ordinary text: it is stored as it was typed, with no flag', () => {
  for (const [what, text] of Object.entries(PASTED)) {
    test(what, () => {
      const r = asPerson(text);
      assert.equal(r.text, text, hex(r.text));
      assert.equal(r.hidden, null);
      assert.equal(r.rows, 0, 'no flag row');
      assert.ok(!r.text.includes('_') || text.includes('_'), 'no underscore was put in');
      assert.ok(!/hidden character/.test(r.message), r.message);
    });
  }

  test('through a real dialog command: a booking title, a person\'s name and note, a project title', () => {
    const title = `ל-3${RLM} שעות`;
    const b = Commands.run('bookings.create', { title, date: '2027-03-01', actions: `250${RLM} ₪ לשעה` }, { actor: 'ui' });
    assert.equal(b.ok, true, JSON.stringify(b));
    assert.deepEqual(DB.row('SELECT title, actions FROM meetings WHERE id=?', [b.id]), { title, actions: `250${RLM} ₪ לשעה` });
    const p = Commands.run('people.create', { name: `דנה${RLM} (PI)`, email: 'dana.pi@x.org', note: `054-1234567${RLM} של דנה` }, ADMIN);
    assert.equal(p.ok, true, JSON.stringify(p));
    assert.deepEqual(DB.row('SELECT name, note FROM people WHERE id=?', [p.id]), { name: `דנה${RLM} (PI)`, note: `054-1234567${RLM} של דנה` });
    const j = Commands.run('projects.create', { title: `ספר (1990)${RLM}, עמוד 3`, piId: 1 }, ADMIN);
    assert.equal(j.ok, true, JSON.stringify(j));
    assert.equal(DB.row('SELECT title FROM projects WHERE id=?', [j.id]).title, `ספר (1990)${RLM}, עמוד 3`);
    assert.equal(flags().length, 0);
  });
});

describe('the assistant sends the same text: the strict rule applies exactly as before', () => {
  // What the strict rule makes of each (the position rules of the earlier reviews, unchanged), and what it counts.
  const STRICT = {
    'a number then a mark then Hebrew (the review: ל-3\u200F שעות)': [`ל-3_ שעות`, 1],
    'a phone number then a mark': [`054-1234567_ של דנה`, 1],
    'a date then a mark': [`12.3.2026_ בשעה`, 1],
    'a time wrapped in left-to-right marks': [`${LRM}10:00_ בחדר`, 1],
    'a room number then a mark': [`חדר 2_ קומה 3`, 1],
    'a list number then a mark': [`1._ הזמנה`, 1],
    'a bracketed year and a comma': [`(1990)_,`, 1],
    'an Arabic letter mark before digits': [`حجز المجهر _3 ساعات`, 1],
    'a bracketed Hebrew name then a mark': [`(דנה)_ 3`, 1],
    'a price then a mark then a currency sign': [`250_ ₪ לשעה`, 1],
    'a citation': [`ספר (1990)_, עמוד 3`, 1],
    'Arabic with an Arabic number sign': ['السنة _٢٠٢٦ والمبلغ _٥٠٠', 2],
    'Devanagari half-form (ksha)': ['क\u094D_ष', 1],
    'Sinhala (shri)': ['ශ\u0DCA_ර\u0DD3', 1],
    'Malayalam chillu': ['ന\u0D4D_', 1],
    'a Japanese name with an ideographic variation selector': ['葛_城 太郎', 1],
    'Mongolian with a free variation selector': ['ᠠ_ᠨ', 1]
  };
  for (const [what, [expected, count]] of Object.entries(STRICT)) {
    test(what, async () => {
      const r = await asAssistant(PASTED[what]);
      assert.equal(r.text, expected, hex(r.text));
      assert.equal(r.hidden.count, count);
      assert.equal(r.rows, 1);
    });
  }

  test('a phone number or an address wrapped in isolate or embedding controls in the middle of a sentence is replaced and flagged', async () => {
    for (const [text, expected] of [
      [`Call ${LRI}+972 54 123 4567${PDI} tomorrow`, 'Call _+972 54 123 4567_ tomorrow'],
      [`התקשר ${LRE}+972 54-123-4567${PDF} מחר בבוקר`, 'התקשר _+972 54-123-4567_ מחר בבוקר'],
      [`Mail ${LRE}dana@lab.org${PDF} today`, 'Mail _dana@lab.org_ today']
    ]) {
      const r = await asAssistant(text);
      assert.equal(r.text, expected);
      assert.equal(r.hidden.count, 2);
    }
  });

  test('the same text a person sends is kept and the assistant\'s is not: the rule follows the actor, whatever the command', async () => {
    const text = `ל-3${RLM} שעות`;
    assert.equal(asPerson(text).text, text);
    probe();
    const viaRun = Commands.run('test.echoW', { text }, { actor: 'ai' });
    assert.equal(viaRun.data.text, 'ל-3_ שעות', 'run() with the assistant as the actor is strict too');
    assert.equal(viaRun.hiddenCharacters.count, 1);
    assert.equal((await asAssistant(text)).text, 'ל-3_ שעות');
  });

  test('the covert channel: a message spelled in marks beside the spaces of a sentence stores nothing unflagged for the assistant', async () => {
    const CHOICES = ['', LRM, RLM, ALM];
    const bits = Array.from(new TextEncoder().encode('KEY=42')).flatMap((b) => [b >> 6, (b >> 4) & 3, (b >> 2) & 3, b & 3]);
    let i = 0;
    const spelled = 'Dana Levi booked the confocal for the cell imaging study, with two fixed samples, on Monday.'
      .replace(/[ ,.]/g, (c) => CHOICES[bits[i++] || 0] + c + CHOICES[bits[i++] || 0]);
    const sent = (spelled.match(/[\u200E\u200F\u061C]/g) || []).length;
    assert.ok(sent >= 15);
    const r = await asAssistant(spelled);
    const kept = (r.text.match(/[\u200E\u200F\u061C]/g) || []).length;
    assert.ok(kept <= 2, `${kept} marks kept`);
    assert.equal(r.hidden.count, sent - kept);
    assert.equal(r.rows, 1);
  });

  test('marks between the tags of a booking note are still flagged for the assistant', async () => {
    app.UI.sanitizeHtml = (html) => String(html);       // the real sanitiser needs a browser; the rule only needs the text
    const note = `<p>הוזמן${RLM}<b> </b>${RLM}מיקרוסקופ</p>`;
    const r = await Commands.runExternal('bookings.create', { title: 'x', date: '2027-06-01', note }, {}, trusted);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(DB.row('SELECT note FROM meetings WHERE id=?', [r.id]).note.includes(RLM), false);
    assert.deepEqual(r.hiddenCharacters, { count: 2, fields: ['note'] });
  });
});

describe('C2: a balanced pair of direction controls round a short run is dropped for a person', () => {
  const PAIRS = [[LRE, PDF], [RLE, PDF], [LRI, PDI], [RLI, PDI], [FSI, PDI]];
  for (const [open, close] of PAIRS) {
    test(`U+${open.codePointAt(0).toString(16).toUpperCase()} ... U+${close.codePointAt(0).toString(16).toUpperCase()} in the middle of an English sentence and of a Hebrew one`, () => {
      const a = asPerson(`Call ${open}+972 54 123 4567${close} tomorrow`);
      assert.equal(a.text, 'Call +972 54 123 4567 tomorrow');
      assert.equal(a.hidden, null);
      assert.equal(a.rows, 0);
      const b = asPerson(`התקשר ${open}dana@lab.org${close} מחר`);
      assert.equal(b.text, 'התקשר dana@lab.org מחר');
      assert.equal(b.hidden, null);
    });
  }

  test('several pairs in one value, and a pair at each end with another in the middle', () => {
    assert.equal(asPerson(`${LRI}054-1${PDI} and ${LRI}055-2${PDI} and ${LRI}056-3${PDI}`).text, '054-1 and 055-2 and 056-3');
    assert.equal(asPerson(`${RLE}שלום${PDF} ${LRE}Zeiss${PDF} ${RLE}עולם${PDF}`).text, 'שלום Zeiss עולם');
    assert.equal(asPerson(`${RLI}${LRI}054${PDI}${PDI}`).hidden, null, 'two wrappers at the edge: the edge rule drops them');
  });

  test('marks inside the wrapper are kept (C1), the wrapper is dropped', () => {
    const r = asPerson(`דנה ${LRI}054${LRM}-123${PDI} שלום`);
    assert.equal(r.text, `דנה 054${LRM}-123 שלום`);
    assert.equal(r.hidden, null);
  });

  test('a run of exactly 64 characters is dropped; 65 is not', () => {
    const sixtyFour = 'a'.repeat(64);
    assert.equal(asPerson(`x ${LRI}${sixtyFour}${PDI} y`).text, `x ${sixtyFour} y`);
    const r = asPerson(`x ${LRI}${'a'.repeat(65)}${PDI} y`);
    assert.equal(r.text, `x _${'a'.repeat(65)}_ y`);
    assert.equal(r.hidden.count, 2);
    // Characters, not UTF-16 units: 64 emoji are 64 characters.
    const emoji = '\u{1F600}'.repeat(64);
    assert.equal(asPerson(`x ${LRI}${emoji}${PDI} y`).text, `x ${emoji} y`);
  });

  test('an unbalanced wrapper, a mismatched one and a stray end are replaced and flagged', () => {
    for (const [text, expected, count] of [
      [`a ${LRI} b`, 'a _ b', 1],                                  // an opener with no end
      [`a ${PDI} b`, 'a _ b', 1],                                  // an end with no opener
      [`a ${LRE} b ${PDI} c`, 'a _ b _ c', 2],                     // the end of another kind
      [`a ${LRI} b ${PDF} c`, 'a _ b _ c', 2],
      [`a ${LRI}b${PDI}${PDI} c`, 'a b_ c', 1]                     // one end too many
    ]) {
      const r = asPerson(text);
      assert.equal(r.text, expected, hex(r.text));
      assert.equal(r.hidden.count, count);
      assert.equal(r.rows, 1);
    }
  });

  test('a nested wrapper is not a pair: the outer controls are flagged (the inner pair, being balanced, is dropped)', () => {
    const r = asPerson(`a ${LRE}b ${RLE}c${PDF} d${PDF} e`);
    assert.equal(r.text, 'a _b c d_ e');
    assert.equal(r.hidden.count, 2);
    assert.equal(r.rows, 1);
    const same = asPerson(`a ${LRI}b ${FSI}c${PDI} d${PDI} e`);
    assert.equal(same.text, 'a _b c d_ e');
  });

  test('a wrapper round a run that holds a line break is not a pair', () => {
    const r = asPerson(`a ${LRI}b\nc${PDI} d`);
    assert.equal(r.text, 'a _b\nc_ d');
    assert.equal(r.hidden.count, 2);
  });

  test('every OVERRIDE is replaced and flagged, balanced or not, and a pair of them reorders nothing that is stored', () => {
    for (const text of [`a ${LRO}b${PDF} c`, `a ${RLO}b${PDF} c`, `a ${RLO}evil${PDF}`, `${LRO}x${PDF} and y`]) {
      const r = asPerson(text);
      assert.ok(r.hidden && r.hidden.count >= 1, hex(r.text));
      assert.ok(!/[\u202D\u202E]/.test(r.text), hex(r.text));
      assert.equal(r.rows, 1);
    }
    assert.equal(asPerson(`a ${RLO}b${PDF} c`).text, 'a _b_ c');
  });

  test('up to four controls at each end are still dropped for both actors (an existing rule)', async () => {
    const text = `${RLE}${LRI}${RLI}${FSI}+972 54 123 4567${PDI}${PDI}${PDI}${PDI}`;
    assert.equal(asPerson(text).text, '+972 54 123 4567');
    assert.equal(asPerson(text).hidden, null);
    assert.equal((await asAssistant(text)).text, '+972 54 123 4567');
    // A fifth at an edge is flagged, for a person too.
    const five = asPerson(`${LRE}${LRE}${LRE}${LRE}${LRE}x`);
    assert.equal(five.hidden.count, 1);
  });

  test('a surrogate pair is never made by dropping a wrapper between two lone halves', () => {
    const r = asPerson(`a\uD83D${LRI}\uDE00${PDI}b`);
    assert.ok(r.hidden && r.hidden.count >= 1, hex(r.text));
    assert.ok(!/\u{1F600}/u.test(r.text));
  });
});

describe('C1: direction marks for a person', () => {
  test('a run of marks in a row collapses silently to the first', () => {
    for (const [text, expected] of [
      [`a${RLM}${RLM}${RLM} b`, `a${RLM} b`],
      [`שלום${LRM}${RLM}${ALM} עולם`, `שלום${LRM} עולם`],
      [`${RLM}${RLM}דנה`, `${RLM}דנה`],
      [`דנה${RLM}\u200B${RLM}\u00AD${LRM} x`, `דנה${RLM} x`]       // silent characters between them are dropped first
    ]) {
      const r = asPerson(text);
      assert.equal(r.text, expected, hex(r.text));
      assert.equal(r.hidden, null);
      assert.equal(r.rows, 0);
    }
  });

  test('a value that is ONLY invisible characters and spaces is still replaced and flagged: a name cannot look empty', () => {
    for (const text of [RLM, ` ${LRM} `, `${RLM}${RLM}`, `${ALM}`, '⠀', `${LRI}${PDI}`, `${RLM}\u200B`]) {
      const r = asPerson(text);
      assert.ok(r.text.includes('_'), hex(r.text));
      assert.equal(r.hidden.count >= 1, true);
      assert.equal(r.rows, 1);
    }
    const rows = flags().length;
    const p = Commands.run('people.create', { name: RLM, email: 'mark@x.org' }, ADMIN);
    assert.equal(p.ok, true, JSON.stringify(p));
    assert.equal(DB.row('SELECT name FROM people WHERE id=?', [p.id]).name, '_');
    assert.deepEqual(p.hiddenCharacters, { count: 1, fields: ['name'] });
    assert.equal(flags().length - rows, 1);
  });

  test('a mark next to another hidden character: the mark stays, the other one is replaced and flagged', () => {
    const r = asPerson(`a${RLM}\u2060b`);
    assert.equal(r.text, `a${RLM}_b`);
    assert.equal(r.hidden.count, 1);
  });

  test('a mark in a booking note is kept wherever it stands (a note is HTML, the tags are not text)', () => {
    app.UI.sanitizeHtml = (html) => String(html);       // the real sanitiser needs a browser; the rule only needs the text
    const note = `<p>הוזמן${RLM}<b> </b>${RLM}מיקרוסקופ</p>`;
    const r = Commands.run('bookings.create', { title: 'x', date: '2027-06-01', note }, { actor: 'ui' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.hiddenCharacters, undefined);
    assert.equal(flags().length, 0);
  });
});

describe('C3: still flagged for a person, because they do no job there', () => {
  test('the characters the ruling has always replaced', () => {
    for (const [what, ch] of Object.entries({
      'a tag character': '\u{E0041}', 'the word joiner': '\u2060', 'an invisible operator': '\u2064', 'a NUL': '\u0000', 'a bell': '\u0007',
      'a private-use character': '\uE000', 'the Mongolian vowel separator': '\u180E', 'a Hangul filler': 'ㅤ'
    })) {
      const r = asPerson(`A${ch}B`);
      assert.equal(r.text, 'A_B', what);
      assert.equal(r.hidden.count, 1, what);
      assert.equal(r.rows, 1, what);
    }
  });

  test('a lone surrogate half is replaced and flagged, a proper pair is not', () => {
    assert.equal(asPerson('a\uD800b').text, 'a_b');
    assert.equal(asPerson('a\uDC00b').text, 'a_b');
    assert.equal(asPerson('a\u{1F600}b').hidden, null);
  });

  test('a joiner, a selector or a number sign anywhere but where it does its job', () => {
    for (const [what, text, expected] of [
      ['a joiner between Latin letters', `ab${ZWJ}cd`, 'ab_cd'],
      ['a non-joiner between Hebrew letters', `של${ZWNJ}ום`, 'של_ום'],
      ['a joiner after a Latin letter at the end', `x${ZWJ}`, 'x_'],
      ['a variation selector after a Latin letter', 'a\uFE00b', 'a_b'],
      ['a supplementary selector after a Latin letter', 'a\u{E0100}b', 'a_b'],
      ['two selectors in a row after an ideograph', '葛\u{E0100}\u{E0101}城', '葛_城'],
      ['a selector after a space', '葛 \u{E0100}城', '葛 _城'],
      ['an Arabic number sign before a letter', 'سنة\u0600ا', 'سنة_ا'],
      ['an Arabic number sign at the end', 'سنة\u0600', 'سنة_'],
      ['a Mongolian selector after a Latin letter', 'a\u180Bb', 'a_b'],
      ['a Mongolian selector after a space', 'ᠠ \u180B', 'ᠠ _'],
      ['two Mongolian selectors in a row', 'ᠠ\u180B\u180C', 'ᠠ_'],
      ['a joiner after a Latin letter that stands before a virama text', `a${ZWJ}क\u094Dष`, 'a_क\u094Dष']
    ]) {
      const r = asPerson(text);
      assert.equal(r.text, expected, `${what}: ${hex(r.text)}`);
      assert.ok(r.hidden && r.hidden.count >= 1, what);
    }
  });

  test('a joiner between two Indic letters (not after a virama) is kept, one between an Indic and a Latin letter is not', () => {
    assert.equal(asPerson(`क${ZWJ}ष`).hidden, null);
    assert.equal(asPerson(`क${ZWJ}x`).text, 'क_x');
  });

  test('an emoji sequence is judged as it always was', () => {
    assert.equal(asPerson('\u{1F468}\u200D\u{1F469}\u200D\u{1F467} ❤\uFE0F').hidden, null);
    assert.equal(asPerson('❤\uFE0F\uFE0F').text, '❤_');
  });
});

describe('every other path decides the same way', () => {
  test('h.line, h.clean and h.cleanText re-clean for the actor: a person keeps a mark in text a handler builds, the assistant does not', () => {
    Commands.define({
      name: 'test.built', title: 'Built', description: 'Builds text.',
      input: { type: 'object', properties: { text: { type: 'string' } } },
      run(input, h) {
        return { data: { line: h.line(input.text, 'text'), clean: h.clean(input.text, 'text'), built: h.cleanText(`x${RLM} y`, 'built') }, message: 'ok' };
      }
    });
    const ui = Commands.run('test.built', { text: `a${RLM} b` }, { actor: 'ui' });
    assert.deepEqual(ui.data, { line: `a${RLM} b`, clean: `a${RLM} b`, built: `x${RLM} y` });
    assert.equal(ui.hiddenCharacters, undefined);
    const ai = Commands.run('test.built', { text: 'ab' }, { actor: 'ai' });
    assert.equal(ai.data.built, 'x_ y');
    assert.deepEqual(ai.hiddenCharacters, { count: 1, fields: ['built'] });
  });

  test('text a handler MAKES into a hidden character is still flagged for a person (the second line of defence)', () => {
    Commands.define({
      name: 'test.made', title: 'Made', description: 'Joins halves.',
      input: { type: 'object', properties: { text: { type: 'string' } } },
      run(input, h) { return { data: { line: h.line('\uDB40\n\uDC41', 'title') }, message: 'ok' }; }
    });
    const r = Commands.run('test.made', { text: 'ok' }, { actor: 'ui' });
    assert.equal(r.data.line, '_');
    assert.deepEqual(r.hiddenCharacters, { count: 1, fields: ['title'] });
  });

  test('a lookup is cleaned as gently as ever, for a person and for the assistant alike', () => {
    Commands.run('people.create', { name: 'דנה לוי', email: 'd@x.org' }, ADMIN);
    for (const actor of ['ui', 'ai']) {
      for (const q of [`${RLE}דנה${PDF}`, `${RLM}דנה`, `\uFEFFדנה`, `${RLO}דנה`]) {
        const res = Commands.run('people.find', { query: q }, { actor });
        assert.equal(res.data.items.length, 1, `${actor} ${hex(q)}`);
      }
    }
    assert.equal(flags().length, 0);
  });

  test('a person\'s edit dialog sends back a stored value that holds a flagged character: it is left alone, as before', () => {
    const made = Commands.run('bookings.create', { title: 'T', date: '2027-03-01' }, { actor: 'ui' });
    DB.run('UPDATE meetings SET title=? WHERE id=?', [`Old${RLO}Title`, made.id]);
    const res = Commands.run('bookings.update', { id: made.id, title: `Old${RLO}Title`, actions: 'next' }, { actor: 'ui', now: new Date(2026, 5, 15, 10, 0, 0) });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(DB.row('SELECT title FROM meetings WHERE id=?', [made.id]).title, `Old${RLO}Title`);
    assert.equal(res.hiddenCharacters, undefined);
  });

  test('a kept mark cannot make two names differ: fold ignores it, and the namesake question still fires', () => {
    assert.equal(Commands.fold(`דנה${RLM} לוי`), Commands.fold('דנה לוי'));
    assert.equal(Commands.fold(`Dana${RLM}${LRM} Levi`), Commands.fold('Dana Levi'));
    assert.equal(Commands.foldLoose(`דנה${RLM} לוי`), Commands.foldLoose('דנה לוי'));
    Commands.run('people.create', { name: 'דנה לוי', email: 'd@x.org' }, ADMIN);
    const res = Commands.run('people.create', { name: `דנה${RLM} לוי`, email: 'other@x.org' }, ADMIN);
    assert.equal(res.ok, false);
    assert.equal(res.confirm.code, 'duplicate-name');
    assert.equal(res.hiddenCharacters, undefined, 'and the mark is no reason to flag');
  });

  test('an email wrapped by a chat app is the same email: the duplicate is asked about, no flag', () => {
    Commands.run('people.create', { name: 'Wrapped One', email: 'dana@lab.org' }, ADMIN);
    const res = Commands.run('people.create', { name: 'Wrapped Two', email: `a ${LRE}dana@lab.org${PDF} b`.slice(2, -2) }, ADMIN);
    assert.equal(res.ok, false);
    assert.equal(res.confirm.code, 'duplicate-contact');
    assert.equal(res.hiddenCharacters, undefined);
  });
});

describe('the scan stays linear for a person too', () => {
  test('two million characters of wrappers with no end, of marks, of pairs and of selectors are cleaned in a moment', () => {
    probe();
    const started = Date.now();
    for (const text of [
      `${LRI}${'a'.repeat(62)}`.repeat(30000),
      `${LRI}a`.repeat(1000000),
      `${RLM}`.repeat(2000000) + 'x',
      `${LRI}1${PDI} `.repeat(300000),
      `${LRE}${'a'.repeat(63)}`.repeat(30000) + PDF,
      `葛\u{E0100}`.repeat(500000)
    ]) {
      const r = Commands.run('test.echoW', { text }, { actor: 'ui' });
      assert.equal(r.ok, true);
    }
    assert.ok(Date.now() - started < 20000, `${Date.now() - started} ms`);
  });
});

describe('C4: every h.line and h.clean in a domain file names its field for the security flag', () => {
  const dir = path.join(__dirname, '..', '..', 'js');
  const files = fs.readdirSync(dir).filter((f) => /^commands-.*\.js$/.test(f));

  test('there are domain files to scan', () => {
    assert.ok(files.length >= 6, files.join(', '));
  });

  for (const file of files) {
    test(`${file}: no h.line( or h.clean( without a field name`, () => {
      const src = fs.readFileSync(path.join(dir, file), 'utf8');
      const calls = [];
      for (const word of ['h.line(', 'h.clean(']) {
        let from = 0;
        for (;;) {
          const at = src.indexOf(word, from);
          if (at < 0) break;
          let depth = 0; let i = at + word.length - 1; let comma = false; let quote = null;
          for (; i < src.length; i++) {
            const c = src[i];
            if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
            if (c === '\'' || c === '"' || c === '`') quote = c;
            else if (c === '(' || c === '[' || c === '{') depth++;
            else if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) break; } else if (c === ',' && depth === 1) comma = true;
          }
          calls.push([src.slice(at, i + 1), comma]);
          from = i;
        }
      }
      calls.forEach(([call, named]) => assert.ok(named, `${call} has no field name`));
    });
  }

  test('a people alias of h.line passes the name through (the local helper takes a field)', () => {
    const src = fs.readFileSync(path.join(dir, 'commands-people.js'), 'utf8');
    assert.ok(/const clean = \(x, field\) => h\.line\(x, field\)/.test(src));
    const bare = src.split('\n').filter((l) => /\bclean\(v\.[A-Za-z]+\)/.test(l));
    assert.deepEqual(bare, [], 'every clean(v.x) names x');
  });
});
