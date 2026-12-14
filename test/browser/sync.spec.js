/* sync.spec.js — device sync, the screen half (plan docs/plans/device-sync-architecture.md, phase 4), end to end.
 *
 * Two devices are two browser CONTEXTS (separate storage, like a PC and a tablet), sharing one stand-in cloud folder held here, in
 * the Node test process. Each page gets the cloud's functions through `exposeFunction` and an in-page adapter that calls them
 * (bytes travel as base64); the adapter is handed to the app the only way the app accepts one: window.__CFT_TEST_HOOKS__ set and
 * window.__CFT_SYNC_TEST_ADAPTER__ provided by the harness before the scripts load (see SYNC_TEST_ADAPTER in js/app.js). The one
 * cloud storage the app ships, Google Drive (js/sync-gdrive.js), stands aside when a harness hands one over, so the stand-in is the
 * only cloud these devices see. Google Drive itself is tested in sync-gdrive.spec.js.
 *
 * The tests run in order and build on each other (A sets up, B joins, ...), like a person's afternoon with two devices.
 */
'use strict';

const { test: nodeTest, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');
const { CODE, fakeHelper } = require('./helpers/assistant-helper');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';
const test = (name, fn) => nodeTest(name, { timeout: 90000 }, fn);

const PASS = 'correct horse battery staple';
const READ_ONLY = 'This tab is read-only because the database is open in another tab. Device sync runs in that tab.';
const REACH = 'This change will also reach the other devices that sync with this one.';
const CLEAR = 'Device Sync will be turned off on this device first, so this is not sent to your other devices: they and the cloud copy keep their data.';
const hint = (what) => `Turn on Admin Mode (the switch in the top bar) to ${what}.`;
const HOSTILE = '<img src=x onerror="window.__pwned=1">‮evil';

/* The stand-in cloud folder: files by reference, every call written down with the tab that made it. A device can be made to look
   signed out (its next sign-in that is not interactive fails with an "auth" error) or to hang (a listing never answers), or slow
   (each file it downloads or uploads takes `ms`, or its size at `bytesPerSecond` and at least `minMs`, reported to the engine in `steps`
   as a real provider may: see pageAdapter). */
function createCloud() {
  const files = new Map();
  const slow = new Map();        // device -> { ms, steps }
  let next = 1;
  const calls = [];
  const signedOut = new Set();
  const hanging = new Set();
  const frozen = new Map();      // device -> the refs its listing still shows (a listing that lags behind the folder)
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
        return { value: Array.from(files, ([ref, f]) => ({ name: f.name, ref, size: f.bytes.length })).filter((e) => !frozen.has(device) || frozen.get(device).has(e.ref)) };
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
        if (frozen.has(device)) frozen.get(device).add(ref);
        return { value: ref };
      }
      case 'remove': files.delete(a); return { value: null };
      case 'slowness': return { value: slow.get(device) || null };
      default: return fail('other', 'Unknown operation ' + op);
    }
  }
  return {
    handle, calls, files,
    names: () => Array.from(files.values(), (f) => f.name).sort(),
    callsBy: (tab) => calls.filter((c) => c.tab === tab),
    signOut: (device) => signedOut.add(device),
    freeze: (device) => frozen.set(device, new Set(files.keys())),
    unfreeze: (device) => frozen.delete(device),
    // Damages the newest copy (the snapshot with the highest counter): it can no longer be opened.
    damageNewest: () => {
      const snaps = Array.from(files.values()).filter((f) => f.name.startsWith('snap-')).sort((x, y) => (x.name < y.name ? 1 : -1));
      const f = snaps[0];
      f.bytes = Buffer.from(f.bytes);
      for (let i = 40; i < 60 && i < f.bytes.length; i++) f.bytes[i] ^= 0xff;
      return f.name;
    },
    hang: (device) => hanging.add(device),
    slow: (device, settings) => { if (settings) slow.set(device, settings); else slow.delete(device); },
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
  // A slow cloud: the file takes its time, and the engine is told how far along it is (the optional onProgress of plan section 8).
  const drip = async (size, opts) => {
    const s = await call('slowness');
    if (!s) return;
    for (let k = 1; k <= s.steps; k++) {
      await new Promise((r) => setTimeout(r, (s.ms !== undefined ? s.ms : Math.max(s.minMs || 0, (size / s.bytesPerSecond) * 1000)) / s.steps));
      if (opts && typeof opts.onProgress === 'function') opts.onProgress(Math.floor((size * k) / s.steps));
    }
  };
  window.__CFT_SYNC_TEST_ADAPTER__ = {
    id: 'standin', label: 'Stand-In Cloud',
    signIn: (o) => call('signIn', !!(o && o.interactive)),
    signOut: () => call('signOut'),
    account: () => call('account'),
    list: (prefix) => call('list', prefix || ''),
    get: async (ref, opts) => { const u = unb64(await call('get', ref)); await drip(u.length, opts); return u.buffer; },
    put: async (name, bytes, opts) => { const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes); await drip(u.length, opts); return call('put', name, b64(u)); },
    remove: (ref) => call('remove', ref),
  };
}

describe('device sync: the Settings card, the indicator and the conflict dialog, on two devices', { skip }, () => {
  let browser; let srv; let cloud;
  const devices = {};
  const errors = [];

  async function device(label, { adapter = true, url = '/index.html', viewport = null } = {}) {
    const ctx = await browser.newContext(Object.assign({ timezoneId: 'Asia/Jerusalem', acceptDownloads: true }, viewport ? { viewport } : {}));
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
  // Every device checks in turn until all hold the same data and are in step; a question is a failure here.
  async function settleAll(pages) {
    for (let round = 0; round < 6; round++) {
      for (const p of pages) {
        const st = await syncNow(p);
        assert.notEqual(st.state, 'conflict', 'no device is asked anything while the others catch up');
      }
      const dumps = await Promise.all(pages.map(dump));
      const states = await Promise.all(pages.map(async (p) => (await status(p)).state));
      if (dumps.every((d) => d === dumps[0]) && states.every((x) => x === 'synced')) return dumps[0];
    }
    assert.fail('the devices did not end up the same');
  }
  const waitState = (page, state) => page.waitForFunction((s) => Sync.status().state === s, state, { timeout: 20000 });
  // "Use the Other Device's Data" asks, once the backup file was handed over, whether the person has it: the yes.
  async function confirmReplace(page) {
    await page.waitForSelector('#sync-backup-check');
    await page.click('[data-sync-answer="replace"]');
  }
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

  // Changed in phase 5 (deliberately): until then no cloud storage was built in and this test proved the card was not drawn at all.
  // Google Drive is built in now, so without a stand-in the card IS drawn, offering Google Drive, and set-up waits for a Google Client
  // ID; there is still no indicator while sync is off, and a page without the sync code still draws Settings.
  // Changed again with the folder connection (deliberately, the owner's ruling): two connections are built in, the folder first, so
  // the card offers the choice with the folder chosen and no Google Client ID box until Google Drive directly is chosen.
  test('without a stand-in cloud: the choice of connection (the folder first), the Google Client ID only for Google Drive directly, no indicator, and the stand-in is not mixed in', async () => {
    const d = await device('plain', { adapter: false });
    const p = d.page;
    await settings(p);
    const s = await status(p);
    assert.equal(s.available, true);
    assert.equal(s.enabled, false);
    assert.equal(s.adapterId, 'folder');
    assert.deepEqual(await p.evaluate(() => Sync.adapters()), [
      { id: 'folder', label: 'A Folder on This Device', noun: 'the sync folder', unavailable: '' },
      { id: 'gdrive', label: 'Google Drive' },
    ]);
    assert.equal(await p.locator('#device-sync-card #sync-choices input[value="folder"]:checked').count(), 1);
    assert.equal(await p.locator('#device-sync-card #sync-gdrive-client-id').count(), 0);
    await p.click('#device-sync-card #sync-choices input[value="gdrive"]');
    assert.equal(await p.locator('#device-sync-card #sync-gdrive-client-id').count(), 1);
    assert.equal(await p.locator('#sync-indicator').count(), 0);
    await admin(p, true);
    assert.equal(await p.getAttribute('#device-sync-card [data-act="sync-setup"]', 'title'), 'Save a Google Client ID above first.');
    assert.equal(await p.isDisabled('#device-sync-card [data-act="sync-setup"]'), true);
    await admin(p, false);
    const drawn = await p.evaluate(() => {
      const S = window.Sync; window.Sync = undefined;
      try { return Views.settings().includes('device-sync-card'); } finally { window.Sync = S; }
    });
    assert.equal(drawn, false, 'without the sync code Settings draws no card');
    // A device handed a stand-in sees only the stand-in: Google Drive stands aside.
    const A = await device('peek');
    assert.deepEqual(await A.page.evaluate(() => Sync.adapters()), [{ id: 'standin', label: 'Stand-In Cloud' }]);
    await A.ctx.close();
    delete devices.peek;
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
    // Nothing is replaced before the person says they have the file.
    await B.waitForSelector('#sync-backup-check');
    assert.match(await B.textContent('#sync-backup-where'), /core-facility-pre-sync-backup-\d{4}-\d{2}-\d{2}\.json, was sent to this browser’s downloads\. The app cannot tell whether the browser saved it/);
    assert.ok(await B.evaluate(() => !!DB.row("SELECT 1 AS x FROM projects WHERE code = 'BONLY'")), 'still this device\'s data');
    assert.equal(await B.getAttribute('#sync-applying', 'data-reason'), 'replacing', 'the page is blocked from the click');
    await confirmReplace(B);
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
    const C = (await device('C', { viewport: { width: 768, height: 1024 } })).page;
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

  test('Restore Backup says the change reaches the other devices, and Clear All Data that sync is turned off first, only while sync is on', async () => {
    const A = devices.A.page; const plain = devices.plain.page;
    const backupJson = await A.evaluate(async () => JSON.stringify(await DB.buildBackup()));
    for (const [p, on] of [[A, true], [plain, false]]) {
      await admin(p, true);
      await settings(p);
      await p.click('[data-act="clear-data"]');
      await p.waitForSelector('.modal [data-act="no"]');
      const body = await p.textContent('.modal .body');
      assert.equal(body.includes(CLEAR), on, `Clear All Data, sync ${on ? 'on' : 'off'}`);
      assert.ok(!body.includes(REACH), 'a clear never travels');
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
    assert.equal((await status(A)).enabled, true, 'cancelling changed nothing');
  });

  /* Three devices that clash: A and B send from the same copy at the same moment (B's listing lags, so it does not see A's copy), then C
     checks. Every other device is listed with its own button; each choice ends with all three identical. */
  async function threeWayClash(tag, cEdits) {
    const A = devices.A.page; const B = devices.B.page; const C = devices.C.page;
    await settleAll([A, B, C]);
    cloud.freeze('B');
    await addProject(A, tag + 'A', tag + ' from PC');
    await syncNow(A);
    await addProject(B, tag + 'B', tag + ' from Tablet');
    await syncNow(B);
    cloud.unfreeze('B');
    if (cEdits) await addProject(C, tag + 'C', tag + ' from C');
    const s = await syncNow(C);
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'fork');
    assert.equal(s.conflict.others.length, 2);
    assert.equal(s.conflict.mine === null, !cEdits, 'this device\'s side is offered only when it holds something new');
    await admin(C, true);
    await settings(C);
    await C.click('#device-sync-card [data-act="sync-resolve"]');
    await C.waitForSelector('#sync-conflict');
    return s.conflict;
  }
  async function bothOthersListed(C, conflict) {
    const sides = await C.evaluate(() => [...document.querySelectorAll('.sync-side-other')].map((el) => ({
      id: el.dataset.syncCopy, text: el.innerText, button: (el.querySelector('[data-act="sync-use-theirs"]') || {}).textContent,
    })));
    assert.deepEqual(sides.map((x) => x.id), conflict.others.map((o) => o.id), 'every other copy is a side of its own, newest first');
    const names = sides.map((x) => (/PC/.test(x.text) ? 'PC' : /Tablet/.test(x.text) ? 'Tablet' : '?')).sort();
    assert.deepEqual(names, ['PC', 'Tablet']);
    for (const x of sides) assert.match(x.button, /^Use the Data of (PC|Tablet)$/);
    assert.equal(await C.locator('.modal .foot [data-act="sync-use-theirs"]').count(), 0, 'with several, the buttons are on the sides');
    assert.equal(await C.evaluate(() => document.querySelector('.modal .foot [data-act="close"]').classList.contains('btn-danger')), true);
  }

  test('three devices clash: every other device is listed; keeping this device\'s data ends with all three identical', async () => {
    const C = devices.C.page;
    const conflict = await threeWayClash('K1', true);
    await bothOthersListed(C, conflict);
    // At tablet width the three sides stand side by side inside the dialog.
    const boxes = await C.evaluate(() => {
      const m = document.querySelector('.modal').getBoundingClientRect();
      return { modal: { left: m.left, right: m.right }, sides: [...document.querySelectorAll('.sync-side')].map((el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: Math.round(r.top) }; }) };
    });
    assert.equal(boxes.sides.length, 3);
    assert.equal(new Set(boxes.sides.map((b) => b.top)).size, 1, 'one row of three');
    for (const b of boxes.sides) assert.ok(b.left >= boxes.modal.left && b.right <= boxes.modal.right + 0.5, 'inside the dialog');
    await C.click('.modal [data-act="sync-keep-mine"]');
    await C.waitForSelector('#sync-conflict', { state: 'detached' });
    await waitState(C, 'synced');
    const all = await settleAll([devices.A.page, devices.B.page, C]);
    assert.match(all, /K1 from C/);
    assert.doesNotMatch(all, /K1 from PC|K1 from Tablet/);
  });

  test('three devices clash: using one other device\'s data (a backup first) ends with all three identical', async () => {
    const C = devices.C.page;
    const conflict = await threeWayClash('K2', true);
    await bothOthersListed(C, conflict);
    const second = conflict.others[1];
    const download = C.waitForEvent('download');
    await C.click(`.modal [data-act="sync-use-theirs"][data-id="${second.id}"]`);
    const file = await download;
    assert.ok(Buffer.from(JSON.parse(fs.readFileSync(await file.path(), 'utf8')).db).includes('K2 from C'), 'the backup holds this device\'s data');
    await confirmReplace(C);
    await waitState(C, 'synced');
    const all = await settleAll([devices.A.page, devices.B.page, C]);
    const chosen = second.deviceName === 'PC' ? 'K2 from PC' : 'K2 from Tablet';
    assert.ok(all.includes(chosen), 'the chosen copy is everyone\'s');
    assert.doesNotMatch(all, /K2 from C/);
  });

  test('three devices clash and this device holds nothing new: no "Keep", one sentence why, and using a copy ends with all three identical', async () => {
    const C = devices.C.page;
    const conflict = await threeWayClash('K3', false);
    await bothOthersListed(C, conflict);
    assert.equal(await C.locator('.modal [data-act="sync-keep-mine"]').count(), 0);
    assert.equal(await C.locator('#sync-side-mine').count(), 0);
    assert.match(await C.textContent('#sync-mine-none'), /holds nothing that the newest copies lack/);
    const first = conflict.others[0];
    const download = C.waitForEvent('download');
    await C.click(`.modal [data-act="sync-use-theirs"][data-id="${first.id}"]`);
    await download;
    await confirmReplace(C);
    await waitState(C, 'synced');
    await settleAll([devices.A.page, devices.B.page, C]);
  });

  test('a copy that would empty this device is a question, never applied: keeping this device\'s data brings the other back', async () => {
    const A = devices.A.page; const B = devices.B.page; const C = devices.C.page;
    await settleAll([A, B, C]);
    // The PC empties itself by hand (not through Clear All Data, which turns sync off first) and sends that.
    await A.evaluate(() => { for (const t of ['meetings', 'milestones', 'files', 'project_people', 'projects', 'people', 'instruments', 'grants']) DB.run('DELETE FROM ' + t); });
    await syncNow(A);
    const before = await dump(B);
    const s = await syncNow(B);
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'would-empty');
    assert.equal(await dump(B), before, 'nothing was replaced');
    await admin(B, true);
    await settings(B);
    await B.click('#device-sync-card [data-act="sync-resolve"]');
    await B.waitForSelector('#sync-conflict');
    assert.equal(await B.textContent('#sync-conflict-reason'), 'The other device’s data was cleared. Using it would clear this device too. Nothing is changed until you choose.');
    await B.click('.modal [data-act="sync-keep-mine"]');
    await waitState(B, 'synced');
    assert.equal(await settleAll([A, B, C]), before);
  });

  test('the newest copy cannot be read: it cannot be chosen, and keeping this device\'s data replaces it', async () => {
    const A = devices.A.page; const B = devices.B.page; const C = devices.C.page;
    const before = await dump(B);
    await addProject(A, 'BROKEN', 'Sent, then damaged');
    await syncNow(A);
    cloud.damageNewest();
    const s = await syncNow(B);
    assert.equal(s.state, 'conflict');
    assert.equal(s.conflict.reason, 'unreadable');
    assert.ok(s.conflict.mine, 'keeping this device\'s data is the way out');
    await settings(B);
    await B.click('#device-sync-card [data-act="sync-resolve"]');
    await B.waitForSelector('#sync-conflict');
    assert.match(await B.textContent('#sync-conflict-reason'), /^The newest copy in the cloud storage cannot be read on this device\. Keeping this device’s data replaces it\./);
    const use = await B.evaluate(() => { const b = document.querySelector('.modal [data-act="sync-use-theirs"]'); return { disabled: b.disabled, title: b.title }; });
    assert.deepEqual(use, { disabled: true, title: 'This copy cannot be opened on this device.' });
    assert.equal(await B.textContent('[data-sync-blocked-note]'), 'This copy cannot be opened on this device.');
    await B.click('.modal [data-act="sync-keep-mine"]');
    await waitState(B, 'synced');
    assert.equal(await settleAll([A, B, C]), before);
  });

  test('while a received copy is swapped in, the page takes no action; once it is stored the screen is redrawn and says so', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await settleAll([A, B, devices.C.page]);
    await B.evaluate(() => App.route('dashboard'));
    await B.evaluate(() => {
      window.__probe = null;
      Sync.onApplying(() => {
        const theme = document.documentElement.getAttribute('data-theme');
        const btn = document.querySelector('[data-act="theme-toggle"]');
        btn.click();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        window.__probe = { overlay: !!document.getElementById('sync-applying'), themeKept: document.documentElement.getAttribute('data-theme') === theme };
      });
    });
    await addProject(A, 'SWAP', 'Swapped in');
    await syncNow(A);
    await clearToasts(B);
    await syncNow(B);
    assert.deepEqual(await B.evaluate(() => window.__probe), { overlay: true, themeKept: true });
    assert.equal(await B.locator('#sync-applying').count(), 0, 'the overlay is gone once the copy is stored');
    assert.equal(await titleOf(B, 'SWAP'), 'Swapped in');
    assert.ok((await toasts(B)).includes('Updated with changes from PC.'));
    // And the page acts again.
    const theme = await B.evaluate(() => document.documentElement.getAttribute('data-theme'));
    await B.click('[data-act="theme-toggle"]');
    assert.notEqual(await B.evaluate(() => document.documentElement.getAttribute('data-theme')), theme);
    await B.click('[data-act="theme-toggle"]');
  });

  test('a received copy that cannot be stored is put back: the screen says nothing was changed, and the next check applies it', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await B.evaluate(() => {
      // The database's own write fails once, right after the swap: it puts the old database back (onRevert).
      window.__failDbPut = false;
      Sync.onApplying(() => { window.__failDbPut = window.__failNext === true; window.__failNext = false; });
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (window.__failDbPut && value && value.k === 'core.db') { window.__failDbPut = false; throw new DOMException('The disk is full.', 'QuotaExceededError'); }
        return put.call(this, value, key);
      };
      window.__failNext = true;
    });
    const before = await dump(B);
    await addProject(A, 'REVERT', 'Put back once');
    await syncNow(A);
    await clearToasts(B);
    await syncNow(B);
    await B.waitForFunction(() => [...document.querySelectorAll('#toasts .toast')].some((t) => t.textContent.includes('nothing was changed here')));
    assert.equal(await dump(B), before, 'the data is what it was');
    assert.equal(await B.locator('#sync-applying').count(), 0);
    assert.ok(!(await toasts(B)).some((t) => t.startsWith('Updated with changes')));
    await settleAll([A, B]);
    assert.equal(await titleOf(B, 'REVERT'), 'Put back once');
    assert.deepEqual(errors, []);
  });

  test('a change the assistant asked for: no copy is applied between the person\'s Allow and the change running', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await settleAll([A, B, devices.C.page]);
    const f = await fakeHelper({});
    try {
      await B.evaluate(({ port, code }) => { Bridge.setTiming({ allowDelayMs: 0, denyCooldownMs: 0 }); Bridge.saveSettings({ port, code }); Bridge.setEnabled(true); }, { port: f.port, code: CODE });
      await B.waitForFunction(() => Bridge.status() === 'connected', null, { timeout: 15000 });
      const id = await B.evaluate(() => DB.row("SELECT id FROM projects WHERE code = 'GAMMA'").id);
      // The real run waits for the test, so "between Allow and the run" lasts as long as the test needs.
      await B.evaluate(() => {
        window.__release = null;
        window.__held = new Promise((r) => { window.__release = r; });
        const run = Commands.runExternal;
        Commands.runExternal = async function (name, input, ctx, trusted) {
          if (name === 'projects.update' && !(ctx && ctx.dryRun)) { window.__atRun = { busy: Bridge.busy() }; await window.__held; window.__atRun.alpha = DB.row("SELECT title FROM projects WHERE code = 'ALPHA'").title; }
          return run.call(this, name, input, ctx, trusted);
        };
      });
      f.send({ id: 'q1', name: 'projects.update', input: { id, title: 'Renamed by the assistant' }, dryRun: false });
      await B.waitForSelector('.modal [data-act="yes"]');
      // A copy arrives while the approval dialog is open: it waits.
      const alphaBefore = await titleOf(B, 'ALPHA');
      await setTitle(A, 'ALPHA', 'Alpha from PC, during the request');
      await syncNow(A);
      assert.equal((await syncNow(B)).state, 'update-ready');
      await B.click('.modal [data-act="yes"]');
      await B.waitForFunction(() => window.__atRun && window.__atRun.busy === true);
      assert.equal(await modalCount(B), 0, 'the dialog is closed, the change has not run yet');
      await B.evaluate(() => Sync.poke());
      await syncNow(B);
      await B.waitForTimeout(400);
      assert.equal(await titleOf(B, 'ALPHA'), alphaBefore, 'the waiting copy was not applied between Allow and the run');
      assert.equal((await status(B)).state, 'update-ready');
      await B.evaluate(() => window.__release());
      await B.waitForFunction(() => !Bridge.busy());
      const t0 = Date.now();
      while (!f.resultFor('q1') && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 50));
      assert.equal(f.resultFor('q1').result.ok, true);
      assert.equal((await B.evaluate(() => window.__atRun)).alpha, alphaBefore, 'the change ran on the data the person saw');
      assert.equal(await titleOf(B, 'GAMMA'), 'Renamed by the assistant');
      // Both changed now: the person is asked, nothing is lost.
      await waitState(B, 'conflict');
      await settings(B);
      await B.click('#device-sync-card [data-act="sync-resolve"]');
      await B.waitForSelector('#sync-conflict');
      await B.click('.modal [data-act="sync-keep-mine"]');
      await waitState(B, 'synced');
      await settleAll([A, B, devices.C.page]);
    } finally {
      await B.evaluate(() => Bridge.setEnabled(false));
      await f.close();
    }
  });

  test('Clear All Data on B turns sync off there first: A keeps its data and is never asked, and B shows sync off', async () => {
    const A = devices.A.page; const B = devices.B.page;
    await settleAll([A, B, devices.C.page]);
    const aBefore = await dump(A);
    const names = cloud.names();
    await admin(B, true);
    await settings(B);
    await B.click('[data-act="clear-data"]');
    await B.waitForSelector('.modal [data-act="yes"]');
    await B.click('.modal [data-act="yes"]');
    await B.waitForFunction(() => [...document.querySelectorAll('#toasts .toast')].some((t) => t.textContent.includes('All facility data cleared.')));
    assert.equal(await B.evaluate(() => DB.row('SELECT COUNT(*) AS c FROM projects').c), 0);
    assert.equal((await status(B)).enabled, false);
    await B.waitForSelector('#device-sync-card[data-sync-state="off"]');
    assert.equal(await B.locator('#sync-indicator').count(), 0);
    await B.waitForTimeout(3500);       // longer than the wait after a save before sending
    assert.deepEqual(cloud.names(), names, 'nothing was sent');
    const s = await syncNow(A);
    assert.equal(s.state, 'synced', 'A is not asked anything');
    assert.equal(await dump(A), aBefore);
    await admin(B, false);
  });

  test('turning sync off says what stays, keeps the data and the cloud copy, and needs no Admin Mode', async () => {
    const C = devices.C.page;
    await admin(C, false);
    await settings(C);
    const before = await dump(C);
    const names = cloud.names();
    await C.click('#device-sync-card [data-act="sync-off"]');
    await C.waitForSelector('.modal [data-act="yes"]');
    const body = await C.textContent('.modal .body');
    assert.match(body, /The data on this device stays as it is, and so does the copy in the cloud storage/);
    await C.click('.modal [data-act="yes"]');
    await C.waitForSelector('#device-sync-card[data-sync-state="off"]');
    assert.equal((await status(C)).enabled, false);
    assert.equal(await dump(C), before);
    assert.deepEqual(cloud.names(), names);
    assert.equal(await C.locator('#sync-indicator').count(), 0);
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

/* Progress while files move (the owner: "let the user know the sync is in process, with ETA"). A cloud of its own, so the tests
   above are untouched: P sets sync up with several attachments, Q joins over a slow connection. The stand-in cloud then takes its
   time over each file and reports how far along it is, as a real provider may. */
describe('device sync: progress and the time left while files move', { skip }, () => {
  let browser; let srv; let cloud;
  const errors = [];
  const pages = {};
  const SHOT = 'docs/plans/device-sync-shots/device-sync-progress.png';

  async function device(label, { adapter = true, url = '/index.html', scale = 1 } = {}) {
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem', deviceScaleFactor: scale, viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    if (adapter) {
      await ctx.exposeFunction('__syncCloud', (tab, dev, op, a, b) => cloud.handle(tab, dev, op, a, b));
      await ctx.addInitScript(pageAdapter, label);
    }
    const page = await ctx.newPage();
    page.setDefaultTimeout(30000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + url);
    await waitForAppReady(page);
    pages[label] = { ctx, page };
    return page;
  }
  const admin = (page, on) => page.evaluate((v) => { UI.storage.setItem('admin-mode', v ? '1' : '0'); App.refresh(); }, on);
  const indicator = (page) => page.evaluate(() => { const el = document.getElementById('sync-indicator'); return el ? el.querySelector('.txt').textContent : null; });
  const waitState = (page, state) => page.waitForFunction((s) => Sync.status().state === s && !Sync.status().progress, state, { timeout: 60000 });
  // Attachments made in the page, stored the way Add File stores them (a file record, then the file).
  const attach = (page, list) => page.evaluate(async (files) => {
    let pid = DB.row("SELECT id FROM projects WHERE code = 'PRG'");
    if (!pid) { DB.run("INSERT INTO projects (code, title, status) VALUES ('PRG', 'Progress', 'Active')"); pid = DB.row("SELECT id FROM projects WHERE code = 'PRG'"); }
    for (const [name, size] of files) {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(size, i + 65536)));
      const key = `${pid.id}_${Date.now()}_${name}`;
      DB.run('INSERT INTO files (project_id, name, kind, path) VALUES (?,?,?,?)', [pid.id, name, 'upload', key]);
      await DB.saveUpload(key, new Blob([bytes], { type: 'application/pdf' }));
    }
  }, list);
  // Writes down, in the page, every label the indicator shows, every sentence of the card's status line and whether a bar was drawn.
  const record = (page) => page.evaluate(() => {
    window.__seen = { labels: [], texts: [], bars: 0 };
    const look = () => {
      const ind = document.getElementById('sync-indicator');
      const label = ind ? ind.querySelector('.txt').textContent : null;
      if (label && window.__seen.labels[window.__seen.labels.length - 1] !== label) window.__seen.labels.push(label);
      const st = document.querySelector('#sync-state .sync-state-text');
      const text = st ? st.textContent : null;
      if (text && window.__seen.texts[window.__seen.texts.length - 1] !== text) window.__seen.texts.push(text);
      if (document.getElementById('sync-progress')) window.__seen.bars += 1;
    };
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    look();
  });
  const seen = (page) => page.evaluate(() => window.__seen);

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    cloud = createCloud();
  });
  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  test('a device joining a folder with several attachments shows "Receiving … of …", a bar, then the time left, then "Synced"', async () => {
    const P = await device('P');
    await attach(P, [['scan-1.pdf', 300000], ['scan-2.pdf', 500000], ['scan-3.pdf', 200000], ['scan-4.pdf', 400000]]);
    const set = await P.evaluate(async (pass) => { await Sync.connect(); return Sync.setUp({ passphrase: pass, deviceName: 'PC' }); }, PASS);
    assert.equal(set.ok, true);
    assert.equal(cloud.names().filter((n) => n.startsWith('file-')).length, 4);

    const Q = await device('Q', { scale: 2 });
    await Q.evaluate(() => App.route('settings'));
    await record(Q);
    cloud.slow('Q', { bytesPerSecond: 60000, minMs: 400, steps: 20 });
    // Joined from the page with no dialog open, so the card is in view (the dialog's own path is the first describe's).
    await Q.evaluate((pass) => { window.__joined = Sync.connect().then(() => Sync.join({ passphrase: pass, deviceName: 'Tablet' })); }, PASS);
    await Q.waitForFunction(() => /^Receiving \d+ of \d+/.test((document.querySelector('#sync-indicator .txt') || {}).textContent || ''));
    await Q.waitForSelector('#device-sync-card #sync-progress');
    const bar = await Q.evaluate(() => { const b = document.getElementById('sync-progress'); return { max: Number(b.max), value: Number(b.value), label: b.getAttribute('aria-label') }; });
    assert.equal(bar.label, 'Receiving from the Cloud Storage');
    assert.ok(bar.max > 0 && bar.value >= 0 && bar.value <= bar.max);
    assert.match(await Q.textContent('#sync-state .sync-state-text'), /^Receiving from the cloud storage: /);

    // Once the cloud has been slow for over 2 seconds, the time left is said, on the card and on the indicator.
    // (Waited for among the attachments: the copy alone can already carry an estimate once it took over 2 seconds.)
    await Q.waitForFunction(() => /of 5 files .*(About \d+ \w+|A few seconds) left\.$/.test((document.querySelector('#sync-state .sync-state-text') || {}).textContent || '')
      && / of 5 · (About|A Few)/.test((document.querySelector('#sync-indicator .txt') || {}).textContent || ''), null, { timeout: 30000 });
    const now = await Q.evaluate(() => ({ text: document.querySelector('#sync-state .sync-state-text').textContent, label: document.querySelector('#sync-indicator .txt').textContent }));
    assert.match(now.text, /^Receiving from the cloud storage: \d of 5 files \(\d+(\.\d)? of \d+(\.\d)? (KB|MB)\)\. (About|A few)/);
    assert.match(now.label, /^Receiving \d of 5 · (About \d+ (sec|min)|A Few Seconds) Left$/);
    if (process.env.CFT_SYNC_SHOTS === '1') {
      await Q.evaluate(() => document.getElementById('device-sync-card').scrollIntoView({ block: 'center' }));
      await Q.locator('#device-sync-card').screenshot({ path: SHOT });
    }

    await Q.evaluate(() => window.__joined);
    await waitState(Q, 'synced');
    await Q.waitForFunction(() => (document.querySelector('#sync-indicator .txt') || {}).textContent === 'Synced');
    assert.equal(await Q.locator('#sync-progress').count(), 0, 'the bar is gone');
    assert.equal(await Q.evaluate(() => DB.listUploadNames().then((l) => l.length)), 4);
    const s = await seen(Q);
    assert.ok(s.bars > 0);
    assert.ok(s.texts.some((t) => t.endsWith('Working out how long this will take…')), 'no estimate in the first moments');
    assert.ok(s.labels.includes('Receiving 1 of 1'), 'the copy first, on its own');
    assert.ok(s.labels.some((l) => /^Receiving [2-5] of 5/.test(l)), 'then its attachments');
    assert.equal(s.labels[s.labels.length - 1], 'Synced');
    cloud.slow('Q', null);
    assert.deepEqual(errors, []);
  });

  test('typing on the Settings screen during progress keeps the text and the focus; only the status area is drawn again', async () => {
    const Q = pages.Q.page;
    await admin(Q, true);
    await Q.evaluate(() => App.route('settings'));
    await attach(Q, [['notes-1.pdf', 400000], ['notes-2.pdf', 400000]]);
    const sel = await Q.evaluate(() => {
      const el = [...document.querySelectorAll('.main input')].find((i) => !i.disabled && ['text', 'number', 'search', ''].includes(i.getAttribute('type') || '') && !i.closest('#device-sync-card') && i.offsetParent);
      el.setAttribute('data-typing', '1');
      el.__mark = 'same element';
      return '[data-typing="1"]';
    });
    await Q.evaluate(() => { document.querySelector('#device-sync-card [data-act="sync-now"]').__mark = 'same button'; });
    await record(Q);
    cloud.slow('Q', { ms: 2000, steps: 10 });
    await Q.evaluate(() => { window.__sent = Sync.syncNow(); });
    await Q.waitForSelector('#sync-progress');
    await Q.click(sel);
    await Q.fill(sel, '');
    const typed = '1234567';
    await Q.keyboard.type(typed, { delay: 350 });
    const during = await seen(Q);
    assert.ok(during.labels.some((l) => /^Sending \d of 3/.test(l)), `progress was shown while typing (${during.labels.join(' | ')})`);
    assert.ok(during.texts.filter((t) => t.startsWith('Sending to the cloud storage')).length >= 2, 'the status line was drawn again as it moved');
    const kept = await Q.evaluate((s) => { const el = document.querySelector(s); return { value: el.value, focused: document.activeElement === el, same: el.__mark === 'same element' }; }, sel);
    assert.deepEqual(kept, { value: typed, focused: true, same: true });
    assert.equal(await Q.evaluate(() => document.querySelector('#device-sync-card [data-act="sync-now"]').__mark), 'same button', 'the card\'s buttons were not drawn again');
    await Q.evaluate(() => window.__sent);
    await waitState(Q, 'synced');
    cloud.slow('Q', null);
    assert.deepEqual(errors, []);
  });

  test('when the boot wait ends while a receive is still running, the first screen shows its progress', async () => {
    const P = pages.P.page;
    await P.evaluate(() => Sync.syncNow());
    await attach(P, [['late-1.pdf', 300000], ['late-2.pdf', 300000], ['late-3.pdf', 300000]]);
    assert.equal((await P.evaluate(() => Sync.syncNow())).state, 'synced');
    const Q = pages.Q.page;
    cloud.slow('Q', { ms: 2500, steps: 10 });
    await Q.reload();
    await waitForAppReady(Q);
    await Q.waitForFunction(() => !!document.getElementById('sync-indicator'), null, { timeout: 5000 });
    assert.match(await indicator(Q), /^Receiving \d of \d/, 'the first screen says what is still arriving');
    await waitState(Q, 'synced');
    await Q.waitForFunction(() => (document.querySelector('#sync-indicator .txt') || {}).textContent === 'Synced');
    cloud.slow('Q', null);
    assert.deepEqual(errors, []);
  });

  // ("plain" has no stand-in: since phase 5 it has Google Drive built in, not set up.)
  test('no progress is drawn in the demo, on a device where sync is not set up, or in a read-only tab', async () => {
    const demo = await device('demo', { url: '/index.html?demo=1' });
    const plain = await device('plain', { adapter: false });
    for (const p of [demo, plain]) {
      await p.evaluate(() => UI.stopTour && UI.stopTour());
      await p.evaluate(() => Sync.syncNow());
      await p.evaluate(() => App.route('settings'));
      assert.equal(await p.locator('#sync-progress, [data-progress], #sync-indicator').count(), 0);
      assert.equal(await p.evaluate(() => Sync.status().progress), null);
    }
    // A second tab of Q while Q receives over a slow connection: the read-only tab draws nothing of it.
    const P = pages.P.page;
    await attach(P, [['ro-1.pdf', 200000], ['ro-2.pdf', 200000]]);
    await P.evaluate(() => Sync.syncNow());
    const Q = pages.Q.page;
    cloud.slow('Q', { ms: 1500, steps: 5 });
    const Q2 = await pages.Q.ctx.newPage();
    Q2.on('pageerror', (e) => errors.push(e.message));
    await Q2.goto(srv.base + '/index.html');
    await waitForAppReady(Q2);
    await Q2.waitForFunction(() => DB.isReadOnly === true);
    await Q2.evaluate(() => App.route('settings'));
    await Q.evaluate(() => { window.__got = Sync.syncNow(); });
    await Q.waitForSelector('#sync-indicator[data-progress]');
    assert.equal(await Q2.locator('#sync-progress, [data-progress], #sync-indicator').count(), 0);
    await Q.evaluate(() => window.__got);
    cloud.slow('Q', null);
    await Q2.close();
    assert.deepEqual(errors, []);
  });
});
