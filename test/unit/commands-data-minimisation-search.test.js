/* commands-data-minimisation-search.test.js — a search cannot find a contact value inside a field that hides it (owner's ruling D1).
 *
 * The way a value used to be read out one character at a time: a location 'Room 1, ask 050 123 4567' is returned as 'Room 1, ask
 * [hidden]', but a search matched the STORED text, so "050 123 4" found it and "050 123 9" did not. While contacts are hidden, every text
 * search and every text comparison of a lookup runs on the text the assistant would be shown (h.shown), never on the stored one.
 *
 * The property, checked for every lookup that takes a text query or a text filter and every field it searches: whatever is asked, the
 * answer is exactly the answer the same question gets when the field holds the text the assistant reads ("Room [hidden]") and nothing
 * else. If the stored text took any part in the matching, some question would be answered differently.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { GUESSES, seedContacts, reseedContacts, ALICE } = require('./helpers/contact-data');

let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); });

const HIDE = { admin: false };
const SHOW = { admin: false, contacts: true };
const ext = (name, input, trusted) => Commands.runExternal(name, input, {}, trusted || HIDE);

// Every question worth asking about `value`: each prefix, each tail, a few middles, and the whole of it with its context.
function probes(value, context) {
  const out = new Set();
  for (let n = 1; n <= value.length; n++) { out.add(value.slice(0, n)); out.add(context + value.slice(0, n)); }
  for (let i = 1; i < value.length; i += 3) out.add(value.slice(i));
  out.add(`${context}${value}`); out.add(value.toUpperCase()); out.add(` ${value} `);
  return [...out];
}

// Each place a lookup searches or compares, as: how to put a text there, what to ask, and what the lookup is.
const PLACES = [
  { lookup: 'instruments.find', where: 'name', set: (v) => DB.run('UPDATE instruments SET name=? WHERE id=1', ['Scope ' + v]), ask: (q) => ({ query: q }) },
  { lookup: 'instruments.find', where: 'modality', set: (v) => DB.run('UPDATE instruments SET kind=? WHERE id=1', ['Kind ' + v]), ask: (q) => ({ query: q }) },
  { lookup: 'instruments.find', where: 'location', set: (v) => DB.run('UPDATE instruments SET location=? WHERE id=1', ['Room 1, ask ' + v]), ask: (q) => ({ query: q }) },
  { lookup: 'instruments.find', where: 'status filter', set: (v) => DB.run('UPDATE instruments SET status=? WHERE id=1', ['Down ' + v]), ask: (q) => ({ status: 'Down ' + q }) },
  { lookup: 'projects.find', where: 'title', set: (v) => DB.run('UPDATE projects SET title=? WHERE id=1', ['Call ' + v]), ask: (q) => ({ query: q }) },
  { lookup: 'projects.find', where: 'code', set: (v) => DB.run('UPDATE projects SET code=? WHERE id=1', ['C ' + v]), ask: (q) => ({ query: q }) },
  { lookup: 'projects.find', where: 'PI name', set: (v) => DB.run('UPDATE people SET name=? WHERE id=1', ['Alice ' + v]), ask: (q) => ({ query: q }) },
  { lookup: 'projects.find', where: 'status filter', set: (v) => DB.run('UPDATE projects SET status=? WHERE id=1', ['Hold ' + v]), ask: (q) => ({ status: 'Hold ' + q }) },
  { lookup: 'grants.find', where: 'name', set: (v) => DB.run('UPDATE grants SET name=? WHERE id=1', ['NIH ' + v]), ask: (q) => ({ query: q }) },
  { lookup: 'grants.find', where: 'number', set: (v) => DB.run('UPDATE grants SET number=? WHERE id=1', ['No. ' + v]), ask: (q) => ({ query: q }) },
  { lookup: 'people.find', where: 'name', set: (v) => DB.run('UPDATE people SET name=? WHERE id=1', ['Alice ' + v]), ask: (q) => ({ query: q }) },
  { lookup: 'people.find', where: 'lab', set: (v) => DB.run('UPDATE people SET organization=? WHERE id=1', ['Lab of ' + v]), ask: (q) => ({ query: q }) },
  { lookup: 'people.find', where: 'lab filter', set: (v) => DB.run('UPDATE people SET organization=? WHERE id=1', ['Lab ' + v]), ask: (q) => ({ organization: 'Lab ' + q }) }
];

describe('a search finds only what the answer would show', () => {
  for (const place of PLACES) {
    test(`${place.lookup}, the ${place.where}: no question about a stored contact value is answered differently from one about "[hidden]"`, async () => {
      const problems = [];
      for (const g of GUESSES) {
        const context = place.where === 'lab' ? 'Lab of ' : place.where === 'location' ? 'Room 1, ask ' : '';
        const qs = probes(g.right, context).concat(probes(g.wrong, context).slice(0, 8));
        // A: the field holds the contact value. B: it holds the text that is shown instead of it.
        const run = async (value) => {
          const out = [];
          for (const q of qs) {
            place.set(value);
            out.push(JSON.stringify(await ext(place.lookup, place.ask(q))));
          }
          return out;
        };
        const a = await run(g.right);
        reseedContacts(DB);
        const b = await run('[hidden]');
        reseedContacts(DB);
        qs.forEach((q, i) => { if (a[i] !== b[i]) problems.push(`[${g.kind}] "${q}": ${a[i].slice(0, 160)} <> ${b[i].slice(0, 160)}`); });
      }
      assert.deepEqual(problems.slice(0, 6), [], `${problems.length} question(s) were answered by the stored text`);
    });
  }

  test('the reviewer\'s probes: "050 123 4" and "050 123 9" are answered alike, and so is an email against a lab', async () => {
    DB.run("UPDATE instruments SET location='Room 1, ask 050 123 4567' WHERE id=1");
    const q = async (text) => (await ext('instruments.find', { query: text })).data.total;
    assert.equal(await q('050 123 4'), 0);
    assert.equal(await q('050 123 9'), 0);
    assert.equal(await q('Room 1'), 1, 'what is not a contact value is still searchable');
    assert.equal((await ext('instruments.find', { query: 'Room 1' })).data.items[0].location, 'Room 1, ask [hidden]');
    DB.run("UPDATE people SET organization='Lab of alice.levi@lab-example.org' WHERE id=1");
    assert.equal((await ext('people.find', { query: 'alice.levi@lab-example.org' })).data.total, 0);
    assert.equal((await ext('people.find', { query: 'Lab of' })).data.items[0].organization, 'Lab of [hidden]');
  });

  test('a query that is itself a contact value matches nothing extra', async () => {
    for (const v of Object.values(ALICE)) {
      for (const lookup of ['people.find', 'instruments.find', 'projects.find', 'grants.find']) {
        const res = await ext(lookup, { query: v });
        assert.equal(res.data.total, 0, `${lookup} "${v}"`);
      }
    }
  });

  test('allowed (trusted.contacts === true): the same searches find the stored text, so the property above can tell', async () => {
    DB.run("UPDATE instruments SET location='Room 1, ask 050 123 4567' WHERE id=1");
    assert.equal((await ext('instruments.find', { query: '050 123 4' }, SHOW)).data.total, 1);
    assert.equal((await ext('instruments.find', { query: '050 123 9' }, SHOW)).data.total, 0);
    assert.equal((await ext('instruments.find', { query: '050 123 4' }, SHOW)).data.items[0].location, 'Room 1, ask 050 123 4567');
  });

  test('a person at the app is never limited: run() searches the stored text', () => {
    DB.run("UPDATE instruments SET location='Room 1, ask 050 123 4567' WHERE id=1");
    assert.equal(Commands.run('instruments.find', { query: '050 123 4' }, {}).data.total, 1);
  });
});
