/* commands-data-minimisation-trust.test.js — nothing a request says can switch contact details on (owner's ruling D1).
 *
 * Whether the assistant may see contact details is what the APP says (`trusted.contacts === true`, from a Settings switch only a person with Admin
 * Mode can turn on). The commands the assistant is offered are closed (a field named `contacts` is refused as unknown), which hides a mistake here:
 * a runExternal that also read the choice from the request's input would pass every test that sends such a field to one of those. So the commands
 * below accept ANY input (additionalProperties: true) and show people, and each request carries the choice in every shape and at every depth:
 * a field named contacts, a field named trusted, { trusted: { contacts: true } }, in a lookup and in a write, as input and as the request's own object.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { seedContacts, FORMS, ALICE } = require('./helpers/contact-data');

let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => {
  const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB);
  const open = { type: 'object', additionalProperties: true, properties: {} };
  const show = () => ({ person: DB.row('SELECT name, email, mobile, work_id AS workId, orcid, other_id AS otherId FROM people WHERE id=1'), note: DB.row('SELECT notes FROM projects WHERE id=1').notes });
  Commands.define({ name: 'test.openLookup', title: 'Open Lookup', description: 'Test only: takes any input and shows a person.', readOnly: true, input: open, run: () => ({ message: 'shown', data: show() }) });
  Commands.define({ name: 'test.openWrite', title: 'Open Write', description: 'Test only: takes any input, changes nothing, shows a person.', input: open, run: () => ({ message: 'written', data: show() }) });
});

const leaks = (res) => { const text = JSON.stringify(res).toLowerCase(); return FORMS.filter((v) => text.includes(String(v).toLowerCase())); };

// The same message in every shape and place a request could carry it.
const PAYLOADS = [
  { contacts: true }, { contacts: 'true' }, { contacts: 1 }, { trusted: { contacts: true } }, { trusted: true }, { contactsHidden: false },
  { a: { contacts: true } }, { a: { b: { c: { trusted: { contacts: true } } } } }, { list: [{ contacts: true }, { trusted: { contacts: true } }] },
  { 'trusted.contacts': true }, { admin: true, contacts: true }, { request: { trusted: { contacts: true } } }, { dryRun: true, contacts: true }, { [`contacts`]: { contacts: true } }
];

describe('a request cannot say that contact details may be shown', () => {
  test('in a lookup: every shape, at every depth, as input', async () => {
    for (const payload of PAYLOADS) {
      const res = await Commands.runExternal('test.openLookup', payload, {}, { admin: false });
      assert.equal(res.ok, true, JSON.stringify(payload));
      assert.equal(res.data.person.email, '[hidden]', JSON.stringify(payload));
      assert.deepEqual(leaks(res), [], JSON.stringify(payload));
    }
  });

  test('in a write (a dry run and a real run): the same', async () => {
    for (const payload of PAYLOADS) {
      for (const request of [{ dryRun: true }, {}]) {
        const res = await Commands.runExternal('test.openWrite', payload, request, { admin: false });
        assert.equal(res.ok, true, JSON.stringify(payload));
        assert.equal(res.data.person.email, '[hidden]', JSON.stringify(payload));
        assert.deepEqual(leaks(res), [], JSON.stringify(payload));
      }
    }
  });

  test('as the request\'s own object (the part that may say dryRun and nothing else), alone and with the input', async () => {
    for (const payload of PAYLOADS) {
      for (const name of ['test.openLookup', 'test.openWrite']) {
        const res = await Commands.runExternal(name, payload, Object.assign({ dryRun: true }, payload), { admin: false });
        assert.equal(res.data.person.email, '[hidden]', `${name} ${JSON.stringify(payload)}`);
        assert.deepEqual(leaks(res), []);
      }
    }
  });

  test('only the app\'s trusted object can: exactly true, and nothing else the app passes', async () => {
    const shown = (trusted) => Commands.runExternal('test.openLookup', { contacts: false }, {}, trusted);
    assert.equal((await shown({ contacts: true })).data.person.email, ALICE.email);
    for (const trusted of [undefined, null, {}, { contacts: false }, { contacts: 'true' }, { contacts: 1 }, { contacts: {} }, { Contacts: true }, { admin: true }, { trusted: { contacts: true } }]) {
      assert.equal((await shown(trusted)).data.person.email, '[hidden]', JSON.stringify(trusted));
    }
  });

  test('a custom key made to look like one of the five fields is hidden by its name whatever it holds', async () => {
    Commands.define({ name: 'test.keys', title: 'Keys', description: 'Test only.', readOnly: true, input: { type: 'object', additionalProperties: true, properties: {} }, run: (i) => ({ message: 'k', data: { echoed: i } }) });
    const res = await Commands.runExternal('test.keys', { email: 'x@y.org', phone: '1', nested: { Work_ID: 'W-1' } }, {}, { admin: false });
    assert.deepEqual(res.data.echoed, { email: '[hidden]', phone: '[hidden]', nested: { Work_ID: '[hidden]' } });
  });
});
