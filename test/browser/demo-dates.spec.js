'use strict';
/* demo-dates.spec.js — a demo tab left open past midnight brings its dates up to date (watchDemoDay in js/app.js, 1.16.2 review).
 *
 * The sandbox moves its dates to today when it opens. A tab left open over midnight kept yesterday as its day, so a milestone
 * added the next morning was moved once more on the next open (due "tomorrow" became the day after). With a fake clock: open at
 * 22:00, move to 10:00 the next day, and check that the dates move as soon as the tab is looked at again (and on the minute check),
 * that what is added then stays put on the next open, and that nothing moves while a dialog is open.
 */
const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('A demo tab open past midnight keeps up with the day', { skip }, () => {
  let browser, srv;
  const errors = [];
  before(async () => { srv = await startServer(); browser = await playwright.chromium.launch(chromiumLaunchOptions()); });
  after(async () => { if (browser) await browser.close(); if (srv) await srv.close(); });
  afterEach(() => assert.deepEqual(errors.splice(0), [], 'no JavaScript error may reach the page'));

  async function openAt(when) {
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.clock.install({ time: new Date(when) });
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
    await page.evaluate(() => UI.closeAllModals());
    return { ctx, page };
  }
  const state = (page) => page.evaluate(() => ({
    today: UI.today(), anchor: DB.getConfig('demo_anchor_day'),
    ms3: DB.row('SELECT due_date FROM milestones WHERE id = 3').due_date,
  }));

  test('the dates move when the tab is looked at again on the next day, and what is added then stays put', async () => {
    const { ctx, page } = await openAt('2026-12-07T22:00:00+02:00');
    const first = await state(page);
    assert.equal(first.today, '2026-12-07');
    assert.equal(first.anchor, '2026-12-07');
    assert.equal(first.ms3, '2026-12-02', 'the seed puts milestone 3 five days overdue');

    await page.clock.setSystemTime(new Date('2026-12-08T10:00:00+02:00'));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const next = await state(page);
    assert.equal(next.today, '2026-12-08');
    assert.equal(next.anchor, '2026-12-08');
    assert.equal(next.ms3, '2026-12-03', 'still five days overdue');

    // The reviewer's case: added the next morning, due tomorrow; it must still be due tomorrow on the next open the same day.
    await page.evaluate(() => DB.run("INSERT INTO milestones (project_id, name, due_date, status) VALUES (1, 'Added Next Morning', ?, 'pending')", [UI.todayPlusDays(1)]));
    await page.evaluate(() => DB.flushNow && DB.flushNow());
    await page.waitForTimeout(300);
    await page.reload();
    await waitForAppReady(page);
    const added = await page.evaluate(() => DB.row("SELECT due_date FROM milestones WHERE name = 'Added Next Morning'").due_date);
    assert.equal(added, '2026-12-09');
    await ctx.close();
  });

  test('the minute check moves them too, but never while a dialog is open', async () => {
    const { ctx, page } = await openAt('2026-12-07T23:59:00+02:00');
    await page.evaluate(() => UI.openModal('<div class="modal-body">Open dialog</div>'));
    await page.clock.runFor(2 * 60 * 1000);
    assert.equal((await state(page)).today, '2026-12-08');
    assert.equal((await state(page)).anchor, '2026-12-07', 'not while a dialog is open');
    await page.evaluate(() => UI.closeAllModals());
    await page.clock.runFor(61 * 1000);
    const s = await state(page);
    assert.equal(s.anchor, '2026-12-08');
    assert.equal(s.ms3, '2026-12-03');
    await ctx.close();
  });
});
