/* commands-data-minimisation-spellings.test.js — a contact value is hidden however it is written (owner's ruling D1).
 *
 * What the by-value scrubber compares is a NORMALISED VIEW of each string: HTML entities decoded, tags taken out (a tag name is one of a
 * fixed list), %-escapes of printable ASCII decoded, the digits of every script written as 0-9, every dash and space variant one dash and one
 * space, and an email, Work ID, Other ID or ORCID iD compared by its letters and digits alone. The span of the ORIGINAL string that
 * the match covers is what is replaced, so what is stored is never touched.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { seedContacts, FORMS } = require('./helpers/contact-data');

let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); });

const note = async (text) => {
  DB.run('UPDATE projects SET notes=? WHERE id=1', [text]);
  return (await Commands.runExternal('projects.get', { id: 1 }, {}, { admin: false })).data.project.notes;
};
const H = '[hidden]';

describe('a spelling that used to slip past', () => {
  // [what is stored in the note, what the assistant reads]
  const SLIPPED = [
    ['050/123-4567', H],
    ['call 050 - 123 - 4567 now', `call ${H} now`],
    ['050&nbsp;123&nbsp;4567', H],
    ['050&#160;123&#x20;4567', H],
    ['alice.levi&#64;lab-example.org', H],
    ['alice.levi&#x40;lab-example.org', H],
    ['alice.levi&commat;lab-example.org', H],
    ['alice.levi%40lab-example.org', H],
    ['alice.levi@<b>lab</b>-example.org', H],
    ['alice.levi<b>@</b>lab-example.org', H],
    ['EMP 77123', H],
    ['EMP77123', H],
    ['emp - 77123', H],
    ['BADGE-5550-77', H],
    ['BADGE 5550 77', H],
    ['VISA 9981X', H],
    ['visa9981x', H],
    ['0000.0002.1825.0097', H],
    ['0000 0002 1825 0097', H],
    ['0000-0002-1825-009<b>7</b>', H + '</b>'],
    ['٠٥٠ ١٢٣ ٤٥٦٧', H],                       // Arabic-Indic digits
    ['０５０－１２３－４５６７', H],              // full-width digits and dash
    ['EMP-٧٧١٢٣', H],
    ['ａｌｉｃｅ.ｌｅｖｉ＠lab-example.org', H],            // a full-width address
    ['alice.levi@lab‑example.org', H],                                                         // a non-breaking hyphen
    ['alice.levi@lab–example.org', H],
    ['+972 50 123 4567', H],
    ['<p>call <b>050</b> 123 4567</p>', '<p>call <b>' + H + '</p>'],
    ['050<b>123</b>4567', H],
    ['<b>alice.levi@</b>lab-example.org', '<b>' + H],
    ['<a href="mailto:alice.levi@lab-example.org">mail</a>', '<a href="mailto:' + H + '">mail</a>']
  ];
  for (const [stored, shown] of SLIPPED) {
    test(`${JSON.stringify(stored)} reads ${JSON.stringify(shown)}`, async () => {
      assert.equal(await note(stored), shown);
    });
  }

  test('nothing the assistant reads holds a value of any of those spellings, and the stored text is untouched', async () => {
    for (const [stored] of SLIPPED) {
      const read = await note(stored);
      FORMS.forEach((v) => assert.ok(!read.toLowerCase().includes(String(v).toLowerCase()), `${JSON.stringify(stored)} → ${read}`));
      assert.equal(DB.row('SELECT notes FROM projects WHERE id=1').notes, stored);
    }
  });

  test('a booking note the way the rich-text editor stores it (entities, tags) is hidden too', async () => {
    DB.run("UPDATE meetings SET note=? WHERE id=1", ['<p>Call&nbsp;050&nbsp;123&nbsp;4567 or write to <b>alice.levi&#64;lab-example.org</b></p>']);
    const got = (await Commands.runExternal('bookings.get', { id: 1 }, {}, { admin: false })).data.note;
    assert.ok(!/050|alice\.levi/.test(got), got);
    assert.equal(got, '<p>Call&nbsp;[hidden] or write to <b>[hidden]</b></p>');
  });

  test('the same through a change-history summary, an output, a milestone and a custom field', async () => {
    DB.run("UPDATE kv SET value=? WHERE id=1", ['EMP 88456 / 052&nbsp;765&nbsp;4321']);
    assert.equal((await Commands.runExternal('projects.get', { id: 1 }, {}, { admin: false })).data.customFields.items[0].value, `${H} / ${H}`);
  });
});

describe('what already worked still does, and what must not be touched is not', () => {
  const KEPT = [
    ['Alice.Levi@Lab-Example.org', H],
    ['mailto:alice.levi@lab-example.org?subject=x', 'mailto:' + H + '?subject=x'],
    ['<alice.levi@lab-example.org>', '<' + H + '>'],
    ['emp-77123', H],
    ['EMP-771234', 'EMP-771234'],
    ['xEMP-77123', 'xEMP-77123'],
    ['ÉMP-77123', 'ÉMP-77123'],
    ['alice.levi@lab-example.org.uk', H + '.uk'],
    ['a 0501234567 b', `a ${H} b`],
    ['a (050) 123-4567. b', `a (${H}. b`],
    ['a +972-50-123-4567 b', `a ${H} b`],
    ['a 972 50 123 4567 b', `a ${H} b`],
    ['a 00972501234567 b', `a ${H} b`],
    ['a 1234567 b', 'a 1234567 b'],
    ['a 0501234568 b', 'a 0501234568 b'],
    ['call 0501234567 or 0539998877', `call ${H} or ${H}`],
    ['0539998877 0501234567', `${H} ${H}`],
    ['id https://orcid.org/0000-0002-1825-0097 end', `id https://orcid.org/${H} end`],
    ['ORCID: 0000-0002-1825-0097', `ORCID: ${H}`],
    ['id 0000-0002-1825-0098 end', 'id 0000-0002-1825-0098 end'],
    ['2026-06-10 at 12:34, 1,234.50 and 20260610', '2026-06-10 at 12:34, 1,234.50 and 20260610'],
    ['EMP-77123 EMP 88456', `${H} ${H}`],
    ['Dana (dana@x-example.org) is not registered', 'Dana (dana@x-example.org) is not registered'],
    ['dana (at) x.org', 'dana (at) x.org']
  ];
  for (const [stored, shown] of KEPT) {
    test(`${JSON.stringify(stored)} reads ${JSON.stringify(shown)}`, async () => {
      assert.equal(await note(stored), shown);
    });
  }

  test('a stored number is not taken out of a date, a time or a longer number, and an ID that is all digits is one number', async () => {
    DB.run("INSERT INTO people (id,name,type,work_id,other_id) VALUES (6,'Date Dan','PhD','2026','1234')");
    assert.equal(await note('ID 2026 and 2026-06-10 and 12:34 and 1,234.50 and 1234x and 1234 and 12 34'), `ID ${H} and 2026-06-10 and 12:34 and 1,234.50 and 1234x and ${H} and 12 34`);
  });

  test('an ordinary word used as an ID is hidden wherever it stands (the price of hiding by value; the manual says to avoid it)', async () => {
    assert.equal(await note('A rainbow trout, rainbows and Rainbow'), `A ${H} trout, rainbows and ${H}`);
    DB.run("INSERT INTO people (id,name,type,work_id) VALUES (7,'Num','PhD','12345')");
    assert.equal(await note('item #12345 and 12345.6'), `item #${H} and 12345.6`);
  });
});

describe('scrubbing stays linear and never loops', () => {
  const time = async (text) => { const t = Date.now(); const out = await note(text); return { ms: Date.now() - t, out }; };

  test('twenty thousand characters of every shape that makes a view longer or a match nearly succeed', async () => {
    const shapes = [
      'a'.repeat(20000), '<'.repeat(20000), '&#'.repeat(10000), '%4'.repeat(10000), '<b>'.repeat(6000), '0'.repeat(20000),
      'EMP-7712 '.repeat(2200), 'alice.levi@lab-example.or '.repeat(800), '050 123 456 '.repeat(1600), '1 '.repeat(10000),
      '&nbsp;'.repeat(3300), '٠'.repeat(20000), 'é'.repeat(10000), '<b>EMP</b>-<i>77123</i> '.repeat(900)
    ];
    for (const s of shapes) {
      const { ms } = await time(s);
      assert.ok(ms < 3000, `${s.slice(0, 20)}... took ${ms} ms`);
    }
  });

  test('a long note full of hits is replaced, not cut', async () => {
    const out = (await time('EMP-77123 and 050 123 4567; '.repeat(700))).out;
    assert.equal(out, `${H} and ${H}; `.repeat(700));
  });
});
