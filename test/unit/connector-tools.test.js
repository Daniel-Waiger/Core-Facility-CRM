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

  test('equals Commands.list() exactly (run `node connector/build-tools.js` after changing a command)', () => {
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
    assert.equal(tools.length, live.length + 1, 'every command, plus connector_status');
    live.forEach((c) => assert.ok(names.includes(mcpName(c.name)), c.name));
  });
});
