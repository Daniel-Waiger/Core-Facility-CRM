/* assistant-admin-guards.test.js — owner's ruling A2, "coded, not a guardrail", read from the source.
 *
 * The browser spec (assistant-admin-requests.spec.js) proves the behaviour through the real bridge. This file keeps the shape of the code
 * that makes it so, in one place a reviewer can read: where `trusted.admin` comes from, that the only real run of a change in the
 * bridge sits behind the person's Allow, that nothing of a request reaches `trusted`, and that the setting can be turned on only by a
 * person with Admin Mode who has confirmed. A refactor that moved any of these fails here before it fails anywhere else.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { REPO } = require('./helpers/load-module');

const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const bridge = read('js/bridge.js');
const app = read('js/app.js');

describe('where trusted.admin comes from', () => {
  test('it is the AND of two switches read from the app\'s own storage, in one function, and nowhere else in the bridge', () => {
    const at = bridge.indexOf('const trustedNow = ');
    assert.ok(at > 0);
    const line = bridge.slice(at, bridge.indexOf('\n', at));
    assert.equal(line, 'const trustedNow = () => ({ admin: adminRequestsAllowed() && adminModeOn(), contacts: contactsAllowed() });');
    assert.match(bridge, /function adminRequestsAllowed\(\) \{ return UI\(\)\.storage\.getItem\(KEY_ADMIN\) === '1'; \}/);
    assert.match(bridge, /const adminModeOn = \(\) => UI\(\)\.storage\.getItem\(KEY_ADMIN_MODE\) === '1';/);
    assert.match(bridge, /const KEY_ADMIN_MODE = 'admin-mode';/);
    assert.match(bridge, /const KEY_ADMIN = 'assistant-bridge-admin';/);
    // no other way to say admin: no literal true, no read of the request for it
    assert.ok(!/admin:\s*true/.test(bridge), 'the bridge never writes admin: true');
    assert.ok(!/\bcall\.admin\b|\binput\.admin\b|rawInput\.admin|\.trusted\b/.test(bridge), 'nothing of a request is read for it');
    assert.equal((bridge.match(/admin:/g) || []).length, 1, 'the one place that says admin: is trustedNow');
    // every runExternal of the bridge is handed trustedNow() and nothing else for `trusted`
    const calls = [...bridge.matchAll(/Commands\.runExternal\(([^\n]*)\n/g)].map((m) => m[1]);
    assert.equal(calls.length, 6, calls.join('\n'));
    calls.forEach((c) => assert.match(c, /trustedNow\(\)/, c));
  });

  test('the core believes only the boolean true, and an outside caller\'s request cannot say it', () => {
    const core = read('js/commands.js');
    assert.match(core, /admin: t\.admin === true/);
    assert.match(core, /admin: c\.admin === true/);
    assert.ok(!/request\.admin|request && request\.admin/.test(core.slice(core.indexOf('async function runExternalFull'), core.indexOf('async function runExternal('))), 'the request is read only for dryRun');
  });
});

describe('nothing a change does runs before the person\'s Allow', () => {
  test('the only real run of a change in the bridge passes approve, and sits after the dialog answered yes and a fresh dry run read as the dialog did', () => {
    const exec = bridge.slice(bridge.indexOf('async function execute('), bridge.indexOf('const CHANGED_NOTICE'));
    const real = [...exec.matchAll(/Commands\.runExternal\(([^\n]*)\n/g)].map((m) => ({ text: m[1], at: m.index })).filter((m) => !/dryRun: true/.test(m.text));
    // the unknown name, a lookup, and the one real run of a change
    assert.equal(real.length, 3, JSON.stringify(real));
    const withApprove = real.filter((m) => /approve/.test(m.text));
    assert.equal(withApprove.length, 1, 'only one call is given the means to ask a person, and it is the real run');
    const realAt = withApprove[0].at;
    const gates = ['if (!yes || state.cancelled) return declined(name);', 'if (!fresh.ok) return notifyIfAdminLost(fresh);', "!== shown) { notice = CHANGED_NOTICE; continue; }"];
    gates.forEach((g) => { const i = exec.indexOf(g); assert.ok(i > 0 && i < realAt, 'the real run comes after: ' + g); });
    // the other two non-dry calls are the unknown name and a lookup, answered before any change is considered
    const others = real.filter((m) => !/approve/.test(m.text));
    others.forEach((m) => assert.ok(m.at < exec.indexOf('// A change. First what it WOULD do'), 'a call before the change path: ' + m.text));
    assert.ok(exec.indexOf('if (def.readOnly) return Commands.runExternal') > 0);
    assert.ok(exec.indexOf('if (dryRun) {') > exec.indexOf('if (def.readOnly)'), 'a dry run is answered with dryRun: true');
    assert.match(exec, /const looked = await Commands\.runExternal\(name, input, \{ dryRun: true \}/);
  });

  test('the dialog\'s readers (trusted.inspect and trusted.settle, made by hooksFor) are handed to the dry runs that fill the dialog and to nothing else, never to the real run', () => {
    const exec = bridge.slice(bridge.indexOf('async function execute('), bridge.indexOf('const CHANGED_NOTICE'));
    const lines = exec.split('\n').filter((l) => /\b(?:inspect|settle|hooksFor)\b/.test(l) && !/^\s*\/\//.test(l));
    // made by hooksFor and given to the one function that makes the dialog's dry run (the first dry run and the lookups get none)
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(lines[0], /const dryRunNow = \(\) => Commands\.runExternal\(name, input, \{ dryRun: true \}, Object\.assign\(trustedNow\(\), hooksFor\(def, input\)\)\);/);
    const real = exec.split('\n').filter((l) => /approve/.test(l) && /Commands\.runExternal\(/.test(l));
    assert.equal(real.length, 1);
    assert.ok(!/inspect|settle|hooksFor/.test(real[0]), 'the real run is given no reader');
    // and nothing else in the bridge calls runExternal with them
    const all = bridge.split('\n').filter((l) => /Commands\.runExternal\(/.test(l) && /hooksFor|inspect|settle/.test(l));
    assert.equal(all.length, 1, all.join('\n'));
  });

  test('there is no setting, flag or key in the bridge that skips the dialog', () => {
    // every storage key the bridge knows, and none of them is about approving
    const keys = [...bridge.matchAll(/const KEY_[A-Z_]+ = '([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual(keys.sort(), ['admin-mode', 'assistant-bridge', 'assistant-bridge-admin', 'assistant-bridge-code', 'assistant-bridge-contacts', 'assistant-bridge-flagged', 'assistant-bridge-port', 'assistant-bridge-suspended']);
    assert.ok(!/always.?allow|autoApprove|auto-approve|skipDialog|noDialog|skipApproval|approveAll/i.test(bridge + read('js/views.js') + app), 'no such option exists');
    // the call fields the helper may send are an id, a name, an input and dryRun, and nothing else is read from it
    const handle = bridge.slice(bridge.indexOf('async function handleCall('), bridge.indexOf('// "Deny and Turn Off"'));
    assert.deepEqual([...new Set([...handle.matchAll(/\bcall\.(\w+)/g)].map((m) => m[1]))].sort(), ['dryRun', 'id', 'input', 'name']);
    assert.match(handle, /call\.dryRun === true/);
  });
});

describe('the setting can be turned on only by a person with Admin Mode who has confirmed', () => {
  test('the only caller of setAdminRequestsAllowed(true) is the confirmed, Admin Mode-checked function, and the data-act is in ADMIN_ACTS', () => {
    const calls = [...app.matchAll(/Bridge\.setAdminRequestsAllowed\(([^)]*)\)/g)].map((m) => m[1]);
    assert.deepEqual(calls.sort(), ['false', 'true']);
    const on = app.slice(app.indexOf('async function allowAssistantAdmin('), app.indexOf('function stopAssistantAdmin('));
    assert.match(on, /assistantReadOnly\(el, false\)/);
    assert.equal((on.match(/requireAdmin\('let the assistant request admin changes'\)/g) || []).length, 2, 'checked before the question and again after it');
    assert.ok(on.indexOf('UI.confirmModal(') < on.indexOf('Bridge.setAdminRequestsAllowed(true)'));
    assert.match(on, /danger: true, confirmText: 'Allow Admin Requests'/);
    const acts = app.slice(app.indexOf('const ADMIN_ACTS = {'), app.indexOf('};', app.indexOf('const ADMIN_ACTS = {')));
    assert.match(acts, /'assistant-admin-on': 'let the assistant request admin changes'/);
    assert.ok(!/'assistant-admin-off'/.test(acts), 'turning it off is open');
    // and nothing else sets it: not the bridge's own code, not a request
    assert.equal((bridge.match(/setAdminRequestsAllowed/g) || []).length, 2, 'defined and exported, never called by the bridge itself');
    assert.match(app, /case 'assistant-admin-on': return allowAssistantAdmin\(el\);/);
    assert.match(app, /case 'assistant-admin-off': return stopAssistantAdmin\(\);/);
  });

  test('the control is drawn from the stored state, disabled for a read-only tab and, when off, without Admin Mode', () => {
    const views = read('js/views.js');
    const card = views.slice(views.indexOf('function assistantCard'), views.indexOf('function settings()'));
    assert.match(card, /const adminReq = B\.adminRequestsAllowed\(\);/);
    assert.match(card, /data-act="assistant-admin-off"\$\{tabGate\(\)\}/);
    assert.match(card, /data-act="assistant-admin-on"\$\{tabGate\(\) \|\| gateField\('let the assistant request admin changes'\)\}/);
  });
});

describe('the approval dialog shows what is stored for every field a change can set (review of 1.16.0)', () => {
  test('every property of every edit the assistant is offered has an entry in EDITS, so none reads "Current value not shown"', () => {
    const tools = JSON.parse(read('connector/tools.json'));
    const start = bridge.indexOf('const EDITS = {');
    const block = bridge.slice(start, bridge.indexOf('const splitCsv', start));
    assert.ok(start > 0);
    const missing = [];
    for (const t of tools) {
      const m = /^(\w+)\.(update|setStatus)$/.exec(t.name);
      if (!m) continue;
      const at = block.indexOf(`\n    ${m[1]}: {`);
      assert.ok(at >= 0, `${t.name}: no entry in EDITS`);
      // Comments are cut out and the name must stand as a KEY ("name:"), so a mention in a comment or in a column's name does not count.
      const segment = block.slice(at, block.indexOf('\n    },', at)).replace(/\/\/[^\n]*/g, '');
      Object.keys(t.inputSchema.properties).filter((k) => k !== 'id').forEach((k) => {
        if (!new RegExp(`(^|[\\s{,])${k}\\s*:`).test(segment)) missing.push(`${t.name}.${k}`);
      });
    }
    assert.deepEqual(missing, [], 'these properties would read "Current value not shown": give them an entry in EDITS in js/bridge.js');
  });
});
