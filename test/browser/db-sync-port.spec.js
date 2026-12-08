/* db-sync-port.spec.js — the part of device sync's port into js/db.js that only a real browser can show.
 *
 * test/unit/db-sync-port.test.js covers the rules against a stand-in store. These need the real
 * things: a real IndexedDB (is the save counter really stored with the bytes, is the sync state
 * really in the same transaction as a received database, does a transaction that aborts really
 * store none of it, does it all survive a reload), real tabs (a read-only tab is refused; a tab
 * that takes over reads the counter of what the other tab saved) and a real CryptoKey (device
 * sync keeps its unlocked keys in DB.syncStore as key objects that can be used but not read).
 *
 * Nothing on screen changes with any of this: the port does nothing until something calls it.
 */
'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('device sync port: the save counter, replaceDatabase and syncStore in a real browser', { skip }, () => {
  let browser, srv;

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  async function freshContext() {
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    return ctx;
  }

  async function openApp(ctx, query = '') {
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.pageErrors = errors;
    await page.goto(srv.base + '/index.html' + query);
    await waitForAppReady(page);
    return page;
  }

  /* What IndexedDB itself holds, read straight from the store (not through the app): the database
     record's counter, whether its bytes hold `needle`, every key, and the value of `key`. */
  function rawStore(page, { needle = '', key = '', name = 'core-facility' } = {}) {
    return page.evaluate(({ needle, key, name }) => new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const idb = req.result;
        const tx = idb.transaction('kv', 'readonly');
        const store = tx.objectStore('kv');
        const out = {};
        const rec = store.get('core.db');
        rec.onsuccess = () => {
          const r = rec.result;
          out.hasRecord = !!r;
          out.fields = r ? Object.keys(r).sort() : [];
          out.rev = r ? r.rev : undefined;
          out.bytesAreBytes = !!(r && r.v instanceof Uint8Array && r.v.length > 0);
          out.holdsNeedle = !!(r && needle && new TextDecoder('utf-8', { fatal: false }).decode(r.v).includes(needle));
        };
        const keys = store.getAllKeys();
        keys.onsuccess = () => { out.keys = keys.result.map(String).sort(); };
        if (key) {
          const one = store.get(key);
          one.onsuccess = () => { out.value = one.result ? one.result.v : undefined; out.valueExists = !!one.result; };
        }
        tx.oncomplete = () => { idb.close(); resolve(out); };
        tx.onerror = () => { idb.close(); reject(tx.error); };
      };
    }), { needle, key, name });
  }

  const addProject = (page, code) => page.evaluate((c) => DB.run('INSERT INTO projects (title, code, status) VALUES (?,?,?)', [c, c, 'Active']), code);
  const liveCodes = (page) => page.evaluate(() => DB.rows('SELECT code FROM projects ORDER BY code').map((r) => r.code));
  const waitForRev = (page, rev) => page.waitForFunction((n) => DB.localRev() === n && !DB.hasUnsavedChanges(), rev, { timeout: 10000 });
  /* A copy of the database "from another device": this tab's own database plus one project,
     built in a throwaway database inside the page. Returns it as an array (it crosses evaluate). */
  const otherDeviceBytes = (page, code) => page.evaluate(async (c) => {
    const SQL = await initSqlJs();
    const d = new SQL.Database(DB.currentBytes());
    d.run('INSERT INTO projects (title, code, status) VALUES (?,?,?)', [c, c, 'Active']);
    const bytes = Array.from(d.export());
    d.close();
    return bytes;
  }, code);

  test('the counter is stored in the same record as the bytes, moves with a person\'s save, and survives a reload; an untouched installation stays at 0', async () => {
    const ctx = await freshContext();
    const page = await openApp(ctx);

    // A brand-new installation, opened by the whole app (welcome screens suppressed, nothing clicked).
    await page.waitForFunction(() => !DB.hasUnsavedChanges(), null, { timeout: 10000 });
    await page.waitForTimeout(1200); // well past the autosave delay: anything the app writes on its own at boot would have been saved by now
    assert.equal(await page.evaluate(() => DB.localRev()), 0, 'opening the app is not a local change');
    assert.equal(await page.evaluate(() => DB.isMemoryOnly()), false);
    let raw = await rawStore(page);
    assert.equal(raw.hasRecord, true, 'the new database was saved');
    assert.equal(raw.rev, 0, 'under counter 0');
    assert.deepEqual(raw.fields, ['k', 'rev', 'v'], 'the counter is a field of the database\'s own record: one record, one write');
    assert.equal(raw.bytesAreBytes, true, 'and `v` is still the bytes, where every earlier version put them');
    assert.equal(raw.keys.includes('core.rev'), false, 'there is no separate key that could be written without the bytes');

    await page.reload();
    await waitForAppReady(page);
    await page.waitForTimeout(700);
    assert.equal(await page.evaluate(() => DB.localRev()), 0, 'still 0 after a reload of an untouched installation');

    // A person changes something: several statements, one save.
    const heard = await page.evaluate(() => { window.__heard = []; DB.onPersisted((rev) => window.__heard.push(rev)); return window.__heard; });
    assert.deepEqual(heard, []);
    await addProject(page, 'SYNCPORT-ONE');
    await addProject(page, 'SYNCPORT-TWO');
    assert.equal(await page.evaluate(() => DB.localRev()), 0, 'not stored yet, so not counted yet');
    assert.equal(await page.evaluate(() => DB.hasUnsavedChanges()), true);
    await waitForRev(page, 1);
    raw = await rawStore(page, { needle: 'SYNCPORT-TWO' });
    assert.equal(raw.rev, 1, 'the store holds the moved counter');
    assert.equal(raw.holdsNeedle, true, 'in the very record that holds the changed bytes');
    assert.deepEqual(await page.evaluate(() => window.__heard), [1], 'and listeners were told once');

    await page.reload();
    await waitForAppReady(page);
    assert.equal(await page.evaluate(() => DB.localRev()), 1, 'the counter is read back with the database after a reload');
    assert.deepEqual(await liveCodes(page), ['SYNCPORT-ONE', 'SYNCPORT-TWO']);
    await page.waitForTimeout(700);
    assert.equal(await page.evaluate(() => DB.localRev()), 1, 'and opening it again does not move it');

    // A snapshot's two parts belong together, and are what the store holds.
    await addProject(page, 'SYNCPORT-THREE');
    const snap = await page.evaluate(async () => {
      const s = await DB.snapshot();
      return { rev: s.rev, holds: new TextDecoder('utf-8', { fatal: false }).decode(s.bytes).includes('SYNCPORT-THREE'), uploads: s.uploads, unsaved: DB.hasUnsavedChanges() };
    });
    assert.deepEqual(snap, { rev: 2, holds: true, uploads: [], unsaved: false });
    raw = await rawStore(page, { needle: 'SYNCPORT-THREE' });
    assert.deepEqual([raw.rev, raw.holdsNeedle], [2, true]);

    assert.deepEqual(page.pageErrors, []);
    await ctx.close();
  });

  test('replaceDatabase stores the database, its counter and the sync state in one transaction, durably; a transaction that aborts stores none of it', async () => {
    const ctx = await freshContext();
    const page = await openApp(ctx);
    await addProject(page, 'MINE-1');
    await page.evaluate(async () => {
      await DB.saveUpload('stays.txt', new Blob(['already here']));
      await DB.saveUpload('goes.txt', new Blob(['not needed by the new copy']));
      await DB.syncStore.set('sync:state', { base: 'old', syncedRev: 1 });
    });
    await waitForRev(page, 1);
    const incoming = await otherDeviceBytes(page, 'FROM-OTHER');

    // Watch which IndexedDB transaction each put belongs to.
    await page.evaluate(() => {
      window.__puts = [];
      const realPut = IDBObjectStore.prototype.put;
      window.__txIds = new WeakMap();
      let n = 0;
      window.__ended = {};
      IDBObjectStore.prototype.put = function (record, ...rest) {
        if (!window.__txIds.has(this.transaction)) {
          const id = ++n;
          window.__txIds.set(this.transaction, id);
          this.transaction.addEventListener('complete', () => { window.__ended[id] = 'complete'; });
          this.transaction.addEventListener('abort', () => { window.__ended[id] = 'abort'; });
        }
        window.__puts.push({ key: record && record.k, tx: window.__txIds.get(this.transaction), rev: record && record.rev });
        if (window.__abortOn && record && record.k === window.__abortOn) {
          const out = realPut.call(this, record, ...rest);
          window.__abortOn = null;
          this.transaction.abort(); // the store gives up on this transaction after accepting its puts
          return out;
        }
        return realPut.call(this, record, ...rest);
      };
    });

    // A value the store cannot keep, in a browser too old to check that beforehand: the put of the
    // sync state throws AFTER the put of the database was accepted. The transaction must be given
    // up as a whole, not left to store the new database on its own.
    const unstorable = await page.evaluate(async (bytes) => {
      const real = window.structuredClone;
      window.structuredClone = undefined;
      try {
        await DB.replaceDatabase(new Uint8Array(bytes), { expectRev: 1, alsoSet: { 'sync:state': { notStorable: () => 1 } } });
        return { threw: false };
      } catch (e) {
        return { threw: true, name: e.name, rev: DB.localRev() };
      } finally {
        window.structuredClone = real;
      }
    }, incoming);
    assert.deepEqual(unstorable, { threw: true, name: 'DataCloneError', rev: 1 });
    await page.waitForFunction(() => !DB.hasUnsavedChanges(), null, { timeout: 10000 });
    const newDbPut = (await page.evaluate(() => window.__puts)).find((p) => p.key === 'core.db' && p.rev === 2);
    assert.ok(newDbPut, 'the new database had been handed to the store');
    assert.equal(await page.evaluate((id) => window.__ended[id], newDbPut.tx), 'abort', 'and that transaction was aborted, so it was never stored');
    assert.deepEqual(await page.evaluate(() => DB.syncStore.get('sync:state')), { base: 'old', syncedRev: 1 });

    // Next, a replace whose transaction the store itself aborts: nothing of it may be stored, and everything is put back.
    const aborted = await page.evaluate(async (bytes) => {
      window.__abortOn = 'sync:state';
      try {
        await DB.replaceDatabase(new Uint8Array(bytes), {
          expectRev: 1,
          uploadNames: ['stays.txt', 'new.txt'],
          addUploads: new Map([['new.txt', new Blob(['fetched'])]]),
          alsoSet: (rev) => ({ 'sync:state': { base: 'tip', syncedRev: rev } }),
        });
        return { threw: false };
      } catch (e) {
        return { threw: true, rev: DB.localRev(), codes: DB.rows('SELECT code FROM projects ORDER BY code').map((r) => r.code) };
      }
    }, incoming);
    assert.deepEqual(aborted, { threw: true, rev: 1, codes: ['MINE-1'] }, 'the replace is refused and the live database and counter are the old ones');
    await page.waitForFunction(() => !DB.hasUnsavedChanges(), null, { timeout: 10000 });
    let raw = await rawStore(page, { needle: 'FROM-OTHER', key: 'sync:state' });
    assert.deepEqual([raw.rev, raw.holdsNeedle], [1, false], 'the store holds the old database under the old counter: the aborted transaction stored nothing');
    assert.deepEqual(raw.value, { base: 'old', syncedRev: 1 }, 'and the old sync state');
    assert.deepEqual(await page.evaluate(() => DB.listUploadNames().then((n) => n.sort())), ['goes.txt', 'stays.txt'], 'no attachment was added or deleted');

    // Now the same replace for real.
    const result = await page.evaluate(async (bytes) => {
      window.__puts.length = 0;
      window.__heard = [];
      DB.onPersisted((rev) => window.__heard.push(rev));
      return DB.replaceDatabase(new Uint8Array(bytes), {
        expectRev: 1,
        uploadNames: ['stays.txt', 'new.txt'],
        addUploads: new Map([['new.txt', new Blob(['fetched'])]]),
        alsoSet: (rev) => ({ 'sync:state': { base: 'tip', syncedRev: rev } }),
      });
    }, incoming);
    assert.deepEqual(result, { rev: 2 });
    const puts = await page.evaluate(() => window.__puts);
    const dbPut = puts.find((p) => p.key === 'core.db');
    const statePut = puts.find((p) => p.key === 'sync:state');
    assert.ok(dbPut && statePut, 'both were written');
    assert.equal(dbPut.tx, statePut.tx, 'in the SAME IndexedDB transaction');
    assert.equal(dbPut.rev, 2, 'with the counter inside the database record');
    assert.equal(puts.some((p) => p.key === 'uploads:stays.txt'), false, 'the attachment that was already stored was not rewritten');
    assert.deepEqual(await page.evaluate(() => window.__heard), [2]);

    // Durable at once: reload straight away, without waiting for any autosave.
    await page.reload();
    await waitForAppReady(page);
    assert.deepEqual(await liveCodes(page), ['FROM-OTHER', 'MINE-1'], 'the received database is what opens');
    assert.equal(await page.evaluate(() => DB.localRev()), 2, 'under the counter the replace returned');
    assert.deepEqual(await page.evaluate(() => DB.syncStore.get('sync:state')), { base: 'tip', syncedRev: 2 }, 'beside the sync state that names that same counter: this device reads "no local changes"');
    const uploads = await page.evaluate(async () => {
      const names = (await DB.listUploadNames()).sort();
      const out = {};
      for (const n of names) out[n] = await (await DB.getUpload(n)).text();
      return out;
    });
    assert.deepEqual(uploads, { 'new.txt': 'fetched', 'stays.txt': 'already here' }, 'kept, added and deleted as asked');
    raw = await rawStore(page, { needle: 'FROM-OTHER' });
    assert.deepEqual([raw.rev, raw.holdsNeedle], [2, true]);

    // A backup taken now carries neither the sync state nor the counter.
    const backup = await page.evaluate(async () => {
      const b = await DB.buildBackup();
      return { keys: Object.keys(b).sort(), uploads: Object.keys(b.uploads).sort() };
    });
    assert.deepEqual(backup, { keys: ['created', 'db', 'demo', 'kind', 'uploads', 'version'], uploads: ['new.txt', 'stays.txt'] });

    // The demo sandbox is a different store: none of this is visible there, and nothing it stores comes back.
    const demo = await openApp(ctx, '?demo=1');
    assert.equal(await demo.evaluate(() => DB.syncStore.get('sync:state')), undefined, 'the sandbox cannot see the real installation\'s sync state');
    await demo.evaluate(() => DB.syncStore.set('sync:state', { base: 'sandbox' }));
    await demo.close();
    assert.deepEqual(await page.evaluate(() => DB.syncStore.get('sync:state')), { base: 'tip', syncedRev: 2 });

    assert.deepEqual(page.pageErrors, []);
    await ctx.close();
  });

  test('a read-only tab is refused; the tab that takes over when the first closes reads the counter of what that tab saved', async () => {
    const ctx = await freshContext();
    const tab1 = await openApp(ctx);
    await tab1.waitForTimeout(300); // let tab1 announce itself as the only tab
    await addProject(tab1, 'LEADER-1');
    await waitForRev(tab1, 1);
    await tab1.evaluate(() => DB.syncStore.set('sync:state', { base: 'set-by-the-leader' }));

    const tab2 = await openApp(ctx);
    await tab2.waitForFunction(() => DB.isReadOnly === true, null, { timeout: 5000 });
    assert.equal(await tab2.evaluate(() => DB.localRev()), 1, 'the second tab loaded the stored database and its counter');
    const incoming = await otherDeviceBytes(tab2, 'FROM-OTHER');

    // Everything that would write is refused in the read-only tab; reading is not.
    const refused = await tab2.evaluate(async (bytes) => {
      const attempt = async (fn) => { try { await fn(); return 'allowed'; } catch (e) { return e.dbReadOnly ? 'read-only' : 'other: ' + e.message; } };
      return {
        replace: await attempt(() => DB.replaceDatabase(new Uint8Array(bytes), { alsoSet: { 'sync:state': { base: 'from-the-read-only-tab' } }, uploadNames: [] })),
        set: await attempt(() => DB.syncStore.set('sync:state', { base: 'from-the-read-only-tab' })),
        del: await attempt(() => DB.syncStore.del('sync:state')),
        snapshot: await attempt(() => DB.snapshot()),
        get: await DB.syncStore.get('sync:state'),
        codes: DB.rows('SELECT code FROM projects ORDER BY code').map((r) => r.code),
      };
    }, incoming);
    assert.deepEqual(refused, {
      replace: 'read-only', set: 'read-only', del: 'read-only', snapshot: 'read-only',
      get: { base: 'set-by-the-leader' },
      codes: ['LEADER-1'],
    });
    assert.deepEqual(await liveCodes(tab1), ['LEADER-1'], 'the tab that saves was not disturbed');
    assert.deepEqual(await tab1.evaluate(() => DB.syncStore.get('sync:state')), { base: 'set-by-the-leader' });

    // The leader goes on saving while the second tab only watches.
    await addProject(tab1, 'LEADER-2');
    await waitForRev(tab1, 2);
    await addProject(tab1, 'LEADER-3');
    await waitForRev(tab1, 3);
    assert.equal(await tab2.evaluate(() => DB.localRev()), 1, 'a read-only tab keeps the counter it loaded (it is not the one that saves)');

    await tab1.close();
    await tab2.waitForFunction(() => window.DB && DB.isReadOnly === false, null, { timeout: 8000 });
    assert.equal(await tab2.evaluate(() => DB.localRev()), 3, 'on taking over it reads the counter together with the bytes the first tab saved');
    assert.deepEqual(await liveCodes(tab2), ['LEADER-1', 'LEADER-2', 'LEADER-3']);
    assert.equal(await tab2.evaluate(() => DB.hasUnsavedChanges()), false);

    // And it carries on from there: its own change is the next number, in the store.
    await addProject(tab2, 'SURVIVOR-1');
    await waitForRev(tab2, 4);
    const raw = await rawStore(tab2, { needle: 'SURVIVOR-1' });
    assert.deepEqual([raw.rev, raw.holdsNeedle], [4, true]);
    // Now that it is the tab that saves, it may replace the database.
    assert.deepEqual(await tab2.evaluate((bytes) => DB.replaceDatabase(new Uint8Array(bytes), { expectRev: 4 }), incoming), { rev: 5 });

    assert.deepEqual(tab2.pageErrors, []);
    await ctx.close();
  });

  test('a database last saved by an older version (no counter) reads as a fresh number, is stamped by the tab that writes, never by a read-only one', async () => {
    const BLOCK = 1048576; // REV_BLOCK in js/db.js
    // What a version from before device sync stores: { k, v }, here with one more project in the bytes when `code` is given.
    const anOlderVersionSaves = (page, code) => page.evaluate(async (c) => {
      const SQL = await initSqlJs();
      const idb = await new Promise((res, rej) => { const r = indexedDB.open('core-facility', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const read = await new Promise((res, rej) => { const t = idb.transaction('kv', 'readonly'); const q = t.objectStore('kv').get('core.db'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
      let bytes = read.v;
      if (c) { const d = new SQL.Database(bytes); d.run('INSERT INTO projects (title, code, status) VALUES (?,?,?)', [c, c, 'Active']); bytes = d.export(); d.close(); }
      await new Promise((res, rej) => { const t = idb.transaction('kv', 'readwrite'); t.objectStore('kv').put({ k: 'core.db', v: bytes }); t.oncomplete = res; t.onerror = () => rej(t.error); });
      idb.close();
    }, code || null);

    const ctx = await freshContext();
    const tab1 = await openApp(ctx);
    await tab1.waitForTimeout(300);
    await addProject(tab1, 'OLD-1');
    await waitForRev(tab1, 1);
    await anOlderVersionSaves(tab1);
    assert.equal((await rawStore(tab1)).rev, undefined, '(the record now has no counter, as 1.16.2 left it)');

    await tab1.reload();
    await waitForAppReady(tab1);
    await waitForRev(tab1, BLOCK + 2);
    let raw = await rawStore(tab1, { key: 'core.rev-reserved' });
    assert.equal(raw.rev, BLOCK + 2, 'read as the reserve plus one, then stamped with a save that moved it once more');
    assert.equal(raw.value, 2 * BLOCK + 2, 'the reserve was raised past it, durably');

    // The "older tab" saves again without a counter; then a second tab opens on that record, and is read-only.
    await anOlderVersionSaves(tab1, 'OLD-2');
    const tab2 = await openApp(ctx);
    await tab2.waitForFunction(() => DB.isReadOnly === true, null, { timeout: 5000 });
    assert.equal(await tab2.evaluate(() => DB.localRev()), 2 * BLOCK + 3, 'it reads the fresh number (the new reserve plus one)');
    assert.equal(await tab2.evaluate(() => DB.hasUnsavedChanges()), true, 'its stamp is waiting');
    await tab2.waitForTimeout(1000); // well past the autosave delay
    raw = await rawStore(tab2);
    assert.equal(raw.rev, undefined, 'the read-only tab wrote nothing: no stamp');

    await tab1.close();
    await tab2.waitForFunction(() => window.DB && DB.isReadOnly === false, null, { timeout: 8000 });
    assert.deepEqual(await liveCodes(tab2), ['OLD-1', 'OLD-2'], 'the tab that takes over reads the older tab\'s save');
    await waitForRev(tab2, 2 * BLOCK + 4);
    raw = await rawStore(tab2, { key: 'core.rev-reserved' });
    assert.equal(raw.rev, 2 * BLOCK + 4, 'a number above the first stamp, never the first stamp again, and now stored');
    assert.equal(raw.value, 3 * BLOCK + 4);
    assert.deepEqual(tab2.pageErrors, []);
    await ctx.close();
  });

  test('a CryptoKey kept in syncStore survives a reload, still works, and still cannot be read out', async () => {
    const ctx = await freshContext();
    const page = await openApp(ctx);

    const sealed = await page.evaluate(async () => {
      const enc = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const mac = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, enc, new TextEncoder().encode('the whole database, sealed'));
      const tag = await crypto.subtle.sign('HMAC', mac, new TextEncoder().encode('uploads:1/scan.tif'));
      await DB.syncStore.set('sync:key', { vaultId: 'v1', enc, mac });
      return { iv: Array.from(iv), data: Array.from(new Uint8Array(data)), tag: Array.from(new Uint8Array(tag)) };
    });

    await page.reload();
    await waitForAppReady(page);

    const after = await page.evaluate(async ({ iv, data }) => {
      const keys = await DB.syncStore.get('sync:key');
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(iv) }, keys.enc, new Uint8Array(data));
      const tag = await crypto.subtle.sign('HMAC', keys.mac, new TextEncoder().encode('uploads:1/scan.tif'));
      let exported = 'refused';
      try { await crypto.subtle.exportKey('raw', keys.enc); exported = 'EXPORTED'; } catch (_) { /* as it should be */ }
      return {
        vaultId: keys.vaultId,
        isKey: keys.enc instanceof CryptoKey && keys.mac instanceof CryptoKey,
        extractable: [keys.enc.extractable, keys.mac.extractable],
        text: new TextDecoder().decode(plain),
        tag: Array.from(new Uint8Array(tag)),
        exported,
        rev: DB.localRev(),
      };
    }, sealed);
    assert.equal(after.vaultId, 'v1');
    assert.equal(after.isKey, true, 'what comes back are key objects');
    assert.deepEqual(after.extractable, [false, false], 'still marked as not readable');
    assert.equal(after.text, 'the whole database, sealed', 'the stored key opens what it sealed before the reload');
    assert.deepEqual(after.tag, sealed.tag, 'and the second key gives the same code for the same name');
    assert.equal(after.exported, 'refused', 'and the key itself cannot be read out');
    assert.equal(after.rev, 0, 'storing device sync\'s own state is not a change to the data');

    // Clear All Data wipes the facility's data, not this device's connection.
    await page.evaluate(async () => {
      DB.run("INSERT INTO projects (title, code, status) VALUES ('x','CLR-1','Active')");
      await DB.clearAllData();
    });
    await page.waitForFunction(() => !DB.hasUnsavedChanges(), null, { timeout: 10000 });
    assert.equal(await page.evaluate(async () => (await DB.syncStore.get('sync:key')).enc instanceof CryptoKey), true);

    assert.deepEqual(page.pageErrors, []);
    await ctx.close();
  });
});
