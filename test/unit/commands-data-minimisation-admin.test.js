/* commands-data-minimisation-admin.test.js — a guess cannot be confirmed by a request that needs Admin Mode either (owner's rulings D1 and A2).
 *
 * Until ruling A2 the assistant never had Admin Mode, so the people commands, `projects.create` with a new PI and every other facility-side
 * command were never reached by it. Now they are, and they TAKE contact details as input. The rule is the one the other
 * commands-data-minimisation-*.test.js files defend: while "Let the Assistant See Contact Details" is off, a right guess and a wrong
 * guess of a contact value get the SAME answer, byte for byte, in a dry run, in a run the person turns down, and in a run the person
 * allows, while the PERSON is asked the whole question (a "Possible Duplicate" that quotes the email).
 *
 * The walk in commands-data-minimisation-echo*.test.js sends every command a guess at every place, with and without Admin Mode. This file
 * names the cases the review of A2 asked for: duplicate-contact and namesake questions, `identifier-required`, `invalid-orcid` and
 * "removes the last identifier", for people.create, people.update and projects.create with newPi.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { seedContacts, reseedContacts, GUESSES, ALICE, BEN } = require('./helpers/contact-data');
const D = require('./helpers/differential');

let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); });

const reseed = () => reseedContacts(DB);
const kind = (k) => GUESSES.find((g) => g.kind === k);
const FORMS = D.FORMS;
const leaked = (res) => D.leaks(res);
const hold = (text) => { const t = String(text).toLowerCase(); return FORMS.filter((v) => t.includes(String(v).toLowerCase())); };

/* One request, as a right guess and as a wrong one, in the three ways it can end; the two answers must be identical and hold neither guess.
   `make(value)` builds the request. Returns what the PERSON was asked in the right-guess run (the full text, for the checks that the person
   reads everything). */
async function alike(label, name, make, g) {
  const asked = { right: [], wrong: [] };
  const answers = { right: {}, wrong: {} };
  for (const side of ['right', 'wrong']) {
    const input = make(g[side]);
    reseed();
    answers[side].dry = await Commands.runExternal(name, input, { dryRun: true }, { admin: true });
    reseed();
    answers[side].no = await Commands.runExternal(name, input, {}, { admin: true, approve: async () => false });
    reseed();
    answers[side].yes = await Commands.runExternal(name, input, {}, { admin: true, approve: async (q) => { asked[side].push(q); return true; } });
    reseed();
    // The person's own reading of the dry run is whole; the assistant's is the one compared.
    answers[side].person = Commands.forPerson(await Commands.runExternal(name, input, { dryRun: true }, { admin: true }));
    reseed();
  }
  for (const mode of ['dry', 'no', 'yes']) {
    const a = JSON.stringify(answers.right[mode]); const b = JSON.stringify(answers.wrong[mode]);
    assert.equal(a, b, `${label} (${mode}): a right guess reads differently\n  right: ${a.slice(0, 300)}\n  wrong: ${b.slice(0, 300)}`);
    assert.deepEqual(hold(a), [], `${label} (${mode}): the assistant's answer holds a contact value`);
  }
  return { asked: asked.right, person: answers.right.person, personWrong: answers.wrong.person, answers };
}

describe('people.create: a guess in each of the five identifiers, with Admin Mode granted', () => {
  for (const k of ['email', 'mobile', 'workId', 'orcid', 'otherId']) {
    test(`${k}: the same answer right or wrong; the person is asked the whole "Possible Duplicate" only when it is right`, async () => {
      const g = kind(k);
      const r = await alike(`people.create ${k}`, 'people.create', (v) => ({ name: 'Zed Zeta', [k]: v }), g);
      const codes = (q) => q.map((x) => x.code);
      assert.deepEqual(codes(r.asked), ['admin-decision', 'duplicate-contact'], 'the person is asked about the duplicate');
      const dup = r.asked.find((q) => q.code === 'duplicate-contact');
      assert.match(dup.title, /Possible Duplicate/);
      assert.ok(String(dup.message).toLowerCase().includes('alice levi'.toLowerCase()), 'the person reads who it is');
      assert.ok(Commands.forPerson(r.person).wouldAsk.some((q) => q.code === 'duplicate-contact'), 'the person\'s own view of the dry run has it');
      assert.ok(!(r.answers.right.dry.wouldAsk || []).some((q) => q.code === 'duplicate-contact'), 'the assistant\'s copy does not');
      assert.deepEqual(Commands.forPerson(r.personWrong).wouldAsk.map((q) => q.code), ['admin-decision'], 'a wrong guess is not a duplicate');
    });
  }

  test('identifier-required and invalid-orcid do not depend on whether a guessed value is on record', async () => {
    const none = await alike('people.create without an identifier', 'people.create', (v) => ({ name: v }), kind('word'));
    assert.deepEqual(none.answers.right.dry.errors.map((e) => e.code), ['identifier-required']);
    const orcid = await alike('people.create with a bad ORCID iD', 'people.create', (v) => ({ name: 'Zed Zeta', orcid: v.slice(0, -2) }), kind('orcid'));
    assert.deepEqual(orcid.answers.right.dry.errors.map((e) => e.code), ['invalid-orcid']);
    // The same refusals for an Admin-Mode caller as for a person: a fixed sentence per code.
    assert.equal(none.answers.right.dry.errors[0].message, none.answers.wrong.dry.errors[0].message);
  });

  test('a namesake (the name, not a contact value) is still a question, told as the namesake, with the contact values hidden', async () => {
    const dry = await Commands.runExternal('people.create', { name: 'Ben Carmel', email: 'ben2@x-example.org' }, { dryRun: true }, { admin: true });
    assert.equal(dry.ok, true);
    const name = (dry.wouldAsk || []).find((q) => q.code === 'duplicate-name');
    assert.ok(name, 'the namesake question is told');
    assert.deepEqual(leaked(dry), []);
    const mine = Commands.forPerson(dry);
    assert.ok(mine.wouldAsk.some((q) => q.code === 'duplicate-name' && q.message.includes(BEN.email)), 'the person reads the namesake\'s email');
  });
});

describe('people.update: an edit that takes, or drops, an identifier', () => {
  for (const k of ['email', 'mobile', 'workId', 'orcid', 'otherId']) {
    test(`${k}: giving Eli (no identifier at all) a value that is, or is not, on record reads the same`, async () => {
      const g = kind(k);
      const r = await alike(`people.update ${k}`, 'people.update', (v) => ({ id: 4, [k]: v }), g);
      assert.deepEqual(r.asked.map((q) => q.code), ['admin-decision', 'duplicate-contact']);
      assert.deepEqual(Commands.forPerson(r.personWrong).wouldAsk.map((q) => q.code), ['admin-decision']);
    });
  }

  test('"removes the last identifier" is a refusal about the person, never about a guessed value: it reads the same whether the guess is on record or not', async () => {
    // Person 6 has one identifier, a mobile number; the request blanks it and names a guess in another place.
    const make = (extra) => (v) => Object.assign({ id: 6, mobile: '' }, extra(v));
    const seed6 = () => DB.run("INSERT INTO people (id,name,type,mobile) VALUES (6,'Only Mobile','PhD','050-777 0000')");
    for (const [label, extra, g] of [
      ['a note that is a guess', (v) => ({ note: v }), kind('email')],
      ['a name that is a guess', (v) => ({ name: v }), kind('workId')],
      ['an organisation that is a guess', (v) => ({ organization: v }), kind('mobile')]
    ]) {
      const out = {};
      for (const side of ['right', 'wrong']) {
        reseed(); seed6();
        out[side] = await Commands.runExternal('people.update', make(extra)(g[side]), { dryRun: true }, { admin: true });
        reseed(); seed6();
        out[side + 'No'] = await Commands.runExternal('people.update', make(extra)(g[side]), {}, { admin: true, approve: async () => false });
      }
      assert.deepEqual(out.right.errors.map((e) => e.code), ['identifier-required'], label);
      assert.equal(JSON.stringify(out.right), JSON.stringify(out.wrong), label);
      assert.equal(JSON.stringify(out.rightNo), JSON.stringify(out.wrongNo), label);
    }
    // Giving another identifier in the same edit is allowed, whatever it is: the answer is the same for a stored value and not.
    const swap = {};
    for (const side of ['right', 'wrong']) {
      reseed(); seed6();
      swap[side] = await Commands.runExternal('people.update', { id: 6, mobile: '', email: kind('email')[side] }, { dryRun: true }, { admin: true });
    }
    assert.equal(swap.right.ok, true);
    assert.equal(JSON.stringify(swap.right), JSON.stringify(swap.wrong));
    assert.deepEqual(hold(JSON.stringify(swap.right)), []);
  });

  test('a namesake rename and a taken contact are questions only the person reads in full', async () => {
    DB.run("INSERT INTO people (id,name,type,email) VALUES (7,'Ben Carmel','PhD','other@x-example.org')");
    const dry = await Commands.runExternal('people.update', { id: 7, email: BEN.email }, { dryRun: true }, { admin: true });
    assert.deepEqual((dry.wouldAsk || []).map((q) => q.code), ['admin-decision']);
    assert.deepEqual(Commands.forPerson(dry).wouldAsk.map((q) => q.code), ['admin-decision', 'duplicate-name']);
    const asked = [];
    const done = await Commands.runExternal('people.update', { id: 7, email: BEN.email }, {}, { admin: true, approve: async (q) => { asked.push(q); return true; } });
    assert.equal(done.ok, true);
    assert.ok(asked.some((q) => q.code === 'duplicate-name' && q.message.includes(BEN.email)), 'the person was asked the whole question');
    assert.deepEqual(leaked(done), []);
  });
});

describe('people.update: "unchanged" and "changed" must not read differently (review of 1.16.0, finding 1)', () => {
  const LEGACY = '0000-0002-1825-009';        // 15 characters: a shape an older version stored
  const WRONG_LEGACY = '0000-0005-5555-123';  // the same shape, stored nowhere
  const seedLegacy = () => DB.run("INSERT INTO people (id,name,type,orcid,email) VALUES (8,'Legacy Orc','PhD',?,'legacy.orc@x-example.org')", [LEGACY]);

  test('a guess at a malformed stored ORCID iD is refused like any other malformed one: dry run, turned down, allowed', async () => {
    const out = {};
    for (const side of ['right', 'wrong']) {
      const input = { id: 8, orcid: side === 'right' ? LEGACY : WRONG_LEGACY };
      reseed(); seedLegacy();
      out[side] = {
        dry: await Commands.runExternal('people.update', input, { dryRun: true }, { admin: true }),
        no: await Commands.runExternal('people.update', input, {}, { admin: true, approve: async () => false }),
        yes: await Commands.runExternal('people.update', input, {}, { admin: true, approve: async () => true })
      };
    }
    for (const mode of ['dry', 'no', 'yes']) {
      // A run the person turns down ends at the first question (Admin Mode's), before the refusal is reached: the same for both.
      assert.deepEqual(out.right[mode].errors.map((e) => e.code), [mode === 'no' ? 'declined' : 'invalid-orcid'], mode);
      assert.equal(JSON.stringify(out.right[mode]), JSON.stringify(out.wrong[mode]), `${mode}: the right guess reads differently`);
    }
    assert.equal(DB.row('SELECT orcid FROM people WHERE id=8').orcid, LEGACY, 'nothing was written');
  });

  test('the same row stays editable for the assistant in every other field, and for a person at the app in every field', async () => {
    reseed(); seedLegacy();
    const note = await Commands.runExternal('people.update', { id: 8, note: 'edited' }, { dryRun: true }, { admin: true });
    assert.equal(note.ok, true, 'an edit that does not send the ORCID iD leaves it alone');
    const ui = Commands.run('people.update', { id: 8, orcid: LEGACY, note: 'edited' }, { actor: 'ui', admin: true });
    assert.equal(ui.ok, true, 'a person at the app resending the stored value is not refused');
    assert.equal(DB.row('SELECT orcid FROM people WHERE id=8').orcid, LEGACY);
    reseed(); seedLegacy();
    const allowed = await Commands.runExternal('people.update', { id: 8, orcid: LEGACY }, { dryRun: true }, { admin: true, contacts: true });
    assert.equal(allowed.ok, true, 'with contact details shown, nothing changes for the assistant either');
  });

  for (const k of ['email', 'mobile', 'workId', 'orcid', 'otherId']) {
    test(`${k}: resending what Alice holds reads the same as sending a value she does not hold (dry run, turned down, allowed)`, async () => {
      const g = kind(k);
      const r = await alike(`people.update own ${k}`, 'people.update', (v) => ({ id: 1, [k]: v }), g);
      assert.deepEqual((r.answers.right.dry.wouldAsk || []).map((q) => q.code), ['admin-decision'], 'no question that depends on the guess is told');
      assert.equal(r.answers.right.dry.ok, true);
      assert.equal(JSON.stringify(r.answers.right.dry.hiddenCharacters), JSON.stringify(r.answers.wrong.dry.hiddenCharacters));
    });
  }

  test('a name or a note that is a guess does not change which question is asked, on an edit of a person who has a legacy ORCID iD', async () => {
    for (const g of GUESSES) {
      const out = {};
      for (const side of ['right', 'wrong']) {
        reseed(); seedLegacy();
        out[side] = await Commands.runExternal('people.update', { id: 8, note: g[side] }, { dryRun: true }, { admin: true });
      }
      assert.equal(JSON.stringify(out.right), JSON.stringify(out.wrong), g.kind);
    }
  });
});

describe('people.retire that deletes: what the person is told about the contact details that stop being hidden', () => {
  const SENTENCE = /contact details will no longer be hidden from the assistant where they appear in other text/;
  const seedPlain = () => DB.run("INSERT INTO people (id,name,type,email) VALUES (9,'Plain Pat','PhD','pat.plain@x-example.org')");

  test('only the person reads it, only for the assistant\'s request, and only while contact details are hidden', async () => {
    reseed(); seedPlain();
    const dry = await Commands.runExternal('people.retire', { id: 9 }, { dryRun: true }, { admin: true });
    assert.equal(dry.ok, true);
    assert.ok(!SENTENCE.test(JSON.stringify(dry)), 'the assistant is told one fixed sentence');
    const mine = Commands.forPerson(dry).wouldAsk.find((q) => q.code === 'delete');
    assert.ok(mine && SENTENCE.test(mine.message), 'the person reads it');
    assert.match(mine.message, /Delete permanently\?$/, 'and the question still ends as it did');
    const shown = Commands.forPerson(await Commands.runExternal('people.retire', { id: 9 }, { dryRun: true }, { admin: true, contacts: true })).wouldAsk.find((q) => q.code === 'delete');
    assert.ok(!SENTENCE.test(shown.message), 'with contact details shown nothing is hidden, so nothing is said');
    // A person at the app is asked what they always were.
    const ui = Commands.run('people.retire', { id: 9 }, { actor: 'ui', admin: true, dryRun: true });
    assert.ok(ui.confirm && !SENTENCE.test(ui.confirm.message));
    // A person with no contact detail has nothing to stop hiding.
    DB.run("INSERT INTO people (id,name,type) VALUES (10,'No Contact','PhD')");
    const none = Commands.forPerson(await Commands.runExternal('people.retire', { id: 10 }, { dryRun: true }, { admin: true })).wouldAsk.find((q) => q.code === 'delete');
    assert.ok(none && !SENTENCE.test(none.message));
  });
});

describe('people.retire that deletes: a person whose only contact values are former ones (review of 1.16.0, nit b)', () => {
  test('the person reads the sentence too, because the delete drops the former values as well', async () => {
    reseed();
    DB.run("INSERT INTO people (id,name,type) VALUES (11,'Former Fay','PhD')");
    DB.run('INSERT INTO former_contacts (person_id,kind,value,at) VALUES (11,?,?,?)', ['email', 'fay.old@x-example.org', '2026-01-01T00:00:00Z']);
    const dry = await Commands.runExternal('people.retire', { id: 11 }, { dryRun: true }, { admin: true });
    const q = Commands.forPerson(dry).wouldAsk.find((x) => x.code === 'delete');
    assert.match(q.message, /contact details will no longer be hidden from the assistant/);
    DB.run("INSERT INTO people (id,name,type) VALUES (12,'Nothing Ned','PhD')");
    const none = Commands.forPerson(await Commands.runExternal('people.retire', { id: 12 }, { dryRun: true }, { admin: true })).wouldAsk.find((x) => x.code === 'delete');
    assert.doesNotMatch(none.message, /no longer be hidden/);
  });
});

describe('projects.create with a new PI: the PI is registered in the same step, under the same rules', () => {
  const pi = (extra) => ({ firstName: 'Zed', lastName: 'Zeta' }, Object.assign({ firstName: 'Zed', lastName: 'Zeta' }, extra));
  for (const k of ['email', 'mobile', 'workId', 'orcid', 'otherId']) {
    test(`${k}: a new PI whose ${k} is, or is not, on record reads the same; the person is asked the Possible Duplicate`, async () => {
      const g = kind(k);
      const r = await alike(`projects.create newPi ${k}`, 'projects.create', (v) => ({ title: 'Fresh Project', newPi: pi({ [k]: v }) }), g);
      assert.ok(r.asked.some((q) => q.code === 'duplicate-contact'), 'the person is asked');
      assert.ok(!(r.answers.right.dry.wouldAsk || []).some((q) => q.code === 'duplicate-contact'));
    });
  }

  test('a new PI with no identifier is refused the same way whatever else is in the request; a namesake PI is a question; the title\'s namesake too', async () => {
    const a = await alike('projects.create newPi with no identifier', 'projects.create', (v) => ({ title: v, newPi: { firstName: 'Zed', lastName: 'Zeta' } }), kind('word'));
    assert.deepEqual(a.answers.right.dry.errors.map((e) => e.code), ['identifier-required']);
    const b = await alike('projects.create newPi orcid', 'projects.create', (v) => ({ title: 'Fresh Project', newPi: pi({ orcid: v.slice(0, -3) }) }), kind('orcid'));
    assert.deepEqual(b.answers.right.dry.errors.map((e) => e.code), ['invalid-orcid']);
    const namesake = await Commands.runExternal('projects.create', { title: 'Live', newPi: pi({ email: 'zed@x-example.org' }) }, { dryRun: true }, { admin: true });
    assert.equal(namesake.ok, true);
    assert.ok(namesake.wouldAsk.some((q) => q.code === 'duplicate-name'), 'a project with the same title is asked about');
  });
});

describe('the other facility-side changes: a guess in any text reads the same, with Admin Mode granted', () => {
  test('instruments, grants, training, service entries and projects: a guess as a name or a note, dry run, turned down and allowed', async () => {
    const cases = [
      ['instruments.create', (v) => ({ name: v })], ['instruments.update', (v) => ({ id: 1, note: v })],
      ['grants.create', (v) => ({ name: v })], ['grants.update', (v) => ({ id: 1, note: v })],
      ['serviceEntries.create', (v) => ({ description: v })], ['serviceEntries.update', (v) => ({ id: 1, description: v })],
      ['training.create', (v) => ({ personId: 1, instrumentId: 1, note: v })], ['projects.create', (v) => ({ title: v })],
      ['projects.update', (v) => ({ id: 1, notes: v })], ['bookings.create', (v) => ({ title: v, date: '2027-03-01', manualDiscountPct: 5 })],
      ['people.create', (v) => ({ name: 'Zed Zeta', email: 'zed@x-example.org', note: v })]
    ];
    for (const [name, make] of cases) for (const g of GUESSES) await alike(`${name} ${g.kind}`, name, make, g);
  });
});

/* Review of 1.16.0, B1: the question about a person of the same name. Its wording used to depend on whether an identifier was shared too
   (the description of the namesake, "(Seed Lab, [hidden], [hidden])", against the fixed sentence), so one silent dry run per guess told an assistant
   whether a value it guessed was on record. The assistant's copy is now the fixed sentence in both cases and holds nothing of the namesake. */
describe('a person of the same name: the question reads the same whether or not an identifier is shared (review of 1.16.0, B1)', () => {
  const COL = { email: 'email', mobile: 'mobile', workId: 'work_id', orcid: 'orcid', otherId: 'other_id' };
  // [field, as stored, right guesses (the same value written another way), a wrong guess of the same shape]
  const SHAPES = [
    ['email', 'dana.doe@x-example.org', ['dana.doe@x-example.org', 'DANA.DOE@X-EXAMPLE.ORG'], 'dana.dox@x-example.org'],
    ['mobile', '052-026 1220', ['0520261220', '+972 52-026-1220'], '0520261221'],
    ['workId', 'W-4471 ', ['W-4471', 'w-4471'], 'W-4472'],
    ['orcid', '0000-0002-1825-0097', ['0000-0002-1825-0097', '0000000218250097', 'https://orcid.org/0000-0002-1825-0097/'], '0000-0001-5109-3700'],
    ['orcid', '0000-0002-1825-009x', ['0000-0002-1825-009X'], '0000-0002-1825-008x'],
    ['otherId', 'OX-9911', ['OX-9911', 'ox-9911'], 'OX-9912']
  ];
  const strip = (r) => JSON.stringify(r).replace(/"at":"[^"]*"/g, '');
  const setup = (field, stored, holder) => {
    reseed();
    DB.run("INSERT INTO people (id,name,type,email,is_retired) VALUES (60,'Holder Hal','PhD','hal@x-example.org',?)", [holder === 'retired' ? 1 : 0]);
    if (holder === 'former') DB.run('INSERT INTO former_contacts (person_id,kind,value,at) VALUES (60,?,?,?)', [COL[field], stored, '2026-01-01T00:00:00Z']);
    else DB.run(`UPDATE people SET ${COL[field]}=? WHERE id=60`, [stored]);
    DB.run("INSERT INTO people (id,name,type,email) VALUES (61,'Other Otto','PhD','otto@x-example.org')");
  };
  const SCENARIOS = {
    'people.create (the namesake\'s name)': (f, v) => ['people.create', { name: 'Holder Hal', [f]: v }],
    'people.update (a rename onto the namesake)': (f, v) => ['people.update', { id: 61, name: 'Holder Hal', [f]: v }],
    'projects.create (a new PI with the namesake\'s name)': (f, v) => ['projects.create', { title: 'PP', newPi: { firstName: 'Holder', lastName: 'Hal', [f]: v } }]
  };

  test('current, retired and former holders; five identifiers written several ways; dry run, turned down, allowed: byte for byte the same', async () => {
    let compared = 0;
    for (const [field, stored, rights, wrong] of SHAPES) for (const holder of ['current', 'retired', 'former']) {
      for (const [label, make] of Object.entries(SCENARIOS)) {
        const run = async (value, mode) => {
          setup(field, stored, holder);
          const [name, input] = make(field, value);
          return strip(await Commands.runExternal(name, input, mode === 'dry' ? { dryRun: true } : {}, { admin: true, approve: async () => mode === 'yes' }));
        };
        for (const mode of ['dry', 'no', 'yes']) {
          const w = await run(wrong, mode);
          for (const r of rights) {
            compared += 1;
            assert.equal(await run(r, mode), w, `${label} ${field} ${JSON.stringify(stored)} (${holder}) guess ${JSON.stringify(r)} (${mode}): a right guess reads differently`);
          }
        }
      }
    }
    assert.ok(compared >= 300, `${compared}`);
  });

  test('the assistant is told the one fixed sentence, once, and neither the namesake nor the request\'s name; the person reads the whole question', async () => {
    for (const [label, make] of Object.entries(SCENARIOS)) {
      setup('workId', 'W-4471', 'current');
      const [name, input] = make('workId', 'W-4471');
      const dry = await Commands.runExternal(name, input, { dryRun: true }, { admin: true });
      const asks = (dry.wouldAsk || []).filter((q) => q.code === 'duplicate-name');
      assert.equal(asks.length, 1, label);
      assert.equal(asks[0].message, 'Another record has the same name. A person has to confirm.', label);
      assert.ok(!/Holder|Hal|hal@/i.test(JSON.stringify(dry)), `${label}: nothing of the namesake or of the request's name`);
      const mine = Commands.forPerson(dry).wouldAsk.find((q) => q.code === 'duplicate-name');
      assert.ok(mine && mine.message.includes('Holder Hal') && mine.message.includes('W-4471'), `${label}: the person reads the namesake with its identifiers`);
      assert.match(mine.message, /is the same too/, label);
    }
  });

  test('a person at the app, and an assistant allowed to see contact details, still read the namesake and what is shared', () => {
    setup('workId', 'W-4471', 'current');
    const ui = Commands.run('people.create', { name: 'Holder Hal', workId: 'W-4471' }, { actor: 'ui', admin: true, dryRun: true });
    const q = ui.confirm || (ui.wouldAsk || []).find((x) => x.code === 'duplicate-name');
    assert.ok(q && /W-4471/.test(q.message) && /is the same too/.test(q.message));
  });

  test('the walk: every command that takes a name and identifiers in one request, with the name of a person on record, at every place', async () => {
    const { problems, sent } = await D.walk({
      Commands, reseed, shapes: D.SHAPES.filter((s) => s.cheap), allKinds: ['plain'], namesake: D.withNamesake
    });
    assert.ok(sent > 500, `walked only ${sent} requests`);
    assert.deepEqual(problems.slice(0, 5), [], `${problems.length} problem(s) in ${sent} requests`);
  });
});

/* Review of 1.16.0, S1: "[hidden]" is what an assistant is shown in place of a contact detail. Sent back (a whole people.get record into
   people.update) it would be stored as someone's email, Work ID or Other ID after the person's Allow. */
describe('the text [hidden] is never stored as a contact detail (review of 1.16.0, S1)', () => {
  const FIELDS = ['email', 'mobile', 'workId', 'orcid', 'otherId'];
  const strip2 = (r) => JSON.stringify(r);

  test('people.update and people.create refuse it in each of the five fields, before any question, in a dry run too, whatever is stored', async () => {
    for (const f of FIELDS) for (const v of ['[hidden]', ' [HIDDEN] ', '[Hidden]']) {
      for (const [name, input] of [['people.update', { id: 1, [f]: v }], ['people.create', { name: 'Zed Zeta', email: 'zed@x-example.org', [f]: v }]]) {
        const out = [];
        for (const stored of ['', 'something', '[hidden]']) {
          reseed();
          if (name === 'people.update') DB.run(`UPDATE people SET ${{ email: 'email', mobile: 'mobile', workId: 'work_id', orcid: 'orcid', otherId: 'other_id' }[f]}=? WHERE id=1`, [stored]);
          let asked = 0;
          const dry = await Commands.runExternal(name, input, { dryRun: true }, { admin: true });
          const real = await Commands.runExternal(name, input, {}, { admin: true, approve: async () => { asked += 1; return true; } });
          assert.equal(asked, 0, `${name} ${f}: no question is put to anyone`);
          for (const r of [dry, real]) {
            assert.equal(r.ok, false);
            assert.deepEqual(r.errors.map((e) => [e.code, e.field]), [['hidden-marker', f]], `${name} ${f} ${JSON.stringify(v)}`);
            assert.equal(r.errors[0].message, Commands.ASSISTANT_SAYS.errors['hidden-marker']);
          }
          out.push(strip2(dry));
        }
        assert.equal(new Set(out).size, 1, `${name} ${f}: the answer does not depend on what is stored`);
      }
    }
    assert.equal(DB.rows("SELECT id FROM people WHERE email LIKE '%hidden%' OR mobile LIKE '%hidden%' OR work_id LIKE '%hidden%' OR other_id LIKE '%hidden%'").length, 0, 'nothing was stored');
  });

  test('a new PI is refused the same way; with contact details shown the marker is just as refused; a person at the app is not affected', async () => {
    for (const f of FIELDS) {
      reseed();
      const r = await Commands.runExternal('projects.create', { title: 'Fresh', newPi: { firstName: 'Zed', lastName: 'Zeta', email: 'z@x-example.org', [f]: '[hidden]' } }, { dryRun: true }, { admin: true });
      assert.deepEqual(r.errors.map((e) => [e.code, e.field]), [['hidden-marker', `newPi.${f}`]]);
    }
    reseed();
    const shown = await Commands.runExternal('people.update', { id: 1, email: '[hidden]' }, { dryRun: true }, { admin: true, contacts: true });
    assert.equal(shown.errors[0].code, 'hidden-marker');
    const ui = Commands.run('people.update', { id: 1, email: '[hidden]' }, { actor: 'ui', admin: true });
    assert.equal(ui.ok, true, 'a person typing it is not refused');
  });

  test('leaving the field out, or sending a real value, still works', async () => {
    reseed();
    const ok = await Commands.runExternal('people.update', { id: 1, note: 'x', email: 'alice.new@lab-example.org' }, { dryRun: true }, { admin: true });
    assert.equal(ok.ok, true);
  });
});
