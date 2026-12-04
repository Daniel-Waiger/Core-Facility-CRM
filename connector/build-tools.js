#!/usr/bin/env node
/* build-tools.js — writes connector/tools.json, the snapshot of Commands.list({ assistant: true }) the helper serves.
 *
 * The helper (server.js) has no copy of the app's rules and must not load the app, so it reads this
 * file. Run this after adding or changing a command:
 *
 *     node connector/build-tools.js
 *
 * test/unit/connector-tools.test.js fails when the snapshot and the live command list differ, so a
 * command cannot ship without its tool. Developer tooling only: the helper itself needs nothing but
 * Node. The command layer is booted under Node the way the unit tests boot it.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const OUT = path.join(__dirname, 'tools.json');

// What Commands.list({ assistant: true }) says right now, as the plain data tools.json would hold:
// every command except the ones marked `internal` (a lookup only a person at the app can use).
async function liveTools() {
  const { freshCommands } = require('../test/unit/helpers/commands');
  const app = await freshCommands();
  return JSON.parse(JSON.stringify(app.Commands.list({ assistant: true })));
}

const render = (tools) => JSON.stringify(tools, null, 2) + '\n';

async function main() {
  const tools = await liveTools();
  fs.writeFileSync(OUT, render(tools));
  process.stdout.write('Wrote ' + tools.length + ' tools to ' + path.relative(process.cwd(), OUT) + '\n');
  process.exit(0);   // the database engine keeps handles open; there is nothing left to wait for
}

module.exports = { liveTools, render, OUT };
if (require.main === module) main().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
