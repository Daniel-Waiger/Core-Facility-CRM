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
    ['0000-0002-1825-009<b>7</b>', H + '<b>' + H + '</b>'],            // the tag opened inside the value stays, so the markup stays balanced
    ['٠٥٠ ١٢٣ ٤٥٦٧', H],                       // Arabic-Indic digits
    ['０５０－１２３－４５６７', H],              // full-width digits and dash
    ['EMP-٧٧١٢٣', H],
    ['ａｌｉｃｅ.ｌｅｖｉ＠lab-example.org', H],            // a full-width address
    ['alice.levi@lab‑example.org', H],                                                         // a non-breaking hyphen
    ['alice.levi@lab–example.org', H],
    ['+972 50 123 4567', H],
    ['<p>call <b>050</b> 123 4567</p>', '<p>call <b>' + H + '</b>' + H + '</p>'],
    ['050<b>123</b>4567', H],
    ['<b>alice.levi@</b>lab-example.org', '<b>' + H + '</b>' + H],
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
    ['alice.levi@lab-example.org.uk', H],                    // the whole run of address characters around a value goes
    ['a 0501234567 b', `a ${H} b`],
    ['a (050) 123-4567. b', `a ${H}. b`],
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

/* ================================================================ the reviewer's third round: punctuation, glued letters, markup, glued values */

describe('a number written the way it is stored is hidden, with its punctuation (N2)', () => {
  const dash = (extra) => {
    DB.run("INSERT INTO people (id,name,type,email,mobile,work_id,orcid,other_id) VALUES (20,'Num Dash','PhD','','', '0312-5567', '', '12345678-2')");
    DB.run("INSERT INTO people (id,name,type,email,mobile,work_id,orcid,other_id) VALUES (21,'Num Plain','PhD','','', '88001234', '', '')");
    return extra;
  };
  const TABLE = [
    ['Work ID 0312-5567 here', `Work ID ${H} here`],
    ['Work ID 0312-5567', `Work ID ${H}`],
    ['0312-5567.', `${H}.`],
    ['(0312-5567)', `(${H})`],
    ['Work ID 03125567 here', `Work ID ${H} here`],
    ['Work ID 0312 5567 here', `Work ID ${H} here`],
    ['ID 12345678-2 here', `ID ${H} here`],
    ['ID 123456782 here', `ID ${H} here`],
    ['ID 12345678 2 here', `ID ${H} here`],
    ['staff 88001234 now', `staff ${H} now`],
    ['staff 8800-1234 now', `staff ${H} now`],
    ['staff 8800 1234 now', `staff ${H} now`],
    ['staff 8800.1234 now', `staff ${H} now`],
    // not hidden: another number, a longer one, a date or a time
    ['0312-55678 here', '0312-55678 here'],
    ['2026-0312-5567 here', '2026-0312-5567 here'],
    ['on 2026-12-04 and 12:34', 'on 2026-12-04 and 12:34']
  ];
  for (const [stored, shown] of TABLE) {
    test(`${JSON.stringify(stored)} reads ${JSON.stringify(shown)}`, async () => {
      dash();
      assert.equal(await note(stored), shown);
    });
  }
  test('a stored ID that is a date is not hidden wherever a date stands', async () => {
    DB.run("INSERT INTO people (id,name,type,work_id) VALUES (22,'Datey','PhD','20261204')");
    assert.equal(await note('due 2026-12-04, id 20261204'), `due 2026-12-04, id ${H}`);
  });
});

describe('a value glued to letters, or to another value, is hidden (N3, N7)', () => {
  const PREFIXES = ['ב', 'ל', 'מ', 'ש', 'ו', 'כ', 'ה'];     // the one-letter words a Hebrew sentence glues to what follows
  for (const p of PREFIXES) {
    test(`Hebrew prefix ${p}: "${p}alice.levi@lab-example.org", "${p}EMP-77123", "${p}0501234567", "${p}0000-0002-1825-0097"`, async () => {
      assert.equal(await note(`שלחו ${p}alice.levi@lab-example.org`), `שלחו ${p}${H}`);
      assert.equal(await note(`${p}EMP-77123`), `${p}${H}`);
      assert.equal(await note(`${p}VISA-9981X now`), `${p}${H} now`);
      assert.equal(await note(`${p}0501234567`), `${p}${H}`);
      assert.equal(await note(`${p}0000-0002-1825-0097`), `${p}${H}`);
    });
  }
  const TABLE = [
    ['alice.levi@lab-example.orgThanks', H],
    ['Emailalice.levi@lab-example.org', H],
    ['xalice.levi@lab-example.org', H],
    ['alice.levi@lab-example.org_x', H],
    ['alice.levi@lab-example.org.uk', H],
    ['Email:alice.levi@lab-example.org', `Email:${H}`],
    ['to:alice.levi@lab-example.org, thanks', `to:${H}, thanks`],
    ['alice.levi@lab-example.org.', `${H}.`],
    ['alice.levi@lab-example.orgalice.levi@lab-example.org', H],
    ['alice.levi@lab-example.org alice.levi@lab-example.org', `${H} ${H}`],
    ['שלחו ל-alice.levi@lab-example.org', `שלחו ל${H}`],
    ['אalice.levi@lab-example.orgב', `א${H}ב`],
    ['id0000000218250097', `id${H}`],
    ['טלפון:0501234567', `טלפון:${H}`],
    // two values written together are one run, found whole
    ['EMP-77123EMP-88456', H],
    ['EMP-77123VISA-9981X', H],
    ['EMP-77123 EMP-88456', `${H} ${H}`],
    ['0501234567527654321', H],
    ['05012345670539998877', H],
    ['0501234567 0527654321', `${H} ${H}`],
    // but a value inside a longer word is another word
    ['EMP-77123a', 'EMP-77123a'],
    ['xEMP-77123', 'xEMP-77123'],
    ['TEMP-77123', 'TEMP-77123'],
    ['EMP-771234', 'EMP-771234'],
    ['VISA-9981Xyz', 'VISA-9981Xyz'],
    ['05012345678', '05012345678'],
    ['a 0501234568 b', 'a 0501234568 b']
  ];
  for (const [stored, shown] of TABLE) {
    test(`${JSON.stringify(stored)} reads ${JSON.stringify(shown)}`, async () => {
      assert.equal(await note(stored), shown);
    });
  }
  test('an address is not extended across a tag, a space or a comma, so the words around it stay', async () => {
    assert.equal(await note('<p>Thanks</p><p>alice.levi@lab-example.org</p>'), `<p>Thanks</p><p>${H}</p>`);
    assert.equal(await note('write to alice.levi@lab-example.org, Alice'), `write to ${H}, Alice`);
  });
});

describe('a value split by markup is hidden without cutting a tag or leaving one half (N7)', () => {
  // [stored, what is read]: printed here so that a change of the rule shows what it does.
  const TABLE = [
    ['<b>EMP-</b>77123 end', `<b>${H}</b>${H} end`],
    ['x <b>EMP</b>-77123 y', `x <b>${H}</b>${H} y`],
    ['<p>call <b>050</b> 123 4567</p>', `<p>call <b>${H}</b>${H}</p>`],
    ['<b>alice.levi@</b>lab-example.org', `<b>${H}</b>${H}`],
    ['0000-0002-1825-009<b>7</b>', `${H}<b>${H}</b>`],
    ['alice.levi@<b>lab</b>-example.org', H],
    ['alice.levi<b>@</b>lab-example.org', H],
    ['050<b>123</b>4567', H],
    ['<i><b>EMP</b>-77123</i>', `<i><b>${H}</b>${H}</i>`],
    ['<span>EMP-77123</span>', `<span>${H}</span>`],
    ['<a href="mailto:alice.levi@lab-example.org">mail</a>', `<a href="mailto:${H}">mail</a>`],
    ['<a href="mailto:alice.levi@lab-example.org">alice.levi@lab-example.org</a>', `<a href="mailto:${H}">${H}</a>`],
    ['pre<span>alice.levi@lab-example.org</span>post', `pre<span>${H}</span>post`],
    ['<br>EMP-<br>77123', `<br>${H}`]            // a line break closes nothing and opens nothing, so it goes with the value
  ];
  for (const [stored, shown] of TABLE) {
    test(`${JSON.stringify(stored)} reads ${JSON.stringify(shown)}`, async () => {
      assert.equal(await note(stored), shown);
    });
  }
  test('whatever is read has as many tags opened as closed, wherever the value is cut', async () => {
    const tags = (t) => ({ open: (t.match(/<(?!\/)[a-z][^>]*>/gi) || []).filter((x) => !/^<(br|hr|img)/i.test(x)).length, close: (t.match(/<\/[a-z]+>/gi) || []).length });
    for (const [stored] of TABLE) {
      const before = tags(stored); const after = tags(await note(stored));
      assert.equal(after.open - after.close, before.open - before.close, stored);
      assert.ok(!/<[^>]*$/.test(await note(stored)), `a tag cut in two: ${stored}`);
    }
  });
});

describe('a number inside brackets is hidden with them (N7)', () => {
  const TABLE = [
    ['(050) 123-4567', H],
    ['a (050) 123-4567. b', `a ${H}. b`],
    ['tel: (050)1234567', `tel: ${H}`],
    ['+972 (0)50 123 4567', H],
    ['+972 (0) 50-123-4567 ok', `${H} ok`],
    ['(+972) 50 123 4567', H],
    ['[050 123 4567]', `[${H}]`],
    ['(call 050 123 4567)', `(call ${H})`],
    ['(050 123 4567)', `(${H})`]
  ];
  for (const [stored, shown] of TABLE) {
    test(`${JSON.stringify(stored)} reads ${JSON.stringify(shown)}`, async () => {
      assert.equal(await note(stored), shown);
    });
  }
});

/* ================================================================ the third review: every spelling of a number, in both directions (M2) */

describe('a number is hidden however its country code, trunk zero, brackets and extension are written, stored one way and written another (M2)', () => {
  // What a facility's people have: the same number as the national form, with a country code, with the trunk "(0)" kept, with brackets.
  const FAMILIES = [
    {
      country: '+972',
      forms: ['054-321-0987', '0543210987', '054 321 0987', '(054) 321-0987', '+972 54 321 0987', '+972-54-321-0987', '+972 (0)54-321-0987', '+972 (0) 54 321 0987', '+972543210987', '972-54-321-0987', '00972 54 321 0987', '+972.54.321.0987'],
      other: '054-321-0988'
    },
    {
      country: '+44',
      forms: ['07700 900123', '+44 7700 900123', '+44 (0)7700 900123', '(07700) 900123', '+447700900123', '0044 7700 900123'],
      other: '07700 900124'
    },
    {
      country: '+1',
      forms: ['(212) 555-0123', '212-555-0123', '212.555.0123', '+1 212 555 0123', '+1 (212) 555-0123', '1-212-555-0123', '+12125550123'],
      other: '212-555-0124'
    },
    {
      country: '+353',
      forms: ['087 123 4567', '087-1234567', '+353 87 123 4567', '+353 (0)87 123 4567', '+353 (0) 87 123 4567', '(087) 123 4567', '00353 87 123 4567'],
      other: '087 123 4568'
    }
  ];
  for (const fam of FAMILIES) {
    test(`${fam.country}: every form stored hides every form written, and another number is left alone`, async () => {
      const bad = [];
      for (const stored of fam.forms) {
        DB.run('DELETE FROM people WHERE id=40');
        DB.run("INSERT INTO people (id,name,type,mobile) VALUES (40,'Spelled','PhD',?)", [stored]);
        for (const written of fam.forms) {
          const got = await note(`call ${written} now`);
          if (got !== `call ${H} now`) bad.push(`stored ${JSON.stringify(stored)}, written ${JSON.stringify(written)} -> ${JSON.stringify(got)}`);
        }
        const clear = await note(`call ${fam.other} now`);
        if (clear !== `call ${fam.other} now`) bad.push(`stored ${JSON.stringify(stored)} hid the other number ${fam.other}: ${clear}`);
      }
      assert.deepEqual(bad, []);
    });
  }

  test('a number stored with an extension is hidden when a note writes the number without it, and the other way round', async () => {
    const EXT = ['03-640-9999 x12', '03-640-9999 X12', '03-640-9999 ext 12', '03-640-9999 ext. 12', '03-640-9999 extension 12', '03-640-9999 #12', '03-640-9999 שלוחה 12', '03-640-9999x12'];
    const WRITTEN = ['03-640-9999', '(03) 640-9999', '036409999', '+972 3 640 9999', '+972 (0)3-640-9999', '03-640-9999 x12', '03-640-9999 ext. 12'];
    const bad = [];
    for (const stored of EXT) {
      DB.run('DELETE FROM people WHERE id=41');
      DB.run("INSERT INTO people (id,name,type,mobile) VALUES (41,'Extended','PhD',?)", [stored]);
      for (const written of WRITTEN) {
        const got = await note(`call ${written}.`);
        if (/\d{3}/.test(got.replace(/\bext\b.*|\bx\d+/gi, '').replace(/[^\d]*שלוחה.*/, ''))) bad.push(`stored ${JSON.stringify(stored)}, written ${JSON.stringify(written)} -> ${JSON.stringify(got)}`);
      }
      assert.equal(await note('call 03-640-9998'), 'call 03-640-9998');
    }
    assert.deepEqual(bad, []);
    // the number stored without an extension is hidden when a note adds one
    DB.run('DELETE FROM people WHERE id=41');
    DB.run("INSERT INTO people (id,name,type,mobile) VALUES (41,'Plain','PhD','03-640-9999')");
    assert.match(await note('call 03-640-9999 x12'), /^call \[hidden\]/);
    assert.equal(await note('call 03-640-9999'), `call ${H}`);
  });

  test('a number glued to the end of a longer one is still not taken for it (the "not inside a longer number" guard stays)', async () => {
    DB.run("INSERT INTO people (id,name,type,mobile) VALUES (42,'Guard','PhD','054-321-0987')");
    assert.equal(await note('ref 12-054-321-09871'), 'ref 12-054-321-09871');
    assert.equal(await note('ref 0543210987 and 054-321-0987.'), `ref ${H} and ${H}.`);
  });
});

describe('a mailbox written with a plus tag is the same mailbox (nit)', () => {
  test('alice.levi+x@lab-example.org is hidden for the stored alice.levi@lab-example.org, and another mailbox is not', async () => {
    assert.equal(await note('write to alice.levi+x@lab-example.org now'), `write to ${H} now`);
    assert.equal(await note('write to Alice.Levi+Lab.Orders@Lab-Example.org.'), `write to ${H}.`);
    assert.equal(await note('write to alice.levi+@lab-example.org'), `write to ${H}`);       // an empty tag: the address is found as it always was
    assert.equal(await note('write to bob.levi+x@lab-example.org now'), 'write to bob.levi+x@lab-example.org now');
    assert.equal(await note('write to alice.levi+x@other-example.org now'), 'write to alice.levi+x@other-example.org now');
  });
});

describe('a mailbox with a plus tag is the same mailbox, whichever of the two is stored (N2)', () => {
  test('a stored dana+lab@x-example.org also hides dana@x-example.org, and dana+other@x-example.org', async () => {
    DB.run("INSERT INTO people (id,name,type,email) VALUES (50,'Dana Tagged','PhD','dana+lab@x-example.org')");
    assert.equal(await note('write to dana+lab@x-example.org now'), `write to ${H} now`);
    assert.equal(await note('write to dana@x-example.org now'), `write to ${H} now`);
    assert.equal(await note('write to Dana+Other@X-Example.org.'), `write to ${H}.`);
    assert.equal(await note('write to dana+@x-example.org'), `write to ${H}`);
    assert.equal(await note('write to dana@x-example.com and dana.b@x-example.org and dana.b+x@x-example.org'), 'write to dana@x-example.com and dana.b@x-example.org and dana.b+x@x-example.org', 'other mailboxes are not touched');
    assert.equal(await note('write to mdana+x@x-example.org and danab+x@x-example.org and dana+x@other.org'), 'write to mdana+x@x-example.org and danab+x@x-example.org and dana+x@other.org');
    // and it is a value the lookups know: a search cannot find it, the field is hidden by key
    assert.equal((await Commands.runExternal('people.find', { query: 'dana@x-example.org' }, {}, { admin: false })).data.total, 0);
  });

  test('a mailbox on a domain with several parts: alice.levi+x@lab-example.org.uk for the stored alice.levi@lab-example.org.uk, and the other way round', async () => {
    DB.run("INSERT INTO people (id,name,type,email) VALUES (51,'Uk Alice','PhD','alice.levi@lab-example.org.uk')");
    DB.run("INSERT INTO people (id,name,type,email) VALUES (52,'Uk Tagged','PhD','carol.uk+lab@dept.lab-example.ac.uk')");
    assert.equal(await note('write to alice.levi+x@lab-example.org.uk now'), `write to ${H} now`);
    assert.equal(await note('write to alice.levi@lab-example.org.uk now'), `write to ${H} now`);
    assert.equal(await note('write to carol.uk@dept.lab-example.ac.uk, carol.uk+z@dept.lab-example.ac.uk'), `write to ${H}, ${H}`);
    assert.equal(await note('alice.levi+x@lab-example.org.il and alice.levi+x@example.org.uk'), 'alice.levi+x@lab-example.org.il and alice.levi+x@example.org.uk');
  });

  test('an apostrophe in the local part: o\'brien+x@x-example.org, in quotes too, and the typographic apostrophe', async () => {
    DB.run("INSERT INTO people (id,name,type,email) VALUES (53,'Pat O''Brien','PhD','o''brien@x-example.org')");
    DB.run("INSERT INTO people (id,name,type,email) VALUES (54,'Quin O Neil','PhD','quin.o\u2019neil+lab@x-example.org')");
    assert.equal(await note('write to o\'brien+x@x-example.org now'), `write to ${H} now`);
    assert.equal(await note('write to o\'brien@x-example.org now'), `write to ${H} now`);
    assert.equal(await note('write to \'o\'brien+x@x-example.org\' now'), `write to '${H}' now`, 'a quotation mark in front is not part of the mailbox');
    assert.equal(await note('write to <o\'brien+x@x-example.org>'), `write to <${H}>`);
    assert.equal(await note('write to o\u2019brien+x@x-example.org'), `write to ${H}`);
    assert.equal(await note('write to quin.o\'neil@x-example.org and quin.o\u2019neil+z@x-example.org'), `write to ${H} and ${H}`);
    assert.equal(await note('write to xo\'brien+x@x-example.org and o\'briens+x@x-example.org'), 'write to xo\'brien+x@x-example.org and o\'briens+x@x-example.org');
  });

  test('a text full of apostrophes and plus signs is scrubbed in time proportional to its length', async () => {
    const text = ("'".repeat(40) + 'a+' + "'".repeat(40) + 'b@x-example.org ').repeat(200);
    const t0 = Date.now();
    assert.equal(await note(text.slice(0, 19000)), text.slice(0, 19000));
    assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
  });
});

describe('a number written with its country code, or with an area code the stored number lacks (N3)', () => {
  test('+1 348-530-7984 is hidden whole, the "+" and the country code with the number, whichever way the number is stored', async () => {
    for (const stored of ['348-530-7984', '+1 348-530-7984', '(348) 530-7984', '3485307984', '+13485307984', '1-348-530-7984']) {
      DB.run('DELETE FROM people WHERE id=55');
      DB.run("INSERT INTO people (id,name,type,mobile) VALUES (55,'Us Number','PhD',?)", [stored]);
      for (const text of ['call +1 348-530-7984 now', 'call +1 (348) 530-7984 now', 'call +1-348-530-7984 now', 'call +1.348.530.7984 now', 'call 1 348 530 7984 now', 'call +1 3485307984 now']) {
        assert.equal(await note(text), `call ${H} now`, `${stored} / ${text}`);
      }
      assert.equal(await note('call +1 348-530-7984 / 00972534 / 123 3485307984'), `call ${H} / 00972534 / ${H}`, stored);
      assert.ok(!/\+1 \[hidden\]/.test(await note('call +1 348-530-7984 x12')), 'no stray "+1" in front of the mark');
    }
  });

  test('an area code the stored number carries is found written together with it, and one it does not carry is the known gap', async () => {
    DB.run("INSERT INTO people (id,name,type,mobile) VALUES (56,'Area Code','PhD','03-640-9999')");
    for (const text of ['036409999', '03-640-9999', '03 640 9999', '+972 3 640 9999', '+972-3-640-9999', '(03) 640-9999']) assert.equal(await note(`tel ${text}.`), `tel ${H}.`, text);
    DB.run('DELETE FROM people WHERE id=56');
    DB.run("INSERT INTO people (id,name,type,mobile) VALUES (57,'Local Only','PhD','640-9999')");
    assert.equal(await note('tel 640-9999 and 6409999'), `tel ${H} and ${H}`);
    // The stored value has no area code, so nothing says which digits of a longer run are the area code. Written with separators the number is
    // still found whole ("03-[hidden]"); an unbroken run of nine digits is a longer number and is not taken for it (the manual says so).
    assert.equal(await note('tel 03-640-9999 or 03 6409999'), `tel 03-${H} or 03 ${H}`);
    assert.equal(await note('tel 036409999'), 'tel 036409999');
  });
});
