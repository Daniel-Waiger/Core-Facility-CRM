/* commands.js (helper) — boot the command layer against a real in-memory database.
 *
 * Loads exactly what the browser loads before any screen exists: consts → db → ui → commands →
 * every js/commands-<domain>.js. No views, no app.js, no dialog stand-ins: the command layer is
 * the part of the app that needs none of them, and a test that boots it this way proves that.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { loadApp, REPO, JS_DIR } = require('./load-module');

// commands.js first (it creates window.Commands), then the domain files in name order.
function commandModules() {
  return fs.readdirSync(JS_DIR)
    .filter((f) => /^commands-.+\.js$/.test(f))
    .sort()
    .map((f) => f.replace(/\.js$/, ''));
}

async function freshCommands({ search = '', store = {} } = {}) {
  const app = loadApp(['consts', 'db', 'ui', 'commands', ...commandModules()], { search, store });
  globalThis.initSqlJs = require(path.join(REPO, 'libs', 'sql-asm.js'));
  const status = await app.DB.boot();
  return { ...app, Commands: globalThis.Commands, status };
}

module.exports = { freshCommands, commandModules };
