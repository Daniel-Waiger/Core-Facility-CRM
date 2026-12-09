/* commands-lists.js — Adding a term to a managed list: `lists.add`.
 *
 * Part of the command layer; see js/commands.js for the contract every command follows.
 *
 * Until 1.18.0 the only way to add a term (a modality, a funding source, a sample type...) was the "+ Add New" button inside an edit form, which
 * wrote the vocabulary table directly. That could not be reached from the assistant connector and was not logged. Now one command carries the
 * rule, and the dialogs' "+ Add New", the Settings "Lists" card and the assistant all call it.
 *
 * Which lists: exactly the managed lists that had "+ Add New" (Commands.addableLists, in js/commands.js). Never a fixed list (priority, flags,
 * the statuses of an instrument or a milestone, training levels), the labs, the pricing tiers, and never the booking tags: a booking tag is
 * decided by ruling B18 (js/commands-bookings.js), which this command does not touch. This file is the only one, besides commands-bookings.js,
 * that writes the vocab table (test/unit/commands-one-off-tags.test.js holds both to it).
 */
(function (global) {
  'use strict';

  const Commands = global.Commands;
  const DB = global.DB;

  const LISTS = Commands.addableLists();
  const NAMES = LISTS.map((l) => l.name);
  const OTHER = Commands.foldLoose('Other');

  Commands.define({
    name: 'lists.add',
    title: 'Add List Term',
    // The list names are the code's own words.
    assistantFixed: { list: () => NAMES },
    description: 'Add a new term to one of the facility\'s managed lists, so it can then be chosen or sent (a new modality such as "Micro-CT", a funding source, a sample type, a booking category, and so on). Send the list\'s name as lists.get knows it and the term. The term is trimmed and line breaks are removed. It is refused if the list already has it (a different capital letter, an accented letter in another case, or a hidden character does not make it new), if it is empty, or if it is "Other" (the form\'s add-a-term button, never a term). A built-in term the facility had hidden is shown again instead of being added twice; the result says data.outcome "added" or "restored". Fixed lists (priority, flags, instrument, milestone and training statuses), labs, pricing tiers and booking tags cannot be added to here. Needs Admin Mode.',
    input: {
      type: 'object',
      properties: {
        name: { type: 'string', enum: NAMES, description: 'Which list, by the name lists.get uses.' },
        value: { type: 'string', maxLength: 200, description: 'The new term. Required. Line breaks are removed. "Other" is not allowed.' }
      },
      required: ['name', 'value']
    },
    run(input, h) {
      h.admin('Only Admin Mode can add a term to a list');
      const list = LISTS.find((l) => l.name === input.name);
      const value = h.line(input.value, 'value');
      if (!value) h.fail('required', 'A value is required', 'value');
      const wanted = Commands.foldLoose(value);
      // The terms on the list right now (a hidden built-in is not among them). The project role list never offers the PI role: the PI is the project's PI field.
      const shown = DB.vocabList(list.category).filter((t) => t !== 'Other');
      if (list.category === 'ROLE') shown.push('Principal Investigator');
      const on = shown.find((t) => Commands.foldLoose(t) === wanted);
      if (on !== undefined) h.fail('already-on-list', `"${on}" is already on the ${list.label} list`, 'value');
      // "Other" is the list's escape (the form's add-a-term trigger), never a storable term, on any list.
      if (wanted === OTHER) h.fail('invalid-value', '"Other" is the add-a-term option of a list and cannot be a term', 'value');

      // A built-in term the facility hid (renaming or removing a booking category does that) comes back by being shown, not by a second copy.
      const hidden = DB.hiddenVocab(list.category);
      const back = hidden.find((t) => Commands.foldLoose(t) === wanted);
      if (back !== undefined) {
        const rest = hidden.filter((t) => Commands.foldLoose(t) !== wanted);
        DB.setConfig('hidden_vocab_' + list.category, JSON.stringify(rest));
        const builtIn = ((global.CONST && global.CONST[list.category]) || []).includes(back);
        const held = DB.row('SELECT id FROM vocab WHERE category=? AND value=?', [list.category, back]);
        if (!builtIn && !held) DB.addVocab(list.category, back);
        const row = held || DB.row('SELECT id FROM vocab WHERE category=? AND value=?', [list.category, back]);
        return { ...(row ? { id: row.id } : {}), entity: 'vocab', message: `"${back}" is back on the ${list.label} list`, data: { list: list.name, outcome: 'restored' } };
      }

      DB.addVocab(list.category, value);
      const row = DB.row('SELECT id FROM vocab WHERE category=? AND value=?', [list.category, value]);
      return { ...(row ? { id: row.id } : {}), entity: 'vocab', message: `"${value}" added to the ${list.label} list`, data: { list: list.name, outcome: 'added' } };
    }
  });
})(window);
