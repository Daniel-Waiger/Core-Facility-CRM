/* commands-lists.test.js — 1.18.0: the modality list's five new built-in terms, and `lists.add`.
 *
 * `lists.add { name, value }` is the one place a term is added to a managed list (the Settings "Lists" card, the dialogs' "+ Add New" and the
 * assistant all call it). It needs Admin Mode FIRST; refuses an empty term, "Other" and a term the list already has (compared with foldLoose);
 * shows a built-in the facility hid again instead of adding it twice; and never touches the fixed lists, the labs, the pricing tiers or the
 * booking tags (ruling B18 stays). The browser half (card, dialog) is test/browser/commands-lists.spec.js.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');

const NOW = new Date(2026, 5, 15, 10, 0, 0);
const NO_ADMIN = { admin: false, now: NOW };
const ADMIN = { admin: true, now: NOW };
let shared; let app; let Commands; let DB; let ids;
const run = (name, input, ctx) => Commands.run(name, input, ctx || ADMIN);
const add = (name, value, ctx) => run('lists.add', { name, value }, ctx);
const got = (name) => run('lists.get', { name }, NO_ADMIN).data.values;
const vocab = (category) => DB.rows('SELECT value FROM vocab WHERE category=? ORDER BY id', [category]).map((r) => r.value);
const ext = (name, input, request, trusted) => Commands.runExternal(name, input, request || {}, trusted);
const NEW_MODALITIES = ['3D printing – FDM', '3D printing – Resin', 'Image analysis', 'Micro-CT', 'Sample prep'];

before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
// app_config is not emptied by reset(), so a hidden list a test set must not outlive it.
beforeEach(() => { app = shared.reset(); Commands = app.Commands; DB = app.DB; ids = seedFixture(DB); DB.run("DELETE FROM app_config WHERE key LIKE 'hidden_vocab_%'"); });

describe('the five new built-in modalities', () => {
  test('lists.get modality returns them (en dash as written), before the escape "Other", which is never listed', () => {
    const values = got('modality');
    assert.deepEqual(values.slice(0, 7), ['Confocal', 'SEM', 'TEM', 'AFM', 'Light-sheet', 'Super-res', 'Widefield']);
    assert.deepEqual(values.slice(7), NEW_MODALITIES);
    assert.ok(!values.includes('Other'));
    assert.equal(global.CONST.MODALITY[global.CONST.MODALITY.length - 1], 'Other', 'Other stays last in the built-in list');
    assert.equal(DB.vocabList('MODALITY').pop(), 'Other', 'the form still ends with its escape');
  });

  test('an instrument can be given one of them, and the project list accepts it too', () => {
    const res = run('instruments.update', { id: ids.scopeA, kind: 'Micro-CT' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(DB.row('SELECT kind FROM instruments WHERE id=?', [ids.scopeA]).kind, 'Micro-CT');
    assert.equal(run('projects.update', { id: ids.liveProject, modality: '3D printing – Resin' }).ok, true);
    assert.equal(run('instruments.update', { id: ids.scopeA, kind: '3D printing - FDM' }).errors[0].code, 'invalid-value', 'a hyphen is not the en dash of the built-in');
  });

  test('a facility that had added one of them itself sees it once (modality only; the stored row stays)', () => {
    DB.addVocab('MODALITY', 'Micro-CT');
    DB.addVocab('MODALITY', 'micro-ct');
    DB.addVocab('MODALITY', 'Image Analysis');
    DB.addVocab('MODALITY', 'Cryo-EM');
    const list = DB.vocabList('MODALITY');
    assert.equal(list.filter((t) => t === 'Micro-CT').length, 1);
    assert.ok(!list.includes('micro-ct') && !list.includes('Image Analysis'), 'a variant of a built-in is not shown a second time');
    assert.ok(list.includes('Image analysis') && list.includes('Cryo-EM'));
    assert.deepEqual(vocab('MODALITY'), ['Micro-CT', 'micro-ct', 'Image Analysis', 'Cryo-EM'], 'nothing stored was changed');
    // The old spelling on a record stays editable: the stored value is always allowed.
    DB.run('UPDATE instruments SET kind=? WHERE id=?', ['micro-ct', ids.scopeA]);
    assert.equal(run('instruments.update', { id: ids.scopeA, location: 'Room 9' }).ok, true);
    // A facility's variant spelling on another list is its own business and is shown as the facility wrote it.
    DB.addVocab('FUNDING', 'nih');
    assert.ok(DB.vocabList('FUNDING').includes('nih') && DB.vocabList('FUNDING').includes('NIH'));
  });

  test('a built-in the facility hid is not brought back by a custom variant of it', () => {
    DB.setConfig('hidden_vocab_MODALITY', JSON.stringify(['Micro-CT']));
    DB.addVocab('MODALITY', 'micro-ct');
    assert.ok(DB.vocabList('MODALITY').includes('micro-ct'));
    assert.ok(!DB.vocabList('MODALITY').includes('Micro-CT'));
  });
});

describe('lists.add: the command', () => {
  test('is defined with the lists that had "+ Add New", Admin Mode in its description, and is offered to the assistant', () => {
    const d = Commands.list().find((c) => c.name === 'lists.add');
    assert.ok(d && !d.readOnly);
    assert.match(d.description, / Needs Admin Mode\.$/);
    assert.deepEqual(d.inputSchema.properties.name.enum.slice().sort(), [
      'booking-category', 'cost-unit', 'funding', 'modality', 'output-type', 'person-position', 'project-role', 'project-status', 'sample-type', 'service-unit'
    ]);
    assert.ok(Commands.list({ assistant: true }).some((c) => c.name === 'lists.add'));
  });

  test('every list it accepts is a list lists.get reports with the same terms, and no fixed list, lab, tier or tag list is among them', () => {
    for (const l of Commands.addableLists()) {
      const shown = got(l.name);
      const expected = DB.vocabList(l.category).filter((t) => t !== 'Other').filter((t) => l.name !== 'project-role' || t !== 'Principal Investigator');
      assert.deepEqual(shown, expected, l.name);
    }
    for (const n of ['priority', 'project-flags', 'instrument-status', 'milestone-status', 'training-level', 'labs', 'pricing-tiers', 'booking-tags', 'departments']) {
      const res = add(n, 'Anything');
      assert.equal(res.ok, false, n);
      assert.equal(res.errors[0].code, 'invalid-value', n);
    }
    assert.deepEqual(DB.rows('SELECT * FROM vocab'), []);
  });

  test('without Admin Mode it is refused first, before any other rule, and writes nothing', () => {
    const res = add('modality', '', NO_ADMIN);
    assert.deepEqual(res.errors, [{ code: 'admin-required', message: 'Only Admin Mode can add a term to a list' }]);
    assert.equal(add('modality', 'Cryo-EM', NO_ADMIN).errors[0].code, 'admin-required');
    assert.deepEqual(DB.rows('SELECT * FROM vocab'), []);
    assert.equal(DB.row("SELECT COUNT(*) AS c FROM change_log WHERE command='lists.add'").c, 0);
  });

  test('adds a term: trimmed, one line, on the list at once, usable by the commands that enforce it, and logged', () => {
    const res = add('modality', '  Cryo-\nEM  ');
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.outcome, 'added');
    assert.equal(res.data.list, 'modality');
    assert.ok(Number.isInteger(res.id));
    assert.equal(res.message, '"Cryo-EM" added to the Modality / Technique list');
    assert.ok(got('modality').includes('Cryo-EM'));
    assert.equal(DB.vocabList('MODALITY').pop(), 'Other');
    assert.equal(run('instruments.update', { id: ids.scopeA, kind: 'Cryo-EM' }).ok, true);
    const log = DB.row("SELECT actor, entity, entity_id, input FROM change_log WHERE command='lists.add'");
    assert.equal(log.actor, 'ui'); assert.equal(log.entity, 'vocab'); assert.equal(log.entity_id, res.id);
    assert.equal(JSON.parse(log.input).name, 'modality');
  });

  test('works for each list it accepts (the category behind the name is the one the field reads)', () => {
    for (const l of Commands.addableLists()) {
      const res = add(l.name, 'New ' + l.name);
      assert.equal(res.ok, true, l.name + JSON.stringify(res));
      assert.ok(got(l.name).includes('New ' + l.name), l.name);
      assert.ok(DB.vocabList(l.category).includes('New ' + l.name), l.name);
    }
    assert.deepEqual(DB.rows("SELECT DISTINCT category FROM vocab ORDER BY category").map((r) => r.category).sort(), Commands.addableLists().map((l) => l.category).sort());
  });

  test('a dry run writes nothing, even to the change log', () => {
    const res = run('lists.add', { name: 'modality', value: 'Cryo-EM' }, Object.assign({ dryRun: true }, ADMIN));
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.ok(!got('modality').includes('Cryo-EM'));
    assert.deepEqual(DB.rows('SELECT * FROM vocab'), []);
    assert.equal(DB.row("SELECT COUNT(*) AS c FROM change_log WHERE command='lists.add'").c, 0);
  });

  test('empty is refused (required); so is a value of only spaces or line breaks', () => {
    for (const v of ['', '   ', '\n']) {
      const res = add('funding', v);
      assert.equal(res.errors[0].code, 'required', JSON.stringify(v));
      assert.equal(res.errors[0].field, 'value');
    }
    assert.deepEqual(DB.rows('SELECT * FROM vocab'), []);
  });

  test('"Other" is refused on every list, in any capitals', () => {
    for (const l of Commands.addableLists()) {
      for (const v of ['Other', 'OTHER ', 'other']) {
        const res = add(l.name, v);
        assert.equal(res.ok, false, `${l.name} ${v}`);
        // On a list whose built-in term is the lower-case "other" (output type, cost unit, service unit) that is a duplicate; elsewhere it is the escape.
        assert.ok(['invalid-value', 'already-on-list'].includes(res.errors[0].code), `${l.name} ${v}: ${res.errors[0].code}`);
      }
    }
    assert.equal(add('modality', 'Other').errors[0].code, 'invalid-value');
    assert.equal(add('project-status', 'Other').errors[0].code, 'invalid-value', 'a list with no built-in "Other" never gets one stored either');
    assert.equal(add('output-type', 'Other').errors[0].code, 'already-on-list', 'its own lower-case "other" is on the list');
    assert.deepEqual(DB.rows('SELECT * FROM vocab'), []);
  });

  test('a term already on the list is refused (already-on-list), whatever its capitals (an accented capital too) or hidden characters; the stored list does not change', () => {
    for (const v of ['Micro-CT', 'micro-ct', 'MICRO-CT', ' Micro-CT ', 'Micro​-CT', 'Micro-CT', 'confocal', 'CONFOCAL']) {
      const res = add('modality', v);
      assert.equal(res.ok, false, JSON.stringify(v));
      assert.equal(res.errors[0].code, 'already-on-list', JSON.stringify(v));
      assert.equal(res.errors[0].field, 'value');
    }
    // An accented letter in other capitals.
    assert.equal(add('funding', 'Fonds Québec').ok, true);
    assert.equal(add('funding', 'fonds qu\u00E9bec').errors[0].code, 'already-on-list');
    assert.equal(add('funding', 'fonds quebec').ok, true, 'an accent is part of the name (foldLoose is accent-aware): a different spelling, not a duplicate');
    assert.equal(add('funding', 'FONDS QUÉBEC').errors[0].code, 'already-on-list');
    assert.equal(add('funding', 'Fonds Québec').errors[0].message, '"Fonds Québec" is already on the Funding Source list');
    // The second add of the same term does not write a second row.
    assert.equal(vocab('FUNDING').length, 2, 'the duplicates wrote nothing; the unaccented spelling is its own term');
    // The project role list never offers the PI role, and it cannot be added either.
    assert.equal(add('project-role', 'principal investigator').errors[0].code, 'already-on-list');
  });

  test('a built-in the facility hid is shown again, not added twice (restored)', () => {
    DB.setConfig('hidden_vocab_BOOKING_CATEGORY', JSON.stringify(['sync', 'consult']));
    assert.ok(!got('booking-category').includes('sync'));
    const res = add('booking-category', 'SYNC');
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.outcome, 'restored');
    assert.equal('id' in res, false, 'a built-in has no row, so a restore gives no id (review of 1.18.0)');
    assert.equal(res.message, '"sync" is back on the Booking Category list');
    assert.ok(got('booking-category').includes('sync'));
    assert.ok(!got('booking-category').includes('SYNC'), 'the built-in\'s own spelling, not a second term');
    assert.deepEqual(JSON.parse(DB.getConfig('hidden_vocab_BOOKING_CATEGORY')), ['consult'], 'only that one was un-hidden');
    assert.deepEqual(DB.rows("SELECT * FROM vocab WHERE category='BOOKING_CATEGORY'"), [], 'no row was inserted for a built-in');
    // And a hidden custom term comes back as the custom row it is.
    DB.addVocab('FUNDING', 'Wellcome');
    DB.setConfig('hidden_vocab_FUNDING', JSON.stringify(['Wellcome']));
    assert.ok(!got('funding').includes('Wellcome'));
    assert.equal(add('funding', 'wellcome').data.outcome, 'restored');
    assert.ok(got('funding').includes('Wellcome'));
    assert.equal(vocab('FUNDING').length, 1);
  });

  test('the booking tags are not touched: no list name for them, no one-off tag is written or promoted', () => {
    assert.equal(add('booking-tags', 'x').ok, false);
    DB.addOneOffTag('pilot');
    assert.equal(add('modality', 'pilot').ok, true);
    assert.deepEqual(DB.rows("SELECT value, one_off FROM vocab WHERE category='BOOKING_TAG'").map((r) => [r.value, r.one_off]), [['pilot', 1]]);
  });

  test('a term longer than 200 characters is refused (too-long)', () => {
    assert.equal(add('modality', 'x'.repeat(201)).ok, false);
    assert.equal(add('modality', 'x'.repeat(200)).ok, true);
  });
});

describe('lists.add through the assistant (Commands.runExternal)', () => {
  test('without trusted.admin it is refused admin-required in the fixed sentence, with nothing asked and nothing written', async () => {
    let asked = 0;
    const res = await ext('lists.add', { name: 'modality', value: 'Cryo-EM' }, {}, { approve: async () => { asked++; return true; } });
    assert.deepEqual(res.errors.map((e) => e.code), ['admin-required']);
    assert.equal(res.errors[0].message, Commands.ASSISTANT_SAYS.errors['admin-required']);
    assert.equal(asked, 0);
    assert.deepEqual(DB.rows('SELECT * FROM vocab'), []);
  });

  test('with trusted.admin, a dry run writes nothing and reports the question; a yes adds the term; a no, or nobody to ask, does not', async () => {
    const dry = await ext('lists.add', { name: 'modality', value: 'Cryo-EM' }, { dryRun: true }, { admin: true });
    assert.equal(dry.ok, true, JSON.stringify(dry));
    assert.deepEqual((dry.wouldAsk || []).map((q) => q.code), ['admin-decision']);
    assert.deepEqual(DB.rows('SELECT * FROM vocab'), []);
    const none = await ext('lists.add', { name: 'modality', value: 'Cryo-EM' }, {}, { admin: true });
    assert.deepEqual(none.errors.map((e) => e.code), ['approval-unavailable']);
    const no = await ext('lists.add', { name: 'modality', value: 'Cryo-EM' }, {}, { admin: true, approve: async () => false });
    assert.deepEqual(no.errors.map((e) => e.code), ['declined']);
    assert.deepEqual(DB.rows('SELECT * FROM vocab'), []);
    const asked = [];
    const yes = await ext('lists.add', { name: 'modality', value: 'Cryo-EM' }, {}, { admin: true, approve: async (q) => { asked.push(q.code); return true; } });
    assert.equal(yes.ok, true, JSON.stringify(yes));
    assert.deepEqual(asked, ['admin-decision']);
    assert.deepEqual(vocab('MODALITY'), ['Cryo-EM']);
    assert.equal(yes.data.outcome, 'added');
    assert.equal(DB.row("SELECT actor FROM change_log WHERE command='lists.add'").actor, 'ai');
  });

  test('what the assistant is told holds none of its own text, and a duplicate or an "Other" is one fixed sentence', async () => {
    const trusted = { admin: true, approve: async () => true };
    const ok = await ext('lists.add', { name: 'modality', value: 'Cryo-EM' }, {}, trusted);
    assert.doesNotMatch(JSON.stringify(ok), /Cryo-EM/);
    assert.deepEqual(ok.data, { list: 'modality', outcome: 'added' });
    const dup = await ext('lists.add', { name: 'modality', value: 'micro-ct' }, {}, trusted);
    assert.equal(dup.errors[0].code, 'already-on-list');
    assert.equal(dup.errors[0].message, Commands.ASSISTANT_SAYS.errors['already-on-list']);
    assert.doesNotMatch(JSON.stringify(dup), /micro-ct/i);
    const other = await ext('lists.add', { name: 'modality', value: 'Other' }, {}, trusted);
    assert.equal(other.errors[0].code, 'invalid-value');
    // The person's own wording still names the term.
    assert.match(JSON.stringify(Commands.forPerson(dup).errors), /Micro-CT/);
  });

  test('lists.get tells an assistant that a term can be added, and where', () => {
    const d = Commands.list().find((c) => c.name === 'lists.get');
    assert.match(d.description, /lists\.add/);
    for (const l of Commands.addableLists()) assert.match(run('lists.get', { name: l.name }, NO_ADMIN).data.about, /Add a term with lists\.add \(needs Admin Mode\)\./, l.name);
    assert.doesNotMatch(run('lists.get', { name: 'priority' }, NO_ADMIN).data.about, /lists\.add/);
    assert.doesNotMatch(run('lists.get', { name: 'booking-tags' }, NO_ADMIN).data.about, /Add a term with lists\.add/);
  });
});
