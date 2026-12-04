/* commands-data-minimisation-echo-big.test.js — the long ways of writing a guess (owner's ruling D1); see commands-data-minimisation-echo.test.js.
 *
 * 1,800 candidates joined by "|", ";", "," or a space in one value, 6,000 candidates in one made-up key, a text over 20,000 characters (refused as too
 * large before anything reads it) and a guess inside a list of 500: at every place of every command, as dry runs and turned-down runs, with and without
 * Admin Mode. These are the shapes that got round every cap and every length limit the earlier fixes put on what a request could carry: the answer to a
 * right guess and to a wrong one must be identical, and hold neither.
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

const BIG = D.SHAPES.filter((s) => !s.cheap);

describe('a right guess and a wrong guess read the same however long the text, the key or the list that carries it', () => {
  test('the shapes are the long ones', () => {
    assert.deepEqual(BIG.map((s) => s.name), [
      '1,800 candidates joined by |', '1,800 candidates joined by ;', '1,800 candidates joined by ,', '1,800 candidates joined by spaces',
      '6,000 candidates in one key', 'over 20,000 characters', 'integers inside a list of 500', 'inside a list of 500'
    ]);
    const text = BIG[0].make(D.GUESSES[1], { trail: [], as: 'string' }).right.value;
    assert.ok(text.length > 15000 && text.length <= 19900, `${text.length}`);
    assert.equal(text.split('|').length, 1800, 'a mobile number is written without its punctuation so that 1,800 of them fit in one value');
  });

  test('every command, every place, every long shape, dry runs and turned-down runs, with and without Admin Mode', async () => {
    const { problems, sent } = await D.walk({ Commands, reseed: () => reseedContacts(DB), shapes: BIG, allKinds: [] });
    assert.ok(sent > 6000, `walked only ${sent} requests`);
    assert.deepEqual(problems.slice(0, 8), [], `${problems.length} problem(s) in ${sent} requests`);
  });

  test('the command\'s own name carries a long guess too', async () => {
    const { problems, sent } = await D.walkNames({ Commands, reseed: () => reseedContacts(DB), shapes: BIG });
    assert.ok(sent >= 60, `${sent}`);
    assert.deepEqual(problems.slice(0, 5), []);
  });

  test('1,800 phone numbers in one call, 6,000 in one key and 700 addresses: the stored one is not found out', async () => {
    const phones = []; for (let i = 0; i < 1800; i++) phones.push('050123' + String(3500 + i).padStart(4, '0'));
    const wrong = phones.slice(); wrong[1067] = '0581234567';
    const price = (list, sep) => Commands.runExternal('bookings.price', { title: 'x', date: '2026-12-20', start: '09:00', end: '10:00', groupOrg: list.join(sep) }, {}, { admin: false });
    for (const sep of ['|', ';', ',', ' ']) assert.deepEqual(await price(phones, sep), await price(wrong, sep), `joined by "${sep}"`);
    const emails = []; for (let i = 0; i < 700; i++) emails.push(['alice', 'bob', 'carol', 'dan', 'a.levi'][i % 5] + i + '@lab-example.org');
    const emailsTrue = emails.slice(); emailsTrue[345] = 'alice.levi@lab-example.org';
    assert.deepEqual(await price(emailsTrue, '|'), await price(emails, '|'));
  });
});
