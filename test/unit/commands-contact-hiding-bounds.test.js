/* commands-contact-hiding-bounds.test.js — two bounds of the contact scrubber (1.16.1, third review, findings 3 and 5).
 *
 *  F3  A stored mailbox written with a "+tag" is found in a note after an apostrophe (') or a typographic one, a space or a quote, at EVERY
 *      local-part length, the longest stored one included: the walk to the apostrophe used to stop one character short, so the longest
 *      mailbox was shown when its local part was 64 characters or more and it was written "'local+tag@domain".
 *  F5  The value matcher costs about the length of the text times the length of the longest stored contact: a stored email of 5,000 "a" and a
 *      200,000-character note of "a" took 17 seconds per lookup. A new email longer than 254 characters (a mobile, Work ID or Other ID longer
 *      than 100) is refused when it is NEW (a stored longer one stays editable), and the matcher's work no longer depends on how long a
 *      stored value is: it is bounded, and a long stored value is still hidden.
 */
'use strict';

const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { seedContacts } = require('./helpers/contact-data');

let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });

const ext = (Commands, name, input, trusted) => Commands.runExternal(name, input, {}, Object.assign({ admin: false }, trusted || {}));
async function noteAsSeen(Commands, DB, text) {
  DB.run('UPDATE projects SET notes=? WHERE id=1', [text]);
  const r = await ext(Commands, 'projects.get', { id: 1 });
  return r.data.project.notes;
}

describe('F3: a +tag mailbox after an apostrophe, at every local-part length', () => {
  test('63, 64, 65 and 300 characters, after \', a typographic quote, a space and a double quote', async () => {
    const { Commands, DB } = shared.reset(); seedContacts(DB);
    for (const L of [6, 63, 64, 65, 120, 300]) {
      const local = 'dana.' + 'k'.repeat(L - 5);
      DB.run('UPDATE people SET email=? WHERE id=4', [local + '@uni-example.org']);
      for (const [open, close] of [["'", "'"], ['‘', '’'], [' ', ' '], ['"', '"'], ['', '']]) {
        const seen = await noteAsSeen(Commands, DB, `see ${open}${local}+lab@uni-example.org${close} thanks`);
        assert.ok(seen.includes('[hidden]'), `local part of ${L}, after ${JSON.stringify(open)}: ${seen.slice(0, 120)}`);
        assert.ok(!seen.includes('uni-example.org'), `the domain is left behind (${L}, ${JSON.stringify(open)}): ${seen.slice(0, 120)}`);
      }
    }
  });
});

describe('F5: the cost of hiding does not grow with the length of a stored value', () => {
  const N = 200000;
  const timed = async (Commands, DB, text) => { const t0 = Date.now(); const seen = await noteAsSeen(Commands, DB, text); return { ms: Date.now() - t0, seen }; };

  test('a stored email of 5,000 characters against a 200,000-character note of the same letter: well under a second', async () => {
    const { Commands, DB } = shared.reset(); seedContacts(DB);
    DB.run('UPDATE people SET email=? WHERE id=4', ['a'.repeat(5000) + '@lab-example.org']);
    const { ms } = await timed(Commands, DB, 'a'.repeat(N));
    assert.ok(ms < 1000, `took ${ms} ms`);
  });

  test('the other shapes that walk the text (a +tag run, apostrophes, a long numeric ID) stay linear too', async () => {
    const { Commands, DB } = shared.reset(); seedContacts(DB);
    DB.run('UPDATE people SET email=?, work_id=? WHERE id=4', ['z'.repeat(5000) + '@lab-example.org', '7'.repeat(3000)]);
    // What this measures: how the time grows, not how long it takes. Each shape is run at a quarter of the size and at the full size; linear
    // work makes the large run about 4 times the small one, and quadratic work about 16 times. The limit is 8 times, with a floor so that
    // two tiny timings cannot flake. (A wall-clock limit failed on a loaded machine.)
    for (const [name, make] of Object.entries({
      plusRun: (n) => 'a+'.repeat(n / 2) + '@lab-example.org',
      apostrophes: (n) => "'a".repeat(n / 2 - 1000) + '+x@lab-example.org ',
      segments: (n) => ("'a".repeat(2499) + '+x@lab-example.org ').repeat(Math.floor(n / 5020)),
      digits: (n) => '7'.repeat(n),
      noPlus: (n) => 'z'.repeat(n)
    })) {
      const best = async (n) => { let b = Infinity; for (let i = 0; i < 3; i++) b = Math.min(b, (await timed(Commands, DB, make(n))).ms); return b; };
      const small = await best(N / 4); const big = await best(N);
      assert.ok(big <= Math.max(8 * small, small + 300), `${name}: ${N / 4} characters took ${small} ms, ${N} took ${big} ms`);
    }
  });

  test('a stored mailbox of 2,550 and of 10,050 characters costs the same against a text full of apostrophes and +tags', async () => {
    const { Commands, DB } = shared.reset(); seedContacts(DB);
    const text = ("'a".repeat(2499) + '+x@lab-example.org ').repeat(20);
    const ms = [];
    for (const L of [2550, 10050]) {
      DB.run('UPDATE people SET email=? WHERE id=4', ['z'.repeat(L) + '@lab-example.org']);
      let b = Infinity; for (let i = 0; i < 3; i++) b = Math.min(b, (await timed(Commands, DB, text)).ms);
      ms.push(b);
    }
    // A four-times longer stored mailbox: work that grew with it would take about 4 times as long; the limit is 2.5 times plus a floor.
    assert.ok(ms[1] <= Math.max(2.5 * ms[0], ms[0] + 150), `2,550: ${ms[0]} ms, 10,050: ${ms[1]} ms`);
  });

  test('a stored email found 1,000 and 4,000 times in one run of address characters costs about the length of the text', async () => {
    const { Commands, DB } = shared.reset(); seedContacts(DB);
    DB.run('UPDATE people SET email=? WHERE id=4', ['dana@lab-example.org']);
    const best = async (n) => { let b = Infinity; let seen; for (let i = 0; i < 3; i++) { const r = await timed(Commands, DB, Array(n).fill('dana@lab-example.org').join('.')); b = Math.min(b, r.ms); seen = r.seen; } return { ms: b, seen }; };
    const small = await best(1000); const big = await best(4000);
    assert.equal(small.seen, '[hidden]');
    assert.equal(big.seen, '[hidden]');
    assert.ok(big.ms <= Math.max(8 * small.ms, small.ms + 300), `1,000 took ${small.ms} ms, 4,000 took ${big.ms} ms`);
  });

  test('stored "a@" repeated 150 times against a note of "a@" repeated 5,000 and 20,000 times: about linear', async () => {
    const { Commands, DB } = shared.reset(); seedContacts(DB);
    DB.run('UPDATE people SET email=? WHERE id=4', ['a@'.repeat(150)]);
    const best = async (n) => { let b = Infinity; for (let i = 0; i < 3; i++) b = Math.min(b, (await timed(Commands, DB, 'a@'.repeat(n))).ms); return b; };
    const small = await best(5000); const big = await best(20000);
    assert.ok(big <= Math.max(8 * small, small + 300), `5,000 took ${small} ms, 20,000 took ${big} ms`);
  });

  describe('a new identifier is bounded: email 254, mobile / Work ID / Other ID 100', () => {
    const LIMITS = { email: 254, mobile: 100, workId: 100, otherId: 100 };
    const value = (field, n) => (field === 'email' ? 'e'.repeat(n - 14) + '@x-example.org' : field === 'mobile' ? '5'.repeat(n) : 'W'.repeat(n));
    const ui = (Commands, name, input, extra) => Commands.run(name, input, Object.assign({ actor: 'ui', admin: true, confirmed: ['duplicate-name', 'duplicate-contact'] }, extra || {}));

    test('people.create refuses one longer than the bound and takes one of exactly the bound', () => {
      for (const [field, max] of Object.entries(LIMITS)) {
        const { Commands } = shared.reset();
        const tooLong = ui(Commands, 'people.create', { name: 'Long One', [field]: value(field, max + 1) });
        assert.equal(tooLong.ok, false, field);
        assert.equal(tooLong.errors[0].code, 'too-long', field);
        assert.equal(tooLong.errors[0].field, field);
        const fits = ui(Commands, 'people.create', { name: 'Fits', [field]: value(field, max) });
        assert.equal(fits.ok, true, `${field}: ${JSON.stringify(fits)}`);
      }
    });

    test('projects.create with a new PI (newPi) is bounded the same way', () => {
      const { Commands } = shared.reset();
      const r = ui(Commands, 'projects.create', { title: 'P', newPi: { firstName: 'New', lastName: 'PI', email: value('email', 255) } });
      assert.equal(r.ok, false);
      assert.equal(r.errors[0].code, 'too-long');
    });

    test('people.update refuses a new long value, but a stored longer one stays editable, unchanged and still hidden', async () => {
      const { Commands, DB } = shared.reset(); seedContacts(DB);
      const longEmail = value('email', 400); const longId = value('workId', 150);
      DB.run('UPDATE people SET email=?, work_id=? WHERE id=4', [longEmail, longId]);
      // changing another field, sending the long values back as the Edit dialog does: fine
      const same = ui(Commands, 'people.update', { id: 4, name: 'Eli Renamed', email: longEmail, workId: longId });
      assert.equal(same.ok, true, JSON.stringify(same));
      assert.deepEqual(DB.row('SELECT email, work_id FROM people WHERE id=4'), { email: longEmail, work_id: longId });
      // a NEW long value is refused
      const other = ui(Commands, 'people.update', { id: 4, email: value('email', 300) });
      assert.equal(other.ok, false);
      assert.equal(other.errors[0].code, 'too-long');
      // and what is stored is hidden
      const seen = await noteAsSeen(Commands, DB, `mail ${longEmail} or id ${longId}`);
      assert.ok(!seen.includes('x-example.org') && !seen.includes('WWWWWWWWWW'), seen.slice(0, 120));
    });

    test('for the assistant with contacts hidden, a right and a wrong guess of an over-long stored value get the same answer (people.update, no Allow)', async () => {
      const { Commands, DB } = shared.reset(); seedContacts(DB);
      const stored = 'x'.repeat(300) + '@lab-example.org';
      const wrong = 'y'.repeat(300) + '@lab-example.org';
      DB.run('UPDATE people SET email=? WHERE id=4', [stored]);
      const trusted = { admin: true, contacts: false, approve: async () => true };
      const right = await Commands.runExternal('people.update', { id: 4, email: stored }, { dryRun: true }, trusted);
      const bad = await Commands.runExternal('people.update', { id: 4, email: wrong }, { dryRun: true }, trusted);
      assert.equal(right.ok, false);
      assert.equal(right.errors[0].code, 'too-long');
      assert.deepEqual(right, bad);
      for (const [field, col, max] of [['mobile', 'mobile', 100], ['workId', 'work_id', 100], ['otherId', 'other_id', 100]]) {
        DB.run(`UPDATE people SET ${col}=? WHERE id=4`, ['5'.repeat(max + 20)]);
        const a = await Commands.runExternal('people.update', { id: 4, [field]: '5'.repeat(max + 20) }, { dryRun: true }, trusted);
        const b = await Commands.runExternal('people.update', { id: 4, [field]: '6'.repeat(max + 20) }, { dryRun: true }, trusted);
        assert.equal(a.ok, false, field);
        assert.deepEqual(a, b, field);
      }
    });

    test('an edit of another field still works for the assistant (the over-long value is not sent) and for a person (it is sent back)', async () => {
      const { Commands, DB } = shared.reset(); seedContacts(DB);
      const stored = 'x'.repeat(300) + '@lab-example.org';
      DB.run('UPDATE people SET email=? WHERE id=4', [stored]);
      const viaAssistant = await Commands.runExternal('people.update', { id: 4, department: 'Optics' }, {}, { admin: true, contacts: false, approve: async () => true });
      assert.equal(viaAssistant.ok, true, JSON.stringify(viaAssistant));
      const person = ui(Commands, 'people.update', { id: 4, name: 'Eli Again', email: stored });
      assert.equal(person.ok, true, JSON.stringify(person));
      assert.equal(DB.row('SELECT email FROM people WHERE id=4').email, stored);
    });

    test('projects.create with a new PI whose email is over-long is refused for the assistant the same whatever it equals', async () => {
      const { Commands, DB } = shared.reset(); seedContacts(DB);
      DB.run('UPDATE people SET email=? WHERE id=4', ['x'.repeat(300) + '@lab-example.org']);
      const trusted = { admin: true, contacts: false, approve: async () => true };
      const ask = (email) => Commands.runExternal('projects.create', { title: 'P', newPi: { firstName: 'New', lastName: 'PI', email } }, { dryRun: true }, trusted);
      const a = await ask('x'.repeat(300) + '@lab-example.org'); const b = await ask('y'.repeat(300) + '@lab-example.org');
      assert.equal(a.ok, false);
      assert.deepEqual(a, b);
    });

    test('for the assistant the refusal is one fixed sentence (no request text)', async () => {
      const { Commands } = shared.reset();
      const r = await Commands.runExternal('people.create', { name: 'Long One', workId: 'W'.repeat(101) }, { dryRun: true }, { admin: true, approve: async () => true });
      assert.equal(r.ok, false);
      assert.equal(r.errors[0].code, 'too-long');
      assert.ok(!JSON.stringify(r).includes('WWWWWWWW'));
    });
  });

  test('a stored value longer than the trie bound is still hidden, wherever it stands in the text', async () => {
    const { Commands, DB } = shared.reset(); seedContacts(DB);
    const longEmail = 'q'.repeat(300) + '@lab-example.org';
    const longId = 'ID-' + '9'.repeat(400);
    DB.run('UPDATE people SET email=?, work_id=? WHERE id=4', [longEmail, longId]);
    const seen = await noteAsSeen(Commands, DB, `write to ${longEmail}, badge ${longId}; again: x${longEmail}y and ${longId.toLowerCase()}`);
    assert.ok(!seen.includes('lab-example.org') && !seen.includes('9999999999'), seen.slice(0, 200));
    assert.ok((seen.match(/\[hidden\]/g) || []).length >= 4, seen.slice(0, 200));
  });
});
