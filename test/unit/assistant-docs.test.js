/* assistant-docs.test.js — the manual chapter "Using an AI Assistant" says what the app says.
 *
 * A manual that quotes a status line or a button that was later reworded is worse than none, so the
 * chapter's quotations are checked against the source they come from: the status lines in
 * js/bridge.js, the card's labels in js/views.js, the dialog's headings and buttons in js/bridge.js.
 * It also keeps the manual's contents in step with its pages, and the chapter free of the words
 * CLAUDE.md bans from prose for facility managers. Reads files as text; needs nothing installed.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { REPO } = require('./helpers/load-module');

const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const bridge = read('js/bridge.js');
const views = read('js/views.js');
const chapter = read('docs/manual/ai-assistant.html');
const manualJs = read('docs/manual/manual.js');
const decode = (html) => html.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&rsquo;/g, '’');
const chapterText = decode(chapter.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');

describe('the connection is findable by its common name, MCP', () => {
  test('the chapter, the glossary, the README and the release page all say "MCP"', () => {
    assert.match(chapterText, /MCP \(Model Context Protocol\)/);
    assert.ok(chapter.includes('id="mcp"'));
    assert.ok(read('docs/manual/glossary-faq.html').includes('ai-assistant.html#mcp'));
    assert.match(read('README.md'), /^## AI Assistant Connection \(MCP Server\)$/m);
    assert.match(read('docs/index.html'), /MCP server/);
  });

  test('the README\'s configuration for other apps names settings the helper really reads', () => {
    const server = read('connector/server.js');
    for (const name of ['CFT_PAIRING_CODE', 'CFT_PORT']) {
      assert.ok(server.includes('process.env.' + name), 'the helper does not read ' + name);
      assert.ok(read('README.md').includes(name));
    }
    const port = /const DEFAULT_PORT = (\d+);/.exec(server)[1];
    assert.ok(read('README.md').includes('"CFT_PORT": "' + port + '"'), 'the README shows the helper\'s default port');
    assert.ok(chapter.includes('id="not-tested"'));
  });
});

describe('the chapter quotes the app', () => {
  const statusText = new Function('return ' + /const STATUS_TEXT = (\{[\s\S]*?\n  \});/.exec(bridge)[1])();

  test('every status line is quoted exactly, and every status has one', () => {
    const names = Object.keys(statusText);
    assert.ok(names.length >= 9);
    assert.ok(!names.includes('locked'), 'there is no lockout, so no status for one');
    for (const name of names) {
      assert.ok(chapterText.includes(statusText[name].replace(/\s+/g, ' ')), 'the chapter does not quote the "' + name + '" status line: ' + statusText[name]);
    }
  });

  test('the Settings card labels the chapter names are the labels the card has', () => {
    const card = views.slice(views.indexOf('function assistantCard'), views.indexOf('function settings()'));
    for (const label of ['Assistant Connection', 'Helper Port', 'Pairing Code', 'Generate Code', 'Copy', 'Save Connection Settings', 'Recent Assistant Changes', 'Show', 'Let the Assistant See Contact Details']) {
      assert.ok(card.includes(label), 'the card has no "' + label + '"');
      assert.ok(chapterText.includes(label), 'the chapter never mentions "' + label + '"');
    }
  });

  test('the contact details control, its confirmation and what it hides are quoted as the app words them', () => {
    const app = read('js/app.js');
    for (const text of ['Show Contact Details to the Assistant?', 'Show Contact Details']) {
      assert.ok(app.includes(text), 'the app has no "' + text + '"');
      assert.ok(chapterText.includes(text), 'the chapter never mentions "' + text + '"');
    }
    assert.match(chapterText, /five|email address, mobile number, Work ID, ORCID iD or Other ID/);
    assert.ok(chapterText.includes('[hidden]'), 'the chapter says what the assistant sees');
    assert.ok(chapterText.includes('What the Assistant Can See'));
    assert.ok(read('connector/server.js').includes('CONTACTS_SENTENCE'));
    assert.ok(read('docs/manual/settings-admin.html').includes('Let the Assistant See Contact Details'));
    assert.match(read('docs/manual/settings-admin.html'), /needs Admin Mode/);
    assert.match(read('README.md'), /Let the Assistant See Contact Details/);
  });

  test('the admin requests control, its confirmation and the dialog line are quoted as the app words them (owner\'s ruling A2)', () => {
    const app = read('js/app.js');
    const card = views.slice(views.indexOf('function assistantCard'), views.indexOf('function settings()'));
    for (const text of ['Let the Assistant Request Admin Changes', 'Let the Assistant Request Admin Changes?', 'Allow Admin Requests']) {
      assert.ok(app.includes(text) || card.includes(text), 'the app has no "' + text + '"');
      assert.ok(chapterText.includes(text), 'the chapter never mentions "' + text + '"');
    }
    assert.ok(bridge.includes('This change needs Admin Mode.'), 'the dialog has the line');
    assert.ok(chapterText.includes('This change needs Admin Mode.'), 'and the chapter quotes it');
    assert.ok(chapterText.includes('Letting the assistant ask for Admin Mode changes'));
    for (const page of ['docs/manual/settings-admin.html', 'docs/manual/glossary-faq.html', 'docs/manual/big-ideas.html']) assert.match(read(page), /Request Admin Changes|ask for changes that need Admin Mode|admin-requests/, page);
    assert.match(read('README.md'), /Let the Assistant Request Admin Changes/);
    assert.match(read('docs/index.html'), /Let the Assistant Request Admin Changes/);
    assert.ok(!/(never|not) (gets|has|have) Admin Mode|always treated as if Admin Mode were off|is always `false`/i.test(chapterText + read('README.md') + read('docs/manual/settings-admin.html') + read('docs/manual/big-ideas.html')), 'no page still says the assistant never has Admin Mode');
    // The chapter's list of what the setting opens is the commands that need Admin Mode.
    const tools = JSON.parse(read('connector/tools.json'));
    for (const name of ['people.create', 'instruments.update', 'training.create', 'grants.retire', 'serviceEntries.cancel', 'projects.archive']) assert.match(tools.find((t) => t.name === name).description, / Needs Admin Mode\.$/, name);
    assert.ok(chapterText.includes('Allowing This Also Answers Yes To'));
  });

  test('the approval dialog’s headings and buttons the chapter names are the dialog’s', () => {
    const dialog = bridge.slice(bridge.indexOf('function approvalHtml'), bridge.indexOf('// "N more requests waiting"'));
    const rows = bridge.slice(bridge.indexOf('function rowHtml'), bridge.indexOf('function approvalHtml'));
    for (const label of ['Assistant Request', 'What Was Asked', 'What Will Happen', 'About This Record', 'Allowing This Also Answers Yes To', 'Deny and Turn Off', 'Removes or cancels something']) {
      assert.ok(dialog.includes(label), 'the dialog has no "' + label + '"');
      assert.ok(chapterText.includes(label), 'the chapter never mentions "' + label + '"');
    }
    // fifth review: the three boxes, Also Changes and the empty-change line
    for (const label of ['Also Changes', 'Nothing will change.', 'The other records this request changes could not be checked.']) {
      assert.ok(bridge.includes(label), 'the bridge has no "' + label + '"');
      assert.ok(chapterText.includes(label), 'the chapter never mentions "' + label + '"');
    }
    assert.ok(rows.includes("'Typed'") && chapterText.includes('Typed'), 'the three boxes: Typed, Will Be, Now');
    assert.ok(!/typed →|→ what is stored|typed \u2192/.test(chapterText), 'the manual no longer describes the joined "typed → stored" line');
    assert.ok(!/normal cost applies/.test(chapterText + read('CHANGELOG.md')), 'a removed tier override reads "No override", not "normal cost applies"');
    for (const label of ['Now', 'Will Be', 'Added', 'Removed']) {
      assert.ok(rows.includes("'" + label + "'"), 'the comparison rows have no "' + label + '"');
      assert.ok(chapterText.includes(label), 'the chapter never mentions "' + label + '"');
    }
    for (const word of ['>Deny<', '>Allow<']) assert.ok(dialog.includes(word), word);
  });

  test('Skip, Edit, Check Changes and Cancel Edit are the dialog\u2019s own words (1.19.0)', () => {
    const dialog = bridge.slice(bridge.indexOf('function approvalHtml'), bridge.indexOf('// "N more requests waiting"'));
    for (const label of ['Skip', 'Edit', 'Check Changes', 'Cancel Edit', 'You Will Be Asked', 'Change this in the app after saving.']) {
      assert.ok(dialog.includes(label), 'the dialog has no "' + label + '"');
      assert.ok(chapterText.includes(label), 'the chapter never mentions "' + label + '"');
    }
    assert.ok(chapter.includes('id="approval-edit"'));
  });

  test('the numbers the chapter states are the numbers the code uses', () => {
    assert.match(bridge, /askTimeoutMs: 290 \* 1000/);
    assert.match(chapterText, /about five minutes/);
    assert.match(bridge, /allowDelayMs: 1000/);
    assert.match(chapterText, /first second/);
    assert.match(bridge, /DEFAULT_PORT = 47821/);
    assert.match(chapterText, /47821/);
    assert.match(read('js/app.js'), /makePairingCode\(length = 24\)/);
    assert.match(chapterText, /24-character/);
    assert.match(chapterText, /at least 20 characters/);
    assert.match(read('connector/server.js'), /MIN_CODE_LENGTH = 20/);
    assert.match(bridge, /replacedRetryMs: 30 \* 1000/);
  });

  test('the sentences the chapter quotes from the helper and the dialog are the ones in the code', () => {
    const server = read('connector/server.js');
    const sentence = "The Pairing Code in the extension\\'s settings is missing or shorter than 20 characters. In Core Facility Tracker open Settings, Assistant Connection, press Generate Code, paste the code into the extension\\'s settings, and restart the extension.";
    assert.ok(server.includes(sentence), 'the helper says it');
    assert.ok(chapterText.includes(sentence.replace(/\\'/g, "'")), 'and the chapter quotes it');
    assert.ok(bridge.includes("'This request changed while you were deciding.'"));
    assert.ok(chapterText.includes('This request changed while you were deciding.'));
    assert.ok(bridge.includes('The change was made, but the assistant could not be told.'));
    assert.ok(chapterText.includes('the change was made, but the assistant could not be told'));
    // Nothing in the chapter, the code or the docs mentions a lockout that no longer exists.
    assert.ok(!/refusing connections for a minute|(^|[\s{,])locked: '/m.test(bridge + chapter), 'no status line for a lockout');
    assert.ok(!/LOCKOUT|AUTH_FAILURE|429/.test(server), 'the helper has no lockout');
  });

  test('what the chapter says needs Admin Mode does, and what it says does not, does not', () => {
    const tools = JSON.parse(read('connector/tools.json'));
    const needs = (c) => /Needs Admin Mode/.test(c.description);
    // Whole families the chapter lists as never available to the assistant.
    for (const family of ['people.', 'instruments.', 'training.', 'grants.', 'serviceEntries.']) {
      const writes = tools.filter((c) => c.name.startsWith(family) && !c.readOnly);
      assert.ok(writes.length > 0, family);
      writes.forEach((c) => assert.ok(needs(c), c.name + ' should need Admin Mode'));
    }
    for (const name of ['projects.create', 'projects.archive', 'projects.restore', 'projects.duplicate']) assert.ok(needs(tools.find((t) => t.name === name)), name);
    // What it lists as available.
    for (const name of ['bookings.create', 'bookings.update', 'bookings.cancel', 'bookings.reinstate', 'projects.update', 'projects.setStatus', 'projects.addMember', 'projects.removeMember', 'projects.addInstrument', 'projects.removeInstrument', 'milestones.create', 'milestones.update', 'milestones.delete', 'milestones.setStatus', 'customFields.create', 'customFields.update', 'customFields.delete', 'outputs.create', 'outputs.update', 'outputs.delete']) {
      assert.ok(!needs(tools.find((t) => t.name === name)), name + ' should be open');
    }
  });
});

describe('1.16.1: the gated card, the person\'s gentler rule and the booking leftovers are told as the app words them', () => {
  const app = read('js/app.js');
  const settings = read('docs/manual/settings-admin.html');
  const settingsText = decode(settings.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
  const bookingsText = decode(read('docs/manual/bookings.html').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
  const card = views.slice(views.indexOf('function assistantCard'), views.indexOf('function settings()'));

  test('the Assistant Connection card needs Admin Mode for exactly the acts the manual lists, and not for turning off', () => {
    const acts = app.slice(app.indexOf('const ADMIN_ACTS'), app.indexOf('};', app.indexOf('const ADMIN_ACTS')));
    for (const act of ['assistant-on', 'assistant-save', 'assistant-code-generate', 'assistant-code-copy', 'assistant-contacts-on', 'assistant-admin-on']) assert.ok(acts.includes("'" + act + "'"), act + ' is gated');
    for (const act of ['assistant-off', 'assistant-contacts-off', 'assistant-admin-off']) assert.ok(!acts.includes("'" + act + "'"), act + ' stays open');
    const note = 'Turning the connection on, saving its settings and making, showing or copying the pairing code need Admin Mode. Turning the connection off never does.';
    assert.ok(card.includes(note), 'the card says it');
    assert.ok(settingsText.includes(note), 'the Settings chapter quotes it');
    for (const text of [chapterText, settingsText]) {
      assert.match(text, /keeps working when you turn off Admin Mode/);
      assert.match(text, /turn off the connection|Turning off the connection|turn the connection off/i);
    }
    assert.match(chapterText, /Turn on .{0,40}Admin Mode.{0,200}switch in the top bar\. Without Admin Mode, these controls/);
    assert.match(read('README.md'), /Assistant Connection card needs Admin Mode/);
    assert.match(read('connector/README.md'), /turn on Admin Mode first/);
    assert.match(read('connector/bundle-readme.md'), /turn on Admin Mode/);
  });

  test('the dialog lines the chapter quotes are the dialog\'s', () => {
    assert.ok(bridge.includes('The stored result could not be previewed; the values below are as typed, and the other records this request changes could not be checked.'));
    assert.ok(chapterText.includes('The stored result could not be previewed; the values below are as typed, and the other records this request changes could not be checked.'));
    assert.match(chapterText, /Also Changes/);
    assert.match(chapterText, /First Data in Seed Live \(P-1\)/);
    assert.match(chapterText, /Removed/);
  });

  test('what a person at the app keeps, and what is still replaced, is in the Settings chapter', () => {
    assert.ok(settings.includes('id="flags-person"'));
    for (const phrase of ['Arabic number sign', 'Malayalam', 'Sinhala', 'variant selector', '64 characters or fewer', 'the direction overrides', 'hidden tag characters', 'hidden bits']) assert.ok(settingsText.includes(phrase), phrase);
  });

  test('the bookings chapter quotes the app\'s own new lines', () => {
    assert.ok(app.includes('This booking already overlaps another one.') || read('js/commands-bookings.js').includes('This booking already overlaps another one. It was saved that way.'));
    assert.ok(bookingsText.includes('This booking already overlaps another one. It was saved that way.'));
    assert.ok(bookingsText.includes('Grant no longer on record') && read('js/app.js').includes('Grant no longer on record'));
    assert.ok(bookingsText.includes('(Archived)') && app.includes("' (Archived)'"));
    assert.match(bookingsText, /stray space/);
    assert.ok(read('docs/manual/dashboard.html').includes('Cancelled · charged'));
  });

  test('the changelog and the manual use no developer words in the two newest releases', () => {
    const log = read('CHANGELOG.md');
    const sections = log.slice(log.indexOf('## [1.16.1]'), log.indexOf('## [1.14.0]'));
    assert.match(sections, /^## \[1\.16\.1\] — 2026-12-07/m);
    for (const word of ['SQLite', 'trusted.inspect', 'dry run', 'command layer', 'schema', 'regex', 'hook']) assert.ok(!sections.includes(word), 'changelog word: ' + word);
    assert.match(sections, /usually adds 6–35 ms.{0,60}and about 0\.1–0\.2 s for a rename that touches 1,000 bookings/);
    assert.ok(!/about 10 ms/.test(sections), 'the 1.16.0 timing claim is corrected');
  });
});

describe('the chapter reads as prose for facility managers', () => {
  test('none of the words CLAUDE.md bans from prose appears', () => {
    for (const word of ['CRUD', 'schema', 'join table', 'denormalized', 'boolean', 'modal', 'foreign key']) {
      assert.ok(!new RegExp('\\b' + word + '\\b', 'i').test(chapterText), 'banned word: ' + word);
    }
  });

  test('it says plainly what has not been tested', () => {
    for (const phrase of ['Microsoft Edge', 'Firefox and Safari', 'tablets and phones', 'not been installed in a real copy of Claude Desktop', 'goes to the company that runs the assistant', 'was simulated', 'tried once, while the feature was being planned, in Chromium only']) {
      assert.ok(chapterText.includes(phrase), 'the chapter should say: ' + phrase);
    }
  });

  test('every link inside the manual and to the extension file goes somewhere', () => {
    const hrefs = [...chapter.matchAll(/href="([^"#?]+)(?:\?[^"#]*)?(#[^"]*)?"/g)].map((m) => [m[1], m[2]]).filter(([h]) => !/^https?:/.test(h));
    assert.ok(hrefs.length > 5);
    for (const [href, hash] of hrefs) {
      if (href.endsWith('.css')) continue;
      const target = path.join(REPO, 'docs', 'manual', href);
      assert.ok(fs.existsSync(target), href + ' does not exist');
      if (hash && target.endsWith('.html')) assert.ok(fs.readFileSync(target, 'utf8').includes('id="' + hash.slice(1) + '"'), href + hash + ' has no such anchor');
    }
    for (const id of [...chapter.matchAll(/href="#([^"]+)"/g)].map((m) => m[1])) assert.ok(chapter.includes('id="' + id + '"'), '#' + id);
  });
});

describe('the manual’s contents', () => {
  const chapters = [...manualJs.matchAll(/\{ num: (\d+), file: '([^']+)'/g)].map((m) => ({ num: Number(m[1]), file: m[2] }));

  test('every chapter in the contents has a page, numbered in order, and says so in its own heading', () => {
    assert.ok(chapters.some((c) => c.file === 'ai-assistant.html'), 'the contents list the new chapter');
    chapters.forEach((c, i) => {
      assert.equal(c.num, i + 1, c.file + ' is out of order');
      const page = read('docs/manual/' + c.file);
      assert.match(page, new RegExp('data-chapter="' + c.file.replace('.', '\\.') + '"'), c.file);
      assert.match(page, new RegExp('<p class="ch-kicker">Chapter ' + c.num + '\\b'), c.file + ' says the wrong chapter number');
    });
  });

  test('every manual page is in the contents', () => {
    const pages = fs.readdirSync(path.join(REPO, 'docs', 'manual')).filter((f) => f.endsWith('.html') && f !== 'index.html');
    assert.deepEqual(pages.sort(), chapters.map((c) => c.file).sort());
  });

  test('the README and the release notes page point to the chapter', () => {
    assert.match(read('README.md'), /docs\/manual\/ai-assistant\.html/);
    assert.match(read('docs/index.html'), /manual\/ai-assistant\.html/);
  });
});
