/* connector-tools.test.js — the helper's tool list cannot drift from the command layer.
 *
 * connector/tools.json is a snapshot of Commands.list(), written by `node connector/build-tools.js`.
 * The helper serves it without loading the app, so a command added (or reworded, or given a new
 * field) without regenerating the snapshot would leave the assistant with a stale or missing tool.
 * This fails in that case, and says how to fix it.
 */
'use strict';

const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { liveTools, render, OUT } = require('../../connector/build-tools');
const { loadTools, mcpName } = require('../../connector/server');

describe('connector/tools.json', () => {
  let live;
  before(async () => { live = await liveTools(); });

  test('equals Commands.list({ assistant: true }) exactly (run `node connector/build-tools.js` after changing a command)', () => {
    const snapshot = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    const liveNames = live.map((c) => c.name);
    const snapNames = snapshot.map((c) => c.name);
    assert.deepEqual(snapNames.filter((n) => !liveNames.includes(n)), [], 'tools.json lists commands that no longer exist');
    assert.deepEqual(liveNames.filter((n) => !snapNames.includes(n)), [], 'commands with no tool in tools.json');
    assert.deepEqual(snapshot, live, 'a command changed since tools.json was written');
  });

  test('the file is exactly what build-tools.js would write', () => {
    assert.equal(fs.readFileSync(OUT, 'utf8'), render(live));
  });

  test('every command becomes a tool with a valid MCP name, and no two collide', () => {
    const { tools } = loadTools();
    const names = tools.map((t) => t.name);
    names.forEach((n) => assert.match(n, /^[A-Za-z0-9_-]{1,64}$/));
    assert.equal(new Set(names).size, names.length);
    assert.equal(tools.length, live.length + 1, 'every command the assistant is offered, plus connector_status');
    live.forEach((c) => assert.ok(names.includes(mcpName(c.name)), c.name));
  });

  test('a command marked internal is a real command but is not offered to the assistant, and is unknown to it by name too, whatever Admin Mode is allowed (security.flags, owner\'s rulings H1 and A2)', async () => {
    const { freshCommands } = require('../unit/helpers/commands');
    const { Commands } = await freshCommands();
    const all = Commands.list().map((c) => c.name);
    const offered = Commands.list({ assistant: true }).map((c) => c.name);
    const internal = all.filter((n) => !offered.includes(n));
    // security.flags (a lookup only Admin Mode reads) and categories.updateAll (the Settings card's all-or-nothing save, issue #71).
    assert.deepEqual(internal, ['categories.updateAll', 'security.flags']);
    const snapshot = JSON.parse(fs.readFileSync(OUT, 'utf8')).map((c) => c.name);
    let asked = 0;
    for (const name of internal) {
      assert.ok(!snapshot.includes(name), `tools.json must not carry ${name}`);
      assert.ok(!loadTools().tools.some((t) => t.name === mcpName(name)), `the helper must not serve ${name}`);
      // ...and it does not exist for an outside caller even if the helper were asked for it by name, with or without Admin Mode, with or
      // without contact details, and with a person to ask: nothing is read, nothing is written, nobody is asked.
      const input = name === 'categories.updateAll' ? { categories: [{ category: 'consult', defaultDiscountPct: 0 }] } : {};
      for (const trusted of [{ admin: false }, { admin: true }, { admin: true, contacts: true }, { admin: true, approve: async () => { asked++; return true; } }]) {
        const res = await Commands.runExternal(name, input, {}, trusted);
        assert.equal(res.ok, false);
        assert.equal(res.errors[0].code, 'unknown-command', name + ' ' + JSON.stringify(trusted));
        assert.equal(res.data, undefined);
      }
    }
    assert.equal(asked, 0);
  });
});
