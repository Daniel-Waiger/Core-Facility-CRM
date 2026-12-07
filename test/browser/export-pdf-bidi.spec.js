/* export-pdf-bidi.spec.js — a real PDF, read back by where its glyphs are (1.16.1, third review, finding 5).
 *
 * The page draws lines through the PDF export's own text routine with the bundled jsPDF and the app's own multi-script font. The file is then read
 * back with pypdf in "layout" mode, which orders the text by its position on the page, left to right. That is the order a reader sees: a picture of
 * the page would hide an error (a viewer re-applies the bidi rules), and so would the order of the drawing calls. The test is skipped when
 * python3 with pypdf is not installed (nothing in this app needs it).
 */
'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { tryRequirePlaywright, chromiumLaunchOptions, startServer, QUIET_FIRST_RUN, waitForAppReady } = require('./helpers/browser');

const playwright = tryRequirePlaywright();
let havePypdf = false;
try { execFileSync('python3', ['-I', '-c', 'import pypdf'], { stdio: 'ignore' }); havePypdf = true; } catch (_) { /* skipped below */ }
const skip = !playwright ? 'Playwright is not installed — see test/README.md (unit tests need nothing)' : (!havePypdf ? 'python3 with pypdf is not installed' : false);

const rev = (t) => t.split('').reverse().join('');

describe('the PDF reads in the right order where text holds a pair of direction controls', { skip }, () => {
  let browser, srv, page;
  before(async () => {
    srv = await startServer();
    browser = await playwright.chromium.launch(chromiumLaunchOptions());
    const ctx = await browser.newContext({ timezoneId: 'Asia/Jerusalem' });
    await ctx.addInitScript(QUIET_FIRST_RUN);
    page = await ctx.newPage();
    await page.goto(srv.base + '/index.html?demo=1');
    await waitForAppReady(page);
    await page.waitForTimeout(1200);
    await page.evaluate(() => window.UI.stopTour && window.UI.stopTour());
  });
  after(async () => { if (browser) await browser.close(); if (srv) await srv.close(); });

  // Draws each line on its own row and returns the lines of text of the page as pypdf reads them, left to right.
  async function pdfLines(lines) {
    const b64 = await page.evaluate(async (lines) => {
      const pdf = new window.jspdf.jsPDF({ unit: 'mm', format: 'a4' });
      await Exports._preparePdfFont(pdf);
      lines.forEach((l, i) => Exports._pdfText(pdf, l, 20, 20 + i * 10));
      return btoa(pdf.output());
    }, lines);
    const out = execFileSync('python3', ['-I', '-c', 'import sys, io, pypdf\nr = pypdf.PdfReader(io.BytesIO(sys.stdin.buffer.read()))\nprint(r.pages[0].extract_text(extraction_mode="layout"))'],
      { input: Buffer.from(b64, 'base64'), encoding: 'utf8' });
    return out.split('\n').map((l) => l.trim()).filter(Boolean);
  }
  const LRI = '⁦', PDI = '⁩', RLI = '⁧';

  test('a phone number, a time range and "C++" in a Hebrew line read left to right, in place', async () => {
    const got = await pdfLines([
      `שלום ${LRI}+972 54 123 4567${PDI} עולם`,
      `פגישה ${LRI}10:00 - 12:00${PDI}`,
      `שפה ${LRI}C++${PDI} טובה`
    ]);
    // Hebrew is drawn in visual order, so each word reads letter by letter from the left.
    assert.deepEqual(got, [`${rev('עולם')} +972 54 123 4567 ${rev('שלום')}`, `10:00 - 12:00 ${rev('פגישה')}`, `${rev('טובה')} C++ ${rev('שפה')}`]);
  });

  test('a line that never held a pair is drawn as before, and the controls are never drawn', async () => {
    const got = await pdfLines([
      'שלום עולם 123',
      `Name ${RLI}שלום${PDI} end`,
      `א${LRI}${PDI}ב${PDI}`
    ]);
    assert.equal(got[0], `123 ${rev('עולם')} ${rev('שלום')}`);
    assert.match(got[1], /^Name .* end$/);
    assert.doesNotMatch(got.join(''), /[‪-‮⁦-⁩]/);
  });
});
