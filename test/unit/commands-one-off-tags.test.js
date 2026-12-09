/* commands-one-off-tags.test.js — owner's ruling B18: a new tag typed without Admin Mode is a
 * one-off tag.
 *
 * Booking tags are free text, but a new tag also joins the list every tag picker offers. With Admin
 * Mode that is as it always was. Without it (and always for the assistant) the tag is kept on THAT
 * booking and recorded as one-off in the database (vocab.one_off): it is not offered by any picker,
 * not returned by lists.get, and typed on another booking by a caller without Admin Mode it simply
 * becomes that booking's own one-off tag again. A booking keeps its tags through every edit, and a
 * one-off tag no booking uses any more is removed.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

const NOW = new Date(2026, 5, 15, 10, 0, 0);
let shared; let app; let Commands; let DB;
const NO_ADMIN = { admin: false, now: NOW };
const ADMIN = { admin: true, now: NOW };
const run = (name, input, ctx) => Commands.run(name, input, ctx || NO_ADMIN);
const book = (tags, ctx, extra) => run('bookings.create', Object.assign({ title: 'Session', date: '2027-03-01', tags }, extra), ctx);
const tagsOf = (id) => DB.row('SELECT tags FROM meetings WHERE id=?', [id]).tags;
const vocabRows = () => DB.rows("SELECT value, one_off FROM vocab WHERE category='BOOKING_TAG' ORDER BY value").map((r) => [r.value, r.one_off]);
const listed = () => run('lists.get', { name: 'booking-tags' }).data.values;

before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => {
  app = shared.reset();
  Commands = app.Commands; DB = app.DB;
  seedFixture(DB);
});

describe('with Admin Mode a new tag joins the list, as it always did', () => {
  test('both tags are listed, offered by the picker and returned by lists.get; the message says nothing about one-off tags', () => {
    const res = book(['live', 'Confocal'], ADMIN);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.message, 'Booking saved');
    assert.equal(res.data.oneOffTags, undefined);
    assert.deepEqual(vocabRows(), [['Confocal', 0], ['live', 0]]);
    assert.deepEqual(DB.vocabList('BOOKING_TAG'), ['Confocal', 'live']);
    assert.deepEqual(listed().slice().sort(), ['Confocal', 'live']);
    assert.deepEqual(DB.bookingTagCounts().map((t) => t.tag).sort(), ['Confocal', 'live']);
  });

  test('an edit adds a new tag to the list too', () => {
    const id = book(['a'], ADMIN).id;
    run('bookings.update', { id, tags: ['a', 'b'] }, ADMIN);
    assert.deepEqual(DB.vocabList('BOOKING_TAG'), ['a', 'b']);
  });
});

describe('without Admin Mode a new tag is kept on that booking only', () => {
  test('it is stored on the booking, recorded as one-off, offered nowhere, and the save says so in one sentence', () => {
    const res = book(['pilot-run'], NO_ADMIN);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.message, 'Booking saved The new tag "pilot-run" is a one-off tag: kept on this booking only and not added to the tag list, because only Admin Mode can add a tag to the list.');
    assert.deepEqual(res.data.oneOffTags, ['pilot-run']);
    assert.equal(tagsOf(res.id), 'pilot-run');
    assert.deepEqual(vocabRows(), [['pilot-run', 1]], 'the database flags it as one-off');
    assert.deepEqual(DB.vocabList('BOOKING_TAG'), [], 'not on the list');
    assert.deepEqual(DB.bookingTagCounts(), [], 'not offered by any tag picker (they read this)');
    assert.deepEqual(listed(), [], 'not returned by lists.get as a choosable term');
    assert.deepEqual(DB.oneOffTags(), [{ tag: 'pilot-run', count: 1 }]);
  });

  test('two new tags at once are named together, in the plural', () => {
    const res = book(['a', 'b', 'c'], NO_ADMIN);
    assert.match(res.message, /The new tags "a", "b" and "c" are one-off tags: kept on this booking only/);
    const two = book(['x', 'y'], NO_ADMIN);
    assert.match(two.message, /The new tags "x" and "y" are one-off tags/);
  });

  test('a repeating booking says "these bookings"', () => {
    const res = book(['weekly'], NO_ADMIN, { repeatUntil: '2027-03-15' });
    assert.equal(res.data.ids.length, 3);
    assert.match(res.message, /kept on these bookings only/);
    assert.deepEqual(DB.oneOffTags(), [{ tag: 'weekly', count: 3 }]);
  });

  test('a tag the list already has is just used: no one-off row, no sentence', () => {
    book(['listed'], ADMIN);
    const res = book(['LISTED'], NO_ADMIN);
    assert.equal(res.message, 'Booking saved');
    assert.deepEqual(vocabRows(), [['listed', 0]]);
  });

  test('a tag already in use on some booking but on no list (older data) is offered as it always was, so it is not one-off', () => {
    DB.run("INSERT INTO meetings (title, date, tags) VALUES ('Old', '2026-01-01', 'legacy')");
    assert.deepEqual(DB.bookingTagCounts().map((t) => t.tag), ['legacy']);
    const res = book(['legacy'], NO_ADMIN);
    assert.equal(res.message, 'Booking saved');
    assert.deepEqual(vocabRows(), []);
  });

  test('an edit that adds a new tag makes it one-off; the tags the booking already holds are left alone', () => {
    const id = book(['kept'], ADMIN).id;
    const res = run('bookings.update', { id, tags: ['kept', 'extra'] }, NO_ADMIN);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(res.message, /^Booking updated The new tag "extra" is a one-off tag/);
    assert.deepEqual(vocabRows(), [['extra', 1], ['kept', 0]]);
  });

  test('the assistant is always without Admin Mode, even if Admin Mode were somehow on', async () => {
    const viaExternal = await Commands.runExternal('bookings.create', { title: 'Assistant booking', date: '2027-03-02', tags: ['assistant-tag'] }, {}, { admin: false, contacts: true, approve: async () => true });
    assert.equal(viaExternal.ok, true, JSON.stringify(viaExternal));
    assert.match(viaExternal.message, /one-off tag/);
    // With contact details hidden (the default) the assistant gets a fixed sentence and no tag: a tag the list holds and one it does not read alike.
    const hidden = await Commands.runExternal('bookings.create', { title: 'Assistant booking', date: '2027-03-02', tags: ['hidden-mode-tag'] }, {}, { admin: false, approve: async () => true });
    assert.equal(hidden.message, 'New Booking: done.');
    assert.equal(hidden.data.oneOffTags, undefined);
    DB.run("DELETE FROM meetings WHERE title='Assistant booking' AND id=(SELECT MAX(id) FROM meetings)"); DB.pruneOneOffTags();
    const withAdminActor = run('bookings.create', { title: 'T', date: '2027-03-03', tags: ['second-tag'] }, { actor: 'ai', admin: true, now: NOW, confirmed: ['admin-decision'] });
    assert.match(withAdminActor.message, /one-off tag/);
    assert.deepEqual(vocabRows(), [['assistant-tag', 1], ['second-tag', 1]]);
    assert.deepEqual(listed(), []);
  });

  test('a dry run says it, writes nothing, and the assistant\'s approval dialog can show the sentence', async () => {
    const res = await Commands.runExternal('bookings.create', { title: 'T', date: '2027-03-02', tags: ['dry'] }, { dryRun: true }, { admin: false });
    assert.equal(res.ok, true);
    assert.equal(res.message, 'New Booking: this would be done.', 'the assistant is not told about the tag: a listed tag and a new one read alike');
    // The person's dialog reads the sentence (Commands.forPerson), and so does an assistant that may see contact details.
    assert.match(Commands.forPerson(res).message, /The new tag "dry" is a one-off tag/);
    const shown = await Commands.runExternal('bookings.create', { title: 'T', date: '2027-03-02', tags: ['dry'] }, { dryRun: true }, { admin: false, contacts: true });
    assert.match(shown.message, /The new tag "dry" is a one-off tag/);
    assert.deepEqual(vocabRows(), []);
  });
});

describe('a one-off tag on another booking', () => {
  test('typed without Admin Mode it becomes that booking\'s own one-off tag again (still one row, now two bookings)', () => {
    book(['shared-oneoff'], NO_ADMIN);
    const second = book(['shared-oneoff'], NO_ADMIN);
    assert.match(second.message, /one-off tag/);
    assert.deepEqual(vocabRows(), [['shared-oneoff', 1]]);
    assert.deepEqual(DB.oneOffTags(), [{ tag: 'shared-oneoff', count: 2 }]);
    assert.deepEqual(listed(), []);
  });

  test('typed with Admin Mode it joins the list: the tag is promoted', () => {
    book(['promote-me'], NO_ADMIN);
    const res = book(['Promote-Me'], ADMIN);
    assert.equal(res.message, 'Booking saved');
    assert.deepEqual(vocabRows(), [['promote-me', 0]]);
    assert.deepEqual(listed(), ['promote-me']);
  });
});

describe('the booking that holds a one-off tag keeps it', () => {
  test('through an edit of something else, with or without Admin Mode: nothing is promoted, asked or changed', () => {
    const id = book(['hold-me'], NO_ADMIN).id;
    for (const ctx of [NO_ADMIN, ADMIN]) {
      const res = run('bookings.update', { id, title: 'Renamed ' + (ctx.admin ? 'admin' : 'plain'), tags: ['hold-me'] }, ctx);
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.message, 'Booking updated', 'the tag is not new, so no sentence');
      assert.equal(tagsOf(id), 'hold-me');
      assert.deepEqual(vocabRows(), [['hold-me', 1]], 'a person with Admin Mode must promote it on purpose, in Settings');
    }
  });

  test('and the booking still shows it', () => {
    const id = book(['show-me'], NO_ADMIN).id;
    assert.equal(run('bookings.get', { id }).data.tags, 'show-me');
  });

  test('reports and exports that group by tag read the bookings, so the one-off tag is still there', () => {
    book(['report-me'], NO_ADMIN);
    assert.equal(DB.row("SELECT COUNT(*) AS c FROM meetings WHERE tags LIKE '%report-me%'").c, 1);
    assert.deepEqual(DB.bookingTagCounts(), [], 'not offered, but …');
    assert.deepEqual(DB.oneOffTags().map((t) => t.tag), ['report-me'], '… listed in Settings under One-Off Tags');
  });
});

describe('a one-off tag no booking uses any more is removed', () => {
  test('dropping it from its only booking removes it; dropping it from one of two keeps it', () => {
    const a = book(['temp'], NO_ADMIN).id;
    const b = book(['temp'], NO_ADMIN).id;
    run('bookings.update', { id: a, tags: [] }, NO_ADMIN);
    assert.deepEqual(vocabRows(), [['temp', 1]]);
    run('bookings.update', { id: b, tags: [] }, NO_ADMIN);
    assert.deepEqual(vocabRows(), []);
  });

  test('deleting the only booking that carries it (an empty note) removes it', () => {
    const id = book(['gone-with-it'], NO_ADMIN).id;
    const res = run('bookings.cancel', { id }, Object.assign({ confirmed: ['delete'] }, NO_ADMIN));
    assert.equal(res.data.outcome, 'deleted');
    assert.deepEqual(vocabRows(), []);
  });

  test('cancelling keeps the booking and its tag, so the tag stays', () => {
    const id = book(['stays'], NO_ADMIN, { attendeeIds: [1] }).id;
    run('bookings.cancel', { id }, Object.assign({ confirmed: ['cancel'] }, NO_ADMIN));
    assert.deepEqual(vocabRows(), [['stays', 1]]);
  });

  test('Clear All Data removes one-off tags with the bookings that held them, and leaves the ordinary list', async () => {
    book(['ordinary'], ADMIN);
    book(['one-off'], NO_ADMIN);
    await DB.clearAllData();
    assert.deepEqual(vocabRows(), [['ordinary', 0]]);
  });
});

describe('Keep in List (the Settings action\'s database half)', () => {
  test('promoting makes the tag an ordinary term every picker offers; an unknown tag is refused', () => {
    book(['keep-me'], NO_ADMIN);
    assert.equal(DB.promoteOneOffTag('keep-me'), true);
    assert.deepEqual(vocabRows(), [['keep-me', 0]]);
    assert.deepEqual(DB.bookingTagCounts().map((t) => t.tag), ['keep-me']);
    assert.deepEqual(listed(), ['keep-me']);
    assert.equal(DB.promoteOneOffTag('keep-me'), false, 'it is no longer one-off');
    assert.equal(DB.promoteOneOffTag('never-existed'), false);
    assert.deepEqual(DB.oneOffTags(), []);
  });

  test('Settings and the dispatcher: the control is gated, and the action is on the Admin Mode list', () => {
    const { readSource } = require('./helpers/load-module');
    const app = readSource('app'); const views = readSource('views');
    assert.match(app, /'keep-tag': 'keep a one-off tag in the list'/);
    assert.match(app, /function keepOneOffTag\(tag\) \{\n    if \(!requireAdmin\('keep a one-off tag in the list'\)\) return;/);
    assert.match(views, /data-act="keep-tag" data-tag="\$\{esc\(t\.tag\)\}"\$\{gate\('keep a one-off tag in the list'\)\}/);
    assert.match(views, /One-Off Tags/);
  });
});

describe('the other open commands: nothing else adds a term to a managed list', () => {
  test('no command file but the bookings one and the lists one write to the vocab table or call DB.addVocab', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { JS_DIR } = require('./helpers/load-module');
    for (const f of fs.readdirSync(JS_DIR).filter((n) => /^commands-.+\.js$/.test(n))) {
      const src = fs.readFileSync(path.join(JS_DIR, f), 'utf8');
      const writes = /addVocab|INTO vocab|UPDATE vocab|addOneOffTag/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''));
      // commands-lists.js (1.18.0, the B18 addendum) adds terms to every managed list but the booking tags, and never a one-off tag.
      assert.equal(writes, f === 'commands-bookings.js' || f === 'commands-lists.js', `${f} ${writes ? 'adds a term to a list' : 'does not'}`);
      if (f === 'commands-lists.js') assert.ok(!/BOOKING_TAG|addOneOffTag|one_off/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')), 'lists.add never touches the booking tags or a one-off tag');
    }
  });

  test('milestones, projects, custom fields and outputs refuse a term that is not on a managed list instead of adding it', () => {
    const live = 1;
    assert.equal(run('projects.update', { id: live, modality: 'Brand New Modality' }, NO_ADMIN).errors[0].code, 'invalid-value');
    assert.equal(run('projects.update', { id: live, funding: 'Brand New Funder' }, NO_ADMIN).errors[0].code, 'invalid-value');
    assert.equal(run('projects.setStatus', { id: live, status: 'Brand New Status' }, NO_ADMIN).errors[0].code, 'invalid-value');
    assert.equal(run('outputs.create', { projectId: live, type: 'Brand New Type', title: 'x' }, NO_ADMIN).errors[0].code, 'invalid-value');
    assert.equal(run('projects.addMember', { projectId: live, personId: 2, role: 'Brand New Role' }, NO_ADMIN).errors[0].code, 'invalid-value');
    assert.deepEqual(DB.rows('SELECT category, value FROM vocab'), []);
  });
});
