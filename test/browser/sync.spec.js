/* sync.spec.js — device sync, the screen half (plan docs/plans/device-sync-architecture.md, phase 4), end to end.
 *
 * Two devices are two browser CONTEXTS (separate storage, like a PC and a tablet), sharing one stand-in cloud folder held here, in
 * the Node test process. Each page gets the cloud's functions through `exposeFunction` and an in-page adapter that calls them
 * (bytes travel as base64); the adapter is handed to the app the only way the app accepts one: window.__CFT_TEST_HOOKS__ set and
 * window.__CFT_SYNC_TEST_ADAPTER__ provided by the harness before the scripts load (see SYNC_TEST_ADAPTER in js/app.js). Nothing
 * in the app registers an adapter of its own, so without it device sync is not available and nothing of it is drawn.
 *
 * The tests run in order and build on each other (A sets up, B joins, ...), like a person's afternoon with two devices.
 */
'use strict';

const { test: nodeTest, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';
const test = (name, fn) => nodeTest(name, { timeout: 90000 }, fn);

const PASS = 'correct horse battery staple';
const READ_ONLY = 'This tab is read-only because the database is open in another tab. Device sync runs in that tab.';
const REACH = 'This change will also reach the other devices that sync with this one.';
const hint = (what) => `Turn on Admin Mode (the switch in the top bar) to ${what}.`;
const HOSTILE = '<img src=x onerror="window.__pwned=1">‮evil';

/* The stand-in cloud folder: files by reference, every call written down with the tab that made it. A device can be made to look
   signed out (its next sign-in that is not interactive fails with an "auth" error) or to hang (a listing never answers). */
function createCloud() {
  const files = new Map();
  let next = 1;
  const calls = [];
  const signedOut = new Set();
  const hanging = new Set();
  async function handle(tab, device, op, a, b) {
    calls.push({ tab, device, op });
    const fail = (kind, message) => ({ error: { kind, message } });
    switch (op) {
      case 'signIn':
        if (signedOut.has(device)) { if (!a) return fail('auth', 'Signed out.'); signedOut.delete(device); }
        return { value: null };
      case 'signOut': return { value: null };
      case 'account': return { value: 'facility@example.org' };
      case 'list':
        if (hanging.has(device)) return new Promise(() => {});
        if (signedOut.has(device)) return fail('auth', 'Signed out.');
        return { value: Array.from(files, ([ref, f]) => ({ name: f.name, ref, size: f.bytes.length })) };
      case 'get': {
        if (signedOut.has(device)) return fail('auth', 'Signed out.');
        const f = files.get(a);
        if (!f) return fail('other', 'No such file.');
        return { value: f.bytes.toString('base64') };
      }
      case 'put': {
        if (signedOut.has(device)) return fail('auth', 'Signed out.');
        const ref = 'ref-' + (next++);
        files.set(ref, { name: a, bytes: Buffer.from(b, 'base64') });
        return { value: ref };
      }
      case 'remove': files.delete(a); return { value: null };
      default: return fail('other', 'Unknown operation ' + op);
    }
  }
  return {
    handle, calls, files,
    names: () => Array.from(files.values(), (f) => f.name).sort(),
    callsBy: (tab) => calls.filter((c) => c.tab === tab),
    signOut: (device) => signedOut.add(device),
    hang: (device) => hanging.add(device),
  };
}

/* Runs in the page before any script: the test hook and the adapter, which forwards each operation to the cloud above. */
function pageAdapter(device) {
  window.__CFT_TEST_HOOKS__ = true;
  window.__tabId = Math.random().toString(36).slice(2);
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = (t) => { const s = atob(t); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
  const call = async (op, a, b) => {
    const r = await window.__syncCloud(window.__tabId, device, op, a, b);
    if (r && r.error) { const e = new Error(r.error.message); e.kind = r.error.kind; throw e; }
    return r ? r.value : undefined;
  };
  window.__CFT_SYNC_TEST_ADAPTER__ = {
    id: 'standin', label: 'Stand-In Cloud',
    signIn: (o) => call('signIn', !!(o && o.interactive)),
    signOut: () => call('signOut'),
    account: () => call('account'),
    list: (prefix) => call('list', prefix || ''),
    get: async (ref) => unb64(await call('get', ref)).buffer,
    put: (name, bytes) => call('put', name, b64(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))),
    remove: (ref) => call('remove', ref),
  };
}

describe('device sync: the Settings card, the indicator and the conflict dialog, on two devices', { skip }, () => {
  let browser; let srv; let cloud;
  const devices = {};
  const errors = [];

  async function device(label, { adapter = true, url = '/index.html' } = {}) {
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem', acceptDownloads: true });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    if (adapter) {
      await ctx.exposeFunction('__syncCloud', (tab, dev, op, a, b) => cloud.handle(tab, dev, op, a, b));
      await ctx.addInitScript(pageAdapter, label);
    }
    const page = await open(ctx, url);
    const d = { label, ctx, page };
    devices[label] = d;
    return d;
  }
  async function open(ctx, url = '/index.html') {
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + url);
    await waitForAppReady(page);
    return page;
  }

  const admin = (page, on) => page.evaluate((v) => { UI.storage.setItem('admin-mode', v ? '1' : '0'); App.refresh(); }, on);
  const settings = (page) => page.evaluate(() => App.route('settings'));
  const lastToast = (page) => page.evaluate(() => { const all = document.querySelectorAll('#toasts .toast span:last-child'); return all.length ? all[all.length - 1].textContent : ''; });
  const toasts = (page) => page.evaluate(() => [...document.querySelectorAll('#toasts .toast span:last-child')].map((t) => t.textContent));
  const clearToasts = (page) => page.evaluate(() => { document.getElementById('toasts').innerHTML = ''; });
  const status = (page) => page.evaluate(() => Sync.status());
  const syncNow = (page) => page.evaluate(() => Sync.syncNow());
  const modalCount = (page) => page.evaluate(() => document.querySelectorAll('.modal').length);
  const indicator = (page) => page.evaluate(() => { const el = document.getElementById('sync-indicator'); return el ? el.querySelector('.txt').textContent : null; });
  const addProject = (page, code, title) => page.evaluate(([c, t]) => DB.run("INSERT INTO projects (code, title, status) VALUES (?, ?, 'Active')", [c, t]), [code, title]);
  const setTitle = (page, code, title) => page.evaluate(([c, t]) => DB.run('UPDATE projects SET title = ? WHERE code = ?', [t, c]), [code, title]);
  const titleOf = (page, code) => page.evaluate((c) => { const r = DB.row('SELECT title FROM projects WHERE code = ?', [c]); return r ? r.title : null; }, code);
  const dump = (page) => page.evaluate(() => JSON.stringify({
    projects: DB.rows('SELECT code, title FROM projects ORDER BY code'),
    files: DB.rows('SELECT name, path FROM files ORDER BY path'),
    people: DB.rows('SELECT name FROM people ORDER BY name'),
  }));
  const tabOf = (page) => page.evaluate(() => window.__tabId);
  const waitState = (page, state) => page.waitForFunction((s) => Sync.status().state === s, state, { timeout: 20000 });
  // Switches a disabled control on again from the page (what a person with the developer tools can do) and clicks it.
  const force = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); el.disabled = false; el.click(); }, sel);

  async function fillNameAndPass(page, name, pass, again) {
    await page.fill('#sync-device-name', name);
    await page.fill(again === undefined ? '#sync-join-pass' : '#sync-pass', pass);
    if (again !== undefined) await page.fill('#sync-pass-again', again);
  }

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    cloud = createCloud();
  });
  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  test('with no cloud storage built in: no card, no indicator, and the Settings screen is exactly what it was', async () => {
    const d = await device('plain', { adapter: false });
    const p = d.page;
    await settings(p);
    assert.equal((await status(p)).available, false);
    assert.equal(await p.locator('#device-sync-card').count(), 0);
    assert.equal(await p.locator('#sync-indicator').count(), 0);
    const same = await p.evaluate(() => {
      const withSync = Views.settings();
      const S = window.Sync; window.Sync = undefined;
      try { return withSync === Views.settings(); } finally { window.Sync = S; }
    });
    assert.ok(same, 'the screen draws the same HTML as with no sync code at all');
    assert.deepEqual(errors, []);
  });

  test('the demo sandbox draws no card and never calls the cloud storage, even with one handed over', async () => {
    const d = await device('demo', { url: '/index.html?demo=1' });
    const p = d.page;
    await p.waitForTimeout(800);
    await p.evaluate(() => UI.stopTour && UI.stopTour());
    await settings(p);
    assert.equal((await status(p)).available, false);
    assert.equal(await p.locator('#device-sync-card').count(), 0);
    assert.equal(await p.locator('#sync-indicator').count(), 0);
    await p.evaluate(() => Sync.syncNow());
    assert.deepEqual(cloud.callsBy(await tabOf(p)), []);
    await d.ctx.close();
  });

  test('set up on A with Admin Mode, join on B (empty): B receives A\'s data; a passphrase too short or typed twice differently is refused', async () => {
    const A = (await device('A')).page;
    const B = (await device('B')).page;
    await addProject(A, 'ALPHA', 'Alpha');
    await settings(A);
    // Before: the card offers set-up, disabled without Admin Mode.
    const btn = await A.evaluate(() => { const b = document.querySelector('#device-sync-card [data-act="sync-setup"]'); return { disabled: b.disabled, title: b.title, text: b.textContent.trim() }; });
    assert.deepEqual(btn, { disabled: true, title: hint('set up or join device sync'), text: 'Set Up Device Sync' });
    assert.equal(await A.locator('#sync-indicator').count(), 0, 'no indicator while sync is off');
    await admin(A, true);
    await A.click('#device-sync-card [data-act="sync-setup"]');
    await A.waitForSelector('#sync-setup-form');
    assert.match(await A.textContent('#sync-forgotten'), /cannot be recovered/);
    assert.match(await A.textContent('#sync-setup-form'), /At least 12 characters/);
    assert.equal(await A.getAttribute('#sync-pass', 'type'), 'password');
    await A.click('[data-act="sync-pass-toggle"]');
    assert.equal(await A.getAttribute('#sync-pass', 'type'), 'text');
    await A.click('[data-act="sync-pass-toggle"]');
    assert.equal(await A.getAttribute('#sync-pass', 'type'), 'password');
    await fillNameAndPass(A, 'PC', 'eleven char', 'eleven char');
    await A.click('[data-act="sync-setup-save"]');
    assert.equal(await lastToast(A), 'A passphrase needs at least 12 characters.');
    await fillNameAndPass(A, 'PC', PASS, PASS + 'x');
    await A.click('[data-act="sync-setup-save"]');
    assert.equal(await lastToast(A), 'The two passphrases are not the same.');
    assert.equal((await status(A)).enabled, false);
    assert.deepEqual(cloud.names(), []);
    await fillNameAndPass(A, 'PC', PASS, PASS);
    await A.click('[data-act="sync-setup-save"]');
    await A.waitForSelector('#sync-setup-form', { state: 'detached' });
    await waitState(A, 'synced');
    const toastsA = await toasts(A);
    assert.ok(toastsA.every((t) => !t.includes(PASS)), 'the passphrase is never in a toast');
    assert.equal(cloud.names().filter((n) => n.startsWith('snap-')).length, 1);
    assert.equal(cloud.names().filter((n) => n.startsWith('key-')).length, 1);
    assert.ok(!cloud.names().some((n) => /PC|Alpha/.test(n)));
    await A.waitForSelector('#device-sync-card[data-sync-state="synced"]');
    const details = await A.textContent('#sync-details');
    assert.match(details, /Stand-In Cloud/); assert.match(details, /facility@example\.org/); assert.match(details, /PC/);
    assert.equal(await indicator(A), 'Synced');

    // B: a wrong passphrase is refused and nothing is stored; the right one joins and B receives A's data.
    await settings(B);
    await admin(B, true);
    await B.click('#device-sync-card [data-act="sync-setup"]');
    await B.waitForSelector('#sync-join-form');
    await fillNameAndPass(B, 'Tablet', 'not the passphrase at all');
    await B.click('[data-act="sync-join-save"]');
    await B.waitForFunction(() => [...document.querySelectorAll('#toasts .toast')].some((t) => t.textContent.includes('The passphrase is not right.')));
    assert.equal(await B.locator('#sync-join-form').count(), 1, 'the dialog stays open');
    assert.equal(await B.evaluate(() => document.getElementById('sync-join-pass').classList.contains('is-invalid')), true);
    assert.equal((await status(B)).enabled, false);
    await fillNameAndPass(B, 'Tablet', PASS);
    await B.click('[data-act="sync-join-save"]');
    await B.waitForSelector('#sync-join-form', { state: 'detached' });
    await B.waitForFunction(() => { const r = DB.row("SELECT title FROM projects WHERE code = 'ALPHA'"); return r && r.title === 'Alpha'; });
    await waitState(B, 'synced');
    assert.equal(await indicator(B), 'Synced');
    assert.equal(await dump(A), await dump(B));
    assert.deepEqual(errors, []);
  });

  test('an edit on A appears on B after a check, with a toast naming A; a check that finds nothing never shows "Syncing"', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await addProject(A, 'BETA', 'Beta');
    assert.equal((await syncNow(A)).state, 'synced');
    await clearToasts(B);
    await B.evaluate(() => {
      window.__labels = [];
      new MutationObserver(() => { const el = document.getElementById('sync-indicator'); if (el) window.__labels.push(el.querySelector('.txt').textContent); })
        .observe(document.querySelector('.topbar'), { subtree: true, childList: true, characterData: true, attributes: true });
    });
    assert.equal((await syncNow(B)).state, 'synced');
    assert.equal(await titleOf(B, 'BETA'), 'Beta');
    assert.ok((await toasts(B)).includes('Updated with changes from PC.'));
    await B.evaluate(() => { window.__labels = []; });
    await syncNow(B); await syncNow(B);
    assert.deepEqual(await B.evaluate(() => window.__labels.filter((l) => l !== 'Synced')), [], 'a check that only looks never changes the indicator');
    assert.equal(await dump(A), await dump(B));
  });

  test('a receive waits while an Edit dialog is open and is applied once it closes; what was typed and saved there is kept, never overwritten', async () => {
    const A = devices.A.page; const B = devices.B.page;
    const id = await B.evaluate(() => DB.row("SELECT id FROM projects WHERE code = 'ALPHA'").id);
    await B.evaluate((pid) => App.route('project', pid), id);
    await B.click('.main [data-act="edit-project"]');
    await B.waitForSelector('#ep-title');
    await setTitle(A, 'ALPHA', 'Alpha 2');
    await syncNow(A);
    assert.equal((await syncNow(B)).state, 'update-ready');
    assert.equal(await titleOf(B, 'ALPHA'), 'Alpha', 'nothing was replaced under the open dialog');
    assert.equal(await indicator(B), 'Update Ready');
    await B.click('.modal [data-act="close"]');
    await B.waitForFunction(() => DB.row("SELECT title FROM projects WHERE code = 'ALPHA'").title === 'Alpha 2');
    await waitState(B, 'synced');

    // Typed in the dialog and saved while a copy waits: the person's save stands, the waiting copy is not applied over it, and the
    // two changes are a question to settle (the next test settles it).
    await B.click('.main [data-act="edit-project"]');
    await B.waitForSelector('#ep-title');
    assert.equal(await B.inputValue('#ep-title'), 'Alpha 2');
    await setTitle(A, 'ALPHA', 'Alpha 3 from PC');
    await syncNow(A);
    assert.equal((await syncNow(B)).state, 'update-ready');
    await B.fill('#ep-title', 'Alpha typed on Tablet');
    await B.click('.modal [data-act="ep-save"]');
    await B.waitForSelector('#ep-title', { state: 'detached' });
    await waitState(B, 'conflict');
    assert.equal(await titleOf(B, 'ALPHA'), 'Alpha typed on Tablet');
    assert.equal(await indicator(B), 'Needs Attention');
    assert.deepEqual(errors, []);
  });

  test('both changed: the dialog shows both sides; Keep This Device\'s Data ends with both devices identical', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await admin(B, false);
    await B.click('#sync-indicator');
    await B.waitForSelector('#device-sync-card[data-sync-state="conflict"]');
    const resolve = await B.evaluate(() => { const b = document.querySelector('#device-sync-card [data-act="sync-resolve"]'); return { disabled: b.disabled, title: b.title }; });
    assert.deepEqual(resolve, { disabled: true, title: hint('choose which synced data to keep') });
    await admin(B, true);
    await B.click('#device-sync-card [data-act="sync-resolve"]');
    await B.waitForSelector('#sync-conflict');
    // A danger dialog: the red button is Cancel.
    assert.equal(await B.evaluate(() => document.querySelector('.modal .foot [data-act="close"]').classList.contains('btn-danger')), true);
    assert.match(await B.textContent('#sync-conflict-reason'), /both changed the data/);
    const sides = await B.evaluate(() => ({ mine: document.getElementById('sync-side-mine').innerText, theirs: document.getElementById('sync-side-theirs').innerText }));
    assert.match(sides.mine, /Tablet/); assert.match(sides.theirs, /PC/);
    for (const label of ['Projects', 'People', 'Instruments', 'Bookings', 'Milestones', 'Newest Booking']) { assert.match(sides.mine, new RegExp(label)); assert.match(sides.theirs, new RegExp(label)); }
    assert.match(sides.theirs, /Sent/);
    await B.click('.modal [data-act="sync-keep-mine"]');
    await B.waitForSelector('#sync-conflict', { state: 'detached' });
    await waitState(B, 'synced');
    await syncNow(A);
    assert.equal(await titleOf(A, 'ALPHA'), 'Alpha typed on Tablet');
    assert.equal(await dump(A), await dump(B));
    assert.equal((await status(A)).state, 'synced');
  });

  test('both changed again: Use the Other Device\'s Data downloads a backup of this device first, then both devices are identical', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await addProject(A, 'AONLY', 'Only on PC');
    await syncNow(A);
    await addProject(B, 'BONLY', 'Only on Tablet');
    assert.equal((await syncNow(B)).state, 'conflict');
    await settings(B);
    await B.click('#device-sync-card [data-act="sync-resolve"]');
    await B.waitForSelector('#sync-conflict');
    const download = B.waitForEvent('download');
    await B.click('.modal [data-act="sync-use-theirs"]');
    const file = await download;
    assert.match(file.suggestedFilename(), /^core-facility-pre-sync-backup-\d{4}-\d{2}-\d{2}\.json$/);
    const backup = JSON.parse(fs.readFileSync(await file.path(), 'utf8'));
    assert.equal(backup.kind, 'core-facility-backup');
    assert.ok(Buffer.from(backup.db).includes('Only on Tablet'), 'the backup holds what this device is about to give up');
    await B.waitForFunction(() => !DB.row("SELECT 1 AS x FROM projects WHERE code = 'BONLY'") && !!DB.row("SELECT 1 AS x FROM projects WHERE code = 'AONLY'"));
    await waitState(B, 'synced');
    assert.equal(await dump(A), await dump(B));
    await syncNow(A);
    assert.equal(await dump(A), await dump(B));
    assert.deepEqual(errors, []);
  });

  test('the cloud copy changes while the person decides: nothing is done with the old answer, and the dialog opens again on the new situation', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await addProject(A, 'DELTA', 'Delta from PC');
    await syncNow(A);
    await addProject(B, 'DELTAB', 'Delta from Tablet');
    assert.equal((await syncNow(B)).state, 'conflict');
    await settings(B);
    await B.click('#device-sync-card [data-act="sync-resolve"]');
    await B.waitForSelector('#sync-conflict');
    // While the dialog is open, the PC sends again.
    await addProject(A, 'EPSILON', 'Epsilon from PC');
    await syncNow(A);
    await clearToasts(B);
    await B.click('.modal [data-act="sync-keep-mine"]');
    await B.waitForFunction(() => [...document.querySelectorAll('#toasts .toast')].some((t) => t.textContent.includes('The cloud copy changed while you were deciding.')));
    await B.waitForSelector('#sync-conflict');
    assert.equal(await modalCount(B), 1, 'one dialog, drawn again');
    assert.equal(await titleOf(A, 'DELTAB'), null, 'the old answer was not carried out');
    await B.click('.modal [data-act="sync-keep-mine"]');
    await B.waitForSelector('#sync-conflict', { state: 'detached' });
    await waitState(B, 'synced');
    await syncNow(A);
    assert.equal(await dump(A), await dump(B));
    assert.equal(await titleOf(A, 'DELTAB'), 'Delta from Tablet');
    assert.equal(await titleOf(A, 'EPSILON'), null, 'keeping this device\'s data replaced the PC\'s newer change, as the dialog said');
  });

  test('without Admin Mode every gated act is refused, even from a control switched back on; Sync Now stays open', async () => {
    const B = devices.B.page;
    const tab = await tabOf(B);
    await admin(B, false);
    await settings(B);
    for (const [act, what] of [['sync-change-passphrase', 'change the sync passphrase'], ['sync-reset', 'reset the cloud copy']]) {
      const el = await B.evaluate((a) => { const b = document.querySelector(`#device-sync-card [data-act="${a}"]`); return { disabled: b.disabled, gate: b.getAttribute('data-admin-gate'), title: b.title }; }, act);
      assert.deepEqual(el, { disabled: true, gate: what, title: hint(what) }, act);
    }
    assert.match(await B.textContent('#sync-admin-note'), /need Admin Mode\. Sync Now, Reconnect and turning sync off never do\./);
    const before = cloud.callsBy(tab).length;
    const gated = {
      'sync-setup': 'set up or join device sync', 'sync-setup-save': 'set up or join device sync', 'sync-join-save': 'set up or join device sync',
      'sync-change-passphrase': 'change the sync passphrase', 'sync-passphrase-save': 'change the sync passphrase',
      'sync-reset': 'reset the cloud copy', 'sync-reset-save': 'reset the cloud copy',
      'sync-resolve': 'choose which synced data to keep', 'sync-keep-mine': 'choose which synced data to keep', 'sync-use-theirs': 'choose which synced data to keep',
    };
    for (const [act, what] of Object.entries(gated)) {
      await clearToasts(B);
      const sel = `#device-sync-card [data-act="${act}"]`;
      if (await B.locator(sel).count()) await force(B, sel);
      else {
        await B.evaluate((a) => {
          document.body.insertAdjacentHTML('beforeend', `<button id="gate-probe" data-act="${a}"></button>`);
          document.getElementById('gate-probe').click();
          document.getElementById('gate-probe').remove();
        }, act);
      }
      await B.waitForTimeout(30);
      assert.equal(await lastToast(B), hint(what), act);
      assert.equal(await modalCount(B), 0, `${act}: nothing opened`);
    }
    assert.equal(cloud.callsBy(tab).length, before, 'no gated act reached the cloud');
    await clearToasts(B);
    await B.click('#device-sync-card [data-act="sync-now"]');
    await B.waitForFunction(() => document.querySelectorAll('#toasts .toast').length > 0);
    assert.equal(await lastToast(B), 'Up to date.');
    assert.ok(cloud.callsBy(tab).length > before, 'Sync Now ran');
  });

  test('signed out: the indicator says Reconnect to Sync, and clicking it reconnects (no Admin Mode needed)', async () => {
    const B = devices.B.page;
    await admin(B, false);
    cloud.signOut('B');
    assert.equal((await syncNow(B)).state, 'needs-sign-in');
    assert.equal(await indicator(B), 'Reconnect to Sync');
    await settings(B);
    const rc = await B.evaluate(() => { const b = document.querySelector('#device-sync-card [data-act="sync-reconnect"]'); return b && !b.disabled; });
    assert.equal(rc, true, 'Reconnect is open without Admin Mode');
    await B.click('#sync-indicator');
    await waitState(B, 'synced');
    assert.equal(await indicator(B), 'Synced');
  });

  test('a hostile device name is shown as text, its hidden characters made visible, in the toast and in the conflict dialog', async () => {
    const A = devices.A.page; const B = devices.B.page;
    const C = (await device('C')).page;
    await settings(C);
    await admin(C, true);
    await C.click('#device-sync-card [data-act="sync-setup"]');
    await C.waitForSelector('#sync-join-form');
    await fillNameAndPass(C, HOSTILE, PASS);
    await C.click('[data-act="sync-join-save"]');
    await C.waitForSelector('#sync-join-form', { state: 'detached' });
    await C.waitForFunction(() => !!DB.row("SELECT 1 AS x FROM projects WHERE code = 'AONLY'"));
    await waitState(C, 'synced');
    assert.match(await C.textContent('#sync-details'), /<img src=x onerror="window\.__pwned=1">\[RLO\]evil/);
    await addProject(C, 'CONE', 'From C');
    await syncNow(C);
    await clearToasts(B);
    await syncNow(B);
    assert.ok((await toasts(B)).includes('Updated with changes from <img src=x onerror="window.__pwned=1">[RLO]evil.'), JSON.stringify(await toasts(B)));
    await setTitle(C, 'CONE', 'From C, again');
    await syncNow(C);
    await addProject(B, 'BTWO', 'Tablet again');
    assert.equal((await syncNow(B)).state, 'conflict');
    await admin(B, true);
    await settings(B);
    await B.click('#device-sync-card [data-act="sync-resolve"]');
    await B.waitForSelector('#sync-conflict');
    const shown = await B.evaluate(() => ({
      text: document.getElementById('sync-side-theirs').textContent,
      imgs: document.querySelectorAll('.modal img, #toasts img').length,
      pwned: window.__pwned,
    }));
    assert.match(shown.text, /<img src=x onerror="window\.__pwned=1">\[RLO\]evil/);
    assert.equal(shown.imgs, 0);
    assert.equal(shown.pwned, undefined);
    assert.ok(!shown.text.includes('‮'));
    await B.click('.modal [data-act="sync-keep-mine"]');
    await waitState(B, 'synced');
    await syncNow(C); await syncNow(A);
    assert.equal(await dump(A), await dump(B));
    assert.equal(await dump(C), await dump(B));
    await devices.C.ctx.close();
    assert.deepEqual(errors, []);
  });

  test('an attachment added on A opens on B', async () => {
    const A = devices.A.page; const B = devices.B.page;
    const id = await A.evaluate(() => DB.row("SELECT id FROM projects WHERE code = 'ALPHA'").id);
    await A.evaluate((pid) => App.route('project', pid), id);
    await A.click('.main [data-act="add-file"]');
    await A.setInputFiles('#f-file', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello from the PC') });
    await A.click('.modal [data-act="f-save"]');
    await A.waitForSelector('#f-file', { state: 'detached' });
    await syncNow(A);
    assert.equal(cloud.names().filter((n) => n.startsWith('file-')).length, 1);
    assert.ok(!cloud.names().some((n) => n.includes('notes')), 'the file\'s real name is not in the cloud folder');
    await syncNow(B);
    await B.evaluate((pid) => App.route('project', pid), id);
    const download = B.waitForEvent('download');
    await B.click('.main [data-act="download-file"][data-name="notes.txt"]');
    const file = await download;
    assert.equal(fs.readFileSync(await file.path(), 'utf8'), 'hello from the PC');
    assert.equal(await dump(A), await dump(B));
  });

  test('a second tab on the same device is read-only, says so on the card, and never syncs', async () => {
    const A = devices.A;
    const A2 = await open(A.ctx);
    await A2.waitForFunction(() => DB.isReadOnly === true);
    const tab = await tabOf(A2);
    await settings(A2);
    await A2.waitForSelector('#device-sync-card #sync-read-only');
    assert.equal(await A2.textContent('#sync-read-only'), READ_ONLY);
    const btn = await A2.evaluate(() => { const b = document.querySelector('#device-sync-card [data-act="sync-now"]'); return { disabled: b.disabled, title: b.title }; });
    assert.deepEqual(btn, { disabled: true, title: READ_ONLY });
    assert.equal(await A2.locator('#device-sync-card [data-act="sync-setup"], #device-sync-card [data-act="sync-off"]').count(), 0);
    await force(A2, '#device-sync-card [data-act="sync-now"]');
    assert.equal(await lastToast(A2), READ_ONLY);
    assert.equal(await A2.locator('#sync-indicator').count(), 0);
    await A2.evaluate(() => Sync.syncNow());
    await A2.waitForTimeout(1500);
    assert.deepEqual(cloud.callsBy(tab), [], 'the read-only tab never spoke to the cloud');
    await A2.close();
  });

  test('reloading each device keeps it syncing without asking for the passphrase', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await A.reload(); await waitForAppReady(A);
    await B.reload(); await waitForAppReady(B);
    for (const p of [A, B]) {
      const s = await status(p);
      assert.equal(s.enabled, true);
      assert.equal(await modalCount(p), 0, 'nothing is asked');
    }
    await waitState(A, 'synced'); await waitState(B, 'synced');
    await addProject(A, 'GAMMA', 'Gamma after reload');
    await syncNow(A);
    await syncNow(B);
    assert.equal(await titleOf(B, 'GAMMA'), 'Gamma after reload');
    assert.equal(await indicator(B), 'Synced');
  });

  test('Clear All Data and Restore Backup say the change reaches the other devices, only while sync is on', async () => {
    const A = devices.A.page; const plain = devices.plain.page;
    const backupJson = await A.evaluate(async () => JSON.stringify(await DB.buildBackup()));
    for (const [p, on] of [[A, true], [plain, false]]) {
      await admin(p, true);
      await settings(p);
      await p.click('[data-act="clear-data"]');
      await p.waitForSelector('.modal [data-act="no"]');
      const body = await p.textContent('.modal .body');
      assert.equal(body.includes(REACH), on, `Clear All Data, sync ${on ? 'on' : 'off'}`);
      await p.click('.modal [data-act="no"]');
      const chooser = p.waitForEvent('filechooser');
      await p.click('[data-act="restore"]');
      await (await chooser).setFiles({ name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(backupJson) });
      await p.waitForSelector('.modal [data-act="no"]');
      const rbody = await p.textContent('.modal .body');
      assert.match(rbody, /Restoring will replace/);
      assert.equal(rbody.includes(REACH), on, `Restore Backup, sync ${on ? 'on' : 'off'}`);
      await p.click('.modal [data-act="no"]');
      await admin(p, false);
    }
  });

  test('turning sync off says what stays, keeps the data and the cloud copy, and needs no Admin Mode', async () => {
    const B = devices.B.page;
    await admin(B, false);
    await settings(B);
    const before = await dump(B);
    const names = cloud.names();
    await B.click('#device-sync-card [data-act="sync-off"]');
    await B.waitForSelector('.modal [data-act="yes"]');
    const body = await B.textContent('.modal .body');
    assert.match(body, /The data on this device stays as it is, and so does the copy in the cloud storage/);
    await B.click('.modal [data-act="yes"]');
    await B.waitForSelector('#device-sync-card[data-sync-state="off"]');
    assert.equal((await status(B)).enabled, false);
    assert.equal(await dump(B), before);
    assert.deepEqual(cloud.names(), names);
    assert.equal(await B.locator('#sync-indicator').count(), 0);
  });

  test('the first screen waits for the cloud at most 3 seconds, and not at all while sync is off', async () => {
    const A = devices.A.page;
    cloud.hang('A');
    const t0 = Date.now();
    await A.reload();
    await waitForAppReady(A);
    const took = Date.now() - t0;
    assert.ok(took >= 2500, `the first screen waited for the check (${took} ms)`);
    assert.ok(took < 5000, `boot took ${took} ms with a cloud that never answers`);
    assert.equal((await status(A)).enabled, true);
    // B has sync off: its boot calls nothing at all.
    const B = devices.B.page;
    await B.reload();
    await waitForAppReady(B);
    const tab = await tabOf(B);
    await B.waitForTimeout(500);
    assert.deepEqual(cloud.callsBy(tab), []);
    assert.deepEqual(errors, []);
  });
});
