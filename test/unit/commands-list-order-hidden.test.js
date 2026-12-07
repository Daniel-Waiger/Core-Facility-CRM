/* commands-list-order-hidden.test.js — a list's ORDER says nothing about a hidden contact value (1.16.1, third review, finding 2).
 *
 * While an assistant's contacts are hidden, a lab, department, pricing tier, list term or tag that holds a contact value reads "[hidden]".
 * h.byShown used to break a tie on the shown text with capitals folded (A-Z only), then by id, then by the stored position, and the
 * stored position follows the stored text, hidden value and all: "Zab <id1>" and "zab <id2>" read "Zab [hidden]" and "zab [hidden]", and
 * swapping the two Work IDs between them swapped the answer. Two labs that read the same ("Lab [hidden]") were ordered by the hidden values
 * under their discounts. Now: the shown text compared exactly after the folded compare, then what else the row shows, then the id, and the
 * place only where the whole shown row is identical.
 *
 * The property: put the same hidden values in the other places among the records and the answer is byte-identical.
 */
'use strict';

const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { seedContacts } = require('./helpers/contact-data');

let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });

// Three contact values that are really stored (Alice's, Ben's and Rina's Work IDs).
const IDS = ['EMP-77123', 'EMP-88456', 'EMP-00042'];

function plant(DB, [a, b]) {
  seedContacts(DB);
  // case-only ties: the shown texts differ by a capital, the hidden values by position
  DB.run("UPDATE people SET organization='Zab ' || ?, department='Zab ' || ? WHERE id=1", [a, a]);
  DB.run("UPDATE people SET organization='zab ' || ?, department='zab ' || ? WHERE id=4", [b, b]);
  DB.run("INSERT INTO pricing_tiers (id,name,overhead_pct) VALUES (50,'Zab ' || ?,0),(51,'zab ' || ?,0)", [a, b]);
  DB.run("INSERT INTO vocab (category,value) VALUES ('BOOKING_CATEGORY','Zc ' || ?),('BOOKING_CATEGORY','zc ' || ?),('BOOKING_TAG','Zt ' || ?),('BOOKING_TAG','zt ' || ?),('ROLE','Zr ' || ?),('ROLE','zr ' || ?)", [a, b, a, b, a, b]);
  // two labs that read exactly alike, told apart only by what the answer shows of them: the discount, the tier
  DB.run("UPDATE people SET organization='Lab ' || ? WHERE id=2", [a]);
  DB.run("UPDATE people SET organization='Lab ' || ? WHERE id=5", [b]);
  DB.setGroupDiscount('Lab ' + a, 10);
  DB.setGroupDiscount('Lab ' + b, 20);
}

async function answers(Commands) {
  const out = {};
  const names = (await Commands.runExternal('lists.get', {}, {}, { admin: false })).data.lists.map((l) => l.name);
  for (const n of names) out['lists.get ' + n] = JSON.stringify(await Commands.runExternal('lists.get', { name: n }, {}, { admin: false }));
  const dry = { dryRun: true };
  const adm = { admin: true, approve: async () => true };
  out.labRefusal = JSON.stringify(await Commands.runExternal('bookings.create', { title: 'x', date: '2027-03-05', groupOrg: 'Nope' }, dry, adm));
  out.labRefusalEdit = JSON.stringify(await Commands.runExternal('bookings.update', { id: 1, groupOrg: 'Nope' }, dry, adm));
  out.categoryRefusal = JSON.stringify(await Commands.runExternal('bookings.create', { title: 'x', date: '2027-03-05', category: 'nope' }, dry, adm));
  out.roleRefusal = JSON.stringify(await Commands.runExternal('projects.addMember', { projectId: 1, personId: 4, role: 'nope' }, dry, adm));
  return out;
}

describe('a list reads the same wherever its hidden values sit', () => {
  test('swapping the hidden values between the records changes no answer (every list, the lab and the term refusals)', async () => {
    for (const pair of [[IDS[0], IDS[1]], [IDS[0], IDS[2]], [IDS[1], IDS[2]]]) {
      const first = shared.reset(); plant(first.DB, pair); const x = await answers(first.Commands);
      const second = shared.reset(); plant(second.DB, [pair[1], pair[0]]); const y = await answers(second.Commands);
      for (const k of Object.keys(x)) assert.equal(x[k], y[k], `${k} depends on where the hidden values sit (${pair.join(', ')})`);
    }
  });

  test('the answers do hold what the test is about (capital-only ties, labs that read alike)', async () => {
    const { Commands, DB } = shared.reset(); plant(DB, [IDS[0], IDS[1]]);
    const labs = (await Commands.runExternal('lists.get', { name: 'labs' }, {}, { admin: false })).data;
    const zab = labs.values.filter((v) => /^[Zz]ab /.test(v));
    assert.deepEqual(zab, ['Zab [hidden]', 'zab [hidden]']);
    const like = labs.details.filter((d) => d.name === 'Lab [hidden]').map((d) => d.groupDiscountPct);
    assert.deepEqual(like, [10, 20]);
    const tiers = (await Commands.runExternal('lists.get', { name: 'pricing-tiers' }, {}, { admin: false })).data.values.filter((v) => /^[Zz]ab /.test(v));
    assert.deepEqual(tiers, ['Zab [hidden]', 'zab [hidden]']);
  });

  test('for everyone else the order is the stored one, as ever', async () => {
    const { Commands, DB } = shared.reset(); plant(DB, [IDS[1], IDS[0]]);
    const r = await Commands.run('lists.get', { name: 'labs' }, { actor: 'ui', admin: false });
    assert.equal(r.ok, true);
    assert.ok(r.data.values.some((v) => v === 'Zab ' + IDS[1]));
  });
});
