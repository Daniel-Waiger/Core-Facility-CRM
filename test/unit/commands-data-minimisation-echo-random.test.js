/* commands-data-minimisation-echo-random.test.js — nothing of a request is written back (owner's ruling D1), over requests nobody wrote by hand.
 *
 * The property: for 500 requests built from a fixed seed (a command, one to three places in its input filled with words, numbers, made-up keys,
 * contact values stored in the database or invented ones, a real run turned down or a dry run, Admin Mode on or off) no text of four characters or
 * more that the request held appears anywhere in the answer, compared with capitals and spaces set aside, unless it is a word of the command's own:
 * its name, the name of a field, an allowed value, a calendar day or a time. Where the differential test compares two guesses, this one asks the
 * more general question and does not know what a right guess is.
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

// A small seeded generator, so that a failure is the same failure next time.
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const SYL = ['zor', 'plib', 'wex', 'quo', 'frid', 'blen', 'tark', 'vum', 'sqi', 'dro', 'nax', 'kel'];
describe('no text of a request is written back, over 500 seeded requests', () => {
  test('a fixed seed: 500 requests, every answer free of every text of four characters or more that the request held', async () => {
    const next = rng(20261204);
    const pick = (list) => list[Math.floor(next() * list.length)];
    const word = () => { let w = ''; const n = 2 + Math.floor(next() * 3); for (let i = 0; i < n; i++) w += pick(SYL); return w; };
    const digits = (n) => { let d = ''; for (let i = 0; i < n; i++) d += Math.floor(next() * 10); return d; };
    const text = () => {
      switch (Math.floor(next() * 8)) {
        case 0: return word();
        case 1: return `${word()} ${word()}`;
        case 2: return pick(D.FORMS);
        case 3: return `${word()}@${word()}-example.org`;
        case 4: return '05' + digits(8);
        case 5: return `${pick(D.FORMS)} ${word()}`;
        case 6: return `${word()}-${digits(5)}`;
        default: return `${word()}\n${word()}`;
      }
    };
    const defs = Commands.list({ assistant: true });
    const own = D.ownWords(Commands);
    const problems = []; let walked = 0; let withText = 0;
    for (let n = 0; n < 500; n++) {
      const def = pick(defs);
      let input = D.sample(def.inputSchema);
      const spots = D.places(def.inputSchema, [], []);
      const times = 1 + Math.floor(next() * 3);
      for (let i = 0; i < times && spots.length; i++) {
        const spot = pick(spots);
        const payload = spot.as === 'key' ? { key: text(), value: next() < 0.5 ? 1 : text() } : { value: spot.as === 'number' ? Math.floor(next() * 1e9) : (next() < 0.1 ? [text(), text()] : text()) };
        input = D.put(input, def.inputSchema, spot, payload);
      }
      const name = next() < 0.04 ? `x.${text()}` : def.name;
      const mode = { dry: next() < 0.5, admin: next() < 0.3 };
      const res = await D.send(Commands, () => reseedContacts(DB), name === def.name ? def : null, name, input, mode);
      walked += 1;
      if (D.requestTokens(name, input).size) withText += 1;
      const back = D.writtenBack(res, name, input, own);
      if (back.length) problems.push(`${name} ${JSON.stringify(input).slice(0, 200)}: the answer repeats ${JSON.stringify(back.slice(0, 3).map((t) => t.slice(0, 40)))}`);
      const l = D.leaks(res);
      if (l.length) problems.push(`${name}: the answer holds ${JSON.stringify(l)}`);
    }
    assert.equal(walked, 500);
    assert.ok(withText > 350, `only ${withText} requests held text`);
    assert.deepEqual(problems.slice(0, 6), [], `${problems.length} problem(s)`);
  });

  test('the same seed asks the same requests (a failure can be repeated)', () => {
    const a = rng(7); const b = rng(7);
    assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  });
});
