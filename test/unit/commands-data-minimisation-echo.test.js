/* commands-data-minimisation-echo.test.js — a guess cannot be confirmed by what the app says back (owner's ruling D1).
 *
 * The rule: while "Let the Assistant See Contact Details" is off, no contact value (email, mobile, Work ID, ORCID iD,
 * Other ID) reaches the assistant, and the assistant cannot CONFIRM a guessed value without a person's Allow.
 *
 * The way a guess used to be confirmed: the app quotes the caller's own text back ("... is not a field of this
 * command", "... is not on the list"), and the by-value scrubber turned a RIGHT guess into "[hidden]" while a wrong one came
 * back as it was. So, for every command the assistant is offered, a right guess and a wrong guess of the same shape are
 * placed in EVERY string position of the input (each text field, each list item, each key the caller makes up, each text
 * under an unknown key, the command's own name) and both are sent as a dry run and as a real run that a person turns down;
 * the two answers must be IDENTICAL, byte for byte, and neither may hold the guess. A command added later is walked too.
 *
 * Booted once, wiped between tests (every database boot keeps its heap for the process).
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { GUESSES, FORMS, seedContacts, reseedContacts } = require('./helpers/contact-data');

let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); });

const reseed = () => reseedContacts(DB);

/* ---------------- an input for every command, and every place a text can stand in it ---------------- */

const sample = (schema) => {
  const types = [].concat(schema.type || []);
  if (schema.enum) return schema.enum[0];
  if (types.includes('string')) return schema.format === 'date' ? '2027-03-01' : schema.format === 'time' ? '10:00' : 'x';
  if (types.includes('integer') || types.includes('number')) return Math.max(1, schema.minimum || 0);
  if (types.includes('boolean')) return false;
  if (types.includes('array')) return schema.minItems ? [sample(schema.items || {})] : [];
  if (types.includes('object')) return Object.fromEntries((schema.required || []).map((k) => [k, sample((schema.properties || {})[k] || {})]));
  return null;
};
const baseFor = (def) => sample(def.inputSchema);

// Every place in an input where a caller's text can stand: a text field, a text in a list, a made-up key (at every object).
function places(schema, trail, out) {
  const types = [].concat(schema.type || []);
  if (types.includes('string')) out.push({ trail, as: 'value' });
  if (types.includes('object')) {
    out.push({ trail, as: 'key' });
    Object.entries(schema.properties || {}).forEach(([k, v]) => places(v, trail.concat(k), out));
  }
  if (types.includes('array') && schema.items) places(schema.items, trail.concat(0), out);
  return out;
}

function put(base, schema, trail, as, text) {
  const root = JSON.parse(JSON.stringify(base));
  let node = root; let at = schema;
  for (let i = 0; i < trail.length; i++) {
    const k = trail[i];
    at = typeof k === 'number' ? (at.items || {}) : ((at.properties || {})[k] || {});
    const last = i === trail.length - 1;
    if (last && as === 'value') { node[k] = text; return root; }
    if (node[k] == null) node[k] = sample(at);
    if (Array.isArray(node[k]) && !node[k].length) node[k] = [sample(at.items || {})];
    node = node[k];
  }
  node[text] = 1;     // a key the command does not have
  return root;
}

const where = (t) => (t.trail.length ? t.trail.join('.') : 'the input') + (t.as === 'key' ? ' (a made-up key)' : '');

const leaks = (res, guess) => {
  const text = JSON.stringify(res).toLowerCase();
  return FORMS.concat([guess]).filter((v) => text.includes(String(v).toLowerCase()));
};

// One request, run for real and turned down, or a dry run.
const send = async (name, input, mode) => {
  const request = mode.dry ? { dryRun: true } : {};
  const res = await Commands.runExternal(name, input, request, { admin: mode.admin, approve: async () => false });
  if (res.ok && !mode.dry) reseed();        // it asked nothing and so it was done: put the data back for the next one
  return res;
};

const MODES = [{ dry: true, admin: false }, { dry: false, admin: false }, { dry: true, admin: true }, { dry: false, admin: true }];

describe('a right guess and a wrong guess read the same, in every string position of every command', () => {
  const names = () => Commands.list({ assistant: true }).map((c) => c.name);

  test('there are commands to walk (a rename of the walker\'s source cannot turn this into an empty loop)', () => {
    assert.ok(names().length >= 55, `only ${names().length} commands`);
  });

  test('every command, every place, every kind of guess, dry runs and turned-down runs, with and without Admin Mode', async () => {
    const problems = [];
    let walked = 0;
    for (const def of Commands.list({ assistant: true })) {
      const base = baseFor(def);
      const spots = places(def.inputSchema, [], []);
      for (const spot of spots) {
        for (const g of GUESSES) {
          for (const mode of MODES) {
            if (mode.admin && !/^(people|instruments|training|grants|serviceEntries|projects)\./.test(def.name)) continue;
            const a = await send(def.name, put(base, def.inputSchema, spot.trail, spot.as, g.right), mode);
            const b = await send(def.name, put(base, def.inputSchema, spot.trail, spot.as, g.wrong), mode);
            walked += 1;
            const label = `${def.name} ${where(spot)} [${g.kind}] ${mode.dry ? 'dry run' : 'real run'}${mode.admin ? ' with Admin Mode' : ''}`;
            if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(`${label}: a right guess reads differently\n    right: ${JSON.stringify(a).slice(0, 300)}\n    wrong: ${JSON.stringify(b).slice(0, 300)}`);
            const l = leaks(a, g.right);
            if (l.length) problems.push(`${label}: the answer holds ${JSON.stringify(l)}`);
            if (JSON.stringify(b).toLowerCase().includes(g.wrong.toLowerCase())) problems.push(`${label}: the wrong guess is echoed whole`);
          }
        }
      }
    }
    assert.ok(walked > 2000, `walked only ${walked} requests`);
    assert.deepEqual(problems.slice(0, 12), [], `${problems.length} problem(s) in ${walked} requests`);
  });

  test('the command\'s own name is a place too: an unknown command named by a guess answers the same whether it was right or not', async () => {
    for (const g of GUESSES) {
      const a = await Commands.runExternal(`x.${g.right}`, {}, {}, { admin: false });
      const b = await Commands.runExternal(`x.${g.wrong}`, {}, {}, { admin: false });
      assert.deepEqual(a, b, g.kind);
      assert.equal(a.ok, false);
      assert.equal(a.errors[0].code, 'unknown-command');
      assert.deepEqual(leaks(a, g.right), []);
    }
  });

  test('a made-up key that is one of a thousand candidate phone numbers does not say which one is stored', async () => {
    const guess = {};
    for (let i = 0; i < 1000; i++) guess[`050-${String(100 + i).padStart(3, '0')} ${String(4000 + (i % 7000)).padStart(4, '0')}`] = 1;
    const withTruth = Object.assign({}, guess, { '050-123 4567': 1 });
    const without = Object.assign({}, guess, { '050-123 4568': 1 });
    const a = await Commands.runExternal('facility.now', withTruth, {}, { admin: false });
    const b = await Commands.runExternal('facility.now', without, {}, { admin: false });
    assert.deepEqual(a, b, 'the true number among a thousand reads like a wrong one');
    assert.equal(a.errors.length, 1001);
    assert.deepEqual(leaks(a, '050-123 4567'), []);
    // The same through the field of a command that takes text.
    const lab = (n) => Commands.runExternal('bookings.create', { title: 'x', date: '2027-03-01', groupOrg: n }, { dryRun: true }, { admin: false });
    assert.deepEqual(await lab('050-123 4567'), await lab('050-123 4568'));
  });

  test('the reviewer\'s probes: a right guess no longer comes back as "[hidden]" and a wrong one as itself', async () => {
    const key = (k) => Commands.runExternal('facility.now', { [k]: 1 }, {}, { admin: false });
    const right = await key('alice.levi@lab-example.org');
    const wrong = await key('bob.nobody@lab-example.org');
    assert.deepEqual(right, wrong);
    assert.equal(right.errors[0].message, '"[text you sent]" is not a field of this command. It takes no fields.');
    const withFields = await Commands.runExternal('people.get', { id: 1, 'bob@x.org': 1 }, {}, { admin: false });
    assert.equal(withFields.errors[0].message, '"[text you sent]" is not a field of this command. Its fields are: id.', 'what the real fields are is said instead');
    const tag = (t) => Commands.runExternal('bookings.create', { title: 'x', date: '2027-03-01', tags: [t] }, { dryRun: true }, { admin: false });
    const a = await tag('rainbow'); const b = await tag('sunrise');
    assert.deepEqual(a, b);
    assert.match(a.message, /The new tag "\[text you sent\]" is a one-off tag/);
    assert.deepEqual(a.data.oneOffTags, ['[text you sent]']);
    const cmd = (c) => Commands.runExternal('changes.list', { command: c }, {}, { admin: false });
    assert.deepEqual(await cmd('rainbow'), await cmd('sunrise'));
    const lab = (n) => Commands.runExternal('bookings.create', { title: 'x', date: '2027-03-01', groupOrg: n }, { dryRun: true }, { admin: false });
    assert.deepEqual(await lab('EMP-77123'), await lab('EMP-55009'));
  });

  test('the person still reads the whole wording: forPerson of the same answer quotes the text', async () => {
    const res = await Commands.runExternal('bookings.create', { title: 'x', date: '2027-03-01', groupOrg: 'Unknown Lab' }, { dryRun: true }, { admin: false });
    assert.match(res.errors[0].message, /^"\[text you sent\]" is not on the Group \/ Lab list\./);
    assert.match(Commands.forPerson(res).errors[0].message, /^"Unknown Lab" is not on the Group \/ Lab list\./);
  });

  test('what a lookup shows from the database is not an echo and keeps its words: a title that holds the search text is still shown', async () => {
    const res = await Commands.runExternal('projects.find', { query: 'Live' }, {}, { admin: false });
    assert.equal(res.data.items[0].title, 'Live');
    const grants = await Commands.runExternal('grants.find', { query: 'NIH' }, {}, { admin: false });
    assert.equal(grants.data.items[0].name, 'NIH R01');
  });
});
