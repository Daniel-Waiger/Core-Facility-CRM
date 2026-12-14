/* sync-screen.test.js — the screen half of device sync (js/app.js, js/views.js), read as source.
 *
 * The browser spec test/browser/sync.spec.js is the proof that it works on two devices. These are the cheap checks that stay in front
 * of it:
 *   - Admin Mode is held in the three places CLAUDE.md names: every gated act is in ADMIN_ACTS, its handler calls requireAdmin before
 *     it calls the engine, and the card draws its control through gate(); the open acts (Sync Now, Reconnect, Reload, turning off,
 *     the indicator, Show) are NOT in ADMIN_ACTS;
 *   - an adapter is registered in two places only: Google Drive's own file (js/sync-gdrive.js, phase 5) and the test hook, which
 *     registers only when window.__CFT_TEST_HOOKS__ is exactly true;
 *   - a passphrase is never handed to a toast, the console, storage or an attribute;
 *   - the boot waits for sync before the first screen, never for longer than the 3 seconds the plan allows.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readSource, JS_DIR } = require('./helpers/load-module');

const app = readSource('app');
const views = readSource('views');

// The body of `function name(...) {...}` or `async function name(...) {...}`, by brace matching.
function bodyOf(src, name) {
  const m = new RegExp(`function ${name}\\s*\\(`).exec(src);
  assert.ok(m, `${name} exists`);
  let i = src.indexOf('{', src.indexOf(')', m.index));
  const start = i; let depth = 0;
  for (; i < src.length; i++) { if (src[i] === '{') depth += 1; else if (src[i] === '}') { depth -= 1; if (!depth) break; } }
  return src.slice(start, i + 1);
}
const adminActs = () => {
  const m = /const ADMIN_ACTS = \{([\s\S]*?)\n  \};/.exec(app);
  return new Map([...m[1].matchAll(/^\s*'([a-z-]+)': '([^']+)'/gm)].map((x) => [x[1], x[2]]));
};
const handlerOf = (act) => {
  const m = new RegExp(`case '${act}': return (\\w+)\\(`).exec(bodyOf(app, 'handleAct'));
  assert.ok(m, `handleAct has a case for ${act}`);
  return m[1];
};

const GATED = {
  'sync-gdrive-client-save': 'change the Google Client ID',
  'sync-setup': 'set up or join device sync',
  'sync-setup-save': 'set up or join device sync',
  'sync-join-save': 'set up or join device sync',
  'sync-change-passphrase': 'change the sync passphrase',
  'sync-passphrase-save': 'change the sync passphrase',
  'sync-reset': 'reset the cloud copy',
  'sync-reset-save': 'reset the cloud copy',
  'sync-resolve': 'choose which synced data to keep',
  'sync-keep-mine': 'choose which synced data to keep',
  'sync-use-theirs': 'choose which synced data to keep',
};
// sync-choose (Use a Folder / Use Google Drive Directly) only changes what the card shows and what Set Up uses: no Admin Mode.
const OPEN = ['sync-now', 'sync-reconnect', 'sync-reload', 'sync-off', 'sync-indicator', 'sync-pass-toggle', 'sync-choose'];

describe('device sync: Admin Mode is held in the three places', () => {
  test('every gated act is in ADMIN_ACTS with its words; the open ones are not', () => {
    const acts = adminActs();
    for (const [act, what] of Object.entries(GATED)) assert.equal(acts.get(act), what, act);
    for (const act of OPEN) assert.ok(!acts.has(act), `${act} is open to everyone`);
    for (const act of Object.keys(acts)) if (act.startsWith('sync-')) assert.ok(act in GATED, `${act} is listed here`);
  });

  test('each gated handler calls requireAdmin before it calls the engine, opens a dialog or reads a passphrase', () => {
    for (const [act, what] of Object.entries(GATED)) {
      const body = bodyOf(app, handlerOf(act));
      const at = body.indexOf(`requireAdmin('${what}')`);
      assert.ok(at >= 0, `${act}: its handler calls requireAdmin('${what}')`);
      const ahead = body.slice(0, at);
      assert.doesNotMatch(ahead, /Sync\.|UI\.openModal|performBackupDownload|\.value/, `${act}: something is done before requireAdmin`);
    }
  });

  test('the card draws each gated control through the Admin Mode gate, and every control through the read-only gate', () => {
    const card = bodyOf(views, 'deviceSyncCard');
    for (const [act, what] of Object.entries(GATED)) {
      if (!card.includes(`data-act="${act}"`)) continue;
      // Set Up may also be held back for a reason that is not Admin Mode (no Google Client ID yet), after the Admin Mode gate.
      const re = new RegExp(`data-act="${act}"\\$\\{syncTabGate\\(\\) \\|\\| gate\\('${what}'\\)( \\|\\| syncSetupBlock\\(s\\))?\\}`);
      assert.match(card, re, `${act} is drawn disabled without Admin Mode`);
    }
    for (const act of ['sync-now', 'sync-reconnect', 'sync-off']) {
      assert.match(card, new RegExp(`data-act="${act}"\\$\\{syncTabGate\\(\\)\\}`), `${act}: open, but not in a read-only tab`);
    }
  });

  test('the open handlers that act check the read-only tab first', () => {
    for (const act of ['sync-now', 'sync-reconnect', 'sync-off']) {
      assert.match(bodyOf(app, handlerOf(act)), /^\{\s*if \(syncNotHere\(\)\) return;/, act);
    }
  });
});

describe('device sync: the test hook and the passphrase', () => {
  test('an adapter is registered only by the two connections\' own files and by the test hook (only when __CFT_TEST_HOOKS__ is exactly true)', () => {
    const all = fs.readdirSync(JS_DIR).filter((f) => f.endsWith('.js')).map((f) => [f, readSource(f)]);
    const callers = all.filter(([f, src]) => f !== 'sync.js' && /registerAdapter\(/.test(src)).map(([f]) => f).sort();
    // Phase 5 changed this deliberately: js/sync-gdrive.js registers Google Drive. The folder connection (js/sync-folder.js, the
    // owner's default for everyone) changed it again: the two connections the app ships register themselves, and nothing else does.
    assert.deepEqual(callers, ['app.js', 'sync-folder.js', 'sync-gdrive.js']);
    for (const file of ['sync-gdrive', 'sync-folder']) {
      const src = readSource(file);
      assert.equal((src.match(/registerAdapter\(/g) || []).length, 1, file + ': once');
      assert.match(src, /if \(global\.IS_DEMO\) return;\s*if \(HOOKS && global\.__CFT_SYNC_TEST_ADAPTER__\) return;\s*if \(!global\.Sync[^\n]*\n\s*global\.Sync\.registerAdapter\(adapter\);\s*\}\)\(window\);\s*$/,
        file + ': last thing in the file, never in the demo sandbox, never beside a stand-in cloud a test handed over');
    }
    assert.equal((app.match(/Sync\.registerAdapter\(/g) || []).length, 1);
    assert.match(bodyOf(app, 'registerSyncTestAdapter'), /Sync\.registerAdapter\(SYNC_TEST_ADAPTER\)/);
    assert.match(app, /const SYNC_TEST_ADAPTER = \(global\.__CFT_TEST_HOOKS__ === true && global\.__CFT_SYNC_TEST_ADAPTER__/);
    assert.doesNotMatch(app.replace(/const SYNC_TEST_ADAPTER =[^;]*;/, ''), /__CFT_SYNC_TEST_ADAPTER__/, 'read in one place only');
  });

  test('a passphrase is never shown in a toast, logged, stored or put in an attribute', () => {
    // The code of a call with its fixed words taken out (a sentence may say "passphrase"; only a value may not be passed).
    const codeOf = (call) => call.replace(/'[^']*'/g, "''").replace(/`[^`]*`/g, (t) => (t.match(/\$\{[^}]*\}/g) || []).join(' '));
    const fns = ['syncSetUpSave', 'syncJoinSave', 'syncPassphraseSave', 'syncResetSave', 'readNewSyncPassphrase', 'syncRefused', 'toggleSyncPassphrases'];
    let seen = 0;
    for (const fn of fns) {
      const body = bodyOf(app, fn);
      for (const call of body.match(/(UI\.toast|console\.\w+|UI\.storage\.setItem|localStorage\.setItem|setAttribute|dataset\.\w+\s*=)\(?[^;]*/g) || []) {
        seen += 1;
        assert.doesNotMatch(codeOf(call), /passphrase|Passphrase|\.value\b/, `${fn}: ${call}`);
      }
    }
    assert.ok(seen >= 8, 'the calls were read');
    // Only the engine gets it.
    for (const fn of ['syncSetUpSave', 'syncJoinSave', 'syncResetSave']) assert.match(bodyOf(app, fn), /Sync\.(setUp|join|resetCloud)\(\{ passphrase(, deviceName)? \}\)/, fn);
    assert.match(bodyOf(app, 'syncPassphraseSave'), /Sync\.changePassphrase\(oldPassphrase, passphrase\)/);
  });

  test('the first screen waits for sync at most 3 seconds, and boot asks it before drawing anything', () => {
    assert.match(app, /const SYNC_BOOT_WAIT_MS = 3000;/);
    const finish = bodyOf(app, 'finishBoot');
    assert.ok(finish.indexOf('await startDeviceSync({ atBoot: true })') >= 0);
    assert.ok(finish.indexOf('await startDeviceSync({ atBoot: true })') < finish.indexOf('renderShell()'), 'before the first screen');
    const start = bodyOf(app, 'startDeviceSync');
    assert.match(start, /Promise\.race\(\[started, syncWait\(SYNC_BOOT_WAIT_MS\)/, 'starting the engine is bounded too');
    assert.match(start, /const left = SYNC_BOOT_WAIT_MS - \(Date\.now\(\) - t0\);\s*if \(left > 0\) await Sync\.checkAtBoot\(left\);/);
    assert.match(start, /if \(!s \|\| !s\.available \|\| !s\.enabled\) \{ paintSyncIndicator\(\); return; \}/, 'nothing waits when sync is off or not here');
  });
});

describe('device sync, round 2: the gate, whole-database actions, the swap, the choices', () => {
  const bridge = readSource('bridge');

  test('the gate stays shut while the assistant handles a change, while a whole-database action runs, and the app pokes when either ends', () => {
    const gate = bodyOf(app, 'syncGateOpen');
    assert.match(gate, /Bridge\.busy\(\)/);
    assert.match(gate, /wholeDbActions === 0/);
    assert.match(bodyOf(app, 'wireDeviceSync'), /Bridge\.onIdle\(pokeSync\)/);
    assert.match(bodyOf(app, 'withWholeDb'), /wholeDbActions \+= 1;[\s\S]*finally \{ wholeDbActions -= 1; pokeSync\(\); \}/);
    // Bridge.busy is a reading: it is held around the change, from its first dry run to its answer, and decides nothing.
    const exec = bodyOf(bridge, 'execute');
    assert.match(exec, /changing \+= 1;\s*try \{ return await executeChange\(/);
    assert.ok(exec.indexOf('if (dryRun)') < exec.indexOf('changing += 1'), 'a dry run or a lookup does not make it busy');
    assert.match(bridge, /busy: \(\) => changing > 0,/);
  });

  test('every DB.clearAllData, DB.restoreBackup and forced reseed of the screen runs with the gate shut; a clear turns sync off first', () => {
    const code = app.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const calls = code.match(/DB\.(clearAllData|restoreBackup)\(|DB\.seedSampleData\(\{ force: true \}\)/g) || [];
    assert.equal(calls.length, 3, calls.join(', '));
    assert.match(code, /await withWholeDb\(\(\) => DB\.restoreBackup\(data\)\);/);
    assert.match(code, /await withWholeDb\(\(\) => DB\.seedSampleData\(\{ force: true \}\)\);/);
    const clear = bodyOf(app, 'clearAllDataHere');
    assert.match(clear, /return withWholeDb\(/);
    assert.ok(clear.indexOf('Sync.turnOff()') >= 0 && clear.indexOf('Sync.turnOff()') < clear.indexOf('DB.clearAllData()'), 'sync is turned off before anything is cleared');
    assert.match(clear, /if \(!r \|\| !r\.ok\) \{[\s\S]*?return false;/, 'a refused turn-off clears nothing');
    assert.equal((code.match(/await clearAllDataHere\(\)/g) || []).length, 2, 'Clear All Data and Start Fresh both use it');
  });

  test('a copy being swapped in blocks the page until the engine says how it ended; "updated" is said only when it was stored', () => {
    assert.match(bodyOf(app, 'wireDeviceSync'), /Sync\.onApplying\(onSyncApplying\)/);
    const after = bodyOf(app, 'afterSyncApplied');
    assert.ok(after.indexOf('endSyncApplying()') >= 0);
    assert.ok(after.indexOf('info.ok !== true') < after.indexOf('Updated with changes from'), 'the update toast only when ok');
    assert.match(bodyOf(app, 'syncBlocks'), /if \(syncApplying\) return act !== 'close';/);
    // The failsafe never simply lifts the overlay while a replace may still be running: it reloads (review 2, item 7).
    assert.ok(!/setTimeout\(endSyncApplying/.test(app), 'no timer takes the overlay down by itself');
    assert.match(bodyOf(app, 'syncApplyingTooLong'), /location\.reload\(\)/);
  });

  test('the conflict dialog has a sentence for every reason, lists every other copy and asks for the one chosen by id', () => {
    const m = /const SYNC_REASONS = \{([\s\S]*?)\n  \};/.exec(app);
    const keys = [...m[1].matchAll(/^\s*'?([a-z-]+)'?:/gm)].map((x) => x[1]).sort();
    assert.deepEqual(keys, ['base-missing', 'both-changed', 'fork', 'rolled-back', 'unreadable', 'unrelated', 'would-empty']);
    const dialog = bodyOf(app, 'openSyncConflictDialog');
    assert.match(dialog, /others\.forEach\(/);
    assert.match(dialog, /data-act="sync-use-theirs" data-id="\$\{esc\(o \? o\.id : ''\)\}"/);
    assert.match(dialog, /c\.mine \?/, 'no "Keep" without a side of its own');
    // The page is blocked from the click; then the backup, then the person's yes, then the replace (review 2, items 1 and 5).
    const use = bodyOf(app, 'syncUseTheirs');
    assert.ok(use.indexOf('beginSyncReplacing()') >= 0 && use.indexOf('beginSyncReplacing()') < use.indexOf('useTheirsNow(pick)'), 'blocked before anything else');
    assert.match(use, /finally \{\s*endSyncReplacing\(\);/, 'lifted on every outcome');
    const now = bodyOf(app, 'useTheirsNow');
    const order = ['DB.snapshot()', 'takeSyncBackup()', 'askSyncBackupKept(backup)', "answer !== 'replace'", 'Sync.resolveConflict({ use: pick.id })'].map((x) => now.indexOf(x));
    assert.ok(order.every((i) => i >= 0), 'every step is there: ' + order);
    assert.deepEqual(order.slice().sort((a, b) => a - b), order, 'saved, backed up, asked, then replaced, for every copy');
    assert.match(bodyOf(app, 'takeSyncBackup'), /performBackupDownload\('pre-sync'\)/);
  });
});
