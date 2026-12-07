/* commands-hidden-characters-pairs-html.test.js — pairs of direction controls in a booking's HTML note, and a wrapper nested deep
 * (1.16.1, third review, findings 8 and 9).
 *
 * 8   In a note, which is HTML, a pair (U+2066..2069, U+202A..202C) a person's text keeps is a pair inside ONE text node. A pair across a
 *     `<br>`, across `</p><p>` and one straddling a `<b>` were kept unflagged (an opener inside an element and its closer outside, once stored),
 *     while a pair round 60 letters and an empty `<b></b>` was flagged because the tag's characters counted toward the limit of 64. Now a tag
 *     between the two controls replaces and flags the structure as a whole, and an entity counts as the one character it stands for.
 * 9   A wrapper nested five deep (LRI x 5, "a", PDI x 5) was stored as LRI a PDI: after the edge rule cut it to four at each end, the one pair that
 *     was left wrapped the whole value and was kept. The edge rule now runs again on what is left.
 *
 * The note's sanitiser needs a real DOMParser (test/browser/sanitize.spec.js owns that); here it is the identity, which is what the real one
 * returns for the simple forms the note editor makes (<p>, <br>, <b>, <div>, <li>). What a browser test adds: the real sanitiser's output for
 * entity-encoded controls (`&#x2066;` in the raw text becomes the real character only AFTER sanitising, and is then cleaned by h.cleanText).
 */
'use strict';

const { test, describe, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

const NOW = new Date(2026, 5, 15, 10, 0, 0);
const LRI = '⁦'; const PDI = '⁩'; const RLE = '‫'; const PDF = '‬'; const RLO = '‮';
let Commands; let DB; let UI; let shared; let realSanitize; let day;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => {
  const app = shared.reset();
  Commands = app.Commands; DB = app.DB; UI = app.UI; day = 0;
  seedFixture(DB);
  realSanitize = UI.sanitizeHtml;
  UI.sanitizeHtml = (html) => String(html);
});
afterEach(() => { UI.sanitizeHtml = realSanitize; });

const flags = () => DB.rows('SELECT * FROM security_flags ORDER BY id');
// A booking saved with this note, by a person at the app: what was stored and what was flagged.
function save(note) {
  const r = Commands.run('bookings.create', { title: 'Note test', date: `2027-05-${String(10 + (day++)).padStart(2, '0')}`, note }, { actor: 'ui', now: NOW, admin: false });
  assert.equal(r.ok, true, JSON.stringify(r));
  return { note: DB.row('SELECT note FROM meetings WHERE id=?', [r.id]).note, flagged: r.hiddenCharacters ? r.hiddenCharacters.count : 0 };
}
const letters = (n) => 'a'.repeat(n);

describe('a note: a pair is kept inside one text node, and nowhere else', () => {
  test('inside one paragraph, one element, one list item: kept, unflagged, as before', () => {
    for (const note of [
      `<p>call ${LRI}050 123 4567${PDI} now</p>`,
      `<p>שעות ${LRI}10:00 - 12:00${PDI} בבוקר</p>`,
      `<p>x <b>call ${LRI}050 123 4567${PDI}</b> y</p>`,
      `<ul><li>${RLE}abc${PDF}</li></ul>`,
      `<div>${LRI}one${PDI}</div><div>${LRI}two${PDI}</div>`                  // two pairs, each in its own node
    ]) {
      const r = save(note);
      assert.equal(r.note, note, note);
      assert.equal(r.flagged, 0, note);
    }
    assert.equal(flags().length, 0);
  });

  test('across a line break (<br>, </p><p>, <div>, <li>): replaced and flagged as a whole', () => {
    for (const [note, stored] of [
      [`<p>a ${LRI}x<br>y${PDI} b</p>`, '<p>a _x<br>y_ b</p>'],
      [`<p>a ${LRI}x</p><p>y${PDI} b</p>`, '<p>a _x</p><p>y_ b</p>'],
      [`<div>${LRI}x</div><div>y${PDI}</div>`, '<div>_x</div><div>y_</div>'],
      [`<ul><li>${LRI}x</li><li>y${PDI}</li></ul>`, '<ul><li>_x</li><li>y_</li></ul>']
    ]) {
      const r = save(note);
      assert.equal(r.note, stored, note);
      assert.equal(r.flagged, 2, note);
    }
  });

  test('a pair that straddles an element boundary (<b> opens inside it or closes outside it): replaced and flagged', () => {
    for (const [note, stored] of [
      [`<p>${LRI}x <b>y${PDI}</b></p>`, '<p>_x <b>y_</b></p>'],
      [`<p><b>${LRI}x</b> y${PDI}</p>`, '<p><b>_x</b> y_</p>'],
      [`<p>${LRI}<b>x</b>${PDI}</p>`, '<p>_<b>x</b>_</p>']
    ]) {
      const r = save(note);
      assert.equal(r.note, stored, note);
      assert.equal(r.flagged, 2, note);
    }
  });

  test('a pair round sixty letters and an empty <b></b> is treated like any other pair across a tag (flagged), no longer by the tag\'s own characters', () => {
    const r = save(`<p>${LRI}${letters(60)}<b></b>${PDI}</p>`);
    assert.equal(r.note, `<p>_${letters(60)}<b></b>_</p>`);
    assert.equal(r.flagged, 2);
  });

  test('an entity counts as the one character it stands for: 64 characters fit, 65 do not', () => {
    const fits = `<p>${LRI}${letters(62)}&amp;&amp;${PDI}</p>`;            // 62 + 2 entities = 64
    assert.equal(save(fits).note, fits);
    const tooLong = `<p>${LRI}${letters(62)}&amp;&amp;&amp;${PDI}</p>`;      // 65
    const r = save(tooLong);
    assert.equal(r.note, `<p>_${letters(62)}&amp;&amp;&amp;_</p>`);
    assert.equal(r.flagged, 2);
  });

  test('a pair round nothing but a blank entity is dropped like a pair round spaces (no flag)', () => {
    const r = save(`<p>a ${LRI}&nbsp;${PDI} b</p>`);
    assert.equal(r.flagged, 0);
  });

  test('an override inside a pair, a plain "a < b", a tag-looking text without ">" and a literal line break are as before', () => {
    assert.equal(save(`<p>${RLO}x</p>`).flagged, 1);
    const lt = `<p>x ${LRI}a &lt; b${PDI}</p>`;
    assert.equal(save(lt).note, lt);
    const noClose = `a ${LRI}1 < 2 and <b${PDI} c`;                           // "<b" is never closed: not a tag
    assert.equal(save(noClose).flagged, 0);
    assert.equal(save(`a ${LRI}x\ny${PDI} b`).flagged, 2);
  });

  test('the assistant\'s rule is the strict one and is unchanged: every pair in a note is replaced and flagged', async () => {
    const r = await Commands.runExternal('bookings.create', { title: 'A', date: '2027-06-01', note: `<p>a ${LRI}x${PDI} b</p>` }, { dryRun: true }, { admin: false, approve: async () => true });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.hiddenCharacters.count, 2);
  });
});

describe('a wrapper nested deeper than the edge rule cuts (finding 9)', () => {
  const nest = (n, inner) => LRI.repeat(n) + inner + PDI.repeat(n);
  // A person at the app, in a field that is not an identifier (the Lab / Group of a new person).
  let who = 0;
  const stored = (text) => {
    const r = Commands.run('people.create', { name: `Nest Person ${++who}`, email: `nest${who}@lab-example.org`, note: text }, { actor: 'ui', admin: true });
    assert.equal(r.ok, true, JSON.stringify(r));
    return { note: DB.row('SELECT note FROM people WHERE id=?', [r.id]).note, flagged: r.hiddenCharacters ? r.hiddenCharacters.count : 0 };
  };

  test('1, 2, 4, 5 and 6 deep: the whole wrapper goes, with no flag', () => {
    for (const n of [1, 2, 4, 5, 6]) {
      const r = stored(nest(n, 'a'));
      assert.equal(r.note, 'a', `${n} deep`);
      assert.equal(r.flagged, 0, `${n} deep`);
    }
  });

  test('deeper than eight: what the edge rule leaves is replaced and flagged, as before', () => {
    const r = stored(nest(9, 'a'));
    assert.equal(r.flagged, 10);                                             // five controls at each end are left, one is a hidden-character run of its own
    assert.ok(!/[⁦-⁩]/.test(r.note));
  });

  test('a pair that only ENDS the value is not a wrapper and is kept (one edge control, its partner inside)', () => {
    const text = `שלום ${LRI}050 123 4567${PDI}`;
    const r = stored(text);
    assert.equal(r.note, text);
    assert.equal(r.flagged, 0);
  });

  test('a pair inside a sentence next to a wrapper: the wrapper goes, the pair stays', () => {
    const text = nest(5, `call ${LRI}050 123 4567${PDI} now`);
    assert.equal(stored(text).note, `call ${LRI}050 123 4567${PDI} now`);
  });

  test('the assistant: the strict rule is unchanged (a wrapper at the edge is dropped, a pair inside is replaced and flagged)', async () => {
    const r = await Commands.runExternal('people.create', { name: 'Nest Assist', email: 'nest.assist@lab-example.org', note: nest(5, 'a') }, {}, { admin: true, approve: async () => true });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(DB.row('SELECT note FROM people WHERE id=?', [r.id]).note, `${LRI}a${PDI}`.replace(/[⁦⁩]/g, '_'));
  });
});
