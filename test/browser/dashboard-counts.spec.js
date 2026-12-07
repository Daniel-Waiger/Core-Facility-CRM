/* dashboard-counts.spec.js — three defects found while the manual was audited (1.16.1).
 *
 * 1. Today's Agenda & Focus (the dialog) listed milestones, bookings and "Active" projects of
 *    ARCHIVED projects, while the Dashboard's Today's Agenda card leaves them out. It is now scoped
 *    as the card is; a facility-wide booking (no project) stays. Its overdue list (cut to 10) and its
 *    Active Projects list (cut to 6) printed the length of the cut list as their count; they now
 *    print the real count and say when the list was cut.
 * 2. The Overdue Milestones tile's count is covered under Node (test/unit/dashboard.test.js); here
 *    it is checked once on the rendered screen.
 * 3. Settings → Rename / Merge Lab said the old lab's discount and pricing tier "will be dropped"
 *    whenever the target lab existed. They are dropped only when the target has its OWN discount
 *    (respectively tier); otherwise they move. The dialog now says which, for each one.
 */
'use strict';

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, setFlagScript, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('Dashboard counts, Today\'s Agenda scope, and the Rename / Merge Lab dialog (1.16.1)', { skip }, () => {
  let browser, srv, page;
  const errors = [];

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    await ctx.addInitScript(setFlagScript('admin-mode', '1'));
    page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    errors.length = 0;
    await page.evaluate(() => { UI.closeAllModals(); App.route('dashboard'); });
    await page.waitForTimeout(100);
  });

  afterEach(() => {
    assert.deepEqual(errors, [], 'no JavaScript error may reach the page');
  });

  // One live project and one archived project (status Active), each with a milestone due today,
  // twelve overdue milestones and a booking today; plus a facility-wide booking today.
  async function seedAgenda() {
    return page.evaluate(() => {
      const today = UI.today();
      DB.run("INSERT INTO projects (title, code, status, is_archived) VALUES ('Spec Live Project', 'SPEC-L', 'Active', 0)");
      const live = DB.row("SELECT id FROM projects WHERE code='SPEC-L'").id;
      DB.run("INSERT INTO projects (title, code, status, is_archived) VALUES ('Spec Archived Project', 'SPEC-A', 'Active', 1)");
      const arch = DB.row("SELECT id FROM projects WHERE code='SPEC-A'").id;
      for (const [pid, tag] of [[live, 'Live'], [arch, 'Archived']]) {
        DB.run("INSERT INTO milestones (project_id, name, due_date, status) VALUES (?, ?, ?, 'pending')", [pid, `Spec ${tag} Due Today`, today]);
        for (let i = 0; i < 12; i++) {
          DB.run("INSERT INTO milestones (project_id, name, due_date, status) VALUES (?, ?, ?, 'pending')", [pid, `Spec ${tag} Late ${i}`, UI.todayPlusDays(-400 - i)]);
        }
        DB.run("INSERT INTO meetings (project_id, title, date) VALUES (?, ?, ?)", [pid, `Spec ${tag} Booking`, today]);
      }
      DB.run("INSERT INTO meetings (project_id, title, date) VALUES (NULL, 'Spec Facility-Wide Booking', ?)", [today]);
      const n = (sql, p = []) => DB.row(sql, p).n;
      return {
        overdue: n(`SELECT COUNT(*) AS n FROM milestones m JOIN projects p ON p.id=m.project_id
                    WHERE p.is_archived=0 AND m.due_date IS NOT NULL AND m.due_date < ? AND m.status != 'done'`, [today]),
        active: n("SELECT COUNT(*) AS n FROM projects WHERE is_archived=0 AND status='Active'"),
      };
    });
  }

  test("Today's Agenda & Focus leaves out archived projects' milestones, bookings and projects, keeps a facility-wide booking, and counts what it cuts", async () => {
    const expected = await seedAgenda();
    await page.evaluate(() => App.route('calendar'));
    await page.waitForTimeout(150);
    await page.click('[data-act="open-today-modal"]');
    await page.waitForSelector('.modal[data-agenda="today"]');
    const text = await page.textContent('.modal[data-agenda="today"] > .body');

    assert.match(text, /Spec Live Due Today/);
    assert.match(text, /Spec Live Booking/);
    assert.match(text, /Spec Facility-Wide Booking/, 'a booking with no project stays');
    assert.doesNotMatch(text, /Spec Archived/, 'nothing of an archived project is listed');

    assert.ok(expected.overdue > 10, 'the fixture makes the overdue list longer than it shows');
    assert.match(text, new RegExp(`Overdue Action Items \\(${expected.overdue}\\)`));
    assert.match(text, new RegExp(`Showing the 10 earliest of ${expected.overdue}\\.`));
    assert.match(text, new RegExp(`Active Projects \\(${expected.active}\\)`));
    if (expected.active > 6) assert.match(text, new RegExp(`Showing the 6 most recently updated of ${expected.active}\\.`));
    else assert.doesNotMatch(text, /most recently updated/);

    // The Dashboard's tile agrees with the dialog's overdue count.
    await page.evaluate(() => { UI.closeAllModals(); App.route('dashboard'); });
    await page.waitForTimeout(150);
    const tile = await page.evaluate(() => [...document.querySelectorAll('.card.stat')]
      .find((c) => /Overdue Milestones/.test(c.textContent)).querySelector('.n').textContent);
    assert.equal(Number(tile), expected.overdue);
    assert.match(await page.textContent('#view'), new RegExp(`Showing the 10 earliest of ${expected.overdue}\\.`));
  });

  // Opens the Rename / Merge Lab dialog for `from` → `to` and returns its text; leaves it Cancelled.
  async function renameDialogText(from, to) {
    await page.evaluate(() => App.route('settings'));
    await page.waitForTimeout(200);
    await page.selectOption('#rename-org-from', from);
    await page.fill('#rename-org-to', to);
    await page.click('[data-act="rename-org"]');
    const modal = page.locator('.modal:has([data-act="rename"])');
    await modal.waitFor();
    const text = (await modal.textContent()).replace(/\s+/g, ' ');
    await modal.locator('[data-act="cancel"]').click();
    return text;
  }

  test('Rename / Merge Lab: a target lab with no discount and no tier of its own takes the old lab\'s, and the dialog says they move', async () => {
    await page.evaluate(() => {
      DB.run("INSERT INTO people (name, type, organization) VALUES ('Spec Old Member', 'PI', 'Spec Old Lab'), ('Spec Target Member', 'PI', 'Spec Target Lab')");
      DB.run("INSERT INTO pricing_tiers (name) VALUES ('Spec Tier')");
      const tier = DB.row("SELECT id FROM pricing_tiers WHERE name='Spec Tier'").id;
      DB.run("INSERT INTO group_discounts (org, percent) VALUES ('Spec Old Lab', 15)");
      DB.run('INSERT INTO group_tiers (org, tier_id) VALUES (?, ?)', ['Spec Old Lab', tier]);
    });
    const text = await renameDialogText('Spec Old Lab', 'Spec Target Lab');
    assert.match(text, /Merge Lab \/ Group\?/, 'the target exists, so this is a merge');
    assert.match(text, /its standing discount row moves to Spec Target Lab/);
    assert.match(text, /its pricing tier assignment moves to Spec Target Lab/);
    assert.doesNotMatch(text, /dropped/);
  });

  test('Rename / Merge Lab: a target with its own discount but no tier — the discount is dropped, the tier moves', async () => {
    await page.evaluate(() => {
      DB.run("INSERT INTO people (name, type, organization) VALUES ('Spec Old Member 2', 'PI', 'Spec Old Lab 2')");
      const tier = DB.row("SELECT id FROM pricing_tiers ORDER BY id LIMIT 1").id;
      DB.run("INSERT INTO group_discounts (org, percent) VALUES ('Spec Old Lab 2', 15), ('Spec Target Lab 2', 5)");
      DB.run('INSERT INTO group_tiers (org, tier_id) VALUES (?, ?)', ['Spec Old Lab 2', tier]);
    });
    const text = await renameDialogText('Spec Old Lab 2', 'Spec Target Lab 2');
    assert.match(text, /its discount row will be dropped — Spec Target Lab 2 already has its own standing discount, which is kept/);
    assert.match(text, /its pricing tier assignment moves to Spec Target Lab 2/);
    assert.doesNotMatch(text, /pricing tier assignment will be dropped/);
  });
});
