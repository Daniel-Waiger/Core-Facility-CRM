/* commands-hidden-marker.test.js — review of 1.16.0, S1 (third round): the text an assistant is shown in place of a contact detail,
 * "[hidden]", must not come back inside a change, whatever field it is in. An assistant that echoes "Call Ada on [hidden] before" into a
 * booking's note would otherwise STORE the marker and lose the number it could not see.
 *
 * The rule, in the core (`markerPath` in js/commands.js): for an outside caller while contacts are hidden, a change (not a lookup) whose
 * request holds the marker in ANY string is refused `hidden-marker`, a dry run included, before any question, judged by the request alone.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { seedContacts, reseedContacts } = require('./helpers/contact-data');
const D = require('./helpers/differential');

let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); });

const SENTENCE = 'The text you sent contains [hidden]. Leave a field out to keep what is stored, or ask the person to type the detail.';
const ZW = '​'; const ZWJ = '‍'; const RLM = '‏'; const SHY = '­'; const FULL_L = '［'; const FULL_R = '］';
const VARIANTS = [
  '[hidden]', '[HIDDEN]', '[Hidden]', '[ hidden ]', '[\nhidden\t]', `${FULL_L}hidden${FULL_R}`, `${FULL_L}Hidden ${FULL_R}`,
  `[hid${ZW}den]`, `[hid${ZWJ}den]`, `[${RLM}hidden]`, `[hidden${RLM}]`, `${RLM}[hidden]${RLM}`, `[hid${SHY}den]`, `⁠[hidden]`,
  'Call Ada on [hidden] before', 'x [hidden] y [hidden]',
  // F6: line and paragraph separators, and every named entity for an invisible character, between the letters or round the word
  `[hid\u2028den]`, `[hid\u2029den]`, '[hid\r\nden]', '[hid&shy;den]', '[hid&ZeroWidthSpace;den]', '[hid&zwj;den]', '[hid&zwnj;den]',
  '[hid&lrm;den]', '[hid&rlm;den]', '[hid&NoBreak;den]', '[&nbsp;hidden&nbsp;]', '[hid&SHY;den]',
  // F7: a tag between the letters, also one whose quoted attribute holds ">", and the character references of the brackets
  // The Markdown-escaped form (a chat window that shows "[hidden]" writes it back as \[hidden\]): a backslash before a bracket is dropped
  '\\[hidden\\]', '\\[ hidden \\]', '\\[HIDDEN\\]', 'x \\[hidden\\] y', '\\\\[hidden\\\\]', '\\[hidden]', '[hidden\\]', `\\[hid${ZW}den\\]`, '\\&#91;hidden\\&#93;', '\\[hid<b></b>den\\]',
  '[hid<b></b>den]', '<p>[hidden]</p>', '[hid<b title="a>b">den]', "[hid<i title='x>y'>den]", '&#91;hidden&#93;', '&lbrack;hidden&rbrack;', '&lsqb;hidden&rsqb;', '[hidden&nbsp;]'
];
// What the assistant is never shown, so what it can only have written itself: ordinary text, however it resembles the marker.
const ACCEPTED = ['C:\\hidden', '\\(hidden\\)', 'a\\hidden', '\\{hidden\\}', '(hidden)', '{hidden}', '<hidden>', '【hidden】', '〔hidden〕', 'layer 3 (hidden)', 'a {hidden} gem', '＜hidden＞', '[hidden)', '(hidden]'];

// Each change the assistant is offered, each place a text can stand in it.
function textPlaces() {
  const out = [];
  for (const def of Commands.list({ assistant: true })) {
    if (def.readOnly) continue;
    const base = D.sample(def.inputSchema);
    for (const spot of D.places(def.inputSchema, [], [])) if (spot.as === 'string') out.push({ def, base, spot });
  }
  return out;
}

describe('a change whose request holds [hidden] anywhere is refused hidden-marker, whatever is stored (S1)', () => {
  test('every text place of every change, every variant: refused with the fixed sentence, a dry run and a real run, before any question, nothing written', async () => {
    const all = textPlaces();
    assert.ok(all.length > 100, `only ${all.length} places`);
    let asked = 0;
    const before = JSON.stringify(DB.rows('SELECT COUNT(*) c FROM change_log'));
    for (const { def, base, spot } of all) {
      for (const v of VARIANTS) {
        const input = D.put(base, def.inputSchema, spot, { value: v });
        const label = `${def.name} ${spot.trail.join('.')} ${JSON.stringify(v)}`;
        const answers = [];
        for (const admin of [false, true]) {
          for (const mode of [{ dryRun: true }, {}]) {
            const r = await Commands.runExternal(def.name, input, mode, { admin, approve: async () => { asked += 1; return true; } });
            assert.equal(r.ok, false, label);
            assert.deepEqual(r.errors.map((e) => e.code), ['hidden-marker'], label);
            assert.equal(r.errors[0].message, SENTENCE, label);
            answers.push(JSON.stringify(r));
          }
        }
        assert.equal(new Set(answers.map((a) => a.replace(/"command":"[^"]*"/, ''))).size, 1, `${label}: same answer in every mode`);
      }
    }
    assert.equal(asked, 0, 'no question was put to anyone');
    assert.equal(JSON.stringify(DB.rows('SELECT COUNT(*) c FROM change_log')), before, 'nothing was logged or written');
  });

  test('the answer is the same whatever is stored: the note holds a number, or the marker, or nothing', async () => {
    const seen = new Set();
    for (const stored of ['', 'Call Ada on 050-111 2233 before', '[hidden]', 'Call Ada on [hidden] before']) {
      DB.run('UPDATE meetings SET note=? WHERE id=1', [stored]);
      const r = await Commands.runExternal('bookings.update', { id: 1, note: 'Call Ada on [hidden] before' }, {}, { admin: false, approve: async () => true });
      assert.equal(r.errors[0].code, 'hidden-marker');
      seen.add(JSON.stringify(r));
    }
    assert.equal(seen.size, 1);
    const row = DB.row('SELECT note FROM meetings WHERE id=1');
    assert.equal(row.note, 'Call Ada on [hidden] before', 'the stored note is the one planted last: nothing was written by the refused request');
  });

  test('the field is named, cut to a name the command has; a made-up key is never named', async () => {
    const r = await Commands.runExternal('bookings.update', { id: 1, tags: ['ok', '[hidden]'] }, { dryRun: true }, { admin: false });
    assert.deepEqual(r.errors.map((e) => [e.code, e.field]), [['hidden-marker', 'tags[1]']]);
    const made = await Commands.runExternal('bookings.update', { id: 1, bogusKey: '[hidden]' }, { dryRun: true }, { admin: false });
    assert.equal(made.errors[0].code, 'hidden-marker');
    assert.equal(made.errors[0].field, undefined);
  });

  test('round, curly and angle brackets are the assistant\'s own words, not the marker: accepted in every text place, a dry run and a real run (F7)', async () => {
    const all = textPlaces().filter((p) => p.def.name === 'projects.update' || p.def.name === 'people.update');
    assert.ok(all.length > 20);
    for (const { def, base, spot } of all) {
      for (const v of ACCEPTED) {
        const input = D.put(base, def.inputSchema, spot, { value: v });
        const r = await Commands.runExternal(def.name, input, { dryRun: true }, { admin: true });
        assert.notEqual(r.errors && r.errors[0] && r.errors[0].code, 'hidden-marker', `${def.name} ${spot.trail.join('.')} ${JSON.stringify(v)}`);
      }
    }
    // a whole sentence of ordinary text that contains the word in brackets
    const r = await Commands.runExternal('bookings.update', { id: 1, note: 'Alignment layer 3 (hidden) behind the grid' }, { dryRun: true }, { admin: false });
    assert.equal(r.ok, true, JSON.stringify(r));
  });

  test('text that merely resembles it is not refused', async () => {
    for (const v of ['hidden', 'a hidden gem', '[hid den]', '[hidden', 'hidden]', '[hiddenly]', '[not hidden]', '[]']) {
      const r = await Commands.runExternal('bookings.update', { id: 1, note: v }, { dryRun: true }, { admin: false });
      assert.notEqual(r.errors && r.errors[0] && r.errors[0].code, 'hidden-marker', v);
    }
  });

  test('a lookup is not refused (a query that names the marker finds nothing)', async () => {
    const r = await Commands.runExternal('people.find', { query: '[hidden]' }, {}, { admin: false });
    assert.equal(r.ok, true);
  });

  test('with contact details shown nothing but the contact fields is refused for it; a person at the app is never refused', async () => {
    const shown = await Commands.runExternal('bookings.update', { id: 1, note: 'Call Ada on [hidden] before' }, { dryRun: true }, { admin: false, contacts: true });
    assert.notEqual(shown.errors && shown.errors[0].code, 'hidden-marker', 'contacts shown: the marker never appears, so a note is not refused');
    const ui = Commands.run('bookings.update', { id: 1, note: 'Call Ada on [hidden] before' }, { actor: 'ui', admin: true });
    assert.equal(ui.ok, true, 'a person typing it is not refused');
    assert.equal(DB.row('SELECT note FROM meetings WHERE id=1').note.includes('[hidden]'), true);
  });

  test('a nested text and a long list are looked through; the cost does not grow with a huge value', async () => {
    const r = await Commands.runExternal('projects.create', { title: 'T', newPi: { firstName: 'Zed', lastName: 'Zeta', email: 'z@x-example.org', department: 'x [hidden]' } }, { dryRun: true }, { admin: true });
    assert.equal(r.errors[0].code, 'hidden-marker');
    const t0 = Date.now();
    const big = 'a '.repeat(9900) + '[hidden]';
    const r2 = await Commands.runExternal('bookings.update', { id: 1, note: big }, { dryRun: true }, { admin: false });
    assert.equal(r2.errors[0].code, 'hidden-marker');
    assert.ok(Date.now() - t0 < 2000);
  });
});

describe('looking for the marker costs time in proportion to the text (F2)', () => {
  test('many "<" with no ">" are cut out in linear time: 500 texts of 20,000 characters, and a single text of 19,999 "<"', async () => {
    const heavy = [
      '<a'.repeat(10000), '<'.repeat(19999), '<"'.repeat(9999), '<a "x'.repeat(3999), '<a b=\''.repeat(2999), '&'.repeat(19999), '&#x'.repeat(6666)
    ];
    for (const text of heavy) {
      const t0 = Date.now();
      const r = await Commands.runExternal('bookings.update', { id: 1, tags: Array.from({ length: 500 }, () => text) }, { dryRun: true }, { admin: false });
      const ms = Date.now() - t0;
      assert.notEqual(r.errors && r.errors[0] && r.errors[0].code, 'hidden-marker', 'ordinary text');
      // The quadratic form took about 3.4 s for 5 MB in Chromium and several times that here; the linear one takes well under a second.
      assert.ok(ms < 8000, `${JSON.stringify(text.slice(0, 12))}... took ${ms} ms`);
    }
    const t1 = Date.now();
    const r = await Commands.runExternal('projects.update', { id: 1, notes: '<'.repeat(19999) }, { dryRun: true }, { admin: false });
    assert.notEqual(r.errors && r.errors[0] && r.errors[0].code, 'hidden-marker');
    assert.ok(Date.now() - t1 < 3000, 'one text of 19,999 "<"');
  });

  test('the marker is still found after a long run of "<" and in a tag whose attribute holds ">"', async () => {
    const r = await Commands.runExternal('bookings.update', { id: 1, note: '<'.repeat(5000) + '[hid<b title="a>b">den]' }, { dryRun: true }, { admin: false });
    assert.equal(r.errors[0].code, 'hidden-marker');
  });
});

void reseedContacts;
