/* sanitize.spec.js — the note sanitizer and the link guard.
 *
 * Booking notes are stored as a small subset of HTML produced by a contentEditable editor, and
 * UI.sanitizeHtml decides what is allowed to persist and render. That makes it a security
 * boundary: anything it lets through is injected into the page later, on a screen a facility
 * manager trusts.
 *
 * It can only be tested in a real browser. It is built on `new DOMParser()` and
 * `document.implementation.createHTMLDocument()`, and Node 22 has neither (verified) — so unlike
 * the money and date maths, there is no way to reach this from test/unit/.
 */
'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
const skip = playwright ? false : 'Playwright is not installed — see test/README.md (unit tests need nothing)';

describe('note sanitizer and link guard', { skip }, () => {
  let browser, srv, page;

  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    const ctx = await browser.newContext();
    await ctx.addInitScript(QUIET_FIRST_RUN);
    page = await ctx.newPage();
    await page.goto(srv.base + '/index.html');
    await page.waitForFunction(() => window.UI && window.UI.sanitizeHtml);
  });

  after(async () => {
    if (browser) await browser.close();
    if (srv) await srv.close();
  });

  const clean = (html) => page.evaluate((h) => UI.sanitizeHtml(h), html);

  test('script and style elements are dropped entirely', async () => {
    for (const payload of [
      '<script>alert(1)</script>',
      '<p>before<script>alert(1)</script>after</p>',
      '<style>body{display:none}</style>',
      '<SCRIPT>alert(1)</SCRIPT>',
    ]) {
      const out = await clean(payload);
      assert.ok(!/<script/i.test(out), `script survived: ${payload} -> ${out}`);
      assert.ok(!/<style/i.test(out), `style survived: ${payload} -> ${out}`);
      assert.ok(!/alert\(1\)/.test(out), `script BODY survived, which is the dangerous part: ${payload} -> ${out}`);
    }
  });

  test('event-handler attributes are stripped from allowed tags', async () => {
    // The tag is on the allow-list; the attribute must not survive with it. sanitizeHtml rebuilds
    // each permitted element from scratch rather than filtering attributes off the original,
    // which is why this holds — worth pinning so a future rewrite keeps the property.
    for (const payload of [
      '<b onclick="alert(1)">bold</b>',
      '<p onmouseover="alert(1)">hi</p>',
      '<span onerror="alert(1)" onload="alert(1)">x</span>',
    ]) {
      const out = await clean(payload);
      assert.ok(!/on\w+\s*=/i.test(out), `event handler survived: ${payload} -> ${out}`);
    }
  });

  test('disallowed tags are unwrapped, keeping their text', async () => {
    // Unwrapping rather than escaping matters: a note pasted from elsewhere keeps its words
    // instead of showing raw angle brackets to the reader.
    const out = await clean('<div><article>kept text</article></div>');
    assert.ok(out.includes('kept text'), `text was lost: ${out}`);
    assert.ok(!/<article/i.test(out), `unknown tag survived: ${out}`);

    const img = await clean('<img src=x onerror="alert(1)">');
    assert.ok(!/<img/i.test(img), `img survived: ${img}`);
    assert.ok(!/onerror/i.test(img), `onerror survived: ${img}`);
  });

  test('formatting tags on the allow-list are preserved', async () => {
    const out = await clean('<b>b</b><i>i</i><u>u</u><ul><li>one</li></ul>');
    for (const tag of ['b', 'i', 'u', 'ul', 'li']) {
      assert.ok(new RegExp(`<${tag}`, 'i').test(out), `${tag} should have been kept: ${out}`);
    }
  });

  test('font-size is clamped so a note cannot dominate the page', async () => {
    const huge = await clean('<span style="font-size:400px">huge</span>');
    const px = huge.match(/font-size:\s*([\d.]+)px/);
    assert.ok(px, `expected a clamped px font-size, got: ${huge}`);
    assert.ok(parseFloat(px[1]) <= 48, `font-size not clamped: ${huge}`);

    const ok = await clean('<span style="font-size:1.5em">fine</span>');
    assert.ok(/font-size:\s*1\.5em/.test(ok), `a reasonable em size should survive: ${ok}`);
  });

  test('an empty editor yields an empty string, not stray markup', async () => {
    for (const payload of ['', '   ', '<p></p>', '<div><br></div>']) {
      assert.equal(await clean(payload), '', `expected '' for ${JSON.stringify(payload)}`);
    }
  });

  test('noteHtml treats a genuinely tag-free legacy note as plain text', async () => {
    // Notes predating the rich-text editor are stored as plain text with newlines, so they must
    // be escaped and line-broken rather than parsed as HTML.
    const out = await page.evaluate(() => UI.noteHtml('plain & risky\nsecond line'));
    assert.ok(out.includes('&amp;'), `ampersand should be escaped: ${out}`);
    assert.ok(out.includes('<br>'), `newline should become a break: ${out}`);
    assert.ok(!/<(?!br)/i.test(out), `no markup should have been introduced: ${out}`);
  });

  test('a legacy note containing something tag-shaped goes down the sanitizer path', async () => {
    // noteHtml decides between "plain text" and "rich text" with /<[a-z][\s\S]*>/i, so a note
    // written before the editor existed that happens to contain angle brackets around a word —
    // "filter <none> applied" — is treated as HTML. The sanitizer then UNWRAPS the unknown tag,
    // which drops those characters from what the reader sees.
    //
    // Pinned as the current, SAFE behaviour rather than asserted as desirable: nothing dangerous
    // survives, which is what this file is here to guarantee. It is a minor display quirk (the
    // literal text is lost, not escaped), noted so a future change here is a deliberate one.
    const out = await page.evaluate(() => UI.noteHtml('filter <none> applied'));
    assert.ok(!/<none/i.test(out), `nothing tag-shaped should survive: ${out}`);
    assert.ok(out.includes('filter'), `surrounding words should survive: ${out}`);
    assert.ok(out.includes('applied'), `surrounding words should survive: ${out}`);
  });

  test('isSafeUrl gates which stored links become clickable', async () => {
    // This decides whether a project's file entry renders as a real <a href>. A false positive
    // here is a clickable javascript: URL on a trusted screen.
    const cases = [
      ['https://example.org/a.pdf', true],
      ['http://example.org', true],
      ['HTTPS://EXAMPLE.ORG', true],
      ['  https://example.org  ', true],
      ['javascript:alert(1)', false],
      ['JaVaScRiPt:alert(1)', false],
      ['data:text/html;base64,PHNjcmlwdD4=', false],
      ['file:///etc/passwd', false],
      ['//example.org', false],
      ['/relative/path', false],
      ['', false],
      [null, false],
    ];
    for (const [url, expected] of cases) {
      const got = await page.evaluate((u) => UI.isSafeUrl(u), url);
      assert.equal(got, expected, `isSafeUrl(${JSON.stringify(url)}) should be ${expected}`);
    }
  });

  test('an HTML entity in a booking note cannot become a hidden character: the command cleans what the sanitizer decodes (ruling H1)', async () => {
    // UI.sanitizeHtml turns &#x202E; into a real direction override, so cleaning the INPUT alone is
    // not enough — the note is cleaned and counted again after it is sanitised.
    await page.waitForFunction(() => { try { return !!(window.Commands && window.DB && DB.row('SELECT 1 AS x')); } catch (_) { return false; } }, null, { timeout: 30000 });
    const out = await page.evaluate(async () => {
      const hidden = (s) => Array.from(s || '').filter((c) => /[\u202A-\u202E\u2066-\u2069\uFEFF\u200B]|[\u{E0000}-\u{E007F}]/u.test(c)).map((c) => 'U+' + c.codePointAt(0).toString(16).toUpperCase());
      const trusted = { admin: false, approve: async () => true };
      const note = '<p>ok &#x202E;evil&#x202C; &#xE0041;&#xE0042; &#8203; &#xFEFF;</p>';
      const dry = await Commands.runExternal('bookings.create', { title: 'Entity dry', date: '2027-05-04', note }, { dryRun: true }, trusted);
      const flagsAfterDry = DB.row('SELECT COUNT(*) AS c FROM security_flags').c;
      const r = await Commands.runExternal('bookings.create', { title: 'Entity test', date: '2027-05-03', note }, {}, trusted);
      const stored = DB.row('SELECT note FROM meetings WHERE id=?', [r.id]).note;
      return { ok: r.ok, hc: r.hiddenCharacters, dryHc: dry.hiddenCharacters, flagsAfterDry, stored, left: hidden(stored), flags: DB.rows('SELECT actor, command, field, count FROM security_flags') };
    });
    assert.equal(out.ok, true);
    assert.deepEqual(out.left, [], 'no hidden character is stored: ' + out.stored);
    assert.deepEqual(out.hc, { count: 5, fields: ['note'] });
    assert.deepEqual(out.dryHc, { count: 5, fields: ['note'] }, 'a dry run says so too');
    assert.equal(out.flagsAfterDry, 0, 'and writes no flag');
    assert.deepEqual(out.flags, [{ actor: 'ai', command: 'bookings.create', field: 'note', count: 5 }]);
  });

  test('the letters of a tag or an entity do not count as text: a Hebrew note with <b> </b>, <span></span> or &nbsp; and marks around it keeps none (ruling H1, fourth review; this is the strict rule for the assistant; a person keeps such marks, W-C)', async () => {
    await page.waitForFunction(() => { try { return !!(window.Commands && window.DB && DB.row('SELECT 1 AS x')); } catch (_) { return false; } }, null, { timeout: 30000 });
    const out = await page.evaluate(() => {
      const RLM = '\u200F'; const LRM = '\u200E';
      const marks = (s) => (s.match(/[\u200E\u200F\u061C]/g) || []).length;
      const save = (note, n) => {
        const r = Commands.run('bookings.create', { title: 'Marks ' + n, date: '2027-06-' + String(n).padStart(2, '0'), note }, { actor: 'ai', admin: false });
        return { ok: r.ok, stored: r.ok ? DB.row('SELECT note FROM meetings WHERE id=?', [r.id]).note : '', hc: r.hiddenCharacters ? r.hiddenCharacters.count : 0 };
      };
      const he = (inner) => '<p>\u05D4\u05D5\u05D6\u05DE\u05DF' + RLM + inner + RLM + '\u05DE\u05D9\u05E7\u05E8\u05D5</p>';
      const en = (inner) => '<p>ordered' + LRM + inner + LRM + 'scope</p>';
      const res = { shapes: [] };
      let n = 0;
      for (const inner of ['<b> </b>', '<span></span> ', '&nbsp;']) {
        for (const make of [he, en]) { const r = save(make(inner), ++n); res.shapes.push({ inner, ok: r.ok, marks: marks(r.stored), hc: r.hc }); }
      }
      const legit = '<p>\u05D4\u05D5\u05D6\u05DE\u05DF ' + RLM + '<b>Zeiss LSM 980</b> \u05DC\u05E9\u05DC\u05D5\u05E9 \u05E9\u05E2\u05D5\u05EA</p>';
      const l = save(legit, ++n);
      res.legit = { ok: l.ok, same: l.stored === legit, hc: l.hc };
      return res;
    });
    out.shapes.forEach((r) => { assert.equal(r.ok, true); assert.equal(r.marks, 0, JSON.stringify(r)); assert.equal(r.hc, 2, JSON.stringify(r)); });
    assert.deepEqual(out.legit, { ok: true, same: true, hc: 0 }, 'one mark at the change of direction stays');
  });
});
