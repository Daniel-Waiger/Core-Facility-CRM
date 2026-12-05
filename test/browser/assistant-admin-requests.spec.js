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

/* A small facility, put in place before every request (the demo data is wiped): every change below is valid in it, so what is checked is the
   bridge and not whether the request was good. */
const SEED = `
  INSERT INTO people (id,name,type,organization,email,mobile,is_staff,rate,is_retired) VALUES
    (1,'Ada Adept','PI','Seed Lab','ada@seed-example.org','050-111 2233',0,0,0),
    (2,'Stan Staff','Facility Staff','Core','stan@seed-example.org','',1,50,0),
    (3,'Rita Retired','PhD','Seed Lab','rita@seed-example.org','',0,0,1),
    (4,'Pat Plain','PhD','Seed Lab','pat@seed-example.org','',0,0,0);
  INSERT INTO instruments (id,name,kind,status,cost,cost_unit,is_retired) VALUES
    (1,'Seed Scope','Confocal','Available',100,'time',0),(2,'Old Scope','Confocal','Available',100,'time',1),(3,'Spare Scope','Confocal','Available',100,'time',0);
  INSERT INTO grants (id,name,number,is_retired) VALUES (1,'Seed Grant','G-1',0),(2,'Old Grant','G-2',1);
  INSERT INTO projects (id,title,code,status,priority,pi_id,is_archived) VALUES
    (1,'Seed Live','P-1','Active','High',1,0),(2,'Seed Old','P-2','Completed','High',1,1),(3,'Seed Empty','P-3','Active','High',NULL,0);
  INSERT INTO project_people (project_id,person_id,role) VALUES (1,1,'Principal Investigator'),(1,2,'PhD');
  INSERT INTO project_instruments (project_id,instrument_id) VALUES (1,1);
  INSERT INTO meetings (id,project_id,title,date,start_time,end_time,attendees,total_cost,subtotal,total_before_tax,category,is_cancelled) VALUES
    (1,1,'Future Run','2027-06-10','09:00','10:00','Ada Adept',0,0,0,'consult',0),
    (2,1,'Cancelled Run','2027-06-11','09:00','10:00','Ada Adept',0,0,0,'consult',1),
    (3,1,'Past Paid Run','2026-01-10','09:00','10:00','Ada Adept',100,100,100,'consult',0);
  INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (1,1,0,0),(2,1,0,0),(3,1,0,100);
  INSERT INTO meeting_people (meeting_id,person_id) VALUES (1,1),(2,1),(3,1);
  INSERT INTO milestones (id,project_id,name,due_date,status) VALUES (1,1,'First Data','2027-01-01','pending');
  INSERT INTO kv (id,project_id,key,value) VALUES (1,1,'Grid','Quantifoil');
  INSERT INTO project_outputs (id,project_id,type,title,acknowledges_facility) VALUES (1,1,'publication','A Paper',1);
  INSERT INTO service_entries (id,project_id,person_id,instrument_id,grant_id,date,description,qty,unit,rate,total_cost,is_cancelled) VALUES
    (1,1,2,1,1,'2026-06-10','Sample prep',2,'hour',45,90,0),(2,1,2,1,1,'2026-06-11','Old prep',1,'hour',45,45,1);
  INSERT INTO person_instrument_training (id,person_id,instrument_id,level,trained_on) VALUES (1,1,1,'Regular','2026-01-01');
`;

// One valid request for each change. A command with no row fails its own test (see below): a new command must say what a good request looks like.
const REQUEST = {
  'bookings.cancel': { id: 1 },
  'bookings.create': { title: 'New Run', date: '2027-03-05' },
  'bookings.reinstate': { id: 2 },
  'bookings.update': { id: 1, title: 'Future Run Edited' },
  'customFields.create': { projectId: 1, key: 'Stain', value: 'DAPI' },
  'customFields.delete': { id: 1 },
  'customFields.update': { id: 1, value: 'C-flat' },
  'grants.create': { name: 'New Grant' },
  'grants.restore': { id: 2 },
  'grants.retire': { id: 1 },
  'grants.update': { id: 1, note: 'edited' },
  'instruments.create': { name: 'New Scope' },
  'instruments.restore': { id: 2 },
  'instruments.retire': { id: 1 },
  'instruments.update': { id: 1, cost: 150 },
  'milestones.create': { projectId: 1, name: 'Second Data' },
  'milestones.delete': { id: 1 },
  'milestones.setStatus': { id: 1, status: 'in-progress' },
  'milestones.update': { id: 1, name: 'First Data Edited' },
  'outputs.create': { projectId: 1, type: 'publication', title: 'Another Paper' },
  'outputs.delete': { id: 1 },
  'outputs.update': { id: 1, title: 'A Better Paper' },
  'people.create': { name: 'Zed Zeta', email: 'zed@seed-example.org' },
  'people.restore': { id: 3 },
  'people.retire': { id: 4 },
  'people.update': { id: 1, note: 'edited' },
  'projects.addInstrument': { projectId: 1, instrumentId: 3 },
  'projects.addMember': { projectId: 1, personId: 4 },
  'projects.archive': { id: 3 },
  'projects.create': { title: 'Brand New Project' },
  'projects.duplicate': { id: 1 },
  'projects.removeInstrument': { projectId: 1, instrumentId: 1 },
  'projects.removeMember': { projectId: 1, personId: 2 },
  'projects.restore': { id: 2 },
  'projects.setStatus': { id: 1, status: 'On-hold' },
  'projects.update': { id: 1, title: 'Seed Live Edited' },
  'serviceEntries.cancel': { id: 1, billing: 'keep' },
  'serviceEntries.create': { description: 'New prep', qty: 1, rate: 10 },
  'serviceEntries.reinstate': { id: 2 },
  'serviceEntries.update': { id: 1, description: 'Sample prep edited' },
  'training.create': { personId: 4, instrumentId: 1 },
  'training.delete': { id: 1 },
  'training.update': { id: 1, note: 'edited' }
};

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
      // The ruling's own list of what needs Admin Mode is the unit tests' one.
      ADMIN_COMMANDS.forEach((n) => assert.ok(CHANGES.includes(n), n));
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
      assert.deepEqual(d.pairs.groupDiscount, [['Will Be', 'revoke → 0 percent group discount, as saved with this booking'], ['Now', '10 percent group discount, as saved with this booking']]);
      assert.ok(!/Current value not shown/.test(d.text));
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
      assert.deepEqual(d.pairs.instruments, [['Will Be', 'id: Seed Scope (#1), amount: 9 → id: Seed Scope (#1), amount: 01 item'], ['Now', 'id: Seed Scope (#1), amount: 21 item']]);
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
      assert.deepEqual(d.pairs.groupDiscount, [['Will Be', 'apply → 10 percent group discount, as saved with this booking'], ['Now', '0 percent group discount, as saved with this booking']]);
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
        assert.deepEqual(d.pairs.groupDiscount[0], ['Will Be', 'apply → 25 percent group discount, as saved with this booking']);
        assert.equal(d.pairs.groupOrg[0][1], 'other lab → Other Lab');
        await yes();
        assert.equal((await answer(f, id)).ok, true);
        assert.deepEqual(await booking(1), { group_org: 'Other Lab', group_discount_pct: 25 });
      });

      test('bookings.create "other lab" with apply: the row says 25 percent and Other Lab, and Allow stores exactly that', async () => {
        const f = await setup();
        const id = send(f, 'bookings.create', { title: 'Lab Run', date: DAY, groupOrg: 'other lab', groupDiscount: 'apply' });
        await dialog();
        const d = await view();
        assert.equal(d.rows.groupDiscount, 'apply → 25 percent group discount, as saved with this booking');
        assert.equal(d.rows.groupOrg, 'other lab → Other Lab');
        await yes();
        assert.equal((await answer(f, id)).ok, true);
        const made = await rowOf("SELECT group_org, group_discount_pct FROM meetings WHERE title='Lab Run'");
        assert.deepEqual(made, { group_org: 'Other Lab', group_discount_pct: 25 });
      });

      test('revoke names the resolved lab and stores 0; a lab with no discount says 0 percent and stores 0', async () => {
        const f = await setup();
        await seedMore2('UPDATE meetings SET group_discount_pct=10 WHERE id=1');
        let id = send(f, 'bookings.update', { id: 1, groupOrg: 'other lab', groupDiscount: 'revoke' });
        await dialog();
        let d = await view();
        assert.equal(d.pairs.groupDiscount[0][1], 'revoke → 0 percent group discount, as saved with this booking');
        assert.equal(d.pairs.groupOrg[0][1], 'other lab → Other Lab');
        await yes();
        assert.equal((await answer(f, id)).ok, true);
        assert.deepEqual(await booking(1), { group_org: 'Other Lab', group_discount_pct: 0 });
        id = send(f, 'bookings.update', { id: 1, groupOrg: 'plain lab', groupDiscount: 'apply' });
        await dialog();
        d = await view();
        assert.equal(d.pairs.groupDiscount[0][1], 'apply → 0 percent group discount, as saved with this booking');
        assert.equal(d.pairs.groupOrg[0][1], 'plain lab → Plain Lab');
        await yes();
        assert.equal((await answer(f, id)).ok, true);
        assert.deepEqual(await booking(1), { group_org: 'Plain Lab', group_discount_pct: 0 });
      });

      test('a lab sent exactly as listed shows no arrow, and apply without a lab uses the one the booking holds', async () => {
        const f = await setup();
        await seedMore2("UPDATE meetings SET group_org='Other Lab', group_discount_pct=0 WHERE id=1");
        const id = send(f, 'bookings.update', { id: 1, groupDiscount: 'apply' });
        await dialog();
        const d = await view();
        assert.equal(d.pairs.groupDiscount[0][1], 'apply → 25 percent group discount, as saved with this booking');
        await yes();
        assert.equal((await answer(f, id)).ok, true);
        assert.deepEqual(await booking(1), { group_org: 'Other Lab', group_discount_pct: 25 });
        const id2 = send(f, 'bookings.update', { id: 1, groupOrg: 'Other Lab', title: 'Renamed' });
        await dialog();
        const d2 = await view();
        assert.ok(!/→/.test(d2.text), 'no arrow for a lab spelled as listed');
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
    const EXTRAS = "INSERT INTO pricing_tiers (id,name,is_retired) VALUES (1,'Academic',0),(2,'Industry',0); INSERT INTO instrument_tier_rates (instrument_id,tier_id,cost) VALUES (1,1,80);"
      + " INSERT INTO group_discounts (org,percent) VALUES ('Seed Lab',10),('Other Lab',25); UPDATE people SET organization='Other Lab' WHERE id=4";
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
        const val = (p) => (p && p.querySelector('.ar-val') ? p.querySelector('.ar-val').textContent : null);
        return { key: r.querySelector('.ar-k').textContent, will: will ? val(will) : (r.querySelector('.ar-val') ? r.querySelector('.ar-val').textContent : null), now: val(now), note: (r.querySelector('[data-ar="note"]') || { textContent: null }).textContent };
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
    const ARROW = ' → ';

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
          assert.ok(r.will.includes(ARROW), `${label}: ${r.key} shows typed → stored: ${JSON.stringify(r.will)}`);
          assert.ok(r.will.endsWith(ARROW + reading.text), `${label}: ${r.key}: ${JSON.stringify(r.will)} ends with the stored ${JSON.stringify(reading.text)}`);
          assert.ok(r.note, `${label}: ${r.key} says it is not what was typed`);
        } else {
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
      }
      return { d, res, checked, after };
    }

    test('projects.update with a blank code: the dialog shows the generated code, the stored one, beside the blank that was typed (F4)', async () => {
      const f = await setup();
      const id = send(f, 'projects.update', { id: 1, code: '' });
      await dialog();
      const d = await view();
      const will = d.pairs.code[0][1];
      assert.match(will, /^\(blank\) → PRJ-\d{4}-\d{3}$/, 'the typed blank and the generated code');
      assert.equal(d.pairs.code[1][1], 'P-1', 'Now is the code the project holds');
      assert.ok(!/\(blank\)\s*$/.test(will), 'it no longer says only "(blank)"');
      await yes();
      assert.equal((await answer(f, id)).ok, true);
      const stored = (await rowOf('SELECT code FROM projects WHERE id=1')).code;
      assert.equal(will, '(blank) → ' + stored, 'the dialog said exactly what was stored');
      assert.match(stored, /^PRJ-\d{4}-\d{3}$/);
    });

    test('a title with a line break: the one-line title that is stored is shown after "typed → stored", for a project and for a booking', async () => {
      const f = await setup();
      for (const [name, table, input] of [['projects.update', 'projects', { id: 1, title: 'Future\nRun 2' }], ['bookings.update', 'meetings', { id: 1, title: 'Future\nRun 2' }]]) {
        await reseed(); await more(EXTRAS);
        const id = send(f, name, input);
        await dialog();
        const d = await view();
        assert.equal(d.pairs.title[0][1], 'Future\nRun 2 → FutureRun 2', name);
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
      assert.equal(row.will, 'id: Seed Scope (#1), amount: 7 → id: Seed Scope (#1), amount: 0');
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
      assert.equal(d.pairs.orcid[0][1], url + ' → 0000-0002-1825-0097');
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
      assert.equal(r.d.asked.find((x) => x.key === 'groupOrg').will, 'other lab → Other Lab');
      assert.equal(r.d.asked.find((x) => x.key === 'groupDiscount').will, 'apply → 25 percent group discount, as saved with this booking');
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
      assert.equal(row.will.split(ARROW).pop(), (await rowOf('SELECT tags FROM meetings WHERE id=1')).tags.split(',').map((t) => t.trim()).filter(Boolean).join('\n'));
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
          assert.equal(d.fallback, 'The stored result could not be previewed; the values below are as typed.', how);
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

    // ~50 varied requests. For each: the dialog opens, Allow is pressed, and every row the dialog showed is compared with what the SAME readers
    // report on the stored record (and every folded field with what it was before). A dialog that says anything the record then does not hold fails.
    const TABLE = [
      ['bookings.update', { id: 1, title: 'Renamed Run' }],
      ['bookings.update', { id: 1, title: 'Future\nRun 2' }],
      ['bookings.update', { id: 1, title: '  padded  ' }],
      ['bookings.update', { id: 1, date: '2027-06-12' }],
      ['bookings.update', { id: 1, start: '09:30', end: '10:30' }],
      ['bookings.update', { id: 1, tags: ['Alpha', 'beta'] }],
      ['bookings.update', { id: 1, note: 'plain note' }],
      ['bookings.update', { id: 1, actions: 'do things' }],
      ['bookings.update', { id: 1, attendeeIds: [1, 4] }],
      ['bookings.update', { id: 1, instruments: [{ id: 1, amount: 7 }] }],
      ['bookings.update', { id: 1, instruments: [{ id: 1 }, { id: 3, amount: 2 }] }],
      ['bookings.update', { id: 1, staff: [{ id: 2, start: '09:00', end: '09:30' }] }],
      ['bookings.update', { id: 1, groupOrg: 'other lab', groupDiscount: 'apply' }],
      ['bookings.update', { id: 1, groupOrg: 'Seed Lab' }],
      ['bookings.update', { id: 1, manualDiscountPct: 5 }],
      ['bookings.update', { id: 1, projectId: 3 }],
      ['bookings.create', { title: 'Plain Create', date: DAY }],
      ['bookings.create', { title: 'Weekly', date: DAY, start: '09:00', end: '10:00', instruments: [{ id: 1 }], groupOrg: 'seed lab', groupDiscount: 'apply', repeatUntil: '2027-03-26' }],
      ['bookings.create', { title: 'With Tags\nMore', date: DAY, tags: ['x1', 'X1'] }],
      ['bookings.create', { title: 'Staffed', date: DAY, start: '09:00', end: '11:00', staff: [{ id: 2 }], instruments: [{ id: 3, amount: 3 }], attendeeIds: [1, 4] }],
      ['projects.update', { id: 1, code: '' }],
      ['projects.update', { id: 1, code: 'p-9' }],
      ['projects.update', { id: 1, title: 'Seed Live\nEdited' }],
      ['projects.update', { id: 1, tags: 'a,A, b' }],
      ['projects.update', { id: 1, priority: 'Low' }],
      ['projects.update', { id: 1, piId: 4 }],
      ['projects.update', { id: 1, startDate: '2027-01-01', endDate: '2027-02-01', notes: 'n\nm' }],
      ['projects.create', { title: '  Spaced Title  ' }],
      ['projects.create', { title: 'With PI', piId: 1 }],
      ['projects.create', { title: 'With New PI', newPi: { firstName: 'Nia', lastName: 'New', email: 'nia@seed-example.org', orcid: 'https://orcid.org/0000-0002-1825-0097' } }],
      ['projects.setStatus', { id: 1, status: 'On-hold' }],
      ['projects.addMember', { projectId: 1, personId: 4, role: 'Postdoc' }],
      ['people.update', { id: 4, orcid: 'https://orcid.org/0000-0002-1825-0097/' }],
      ['people.update', { id: 4, name: 'Pat\nPlain' }],
      ['people.update', { id: 2, rate: 80, isStaff: false }],
      ['people.update', { id: 4, email: ' PAT@Seed-Example.org ', note: 'hello' }],
      ['people.create', { name: 'Zed Zeta', email: 'zed@seed-example.org', orcid: '0000-0002-1825-0097' }],
      ['instruments.update', { id: 1, cost: 150, minDurationMins: 30 }],
      ['instruments.update', { id: 1, tierRates: [{ tierId: 1, rate: 10 }, { tierId: 2, rate: 5 }] }],
      ['instruments.update', { id: 1, supervisorIds: [2] }],
      ['instruments.create', { name: ' Fresh Scope ', cost: 12, supervisorIds: [2] }],
      ['grants.update', { id: 1, name: 'Seed Grant 2', userIds: [1, 4] }],
      ['grants.create', { name: 'Brand Grant', number: ' G-9 ', userIds: [4, 1] }],
      ['milestones.update', { id: 1, dueDate: '2027-02-02', ownerIds: [1, 4], instrumentIds: [1, 3] }],
      ['milestones.create', { projectId: 1, name: 'Third Data', ownerIds: [2] }],
      ['milestones.setStatus', { id: 1, status: 'in-progress' }],
      ['serviceEntries.update', { id: 1, qty: 3, rate: 60 }],
      ['serviceEntries.create', { description: 'New prep', qty: 2, rate: 10.5 }],
      ['training.update', { id: 1, level: 'Super User', trainedOn: '2026-02-01' }],
      ['training.create', { personId: 4, instrumentId: 3, level: 'Regular' }],
      ['outputs.update', { id: 1, doi: ' 10.1000/xyz ', acknowledgesFacility: false }],
      ['outputs.create', { projectId: 1, type: 'publication', title: 'Another\nPaper' }],
      ['customFields.update', { id: 1, value: 'C-flat' }],
      ['customFields.create', { projectId: 1, key: 'Stain', value: 'DAPI' }],
      ['serviceEntries.cancel', { id: 1, billing: 'waive' }]
    ];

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
    test('only commands are reachable: no Settings, backup, clear-data, list-term or rename command exists, and the security flags are unknown by name', async () => {
      const f = await make({});
      await connect(f);
      await grant();
      const domains = [...new Set(CHANGES.map((n) => n.split('.')[0]))].sort();
      assert.deepEqual(domains, ['bookings', 'customFields', 'grants', 'instruments', 'milestones', 'outputs', 'people', 'projects', 'serviceEntries', 'training'], 'a new domain of commands needs a decision about Admin Mode');
      assert.deepEqual(TOOLS.filter((t) => !CHANGES.includes(t.name)).every((t) => t.readOnly), true);
      for (const name of ['settings.save', 'backup.restore', 'data.clear', 'lists.add', 'organizations.rename', 'security.flags', 'files.delete']) {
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
});
