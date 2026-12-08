#!/usr/bin/env node
/* start.js — the extension's entry point. It always starts the helper.
 *
 * server.js starts itself only when it is run directly (`require.main === module`), so that the tests and
 * build-bundle.js can load it for its exports without starting a helper. Claude Desktop's built-in Node.js
 * does not run the entry file directly: it loads it through a launcher of its own, so `require.main` is not
 * server.js, main() never ran, and Claude Desktop waited for an answer to `initialize` until it gave up
 * ("didn't respond within 2 minutes"; seen on Windows, 1.17.0). This file has one job, so it can call main()
 * unconditionally, however it is loaded. */
'use strict';
process.stderr.write('[connector] starting\n');
require('./server.js').main();
