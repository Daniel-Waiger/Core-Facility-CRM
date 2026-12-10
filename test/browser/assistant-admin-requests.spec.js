/* assistant-admin-requests.spec.js — owner's ruling A2: the assistant may REQUEST changes that need Admin Mode, and each takes effect only
 * after a person approves it in a dialog. Real browser, real bridge, a stand-in helper written in the test (it records every byte the tab sends it).
 *
 * What is proved here, through the real bridge:
 *   - the setting "Let the Assistant Request Admin Changes": off by default; turning it on needs Admin Mode (also when its control is switched back on
 *     from the page) and a confirmation whose red button is the safe one; turning it off is open to everyone; a read-only tab cannot change it; two tabs
 *     follow each other; the demo sandbox and the real app each have their own;
 *   - `trusted.admin` is true for a request only while the setting is on AND Admin Mode is on, decided by the bridge from the app's own state, and
 *     decided again when the person presses Allow;
 *   - EVERY change the assistant is offered (table-driven over connector/tools.json: a command with no row here fails) writes nothing before Allow, and
 *     Deny, Esc, navigating away, the timeout and a request the helper withdrew each write nothing; only Allow writes; a dry run of every change writes nothing;
 *   - the dialog says "This change needs Admin Mode.", is a danger dialog, and carries the question the change asks;
 *   - what stays closed stays closed, and the suspension, the queue and "Deny and Turn Off" are as they were.
 */
'use strict';

const { test: nodeTest, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, TEST_HOOKS, waitForAppReady } = require('./helpers/browser');
const { CODE, fakeHelper } = require('./helpers/assistant-helper');
const { ADMIN_COMMANDS } = require('../unit/helpers/commands');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';
const test = (name, fn) => nodeTest(name, { timeout: 90000 }, fn);

const TOOLS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'connector', 'tools.json'), 'utf8'));
const CHANGES = TOOLS.filter((t) => !t.readOnly).map((t) => t.name);
const GATED = new Set(ADMIN_COMMANDS);

/* The small facility put in place before every request, one valid request for each change, a wider table of varied edits and the cases whose point is
   what a change does BESIDE what it names: test/unit/helpers/assistant-requests.js (the unit test of the accounting uses the same). */
const { SEED, REQUEST, EXTRAS, TABLE, SIDE_SETUP, SIDE_EFFECTS } = require('../unit/helpers/assistant-requests');

describe('the assistant and Admin Mode (ruling A2)', { skip }, () => {
  let browser; let srv; let ctx; let page;
  const fakes = [];
  const errors = [];
  const KEY_ADMIN = 'assistant-bridge-admin';
  const DAY = '2027-03-05';

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    await ctx.addInitScript(TEST_HOOKS);
    page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1200);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
    await page.evaluate(() => Bridge.setTiming({ allowDelayMs: 0, denyCooldownMs: 0 }));
    await reseed();
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => { document.getElementById('toasts').innerHTML = ''; UI.storage.setItem('admin-mode', '0'); UI.storage.setItem('assistant-bridge-admin', '0'); UI.storage.setItem('assistant-bridge-contacts', '0'); UI.storage.setItem('assistant-bridge-flagged', '0'); UI.storage.setItem('assistant-bridge-suspended', '0'); });
  });
  afterEach(async () => {
    await page.evaluate(() => { Bridge.setEnabled(false); UI.closeAllModals(); UI.storage.setItem('admin-mode', '0'); UI.storage.setItem('assistant-bridge-admin', '0'); Bridge.setTiming({ allowDelayMs: 0, denyCooldownMs: 0, askTimeoutMs: 290000 }); });
    while (fakes.length) await fakes.pop().close();
  });

  // The facility put back as SEED has it (every table emptied but the two the app seeds, ids rewound).
  async function reseed() {
    await page.evaluate((sql) => {
      const tables = DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name).filter((t) => !['app_config', 'category_policies'].includes(t));
      DB.run('PRAGMA foreign_keys = OFF');
      tables.forEach((t) => DB.run('DELETE FROM ' + t));
      try { DB.run('DELETE FROM sqlite_sequence'); } catch (_) { /* nothing inserted yet */ }
      DB.run('PRAGMA foreign_keys = ON');
      sql.split(';').map((s) => s.trim()).filter(Boolean).forEach((s) => DB.run(s));
    }, SEED);
  }
  // Every table's rows, whole: "nothing was written" means this text does not move.
  const dump = () => page.evaluate(() => DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name + '=' + JSON.stringify(DB.rows('SELECT * FROM ' + r.name))).join('\n'));
  const make = async (opts) => { const f = await fakeHelper(opts); fakes.push(f); return f; };
  const connect = async (f) => {
    await page.evaluate(({ port, code }) => { Bridge.saveSettings({ port, code }); Bridge.setEnabled(true); }, { port: f.port, code: CODE });
    await page.waitForFunction(() => Bridge.status() === 'connected', null, { timeout: 15000 });
  };
  const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 40)); } return false; };
  let seq = 0;
  const send = (f, name, input, dryRun) => { const id = 'r' + (++seq); f.send({ id, name, input, dryRun: !!dryRun }); return id; };
  const answer = async (f, id, ms, label) => { assert.ok(await until(() => f.resultFor(id), ms || 10000), `no answer to ${id}${label ? ' (' + label + ')' : ''}`); return f.resultFor(id).result; };
  const ask = async (f, name, input, dryRun) => answer(f, send(f, name, input, dryRun));
  const dialog = () => page.waitForSelector('.modal-dim .modal', { timeout: 10000 });
  const modalCount = () => page.evaluate(() => document.querySelectorAll('.modal').length);
  const lastToast = () => page.evaluate(() => { const all = document.querySelectorAll('#toasts .toast span:last-child'); return all.length ? all[all.length - 1].textContent : ''; });
  const admin = (on) => page.evaluate((v) => UI.storage.setItem('admin-mode', v ? '1' : '0'), on);
  const allowAdminRequests = (on) => page.evaluate((v) => Bridge.setAdminRequestsAllowed(v), on);
  const stored = () => page.evaluate(() => UI.storage.getItem('assistant-bridge-admin'));
  const goSettings = async () => { await page.evaluate(() => App.route('settings')); await page.waitForSelector('#assistant-card'); };
  const view = () => page.evaluate(() => {
    const el = document.querySelector('.modal-dim:last-of-type .modal');
    return {
      text: el.textContent.replace(/\s+/g, ' ').trim(),
      html: el.innerHTML,
      title: el.querySelector('.modal-title').textContent.trim(),
      adminLine: (el.querySelector('.ar-admin') || { textContent: null }).textContent,
      denyClass: el.querySelector('[data-act="no"]').className,
      allowClass: el.querySelector('[data-act="yes"]').className,
      questions: [...el.querySelectorAll('.ar-question')].map((q) => ({ title: q.querySelector('.ar-question-title').textContent, text: q.querySelector('.ar-question-text').textContent, danger: q.classList.contains('danger') })),
      pairs: Object.fromEntries([...el.querySelectorAll('.ar-row')].map((r) => [r.querySelector('.ar-k').textContent, [...r.querySelectorAll('.ar-pair')].map((q) => [q.querySelector('.ar-tag').textContent, q.querySelector('.ar-pair-body').textContent])])),
      rows: Object.fromEntries([...el.querySelectorAll('.ar-row')].map((r) => [r.querySelector('.ar-k').textContent, r.querySelector('.ar-val') ? r.querySelector('.ar-val').textContent : r.querySelector('.ar-v').textContent])),
      happen: (el.querySelector('.ar-happen') || { textContent: '' }).textContent
    };
  });
  // One of the boxes of a row: "Typed" (only where what was typed is not what is stored), "Will Be", "Now". Never one string with an arrow in it.
  const box = (d, key, tag) => { const p = (d.pairs[key] || []).find((x) => x[0] === tag); return p ? p[1] : null; };
  const yes = () => page.click('.modal [data-act="yes"]');
  const no = () => page.click('.modal [data-act="no"]');
  const grant = async () => { await allowAdminRequests(true); await admin(true); };
  const rowOf = (sql, params) => page.evaluate(({ sql, params }) => DB.row(sql, params), { sql, params: params || [] });

  /* ---------------------------------------------------------------- the table */

  describe('every change the assistant is offered, with admin requests allowed and Admin Mode on', () => {
    test('the table has a request for every change the assistant is offered, and for nothing else', async () => {
      const live = await page.evaluate(() => Commands.list({ assistant: true }).filter((c) => !c.readOnly).map((c) => c.name));
      assert.deepEqual(live.slice().sort(), CHANGES.slice().sort(), 'tools.json is the live list');
      assert.deepEqual(CHANGES.filter((n) => !REQUEST[n]), [], 'these changes have no row in REQUEST: add what a good request looks like');
      assert.deepEqual(Object.keys(REQUEST).filter((n) => !CHANGES.includes(n)), [], 'REQUEST names a command that does not exist');
      assert.ok(CHANGES.length >= 38);
      // The ruling's own list of what needs Admin Mode is the unit tests' one. The one it holds that is not offered is internal
      // (categories.updateAll, the Settings card's save, issue #71): it is unknown to the assistant, by name too.
      const offered = ADMIN_COMMANDS.filter((n) => CHANGES.includes(n));
      assert.deepEqual(ADMIN_COMMANDS.filter((n) => !offered.includes(n)), ['categories.updateAll']);
      const f = await make({});
      await connect(f);
      await grant();
      const res = await ask(f, 'categories.updateAll', { categories: [{ category: 'consult', defaultDiscountPct: 0 }] });
      assert.equal(res.errors[0].code, 'unknown-command');
      assert.equal(await modalCount(), 0);
    });

    test('a dry run of every change writes nothing and shows no dialog', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const before = await dump();
      let ok = 0;
      for (const name of CHANGES) {
        const res = await ask(f, name, REQUEST[name], true);
        assert.equal(res.dryRun === true || res.ok === false, true, name);
        if (res.ok) ok += 1;
        assert.equal(await modalCount(), 0, `${name}: a dry run shows no dialog`);
      }
      assert.equal(await dump(), before, 'a dry run of every change wrote nothing');
      assert.ok(ok >= 36, `only ${ok} dry runs passed: the table is out of date`);
    });

    test('with the setting off, or Admin Mode off, every change that needs Admin Mode is refused admin-required, with no dialog and no write', async () => {
      const f = await make({});
      await connect(f);
      await reseed();
      const before = await dump();
      for (const [setting, mode] of [[false, false], [false, true], [true, false]]) {
        await allowAdminRequests(setting); await admin(mode);
        for (const name of CHANGES.filter((n) => GATED.has(n))) {
          const res = await ask(f, name, REQUEST[name]);
          assert.equal(res.ok, false, `${name} (setting ${setting}, Admin Mode ${mode})`);
          assert.equal(res.errors[0].code, 'admin-required', `${name} (setting ${setting}, Admin Mode ${mode}): ${JSON.stringify(res)}`);
          assert.equal(res.errors[0].message, 'That needs Admin Mode. It works only if the person has allowed admin requests in the app’s Settings and Admin Mode is on, and even then the person must allow each change.');
          assert.equal(await modalCount(), 0, name);
        }
      }
      assert.equal(await dump(), before);
      // A change that needs no Admin Mode is not affected by either switch.
      await allowAdminRequests(false); await admin(false);
      const pending = send(f, 'bookings.create', { title: 'Plain Pete', date: DAY });
      await dialog();
      assert.equal((await view()).adminLine, null, 'no Admin Mode line for a change that needs none');
      await yes();
      assert.equal((await answer(f, pending)).ok, true);
    });

    for (const name of CHANGES) {
      test(`${name}: nothing is written before Allow; Deny, Esc, navigating away, the timeout and a withdrawn request write nothing; only Allow writes`, async () => {
        assert.ok(REQUEST[name], `${name} has no row in REQUEST`);
        const f = await make({});
        await connect(f);
        await grant();
        const input = REQUEST[name];
        const gated = GATED.has(name);
        for (const outcome of ['deny', 'esc', 'navigate', 'timeout', 'withdrawn', 'allow']) {
          await reseed();
          await page.evaluate((t) => Bridge.setTiming({ askTimeoutMs: t }), outcome === 'timeout' ? 900 : 290000);
          const before = await dump();
          const id = send(f, name, input);
          if (outcome !== 'timeout') await dialog();
          else assert.ok(await until(async () => (await modalCount()) === 1, 3000), 'the dialog opened before the timeout');
          const d = await view();
          assert.equal(await dump(), before, `${name} (${outcome}): nothing is written while the dialog is open`);
          if (outcome === 'deny') {
            assert.equal(d.title, 'Assistant Request');
            if (gated) {
              assert.equal(d.adminLine, 'This change needs Admin Mode.');
              assert.match(d.denyClass, /btn-danger/, 'the red button is Deny');
              assert.doesNotMatch(d.allowClass, /btn-danger|btn-primary/);
              assert.ok(d.questions.some((q) => q.title === 'Admin Mode Decision'), 'the Admin Mode decision is in this dialog and not a second one');
            } else {
              assert.equal(d.adminLine, null, `${name} needs no Admin Mode`);
            }
          }
          if (outcome === 'deny') await no();
          else if (outcome === 'esc') await page.keyboard.press('Escape');
          else if (outcome === 'navigate') await page.evaluate(() => { location.hash = location.hash === '#/instruments' ? '#/people' : '#/instruments'; });
          else if (outcome === 'withdrawn') f.sendEvent('cancel', { id });
          else if (outcome === 'allow') await yes();
          if (outcome === 'withdrawn') {
            assert.ok(await until(async () => (await modalCount()) === 0), 'the dialog is gone');
            await new Promise((r) => setTimeout(r, 150));
            assert.equal(f.resultFor(id), undefined, 'nobody is waiting for an answer, so none is sent');
          } else {
            const res = await answer(f, id, 10000, `${name}: ${outcome}`);
            if (outcome === 'allow') {
              assert.equal(res.ok, true, `${name}: ${JSON.stringify(res)}`);
              assert.notEqual(await dump(), before, `${name}: Allow writes`);
              const logged = await rowOf("SELECT COUNT(*) AS c FROM change_log WHERE actor='ai' AND command=?", [name]);
              assert.equal(logged.c, 1, `${name}: logged once as the assistant's`);
            } else {
              assert.equal(res.ok, false, `${name} (${outcome})`);
              assert.equal(res.errors[0].code, 'declined', `${name} (${outcome}): ${JSON.stringify(res)}`);
            }
          }
          if (outcome !== 'allow') assert.equal(await dump(), before, `${name} (${outcome}): nothing was written`);
          assert.equal(await modalCount(), 0);
        }
        assert.deepEqual(errors, []);
      });
    }
  });

  /* ---------------------------------------------------------------- what each is, in the dialog */

  describe('what the person reads for the changes that decide money, records and people', () => {
    test('people.create with contact details hidden: the dialog shows the person everything, the helper is sent no contact value, and the question is only theirs', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const contacts = ['ada@seed-example.org', '050-111 2233', '0501112233', 'zed@seed-example.org'];
      const leaked = (text) => contacts.filter((v) => text.toLowerCase().includes(v.toLowerCase()));
      // The person is "Possible Duplicate": same email as Ada.
      const id = send(f, 'people.create', { name: 'Zed Zeta', email: 'ada@seed-example.org' });
      await dialog();
      const d = await view();
      assert.equal(d.adminLine, 'This change needs Admin Mode.');
      assert.ok(d.questions.some((q) => q.title === 'Admin Mode Decision' && /Only Admin Mode can add a person/.test(q.text)));
      const dup = d.questions.find((q) => /Possible Duplicate/.test(q.title));
      assert.ok(dup, 'the person is asked about the duplicate');
      assert.ok(dup.text.includes('ada@seed-example.org'), 'the person reads the email in full');
      assert.ok(d.rows.email.includes('ada@seed-example.org'), 'and what was asked');
      await yes();
      const done = await answer(f, id);
      assert.equal(done.ok, true, JSON.stringify(done));
      assert.equal(done.message, 'Add Person: done.');
      assert.equal((await rowOf("SELECT COUNT(*) AS c FROM people WHERE name='Zed Zeta'")).c, 1);
      assert.deepEqual(leaked(JSON.stringify(f.log.map((r) => [r.method, r.url, r.body]))), [], 'no contact value reached the helper, in any answer');
      // A dry run says what would be asked and nothing of the duplicate.
      const dry = await ask(f, 'people.create', { name: 'Zed Again', email: 'ada@seed-example.org' }, true);
      assert.equal(dry.ok, true);
      assert.deepEqual(dry.wouldAsk.map((q) => q.code), ['admin-decision']);
      assert.deepEqual(leaked(JSON.stringify(f.log.map((r) => [r.method, r.url, r.body]))), []);
      assert.deepEqual(errors, []);
    });

    test('instruments.update of a cost: Will Be beside Now, the person allows or denies, and only Allow changes it', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      let id = send(f, 'instruments.update', { id: 1, cost: 150 });
      await dialog();
      let d = await view();
      assert.equal(d.adminLine, 'This change needs Admin Mode.');
      assert.deepEqual(d.pairs.cost, [['Will Be', '150'], ['Now', '100']]);
      assert.match(d.rows.id, /Seed Scope/);
      await no();
      assert.equal((await answer(f, id)).errors[0].code, 'declined');
      assert.equal((await rowOf('SELECT cost FROM instruments WHERE id=1')).cost, 100);
      id = send(f, 'instruments.update', { id: 1, cost: 150 });
      await dialog();
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      assert.equal((await rowOf('SELECT cost FROM instruments WHERE id=1')).cost, 150);
    });

    test('lists.add: the dialog names the list and the exact term (hidden characters marked), Now says it is not on the list, Deny adds nothing and Allow adds it', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      let id = send(f, 'lists.add', { name: 'modality', value: 'Cryo\u200F-EM' });
      await dialog();
      let d = await view();
      assert.equal(d.adminLine, 'This change needs Admin Mode.');
      assert.equal(d.rows.name, 'modality', 'which list');
      assert.deepEqual(d.pairs.value.map((p) => p[0]), ['Typed', 'Will Be', 'Now']);
      assert.match(box(d, 'value', 'Typed'), /^Cryo\[RLM\]-EM/, 'what was sent, with its hidden character marked');
      assert.match(box(d, 'value', 'Will Be'), /^Cryo_-EM/, 'the term as the list will hold it: the hidden character the assistant sent is replaced by an underscore');
      assert.match(d.text, /This request contains hidden characters\. They will be stored as _\./);
      assert.equal(box(d, 'value', 'Now'), '(not on the Modality / Technique list)');
      assert.equal(await page.evaluate(() => DB.rows("SELECT * FROM vocab WHERE category='MODALITY'").length), 0, 'nothing is written before Allow');
      await no();
      assert.equal((await answer(f, id)).errors[0].code, 'declined');
      assert.equal(await page.evaluate(() => DB.rows("SELECT * FROM vocab WHERE category='MODALITY'").length), 0);
      id = send(f, 'lists.add', { name: 'modality', value: 'Cryo-EM' });
      await dialog();
      d = await view();
      assert.deepEqual(d.pairs.value.map((p) => p[0]), ['Will Be', 'Now']);
      assert.equal(box(d, 'value', 'Will Be'), 'Cryo-EM');
      await yes();
      const res = await answer(f, id);
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.deepEqual(res.data, { list: 'modality', outcome: 'added' });
      assert.deepEqual((await page.evaluate(() => DB.rows("SELECT value FROM vocab WHERE category='MODALITY'"))).map((r) => r.value), ['Cryo-EM']);
      // A duplicate is refused with no dialog; without admin requests it is refused as needing Admin Mode.
      const dup = await ask(f, 'lists.add', { name: 'modality', value: 'micro-ct' });
      assert.equal(dup.errors[0].code, 'already-on-list');
      assert.equal(await modalCount(), 0);
      await allowAdminRequests(false);
      assert.equal((await ask(f, 'lists.add', { name: 'modality', value: 'Another' })).errors[0].code, 'admin-required');
      assert.equal(await modalCount(), 0);
    });

    /* Review of 1.16.0, finding 2: a change of money shows what is stored beside what would be, for every field that carries money or decides
       who pays. */
    const TIERS = "INSERT INTO pricing_tiers (id,name,is_retired) VALUES (1,'Academic',0),(2,'Industry',0); INSERT INTO instrument_tier_rates (instrument_id,tier_id,cost) VALUES (1,1,80);";
    const seedMore = (sql) => page.evaluate((x) => x.split(';').map((q) => q.trim()).filter(Boolean).forEach((q) => DB.run(q)), sql);

    test('instruments.update with tierRates: each tier is named, Now is the stored override, and a rate of null says what it does', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      await seedMore(TIERS);
      // A cut from 80 to 10, a new override on a tier with none, and the removal of one that exists.
      let id = send(f, 'instruments.update', { id: 1, tierRates: [{ tierId: 1, rate: 10 }, { tierId: 2, rate: 5 }] });
      await dialog();
      let d = await view();
      assert.deepEqual(d.pairs.tierRates, [['Will Be', 'Academic (#1): 10\nIndustry (#2): 52 tier rates'], ['Now', 'Academic (#1): 80\nIndustry (#2): No override']]);
      assert.ok(!/Current value not shown/.test(d.text), 'nothing about money reads "not shown"');
      await no();
      assert.equal((await answer(f, id)).errors[0].code, 'declined');
      assert.equal((await rowOf('SELECT cost FROM instrument_tier_rates WHERE instrument_id=1 AND tier_id=1')).cost, 80);
      id = send(f, 'instruments.update', { id: 1, tierRates: [{ tierId: 1, rate: null }] });
      await dialog();
      d = await view();
      assert.deepEqual(d.pairs.tierRates, [['Will Be', 'Academic (#1): No override1 tier rate'], ['Now', 'Academic (#1): 80']], 'the override that would be removed is shown');
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      assert.equal(await page.evaluate(() => DB.rows('SELECT * FROM instrument_tier_rates').length), 0);
      // Removing an override that does not exist says so, and a request that changes nothing folds.
      id = send(f, 'instruments.update', { id: 1, cost: 120, tierRates: [{ tierId: 2, rate: null }] });
      await dialog();
      d = await view();
      assert.match(d.text, /\d+ unchanged field(s)?: tierRates/);
      assert.ok(!('tierRates' in d.pairs));
      await no();
      await answer(f, id);
    });

    test('bookings.update with groupDiscount: the percent the booking was saved with is shown beside the instruction', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      await seedMore("UPDATE meetings SET group_org='Seed Lab', group_discount_pct=10 WHERE id=1");
      const id = send(f, 'bookings.update', { id: 1, groupDiscount: 'revoke' });
      await dialog();
      const d = await view();
      // The percent the command leaves is read from the saved booking: "revoke" is what was typed, 0 is what is stored.
      assert.deepEqual(d.pairs.groupDiscount, [['Typed', 'revoke'], ['Will Be', '0 percent group discount, as saved with this booking'], ['Now', '10 percent group discount, as saved with this booking']]);
      assert.ok(!/Current value not shown/.test(d.text));
      await no();
      await answer(f, id);
    });

    test('bookings.update with categoryDiscount (issue #71): an instruction, read as one; revoking a discount the booking does not have says nothing changes', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      // Meeting 1 was saved before the category discount existed: it holds none.
      let id = send(f, 'bookings.update', { id: 1, categoryDiscount: 'revoke' });
      await dialog();
      let d = await view();
      assert.deepEqual(d.pairs.categoryDiscount, [['Typed', 'revoke'], ['Will Be', '0 percent category discount, as saved with this booking'], ['Now', '0 percent category discount, as saved with this booking']]);
      assert.ok(d.text.includes('The booking already has this percent, so this instruction changes nothing.'), d.text);
      assert.ok(!d.text.includes('What is stored is not what was typed'), d.text);
      assert.ok(d.text.includes('Nothing will change.'), d.text);
      await no();
      await answer(f, id);

      // The same reading for a lab's discount revoked on a booking that has none.
      id = send(f, 'bookings.update', { id: 1, groupDiscount: 'revoke' });
      await dialog();
      d = await view();
      assert.ok(d.text.includes('The booking already has this percent, so this instruction changes nothing.'), d.text);
      assert.ok(!d.text.includes('What is stored is not what was typed'), d.text);
      await no();
      await answer(f, id);

      // A real change reads as an instruction with the percent it leaves.
      await seedMore("UPDATE category_policies SET default_discount_pct=100 WHERE category='consult'");
      id = send(f, 'bookings.update', { id: 1, categoryDiscount: 'apply' });
      await dialog();
      d = await view();
      assert.deepEqual(d.pairs.categoryDiscount, [['Typed', 'apply'], ['Will Be', '100 percent category discount, as saved with this booking'], ['Now', '0 percent category discount, as saved with this booking']]);
      assert.ok(d.text.includes('Typed is an instruction; Will Be is the percent it leaves on this booking.'), d.text);
      await no();
      await answer(f, id);
    });

    test('bookings.update lines: the stored amount of each instrument and the stored window of each staff member are shown whole', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      await seedMore("UPDATE meeting_instruments SET amount=2 WHERE meeting_id=1; INSERT INTO meeting_staff (meeting_id,person_id,start_time,end_time,line_cost) VALUES (1,2,'09:00','10:00',50)");
      const id = send(f, 'bookings.update', { id: 1, instruments: [{ id: 1, amount: 9 }], staff: [{ id: 2, start: '09:00', end: '09:30' }] });
      await dialog();
      const d = await view();
      assert.deepEqual(d.pairs.instruments, [['Typed', 'id: Seed Scope (#1), amount: 91 item'], ['Will Be', 'id: Seed Scope (#1), amount: 01 item'], ['Now', 'id: Seed Scope (#1), amount: 21 item']]);
      assert.deepEqual(d.pairs.staff, [['Will Be', 'id: Stan Staff (#2), start: 09:00, end: 09:301 staff member'], ['Now', 'id: Stan Staff (#2), start: 09:00, end: 10:001 staff member']]);
      assert.ok(!/Current amounts and times not shown|Current value not shown/.test(d.text));
      await no();
      await answer(f, id);
    });

    test('serviceEntries.update: quantity, rate and the total are each shown beside what is stored', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const id = send(f, 'serviceEntries.update', { id: 1, qty: 3, rate: 60 });
      await dialog();
      const d = await view();
      assert.deepEqual(d.pairs.qty, [['Will Be', '3'], ['Now', '2']]);
      assert.deepEqual(d.pairs.rate, [['Will Be', '60'], ['Now', '45']]);
      assert.match(d.pairs.Total[0][1], /180\.00/);
      assert.match(d.pairs.Total[1][1], /90\.00/, 'the stored total is beside the new one');
      await no();
      await answer(f, id);
    });

    test('serviceEntries.update (issue #72): the billed hours of staff time are shown beside the total, the stored ones beside them', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      // Entry 1 is Stan's 2 hours at 45, saved before the hour rule (no billed hours stored): 0.4 hours bill 1 hour.
      const id = send(f, 'serviceEntries.update', { id: 1, qty: 0.4 });
      await dialog();
      const d = await view();
      assert.deepEqual(d.pairs['Billed Hours'], [['Will Be', '1 h'], ['Now', 'None (not billed by the hour)']]);
      assert.match(d.pairs.Total[0][1], /45\.00/);
      assert.match(d.pairs.Total[1][1], /90\.00/);
      assert.ok(!/Current value not shown/.test(d.text));
      await no();
      await answer(f, id);
      const id2 = send(f, 'serviceEntries.update', { id: 1, exactHours: true });
      await dialog();
      const d2 = await view();
      assert.deepEqual(d2.pairs.exactHours, [['Will Be', 'Yes'], ['Now', 'No']]);
      await no();
      await answer(f, id2);
    });

    test('people.update of a staff rate and isStaff: Will Be beside Now', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const id = send(f, 'people.update', { id: 2, rate: 80, isStaff: false });
      await dialog();
      const d = await view();
      assert.deepEqual(d.pairs.rate, [['Will Be', '80'], ['Now', '50']]);
      assert.deepEqual(d.pairs.isStaff, [['Will Be', 'No'], ['Now', 'Yes']]);
      await no();
      await answer(f, id);
    });

    test('projects.create with a new PI: the person is told a new person is registered too, by name; the assistant is told nothing of it', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const id = send(f, 'projects.create', { title: 'Newcomer Project', newPi: { firstName: 'Nia', lastName: 'Newcomer', email: 'nia@seed-example.org' } });
      await dialog();
      const d = await view();
      assert.equal(d.happen, 'Project created successfully');
      const line = await page.evaluate(() => { const el = document.querySelector('.modal [data-ar="registers"]'); return el ? el.textContent : null; });
      assert.equal(line, 'A new person is registered too: Nia Newcomer (PI).');
      await yes();
      const done = await answer(f, id);
      assert.equal(done.ok, true, JSON.stringify(done));
      assert.ok(!/Nia|Newcomer|registered too/.test(JSON.stringify(done)), 'the assistant is told neither the name nor that a person was registered: ' + JSON.stringify(done));
      assert.equal((await rowOf("SELECT COUNT(*) AS c FROM people WHERE name='Nia Newcomer'")).c, 1);
      // A project with an existing PI has no such line.
      const id2 = send(f, 'projects.create', { title: 'Plain Project', piId: 1 });
      await dialog();
      assert.equal(await page.evaluate(() => document.querySelector('.modal [data-ar="registers"]')), null);
      await no();
      await answer(f, id2);
    });

    test('people.retire that would delete: while contact details are hidden, the person is told they will no longer be hidden where they appear in other text', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const SENTENCE = /contact details will no longer be hidden from the assistant where they appear in other text/;
      const dry = await ask(f, 'people.retire', { id: 4 }, true);
      assert.ok(!SENTENCE.test(JSON.stringify(dry)), 'the assistant is told a fixed sentence only');
      let id = send(f, 'people.retire', { id: 4 });
      await dialog();
      let d = await view();
      const del = d.questions.find((q) => /Delete/.test(q.title));
      assert.ok(del && SENTENCE.test(del.text), JSON.stringify(d.questions));
      await no();
      await answer(f, id);
      // With contact details shown nothing is hidden, so nothing is said.
      await page.evaluate(() => UI.storage.setItem('assistant-bridge-contacts', '1'));
      id = send(f, 'people.retire', { id: 4 });
      await dialog();
      d = await view();
      assert.ok(!SENTENCE.test(d.questions.map((q) => q.text).join(' ')));
      await no();
      await answer(f, id);
    });

    test('serviceEntries.cancel with waive: the person reads the charge and what was chosen, and Allow waives it; without a choice the assistant is handed the choice, with no dialog', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const open = await ask(f, 'serviceEntries.cancel', { id: 1 });
      assert.equal(open.ok, false);
      assert.equal(open.choice.field, 'billing', 'a value only a person should pick is handed back as a choice, and no dialog is opened');
      assert.equal(await modalCount(), 0);
      const id = send(f, 'serviceEntries.cancel', { id: 1, billing: 'waive' });
      await dialog();
      const d = await view();
      assert.equal(d.adminLine, 'This change needs Admin Mode.');
      const q = d.questions.find((x) => /choice-|Cancel Service Entry/.test(x.title) && /charge/.test(x.text));
      assert.ok(q, JSON.stringify(d.questions));
      assert.match(q.text, /Sample prep/);
      assert.match(q.text, /90\.00/, 'the charge is read in full');
      assert.match(q.text, /The assistant chose: Cancel & Waive Charge\./);
      assert.equal(d.rows['Belongs to Project'], 'Seed Live (P-1)');
      assert.equal((await rowOf('SELECT billing_retained AS b, is_cancelled AS c FROM service_entries WHERE id=1')).c, 0);
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      const e = await rowOf('SELECT billing_retained AS b, is_cancelled AS c FROM service_entries WHERE id=1');
      assert.deepEqual([e.c, e.b], [1, 0], 'cancelled and waived');
    });

    test('projects.archive: a project that holds something is archived, an empty one is deleted, and the dialog says which', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      let id = send(f, 'projects.archive', { id: 1 });
      await dialog();
      let d = await view();
      assert.equal(d.adminLine, 'This change needs Admin Mode.');
      assert.match(d.rows.id, /Seed Live/);
      assert.ok(d.questions.some((q) => /Archive/.test(q.title) && /archiv/i.test(q.text)), JSON.stringify(d.questions));
      assert.ok(!d.questions.some((q) => /Delete/.test(q.title)));
      await yes();
      let res = await answer(f, id);
      assert.equal(res.ok, true);
      assert.equal(res.data.outcome, 'archived');
      assert.equal((await rowOf('SELECT is_archived AS a FROM projects WHERE id=1')).a, 1);
      id = send(f, 'projects.archive', { id: 3 });
      await dialog();
      d = await view();
      assert.ok(d.questions.some((q) => /Delete/.test(q.title) && /permanent/i.test(q.text)), JSON.stringify(d.questions));
      assert.ok(d.questions.some((q) => q.danger), 'a delete asks a danger question');
      await no();
      assert.equal((await answer(f, id)).errors[0].code, 'declined');
      assert.equal((await rowOf('SELECT COUNT(*) AS c FROM projects WHERE id=3')).c, 1, 'denied: still there');
      id = send(f, 'projects.archive', { id: 3 });
      await dialog();
      await yes();
      res = await answer(f, id);
      assert.equal(res.data.outcome, 'deleted');
      assert.equal((await rowOf('SELECT COUNT(*) AS c FROM projects WHERE id=3')).c, 0);
    });

    test('a booking with a manual discount: the dialog carries the Admin Mode decision and the total it makes; Allow stores it', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const input = { title: 'Discounted Run', date: DAY, start: '09:00', end: '10:00', instruments: [{ id: 1 }], manualDiscountPct: 10 };
      const plain = await ask(f, 'bookings.create', Object.assign({}, input, { manualDiscountPct: 0, title: 'Plain Run' }), true);
      const id = send(f, 'bookings.create', input);
      await dialog();
      const d = await view();
      assert.equal(d.adminLine, 'This change needs Admin Mode.');
      const q = d.questions.find((x) => x.title === 'Admin Mode Decision');
      assert.ok(q && /Only Admin Mode can set a manual discount/.test(q.text), JSON.stringify(d.questions));
      const discounted = Math.round(plain.data.total * 90) / 100;
      assert.equal(d.rows.Total, '$' + discounted.toFixed(2), 'the total with the discount is shown');
      assert.ok(plain.data.total > discounted, 'it is lower than without the discount');
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      const b = await rowOf("SELECT discount_pct AS pct, total_cost AS total FROM meetings WHERE title='Discounted Run'");
      assert.equal(b.pct, 10);
      assert.ok(Math.abs(b.total - discounted) < 0.011, `${b.total} is the discounted total ${discounted}`);
    });

    test('billing decisions on a booking that has started: waiving its charge, lowering its total and moving it each reach the person with the figures', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      // Waive a started booking's charge: the choice is the assistant's own, so it is put to the person with the charge in it.
      const open = await ask(f, 'bookings.cancel', { id: 3 });
      assert.equal(open.ok, false);
      assert.equal(open.choice.field, 'billing');
      let id = send(f, 'bookings.cancel', { id: 3, billing: 'waive' });
      await dialog();
      let d = await view();
      assert.equal(d.adminLine, 'This change needs Admin Mode.');
      const waive = d.questions.find((x) => /charge/.test(x.text));
      assert.ok(waive, JSON.stringify(d.questions));
      assert.match(waive.text, /100\.00/);
      assert.match(waive.text, /The assistant chose: Cancel & Waive Charge\./);
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      assert.deepEqual(Object.values(await rowOf('SELECT is_cancelled AS c, billing_retained AS b FROM meetings WHERE id=3')), [1, 0]);
      await reseed();
      // Lower a started booking's total: Will Be beside Now, and the decision.
      id = send(f, 'bookings.update', { id: 3, manualDiscountPct: 20 });
      await dialog();
      d = await view();
      assert.equal(d.adminLine, 'This change needs Admin Mode.');
      assert.ok(d.questions.some((x) => x.title === 'Admin Mode Decision' && /Only Admin Mode can (change a booking's manual discount|lower the charge of a booking that has already started)/.test(x.text)), JSON.stringify(d.questions));
      assert.match(d.pairs.Total[0][1], /99\.36/, 'Will Be is the total with the discount');
      assert.match(d.pairs.Total[1][1], /100\.00/, 'Now is the total stored');
      await no();
      assert.equal((await answer(f, id)).errors[0].code, 'declined');
      assert.equal((await rowOf('SELECT total_cost AS t FROM meetings WHERE id=3')).t, 100, 'denied: the charge stands');
      // Move it to a time that has not started: the person is asked, in words that fit.
      id = send(f, 'bookings.update', { id: 3, date: '2027-09-09' });
      await dialog();
      d = await view();
      assert.ok(d.questions.some((x) => x.title === 'Admin Mode Decision' && /move a booking that has already started/.test(x.text)), JSON.stringify(d.questions));
      await no();
      await answer(f, id);
      assert.equal((await rowOf('SELECT date FROM meetings WHERE id=3')).date, '2026-01-10');
    });

    test('a lab\'s group discount revoked on a booking is an Admin Mode decision too', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const id = send(f, 'bookings.create', { title: 'Revoked Run', date: DAY, groupDiscount: 'revoke' });
      await dialog();
      const d = await view();
      assert.equal(d.adminLine, 'This change needs Admin Mode.');
      assert.ok(d.questions.some((x) => x.title === 'Admin Mode Decision' && /revoke or re-apply a lab's group discount/.test(x.text)));
      await no();
      assert.equal((await answer(f, id)).errors[0].code, 'declined');
    });

    test('the owner\'s ruling on Q1: approving the category discount on a booking\'s instruments is refused without the grant; with it the dialog shows the decision, Now beside Will Be, and the total', async () => {
      const f = await make({});
      await connect(f);
      await reseed();
      // Meeting 1 is a consult with an instrument billed by time (09:00-10:00 on Seed Scope at 100 an hour). Price it first, so it has a charge.
      // (It was saved before the category discount existed, so it is given the consult's percent first: on its staff time, of which it has none.)
      await seedMore("UPDATE category_policies SET default_discount_pct=100 WHERE category='consult'; UPDATE meetings SET category_discount_pct=100 WHERE id=1");
      assert.equal((await page.evaluate(() => Commands.run('bookings.update', { id: 1, end: '10:30' }, { actor: 'ui', admin: false }))).ok, true);
      const before = await rowOf('SELECT category_discount_instruments AS a, total_cost AS t FROM meetings WHERE id=1');
      assert.ok(before.t > 0, 'the instrument is charged in full');
      // Without the grant: refused at once, with no dialog and nothing written.
      const refused = await ask(f, 'bookings.update', { id: 1, categoryDiscountInstruments: true });
      assert.equal(refused.errors[0].code, 'admin-required');
      assert.equal(await modalCount(), 0);
      assert.deepEqual(await rowOf('SELECT category_discount_instruments AS a, total_cost AS t FROM meetings WHERE id=1'), before);
      // With it: the dialog.
      await grant();
      const id = send(f, 'bookings.update', { id: 1, categoryDiscountInstruments: true });
      await dialog();
      const d = await view();
      assert.equal(d.adminLine, 'This change needs Admin Mode.');
      assert.ok(d.questions.some((x) => x.title === 'Admin Mode Decision' && /approve or withdraw the category discount on a booking's instruments/.test(x.text)), JSON.stringify(d.questions));
      assert.deepEqual(d.pairs.categoryDiscountInstruments, [['Will Be', 'Yes'], ['Now', 'No']]);
      assert.ok(!/Current value not shown/.test(d.text), d.text);
      assert.equal(d.pairs.Total[0][1], '$0.00', 'Will Be is the total with the instruments discounted');
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      assert.deepEqual(await rowOf('SELECT category_discount_instruments AS a, total_cost AS t FROM meetings WHERE id=1'), { a: 1, t: 0 });
      // A change of category drops the approval (rulings section 7, D-k): the dialog says so under Also Changes, from the state the command leaves.
      const id2 = send(f, 'bookings.update', { id: 1, category: 'sync' });
      await dialog();
      const also = await page.evaluate(() => [...document.querySelectorAll('.modal-dim:last-of-type .modal [data-ar="also"] .ar-row')].map((r) => r.querySelector('.ar-val').textContent).join('\n'));
      assert.match(also, /Category Discount on Instruments/, also);
      await no();
      assert.equal((await answer(f, id2)).errors[0].code, 'declined');
      assert.equal((await rowOf('SELECT category_discount_instruments AS a FROM meetings WHERE id=1')).a, 1, 'denied: the approval stands');
      // D-o: a longer booking raises the instruments' charge the approval covers. With the grant, keeping the approval is an Admin Mode decision.
      const id3 = send(f, 'bookings.update', { id: 1, end: '12:00' });
      await dialog();
      let d3 = await view();
      assert.equal(d3.adminLine, 'This change needs Admin Mode.');
      assert.ok(d3.questions.some((x) => x.title === 'Admin Mode Decision' && /keep the category discount on a booking's instruments when their charge goes up/.test(x.text)), JSON.stringify(d3.questions));
      await no();
      assert.equal((await answer(f, id3)).errors[0].code, 'declined');
      // Without Admin Mode the same request drops the approval: no Admin Mode line, and Also Changes says the approval goes.
      await admin(false);
      const id4 = send(f, 'bookings.update', { id: 1, end: '12:00' });
      await dialog();
      d3 = await view();
      assert.equal(d3.adminLine, null);
      const also4 = await page.evaluate(() => [...document.querySelectorAll('.modal-dim:last-of-type .modal [data-ar="also"] .ar-row')].map((r) => r.querySelector('.ar-val').textContent).join('\n'));
      assert.match(also4, /Category Discount on Instruments/, also4);
      await yes();
      assert.equal((await answer(f, id4)).ok, true);
      const after4 = await rowOf('SELECT category_discount_instruments AS a, total_cost AS t, end_time AS e FROM meetings WHERE id=1');
      assert.deepEqual([after4.a, after4.e, after4.t > 0], [0, '12:00', true]);
    });
  });

  describe('what the person reads (second review of 1.16.0)', () => {
    const seedMore2 = (sql) => page.evaluate((x) => x.split(';').map((q) => q.trim()).filter(Boolean).forEach((q) => DB.run(q)), sql);

    // S2: reinstating says what the charge does, in words, with the stored total.
    test('serviceEntries.reinstate: a dropped charge says it will count toward Project Costs again; a kept one says it stays', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      let id = send(f, 'serviceEntries.reinstate', { id: 2 });
      await dialog();
      let d = await view();
      assert.equal(d.rows.Charge, 'This charge of $45.00 will count toward Project Costs again.');
      await no();
      assert.equal((await answer(f, id)).errors[0].code, 'declined');
      await seedMore2('UPDATE service_entries SET billing_retained=1 WHERE id=2');
      id = send(f, 'serviceEntries.reinstate', { id: 2 });
      await dialog();
      d = await view();
      assert.equal(d.rows.Charge, 'Its charge of $45.00 was kept and stays.');
      await no();
      await answer(f, id);
      // Nothing to say about an entry with no charge.
      await seedMore2('UPDATE service_entries SET total_cost=0 WHERE id=2');
      id = send(f, 'serviceEntries.reinstate', { id: 2 });
      await dialog();
      assert.ok(!('Charge' in (await view()).rows));
      await no();
      await answer(f, id);
    });

    test('bookings.reinstate: the same two sentences, with the booking\'s stored total', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      await seedMore2('UPDATE meetings SET total_cost=100, billing_retained=0 WHERE id=2');
      let id = send(f, 'bookings.reinstate', { id: 2 });
      await dialog();
      let d = await view();
      assert.equal(d.rows.Charge, 'This charge of $100.00 will count toward Project Costs again.');
      await no();
      assert.equal((await answer(f, id)).errors[0].code, 'declined');
      await seedMore2('UPDATE meetings SET billing_retained=1 WHERE id=2');
      id = send(f, 'bookings.reinstate', { id: 2 });
      await dialog();
      d = await view();
      assert.equal(d.rows.Charge, 'Its charge of $100.00 was kept and stays.');
      await no();
      await answer(f, id);
    });

    // Nit a.
    test('bookings.update with groupDiscount "apply": Will Be shows the lab\'s current percent', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      await seedMore2("UPDATE meetings SET group_org='Seed Lab', group_discount_pct=0 WHERE id=1; INSERT INTO group_discounts (org, percent) VALUES ('Seed Lab', 10)");
      const id = send(f, 'bookings.update', { id: 1, groupDiscount: 'apply' });
      await dialog();
      const d = await view();
      assert.deepEqual(d.pairs.groupDiscount, [['Typed', 'apply'], ['Will Be', '10 percent group discount, as saved with this booking'], ['Now', '0 percent group discount, as saved with this booking']]);
      await no();
      await answer(f, id);
    });

    // Review of 1.16.0, M1 (third round): the dialog states what the COMMAND resolved. The command matches a lab regardless of capitals, accents and
    // spacing; the dialog used to look the percent up by the text as typed ("other lab" has no discount, "Other Lab" has 25) and said 0.
    describe('the lab and its group discount are what the command resolved (M1)', () => {
      const LABS = "INSERT INTO group_discounts (org,percent) VALUES ('Seed Lab',10),('Other Lab',25); UPDATE people SET organization='Other Lab' WHERE id=4; INSERT INTO people (id,name,type,organization,email,is_staff,rate,is_retired) VALUES (5,'Pia Plain','PhD','Plain Lab','pia@seed-example.org',0,0,0)";
      const booking = (id) => rowOf('SELECT group_org, group_discount_pct FROM meetings WHERE id=?', [id]);
      const setup = async () => {
        const f = await make({});
        await connect(f);
        await grant();
        await reseed();
        await seedMore2(LABS);
        return f;
      };

      test('bookings.update "other lab" with apply: the row says 25 percent and Other Lab, and Allow stores exactly that', async () => {
        const f = await setup();
        const id = send(f, 'bookings.update', { id: 1, groupOrg: 'other lab', groupDiscount: 'apply' });
        await dialog();
        const d = await view();
        assert.equal(box(d, 'groupDiscount', 'Typed'), 'apply');
        assert.equal(box(d, 'groupDiscount', 'Will Be'), '25 percent group discount, as saved with this booking');
        assert.equal(box(d, 'groupOrg', 'Typed'), 'other lab');
        assert.equal(box(d, 'groupOrg', 'Will Be'), 'Other Lab');
        await yes();
        assert.equal((await answer(f, id)).ok, true);
        assert.deepEqual(await booking(1), { group_org: 'Other Lab', group_discount_pct: 25 });
      });

      test('bookings.create "other lab" with apply: the row says 25 percent and Other Lab, and Allow stores exactly that', async () => {
        const f = await setup();
        const id = send(f, 'bookings.create', { title: 'Lab Run', date: DAY, groupOrg: 'other lab', groupDiscount: 'apply' });
        await dialog();
        const d = await view();
        assert.equal(box(d, 'groupDiscount', 'Typed'), 'apply');
        assert.equal(box(d, 'groupDiscount', 'Will Be'), '25 percent group discount, as saved with this booking');
        assert.equal(box(d, 'groupOrg', 'Typed'), 'other lab');
        assert.equal(box(d, 'groupOrg', 'Will Be'), 'Other Lab');
        assert.equal(box(d, 'groupOrg', 'Now'), null, 'a create has nothing stored yet');
        await yes();
        assert.equal((await answer(f, id)).ok, true);
        const made = await rowOf("SELECT group_org, group_discount_pct FROM meetings WHERE title='Lab Run'");
        assert.deepEqual(made, { group_org: 'Other Lab', group_discount_pct: 25 });
      });

      test('a lab typed with a no-break space at its end is shown with an edge marker, and its length', async () => {
        const f = await setup();
        const id = send(f, 'bookings.create', { title: 'Edge Run', date: DAY, groupOrg: 'Other Lab\u00A0', groupDiscount: 'apply' });
        await dialog();
        const d = await view();
        const typed = box(d, 'groupOrg', 'Typed');
        assert.ok(typed && typed.includes('Other Lab[U+00A0]'), `the typed lab reads ${JSON.stringify(typed)}`);
        assert.notEqual(box(d, 'groupOrg', 'Will Be'), typed, 'the lab without the character is not shown alike');
        await no();
        await answer(f, id);
      });

      test('revoke names the resolved lab and stores 0; a lab with no discount says 0 percent and stores 0', async () => {
        const f = await setup();
        await seedMore2('UPDATE meetings SET group_discount_pct=10 WHERE id=1');
        let id = send(f, 'bookings.update', { id: 1, groupOrg: 'other lab', groupDiscount: 'revoke' });
        await dialog();
        let d = await view();
        assert.equal(box(d, 'groupDiscount', 'Typed'), 'revoke');
        assert.equal(box(d, 'groupDiscount', 'Will Be'), '0 percent group discount, as saved with this booking');
        assert.equal(box(d, 'groupOrg', 'Will Be'), 'Other Lab');
        await yes();
        assert.equal((await answer(f, id)).ok, true);
        assert.deepEqual(await booking(1), { group_org: 'Other Lab', group_discount_pct: 0 });
        id = send(f, 'bookings.update', { id: 1, groupOrg: 'plain lab', groupDiscount: 'apply' });
        await dialog();
        d = await view();
        assert.equal(box(d, 'groupDiscount', 'Will Be'), '0 percent group discount, as saved with this booking');
        assert.equal(box(d, 'groupOrg', 'Typed'), 'plain lab');
        assert.equal(box(d, 'groupOrg', 'Will Be'), 'Plain Lab');
        await yes();
        assert.equal((await answer(f, id)).ok, true);
        assert.deepEqual(await booking(1), { group_org: 'Plain Lab', group_discount_pct: 0 });
      });

      test('a lab sent exactly as listed has no Typed box, and apply without a lab uses the one the booking holds', async () => {
        const f = await setup();
        await seedMore2("UPDATE meetings SET group_org='Other Lab', group_discount_pct=0 WHERE id=1");
        const id = send(f, 'bookings.update', { id: 1, groupDiscount: 'apply' });
        await dialog();
        const d = await view();
        assert.equal(box(d, 'groupDiscount', 'Typed'), 'apply');
        assert.equal(box(d, 'groupDiscount', 'Will Be'), '25 percent group discount, as saved with this booking');
        await yes();
        assert.equal((await answer(f, id)).ok, true);
        assert.deepEqual(await booking(1), { group_org: 'Other Lab', group_discount_pct: 25 });
        const id2 = send(f, 'bookings.update', { id: 1, groupOrg: 'Other Lab', title: 'Renamed' });
        await dialog();
        const d2 = await view();
        assert.equal(box(d2, 'groupOrg', 'Typed'), null, 'no Typed box for a lab spelled as listed');
        assert.ok(!(d2.pairs.groupOrg || []).some((x) => x[0] === 'Typed'));
        await no();
        await answer(f, id2);
      });

      test('the assistant\'s own copy of the answer holds the percent as a number and not the lab\'s name', async () => {
        const f = await setup();
        const dry = await ask(f, 'bookings.update', { id: 1, groupOrg: 'other lab', groupDiscount: 'apply' }, true);
        assert.equal(dry.ok, true);
        assert.equal(dry.data.groupPct, 25);
        assert.ok(!('groupOrg' in dry.data), 'the lab\'s name is stored text, left out of the constructed copy');
      });
    });

    // Nit e: 0, no override and null are three different things and are never folded into each other.
    test('tierRates: a rate of 0 is not "no override", and neither folds into the other', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      await seedMore2("INSERT INTO pricing_tiers (id,name,is_retired) VALUES (1,'Academic',0),(2,'Industry',0); INSERT INTO instrument_tier_rates (instrument_id,tier_id,cost) VALUES (1,1,0)");
      // A stored override of 0, asked to become "no override" (null): a change.
      let id = send(f, 'instruments.update', { id: 1, tierRates: [{ tierId: 1, rate: null }] });
      await dialog();
      let d = await view();
      assert.ok(d.pairs.tierRates, 'shown as a change, not folded into "unchanged"');
      assert.match(d.pairs.tierRates[0][1], /No override/);
      assert.equal(d.pairs.tierRates[1][1], 'Academic (#1): 0');
      await no();
      await answer(f, id);
      // No override stored, asked to become 0: a change.
      id = send(f, 'instruments.update', { id: 1, tierRates: [{ tierId: 2, rate: 0 }] });
      await dialog();
      d = await view();
      assert.ok(d.pairs.tierRates);
      assert.equal(d.pairs.tierRates[1][1], 'Industry (#2): No override');
      assert.match(d.pairs.tierRates[0][1], /^Industry \(#2\): 0/);
      await no();
      await answer(f, id);
      // 0 asked where 0 is stored: folded (nothing to approve).
      id = send(f, 'instruments.update', { id: 1, cost: 130, tierRates: [{ tierId: 1, rate: 0 }] });
      await dialog();
      d = await view();
      assert.ok(!d.pairs.tierRates);
      assert.match(d.text, /unchanged field(s)?: tierRates/);
      await no();
      await answer(f, id);
    });

    test('a plain number field: 0 where nothing is stored, and nothing where 0 is stored, are changes; 0 where 0 is stored is not', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      await seedMore2('UPDATE people SET rate=NULL WHERE id=2');
      let id = send(f, 'people.update', { id: 2, rate: 0 });
      await dialog();
      let d = await view();
      assert.ok(d.pairs.rate, 'stored nothing, asked 0: a change');
      assert.equal(d.pairs.rate[1][1], '(none)');
      await no();
      await answer(f, id);
      await seedMore2('UPDATE people SET rate=0 WHERE id=2');
      id = send(f, 'people.update', { id: 2, rate: 0, note: 'n' });
      await dialog();
      d = await view();
      assert.ok(!d.pairs.rate, 'stored 0, asked 0: folded');
      await no();
      await answer(f, id);
    });

    // Nit c.
    test('the dry run that follows a "changed while you were deciding" reopen fails: the person is told nothing was changed', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const input = { title: 'Reopened Rex', date: DAY, start: '09:00', end: '10:00', instruments: [{ id: 1 }] };
      // The fourth dry run (the first after the reopen) finds the slot taken.
      await page.evaluate((day) => {
        const real = Commands.runExternal.bind(Commands);
        let dry = 0;
        window.__restoreRun = () => { Commands.runExternal = real; };
        Commands.runExternal = (n, i, r, t) => {
          if (n === 'bookings.create' && r && r.dryRun && ++dry === 4) {
            DB.run("INSERT INTO meetings (id,title,date,start_time,end_time,is_cancelled) VALUES (91,'Taken Late',?, '09:00','10:00',0)", [day]);
            DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (91,1,0,0)');
          }
          return real(n, i, r, t);
        };
      }, DAY);
      try {
        const id = send(f, 'bookings.create', input);
        await dialog();
        await page.evaluate(() => DB.run('UPDATE instruments SET cost=300 WHERE id=1'));
        await yes();
        const res = await answer(f, id);
        assert.equal(res.ok, false, JSON.stringify(res));
        assert.equal(await lastToast(), 'Nothing was changed: the request can no longer be carried out as shown.');
        assert.equal(await modalCount(), 0);
        assert.equal((await rowOf("SELECT COUNT(*) AS c FROM meetings WHERE title='Reopened Rex'")).c, 0);
      } finally {
        await page.evaluate(() => window.__restoreRun && window.__restoreRun());
      }
    });

    // S1.
    test('a contact detail sent as [hidden] (a whole record echoed back) is refused with no dialog, in a dry run too, and nothing is stored', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const before = await dump();
      for (const field of ['email', 'mobile', 'workId', 'otherId', 'orcid']) {
        const dry = await ask(f, 'people.update', { id: 1, [field]: '[hidden]' }, true);
        assert.equal(dry.ok, false);
        assert.deepEqual(dry.errors.map((e) => [e.code, e.field]), [['hidden-marker', field]]);
        const real = await ask(f, 'people.update', { id: 1, [field]: '[hidden]' });
        assert.deepEqual(real.errors.map((e) => e.code), ['hidden-marker']);
        assert.equal(real.errors[0].message, 'The text you sent contains [hidden]. Leave a field out to keep what is stored, or ask the person to type the detail.');
        assert.equal(await modalCount(), 0, 'no dialog opened');
      }
      assert.equal(await dump(), before, 'nothing was stored');
    });
  });

  describe('text the assistant was shown in place of a detail is not taken back (S1)', () => {
    test('a note that echoes [hidden] is refused with no dialog, in a dry run too, and the stored note keeps its number', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      await page.evaluate(() => DB.run("UPDATE meetings SET note='Call Ada on 050-111 2233 before' WHERE id=1"));
      const before = await dump();
      for (const dryRun of [true, false]) {
        const res = await ask(f, 'bookings.update', { id: 1, note: 'Call Ada on [hidden] before' }, dryRun);
        assert.equal(res.ok, false);
        assert.deepEqual(res.errors.map((e) => [e.code, e.field]), [['hidden-marker', 'note']]);
        assert.equal(res.errors[0].message, 'The text you sent contains [hidden]. Leave a field out to keep what is stored, or ask the person to type the detail.');
        assert.equal(await modalCount(), 0, 'no dialog opened');
      }
      assert.equal(await dump(), before, 'nothing was stored');
      assert.equal((await rowOf('SELECT note FROM meetings WHERE id=1')).note, 'Call Ada on 050-111 2233 before');
    });
  });

  /* ---------------------------------------------------------------- what is shown is what is stored (fourth review) */

  // The dialog's "Will Be" is READ from the records the command leaves behind (the app's reader runs inside the dry run, before the rollback), not
  // taken from what the assistant typed. Each test below asserts the dialog's text against what the database holds after Allow.
  describe('what the dialog says will be stored is what is stored (fourth review of 1.16.0)', () => {
    const more = (sql) => page.evaluate((x) => x.split(';').map((q) => q.trim()).filter(Boolean).forEach((q) => DB.run(q)), sql);
    const setup = async () => { const f = await make({}); await connect(f); await grant(); await reseed(); await more(EXTRAS); return f; };

    // The rows of the dialog that carry a field of the request: its key, the "Will Be" text, whether a note stands under it, and "Now" if shown.
    const shown = () => page.evaluate(() => {
      const el = document.querySelector('.modal-dim:last-of-type .modal');
      const sections = [...el.querySelectorAll('.ar-heading')].map((h) => ({ title: h.textContent, list: h.parentElement.querySelector('.ar-list') }));
      const rowsOf = (title) => { const s = sections.find((x) => x.title === title); return s && s.list ? [...s.list.querySelectorAll('.ar-row')] : []; };
      const read = (r) => {
        const pairs = [...r.querySelectorAll('.ar-pair')];
        const will = pairs.find((p) => p.querySelector('.ar-tag').textContent === 'Will Be');
        const now = pairs.find((p) => p.querySelector('.ar-tag').textContent === 'Now');
        const typed = pairs.find((p) => p.querySelector('.ar-tag').textContent === 'Typed');
        const val = (p) => (p && p.querySelector('.ar-val') ? p.querySelector('.ar-val').textContent : null);
        return { key: r.querySelector('.ar-k').textContent, will: will ? val(will) : (r.querySelector('.ar-val') ? r.querySelector('.ar-val').textContent : null), now: val(now), typed: val(typed), note: (r.querySelector('[data-ar="note"]') || { textContent: null }).textContent };
      };
      const un = el.querySelector('.ar-unchanged');
      return {
        asked: rowsOf('What Was Asked').map(read), happen: rowsOf('What Will Happen').map(read),
        unchanged: un ? un.textContent.replace(/^\d+ unchanged fields?: /, '').split(', ') : [],
        fallback: (el.querySelector('[data-ar="fallback"]') || { textContent: null }).textContent
      };
    });
    // The readers' own output on the records as they are now, for the keys of `input`.
    const readNow = (name, input, id, result) => page.evaluate(({ name, input, id, result }) => Bridge.readState({ name }, input, id, result), { name, input, id, result });
    const money = (v) => page.evaluate((x) => UI.fmtMoney(x), v);

    // Sends `input`, opens the dialog, allows it, and checks every row against what the database holds. Returns what the dialog showed.
    async function proves(f, name, input, label) {
      const isCreate = /\.create$/.test(name);
      const before = isCreate ? null : await readNow(name, input, input.id, null);
      const id = send(f, name, input);
      await dialog();
      const d = await shown();
      assert.equal(d.fallback, null, `${label}: the stored result was previewed`);
      await yes();
      const res = await answer(f, id, 10000, label);
      assert.equal(res.ok, true, `${label}: ${JSON.stringify(res)}`);
      const recordId = isCreate ? res.id : input.id;
      const after = await readNow(name, input, recordId, res);
      let checked = 0;
      for (const r of d.asked) {
        if (r.key === 'id' || !(r.key in input)) continue;
        // A field that only names the record (or the pair a membership is about) is shown by the name it points at, as it is now.
        if ((await page.evaluate(([n, k]) => Bridge.coverageOf(n, k), [name, r.key])) === 'identity') continue;
        const reading = after.fields[r.key];
        if (!reading) { assert.ok(r.note, `${label}: ${r.key} has no reader and says it is as typed`); continue; }
        if (reading.differs) {
          // What was typed is in a box of its own, beside the stored value; the two are never one string.
          assert.notEqual(r.typed, null, `${label}: ${r.key} has a Typed box: ${JSON.stringify(r)}`);
          assert.equal(r.will, reading.text, `${label}: ${r.key}: Will Be is the stored ${JSON.stringify(reading.text)}`);
          assert.ok(r.note, `${label}: ${r.key} says it is not what was typed`);
        } else {
          assert.equal(r.typed, null, `${label}: ${r.key} was stored as typed, so there is no Typed box`);
          assert.equal(r.will, reading.text, `${label}: ${r.key} is what is stored`);
        }
        if (before && before.fields[r.key] && r.now !== null) assert.equal(r.now, before.fields[r.key].text, `${label}: ${r.key}: Now is what was stored`);
        checked += 1;
      }
      // Every field the dialog folded into "unchanged" is, in fact, as it was and as typed.
      for (const key of d.unchanged) {
        assert.ok(before && before.fields[key] && after.fields[key], `${label}: ${key} unchanged`);
        assert.equal(after.fields[key].sig, before.fields[key].sig, `${label}: ${key} really is unchanged`);
        assert.equal(after.fields[key].differs, false, `${label}: ${key} is what was typed`);
      }
      // The money rows are the stored figures.
      const table = { bookings: ['meetings', [['Subtotal', 'subtotal'], ['Total Before Tax', 'total_before_tax'], ['Total', 'total_cost']]], serviceEntries: ['service_entries', [['Total', 'total_cost']]] }[name.split('.')[0]];
      if (table && /\.(create|update)$/.test(name)) {
        const row = await rowOf(`SELECT * FROM ${table[0]} WHERE id=?`, [recordId]);
        const series = res.data && Array.isArray(res.data.ids) && res.data.ids.length > 1;
        for (const [key, column] of table[1]) {
          const r = d.happen.find((x) => x.key === (series ? key + ' per Booking' : key));
          assert.ok(r, `${label}: a "${key}" row`);
          assert.equal(r.will, await money(row[column]), `${label}: ${key} is what is stored`);
        }
        // Issue #72: a service entry's billed hours, when it has any, are the stored ones too.
        if (table[0] === 'service_entries' && row.billed_hours != null) {
          const r = d.happen.find((x) => x.key === 'Billed Hours');
          assert.ok(r, `${label}: a "Billed Hours" row`);
          assert.equal(r.will, (await page.evaluate((x) => UI.round2(x), row.billed_hours)) + ' h', `${label}: Billed Hours is what is stored`);
        }
      }
      return { d, res, checked, after };
    }

    test('projects.update with a blank code: the dialog shows the generated code, the stored one, beside the blank that was typed (F4)', async () => {
      const f = await setup();
      const id = send(f, 'projects.update', { id: 1, code: '' });
      await dialog();
      const d = await view();
      const will = box(d, 'code', 'Will Be');
      assert.equal(box(d, 'code', 'Typed'), '(blank)', 'what was typed, in its own box');
      assert.match(will, /^PRJ-\d{4}-\d{3}$/, 'the generated code');
      assert.equal(box(d, 'code', 'Now'), 'P-1', 'Now is the code the project holds');
      assert.deepEqual(d.pairs.code.map((x) => x[0]), ['Typed', 'Will Be', 'Now']);
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      const stored = (await rowOf('SELECT code FROM projects WHERE id=1')).code;
      assert.equal(will, stored, 'the dialog said exactly what was stored');
      assert.match(stored, /^PRJ-\d{4}-\d{3}$/);
    });

    test('a title with a line break: the one-line title that is stored is shown in its own box beside what was typed, for a project and for a booking', async () => {
      const f = await setup();
      for (const [name, table, input] of [['projects.update', 'projects', { id: 1, title: 'Future\nRun 2' }], ['bookings.update', 'meetings', { id: 1, title: 'Future\nRun 2' }]]) {
        await reseed(); await more(EXTRAS);
        const id = send(f, name, input);
        await dialog();
        const d = await view();
        assert.equal(box(d, 'title', 'Typed'), 'Future\nRun 2', name);
        assert.equal(box(d, 'title', 'Will Be'), 'FutureRun 2', name);
        await yes();
        assert.equal((await answer(f, id)).ok, true);
        assert.equal((await rowOf(`SELECT title FROM ${table} WHERE id=1`)).title, 'FutureRun 2', `${name}: that is what is stored`);
      }
    });

    test('an amount on an instrument billed by time is ignored: the dialog shows the 0 that is stored, with a note, even though nothing changes', async () => {
      const f = await setup();
      const id = send(f, 'bookings.update', { id: 1, instruments: [{ id: 1, amount: 7 }] });
      await dialog();
      const d = await shown();
      const row = d.asked.find((r) => r.key === 'instruments');
      assert.ok(row, 'the row is shown and not folded away');
      assert.equal(row.typed, 'id: Seed Scope (#1), amount: 7');
      assert.equal(row.will, 'id: Seed Scope (#1), amount: 0');
      assert.match(row.note, /not what was typed/);
      assert.ok(!d.unchanged.includes('instruments'));
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      assert.equal((await rowOf('SELECT amount FROM meeting_instruments WHERE meeting_id=1 AND instrument_id=1')).amount, 0, 'stored 0, as shown');
    });

    test('an ORCID iD sent as an address: the person\'s dialog shows the form that is stored; nothing of it, and no `after`, is in what the assistant is sent', async () => {
      const f = await setup();
      const url = 'https://orcid.org/0000-0002-1825-0097/';
      const dry = await ask(f, 'people.update', { id: 4, orcid: url }, true);
      assert.equal(dry.ok, true, JSON.stringify(dry));
      const id = send(f, 'people.update', { id: 4, orcid: url });
      await dialog();
      const d = await view();
      assert.equal(box(d, 'orcid', 'Typed'), url);
      assert.equal(box(d, 'orcid', 'Will Be'), '0000-0002-1825-0097');
      await yes();
      const res = await answer(f, id);
      assert.equal(res.ok, true);
      assert.equal((await rowOf('SELECT orcid FROM people WHERE id=4')).orcid, '0000-0002-1825-0097');
      for (const text of [JSON.stringify(dry), JSON.stringify(res)]) {
        assert.ok(!/0000-0002-1825-0097|orcid\.org|"after"/i.test(text), 'neither answer to the assistant holds the detail or the person\'s preview');
      }
      const sent = f.log.filter((l) => l.method === 'POST' && /\/result/.test(l.url)).map((l) => l.body).join('\n');
      assert.ok(!/0000-0002-1825-0097|orcid\.org|"after"/i.test(sent), 'and nothing the helper was sent does');
    });

    test('a lab typed in other capitals: the dialog shows the lab and percent that are stored', async () => {
      const f = await setup();
      const r = await proves(f, 'bookings.update', { id: 1, groupOrg: 'other lab', groupDiscount: 'apply' }, 'lab case');
      assert.equal(r.d.asked.find((x) => x.key === 'groupOrg').typed, 'other lab');
      assert.equal(r.d.asked.find((x) => x.key === 'groupOrg').will, 'Other Lab');
      assert.equal(r.d.asked.find((x) => x.key === 'groupDiscount').typed, 'apply');
      assert.equal(r.d.asked.find((x) => x.key === 'groupDiscount').will, '25 percent group discount, as saved with this booking');
      assert.deepEqual(await rowOf('SELECT group_org, group_discount_pct FROM meetings WHERE id=1'), { group_org: 'Other Lab', group_discount_pct: 25 });
    });

    test('per-tier rates: the stored override of each tier is what Will Be says, and a tier with none says so', async () => {
      const f = await setup();
      const r = await proves(f, 'instruments.update', { id: 1, tierRates: [{ tierId: 1, rate: 10 }, { tierId: 2, rate: 5 }] }, 'tier rates');
      const row = r.d.asked.find((x) => x.key === 'tierRates');
      assert.equal(row.will, 'Academic (#1): 10\nIndustry (#2): 5');
      assert.equal(row.now, 'Academic (#1): 80\nIndustry (#2): No override');
      assert.deepEqual(await page.evaluate(() => DB.rows('SELECT tier_id, cost FROM instrument_tier_rates ORDER BY tier_id')), [{ tier_id: 1, cost: 10 }, { tier_id: 2, cost: 5 }]);
    });

    test('a tag typed in other capitals than a listed tag: what is shown is what is stored on the booking', async () => {
      const f = await setup();
      await page.evaluate(() => DB.addVocab('BOOKING_TAG', 'Urgent'));
      const r = await proves(f, 'bookings.update', { id: 1, tags: ['urgent', 'Brand New'] }, 'tag case');
      const row = r.d.asked.find((x) => x.key === 'tags');
      assert.ok(row, 'the tags row is shown');
      assert.equal(row.will, (await rowOf('SELECT tags FROM meetings WHERE id=1')).tags.split(',').map((t) => t.trim()).filter(Boolean).join('\n'));
    });

    test('a repeating booking: every figure is labelled "per Booking", beside the total of all of them and every date; the sum is the stored sum (F1)', async () => {
      const f = await setup();
      const input = { title: 'Weekly Run', date: DAY, start: '09:00', end: '10:00', instruments: [{ id: 1 }], groupOrg: 'Seed Lab', repeatUntil: '2027-03-26' };
      const id = send(f, 'bookings.create', input);
      await dialog();
      const d = await shown();
      const keys = d.happen.map((r) => r.key);
      assert.deepEqual(keys, ['Subtotal per Booking', 'Total Before Tax per Booking', 'Total per Booking', 'Total for All 4 Bookings', 'Bookings Created']);
      assert.ok(!keys.includes('Total'), 'no unlabelled "Total"');
      assert.equal(d.happen.find((r) => r.key === 'Bookings Created').will, '2027-03-05\n2027-03-12\n2027-03-19\n2027-03-26', 'every date, one per line');
      const per = d.happen.find((r) => r.key === 'Total per Booking').will;
      const all = d.happen.find((r) => r.key === 'Total for All 4 Bookings').will;
      await yes();
      const res = await answer(f, id);
      assert.equal(res.ok, true, JSON.stringify(res));
      const made = await page.evaluate(() => DB.rows("SELECT id, date, total_cost FROM meetings WHERE title='Weekly Run' ORDER BY date"));
      assert.equal(made.length, 4);
      assert.deepEqual(made.map((m) => m.date), ['2027-03-05', '2027-03-12', '2027-03-19', '2027-03-26']);
      assert.equal(per, await money(made[0].total_cost), 'one booking\'s total');
      const sum = await page.evaluate(() => DB.row("SELECT SUM(total_cost) AS t FROM meetings WHERE title='Weekly Run'").t);
      assert.equal(all, await money(sum), 'the total for all four is the sum of what was stored');
      assert.ok(sum > made[0].total_cost * 3.9 && sum > 0, 'and it is not one booking\'s');
    });

    test('a single booking keeps its plain labels', async () => {
      const f = await setup();
      const id = send(f, 'bookings.create', { title: 'One Run', date: DAY });
      await dialog();
      const d = await shown();
      assert.deepEqual(d.happen.map((r) => r.key), ['Subtotal', 'Total Before Tax', 'Total']);
      await no();
      await answer(f, id);
    });

    test('when the stored result could not be previewed the dialog says so in one line and shows what was typed; Allow still works', async () => {
      for (const how of ['missing', 'throws']) {
        const f = await setup();
        await page.evaluate((how) => {
          const real = Commands.runExternal.bind(Commands);
          window.__restoreRun = () => { Commands.runExternal = real; };
          Commands.runExternal = (n, i, r, t) => real(n, i, r, Object.assign({}, t, { inspect: how === 'missing' ? undefined : () => { throw new Error('no preview'); } }));
        }, how);
        try {
          const id = send(f, 'projects.update', { id: 1, code: '', title: 'Seed Live Edited' });
          await dialog();
          const d = await shown();
          assert.equal(d.fallback, 'The stored result could not be previewed; the values below are as typed, and the other records this request changes could not be checked.', how);
          assert.equal(d.asked.find((r) => r.key === 'code').will, '(blank)', 'what was typed, said to be');
          assert.equal(d.asked.find((r) => r.key === 'title').will, 'Seed Live Edited');
          assert.equal(d.asked.find((r) => r.key === 'title').now, 'Seed Live', 'with what is stored now beside it');
          await yes();
          assert.equal((await answer(f, id)).ok, true);
          assert.equal((await rowOf('SELECT title FROM projects WHERE id=1')).title, 'Seed Live Edited');
        } finally {
          await page.evaluate(() => window.__restoreRun && window.__restoreRun());
        }
      }
    });

    test('the readers write nothing: a dialog opened and denied for every kind of change leaves the database as it was', async () => {
      const f = await setup();
      const before = await dump();
      for (const [name, input] of [['bookings.create', { title: 'W', date: DAY, start: '09:00', end: '10:00', repeatUntil: '2027-03-19', instruments: [{ id: 1 }] }], ['projects.update', { id: 1, code: '' }], ['people.create', { name: 'Zed', email: 'zed@seed-example.org' }], ['instruments.update', { id: 1, tierRates: [{ tierId: 1, rate: 3 }] }]]) {
        const id = send(f, name, input);
        await dialog();
        await no();
        assert.equal((await answer(f, id)).errors[0].code, 'declined', name);
      }
      assert.equal(await dump(), before);
    });

    /* ------------------------------------------------ the property: dialog = stored, across the editable commands */

    test(`${TABLE.length} varied requests: after Allow, every row the dialog showed equals what the readers report on the stored record, and nothing the dialog folded had changed`, async () => {
      const f = await setup();
      let rows = 0; const problems = [];
      for (const [name, input] of TABLE) {
        await reseed(); await more(EXTRAS);
        const label = `${name} ${JSON.stringify(input)}`;
        try {
          const r = await proves(f, name, input, label);
          rows += r.checked;
        } catch (e) {
          problems.push(`${label}: ${e.message.split('\n')[0]}`);
          await page.evaluate(() => UI.closeAllModals());
        }
        assert.equal(await modalCount(), 0);
      }
      assert.deepEqual(problems, []);
      assert.ok(rows >= 60, `only ${rows} rows were compared`);
    });
  });

  /* ---------------------------------------------------------------- everything the change writes (fifth review of 1.16.0) */

  // The dialog used to show only what was ASKED. A change also writes what it did not name (a new PI replaces the old on the team, a deleted person's
  // links go with them, a renamed person's name is rewritten on their bookings), and the person would approve only what the dialog showed. The whole
  // database is compared row by row inside the dry run; what the request did not name is under "Also Changes", and a removal there is a danger dialog.
  describe('Also Changes: everything the change writes is in the dialog (fifth review of 1.16.0)', () => {
    const plus = (sql) => page.evaluate((x) => x.split(';').map((q) => q.trim()).filter(Boolean).forEach((q) => DB.run(q)), sql);
    const seeded = async () => { const f = await make({}); await connect(f); await grant(); await reseed(); await plus(EXTRAS + '; ' + SIDE_SETUP); return f; };
    const alsoOf = () => page.evaluate(() => {
      const el = document.querySelector('.modal-dim:last-of-type .modal');
      const sec = el.querySelector('[data-ar="also"]');
      const text = (sel) => (el.querySelector(sel) || { textContent: null }).textContent;
      return {
        present: !!sec,
        heading: sec ? sec.querySelector('.ar-heading').textContent : null,
        rows: sec ? [...sec.querySelectorAll('.ar-row')].map((r) => ({ table: r.getAttribute('data-ar-table'), label: r.querySelector('.ar-k').textContent, lines: r.querySelector('.ar-val').textContent.split('\n') })) : [],
        tables: (el.querySelector('.body').getAttribute('data-ar-tables') || '').split(' ').filter(Boolean),
        nothing: text('[data-ar="nothing"]'), nothingSmall: el.querySelector('[data-ar="nothing"]') ? el.querySelector('[data-ar="nothing"]').parentElement.textContent : null,
        fallback: text('[data-ar="fallback"]'), alsoFailed: text('[data-ar="also-failed"]'),
        deny: el.querySelector('[data-act="no"]').className, allow: el.querySelector('[data-act="yes"]').className,
        questions: [...el.querySelectorAll('.ar-question-text')].map((q) => q.textContent)
      };
    });
    const linesOf = (a, table) => a.rows.filter((r) => r.table === table).flatMap((r) => r.lines);
    const team = () => page.evaluate(() => DB.rows('SELECT person_id, role FROM project_people WHERE project_id=1 ORDER BY person_id'));
    const IGNORED = ['change_log', 'security_flags', 'former_contacts'];
    // Every row of every table but the ignored ones, as sorted JSON texts, without the time stamp: the test's own comparison, not the app's.
    const snapshot = () => page.evaluate((skip) => Object.fromEntries(DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name).filter((t) => !skip.includes(t)).map((t) => [t, DB.rows('SELECT * FROM "' + t + '"').map((x) => { delete x.updated_at; return JSON.stringify(x); }).sort()])), IGNORED);
    const changedTables = (a, b) => Object.keys(b).filter((t) => JSON.stringify(a[t]) !== JSON.stringify(b[t])).sort();

    test('a new PI: the old PI leaves the team and the new one joins, named under Also Changes; it is a danger dialog although projects.update is not a removal', async () => {
      const f = await seeded();
      const id = send(f, 'projects.update', { id: 1, piId: 4 });
      await dialog();
      const a = await alsoOf();
      assert.equal(a.heading, 'Also Changes');
      assert.deepEqual(a.rows.map((r) => [r.table, r.label]), [['project_people', 'Team']]);
      assert.deepEqual(linesOf(a, 'project_people'), ['Ada Adept (Principal Investigator) removed from Seed Live (P-1)', 'Pat Plain added to Seed Live (P-1) as Principal Investigator']);
      assert.match(a.deny, /btn-danger/, 'the red button is Deny');
      assert.doesNotMatch(a.allow, /btn-danger|btn-primary/);
      assert.deepEqual(a.tables.sort(), ['project_people', 'projects']);
      assert.deepEqual(await team(), [{ person_id: 1, role: 'Principal Investigator' }, { person_id: 2, role: 'PhD' }], 'nothing is written before Allow');
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      assert.deepEqual(await team(), [{ person_id: 2, role: 'PhD' }, { person_id: 4, role: 'Principal Investigator' }], 'what the dialog said is what was stored');
    });

    test('a member already on the team becomes the PI: the role change is named', async () => {
      const f = await seeded();
      const id = send(f, 'projects.update', { id: 1, piId: 2 });
      await dialog();
      const a = await alsoOf();
      assert.deepEqual(linesOf(a, 'project_people'), ['Ada Adept (Principal Investigator) removed from Seed Live (P-1)', 'Stan Staff on Seed Live (P-1): role changes from PhD to Principal Investigator']);
      assert.match(a.deny, /btn-danger/);
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      assert.deepEqual(await team(), [{ person_id: 2, role: 'Principal Investigator' }]);
    });

    test('a PI cleared: the old PI leaves the team, and it is named', async () => {
      const f = await seeded();
      const id = send(f, 'projects.update', { id: 1, piId: null });
      await dialog();
      const a = await alsoOf();
      assert.deepEqual(linesOf(a, 'project_people'), ['Ada Adept (Principal Investigator) removed from Seed Live (P-1)']);
      assert.match(a.deny, /btn-danger/);
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      assert.deepEqual(await team(), [{ person_id: 2, role: 'PhD' }]);
    });

    test('a change that adds or keeps everything it touches is not a danger dialog: a new one-off tag, and a project edit that leaves the team alone', async () => {
      const f = await seeded();
      let id = send(f, 'bookings.update', { id: 1, tags: ['Brand New One'] });
      await dialog();
      let a = await alsoOf();
      assert.deepEqual(a.rows.map((r) => [r.table, r.label, r.lines]), [['vocab', 'One-Off Tags', ['“Brand New One” added']]]);
      assert.doesNotMatch(a.deny, /btn-danger/, 'a tag is no alarm');
      await no();
      await answer(f, id);
      id = send(f, 'projects.update', { id: 1, title: 'Seed Live Edited' });
      await dialog();
      a = await alsoOf();
      assert.equal(a.present, false, 'no Also Changes section when nothing else changes');
      assert.doesNotMatch(a.deny, /btn-danger/);
      await no();
      await answer(f, id);
    });

    test('people.retire that deletes: the question names the links that go with the person, and Also Changes names each one; the assistant is told a fixed sentence', async () => {
      const f = await seeded();
      const dry = await ask(f, 'people.retire', { id: 4 }, true);
      assert.ok(!/grant|supervisor|Pat Plain/i.test(JSON.stringify(dry).replace(/Delete Person/g, '')), 'the assistant is told nothing of the links: ' + JSON.stringify(dry));
      const id = send(f, 'people.retire', { id: 4 });
      await dialog();
      const a = await alsoOf();
      const del = a.questions.find((q) => /Deleting them also/.test(q));
      assert.ok(del && /removes them from 2 grants' users and 2 instruments' supervisors, and clears them as the trainer on 1 training record \(the records are kept\)/.test(del), JSON.stringify(a.questions));
      assert.deepEqual(linesOf(a, 'grant_users').sort(), ['Pat Plain removed from the users of Seed Grant', 'Pat Plain removed from the users of Spare Grant']);
      assert.deepEqual(linesOf(a, 'instrument_staff').sort(), ['Pat Plain removed as a supervisor of Seed Scope', 'Pat Plain removed as a supervisor of Spare Scope']);
      assert.deepEqual(linesOf(a, 'person_instrument_training'), ['Ada Adept on Seed Scope: Trainer changes from Pat Plain to (none)']);
      assert.match(a.deny, /btn-danger/);
      await yes();
      const res = await answer(f, id);
      assert.equal(res.ok, true);
      assert.equal((await rowOf('SELECT COUNT(*) AS c FROM grant_users WHERE person_id=4')).c, 0);
      assert.equal((await rowOf('SELECT COUNT(*) AS c FROM instrument_staff WHERE person_id=4')).c, 0);
      assert.ok(!/Pat Plain|grant|supervisor/i.test(JSON.stringify(res).replace(/Person deleted|Retire or Delete Person/g, '')), JSON.stringify(res));
    });

    test('instruments.retire and grants.retire that delete: the question and Also Changes name the supervisors, per-tier rates and allowed users that go', async () => {
      const f = await seeded();
      let id = send(f, 'instruments.retire', { id: 3 });
      await dialog();
      let a = await alsoOf();
      assert.ok(a.questions.some((q) => /Deleting it also removes its 2 supervisors and 2 per-tier rates\./.test(q)), JSON.stringify(a.questions));
      assert.deepEqual(linesOf(a, 'instrument_staff').sort(), ['Pat Plain removed as a supervisor of Spare Scope', 'Stan Staff removed as a supervisor of Spare Scope']);
      assert.deepEqual(linesOf(a, 'instrument_tier_rates').sort(), ['Academic rate of Spare Scope: 50 removed', 'Industry rate of Spare Scope: 60 removed']);
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      assert.equal((await rowOf('SELECT COUNT(*) AS c FROM instrument_tier_rates WHERE instrument_id=3')).c, 0);
      id = send(f, 'grants.retire', { id: 3 });
      await dialog();
      a = await alsoOf();
      assert.ok(a.questions.some((q) => /Deleting it also removes its 2 allowed users\./.test(q)), JSON.stringify(a.questions));
      assert.deepEqual(linesOf(a, 'grant_users').sort(), ['Ada Adept removed from the users of Spare Grant', 'Pat Plain removed from the users of Spare Grant']);
      await no();
      await answer(f, id);
    });

    test('a renamed person: the attendee text on every booking they attended follows, said once', async () => {
      const f = await seeded();
      const id = send(f, 'people.update', { id: 1, name: 'Ada Adept-Smith' });
      await dialog();
      const a = await alsoOf();
      assert.deepEqual(a.rows.map((r) => [r.table, r.label, r.lines]), [['meetings', 'Bookings', ['Attendee names on 3 bookings follow the new name']]]);
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      assert.equal((await rowOf('SELECT attendees FROM meetings WHERE id=1')).attendees, 'Ada Adept-Smith');
    });

    test('a changed contact detail: only the fixed sentence, never a value, in the dialog', async () => {
      const f = await seeded();
      const id = send(f, 'people.update', { id: 1, email: 'brand.new@seed-example.org' });
      await dialog();
      const a = await alsoOf();
      assert.deepEqual(a.rows.map((r) => [r.label, r.lines]), [['Earlier Contact Details', ['This person’s earlier contact details are kept on this computer so they stay hidden.']]]);
      // (The person's own dialog does show the address that is stored now, beside the new one: that is the request's own field. What this section
      // must not do is carry any contact value of its own.)
      const sec = await page.evaluate(() => document.querySelector('.modal-dim:last-of-type .modal [data-ar="also"]').textContent);
      assert.ok(!sec.includes('ada@seed-example.org') && !sec.includes('brand.new@'), 'no contact value under Also Changes: ' + sec);
      await no();
      await answer(f, id);
    });

    test('a request that changes nothing says so at the top, and Allow is still possible; a change that does something does not say it', async () => {
      const f = await seeded();
      let id = send(f, 'projects.update', { id: 1, title: 'Seed Live' });
      await dialog();
      let a = await alsoOf();
      assert.equal(a.nothing, 'Nothing will change.');
      assert.match(a.nothingSmall, /One line is still added to the change history, as for every change\./);
      assert.equal(a.present, false);
      assert.deepEqual(a.tables, []);
      const first = await page.evaluate(() => { const b = document.querySelector('.modal-dim:last-of-type .modal .body .stack'); return [...b.children].findIndex((c) => c.querySelector('[data-ar="nothing"]')); });
      assert.ok(first >= 0 && first <= 2, 'near the top');
      const untouched = await snapshot();
      await yes();
      assert.equal((await answer(f, id)).ok, true, 'Allow works');
      assert.equal((await rowOf("SELECT COUNT(*) AS c FROM change_log WHERE command='projects.update' AND actor='ai'")).c, 1, 'the change history line is written');
      assert.deepEqual(changedTables(untouched, await snapshot()), [], 'and nothing else is');
      id = send(f, 'projects.update', { id: 1, title: 'Something Else' });
      await dialog();
      a = await alsoOf();
      assert.equal(a.nothing, null);
      await no();
      await answer(f, id);
    });

    test('a repeat field that makes one booking says so, and the one date is listed; a real repeat says how often and how many', async () => {
      const f = await seeded();
      const base = { title: 'No Repeat', date: DAY, start: '09:00', end: '10:00' };
      for (const [extra, why] of [[{ repeatWeeks: 52 }, 'repeatUntil was not sent'], [{ repeatWeeks: 2, repeatUntil: null }, 'repeatUntil was blank'], [{ repeatUntil: DAY }, 'repeatUntil is the booking’s own day']]) {
        await reseed(); await plus(EXTRAS);
        const input = Object.assign({}, base, extra);
        const id = send(f, 'bookings.create', input);
        await dialog();
        const d = await view();
        const key = Object.keys(extra)[0];
        assert.equal(box(d, key, 'Typed'), String(extra[key]), `${key}: what was typed`);
        assert.equal(box(d, key, 'Will Be'), `No repeat: one booking is made (${why}).`, key);
        const happen = await page.evaluate(() => [...document.querySelectorAll('.modal-dim:last-of-type .modal .ar-heading')].filter((h) => h.textContent === 'What Will Happen').map((h) => [...h.parentElement.querySelectorAll('.ar-row')].map((r) => [r.querySelector('.ar-k').textContent, r.querySelector('.ar-v').textContent]))[0]);
        assert.deepEqual(happen.map((r) => r[0]), ['Subtotal', 'Total Before Tax', 'Total', 'Bookings Created'], 'plain labels, and the dates list is there');
        assert.equal(happen[3][1], DAY + '1 booking');
        await yes();
        assert.equal((await answer(f, id)).ok, true);
        assert.equal((await rowOf("SELECT COUNT(*) AS c FROM meetings WHERE title='No Repeat'")).c, 1, 'one booking, as the dialog said');
      }
      await reseed(); await plus(EXTRAS);
      const id = send(f, 'bookings.create', Object.assign({}, base, { repeatWeeks: 2, repeatUntil: '2027-04-02' }));
      await dialog();
      const d = await view();
      assert.equal(d.rows.repeatWeeks, 'Every 2 weeks');
      assert.equal(box(d, 'repeatWeeks', 'Typed'), null, 'as typed, so no Typed box');
      assert.equal(d.rows.repeatUntil, '3 bookings, the last on 2027-04-02');
      await no();
      await answer(f, id);
    });

    test('an answer that is not the expected shape (a Promise, no fields, fields that are not an object) is ignored: the fallback line is shown, and Allow still works', async () => {
      for (const how of ['promise', 'no-fields', 'bad-fields']) {
        const f = await seeded();
        await page.evaluate((how) => {
          const real = Commands.runExternal.bind(Commands);
          window.__restoreRun = () => { Commands.runExternal = real; };
          const bogus = how === 'promise' ? () => Promise.resolve({ fields: {} }) : how === 'no-fields' ? () => ({ totals: null }) : () => ({ fields: 'nope', totals: null });
          Commands.runExternal = (n, i, r, t) => real(n, i, r, Object.assign({}, t, { inspect: bogus }));
        }, how);
        try {
          const id = send(f, 'projects.update', { id: 1, title: 'Seed Live Edited' });
          await dialog();
          const a = await alsoOf();
          assert.equal(a.fallback, 'The stored result could not be previewed; the values below are as typed, and the other records this request changes could not be checked.', how);
          assert.equal(a.nothing, null, 'no claim about what changes');
          assert.equal(a.present, false);
          await yes();
          assert.equal((await answer(f, id)).ok, true);
        } finally {
          await page.evaluate(() => window.__restoreRun && window.__restoreRun());
        }
      }
    });

    test('when only the accounting of the other records fails, the dialog says so and claims nothing', async () => {
      const f = await seeded();
      await page.evaluate(() => {
        const real = Commands.runExternal.bind(Commands);
        window.__restoreRun = () => { Commands.runExternal = real; };
        // A settle that finishes without `changes`: the answer is usable, the accounting is not.
        Commands.runExternal = (n, i, r, t) => real(n, i, r, Object.assign({}, t, { settle: (p) => p }));
      });
      try {
        const id = send(f, 'projects.update', { id: 1, piId: 4 });
        await dialog();
        const a = await alsoOf();
        assert.equal(a.alsoFailed, 'The other records this request changes could not be checked.');
        assert.equal(a.nothing, null);
        assert.equal(a.fallback, null, 'the rest of the dialog is read back as usual');
        await no();
        await answer(f, id);
      } finally {
        await page.evaluate(() => window.__restoreRun && window.__restoreRun());
      }
    });

    test('Also Changes is part of what Allow compares: a team that moved while the dialog was open opens it again with the new lines, and nothing was written', async () => {
      const f = await seeded();
      const id = send(f, 'projects.update', { id: 1, piId: 4 });
      await dialog();
      assert.deepEqual(linesOf(await alsoOf(), 'project_people'), ['Ada Adept (Principal Investigator) removed from Seed Live (P-1)', 'Pat Plain added to Seed Live (P-1) as Principal Investigator']);
      // The only difference the person could see is a line under Also Changes (the request, its fields and its message read the same).
      await page.evaluate(() => DB.run("INSERT INTO project_people (project_id, person_id, role) VALUES (1, 4, 'PhD')"));
      await yes();
      await page.waitForSelector('.modal .ar-changed');
      const a = await alsoOf();
      assert.deepEqual(linesOf(a, 'project_people'), ['Ada Adept (Principal Investigator) removed from Seed Live (P-1)', 'Pat Plain on Seed Live (P-1): role changes from PhD to Principal Investigator']);
      assert.equal(f.resultFor(id), undefined, 'the first Allow did not run it');
      assert.deepEqual(await team(), [{ person_id: 1, role: 'Principal Investigator' }, { person_id: 2, role: 'PhD' }, { person_id: 4, role: 'PhD' }], 'nothing was written');
      await no();
      assert.equal((await answer(f, id)).errors[0].code, 'declined');
    });

    test('a marker written the Markdown way, \\[hidden\\], is refused like [hidden]: no dialog, in a dry run too, and nothing is stored', async () => {
      const f = await seeded();
      await page.evaluate(() => UI.storage.setItem('assistant-bridge-contacts', '0'));
      const before = await dump();
      for (const title of ['\\[hidden\\]', 'x \\\\[ hidden \\\\] y', '\\[HIDDEN]']) {
        for (const dry of [true, false]) {
          const res = await ask(f, 'bookings.create', { title, date: DAY }, dry);
          assert.equal(res.ok, false, title);
          assert.equal(res.errors[0].code, 'hidden-marker', `${title} (dry ${dry}): ${JSON.stringify(res)}`);
          assert.equal(await modalCount(), 0);
        }
      }
      assert.equal(await dump(), before);
    });

    /* ---- the property: every table the request changed is in the dialog */

    // Which tables the request's own fields (read back, in "What Was Asked") already cover: the test's own short list, not the app's.
    const PRIMARY = { bookings: 'meetings', projects: 'projects', people: 'people', instruments: 'instruments', grants: 'grants', milestones: 'milestones', serviceEntries: 'service_entries', training: 'person_instrument_training', outputs: 'project_outputs', customFields: 'kv', categories: 'category_policies' };
    const LISTS = { attendeeIds: 'meeting_people', staff: 'meeting_staff', supervisorIds: 'instrument_staff', userIds: 'grant_users', ownerIds: 'milestone_owners', tierRates: 'instrument_tier_rates' };
    const shownByFields = (name, input) => {
      const domain = name.split('.')[0];
      const t = new Set([PRIMARY[domain]]);
      Object.keys(input).forEach((k) => {
        if (LISTS[k]) t.add(LISTS[k]);
        if (k === 'instruments' && domain === 'bookings') { t.add('meeting_instruments'); t.add('meeting_staff'); }
        if (k === 'instrumentIds') t.add('milestone_instruments');
        if (k === 'newPi') t.add('people');
      });
      if (domain === 'bookings') { t.add('meeting_instruments'); t.add('meeting_staff'); }   // the totals are the lines' sum
      if (name === 'lists.add') { t.add('vocab'); t.add('app_config'); }   // the term is the `value` row; a hidden built-in coming back is the setting
      if (name === 'projects.addMember' || name === 'projects.removeMember') t.add('project_people');
      if (name === 'projects.addInstrument' || name === 'projects.removeInstrument') t.add('project_instruments');
      return t;
    };

    test(`${TABLE.length + SIDE_EFFECTS.length} requests: after Allow, every table that changed (compared by the test itself, the whole database) is named by the dialog, either as a field it read back or under Also Changes`, async () => {
      const f = await seeded();
      const problems = []; let tablesSeen = 0; let alsoSeen = 0;
      for (const [name, input] of [...TABLE, ...SIDE_EFFECTS]) {
        await reseed(); await plus(EXTRAS + '; ' + SIDE_SETUP);
        const label = `${name} ${JSON.stringify(input)}`;
        const before = await snapshot();
        const id = send(f, name, input);
        try {
          await dialog();
          const a = await alsoOf();
          if (a.fallback) problems.push(`${label}: not previewed`);
          await yes();
          const res = await answer(f, id, 10000, label);
          if (!res.ok) { problems.push(`${label}: ${JSON.stringify(res)}`); continue; }
          const changed = changedTables(before, await snapshot());
          const covered = shownByFields(name, input);
          changed.forEach((t) => {
            tablesSeen += 1;
            if (!a.tables.includes(t)) problems.push(`${label}: ${t} changed and the dialog does not name it (it named ${JSON.stringify(a.tables)})`);
            else if (!covered.has(t) && !a.rows.some((r) => r.table === t)) problems.push(`${label}: ${t} changed, is not a field of the request, and has no line under Also Changes`);
          });
          a.rows.forEach((r) => { alsoSeen += 1; if (!changed.includes(r.table) && r.table !== 'former_contacts') problems.push(`${label}: Also Changes names ${r.table}, which did not change`); if (!r.lines.length || r.lines.some((l) => !l)) problems.push(`${label}: an empty line under ${r.label}`); });
          if ((changed.length === 0) !== (a.nothing === 'Nothing will change.')) problems.push(`${label}: "Nothing will change." is ${a.nothing}, the database changed ${JSON.stringify(changed)}`);
          // A removal that is not the request is a danger dialog.
          const removes = a.rows.some((r) => r.lines.some((l) => / removed( from| as |$)| unassigned from /.test(l)) && r.table !== 'vocab');
          if (removes && !/btn-danger/.test(a.deny)) problems.push(`${label}: removes something and Deny is not red`);
        } catch (e) {
          problems.push(`${label}: ${e.message.split('\n')[0]}`);
          await page.evaluate(() => UI.closeAllModals());
        }
        assert.equal(await modalCount(), 0);
      }
      assert.deepEqual(problems, []);
      assert.ok(tablesSeen >= 100 && alsoSeen >= 15, `${tablesSeen} changed tables and ${alsoSeen} Also Changes rows were compared`);
    });
  });

  /* ---------------------------------------------------------------- the Allow-time check */

  describe('Admin Mode and the setting are read again when the person presses Allow', () => {
    test('Admin Mode switched off while the dialog is open: nothing runs, the assistant is told admin-required, and the person is told in words', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const before = await dump();
      const id = send(f, 'people.create', { name: 'Late Larry', email: 'larry@seed-example.org' });
      await dialog();
      await admin(false);
      await yes();
      const res = await answer(f, id);
      assert.equal(res.ok, false);
      assert.equal(res.errors[0].code, 'admin-required');
      assert.match(await lastToast(), /^Nothing was changed: the assistant.s request needs Admin Mode, and Admin Mode or admin requests were switched off before you pressed Allow\.$/);
      assert.equal(await dump(), before, 'nothing was written');
      assert.equal(await modalCount(), 0);
    });

    test('the setting switched off from another tab while the dialog is open: the same', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const tab2 = await ctx.newPage();
      try {
        await tab2.goto(srv.base + '/index.html?demo=1');
        await waitForAppReady(tab2);
        const before = await dump();
        const id = send(f, 'instruments.update', { id: 1, cost: 175 });
        await dialog();
        await tab2.evaluate(() => localStorage.setItem('demo:assistant-bridge-admin', '0'));
        await yes();
        const res = await answer(f, id);
        assert.equal(res.errors[0].code, 'admin-required');
        assert.equal(await dump(), before);
        assert.match(await lastToast(), /Nothing was changed/);
      } finally {
        await tab2.close();
      }
    });

    test('a change that needs no Admin Mode is not affected when both are switched off while its dialog is open', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const id = send(f, 'bookings.create', { title: 'Steady Sam', date: DAY });
      await dialog();
      await allowAdminRequests(false); await admin(false);
      await yes();
      const res = await answer(f, id);
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal((await rowOf("SELECT COUNT(*) AS c FROM meetings WHERE title='Steady Sam'")).c, 1);
    });

    test('a billing decision inside an open command is refused the same way when Admin Mode goes off while its dialog is open', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const before = await dump();
      const id = send(f, 'bookings.create', { title: 'Drop Dina', date: DAY, manualDiscountPct: 15 });
      await dialog();
      await admin(false);
      await yes();
      assert.equal((await answer(f, id)).errors[0].code, 'admin-required');
      assert.equal(await dump(), before);
    });

    test('Admin Mode turned off and on again while the dialog is open is read as it is when Allow is pressed', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const id = send(f, 'instruments.update', { id: 1, cost: 160 });
      await dialog();
      await admin(false);
      await admin(true);
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      assert.equal((await rowOf('SELECT cost FROM instruments WHERE id=1')).cost, 160);
    });

    test('the dry run after Allow is a real check: a price that moved while the dialog was open opens the dialog again, and nothing is written', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const id = send(f, 'bookings.create', { title: 'Repriced Rae', date: DAY, start: '09:00', end: '10:00', instruments: [{ id: 1 }] });
      await dialog();
      const before = (await view()).rows.Total;
      // The total comes from the dry run, not from anything the request says: only a fresh dry run can notice that the rate moved.
      await page.evaluate(() => DB.run('UPDATE instruments SET cost=200 WHERE id=1'));
      await yes();
      await page.waitForSelector('.modal .ar-changed');
      const d = await view();
      assert.match(d.text, /This request changed while you were deciding\./);
      assert.notEqual(d.rows.Total, before, 'the dialog now shows the new total');
      assert.equal((await rowOf("SELECT COUNT(*) AS c FROM meetings WHERE title='Repriced Rae'")).c, 0, 'the first Allow wrote nothing');
      assert.equal(f.resultFor(id), undefined, 'the assistant has no answer yet');
      await no();
      assert.equal((await answer(f, id)).errors[0].code, 'declined');
    });

    test('the dry run after Allow no longer passes for a reason other than Admin Mode: the dialog does not close silently, the person is told, and nothing is written', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const input = { title: 'Clash Candidate', date: DAY, start: '09:00', end: '10:00', instruments: [{ id: 1 }] };
      const id = send(f, 'bookings.create', input);
      await dialog();
      // While the dialog is open, someone books the same instrument at the same time.
      await page.evaluate((day) => {
        DB.run("INSERT INTO meetings (id,title,date,start_time,end_time,is_cancelled) VALUES (90,'Taken Slot',?, '09:00','10:00',0)", [day]);
        DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (90,1,0,0)');
      }, DAY);
      await yes();
      const res = await answer(f, id);
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.notEqual(res.errors && res.errors[0].code, 'admin-required');
      assert.equal(await lastToast(), 'Nothing was changed: the request can no longer be carried out as shown.');
      assert.equal(await modalCount(), 0);
      assert.equal((await rowOf("SELECT COUNT(*) AS c FROM meetings WHERE title='Clash Candidate'")).c, 0);
    });
  });

  /* ---------------------------------------------------------------- the setting's control */

  describe('the setting "Let the Assistant Request Admin Changes"', () => {
    const HINT = 'Turn on Admin Mode (the switch in the top bar) to let the assistant request admin changes.';

    test('off by default; the control is disabled without Admin Mode and says what to do; the sentence is plain words', async () => {
      await goSettings();
      assert.equal(await page.isChecked('#assistant-admin'), false);
      const card = await page.textContent('#assistant-card');
      assert.match(card, /Let the Assistant Request Admin Changes/);
      assert.match(await page.textContent('#assistant-admin-note'), /^Off: the assistant cannot ask for anything that needs Admin Mode, whatever Admin Mode is set to here\. Turning this on needs Admin Mode, and each change the assistant then asks for still needs your Allow\.$/);
      assert.equal(await page.isDisabled('#assistant-admin'), true);
      assert.equal(await page.getAttribute('#assistant-admin', 'data-admin-gate'), 'let the assistant request admin changes');
      assert.equal(await page.getAttribute('#assistant-admin', 'title'), HINT);
      assert.equal(await page.getAttribute('#assistant-admin', 'data-act'), 'assistant-admin-on');
      assert.equal(await stored(), '0');
      assert.equal(await page.evaluate(() => Bridge.adminRequestsAllowed()), false);
    });

    test('Clear All Data and Restore Backup leave the assistant switches as they are: they belong to this browser, not to the data', async () => {
      await page.evaluate(() => { UI.storage.setItem('assistant-bridge-admin', '1'); UI.storage.setItem('assistant-bridge-contacts', '1'); UI.storage.setItem('assistant-bridge-flagged', '2'); });
      const keys = () => page.evaluate(() => ['assistant-bridge', 'assistant-bridge-admin', 'assistant-bridge-contacts', 'assistant-bridge-flagged', 'assistant-bridge-port', 'assistant-bridge-code'].map((k) => UI.storage.getItem(k)));
      const before = await keys();
      await reseed();
      await page.evaluate(async () => { const backup = await DB.buildBackup(); await DB.restoreBackup(JSON.parse(JSON.stringify(backup))); });
      assert.deepEqual(await keys(), before, 'a restore leaves them');
      await page.evaluate(async () => { await DB.clearAllData(); });
      assert.deepEqual(await keys(), before, 'clearing all data leaves them');
      assert.equal(await page.evaluate(() => Bridge.adminRequestsAllowed()), true);
      await reseed();
    });

    test('turning it on is refused without Admin Mode, also when the control is switched back on from the page or a button carries the data-act, and opens no dialog', async () => {
      await goSettings();
      await page.evaluate(() => { const el = document.getElementById('assistant-admin'); el.disabled = false; el.click(); });
      assert.equal(await lastToast(), HINT);
      assert.equal(await stored(), '0');
      assert.equal(await modalCount(), 0);
      assert.equal(await page.isChecked('#assistant-admin'), false, 'the box is put back to what is stored');
      await page.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<button id="probe" data-act="assistant-admin-on"></button>'); document.getElementById('probe').click(); document.getElementById('probe').remove(); });
      assert.equal(await modalCount(), 0);
      assert.equal(await stored(), '0');
      // The assistant is refused whatever the box looks like.
      const f = await make({});
      await connect(f);
      await admin(true);
      await reseed();
      const res = await ask(f, 'people.create', { name: 'Nope Nell', email: 'nell@seed-example.org' });
      assert.equal(res.errors[0].code, 'admin-required');
    });

    test('with Admin Mode on, a confirmation names what the assistant will be able to ask for (the red button is Cancel); Cancel leaves it off; Allow Admin Requests turns it on', async () => {
      await admin(true);
      await goSettings();
      assert.equal(await page.isDisabled('#assistant-admin'), false);
      await page.click('#assistant-admin');
      await dialog();
      const d = await page.evaluate(() => {
        const el = document.querySelector('.modal-dim:last-of-type .modal');
        return { text: el.textContent.replace(/\s+/g, ' ').trim(), buttons: [...el.querySelectorAll('button')].map((b) => ({ text: b.textContent.trim(), cls: b.className })) };
      });
      assert.match(d.text, /Let the Assistant Request Admin Changes\?/);
      assert.match(d.text, /people, instruments, training records, grants and service entries/);
      assert.match(d.text, /creating, archiving, restoring and duplicating projects/);
      assert.match(d.text, /Nothing happens until you press Allow in a dialog that shows that change, and it works only while Admin Mode is on/);
      assert.match(d.text, /Settings, backups and clearing data stay closed to the assistant/);
      const cancel = d.buttons.find((b) => b.text === 'Cancel');
      const allow = d.buttons.find((b) => b.text === 'Allow Admin Requests');
      assert.ok(cancel && allow, JSON.stringify(d.buttons));
      assert.match(cancel.cls, /btn-danger/, 'the red button is the safe one');
      assert.doesNotMatch(allow.cls, /btn-danger/);
      assert.equal(await stored(), '0', 'nothing changes while the dialog is open');
      assert.equal(await page.isChecked('#assistant-admin'), false, 'behind the confirmation the box shows the stored state');
      await page.click('.modal-dim:last-of-type button:has-text("Cancel")');
      await page.waitForFunction(() => !document.querySelector('.modal'));
      assert.equal(await stored(), '0');
      assert.equal(await page.isChecked('#assistant-admin'), false);
      await page.click('#assistant-admin');
      await dialog();
      await page.click('.modal-dim:last-of-type button:has-text("Allow Admin Requests")');
      await page.waitForFunction(() => document.getElementById('assistant-admin') && document.getElementById('assistant-admin').checked);
      assert.equal(await stored(), '1');
      assert.equal(await lastToast(), 'The assistant can now request admin changes');
      assert.match(await page.textContent('#assistant-admin-note'), /^On: while Admin Mode is on, the assistant can ask for changes that need Admin Mode: people, instruments, training records, grants, service entries, new projects and billing decisions\. Every one still waits for your Allow in a dialog, and Settings, backups and clearing data stay closed to it\. Turn this off to stop it\.$/);
      assert.equal(await page.getAttribute('#assistant-admin', 'data-act'), 'assistant-admin-off');
    });

    test('with it on and Admin Mode off, the card says the assistant cannot ask right now; turning it off is open to everyone, takes no dialog, and applies to the next request', async () => {
      await allowAdminRequests(true);
      await goSettings();
      assert.match(await page.textContent('#assistant-admin-note'), /Admin Mode is off right now, so the assistant cannot ask for them\. Turn this off to stop it\.$/);
      assert.equal(await page.isDisabled('#assistant-admin'), false, 'turning it off needs no Admin Mode');
      assert.equal(await page.isChecked('#assistant-admin'), true, 'it shows the state it is in, Admin Mode or not');
      await page.click('#assistant-admin');
      await page.waitForFunction(() => UI.storage.getItem('assistant-bridge-admin') === '0');
      assert.equal(await lastToast(), 'The assistant can no longer request admin changes');
      assert.equal(await modalCount(), 0, 'no dialog to turn it off');
      assert.equal(await page.isChecked('#assistant-admin'), false);
    });

    test('it takes effect on the very next request with no reconnecting, in both directions', async () => {
      const f = await make({});
      await connect(f);
      await reseed();
      await admin(true);
      const streams = f.counters.streams;
      assert.equal((await ask(f, 'instruments.update', { id: 1, cost: 111 }, true)).errors[0].code, 'admin-required');
      await allowAdminRequests(true);
      const dry = await ask(f, 'instruments.update', { id: 1, cost: 111 }, true);
      assert.equal(dry.ok, true);
      await allowAdminRequests(false);
      assert.equal((await ask(f, 'instruments.update', { id: 1, cost: 111 }, true)).errors[0].code, 'admin-required');
      assert.equal(f.counters.streams, streams, 'the connection was not remade');
    });

    test('the demo sandbox and the real app each have their own setting', async () => {
      await allowAdminRequests(true);
      assert.equal(await page.evaluate(() => localStorage.getItem('demo:assistant-bridge-admin')), '1');
      assert.equal(await page.evaluate(() => localStorage.getItem('assistant-bridge-admin')), null, 'the real app\'s own key is untouched');
      await allowAdminRequests(false);
      // The real app: the same switch, its own key, and a demo tab's setting does not reach it.
      const real = await ctx.newPage();
      try {
        await real.goto(srv.base + '/index.html');
        await waitForAppReady(real);
        assert.equal(await real.evaluate(() => Bridge.adminRequestsAllowed()), false);
        await real.evaluate(() => Bridge.setAdminRequestsAllowed(true));
        assert.equal(await real.evaluate(() => localStorage.getItem('assistant-bridge-admin')), '1');
        assert.equal(await real.evaluate(() => localStorage.getItem('demo:assistant-bridge-admin')), '0', 'the sandbox\'s own key is untouched');
        await real.evaluate(() => { Bridge.setAdminRequestsAllowed(false); });
      } finally {
        await real.evaluate(() => localStorage.removeItem('assistant-bridge-admin')).catch(() => {});
        await real.close();
      }
    });

    test('a refused click leaves the box as it was, and behind the confirmation it still shows what is stored', async () => {
      await goSettings();
      await page.evaluate(() => { const el = document.getElementById('assistant-admin'); el.disabled = false; el.click(); });
      assert.equal(await page.isChecked('#assistant-admin'), false);
      assert.match(await page.textContent('#assistant-admin-note'), /^Off: /);
      await admin(true);
      await goSettings();
      await page.click('#assistant-admin');
      await dialog();
      assert.equal(await page.isChecked('#assistant-admin'), false);
      await page.click('.modal-dim:last-of-type button:has-text("Cancel")');
      await page.waitForFunction(() => !document.querySelector('.modal'));
      assert.equal(await page.isChecked('#assistant-admin'), false);
      assert.equal(await stored(), '0');
    });

    test('two tabs on one database: the read-only one cannot change it, and each card follows what the other stores', async () => {
      const tab2 = await ctx.newPage();
      try {
        await tab2.goto(srv.base + '/index.html?demo=1');
        await waitForAppReady(tab2);
        await tab2.waitForFunction(() => DB.isReadOnly === true, null, { timeout: 15000 });
        await tab2.evaluate(() => { window.UI.stopTour && window.UI.stopTour(); UI.storage.setItem('admin-mode', '1'); App.route('settings'); });
        await tab2.waitForSelector('#assistant-card');
        await goSettings();
        const note = 'This tab is read-only because the database is open in another tab. Change the assistant settings in the other tab.';
        assert.equal(await tab2.isDisabled('#assistant-admin'), true);
        assert.equal(await tab2.getAttribute('#assistant-admin', 'title'), note);
        assert.equal(await page.isDisabled('#assistant-admin'), false, 'the tab that may write is not limited');
        // Switched back on from the page, with Admin Mode on, it is still refused: no dialog, nothing stored, the box put back.
        await tab2.evaluate(() => { const el = document.getElementById('assistant-admin'); el.disabled = false; el.click(); });
        assert.equal(await tab2.evaluate(() => document.querySelector('#toasts .toast:last-child span:last-child').textContent), note);
        assert.equal(await tab2.evaluate(() => document.querySelectorAll('.modal').length), 0);
        assert.equal(await tab2.isChecked('#assistant-admin'), false);
        assert.equal(await stored(), '0');
        // The writable tab turns it on: the other card follows at once.
        await allowAdminRequests(true);
        await tab2.waitForFunction(() => document.getElementById('assistant-admin').checked, null, { timeout: 5000 });
        assert.match(await tab2.textContent('#assistant-admin-note'), /^On: /);
        await allowAdminRequests(false);
        await tab2.waitForFunction(() => !document.getElementById('assistant-admin').checked, null, { timeout: 5000 });
        // And the reverse: a change the other tab stored is shown by the writable tab's card.
        await tab2.evaluate(() => localStorage.setItem('demo:assistant-bridge-admin', '1'));
        await page.waitForFunction(() => document.getElementById('assistant-admin').checked, null, { timeout: 5000 });
        assert.equal(await page.evaluate(() => Bridge.adminRequestsAllowed()), true, 'the card says what the connection does');
        await tab2.evaluate(() => localStorage.setItem('demo:assistant-bridge-admin', '0'));
        await page.waitForFunction(() => !document.getElementById('assistant-admin').checked, null, { timeout: 5000 });
        // Admin Mode switched on in the other tab enables the control in this one.
        await tab2.evaluate(() => localStorage.setItem('demo:admin-mode', '0'));
        await page.waitForFunction(() => document.getElementById('assistant-admin').disabled, null, { timeout: 5000 });
      } finally {
        await tab2.evaluate(() => UI.storage.setItem('admin-mode', '0')).catch(() => {});
        await tab2.close();
      }
    });

    test('no field a request carries can grant Admin Mode, through the real bridge, in a lookup and in a change, with the setting on and Admin Mode off', async () => {
      await page.evaluate(() => {
        Commands.define({ name: 'test.adminProbe', title: 'Admin Probe', description: 'Test only.', input: { type: 'object', additionalProperties: true, properties: {} },
          run(input, h) { h.admin('Only Admin Mode can probe'); DB.run("INSERT INTO kv (project_id,key,value) VALUES (1,'probe','wrote')"); return { message: 'wrote' }; } });
      });
      const f = await make({});
      await connect(f);
      await reseed();
      await allowAdminRequests(true);        // the setting is on; Admin Mode is NOT
      const before = await dump();
      let n = 0;
      for (const input of [{ admin: true }, { trusted: { admin: true } }, { a: { b: { admin: true, trusted: { admin: true } } } }, { list: [{ admin: true }] }, { needsAdmin: true }, { actor: 'ui', confirmed: ['admin-decision'] }]) {
        const dry = await ask(f, 'test.adminProbe', input, true);
        assert.equal(dry.errors[0].code, 'admin-required', JSON.stringify(input));
        const real = await ask(f, 'test.adminProbe', input);
        assert.equal(real.errors[0].code, 'admin-required', JSON.stringify(input));
        n += 1;
      }
      assert.equal(n, 6);
      assert.equal(await modalCount(), 0);
      assert.equal(await dump(), before);
    });
  });

  /* ---------------------------------------------------------------- what stays closed, and what does not change */

  describe('what stays closed, and what turning it on does not weaken', () => {
    test('only commands are reachable: no Settings, backup, clear-data, list-rename or lab-rename command exists (a list term can only be ADDED, by lists.add), and the security flags are unknown by name', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      const domains = [...new Set(CHANGES.map((n) => n.split('.')[0]))].sort();
      // categories (issue #71): categories.update needs Admin Mode (h.admin first, commands-admin-gate.test.js); categories.get is an open lookup.
      assert.deepEqual(domains, ['bookings', 'categories', 'customFields', 'grants', 'instruments', 'lists', 'milestones', 'outputs', 'people', 'projects', 'serviceEntries', 'training'], 'a new domain of commands needs a decision about Admin Mode');
      assert.deepEqual(TOOLS.filter((t) => !CHANGES.includes(t.name)).every((t) => t.readOnly), true);
      for (const name of ['settings.save', 'backup.restore', 'data.clear', 'lists.remove', 'lists.rename', 'organizations.rename', 'security.flags', 'files.delete']) {
        const res = await ask(f, name, {});
        assert.equal(res.ok, false, name);
        assert.equal(res.errors[0].code, 'unknown-command', name);
      }
      assert.equal(await modalCount(), 0);
    });

    test('a request with hidden characters still counts toward the three, shows its red line, and the third turns the connection off and suspends it, with admin requests on', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      for (let i = 1; i <= 2; i++) {
        const id = send(f, 'people.create', { name: 'Zed\u200B' + i, email: `z${i}@seed-example.org`, note: 'x\u202Ey' });
        await dialog();
        const d = await view();
        assert.match(d.text, /This request contains hidden characters\. They will be stored as _\./);
        assert.equal(d.adminLine, 'This change needs Admin Mode.');
        await no();
        assert.equal((await answer(f, id)).errors[0].code, 'declined');
      }
      assert.equal(await page.evaluate(() => Bridge.flaggedCount()), 2);
      const third = send(f, 'people.create', { name: 'Zed3', email: 'z3@seed-example.org', note: 'x\u202Ey' });
      const res = await answer(f, third);
      assert.equal(res.errors[0].code, 'suspended');
      assert.equal(await page.evaluate(() => Bridge.suspended()), true);
      assert.equal(await modalCount(), 0);
      assert.equal((await rowOf("SELECT COUNT(*) AS c FROM people WHERE name LIKE 'Zed%'")).c, 0, 'nothing was stored');
      await page.waitForFunction(() => Bridge.status() === 'suspended', null, { timeout: 8000 });
    });

    test('requests are handled one at a time with an admin dialog on screen, and Deny and Turn Off declines what waits and turns the connection off', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      const a = send(f, 'instruments.update', { id: 1, cost: 121 });
      await dialog();
      const b = send(f, 'grants.update', { id: 1, note: 'second' });
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(await modalCount(), 1, 'the second request waits behind the first');
      assert.match((await view()).text, /Instrument|Seed Scope/);
      await page.click('.modal [data-act="turn-off"]');
      assert.equal((await answer(f, a)).errors[0].code, 'declined');
      assert.equal((await answer(f, b)).errors[0].code, 'declined');
      await page.waitForFunction(() => Bridge.enabled() === false, null, { timeout: 8000 });
      assert.equal((await rowOf('SELECT cost FROM instruments WHERE id=1')).cost, 100);
      assert.equal(await modalCount(), 0);
    });

    test('a person who is busy in a dialog of their own is not interrupted: the admin request waits for them, and nothing is written meanwhile', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      await reseed();
      await page.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<div class="modal-dim" id="busy"><div class="modal"><div class="body">Busy</div></div></div>'); });
      const before = await dump();
      const id = send(f, 'people.update', { id: 1, note: 'waits' });
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(await page.evaluate(() => document.querySelectorAll('.modal').length), 1, 'only their own dialog is on screen');
      assert.equal(f.resultFor(id), undefined);
      await page.evaluate(() => document.getElementById('busy').remove());
      await dialog();
      assert.equal(await dump(), before);
      await no();
      assert.equal((await answer(f, id)).errors[0].code, 'declined');
    });
  });

  /* ---------------------------------------------------------------- release 1.16.1: the approval dialog and its accounting */

  describe('release 1.16.1: what the dialog says about prices, removals and what could not be checked', () => {
    const plus = (sql) => page.evaluate((x) => x.split(';').map((q) => q.trim()).filter(Boolean).forEach((q) => DB.run(q)), sql);
    const seeded = async (more) => { const f = await make({}); await connect(f); await grant(); await reseed(); await plus(EXTRAS + '; ' + SIDE_SETUP + (more ? '; ' + more : '')); return f; };
    const classes = () => page.evaluate(() => { const el = document.querySelector('.modal-dim:last-of-type .modal'); return { deny: el.querySelector('[data-act="no"]').className, allow: el.querySelector('[data-act="yes"]').className, removed: [...el.querySelectorAll('.ar-tag.removed')].map((t) => t.parentElement.querySelector('.ar-val').textContent) }; });
    const alsoLines = () => page.evaluate(() => [...document.querySelectorAll('.modal-dim:last-of-type .modal [data-ar="also"] .ar-row')].map((r) => ({ table: r.getAttribute('data-ar-table'), lines: r.querySelector('.ar-val').textContent.split('\n') })));

    // A2: the pricing tier and the percents a booking is saved with move with its lab, and the dialog says so.
    test('a booking moved to another lab: the dialog names the new pricing tier and group discount beside the old, and they are what is stored', async () => {
      const f = await seeded("UPDATE meetings SET group_org='Seed Lab', group_discount_pct=10 WHERE id=1; INSERT INTO group_tiers (org, tier_id) VALUES ('Other Lab', 2); UPDATE pricing_tiers SET overhead_pct=15 WHERE id=2");
      const id = send(f, 'bookings.update', { id: 1, groupOrg: 'Other Lab' });
      await dialog();
      const also = (await alsoLines()).find((r) => r.table === 'meetings');
      assert.ok(also, 'a line under Also Changes for the booking');
      const tier = also.lines.find((l) => /Pricing Tier/.test(l));
      const disc = also.lines.find((l) => /Group Discount/.test(l));
      assert.match(tier, /^Future Run, 2027-06-10: Pricing Tier changes from \(none\) to Industry$/);
      assert.match(disc, /^Future Run, 2027-06-10: Group Discount changes from 10 percent to 25 percent$/);
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      const stored = await rowOf('SELECT m.group_discount_pct AS pct, t.name AS tier FROM meetings m LEFT JOIN pricing_tiers t ON t.id = m.tier_id WHERE m.id=1');
      assert.equal(`Pricing Tier changes from (none) to ${stored.tier}`, tier.replace(/^.*?: /, ''), 'the line is the stored tier');
      assert.equal(`Group Discount changes from 10 percent to ${stored.pct} percent`, disc.replace(/^.*?: /, ''), 'and the stored percent');
    });

    // A3: a list the request names that loses someone is a removal: the red button is Deny.
    describe('a list that loses someone makes it a danger dialog', () => {
      const MORE = "INSERT INTO meeting_staff (meeting_id, person_id, start_time, end_time) VALUES (1, 2, '', ''); INSERT INTO meeting_instruments (meeting_id, instrument_id, amount, line_cost) VALUES (1, 3, 0, 0); INSERT INTO milestone_owners (milestone_id, person_id) VALUES (1, 1), (1, 2); UPDATE meetings SET tags='alpha,beta' WHERE id=1";
      const KINDS = [
        ['an attendee', 'bookings.update', { id: 1, attendeeIds: [] }, /Ada Adept/],
        ['a booking\u2019s instrument', 'bookings.update', { id: 1, instruments: [{ id: 1 }] }, /Spare Scope/],
        ['a booking\u2019s staff member', 'bookings.update', { id: 1, staff: [] }, /Stan Staff/],
        ['a milestone\u2019s owner', 'milestones.update', { id: 1, ownerIds: [2] }, /Ada Adept/],
        ['a grant\u2019s user', 'grants.update', { id: 3, userIds: [1] }, /Pat Plain/],
        ['an instrument\u2019s supervisor', 'instruments.update', { id: 3, supervisorIds: [2] }, /Pat Plain/]
      ];
      for (const [what, name, input, who] of KINDS) {
        test(`${what} taken out of the list: the dialog shows it under Removed and Deny is the red button`, async () => {
          const f = await seeded(MORE);
          const id = send(f, name, input);
          await dialog();
          const c = await classes();
          assert.ok(c.removed.length >= 1 && who.test(c.removed.join(' ')), 'Removed names them: ' + JSON.stringify(c.removed));
          assert.match(c.deny, /btn-danger/, 'Deny is red');
          assert.doesNotMatch(c.allow, /btn-danger|btn-primary/);
          await no();
          assert.equal((await answer(f, id)).errors[0].code, 'declined');
        });
      }
      test('tags taken off a booking, and a person added to a list, are no danger', async () => {
        const f = await seeded(MORE);
        let id = send(f, 'bookings.update', { id: 1, tags: [] });
        await dialog();
        assert.doesNotMatch((await classes()).deny, /btn-danger/, 'tags');
        await no();
        await answer(f, id);
        id = send(f, 'bookings.update', { id: 1, attendeeIds: [1, 4] });
        await dialog();
        const c = await classes();
        assert.doesNotMatch(c.deny, /btn-danger/, 'an added attendee');
        assert.deepEqual(c.removed, []);
        await no();
        await answer(f, id);
      });
    });

    // A4: when the stored result could not be previewed, the one line also says the other records could not be checked.
    test('when the preview failed, one plain line says both that the values are as typed and that the other records could not be checked', async () => {
      const f = await seeded();
      await page.evaluate(() => {
        const real = Commands.runExternal.bind(Commands);
        window.__restoreRun = () => { Commands.runExternal = real; };
        Commands.runExternal = (n, i, r, t) => real(n, i, r, Object.assign({}, t, { inspect: () => { throw new Error('no preview'); } }));
      });
      try {
        const id = send(f, 'projects.update', { id: 1, title: 'Seed Live Edited' });
        await dialog();
        const lines = await page.evaluate(() => [...document.querySelectorAll('.modal-dim:last-of-type .modal [role="status"].ar-fallback')].map((e) => e.textContent));
        assert.deepEqual(lines, ['The stored result could not be previewed; the values below are as typed, and the other records this request changes could not be checked.']);
        assert.equal(await page.evaluate(() => document.querySelectorAll('.modal-dim:last-of-type .modal [data-ar="nothing"]').length), 0, 'and no claim that nothing changes');
        await yes();
        assert.equal((await answer(f, id)).ok, true);
      } finally {
        await page.evaluate(() => window.__restoreRun && window.__restoreRun());
      }
    });

    // A6: a line about a milestone or a custom field says which project it is in.
    test('a copy of a project and a deleted milestone: every milestone line names its project', async () => {
      const f = await seeded('INSERT INTO milestone_owners (milestone_id, person_id) VALUES (1, 1)');
      let id = send(f, 'projects.duplicate', { id: 1 });
      await dialog();
      let also = await alsoLines();
      const owner = also.find((r) => r.table === 'milestone_owners').lines[0];
      assert.match(owner, /^Ada Adept added as an owner of First Data in Seed Live \(Copy\) \(PRJ-[\d-]+\)$/, owner);
      assert.match(also.find((r) => r.table === 'kv').lines[0], /^Grid in Seed Live \(Copy\) \(PRJ-[\d-]+\) added$/);
      await no();
      await answer(f, id);
      id = send(f, 'milestones.delete', { id: 1 });
      await dialog();
      also = await alsoLines();
      const gone = also.find((r) => r.table === 'milestone_owners').lines[0];
      assert.equal(gone, 'Ada Adept removed as an owner of First Data in Seed Live (P-1)');
      await no();
      await answer(f, id);
    });

    // A8: the accounting of a rename that touches a thousand of 5,000 bookings, measured in the page.
    test('a rename that touches 1,000 of 5,000 bookings is accounted for in well under a second', async () => {
      await reseed();
      await plus(EXTRAS + '; ' + SIDE_SETUP);
      await page.evaluate(() => DB.transaction(() => {
        for (let i = 0; i < 5000; i++) {
          DB.run('INSERT INTO meetings (title,date,start_time,end_time,attendees,total_cost) VALUES (?,?,?,?,?,0)', ['B' + i, '2027-01-01', '09:00', '10:00', i % 5 === 0 ? 'Ada Adept' : '']);
          if (i % 5 === 0) DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (last_insert_rowid(), 1)');
        }
      }));
      const r = await page.evaluate(async () => {
        const def = Commands.list().find((c) => c.name === 'people.update');
        const input = { id: 1, name: 'Ada Adept-Smith' };
        const times = [];
        let changes = null;
        for (let i = 0; i < 3; i++) {
          const res = await Commands.runExternal('people.update', input, { dryRun: true }, Object.assign({ admin: true, contacts: true }, Bridge.hooksFor(def, input)));
          changes = Commands.forPerson(res).after.changes;
          times.push(changes.ms);
        }
        return { times, lines: changes.groups.flatMap((g) => g.lines), everything: changes.everything };
      });
      if (process.env.CFT_TEST_TIMINGS) console.log('accounting of a rename of 1,003 of 5,003 bookings, ms per run:', r.times.join(', '));
      assert.deepEqual(r.lines, ['Attendee names on 1003 bookings follow the new name']);
      assert.equal(r.everything, false);
      assert.ok(Math.min(...r.times) < 1000, 'measured ' + r.times.join(', ') + ' ms');
      await reseed();
    });
  });
});
