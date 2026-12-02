/* commands.js (helper) — boot the command layer against a real in-memory database.
 *
 * Loads exactly what the browser loads before any screen exists: consts → db → ui → commands →
 * every js/commands-<domain>.js. No views, no app.js, no dialog stand-ins: the command layer is
 * the part of the app that needs none of them, and a test that boots it this way proves that.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { loadApp, sourcePath, REPO, JS_DIR } = require('./load-module');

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

/* Boot ONCE per test file, reset between tests.
 *
 * Every DB.boot() allocates a fresh sql.js (asm.js) heap that Node never gets back — the engine
 * registers process-level handlers that keep each one alive — and a file that boots per test runs
 * out of memory after roughly 50 of them. So a test file boots one database and, before each test,
 * calls reset(): every table is emptied and its id counter rewound (so "the first person is id 1"
 * holds in every test), and the command files are re-evaluated so the registry is exactly what the
 * app ships — a throwaway command one test defined is gone for the next.
 *
 * Two tables are left alone because boot() seeds them and the app expects the seed: app_config and
 * category_policies. A test that changes either must put it back itself.
 */
const SEEDED_TABLES = new Set(['app_config', 'category_policies']);

async function sharedCommands(opts) {
  const app = await freshCommands(opts);
  function reset() {
    const DB = app.DB;
    const tables = DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .map((r) => r.name).filter((t) => !SEEDED_TABLES.has(t));
    DB.run('PRAGMA foreign_keys = OFF');
    tables.forEach((t) => DB.run(`DELETE FROM ${t}`));
    try { DB.run('DELETE FROM sqlite_sequence'); } catch (_) { /* no AUTOINCREMENT row inserted yet */ }
    DB.run('PRAGMA foreign_keys = ON');
    for (const name of ['commands', ...commandModules()]) {
      new Function(fs.readFileSync(sourcePath(name), 'utf8'))();
    }
    app.Commands = globalThis.Commands;
    return app;
  }
  return { app, reset };
}

module.exports = { freshCommands, sharedCommands, commandModules };
