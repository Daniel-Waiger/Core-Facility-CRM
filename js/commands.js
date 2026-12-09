/* commands.js — the headless command layer (window.Commands).
 *
 * Every rule that decides whether a change is allowed, and every database write that carries it
 * out, lives in a command. A dialog in app.js reads its fields and calls a command; an outside
 * caller (the AI connector) sends the same input and calls the same command. Neither can do
 * something the other cannot, because there is only one place the rule is written.
 *
 * This file is the core only: the registry, the input checker, and run(). The commands themselves
 * live in js/commands-<domain>.js, each of which calls Commands.define(...). Nothing here or in
 * those files may touch the page (no document, no dialog, no toast, no refresh) — which is also
 * what lets the whole layer run under Node in test/unit.
 *
 * ── The contract ──────────────────────────────────────────────────────────────────────────────
 *
 *   Commands.run(name, input, ctx)  →  one of
 *
 *     { ok: true,  command, message, id?, data?, dryRun? }      done (or, with dryRun, would be)
 *     { ok: false, command, errors:  [{ code, message, field? }] }   refused
 *     { ok: false, command, confirm: { code, title, message, confirmText, cancelText?, danger? } }
 *     { ok: false, command, choice:  { field, title, message, options: [{ value, label }] } }
 *
 *   ctx = {
 *     actor:     'ui' | 'ai'      who is asking (recorded in change_log)
 *     admin:     boolean          Admin Mode — the facility's side and billing decisions are refused without it
 *     dryRun:    boolean          run every check and every write, then undo the writes
 *     confirmed: ['code', ...]    confirmations the caller has already obtained from a person
 *     now:       Date             "now", injectable so time-dependent rules are testable
 *   }
 *
 *   `confirm` means: a person must say yes first. The caller shows the message, and on a yes calls
 *   again with that code added to ctx.confirmed. `choice` means: the command needs a value only a
 *   person should pick (keep or waive a charge); the caller calls again with input[field] set.
 *   All message text is plain text, never HTML — whoever renders it escapes it.
 *
 * ── How a command is written ──────────────────────────────────────────────────────────────────
 *
 *   Commands.define({
 *     name: 'people.create',            '<domain>.<verb>'
 *     title: 'Add Person',
 *     description: '...',               written for an AI caller: what it does, when to use it
 *     readOnly: false,                  true = a lookup; never writes, never logged
 *     destructive: false,               true = removes or cancels something
 *     input: { type: 'object', properties: {...}, required: [...] },   JSON Schema subset, below
 *     run(input, h) { ... return { id, message, entity: 'people' }; }
 *   });
 *
 *   The handler is SYNCHRONOUS and never calls DB.transaction itself: run() already wraps the whole
 *   handler in one transaction, so a command is all-or-nothing and a dry run is the real code path
 *   rolled back. Inside the handler:
 *
 *     h.fail(code, message, field, {assistant: {message}})
 *                                        refuse — throws, nothing is written. `assistant.message`: words for an assistant whose
 *                                        contacts are hidden, in place of the fixed sentence for the code (no request text in it)
 *     h.confirm(code, {title, message, confirmText, cancelText, danger})
 *                                        returns normally if already confirmed, otherwise stops
 *     h.choice(field, {title, message, options})
 *                                        returns input[field] if given, otherwise stops
 *     h.ctx                              the ctx above (h.ctx.admin, h.ctx.actor, …)
 *     h.now()                            Date — use this, never `new Date()`, for time rules
 *     h.today()                          'YYYY-MM-DD' local calendar day of h.now()
 *     h.lastId()                         id of the row the last INSERT created
 *     h.clean(v)                         trimmed text ('' for null/undefined) — for multi-line fields
 *     h.line(v)                          the same, with line breaks removed — for single-line fields
 *     h.cleanText(v, field)              hidden characters out of text the handler BUILT (a sanitised note)
 *     h.admin(message, {coveredByChoice})  refuse unless Admin Mode is on; an outside caller's use is asked of a person (skipped when that field's choice is asked in this run)
 *     h.need(table, id, label, field)    the stored row, or refuse with "not-found"
 *     h.vocab(category, value, {field, label, current})
 *                                        a value from a managed list, or refuse
 *     h.oneOf(value, list, {field, label, current, allowBlank})
 *                                        a value from a fixed list, or refuse
 *     h.assignable(table, ids, {field, label, current, staff})
 *     h.assignableOne(table, id, {field, label, current, staff})
 *                                        "not retired, or already on this record" — see below
 *     h.project(id, {field, current})    the project row; asks first if it is archived
 *     h.distinctName(table, column, value, {label, exceptId, where, params})
 *                                        asks first if another record has this name
 *     h.labs()                           the labs the facility knows (the Lab / Group pickers' list)
 *     Commands.fold(text)                text as it should be compared: accents, case and
 *                                        direction marks handled — never compare names with SQL LOWER()
 *
 *   A thrown Error that is not one of the above is a bug or a database failure: the transaction
 *   rolls back and the error propagates to the caller unchanged.
 *
 * ── Hidden characters (owner's ruling H1) ─────────────────────────────────────────────────────
 *
 *   Every string anywhere in a command's input — at any depth, list items and nested lines
 *   included — is cleaned by run()/runExternal() BEFORE the handler sees it, for every actor, so
 *   no domain file has a rule of its own about them. A run of invisible look-alike or text-
 *   reordering characters is stored as one "_" and the attempt is flagged (ONE row in
 *   security_flags for the save, with no copy of the text); a few harmless paste leftovers are
 *   dropped silently. The result of a real, dry or refused run says so in
 *   `hiddenCharacters: { count, fields }`, and a successful one adds a plain sentence to
 *   `message`. Lookups are cleaned (so a search still works) but never flagged and never
 *   annotated. Text a handler builds or transforms is cleaned again, by h.line / h.clean /
 *   h.cleanText. See "Hidden characters" below.
 */
(function (global) {
  'use strict';

  const registry = Object.create(null);

  /* ---------------- Outcomes a handler can stop with ---------------- */

  function Stop(kind, payload) {
    this.kind = kind;       // 'errors' | 'confirm' | 'choice'
    this.payload = payload;
  }

  // A refusal object -> words of the command's own for an assistant whose contacts are hidden: { message }. They hold
  // nothing the caller sent (a schema's own limits and names, a list of allowed values) and are used in place of the
  // fixed sentence for the code (see "what the assistant is told").
  const failNotes = new WeakMap();
  const note = (errors, err, message) => { failNotes.set(err, { message }); errors.push(err); };
  // Wording for the assistant made of the code's own words and a list of stored texts, as pieces (see noteText): the words stay words and each
  // stored text is looked at alone. `pieces('Choose one of: ', ['A', 'B'], '.')` reads "Choose one of: A, B." once the texts have been looked at.
  const pieces = (before, stored, after) => {
    const out = [before];
    stored.forEach((t, i) => { if (i) out.push(', '); out.push({ stored: t }); });
    out.push(after);
    return out;
  };

  /* ---------------- Input checking (a small JSON Schema subset) ----------------
     Supported: type (string | integer | number | boolean | array | object, or a list of those plus
     'null'), enum, minimum, maximum, minLength, maxLength, format ('date' | 'time'), items,
     minItems, maxItems, uniqueItems, properties, required, additionalProperties (every object is
     closed unless it says `true`), plus title / description / default, which only annotate.
     define() refuses any other keyword — see closeSchema. This is deliberately the
     subset MCP tool definitions can carry verbatim, so the schema an AI is shown is the schema
     that is enforced. Domain rules (does this id exist? is this person retired?) are NOT schema —
     they belong in the handler, where they can read the database. */

  const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

  // A real calendar day, not just the right shape: '2026-02-30' has the shape and is not a day.
  // Worked out by hand rather than through `new Date(y, m, 0)`, which silently maps years 0–99
  // onto 1900–1999 and so gets February wrong for them. Year 0000 is not a year.
  function isCalendarDay(s) {
    const m = DATE_RE.exec(s);
    if (!m) return false;
    const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
    if (y < 1 || mo < 1 || mo > 12 || d < 1) return false;
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return d <= days[mo - 1];
  }

  function typeOf(v) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    if (typeof v === 'number') return Number.isFinite(v) ? (Number.isInteger(v) ? 'integer' : 'number') : 'nan';
    return typeof v;
  }

  function matchesType(v, t) {
    const actual = typeOf(v);
    if (t === 'number') return actual === 'number' || actual === 'integer';
    return actual === t;
  }

  function checkValue(value, schema, path, errors) {
    const types = Array.isArray(schema.type) ? schema.type : (schema.type ? [schema.type] : []);
    if (types.length && !types.some((t) => matchesType(value, t))) {
      note(errors, { code: 'invalid-type', field: path, message: `${path || 'input'} must be ${types.join(' or ')}` }, `A value must be of type ${types.join(' or ')}.`);
      return;
    }
    if (value === null) return;
    if (schema.enum && !schema.enum.includes(value)) {
      note(errors, { code: 'invalid-value', field: path, message: `${path} must be one of: ${schema.enum.join(', ')}` }, `That value must be one of: ${schema.enum.join(', ')}.`);
      return;
    }
    if (typeof value === 'string') {
      if (schema.minLength != null && value.trim().length < schema.minLength) {
        errors.push({ code: 'required', field: path, message: `${path} is required` });
      }
      if (schema.maxLength != null && value.length > schema.maxLength) {
        note(errors, { code: 'too-long', field: path, message: `${path} must be at most ${schema.maxLength} characters` }, `That text may be at most ${schema.maxLength} characters.`);
      }
      // An empty string is "not given" for an optional date/time; a required one is caught by
      // minLength. Anything non-empty must be the real thing.
      if (schema.format === 'date' && value !== '' && !isCalendarDay(value)) {
        errors.push({ code: 'invalid-date', field: path, message: `${path} must be a calendar day written YYYY-MM-DD` });
      }
      if (schema.format === 'time' && value !== '' && !TIME_RE.test(value)) {
        errors.push({ code: 'invalid-time', field: path, message: `${path} must be a time written HH:MM (24-hour)` });
      }
    }
    if (typeof value === 'number') {
      if (schema.minimum != null && value < schema.minimum) {
        note(errors, { code: 'too-small', field: path, message: `${path} must be at least ${schema.minimum}` }, `That number must be at least ${schema.minimum}.`);
      }
      if (schema.maximum != null && value > schema.maximum) {
        note(errors, { code: 'too-large', field: path, message: `${path} must be at most ${schema.maximum}` }, `That number must be at most ${schema.maximum}.`);
      }
    }
    if (Array.isArray(value)) {
      if (schema.minItems != null && value.length < schema.minItems) {
        note(errors, { code: 'too-few', field: path, message: `${path} needs at least ${schema.minItems}` }, `That list needs at least ${schema.minItems} entries.`);
      }
      if (schema.maxItems != null && value.length > schema.maxItems) {
        note(errors, { code: 'too-many', field: path, message: `${path} may have at most ${schema.maxItems}` }, `That list may have at most ${schema.maxItems} entries.`);
      }
      if (schema.items) value.forEach((item, i) => checkValue(item, schema.items, `${path}[${i}]`, errors));
      if (schema.uniqueItems && new Set(value.map((x) => JSON.stringify(x))).size !== value.length) {
        errors.push({ code: 'duplicate', field: path, message: `${path} must not repeat a value` });
      }
    }
    if (typeOf(value) === 'object') {
      const props = schema.properties || {};
      (schema.required || []).forEach((key) => {
        if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
          errors.push({ code: 'required', field: path ? `${path}.${key}` : key, message: `${path ? path + '.' : ''}${key} is required` });
        }
      });
      Object.keys(value).forEach((key) => {
        const sub = path ? `${path}.${key}` : key;
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          if (schema.additionalProperties === false) {
            note(errors, { code: 'unknown-field', field: sub, message: `${path ? path + '.' : ''}"${key}" is not a field of this command. ${Object.keys(props).length ? `Its fields are: ${Object.keys(props).join(', ')}.` : 'It takes no fields.'}` },
              `That field does not exist${path ? ' here' : ' on this command'}. ${Object.keys(props).length ? `The fields here are: ${Object.keys(props).join(', ')}.` : 'It takes no fields.'}`);
          }
          return;
        }
        if (value[key] === undefined) return;
        checkValue(value[key], props[key], sub, errors);
      });
    }
  }

  function checkInput(input, schema) {
    const errors = [];
    checkValue(input, schema, '', errors);
    return errors;
  }

  /* ---------------- Registry ---------------- */

  function define(def) {
    if (!def || typeof def.name !== 'string' || !/^[a-z][a-zA-Z]*(\.[a-zA-Z]+)+$/.test(def.name)) {
      throw new Error('Commands.define: name must look like "domain.verb" — got ' + (def && def.name));
    }
    if (registry[def.name]) throw new Error('Commands.define: "' + def.name + '" is already defined');
    if (typeof def.run !== 'function') throw new Error('Commands.define: "' + def.name + '" has no run(input, h)');
    if (!def.title || !def.description) throw new Error('Commands.define: "' + def.name + '" needs a title and a description');
    if (!def.input || def.input.type !== 'object') throw new Error('Commands.define: "' + def.name + '" needs an input schema of type object');
    registry[def.name] = {
      name: def.name,
      title: def.title,
      description: def.description,
      readOnly: !!def.readOnly,
      destructive: !!def.destructive,
      // `internal`: a command only a person at the app can use (security.flags, a lookup that needs Admin Mode; categories.updateAll,
      // the Settings card's all-or-nothing save, issue #71). It is a real command, but the assistant is not offered it, and runExternal answers it as an unknown command whatever Admin Mode the caller is granted (ruling A2).
      internal: !!def.internal,
      // `fromRequest`: a lookup that works its answer out from what it was sent (a price, a clash check) instead of
      // reading records. Its answer is built like a change's for an assistant whose contacts are hidden (see
      // "what the assistant is told"), and `assistantKeep` names the data keys whose text comes from stored records only.
      fromRequest: !!def.fromRequest,
      assistantKeep: Array.isArray(def.assistantKeep) ? def.assistantKeep.slice() : [],
      // `assistantOmit(data)`: the keys of the data that are left out of that answer, for the data it is given (a day-by-day
      // list replaces a sentence that holds the request's own dates, see bookings.conflicts).
      assistantOmit: typeof def.assistantOmit === 'function' ? def.assistantOmit : null,
      // `assistantFixed`: { place: true | [words] } — text that the CODE wrote, not a record and not the caller (a kind, a fixed sentence, a weekday,
      // the explanation of a list). A text at that place (a key, or a path of keys from the data, `^` in front for the whole path; a list is
      // not a step) that is one of the words (a list, or a function that returns one when it is asked, for words that are defined later; or ANY
      // text, with `true`, only where the text cannot be listed and cannot be stored or sent: the machine's time zone) is given as it is: it holds nothing stored and nothing sent, so there
      // is nothing in it to hide, and hiding by value what the assistant already knows to expect would only tell it a value (ruling D1).
      // For a command whose answer is built (a change, a fromRequest lookup) anything else at the place is left out, as everywhere.
      assistantFixed: def.assistantFixed && typeof def.assistantFixed === 'object'
        ? Object.fromEntries(Object.keys(def.assistantFixed).map((k) => [k, def.assistantFixed[k] === true || typeof def.assistantFixed[k] === 'function' ? def.assistantFixed[k] : [].concat(def.assistantFixed[k]).filter((w) => typeof w === 'string')]))
        : {},
      // Closed by default: a misspelled field must be refused, not silently ignored — an AI that
      // sends `attendees` where the command reads `attendeeIds` should hear about it.
      input: deepFreeze(closeSchema(JSON.parse(JSON.stringify(def.input)), def.name, 'input')),
      run: def.run
    };
  }

  /* A schema is a promise to the caller, so it may only contain rules this file enforces. A
     keyword the checker does not know (`pattern`, `oneOf`, `format: 'email'`, …) would be shown to
     an AI as a rule and then silently not applied — so define() refuses it outright. Every object
     level is also closed unless it explicitly says `additionalProperties: true`: a misspelled key
     inside `staff: [{ id, strat }]` must be refused exactly like one at the top level. */
  const SCHEMA_KEYWORDS = new Set([
    'type', 'title', 'description', 'default', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength',
    'format', 'items', 'properties', 'required', 'additionalProperties', 'uniqueItems', 'minItems', 'maxItems'
  ]);
  const SCHEMA_TYPES = new Set(['string', 'integer', 'number', 'boolean', 'array', 'object', 'null']);

  function closeSchema(schema, command, path) {
    const bad = (why) => { throw new Error(`Commands.define: "${command}" schema at ${path} ${why}`); };
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) bad('must be an object');
    Object.keys(schema).forEach((k) => { if (!SCHEMA_KEYWORDS.has(k)) bad(`uses "${k}", which is not enforced — remove it or check it in the handler`); });
    const types = Array.isArray(schema.type) ? schema.type : (schema.type ? [schema.type] : []);
    if (!types.length) bad('has no type');
    types.forEach((t) => { if (!SCHEMA_TYPES.has(t)) bad(`has unknown type "${t}"`); });
    if (schema.format != null && schema.format !== 'date' && schema.format !== 'time') bad(`uses format "${schema.format}"; only "date" and "time" are enforced`);
    if (types.includes('object')) {
      if (schema.additionalProperties == null) schema.additionalProperties = false;
      const props = schema.properties || {};
      Object.keys(props).forEach((k) => closeSchema(props[k], command, `${path}.${k}`));
      (schema.required || []).forEach((k) => { if (!Object.prototype.hasOwnProperty.call(props, k)) bad(`requires "${k}", which is not one of its properties`); });
    }
    if (types.includes('array') && schema.items) closeSchema(schema.items, command, `${path}[]`);
    return schema;
  }

  // The stored schema is a private, frozen copy: neither the file that defined the command nor a
  // caller holding list()'s result can loosen a rule after the fact.
  function deepFreeze(o) {
    if (o && typeof o === 'object' && !Object.isFrozen(o)) {
      Object.freeze(o);
      Object.keys(o).forEach((k) => deepFreeze(o[k]));
    }
    return o;
  }

  function has(name) { return !!registry[name]; }

  // What a tool-calling client is shown. `run` is deliberately not included. `{ assistant: true }`
  // leaves out the commands marked `internal`: that is the list the assistant connector offers.
  function list(opts) {
    const forAssistant = !!(opts && opts.assistant);
    return Object.keys(registry).sort().filter((name) => !(forAssistant && registry[name].internal)).map((name) => {
      const d = registry[name];
      return { name: d.name, title: d.title, description: d.description, readOnly: d.readOnly, destructive: d.destructive, inputSchema: JSON.parse(JSON.stringify(d.input)) };
    });
  }

  /* ---------------- change_log ----------------
     One row per command that actually changed something. Written inside the command's own
     transaction, so a change and its log line land together or not at all. `at` is a full
     timestamp (an instant), which is the one legitimate use of toISOString() — see CLAUDE.md,
     "Dates are local calendar days". */
  const MAX_LOG_ROWS = 2000;     // the newest this many changes are kept; older ones are dropped
  const MAX_LOG_INPUT = 4000;    // characters of a command's input kept per row (a long note is cut)

  function logChange(def, input, ctx, out, now) {
    const DB = global.DB;
    let text = JSON.stringify(input);
    if (text.length > MAX_LOG_INPUT) {
      // Never cut a character in half: a lone surrogate half left at the end is the thing H1 replaces.
      // And never leave the first letters of a flag emoji's tag sequence at the end: tag characters
      // that are cut loose from their flag are exactly what H1 keeps out, so they go with the cut.
      let end = MAX_LOG_INPUT;
      if (isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
      let kept = text.slice(0, end);
      kept = kept.replace(/[\u{E0000}-\u{E007F}]+$/u, '');
      text = kept + '…';
    }
    // Every successful write command is logged, including a save that changed nothing. Skipping
    // "repeats" was tried and withdrawn: the same input can change a record differently each
    // time it is sent (re-applying a lab's discount after the lab's rate moved; a blank project
    // code that is regenerated; a blank date that means today), so a skipped line can be a real
    // change — and one of those moves money. A log that is noisy is still a log; one that can
    // hide a change is not.
    DB.run(
      'INSERT INTO change_log (at, actor, command, entity, entity_id, summary, input) VALUES (?,?,?,?,?,?,?)',
      [now.toISOString(), ctx.actor, def.name, out.entity || '', out.id != null ? out.id : null, out.message || '', text]
    );
    // A record that was deleted for good should not live on in the log: the lines about it stay
    // (when, who, which command, the one-line summary) but what was typed into it — an email
    // address, a phone number, a note — is blanked.
    const deleted = out.forget === true || /\.delete$/.test(def.name) || (out.data && out.data.outcome === 'deleted');
    if (deleted && out.entity && out.id != null) {
      DB.run("UPDATE change_log SET input='' WHERE entity=? AND entity_id=?", [out.entity, out.id]);
    }
    // The whole database is rewritten on every autosave, so the log cannot grow without bound.
    DB.run('DELETE FROM change_log WHERE id <= (SELECT MAX(id) FROM change_log) - ?', [MAX_LOG_ROWS]);
  }

  /* ---------------- Hidden characters (owner's ruling H1) ----------------
     "Replace with underscore, and raise a flag in a safe way, so abusive users lose their access."

     Some characters are not drawn but are there: they can hide a message inside an ordinary-looking
     name (tag characters, a run of variation selectors, a string of joiners), make text read in a
     different order from the way it is stored (direction overrides), or stand in for a blank. Whatever
     is typed or sent, such a character is never stored: a run of them becomes ONE "_" (visible, so
     the person can see something was there) and the attempt is flagged. The facility writes Hebrew and
     English, so the few marks that ordinary bilingual text and emoji need are kept — but only where
     they have a job to do (below), so what a kept character could carry is small and bounded: see
     "What a kept character can still carry" below.

     The rule is "every invisible format character, unless it is on the short list of ones that have a
     job here", not a hand-written list of bad ones: a list of bad characters is always one short.

     FLAGGED — stored as "_" (one per consecutive run) and written to security_flags:
       \p{Cf}                format characters: zero-width and direction controls, invisible operators,
                             the interlinear annotation marks (U+FFF9-FFFB), musical and shorthand
                             format characters, the Arabic number signs, tag characters, ...
       \p{Default_Ignorable_Code_Point}   whatever Unicode says is not drawn: variation selectors
                             (FE00-FE0F, E0100-E01EF), the Mongolian selectors (U+180B-180F), the Khmer
                             inherent vowels (U+17B4-17B5), the Hangul fillers, U+3164, U+FFA0, the
                             reserved invisible U+2065 and U+FFF0-FFF8, ...
       \p{Cc}                C0 and C1 controls except tab, line feed and carriage return (and the vertical
                             tab and form feed, which the text helpers turn into a space or a line break)
       \p{Co}                private-use characters (they mean whatever the sender's font says)
       a lone surrogate half (U+D800-DFFF): not a character at all, and two halves that a line break
                             separated would join into a tag character once the break was removed
       the noncharacters (U+FDD0-FDEF, U+xFFFE and U+xFFFF of every plane): never text
       U+2800                Braille blank, only when it is all a value holds (a "blank" name)
       Unassigned code points are NOT flagged: they are letters not yet written down.
     ALLOWED BY POSITION — kept only where they do a job; anywhere else they are FLAGGED, so the places
     where a kept character can stand are few (counted under "What a kept character can still carry"):
       U+FE0F, U+FE0E        ONE emoji variation selector, directly after an emoji (a keycap digit, #
                             or * needs the keycap U+20E3 after it). Any other variation selector, a
                             second one in a row, or one after a letter is flagged
       U+200D  (joiner)      ONE, between two emoji (a family, a profession, a flag), allowing the
                             emoji's own variation selector or skin-tone modifier before it
       U+200C  (non-joiner)  ONE, between two letters of a script that uses it (Arabic and Persian, the
                             Indic scripts, Khmer, Myanmar, Sinhala); a combining mark such as a virama
                             may stand before it
       U+200E U+200F U+061C  A direction mark (left-to-right, right-to-left, Arabic letter mark) does its
                             job in exactly two places, and is kept only there (DEFAULT, the owner may
                             reverse it): (1) at the very start of a value and at the very end (one at
                             each; only spaces may stand before or after it) — Hebrew pasted from a
                             document often carries one; (2) in the stretch of spaces, punctuation and digits
                             between two letters where the reading direction CHANGES (Hebrew beside an
                             English brand name, an English word inside a Hebrew sentence) — ONE mark per
                             such stretch, the first. A mark anywhere else (between two letters of the same
                             direction, beside a space in a sentence that never changes direction, a second
                             one in the same stretch, two in a row, beside another hidden character) does
                             nothing, so it is flagged. Letters count by script: Hebrew, Arabic, Syriac,
                             Thaana, N'Ko, Samaritan, Mandaic, Adlam and Hanifi Rohingya read right to
                             left; every other letter reads left to right. In a booking's note, which is
                             HTML, a tag or an entity is not text: its letters (the "b" of <b>, the "nbsp"
                             of &nbsp;) count as neither direction, a mark inside one is never kept, and a
                             mark beside or among tags is judged by the text on each side of it
       U+1F3F4 + gbeng / gbsct / gbwls + U+E007F    the England, Scotland and Wales flag emoji, whole.
                             Any other run of tag letters after the flag could carry a message, so only
                             these three are kept
     REMOVED SILENTLY — dropped without a flag: they arrive with text pasted from Word, PDFs, web pages
       and chat apps, so flagging them would flag honest people.
       U+00AD soft hyphen, U+200B zero-width space, U+034F combining grapheme joiner (Hebrew
       pointing and some editors insert it), and a U+FEFF at the very start or end of a value
       The direction EMBEDDING, OVERRIDE and ISOLATE controls (U+202A-202E, U+2066-2069) when they wrap
       the value: up to four at the very start and four at the very end (WhatsApp, Android and iOS wrap
       a copied phone number or address in one; a Hebrew text copied from a document sits in a pair),
       balanced or not (DEFAULT). Anything beyond four at an edge, and any inside the value, is
       flagged as always.
       A Word list bullet — a private-use character of the Symbol / Wingdings range U+F020-F0FF (U+F0B7
       and U+F0A7 are the usual ones) — at the start of a value, of a line, or of a paragraph or list item
       of a note (right after a ">"), with nothing but spaces before it (DEFAULT). Anywhere else a
       private-use character is flagged. (The "right after a >" case is not limited to notes: in a one-line
       field too a bullet right after a ">" is dropped. It is DROPPED, never stored, so it carries nothing.)
     A VALUE THAT HOLDS NOTHING BUT THESE — only direction marks, silently removed characters, the
       direction controls, the Braille blank and spaces — is flagged and each run becomes "_", so that a
       name or a title cannot look empty. (Whitespace alone is not hidden, and stays as it is.) The
       question is asked about the text that would be STORED, after the bullet and the edge wrappers have
       been dropped: "<bullet><mark>" is a lone mark, exactly as if it had arrived alone.
     HANDLED BY THE TEXT HELPERS, never flagged — h.line / h.clean decide, because only they know
       whether a field is one line or many:
       U+000B U+000C   vertical tab (PowerPoint's soft line break) and form feed (PDF page breaks):
                       a space in a single-line field, a line break in a multi-line one
       U+2028 U+2029   line and paragraph separators: removed from a single-line field like a line break
     KEPT as typed: tab, line feed and carriage return; the no-break and thin spaces (U+00A0, U+202F,
       U+2009 ...); Hebrew points and cantillation marks; every ordinary letter, digit and symbol.
     A value already stored with one of these is not touched until a person changes that field (and
     for a list such as a booking's tags or a project's flags, until that element is changed).

     WHAT A KEPT CHARACTER CAN STILL CARRY. A kept character is stored, so it can in principle carry a
     bit; the rules above make the places few, they do not make the number zero.
       direction marks: at the start and at the end of a value (one each: none, left-to-right, right-to-left
         or Arabic letter mark, so 2 bits at each end) and once in each stretch where the reading
         direction changes between two letters (the mark's kind, and where in the stretch it stands). In
         one-language text that is 4 bits per value, whatever its length. A text that really alternates
         Hebrew and English has one such place per change, and the changes show in the text itself. The
         worst case is a text that changes direction at nearly every letter (one Hebrew letter, one
         Latin letter, and so on): about 2 bits per change, so roughly 850 marks and 300 bytes in 2,000
         characters; it reads as gibberish, and the mark's own place in it is the only thing hidden. The
         markup of a note adds no place for a mark: a tag is not text, so it has no edges of its own, and
         what counts is the change of direction between the letters on either side of it; and a mark in a note is
         kept only when it touches a letter on at least one side (no tag between it and the nearest letter
         before it, or none between it and the nearest letter after it), so that empty tags cannot make places
         for it to stand. A mark with a tag on EACH side of it, between two tags of a note, is replaced.
       emoji joiner and variation selector: one bit (there or not) at each place an emoji sequence can
         hold one (between two emoji, after an emoji). A text without emoji has none.
       zero-width non-joiner: one bit at EVERY pair of adjacent letters of an Arabic-script, Indic, Khmer,
         Myanmar or Sinhala word. This one is not tightened: Persian and Hindi writers use it freely.
     So a message cannot be hidden in an ordinary English or Hebrew sentence beyond those few bits per
     value, but it can in Arabic-script or Indic text or in a run of emoji. Anything beyond the places
     listed is replaced and flagged, which is what the assistant's three-strike rule counts.

     Comparing: Commands.fold and foldLoose drop every one of these characters (and the ones that are
     only kept by position) before comparing, so a hidden character can never make "Dana Levi" and
     "Dana<hidden> Levi" two different names.

     ORDER, and why it is sound. run()/runExternal() clean every input string FIRST. Anything a
     handler then does to a string either only removes whitespace and line breaks (h.line, h.clean,
     trim), which cannot join two characters into a flagged one now that no lone surrogate half
     survives, or builds new text from it (the booking note is sanitised as HTML, which turns
     "&#x202E;" into a real direction override). For both, the handler asks the core: h.line and
     h.clean run the cleaner again on a result that holds something the input did not, and
     h.cleanText does it for text a handler builds. Whatever they find is added to the same count,
     the same `hiddenCharacters` and the same flag.

     A LOOKUP (a read-only command) is cleaned too, but more gently: direction controls and a
     byte-order mark are DROPPED, not replaced, so text pasted from a right-to-left document still
     finds the person it names. A lookup is never flagged. A query with nothing visible in it (only
     direction marks, a Braille blank, spaces) is no query at all: it becomes "", which is what leaving
     it out is, for every lookup alike.

     WHO SENDS THE TEXT (ruling H1, addendum W-C, DEFAULT: the owner may reverse it). Everything above is the
     rule for the ASSISTANT (actor 'ai', every request through runExternal): the threat the strict rule
     defends against is planted or covert text, and the assistant is the only one who sends any. A PERSON at
     the app (actor 'ui') pastes ordinary text from Word, the web and chat apps, and the strict position rules
     altered it and recorded a flag against them (a direction mark after a number or a bracket, a phone number
     wrapped in isolate controls in the middle of a sentence). For a person:
       C1  a direction mark (U+200E, U+200F, U+061C) is kept wherever it stands and is never flagged; a run of
           several in a row collapses, silently, to the first. A value of ONLY invisible characters and spaces
           is still replaced and flagged (a name must not look empty).
       C2  a BALANCED pair of direction embedding or isolate controls (U+202A / U+202B ... U+202C;
           U+2066 / U+2067 / U+2068 ... U+2069) round a run of at most 64 characters with no line break and no
           other direction control inside is dropped, silently, anywhere in the text; the run stays. An
           unbalanced one, a nested one, a longer run and every OVERRIDE (U+202D, U+202E) are replaced and
           flagged as always. The "up to four at each edge" rule above holds for both.
       C3  kept where it does its job, not flagged: an Arabic number sign (U+0600-0605, U+06DD, U+08E2) right
           before a digit; a zero-width joiner or non-joiner right after a virama of Devanagari, Bengali,
           Gurmukhi, Gujarati, Oriya, Tamil, Telugu, Kannada, Malayalam or Sinhala, and a joiner between two
           letters of those scripts; a variation selector (U+FE00-FE0F, U+E0100-E01EF) right after a Han
           ideograph or a kana; a Mongolian free variation selector (U+180B-180D, U+180F) right after a
           Mongolian letter. Everything else is replaced and flagged for a person exactly as before.
     What this lets a person store: a kept direction mark can carry a hidden bit wherever it stands. The
     assistant cannot store one (its request is judged by the strict rule), and the approval dialog shows
     every such character as a visible marker when the assistant's request holds one. Lookups, fold and
     foldLoose are unchanged (fold drops every one of these characters, so a kept mark cannot make two names
     differ).

     SIZE comes before all of it. An outside caller's text may be at most 20,000 characters and a list at
     most 500 entries, judged on what ARRIVED, before anything is scanned or cleaned: a run of 20,002
     direction overrides is one "_" once cleaned, and is refused all the same.

     The scanner is a loop over the matches of one simple pattern (no nested or unbounded repeats),
     so a ten-million-character value costs time in proportion and cannot overflow the stack. */
  const NON_CHARACTERS = (() => {
    let s = '\\uFDD0-\\uFDEF\\uFFFE\\uFFFF';
    for (let plane = 1; plane <= 16; plane++) {
      const p = plane.toString(16).toUpperCase();
      s += `\\u{${p}FFFE}\\u{${p}FFFF}`;
    }
    return s;
  })();
  // Everything that is not drawn or is not text, before the allowlist is applied. The vertical tab and
  // the form feed are left to the text helpers; tab, line feed and carriage return are ordinary.
  const HIDDEN_CLASS = '(?![\\t\\n\\r\\u000B\\u000C])[\\p{Cf}\\p{Default_Ignorable_Code_Point}\\p{Cc}\\p{Co}\\uD800-\\uDFFF' + NON_CHARACTERS + ']';
  // U+1F3F4 and exactly the tag letters of England (gbeng), Scotland (gbsct) or Wales (gbwls), then
  // U+E007F. Only these three are kept: any other run of tag letters after the flag could carry a message.
  const FLAG_SEQUENCE = '\\u{1F3F4}\\u{E0067}\\u{E0062}(?:\\u{E0065}\\u{E006E}\\u{E0067}|\\u{E0073}\\u{E0063}\\u{E0074}|\\u{E0077}\\u{E006C}\\u{E0073})\\u{E007F}';
  const SCAN = new RegExp('(' + FLAG_SEQUENCE + ')|' + HIDDEN_CLASS, 'gu');
  const ANY_HIDDEN = new RegExp(HIDDEN_CLASS + '|[\\u00AD\\u200B\\u034F\\u2800]', 'u');
  const HIDDEN_ONE = new RegExp('^' + HIDDEN_CLASS + '$', 'u');
  const SILENT_CHARS = /[\u00AD\u200B\u034F]/g;
  // A value with nothing in it but spaces and these is "blank" to a person: it is replaced, not kept.
  const INVISIBLE_ONLY = /^[\s\u2800\u00AD\u200B\u034F\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069\uFEFF]*$/;
  const INVISIBLE_RUN = /[\u2800\u00AD\u200B\u034F\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
  // Word's list bullets (private use, Symbol / Wingdings), at the start of a value, of a line, or of an HTML
  // paragraph or list item (a note is HTML, and a list pasted into it puts the bullet right after a tag).
  const WORD_BULLET = /(^|[\n\r>])([ \t\u00A0]*)[\uF020-\uF0FF]+/g;
  const EDGE_CONTROLS_MAX = 4;     // direction embedding / override / isolate controls dropped at each edge
  const isEdgeControl = (c) => (c >= 0x202A && c <= 0x202E) || (c >= 0x2066 && c <= 0x2069);
  const LOOKUP_DROP = /[\u202A-\u202E\u2066-\u2069\uFEFF]/g;
  const MAX_FLAG_FIELDS = 25;       // fields named in one result and in one flag; the rest are counted together
  const MAX_FIELD_NAME = 60;        // code points of a field's name kept in a result and a flag
  const UNKNOWN_FIELD = '(unknown field)';
  const DERIVED_FIELD = '(edited text)';

  // The properties the allowlist reads, each tested on one code point.
  const EMOJI = /^\p{Emoji}$/u;
  const EXT_PICT = /^\p{Extended_Pictographic}$/u;
  const EMOJI_MODIFIER = /^\p{Emoji_Modifier}$/u;
  const LETTER_OR_MARK_OR_DIGIT = /^[\p{L}\p{M}\p{N}]$/u;
  const LETTER = /^\p{L}$/u;
  const LETTER_OR_MARK = /^[\p{L}\p{M}]$/u;
  // Scripts whose words use the zero-width non-joiner. A letter of any other script (Latin, Hebrew, Greek,
  // Cyrillic, CJK ...) with a non-joiner beside it has no use for one, so it is flagged.
  const NONJOINER_SCRIPT = /^[\p{scx=Arabic}\p{scx=Syriac}\p{scx=Devanagari}\p{scx=Bengali}\p{scx=Gurmukhi}\p{scx=Gujarati}\p{scx=Oriya}\p{scx=Tamil}\p{scx=Telugu}\p{scx=Kannada}\p{scx=Malayalam}\p{scx=Sinhala}\p{scx=Khmer}\p{scx=Myanmar}]$/u;
  const RIGHT_TO_LEFT = /^[\p{scx=Hebrew}\p{scx=Arabic}\p{scx=Syriac}\p{scx=Thaana}\p{scx=Nko}\p{scx=Samaritan}\p{scx=Mandaic}\p{scx=Adlam}\p{scx=Hanifi_Rohingya}]$/u;
  const hasProp = (re, cp) => cp != null && re.test(String.fromCodePoint(cp));
  // What a PERSON's text may carry where it does a job (C3, see "WHO SENDS THE TEXT").
  const DIGIT = /^\p{Nd}$/u;
  const INDIC_SCRIPT = /^[\p{scx=Devanagari}\p{scx=Bengali}\p{scx=Gurmukhi}\p{scx=Gujarati}\p{scx=Oriya}\p{scx=Tamil}\p{scx=Telugu}\p{scx=Kannada}\p{scx=Malayalam}\p{scx=Sinhala}]$/u;
  const VIRAMAS = new Set([0x94D, 0x9CD, 0xA4D, 0xACD, 0xB4D, 0xBCD, 0xC4D, 0xCCD, 0xD4D, 0xDCA]);
  const HAN_OR_KANA_LETTER = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]$/u;
  const MONGOLIAN_LETTER = /^\p{scx=Mongolian}$/u;
  const isIdeographicSelector = (cp) => (cp >= 0xFE00 && cp <= 0xFE0F) || (cp >= 0xE0100 && cp <= 0xE01EF);
  const isMongolianSelector = (cp) => (cp >= 0x180B && cp <= 0x180D) || cp === 0x180F;
  const isNumberSign = (cp) => (cp >= 0x0600 && cp <= 0x0605) || cp === 0x06DD || cp === 0x08E2;
  const WRAP_MAX = 64;             // C2: the longest run a balanced pair of direction controls may wrap
  const MARK_RUN = /[\u200E\u200F\u061C]{2,}/g;
  const MARK_RUN_MAX = 4;          // C1: how many different marks in a row are kept
  // What a PERSON's identifier silently loses wherever it stands: the three marks (U+200E, U+200F, U+061C), the embeddings (U+202A-202C: the
  // start of either kind and the pop) and the isolates (U+2066-2069). The two OVERRIDES (U+202D, U+202E) are deliberately NOT in it: nothing a
  // chat app or Word adds is an override, so one is replaced and flagged like anywhere else (the safer behaviour).
  const IDENTIFIER_DIRECTION = /[\u200E\u200F\u061C\u202A-\u202C\u2066-\u2069]/g;

  const isLowSurrogate = (c) => c >= 0xDC00 && c <= 0xDFFF;
  const isHighSurrogate = (c) => c >= 0xD800 && c <= 0xDBFF;
  // The code point that ends just before `i` and the one that starts at `i` (null at an edge).
  function cpBefore(t, i) {
    if (i <= 0) return null;
    const lo = t.charCodeAt(i - 1);
    if (isLowSurrogate(lo) && i >= 2 && isHighSurrogate(t.charCodeAt(i - 2))) return { cp: t.codePointAt(i - 2), at: i - 2 };
    return { cp: lo, at: i - 1 };
  }
  const cpAt = (t, i) => (i >= t.length ? null : { cp: t.codePointAt(i) });
  const VS15 = 0xFE0E; const VS16 = 0xFE0F; const ZWNJ = 0x200C; const ZWJ = 0x200D;
  const isSelector = (n) => !!n && (n.cp === VS15 || n.cp === VS16);
  const isDirectionMark = (cp) => cp === 0x200E || cp === 0x200F || cp === 0x061C;

  // Is the character at t[i..i+len) one the allowlist keeps? (Only the five contextual characters ask.)
  function keptHere(t, i, len, cp, html) {
    const prev = cpBefore(t, i);
    const next = cpAt(t, i + len);
    if (cp === VS15 || cp === VS16) {
      if (isSelector(next) || !prev) return false;           // one, never two in a row
      if (prev.cp > 0x7F) return hasProp(EMOJI, prev.cp);
      // A digit, # or * is an emoji only inside a keycap (base, U+FE0F, U+20E3).
      return cp === VS16 && /^[0-9#*]$/.test(String.fromCharCode(prev.cp)) && !!next && next.cp === 0x20E3;
    }
    if (cp === ZWJ) {
      if (!prev || !next || !hasProp(EXT_PICT, next.cp)) return false;
      let p = prev;
      if (p.cp === VS16) p = cpBefore(t, p.at);               // the emoji's own colour selector
      if (p && hasProp(EMOJI_MODIFIER, p.cp)) p = cpBefore(t, p.at);   // a skin tone
      return !!p && hasProp(EXT_PICT, p.cp);
    }
    if (cp === ZWNJ) {
      return !!prev && !!next && hasProp(LETTER_OR_MARK, prev.cp) && hasProp(NONJOINER_SCRIPT, prev.cp)
        && hasProp(LETTER, next.cp) && hasProp(NONJOINER_SCRIPT, next.cp);
    }
    // A left-to-right mark, a right-to-left mark or an Arabic letter mark.
    const bad = (n) => !!n && (isDirectionMark(n.cp) || (!(n.cp >= 0x20 && n.cp < 0x7F) && HIDDEN_ONE.test(String.fromCodePoint(n.cp))));
    if (bad(prev) || bad(next)) return false;                 // never two in a row, never beside another hidden character
    return directionMarksKept(t, html).has(i);
  }

  /* Where a direction mark is kept (ruling H1, DEFAULT). A mark has a job in two places only:
       - at the very start or the very end of the value (nothing but spaces before or after it): one each;
       - in the stretch of non-letters (spaces, punctuation, digits, other marks) that sits between two
         letters of DIFFERENT reading direction (Hebrew/Arabic/Syriac/Thaana/N'Ko read right to left, every
         other letter left to right): ONE mark per stretch, the first.
     Everywhere else it changes nothing about how the text reads, so it is not kept: a mark beside a
     space in an all-English sentence is exactly how a hidden message would be spelled out.
     `html` is true for a booking's note, which is HTML: there the markup itself (a tag, from "<" to its
     ">", and an entity such as &nbsp;) is NOT text, so the letters in it are neither Hebrew nor English
     and a mark inside it is never kept. Without that, the "b" of <b> and the "nbsp" of &nbsp; would
     count as English letters and every gap between two Hebrew words that holds a tag or an entity
     would be a place where "the direction changes" (the review's way to spell out a key in a note).
     A mark beside or among the tags is judged by the text on each side of it, tags skipped. Where it stands
     among empty tags is one of the places a mark has in that stretch, exactly as its place among the spaces of a
     stretch of non-letters is: both are counted in the residual below (reviewed twice: the rule that kept a mark
     only when it touched a letter was withdrawn, it replaced marks a Hebrew note with bold English really holds). The check
     is made on the text as it will be STORED too (h.cleanText runs on the sanitised note), and there
     every "<" starts a real tag and every "&" a real entity, so the rule is exact where it matters.
     Returns the set of indexes (in `t`) of the marks to keep. Worked out once per string, linear in
     its length: the last answer is remembered, because the scanner asks once per mark. */
  // What a character is for this: 1 not a letter (a space, punctuation, a digit, a mark, an emoji), 2 a letter
  // that reads left to right, 3 a letter of Hebrew, Arabic, Syriac, Thaana or N'Ko. Looked up once per
  // character of the Basic Multilingual Plane and remembered, so a long text costs one pass.
  const DIRECTION_OF = new Uint8Array(0x10000);
  const directionOfText = (ch) => (!LETTER.test(ch) ? 1 : (RIGHT_TO_LEFT.test(ch) ? 3 : 2));
  function directionOf(code) {
    let d = DIRECTION_OF[code];
    if (d === 0) { d = directionOfText(String.fromCharCode(code)); DIRECTION_OF[code] = d; }
    return d;
  }
  let marksFor = null;
  let marksHtml = false;
  let marksKept = null;
  // An HTML entity ("&nbsp;", "&#x200F;", "&#1488;") written out at t[i]: its length, or 0.
  const ENTITY_AT = /^&(?:#[0-9]{1,7}|#[xX][0-9A-Fa-f]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/;
  function entityLength(t, i) {
    const m = ENTITY_AT.exec(t.slice(i, i + 40));
    return m ? m[0].length : 0;
  }
  function directionMarksKept(t, html) {
    html = !!html;
    if (marksFor === t && marksHtml === html) return marksKept;
    const keep = new Set();
    const n = t.length;
    let first = 0;
    while (first < n && isBlankChar(t.charCodeAt(first))) first++;
    let last = n - 1;
    while (last >= 0 && isBlankChar(t.charCodeAt(last))) last--;
    if (first <= last) {
      if (isDirectionMark(t.charCodeAt(first))) keep.add(first);
      if (last !== first && isDirectionMark(t.charCodeAt(last))) keep.add(last);
    }
    let prevDir = 0;             // the direction of the last letter before this point (0: none yet)
    let pending = -1;            // the first mark since that letter
    for (let i = 0; i < n; i++) {
      const c = t.charCodeAt(i);
      if (c === 0x200E || c === 0x200F || c === 0x061C) {
        if (pending < 0) pending = i;
        continue;
      }
      if (html) {
        // Markup is not text: skip a whole tag or entity, so nothing in it counts as a letter or a mark.
        if (c === 0x3C && i + 1 < n) {
          const k = t.charCodeAt(i + 1);
          if ((k >= 65 && k <= 90) || (k >= 97 && k <= 122) || k === 0x2F) {
            const close = t.indexOf('>', i + 2);
            if (close !== -1) { i = close; continue; }
          }
        } else if (c === 0x26) {
          const len = entityLength(t, i);
          if (len) { i += len - 1; continue; }
        }
      }
      let d;
      if (c < 0x80) d = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) ? 2 : 1;
      else if (isHighSurrogate(c) && i + 1 < n && isLowSurrogate(t.charCodeAt(i + 1))) { d = directionOfText(t.slice(i, i + 2)); i++; }
      else d = directionOf(c);
      if (d === 1) continue;
      if (pending >= 0 && prevDir !== 0 && prevDir !== d) keep.add(pending);
      pending = -1;
      prevDir = d;
    }
    marksFor = t;
    marksHtml = html;
    marksKept = keep;
    return keep;
  }

  const CONTEXTUAL = new Set([VS15, VS16, ZWNJ, ZWJ, 0x200E, 0x200F, 0x061C]);

  // C3: is the character at t[i..i+len) one a PERSON's text keeps because it does its job there? (Direction marks
  // are not asked about: a person's are all kept.) Anything not named here falls through to keptHere.
  function keptForPerson(t, i, len, cp) {
    const prev = cpBefore(t, i);
    const next = cpAt(t, i + len);
    if (isNumberSign(cp)) return !!next && hasProp(DIGIT, next.cp);
    if (cp === ZWJ || cp === ZWNJ) {
      if (!prev) return false;
      if (VIRAMAS.has(prev.cp)) return true;
      return cp === ZWJ && !!next && hasProp(LETTER_OR_MARK, prev.cp) && hasProp(INDIC_SCRIPT, prev.cp)
        && hasProp(LETTER, next.cp) && hasProp(INDIC_SCRIPT, next.cp);
    }
    if (isIdeographicSelector(cp)) {
      return !!prev && hasProp(LETTER, prev.cp) && hasProp(HAN_OR_KANA_LETTER, prev.cp) && !(next && isIdeographicSelector(next.cp));
    }
    if (isMongolianSelector(cp)) {
      return !!prev && hasProp(LETTER, prev.cp) && hasProp(MONGOLIAN_LETTER, prev.cp) && !(next && isMongolianSelector(next.cp));
    }
    return false;
  }

  /* C2: a BALANCED pair of direction embedding or isolate controls is KEPT, in place and unflagged, for a person. The
     app draws its text left to right with no isolation of its own, so what a chat app or Word puts round a copied phone
     number, a time range or "C++" in the middle of Hebrew is what makes it read the way it did where it was copied:
     dropping it (the first version of this rule) displayed "4567 123 54 972+" for a wrapped phone number.
     What is kept (`keptPairs`): an outermost pair, and the pairs properly nested in it to a depth of TWO, that
       - match in kind (an embedding start U+202A / U+202B ends with U+202C, an isolate start U+2066 / U+2067 / U+2068
         ends with U+2069) and in order;
       - span at most WRAP_MAX characters from the outermost start to its end, with no line break in them and no override
         (U+202D / U+202E) among its controls;
       - hold at least one character that can be seen (a pair round nothing, or round spaces only, is dropped silently:
         it reads as nothing, and storing it would carry a bit for no purpose).
     Anything else about a structure is replaced and flagged AS A WHOLE: an unmatched or mismatched control, a third level
     of nesting, a structure with an override or a line break in it, one longer than WRAP_MAX, an end with no start. The
     scan is one pass with a stack, and each outermost span is measured to WRAP_MAX at most, so it is linear in the text.
     The edge rule (`dropEdges`) still applies to a pair that wraps the WHOLE value (the start at one edge, the end at the
     other): that is a wrapper, not a pair inside a sentence. */
  const isLineBreakUnit = (c) => c === 0x0A || c === 0x0D || c === 0x0B || c === 0x0C || c === 0x85 || c === 0x2028 || c === 0x2029;
  const WRAP_DEPTH = 2;            // C2: how deep a kept structure of pairs may nest
  const EMPTY_PAIR = /(?:[\u202A\u202B][ \t\u00A0]*\u202C|[\u2066-\u2068][ \t\u00A0]*\u2069)/g;
  // A pair round nothing (or round spaces) is dropped silently. At most four passes, so a chain of empty pairs nested
  // thousands deep costs four passes and the rest is flagged.
  // In a note (HTML) a blank entity ("&nbsp;") is a space too.
  const EMPTY_PAIR_HTML = /(?:[\u202A\u202B](?:[ \t\u00A0]|&(?:nbsp|ensp|emsp|thinsp|#0*(?:32|160)|#[xX]0*(?:20|[aA]0));)*\u202C|[\u2066-\u2068](?:[ \t\u00A0]|&(?:nbsp|ensp|emsp|thinsp|#0*(?:32|160)|#[xX]0*(?:20|[aA]0));)*\u2069)/g;
  function dropEmptyPairs(t, html) {
    if (!/[\u202A\u202B\u2066-\u2068]/.test(t)) return t;
    const empty = html ? EMPTY_PAIR_HTML : EMPTY_PAIR;
    for (let pass = 0; pass < 4; pass++) {
      const next = t.replace(empty, (pair) => pair.slice(1, -1));
      if (next === t) break;
      t = next;
    }
    return t;
  }
  /* The controls of `t` that are kept as pairs: a Map from the index of each to the index of its partner. */
  /* In a booking's note, which is HTML (`html`), a pair is a pair of what the reader SEES, and what the stored HTML must still be: a tag is not
     text and an entity is one character, so the span is measured in text, and a pair is kept only when both of its controls sit in the SAME text
     node, with no tag between them (third review of 1.16.1). A `<br>`, a `</p><p>` or a `<div>` is a line break, and a pair across one was
     kept as though it were a line of its own; a `<b>` between the two left the stored HTML with an opener inside an element and its closer outside,
     which the browser then reorders on its own; a pair round sixty letters and an empty `<b></b>` was flagged because the tag's characters
     counted toward the 64. Now a tag anywhere between the controls (the same test directionMarksKept uses: "<" and a letter or "/", closed by a
     ">") means the structure is replaced and flagged as a whole, as a line break always did, and an entity ("&nbsp;") counts as the one character
     it stands for. */
  const BLANK_ENTITY = /^&(?:nbsp|ensp|emsp|thinsp|#0*(?:32|160)|#[xX]0*(?:20|[aA]0));$/;
  function keptPairs(t, html) {
    const kept = new Map();
    if (!/[\u202A-\u202E\u2066-\u2069]/.test(t)) return kept;
    const n = t.length;
    // The next ">" at or after `from`, remembered so that the pairs of a long text with many "<" cost one pass between them, not one each.
    let gt = -2; let gtFrom = 0;
    const nextGt = (from) => {
      if (from >= gtFrom && (gt === -1 || gt >= from)) return gt;
      gtFrom = from; gt = t.indexOf('>', from);
      return gt;
    };
    let stack = [];
    let group = [];            // the pairs closed inside the outermost one that is open
    let depth = 0;             // the deepest level reached in it
    const reset = () => { stack = []; group = []; depth = 0; };
    // Does t(from, to) satisfy the length, line-break and visible-character rules? (Stops at the first fault.)
    const spanOk = (from, to) => {
      let chars = 0; let seen = false;
      for (let k = from + 1; k < to; k++) {
        const c = t.charCodeAt(k);
        if (isLineBreakUnit(c)) return false;
        if (html) {
          if (c === 0x3C && k + 1 < n) {
            const next = t.charCodeAt(k + 1);
            if (((next >= 65 && next <= 90) || (next >= 97 && next <= 122) || next === 0x2F) && nextGt(k + 2) !== -1) return false;   // a tag between the two
          } else if (c === 0x26) {
            const len = entityLength(t, k);
            if (len) {                                                  // an entity is the one character it stands for (and a blank one is no more to see than a blank)
              if (++chars > WRAP_MAX) return false;
              if (!BLANK_ENTITY.test(t.slice(k, k + len))) seen = true;
              k += len - 1;
              continue;
            }
          }
        }
        if (isLowSurrogate(c)) continue;
        if (++chars > WRAP_MAX) return false;
        if (!seen && !isBlankChar(c) && !(c === 0x200E || c === 0x200F || c === 0x061C || (c >= 0x202A && c <= 0x202E) || (c >= 0x2066 && c <= 0x2069))) seen = true;
      }
      return seen;
    };
    for (let i = 0; i < n; i++) {
      const c = t.charCodeAt(i);
      if (c < 0x202A || (c > 0x202E && c < 0x2066) || c > 0x2069) continue;
      if (c === 0x202D || c === 0x202E) { reset(); continue; }                       // an override: everything open is flagged
      if (c === 0x202A || c === 0x202B || (c >= 0x2066 && c <= 0x2068)) {
        stack.push({ at: i, embedding: c < 0x2066 });
        if (stack.length > depth) depth = stack.length;
        continue;
      }
      const top = stack[stack.length - 1];
      if (!top || top.embedding !== (c === 0x202C)) { reset(); continue; }              // an end with no start, or of the other kind
      stack.pop();
      group.push([top.at, i]);
      if (stack.length) continue;
      // The outermost pair is closed: the whole structure is kept or it is not.
      if (depth <= WRAP_DEPTH && spanOk(top.at, i)) group.forEach(([a, b]) => { kept.set(a, b); kept.set(b, a); });
      group = []; depth = 0;
    }
    return kept;
  }

  const isBlankChar = (c) => c === 0x20 || (c >= 0x09 && c <= 0x0D) || c === 0xA0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200A)
    || c === 0x2028 || c === 0x2029 || c === 0x202F || c === 0x205F || c === 0x3000 || c === 0xFEFF || c === 0x2800;

  /* A value that holds nothing but spaces and the invisible characters would look empty on the screen: a
     name, a title or a tag must not be able to. Each run becomes "_" and is counted. (A lookup is only a
     question: a query with nothing visible in it is no query at all, "", which is what leaving it out is.) */
  function blankValue(t, lookup, replaced) {
    if (lookup) return { text: '', count: 0 };
    let n = 0;
    const text = t.replace(INVISIBLE_RUN, (run) => {
      n += run.length;
      if (replaced) for (let k = 0; k < run.length; k++) replaced.push(run[k]);
      return '_';
    });
    return { text, count: n };
  }

  // The text as it is stored, and how many flagged characters it held. `lookup`: drop the
  // direction controls and the byte-order mark instead of replacing them (a read-only command).
  // `replaced`, when given, receives each character that was replaced (settle compares them).
  // `html`: the text is HTML (a booking's note), see directionMarksKept.
  // `person`: the text was typed or pasted by a person at the app (actor 'ui'), not sent by the assistant: C1-C3 of
  // "WHO SENDS THE TEXT". A lookup is never a person's: it is cleaned gently, as always.
  function cleanHidden(s, lookup, replaced, html, person, ident) {
    person = !!person && !lookup;
    ident = !!ident && !lookup;
    if (!ANY_HIDDEN.test(s)) return { text: s, count: 0 };
    if (INVISIBLE_ONLY.test(s)) return blankValue(s, lookup, replaced);
    let t = s.replace(SILENT_CHARS, '');
    // A Word list bullet at the start of a value or of a line is a paste leftover, not a character.
    if (/[\uF020-\uF0FF]/.test(t)) t = t.replace(WORD_BULLET, '$1$2');
    // An IDENTIFIER (see identifierField): nothing that steers direction is kept in one. A person's marks, embeddings and isolates are
    // dropped silently wherever they stand (an override is not in the pattern: it is replaced and flagged below); the assistant's are
    // replaced and flagged, except the edge wrapper `dropEdges` takes off (and `keptHere` below keeps no mark in one either).
    if (person && ident) t = t.replace(IDENTIFIER_DIRECTION, '');
    // C2 and the edge rule. The pairs are found first, so the edge rule can tell a pair that wraps the whole value (a wrapper,
    // dropped with its end) from one that merely ends the value ("<Hebrew> <start>054...<end>"), which is kept; and found again
    // on what is left, because dropping changes the indexes.
    if (person && !ident) { t = dropEmptyPairs(t, html); t = dropEdges(t, keptPairs(t, html)); } else t = dropEdges(t, null);
    if (person && !ident) t = collapseMarks(t);                                            // C1: a run of the SAME mark is one
    let pairs = null;
    // The same question again, on what would now be stored: a bullet or a wrapper dropped from in front of
    // a lone direction mark (or a Braille blank) leaves a value that looks empty, exactly as if the mark had
    // arrived alone. (Asked after every silent drop, not before them: "<bullet><RLM>" was kept as "<RLM>".)
    if (t !== s && INVISIBLE_ONLY.test(t)) return blankValue(t, lookup, replaced);
    if (lookup) t = t.replace(LOOKUP_DROP, '');
    if (person && !ident) {
      pairs = keptPairs(t, html);
      // The edge rule once more on what is left (third review of 1.16.1): a wrapper nested deeper than the structure rule keeps was cut down to
      // four controls at each end by the first pass, and what is left, one pair that wraps the whole value, is a wrapper too and goes the same way.
      // (Without this `<LRI>` x 5 + "a" + `<PDI>` x 5 was stored as `<LRI>a<PDI>`, a whole-value pair kept.)
      if (pairs.size) { const rest = dropEdges(t, pairs); if (rest !== t) { t = rest; pairs = keptPairs(t, html); } }
    }
    let count = 0;
    const parts = [];
    let kept = 0;            // everything before this index is already copied or replaced
    let runEnd = -1;         // where the last replaced run ended: the next hidden character right there joins it
    SCAN.lastIndex = 0;
    let m;
    while ((m = SCAN.exec(t)) !== null) {
      const at = m.index;
      const len = m[0].length;
      if (m[1]) continue;                                     // a flag emoji, kept whole
      const cp = m[0].codePointAt(0);
      if (person && (isDirectionMark(cp) || (pairs && pairs.has(at)) || keptForPerson(t, at, len, cp))) continue;
      if (CONTEXTUAL.has(cp) && !(ident && isDirectionMark(cp)) && keptHere(t, at, len, cp, html)) continue;
      count++;
      if (replaced) replaced.push(m[0]);
      if (at !== runEnd) { if (at > kept) parts.push(t.slice(kept, at)); parts.push('_'); }
      kept = at + len;
      runEnd = kept;
    }
    marksFor = null; marksKept = null;
    if (count) {
      if (kept < t.length) parts.push(t.slice(kept));
      t = parts.join('');
    }
    return { text: t, count };
  }

  /* What is dropped, without a flag, at the two ends of a value: a byte-order mark (any number), and up
     to EDGE_CONTROLS_MAX direction embedding / override / isolate controls at each end — the wrapper a
     chat app or a document puts around a copied phone number, address or Hebrew text. Spaces and
     direction marks that stand among them stay where they are (a mark there is judged by the usual
     rule afterwards). A control beyond the fourth at an end, or one inside the value, is left for the
     scanner, which flags it. */
  function dropEdges(t, pairs) {
    const n = t.length;
    // The edge characters to drop: a byte-order mark, and a control among the first / last EDGE_CONTROLS_MAX. `zone` holds the
    // controls (their indexes), so that a control of a kept pair can be told apart: the pair is dropped only when BOTH its ends
    // are edge controls (it wraps the whole value); a pair that has one end inside the value stays whole.
    const drop = [];
    const zone = new Set();
    let i = 0;
    let controls = 0;
    for (; i < n; i++) {
      const c = t.charCodeAt(i);
      if (c === 0xFEFF) { drop.push(i); continue; }
      if (isEdgeControl(c) && controls < EDGE_CONTROLS_MAX) { controls++; drop.push(i); zone.add(i); continue; }
      if (c === 0x200E || c === 0x200F || c === 0x061C || isBlankChar(c) && c !== 0x2800) continue;
      break;
    }
    const headEnd = i;
    if (i < n) {
      let j = n - 1;
      controls = 0;
      for (; j >= headEnd; j--) {
        const c = t.charCodeAt(j);
        if (c === 0xFEFF) { drop.push(j); continue; }
        if (isEdgeControl(c) && controls < EDGE_CONTROLS_MAX) { controls++; drop.push(j); zone.add(j); continue; }
        if (c === 0x200E || c === 0x200F || c === 0x061C || isBlankChar(c) && c !== 0x2800) continue;
        break;
      }
    }
    const gone = drop.filter((k) => !(pairs && pairs.has(k) && !zone.has(pairs.get(k))));
    if (!gone.length) return t;
    gone.sort((x, y) => x - y);
    let out = '';
    let from = 0;
    for (const k of gone) { out += t.slice(from, k); from = k + 1; }
    return out + t.slice(from);
  }

  // C1: a run of the SAME mark in a row is one (silently); a run of different marks is kept as it is, to MARK_RUN_MAX, and cut there.
  // (Collapsing "LRM RLM" to the first changed which way the text read.)
  function collapseMarks(t) {
    if (t.search(MARK_RUN) < 0) return t;
    return t.replace(MARK_RUN, (run) => {
      let out = '';
      for (let k = 0; k < run.length; k++) if (run[k] !== out[out.length - 1]) out += run[k];
      return out.length > MARK_RUN_MAX ? out.slice(0, MARK_RUN_MAX) : out;
    });
  }

  /* IDENTIFIER fields (1.16.1, third review of the hidden-character rules): a person's email, mobile, Work ID, ORCID iD and Other ID
     (at the top of a people command, and under `newPi` of a project command), a project's code, a grant's number and a research output's
     DOI and web address (third review: a kept mark made "GM 123\u200F 4567 89" read "GM 12389 4567" and broke a URL). A direction mark or
     control in one is never KEPT, for either actor, because it changes what the identifier READS as and what is done with it: a mark in
     "dana\u200F.levi@lab.org" is copied into the address Email Attendees hands to the mail program (an address that is not one), a
     mark in "054 123\u200F 4567 89" reads "054 12389 4567", one before "12 34" reads "34 12". What happens to it depends on who sent it.
       - A person at the app: the three marks, the embeddings (U+202A-202C) and the isolates (U+2066-2069) are dropped SILENTLY, wherever
         they stand (`IDENTIFIER_DIRECTION`; nothing is stored, so nothing is hidden). The two overrides (U+202D, U+202E) are NOT in that
         set: one is replaced by "_" and flagged, as in every other field (the safer behaviour: nothing a chat app adds is an override).
       - The assistant: a mark anywhere, a mark at either end of the value (the one the strict rule keeps in other fields) and a control
         inside the value are replaced by "_" and flagged. Only the edge wrapper of the strict rule (`dropEdges`: up to four embedding,
         override or isolate controls at each end, and a byte-order mark) is still dropped silently; it is the shape a chat app wraps a
         copied value in.
       - A stored identifier that already holds one is left alone until that field changes (`restoreEchoes`, "changed, not sent").
     A new field of this kind is named here, by its path, so the rule lives in the core and no domain file has one of its own:
     `commands-hidden-characters-identifiers.test.js` walks every command's schema and fails for a property of these names that this
     function does not name. */
  const IDENTIFIER_PATH = /^(?:newPi\.)?(?:email|mobile|workId|orcid|otherId)$/;
  function identifierField(commandName, path) {
    if (typeof path !== 'string') return false;
    if (IDENTIFIER_PATH.test(path)) return true;
    const command = String(commandName);
    if (path === 'code') return /^projects\./.test(command);
    if (path === 'number') return /^grants\./.test(command);
    return (path === 'doi' || path === 'url') && /^outputs\./.test(command);
  }

  // The one field that holds HTML rather than text: a booking's `note` (see directionMarksKept). Its
  // top-level key of any bookings.* command; every other field is plain text, "<" and ">" included.
  const HTML_NOTE_COMMANDS = /^bookings\./;

  // A tally is a Map from the field as it is NAMED to the number of characters replaced there.
  const tallyAdd = (tally, field, n) => { tally.set(field, (tally.get(field) || 0) + n); };

  /* Cleans every string under `v` in place (v is the run's own private copy) and tallies what was
     replaced, by field. `changed` remembers the text as it arrived, for every string that was
     altered at all (replaced or silently dropped). Keys are not cleaned: a schema refuses a key it
     does not know. A field is named from the SCHEMA: a key the command does not have is reported
     as "(unknown field)", so a flag or a result never repeats text a caller made up. */
  function cleanDeep(v, path, shown, schema, st) {
    if (typeof v === 'string') return cleanHidden(v, st.lookup, null, st.html && path === 'note', st.person, !st.lookup && identifierField(st.name, path));
    const apply = (container, key, at, name, sub) => {
      const r = cleanDeep(container[key], at, name, sub, st);
      if (r && r.text !== container[key]) {
        st.changed.set(at, container[key]);
        container[key] = r.text;
        if (r.count) tallyAdd(st.tally, name, r.count);
      }
    };
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) apply(v, i, `${path || ''}[${i}]`, `${shown || ''}[${i}]`, schema && schema.items);
    } else if (v && typeof v === 'object') {
      const props = (schema && schema.properties) || null;
      Object.keys(v).forEach((k) => {
        const known = !!props && Object.prototype.hasOwnProperty.call(props, k);
        const at = path ? `${path}.${k}` : k;
        const name = known ? (shown ? `${shown}.${k}` : k) : (shown && shown.endsWith(UNKNOWN_FIELD) ? shown : (shown ? `${shown}.` : '') + UNKNOWN_FIELD);
        apply(v, k, at, name, known ? props[k] : null);
      });
    }
    return null;
  }

  /* A stored value that already holds such a character is not touched until a person changes that
     field — but an Edit dialog sends EVERY field back every time, the unchanged ones included, and
     the box still holds the old text. Cleaning that echo would rewrite an old record on an edit of
     something else (and make an untouched name look renamed). So when a PERSON'S dialog (actor
     'ui') names a record (`id`) and a top-level text field arrives exactly as the stored column
     OF THAT FIELD holds it, it is that stored value coming back: it is left as it arrived, not
     cleaned and not flagged. Nothing new can be stored this way — the text is already in that very
     field of that very record. Two limits keep it from being a way round the rule: it compares a
     field with its own column only (a note's text cannot excuse the same text in a name), and it
     is never given to an outside caller, who sends only the fields it changes. */
  const echoColumn = (field) => field.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
  // A stored comma-separated list (a booking's tags, a project's flags) as its elements.
  const storedElements = (v) => String(v == null ? '' : v).split(',').map((x) => x.trim()).filter(Boolean);
  function restoreEchoes(def, data, st, ctx) {
    if (ctx.actor !== 'ui' || !Number.isInteger(data.id)) return;
    if (!(def.input.properties && Object.prototype.hasOwnProperty.call(def.input.properties, 'id'))) return;    // a stray id names no record
    const table = DOMAIN_ENTITY[def.name.split('.')[0]];
    if (!table) return;
    const stored = global.DB.row(`SELECT * FROM ${table} WHERE id=?`, [data.id]);
    if (!stored) return;
    st.changed.forEach((raw, path) => {
      // A top-level text field: the stored column of that name holds exactly this text.
      if (!/[.[]/.test(path)) {
        const column = echoColumn(path);
        if (!Object.prototype.hasOwnProperty.call(stored, column) || stored[column] !== raw) return;
        data[path] = raw;
        st.tally.delete(path);
        return;
      }
      // An element of a top-level list of text (`tags[1]`, `flags[0]`): the stored list of that name
      // holds exactly this element. The dialog echoes the whole list back, so each element that is
      // still what the record holds is left alone; a new or edited element is cleaned as always.
      const item = /^([A-Za-z]+)\[(\d+)\]$/.exec(path);
      if (!item || !Array.isArray(data[item[1]])) return;
      const column = echoColumn(item[1]);
      if (!Object.prototype.hasOwnProperty.call(stored, column) || typeof stored[column] !== 'string') return;
      if (typeof raw !== 'string' || !storedElements(stored[column]).includes(raw.trim())) return;
      data[item[1]][Number(item[2])] = raw;
      st.tally.delete(path);
    });
  }

  /* A stored text a DIALOG cannot hold. An Edit dialog shows a stored text through an HTML control, and the HTML parser changes what
     a control can hold: a carriage return (or CR LF) becomes a line feed, a NUL becomes U+FFFD, and so does a lone surrogate half. So
     an untouched box sends back the stored text as the control holds it, and a save of something else would rewrite the stored one
     ("changed, not sent"). When a PERSON's dialog names a record (`id`) and a top-level text field arrives as the text the control would
     hold for THAT record's stored text, it is that stored text coming back and is put back to it (the column of the field's own name
     only, as for restoreEchoes; never for the assistant, who sends only what it changes). Only these three changes count: the other
     things a control does (a one-line box drops its line breaks, a text area drops a first line feed) are what a person can also do by
     deleting a character, so an edit that looks like them is an edit. The Group / Lab select is not covered by this: a lab that matches
     no option sends "", so the dialog selects the stored lab by a mark (app.js, groupSelectField). */
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
  const FORM_CHANGES = /[\r\0\uD800-\uDFFF]/;
  const formText = (s) => s.replace(/\r\n?/g, '\n').replace(/\0/g, '\uFFFD').replace(LONE_SURROGATE, '\uFFFD');
  function restoreFormEchoes(def, data) {
    if (!data || typeof data !== 'object' || !Number.isInteger(data.id)) return;
    if (!(def.input.properties && Object.prototype.hasOwnProperty.call(def.input.properties, 'id'))) return;
    const table = DOMAIN_ENTITY[def.name.split('.')[0]];
    if (!table) return;
    let stored = null;
    Object.keys(data).forEach((key) => {
      const v = data[key];
      if (typeof v !== 'string' || key === 'id') return;
      if (!stored) stored = global.DB.row(`SELECT * FROM ${table} WHERE id=?`, [data.id]) || {};
      const column = echoColumn(key);
      const was = stored[column];
      if (typeof was !== 'string' || was === v || !FORM_CHANGES.test(was)) return;
      if (formText(was) === v) data[key] = was;
    });
  }

  /* A lab picked from the Lab / Group list. An old lab name may hold a character the cleaner would
     replace (it was stored before ruling H1), and the picker offers it as it is. A value that arrives
     EXACTLY as one of the labs the facility already has is that lab, chosen again: nothing new is stored
     by it, so it is left as it arrived and is not flagged. (A look-alike spelling of it is not exact, and
     is cleaned and flagged as always.) Which fields name a lab is written here, by the field's name;
     the same text typed into any other field gets no such allowance. */
  const LAB_FIELDS = ['groupOrg', 'organization'];
  function restoreKnownLabs(def, data, st) {
    const props = def.input && def.input.properties;
    if (!props) return;
    let labs = null;
    st.changed.forEach((raw, path) => {
      if (!LAB_FIELDS.includes(path) || !Object.prototype.hasOwnProperty.call(props, path) || typeof raw !== 'string') return;
      if (!labs) labs = knownLabs();
      if (!labs.includes(raw)) return;
      data[path] = raw;
      st.tally.delete(path);
    });
  }

  // Cleans `data` in place. Returns { tally } (empty when nothing was flagged); the tally is
  // summarised, with whatever a handler adds while it runs, by summarize().
  function cleanInput(def, data, ctx) {
    const st = { tally: new Map(), changed: new Map(), lookup: def.readOnly, html: HTML_NOTE_COMMANDS.test(def.name), person: !!ctx && ctx.actor === 'ui', name: def.name };
    if (st.person) restoreFormEchoes(def, data);
    cleanDeep(data, '', '', def.input, st);
    if (st.changed.size && data && typeof data === 'object') {
      restoreEchoes(def, data, st, ctx);
      restoreKnownLabs(def, data, st);
    }
    return { tally: st.tally };
  }

  // The report a caller is given: null when nothing was flagged, else { count, fields, byField }.
  // A field's name, at most MAX_FIELD_NAME code points (cut between code points, never through a pair).
  function capName(name) {
    const chars = Array.from(String(name));
    return chars.length > MAX_FIELD_NAME ? chars.slice(0, MAX_FIELD_NAME).join('') + '\u2026' : chars.join('');
  }

  function summarize(found, derived) {
    const all = new Map();
    const add = (field, n) => tallyAdd(all, capName(field), n);
    if (found) found.tally.forEach((n, field) => add(field, n));
    if (derived) derived.forEach((n, field) => add(field, n));
    if (!all.size) return null;
    let count = 0;
    all.forEach((n) => { count += n; });
    const byField = Array.from(all.entries()).map(([field, n]) => ({ field, count: n }));
    return { count, fields: byField.slice(0, MAX_FLAG_FIELDS).map((f) => f.field), byField };
  }

  const hiddenSentence = (n) => (n === 1 ? '1 hidden character was stored as _.' : `${n} hidden characters were stored as _.`);

  // What a caller is told: the result's `hiddenCharacters`, and on a success the sentence too.
  function annotate(res, found) {
    if (!found) return res;
    res.hiddenCharacters = { count: found.count, fields: found.fields.slice() };
    if (res.ok) res.message = (res.message ? res.message + ' ' : '') + hiddenSentence(found.count);
    return res;
  }

  /* The flag is written in its OWN small transaction, after the command's transaction has ended —
     committed or rolled back. A command that is refused (or throws) rolls everything it wrote
     back, and a flag written inside it would go with it: the attempt that most needs a record is
     exactly the one that is refused. So run() cleans and tallies first, remembers the tally, runs
     the command, and only then records the flag, whatever happened. It holds no copy of the text
     — only which command, which record, which fields and how many characters. ONE row per save,
     naming its fields (the newest MAX_FLAG_ROWS rows are kept, so a save with many flagged fields
     cannot push older flags out). A dry run and a lookup write nothing, so they are never flagged
     here; the assistant bridge records the requests it counts through recordExternalFlag. */
  const MAX_FLAG_ROWS = 500;
  // A command's word for the kind of record, for a refusal (a success reports the table itself).
  const DOMAIN_ENTITY = {
    people: 'people', instruments: 'instruments', training: 'person_instrument_training', projects: 'projects',
    milestones: 'milestones', bookings: 'meetings', grants: 'grants', serviceEntries: 'service_entries',
    customFields: 'kv', outputs: 'project_outputs'
  };

  // "name, email" — at most MAX_FLAG_FIELDS names, then how many more.
  function fieldList(names) {
    const shown = names.slice(0, MAX_FLAG_FIELDS);
    const rest = names.length - shown.length;
    return shown.join(', ') + (rest > 0 ? `${shown.length ? ', ' : ''}(${rest} more field${rest === 1 ? '' : 's'})` : '');
  }

  // Writes one row; returns its id (0 if it could not be written).
  function writeFlag(command, actor, entity, id, field, count, now) {
    const DB = global.DB;
    let rowId = 0;
    try {
      DB.transaction(() => {
        DB.run('INSERT INTO security_flags (at, actor, command, entity, entity_id, field, kind, count) VALUES (?,?,?,?,?,?,?,?)',
          [now.toISOString(), actor, command, entity, id, field, 'hidden-characters', count]);
        const r = DB.row('SELECT last_insert_rowid() AS id');
        rowId = r ? r.id : 0;
        DB.run('DELETE FROM security_flags WHERE id <= (SELECT MAX(id) FROM security_flags) - ?', [MAX_FLAG_ROWS]);
      });
    } catch (e) {
      // The caller's result matters more than the flag: say so on the console, never throw from here.
      console.error('Could not record a security flag', e);
    }
    return rowId;
  }

  function recordFlags(def, ctx, found, where, now) {
    const DB = global.DB;
    if (!found || def.readOnly || ctx.dryRun || DB.isReadOnly) return;
    const domain = def.name.split('.')[0];
    writeFlag(def.name, ctx.actor, where.entity || DOMAIN_ENTITY[domain] || '', where.id != null ? where.id : null,
      fieldList(found.byField.map((f) => f.field)), found.count, now);
  }

  /* The assistant bridge counts a request that carried hidden characters the first time a result
     says so — a dry run included, because before the person has said Allow the bridge only dry-runs
     — and a request that is then denied, refused or declined never runs for real. So that every
     counted request has its flag, the bridge asks for it here (it writes nothing itself). `hidden`
     is the result's own `hiddenCharacters`, `input` the request's input (only its `id` is read, to
     name the record). The same request run for real afterwards is told not to flag again
     (`trusted.flagRecorded` in runExternal). Returns true when a row was written. */
  function recordExternalFlag(name, hidden, input, token) {
    const def = registry[name];
    const DB = global.DB;
    if (!def || def.readOnly || DB.isReadOnly || !hidden || !(hidden.count > 0)) return false;
    const names = (Array.isArray(hidden.fields) ? hidden.fields : []).filter((f) => typeof f === 'string').map(capName);
    // `id` names a record only for a command that has an `id` field: on any other a stray `id` is no record.
    const hasId = !!(def.input.properties && Object.prototype.hasOwnProperty.call(def.input.properties, 'id'));
    const id = hasId && input && Number.isInteger(input.id) ? input.id : null;
    const row = writeFlag(name, 'ai', DOMAIN_ENTITY[name.split('.')[0]] || '', id, fieldList(names), hidden.count, new Date());
    // `token`, when the caller gives an object, receives the row's id so that the real run of the same
    // request can complete the row (see completeFlag).
    if (token && typeof token === 'object') token.id = row;
    return true;
  }

  /* The row recordExternalFlag wrote is made at the DRY run, before there is a record: a create has no
     id then. When the request runs for real afterwards, the row is completed — the record it made —
     and, if the real run found MORE than the dry run did (the records can change while the person
     decides), the count and fields are raised to what the real run found. The count is never
     lowered, and nothing here depends on the two runs agreeing. */
  function completeFlag(rowId, found, where) {
    const DB = global.DB;
    if (!(rowId > 0) || DB.isReadOnly) return;
    try {
      DB.transaction(() => {
        const row = DB.row('SELECT * FROM security_flags WHERE id=?', [rowId]);
        if (!row) return;
        const entity = row.entity || where.entity || '';
        const entityId = row.entity_id != null ? row.entity_id : (where.id != null ? where.id : null);
        let count = row.count; let field = row.field;
        if (found && found.count > count) { count = found.count; field = fieldList(found.byField.map((f) => f.field)); }
        DB.run('UPDATE security_flags SET entity=?, entity_id=?, count=?, field=? WHERE id=?', [entity, entityId, count, field, rowId]);
      });
    } catch (e) {
      console.error('Could not complete a security flag', e);
    }
  }

  /* ---------------- Contact details stay on the computer (owner's ruling D1) ----------------
     A lookup needs no approval, and whatever the assistant reads goes to the company that runs the
     assistant. So everything runExternal hands back to an outside caller is MINIMISED here, in one
     place, unless the app says (`trusted.contacts === true`, from a Settings switch only a person with
     Admin Mode can turn on) that the person has allowed it. "Contact details" are a person's email,
     mobile, Work ID, ORCID iD and Other ID. The rule being defended: while they are hidden, no contact
     value reaches the assistant, and the assistant cannot CONFIRM a guessed value without a person's Allow.

     THE ASSISTANT'S COPY IS CONSTRUCTED, NOT FILTERED. Hiding a stored value by value inside text that also
     holds the caller's own words is an oracle by construction: a right guess reads "[hidden]", a wrong one does
     not, however the caller's words are quoted, cut up (line breaks, a key of any length, a text over any cap)
     or written (an integer, a path). Three rounds of review found a new way each time. So, for actor 'ai' while
     contacts are hidden (forAssistant, below):
       - NOTHING the caller sent is written back, in any form. A refusal is its `code`, a `field` that is the
         command's own (cut off where the caller's own keys begin) and ONE FIXED SENTENCE for the code (SAYS); a
         question put to a person is its code, its title and a fixed sentence (ASKS); the success message of a
         change is a fixed sentence made from the command's title. A command may give wording of its own for the
         assistant (`assistant: { message }` in h.confirm, h.fail and, through h.oneOf, a list of allowed values):
         it holds nothing the caller sent, may hold stored text (a list of labs), and is hidden by value like any
         stored text.
       - The data of a change, and of a lookup that works its answer out from what it was sent (`fromRequest`:
         bookings.price, bookings.conflicts), keeps numbers, true and false, null, dates and times, ids and the
         words fixed in code (`outcome`); every other text is DROPPED, not masked. The command names the keys whose
         text comes from stored records only (`assistantKeep`); that text is hidden by value. To read what was
         stored the assistant calls a lookup.
       - The data of a lookup is stored text, hidden BY KEY and BY VALUE (below), and repeats nothing the request
         said (a lookup does not hand back the days or the filter it was asked for). Its message is ONE FIXED SENTENCE
         made from the command's title ("List Bookings: here is the answer."), never the handler's: a count sentence
         ("1 booking shown of 1220") is a number the assistant steers inside a string hidden by value, an oracle.
       - THE INVARIANT (fourth review): in the assistant's copy NO number (count, total, id, amount, duration, percentage, index)
         is ever inside a string that is scrubbed by value. A number travels as a JSON number, which is never scrubbed, or inside a
         string that comes verbatim from storage (stored text, or a stored limit in a sentence about the instrument: the request
         does not steer it). test/unit/commands-data-minimisation-steered.test.js holds it.
       - A lookup's search and comparison are made against what the assistant is SHOWN (`h.shown`), never the
         stored text; the marker itself is a character no query can hold, so "[hidden]" finds nothing.
     The person's own copy (Commands.forPerson) keeps every word. With contacts allowed nothing here applies.

     Two parts hide stored values, both applied to a lookup's data and to the stored text a message may hold:

       BY KEY    wherever an object has a key that names one of the five (email, mobile, phone, workId, orcid,
                 otherId, in any case and spelling, snake_case included), a value that is there
                 reads "[hidden]" and an empty one stays empty, so the assistant can still tell that a
                 person has an email on record without being told what it is. In a string that is only
                 the front of a cut-off JSON text ('{"email":"ben@x.org","note":"cut off…'), the value
                 after such a key is hidden too, whether or not it is closed.
       BY VALUE  every string is searched for every contact value on record, and an occurrence reads
                 "[hidden]". "On record" means the CURRENT ones (every person, retired ones too) and the
                 FORMER ones: a value that was changed or removed is kept, for exactly this, in the table
                 former_contacts (written by people.update, dropped with a person who is deleted for good),
                 and any value found in the change history's people inputs (change_log), which also covers
                 a database from before that table existed. A booking note that quotes an address the person
                 no longer has is therefore caught as one that quotes the address they have.
                 What counts as an occurrence (DEFAULTS, the owner may reverse them): the text is compared
                 through a NORMALISED VIEW of itself — HTML entities decoded (&#64; &nbsp;), tags taken out
                 (a tag name is one of a fixed list, so "<alice@x.org>" is text), %-escapes of the printable
                 ASCII range decoded (%40), the digits of every script written as 0-9, every dash and space
                 variant one dash and one space, capitals, accents and hidden characters set aside as
                 Commands.fold does — and the matching replaces the corresponding span of the ORIGINAL
                 string, so what is shown is still what is stored apart from the hidden part:
                   - an email, Work ID, Other ID or ORCID iD is its letters and digits with every
                     punctuation mark and space ignored ("EMP-77123" is "EMP 77123" and "EMP77123"). An address is
                     found wherever it is written with its "@" ("לalice@x.org", "Emailalice@x.org",
                     "alice@x.orgThanks"), and the whole run of address characters around it goes with it. An
                     ORCID iD is found wherever its sixteen characters stand. Any other identifier must begin and
                     end at the edge of a word — a change of script ("בEMP-77123") is an edge — so a Work ID "1234"
                     is not found inside "A12345"; two values written together with nothing between them
                     ("EMP-77123EMP-88456") are one run and are found whole. A value of 4 characters or more is
                     needed (a shorter one is ignored, so "12" does not blank every 12);
                   - an ID made only of digits is hidden only when written as ONE number, and not when it
                     sits inside a longer number, a date or a time ("2026" in 2026-12-04): a coincidence
                     would otherwise damage every date in a result. It is found as stored, and a number of six digits
                     or more with single spaces, dots or dashes between its groups too, unless that is a date;
                   - a mobile by its digits: any run of digits written with spaces, dashes, dots, slashes or
                     brackets between them whose digits are the stored ones, with or without the leading 0
                     and with up to three digits of country code in front (054-123 4567 is +972 54 123 4567),
                     with its brackets and its "+"; numbers written together are found when stored numbers
                     cover the whole run;
                   - an ORCID iD with or without dashes, spaces, dots, the "ORCID:" label or the orcid.org
                     address;
                   - markup that splits a value ("alice.levi@<b>lab</b>-example.org") is looked through. A span is
                     replaced whole, tags that close what they open among themselves go with it, and tags that do not
                     ("<b>EMP-</b>77123") stay with each piece of text hidden on its own, so nothing is cut inside a
                     tag and no tag is left half.
                 A value that is also an ordinary word hides that word everywhere ("confocal" is blanked in
                 "confocal LSM"); that is the price of not having to guess which words are private, and the
                 manual says to avoid ordinary words as IDs. Disguised spellings ("dana (at) x.org", a value
                 spelled out in words) are not recognised.
                 Only strings are searched, never numbers: a JSON number is never hidden, which is exactly why no number may
                 be written into a string (see THE INVARIANT above). The people table, the former values and the
                 history are read when the result is made (and again after a real change), so what was
                 stored a moment ago and what is stored now are both covered. NOTHING STORED IS CHANGED: the
                 scrubbing is applied to a copy on its way out.

       NO ORACLE A question that exists only because a contact value matched (a namesake that shares an email) or
                 because a stored name holds one is not put in the result at all: a command marks such a question
                 with `assistant: { drop: true }` in h.confirm. The person still sees the real question.
       WHAT REMAINS (said plainly in the manual): an assistant that asks a person to approve a change that
                 writes a guess (a booking titled with an email), and reads it back, sees "[hidden]" if the
                 guess was right; that needs the person's yes to a request that shows the guess. A name
                 that is accepted or refused according to whether it equals a stored one (a lab, a custom
                 field's key, a list term, a project code) can confirm a guess where the stored name itself holds
                 a contact value. A contact of a person who was never registered, or deleted for good, and a spelling
                 that is disguised, are not recognised.

     THE PERSON STILL READS EVERYTHING. A "Possible Duplicate" question that quotes an email is for the
     person in the approval dialog. runExternal does NOT hand that to the caller: it hands the caller the
     minimised result (the plain object everything else reads and posts), and keeps the full one in a
     private WeakMap behind Commands.forPerson(result), which only the dialog calls. The caller's object
     holds no unminimised text at all — not as a hidden property, not as a getter — so no spread, copy,
     JSON.stringify or postMessage of it can carry any; a copy of it is not linked to the full one at all.
     The question passed to `trusted.approve` is the full one, because approve is the person. */
  const HIDDEN_MARK = '[hidden]';
  const CONTACT_KEY = /^(email|mobile|phone|workid|orcid|otherid)/;
  const contactKey = (k) => CONTACT_KEY.test(String(k).toLowerCase().replace(/[\s_\-]+/g, ''));
  const MIN_CONTACT_LENGTH = 4;
  const MAX_PHONE_GROUPS = 6;      // a number written in more groups than this is not one
  const CONTACT_FIELDS = ['email', 'mobile', 'work_id', 'orcid', 'other_id'];

  const personalViews = new WeakMap();   // minimised result -> the full one (see forPerson)
  const confirmNotes = new WeakMap();    // a question object -> what an assistant whose contacts are hidden may be told

  /* ---- the normalised view of a string ---- */

  const ENTITY_NAMES = {
    nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', numsp: ' ', puncsp: ' ', hairsp: ' ', nonbreakingspace: ' ', tab: ' ', newline: ' ',
    amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', commat: '@', period: '.', hyphen: '-', dash: '-', ndash: '-', mdash: '-',
    minus: '-', lowbar: '_', lpar: '(', rpar: ')', sol: '/', bsol: '\\', plus: '+', percnt: '%', colon: ':', comma: ',', semi: ';',
    num: '#', midast: '*', equals: '=', quest: '?', excl: '!'
  };
  const VIEW_ENTITY = /&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,15});/y;
  const TAG_NAMES = 'a|abbr|b|big|blockquote|br|caption|center|cite|code|col|colgroup|dd|del|div|dl|dt|em|font|h[1-6]|hr|i|img|ins|kbd|li|mark|ol|p|pre|q|s|samp|small|span|strike|strong|sub|sup|table|tbody|td|tfoot|th|thead|tr|tt|u|ul|var';
  const TAG_AT = new RegExp(`<\\/?(?:${TAG_NAMES})(?=[\\s/>])[^<>]*>|<!--[\\s\\S]*?-->`, 'iy');
  const ND_CHAR = /^\p{Nd}$/u;
  const MARK_CHAR = /^\p{M}$/u;
  const ALNUM_UNIT = /[\p{L}\p{N}]/u;
  const NON_ASCII = /[^\x00-\x7f]/;
  const DIGIT_VALUE = new Map();

  function decodeEntity(body) {
    if (body[0] === '#') {
      const cp = (body[1] === 'x' || body[1] === 'X') ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!(cp > 0) || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return null;
      return String.fromCodePoint(cp);
    }
    const k = body.toLowerCase();
    return Object.prototype.hasOwnProperty.call(ENTITY_NAMES, k) ? ENTITY_NAMES[k] : null;
  }

  // The 0-9 digit a decimal digit of another script stands for. Unicode writes every such script as a run of ten
  // starting at its zero, so the position inside the run of consecutive digits says which it is.
  function digitOf(ch) {
    let v = DIGIT_VALUE.get(ch);
    if (v === undefined) {
      const cp = ch.codePointAt(0);
      let z = cp;
      while (z > cp - 50 && ND_CHAR.test(String.fromCodePoint(z - 1))) z -= 1;
      v = String((cp - z) % 10);
      DIGIT_VALUE.set(ch, v);
    }
    return v;
  }

  // One cluster (a letter and its combining marks, or a decoded character) as it is compared.
  function normText(t) {
    let x = t.normalize('NFKC').replace(IGNORABLE, '').toLowerCase();
    if (NON_ASCII.test(x)) x = x.replace(/\p{Nd}/gu, digitOf).replace(/[\p{Pd}−]/gu, '-').replace(/[\p{Z}\u0080-\u009f]/gu, ' ');
    return x.replace(/[\u0000-\u0008\u000a-\u001f\u007f\t]/g, ' ');
  }

  /* A view of `s`: `text` is the normalised characters and `from`/`to` give, for each of them, the span of the
     ORIGINAL string it came from (a decoded "&#64;" is one character whose span is the five). `strip` takes
     the tags out; `decode` reads entities and %-escapes. */
  function makeView(s, strip, decode) {
    const out = []; const from = []; const to = [];
    const n = s.length;
    const emit = (str, a, b) => { for (let k = 0; k < str.length; k++) { out.push(str[k]); from.push(a); to.push(b); } };
    let i = 0;
    while (i < n) {
      const c = s[i];
      if (c === '<' && strip) {
        TAG_AT.lastIndex = i;
        const m = TAG_AT.exec(s);
        if (m) { i += m[0].length; continue; }
      } else if (decode && c === '&') {
        VIEW_ENTITY.lastIndex = i;
        const m = VIEW_ENTITY.exec(s);
        const d = m ? decodeEntity(m[1]) : null;
        if (d !== null) { emit(normText(d), i, i + m[0].length); i += m[0].length; continue; }
      } else if (decode && c === '%' && i + 2 < n && /^[0-9a-fA-F]{2}$/.test(s.substr(i + 1, 2))) {
        const v = parseInt(s.substr(i + 1, 2), 16);
        if (v >= 0x20 && v < 0x7f) { emit(normText(String.fromCharCode(v)), i, i + 3); i += 3; continue; }
      }
      const cp = s.codePointAt(i);
      let j = i + (cp > 0xFFFF ? 2 : 1);
      while (j < n) {
        const next = String.fromCodePoint(s.codePointAt(j));
        if (!MARK_CHAR.test(next)) break;
        j += next.length;
      }
      emit(normText(s.slice(i, j)), i, j);
      i = j;
    }
    return { text: out.join(''), from, to };
  }

  // The letters and digits of a view, with where each stands in it.
  function project(text) {
    const chars = []; const pos = [];
    for (let k = 0; k < text.length; k++) if (ALNUM_UNIT.test(text[k])) { chars.push(text[k]); pos.push(k); }
    return { A: chars.join(''), pos };
  }

  /* ---- the index of what is to be hidden ---- */

  /* How long a stored value may be before it leaves the trie (third review of 1.16.1). The trie is walked from every character of the text
     and the walk is as deep as the longest stored value that the text happens to repeat, so a stored email of 5,000 "a" and a note of
     200,000 "a" cost a billion steps (17 seconds a lookup). A value of up to TRIE_DEPTH letters and digits (an email is at most 254
     characters, an ID at most 100, and a new longer one is refused: people.create / people.update) keeps its place in the trie, whose walk
     is then at most that deep; a LONGER one that an older version stored is looked for with a linear search of its own (`longs`, KMP: the
     text is read once for each, whatever the length). It is hidden exactly as before. */
  const TRIE_DEPTH = 100;
  function newIndex() { return { trie: new Map(), longs: new Map(), phones: new Set(), tails: new Set(), addresses: new Set(), maxLocal: 0, empty: true }; }

  // The KMP failure table of a pattern: fail[i] is the length of the longest proper prefix of A[0..i] that is also its suffix.
  function failureTable(A) {
    const fail = new Int32Array(A.length);
    for (let i = 1, k = 0; i < A.length; i++) {
      while (k > 0 && A[i] !== A[k]) k = fail[k - 1];
      if (A[i] === A[k]) k++;
      fail[i] = k;
    }
    return fail;
  }
  // Every index at which `long.A` ends in `text`, in one pass over the text (overlapping occurrences included).
  function eachOccurrence(text, long, fn) {
    const { A, fail } = long;
    for (let i = 0, k = 0; i < text.length; i++) {
      while (k > 0 && text[i] !== A[k]) k = fail[k - 1];
      if (text[i] === A[k]) k++;
      if (k === A.length) { fn(i); k = fail[k - 1]; }
    }
  }

  /* The forms a number is compared in. A number without its leading zeros, and with up to three digits (a country code) taken
     off the front, each at least 8 digits long, and each again without ITS leading zero (the trunk "0" that stands after a
     country code in "+972 (0)54 ..." and "+44 (0)77 ..."): 0527654321, +972 52 765 4321 and +972 (0)52 765 4321 all meet at
     527654321. Shorter numbers are compared whole only, so a 7-digit number is never taken for the tail of a stored one. */
  function eachPhoneKey(digits, fn) {
    const national = digits.replace(/^0+/, '');
    for (let k = 0; k <= 3 && national.length - k >= 8; k++) {
      const t = national.slice(k);
      if (fn(t)) return true;
      const bare = t.replace(/^0+/, '');
      if (bare.length >= 8 && bare !== t && fn(bare)) return true;
    }
    return false;
  }

  // Where an extension starts in a number written "03-640-9999 x12", "ext. 12", "#12" or "שלוחה 12" (the text is a normalised view).
  const EXTENSION = /(?<![a-z])(?:ext(?:ension)?|x)\.?\s*\d|#\s*\d|שלוחה\s*\d/i;

  // `kind` 'orcid': separators are ignored and the digits are not a number of their own, so they need no
  // care about dates. Anything else is an email or an ID; one made only of digits needs that care.
  function addKey(idx, raw, kind) {
    const view = makeView(String(raw == null ? '' : raw), false, false).text;
    const A = project(view).A;
    if (A.length < MIN_CONTACT_LENGTH) return;
    // A value longer than TRIE_DEPTH is looked for by its own linear search (see there). It is never "a number": a run of more than a hundred
    // digits is not one that dates, times and thousands separators could be mistaken for, and the number rules would cost a copy of the run per hit.
    const long = A.length > TRIE_DEPTH;
    let node = long ? null : idx.trie;
    for (let k = 0; !long && k < A.length; k++) {
      let next = node.get(A[k]);
      if (!next) { next = new Map(); node.set(A[k], next); }
      node = next;
    }
    const numeric = !long && kind !== 'orcid' && /^[0-9]+$/.test(A);
    const had = long ? idx.longs.get(A) : node.get('');
    const entry = had || { numeric, at: false, free: false, raws: new Set() };
    if (long && !had) { entry.long = { A, fail: failureTable(A) }; }
    entry.numeric = entry.numeric && numeric;
    // An address is found wherever it is written with its "@" (the whole run of address characters around it goes with it); an
    // ORCID iD, sixteen characters that nothing else is, wherever its digits stand ("id0000000218250097").
    if (view.includes('@')) entry.at = true;
    if (kind === 'orcid') entry.free = true;
    if (numeric) entry.raws.add(view.trim().replace(/\s+/g, ' '));
    if (long) idx.longs.set(A, entry); else node.set('', entry);
    idx.empty = false;
  }

  /* Every number is indexed as written (all its digits), without its leading zeros, in every form eachPhoneKey gives, and again for
     the part before an extension marker: "03-640-9999 x12" is also the number "03-640-9999", which is what a note says. */
  function addPhone(idx, raw) {
    const text = makeView(String(raw == null ? '' : raw), false, false).text;
    const forms = [text];
    const ext = EXTENSION.exec(text);
    if (ext) forms.push(text.slice(0, ext.index));
    forms.forEach((form) => {
      const d = form.replace(/\D+/g, '');
      if (d.length < MIN_CONTACT_LENGTH) return;
      const national = d.replace(/^0+/, '');
      idx.phones.add(d);
      if (national.length >= MIN_CONTACT_LENGTH) idx.phones.add(national);
      eachPhoneKey(d, (t) => { idx.tails.add(t); return false; });
      idx.empty = false;
    });
  }

  /* An address is also the same mailbox with a "+tag" in it, either way round: alice.levi+x@lab.org reaches alice.levi@lab.org, and a stored
     dana+lab@x.org is the mailbox dana@x.org, which a note may write without the tag (or with another one). `addresses` holds the mailbox
     as it is without any tag; the plain form of a stored tagged address is also a key of its own, found wherever it stands. An apostrophe
     (o'brien@x.org, or the typographic one) is part of a mailbox. */
  const APOSTROPHES = /[\u2018\u2019\u02bc]/g;
  function addAddress(idx, raw) {
    const t = makeView(String(raw == null ? '' : raw), false, false).text.replace(/\s+/g, '').replace(APOSTROPHES, '\'');
    const at = t.lastIndexOf('@');
    if (at < 1) return;
    const plus = t.slice(0, at).indexOf('+');
    const base = plus > 0 ? t.slice(0, plus) + t.slice(at) : t;
    if (base.length >= MIN_CONTACT_LENGTH) { idx.addresses.add(base); idx.maxLocal = Math.max(idx.maxLocal, base.indexOf('@')); }
    if (base !== t) addKey(idx, base, 'id');
  }

  function addOrcid(idx, raw) {
    const o = String(raw == null ? '' : raw).trim();
    if (!o) return;
    const n = normalizeOrcid(o);
    if (n) addKey(idx, n.replace(/-/g, ''), 'orcid'); else addKey(idx, o, 'id');
  }

  function addMobile(idx, raw) {
    const v = String(raw == null ? '' : raw).trim();
    if (!v) return;
    addPhone(idx, v);
    // A number written with letters in it ("ext") is also looked for as written.
    if (/[a-z]/i.test(makeView(v, false, false).text)) addKey(idx, v, 'id');
  }

  function buildContactIndex(rows) {
    const idx = newIndex();
    rows.forEach((p) => {
      addKey(idx, p.email, 'id'); addAddress(idx, p.email); addKey(idx, p.work_id, 'id'); addKey(idx, p.other_id, 'id');
      addMobile(idx, p.mobile);
      addOrcid(idx, p.orcid);
    });
    return idx;
  }

  // The five fields of a record, found in text that is not a row: a field NAMED as one of them, in a JSON text (also when the
  // text was cut off and is no longer JSON).
  const FIELD_OF_KEY = (k) => {
    const x = String(k).toLowerCase().replace(/[\s_\-]+/g, '');
    return x === 'email' ? 'email' : (x === 'mobile' || x === 'phone') ? 'mobile' : x === 'workid' ? 'work_id' : x === 'orcid' ? 'orcid' : x === 'otherid' ? 'other_id' : null;
  };
  const JSON_FIELD = /"(email|mobile|phone|work_?id|orcid|other_?id)"\s*:\s*"((?:[^"\\]|\\.)*)"/gi;

  function rowsFromLogInput(text, rows) {
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (_) { parsed = null; }
    const take = (o) => {
      if (!o || typeof o !== 'object' || Array.isArray(o)) return;
      Object.keys(o).forEach((k) => {
        const f = FIELD_OF_KEY(k);
        if (f && typeof o[k] === 'string' && o[k].trim()) rows.push({ [f]: o[k] });
      });
    };
    if (parsed && typeof parsed === 'object') { take(parsed); take(parsed.newPi); return; }
    JSON_FIELD.lastIndex = 0;
    let m;
    while ((m = JSON_FIELD.exec(text))) {
      const f = FIELD_OF_KEY(m[1]);
      let v = m[2];
      try { v = JSON.parse('"' + v + '"'); } catch (_) { /* keep as is */ }
      if (f && String(v).trim()) rows.push({ [f]: v });
    }
  }

  // What a one-line summary of a people command may hold: an address, an ORCID iD or a number written out.
  const SUMMARY_SHAPES = [
    [/[^\s,;()<>"'\[\]]+@[^\s,;()<>"'\[\]]+\.[A-Za-z]{2,}/g, 'email'],
    [/\b\d{4}[ \-]?\d{4}[ \-]?\d{4}[ \-]?\d{3}[\dXx]\b/g, 'orcid'],
    [/\+?\d[\d ().\-]{6,}\d/g, 'mobile']
  ];

  /* Every contact value the facility has ever held: the people now, the values a person had before an edit
     (the table former_contacts), and what the change history shows was typed for a person. The history is
     only the newest 2,000 lines and a delete blanks its input, so the table is what lasts. */
  function contactRows() {
    const DB = global.DB;
    const rows = DB.rows('SELECT email, mobile, work_id, orcid, other_id FROM people');
    const seen = new Set();
    const add = (r) => {
      const f = Object.keys(r)[0];
      const key = f + '\u0000' + r[f];
      if (!seen.has(key)) { seen.add(key); rows.push(r); }
    };
    try {
      DB.rows('SELECT kind, value FROM former_contacts').forEach((r) => { if (CONTACT_FIELDS.includes(r.kind) && r.value) add({ [r.kind]: r.value }); });
    } catch (_) { /* a database from before the table: the history below covers it */ }
    try {
      const logged = [];
      DB.rows("SELECT summary, input FROM change_log WHERE command LIKE 'people.%' OR command = 'projects.create'").forEach((r) => {
        if (r.input) rowsFromLogInput(String(r.input), logged);
        if (r.summary) SUMMARY_SHAPES.forEach(([re, kind]) => { (String(r.summary).match(re) || []).forEach((v) => logged.push({ [kind]: v })); });
      });
      logged.forEach(add);
    } catch (_) { /* no change_log yet */ }
    return rows;
  }

  /* ---- scrubbing a string ---- */

  const JSON_KEY_VALUE = /("(?:email|mobile|phone|work_?id|orcid|other_?id)"\s*:\s*")((?:[^"\\]|\\.)*)/gi;
  const DIGIT_RUN = /\d+(?:[ \-().\/]{1,3}\d+)*/g;
  const ADDRESS_CHAR = /[A-Za-z0-9._%+\-@]/;
  /* A mailbox written with a "+tag" (see addAddress), found without a pattern that can backtrack: from each "@" that has a domain after it,
     walk LEFT over the tag characters to the "+" signs, and from each "+" walk left again over mailbox characters (a "+" ends them) to the
     places the local part may begin: the start of that run of characters and the place after each apostrophe in it (an apostrophe in front is
     a quotation mark as easily as part of the mailbox). A local part longer than any stored mailbox (whatever that length is: there is no other limit) is not
     a mailbox, so its first character is not a start, but an apostrophe near enough to the "+" still is: ten thousand apostrophes in front
     of the address do not hide it. Every character is walked by one "@" and one "+" at most, so the cost is linear in the text. */
  const MAILBOX_CHAR = /[a-z0-9._%\-'\u2018\u2019\u02bc]/;
  const TAG_CHAR = /[a-z0-9._%+\-]/;
  const DOMAIN_AT = /[a-z0-9\-]+(?:\.[a-z0-9\-]+)*[a-z0-9]/y;
  const MAX_GLUED_GROUP = 512;      // a run of digits longer than this is not a few numbers written together

  // Latin letters and digits read as one script, any other letter as another: where the script changes ("בEMP-77123") a
  // word has an edge, so an identifier glued to Hebrew, Arabic or Cyrillic letters is still found.
  const scriptOf = (ch) => (ch < '\u0080' ? 1 : (/[\p{Script=Latin}\p{N}]/u.test(ch) ? 1 : 2));
  // Digits with one space, dot or dash between the groups, which is not a date (2026-12-04, 4.12.2026) either.
  const SIMPLE_NUMBER = /^\d+(?:[ .\-]\d+)*$/;
  const DATE_LIKE = /^(?:\d{4}[ .\-]\d{1,2}[ .\-]\d{1,2}|\d{1,2}[ .\-]\d{1,2}[ .\-]\d{2,4})$/;

  /* A calendar day as people write it, and a time: a run that reads as one of these is a date, not a phone number. A number that is written
     exactly like a date ("2026-12-20", "20.12.2026", "20/12/2026") is ambiguous by its own spelling; it reads as the date. That is a known
     gap, stated in the manual: a phone number written exactly like a date inside a note is shown, and a string that IS one is never touched. */
  const DAY_YMD = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
  const DAY_DMY = /^(\d{1,2})([./])(\d{1,2})\2(\d{4})$/;
  function isDayText(text) {
    let m = DAY_YMD.exec(text);
    let y; let mo; let d;
    if (m) { y = m[1]; mo = m[2]; d = m[3]; } else if ((m = DAY_DMY.exec(text))) { d = m[1]; mo = m[3]; y = m[4]; } else return false;
    return isCalendarDay(`${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`);
  }
  const isDayOrTime = (text) => { const t = text.trim(); return isDayText(t) || TIME_RE.test(t); };

  // The tags of a string, as [start, end) spans, in order. (A tag name is one of a fixed list, as in makeView.)
  function tagSpans(s) {
    const spans = [];
    let i = s.indexOf('<');
    while (i !== -1) {
      TAG_AT.lastIndex = i;
      const m = TAG_AT.exec(s);
      if (m) { spans.push([i, i + m[0].length]); i += m[0].length; } else i += 1;
      i = s.indexOf('<', i);
    }
    return spans;
  }

  /* The phone number a match is part of, written whole: "(050) 123-4567" is hidden with its brackets, and
     "+972 (0)50 123 4567" with its country code, so no stray bracket or "+972 (" is left behind. */
  function widenPhone(V, sa, sb) {
    if (V[sa - 1] === '+') sa -= 1;                  // a "+" in front of the number belongs to it
    let open = 0; let close = 0;
    for (let i = sa; i < sb; i++) {
      if (V[i] === '(') open += 1; else if (V[i] === ')') { if (open) open -= 1; else close += 1; }
    }
    if (close && V[sa - 1] === '(') {
      sa -= 1;
      // "+972 (0)50 ...": the country code in front of the bracket is part of the number written.
      const before = /\+\d{1,3}[ \-.]*$/.exec(V.slice(Math.max(0, sa - 8), sa));
      if (before) sa -= before[0].length;
    }
    if (open && V[sb] === ')') sb += 1;
    return [sa, sb];
  }

  // Two 32-bit polynomial hashes of a text (an apostrophe of any kind counts as the plain one), and the same for the local part of each stored
  // mailbox, so that "is the text between k and q a stored local part, before this domain?" costs the same whatever its length.
  const HASH_BASES = [0x01000193, 0x2545f491];
  const hashCode = (c) => (c === 0x2018 || c === 0x2019 || c === 0x02bc ? 39 : c);
  function mailboxHashes(V, idx) {
    if (!idx.mailboxKeys) {
      idx.mailboxKeys = new Set();
      idx.addresses.forEach((a) => {
        const at = a.lastIndexOf('@');
        if (at < 1) return;
        const h = HASH_BASES.map((B) => { let x = 0; for (let i = 0; i < at; i++) x = (Math.imul(x, B) + hashCode(a.charCodeAt(i))) | 0; return x; });
        idx.mailboxKeys.add(`${a.slice(at)}|${at}|${h[0]}|${h[1]}`);
      });
    }
    let prefix = null; let power = null;
    const build = () => {
      const n = V.length;
      prefix = HASH_BASES.map(() => new Int32Array(n + 1)); power = HASH_BASES.map(() => new Int32Array(n + 1));
      HASH_BASES.forEach((B, j) => {
        power[j][0] = 1;
        for (let i = 0; i < n; i++) {
          prefix[j][i + 1] = (Math.imul(prefix[j][i], B) + hashCode(V.charCodeAt(i))) | 0;
          power[j][i + 1] = Math.imul(power[j][i], B);
        }
      });
    };
    return {
      known(k, q, domain) {
        if (!prefix) build();
        const h = HASH_BASES.map((B, j) => (prefix[j][q] - Math.imul(prefix[j][k], power[j][q - k])) | 0);
        return idx.mailboxKeys.has(`${domain}|${q - k}|${h[0]}|${h[1]}`);
      }
    };
  }

  // The same mailbox written with a "+tag": alice.levi+x@lab.org for alice.levi@lab.org. Linear in the text (a walk over the "@" signs, not a pattern that backtracks).
  function plusAddresses(V, idx, span) {
    const hashes = mailboxHashes(V, idx);
    const maxLocal = Math.max(64, idx.maxLocal);        // the longest STORED mailbox, whatever its length (a "+" ends the walk, so the cost stays linear)
    for (let at = V.indexOf('@'); at !== -1; at = V.indexOf('@', at + 1)) {
      DOMAIN_AT.lastIndex = at + 1;
      const dm = DOMAIN_AT.exec(V);
      if (!dm) continue;
      const end = at + 1 + dm[0].length;
      const domain = V.slice(at, end);
      let a = at;
      while (a > 0 && TAG_CHAR.test(V[a - 1])) a -= 1;
      for (let q = V.indexOf('+', a); q !== -1 && q < at; q = V.indexOf('+', q + 1)) {
        if (q === 0 || !/[a-z0-9]/.test(V[q - 1])) continue;
        const starts = [];
        let s = q; let tooLong = false;
        while (s > 0 && MAILBOX_CHAR.test(V[s - 1])) {
          // One more step than the longest mailbox, so that an apostrophe right in front of a local part of exactly that length is reached (third review: `>=` stopped one short of it).
          if (q - s > maxLocal) { tooLong = true; break; }
          s -= 1;
          if (/['\u2018\u2019\u02bc]/.test(V[s])) starts.push(s + 1);
        }
        if (!tooLong) starts.push(s);
        for (let i = starts.length - 1; i >= 0; i--) {
          const k = starts[i];
          if (k >= q) continue;
          // A candidate is looked up by a hash of its local part (constant time), not by building and comparing a string as long as the
          // mailbox for every start: a long run of apostrophes made that quadratic. A hit is confirmed with the real comparison.
          if (!hashes.known(k, q, domain)) continue;
          if (idx.addresses.has(V.slice(k, q).replace(APOSTROPHES, '\'') + domain)) { span(k, end); break; }
        }
      }
    }
  }

  // The spans of `view` that hold a contact value, as spans of the original string.
  function matchView(view, idx, ranges) {
    const V = view.text;
    const span = (a, b) => ranges.push([view.from[a], view.to[b - 1]]);
    if (idx.trie.size || idx.longs.size) {
      const { A, pos } = project(V);
      const n = A.length;
      const at = (k) => scriptOf(V[pos[k]]);
      const edgeBefore = (k) => k === 0 || pos[k] - pos[k - 1] !== 1 || at(k - 1) !== at(k);
      const edgeAfter = (m) => m === n - 1 || pos[m + 1] - pos[m] !== 1 || at(m + 1) !== at(m);
      // Every place a stored value is written, wherever it stands; which of them count is decided below.
      const hits = []; const endingAt = new Map(); const startingAt = new Map();
      const addHit = (k, m, end) => {
        const hit = { k, m, end };
        hits.push(hit);
        if (!endingAt.has(m)) endingAt.set(m, []);
        endingAt.get(m).push(hit);
        if (!startingAt.has(k)) startingAt.set(k, []);
        startingAt.get(k).push(hit);
      };
      if (idx.trie.size) {
        for (let k = 0; k < n; k++) {
          let node = idx.trie;
          for (let m = k; m < n; m++) {
            node = node.get(A[m]);
            if (!node) break;
            const end = node.get('');
            if (end !== undefined) addHit(k, m, end);
          }
        }
      }
      // The values longer than TRIE_DEPTH: one linear pass over the text for each.
      idx.longs.forEach((end) => eachOccurrence(A, end.long, (m) => addHit(m - end.long.A.length + 1, m, end)));
      // (whether an "@" stands inside a span of V, without reading the span: a hit of a long value may be thousands of characters)
      let atBefore = null;
      const atIn = (a, b) => {
        if (!atBefore) { atBefore = new Int32Array(V.length + 1); for (let q = 0; q < V.length; q++) atBefore[q + 1] = atBefore[q] + (V.charCodeAt(q) === 64 ? 1 : 0); }
        return atBefore[b] - atBefore[a] > 0;
      };
      const seenRuns = new Set();
      let runInfo = null;
      const runs = () => {
        if (runInfo) return runInfo;
        const L = V.length;
        const left = new Int32Array(L + 1); const right = new Int32Array(L + 1); const alnumEnd = new Int32Array(L + 1);
        for (let i = 0; i <= L; i++) left[i] = i > 0 && ADDRESS_CHAR.test(V[i - 1]) && view.to[i - 1] === view.from[i] ? left[i - 1] : i;
        for (let j = L; j >= 0; j--) right[j] = j < L && ADDRESS_CHAR.test(V[j]) && view.to[j - 1] === view.from[j] ? right[j + 1] : j;
        for (let j = 0; j <= L; j++) alnumEnd[j] = j > 0 && !/[A-Za-z0-9]/.test(V[j - 1]) ? alnumEnd[j - 1] : j;
        runInfo = { left, right, alnumEnd };
        return runInfo;
      };
      if (hits.length) {
        // A value stands at the edge of a word; two written together with nothing between them ("EMP-77123EMP-88456") are
        // one run, whose edges are the edges of the pair, so the run is found whole.
        const startOk = new Uint8Array(n + 1); const endOk = new Uint8Array(n + 1);
        for (let k = 0; k < n; k++) startOk[k] = edgeBefore(k) || (endingAt.get(k - 1) || []).some((h) => startOk[h.k]) ? 1 : 0;
        for (let m = n - 1; m >= 0; m--) endOk[m] = edgeAfter(m) || (startingAt.get(m + 1) || []).some((h) => endOk[h.m]) ? 1 : 0;
        hits.forEach(({ k, m, end }) => {
          let a = pos[k]; let b = pos[m] + 1;
          const spelled = end.long ? '' : V.slice(a, b);
          // An address is found wherever it stands, "@" and all: "לalice@x.org", "Emailalice@x.org", "alice@x.orgThanks". The whole
          // run of address characters around it is hidden with it.
          if (end.at && (end.long ? atIn(a, b) : spelled.includes('@'))) {
            // (not across a tag: text on either side of markup is another piece of text)
            // (the ends of every run of address characters are worked out once per string, so a text with many hits is not walked once per hit)
            const r = runs();
            a = r.left[a]; b = r.right[b];
            b = Math.max(pos[m] + 1, r.alnumEnd[b]);
            const key = a + ',' + b;
            if (!seenRuns.has(key)) { seenRuns.add(key); span(a, b); }
            return;
          }
          if (end.free) { span(a, b); return; }
          if (!startOk[k] || !endOk[m]) return;
          if (end.numeric) {
            // One number, and not a part of a date, a time or a bigger number ("2026" in 2026-12-04, 1234 in 1,234.50). A number of
            // six digits or more may also be written with single spaces, dots or dashes between its groups ("0312-5567" for
            // 03125567, and the other way round) unless that makes a date; a shorter one only as it is stored (the same few digits
            // with a space between them are too likely to be something else).
            const text = spelled.replace(/\s+/g, ' ');
            if (pos[m] - pos[k] !== m - k && (m - k + 1 < 6 ? !end.raws.has(text) : (!SIMPLE_NUMBER.test(text) || DATE_LIKE.test(text)))) return;
            if (/\d[\-\/:.,]$/.test(V.slice(Math.max(0, a - 2), a)) || /^[\-\/:.,]\d/.test(V.slice(b, b + 2))) return;
          }
          span(a, b);
        });
      }
    }
    if (idx.addresses.size && V.includes('+') && V.includes('@')) plusAddresses(V, idx, span);
    if (idx.phones.size && /\d/.test(V)) {
      DIGIT_RUN.lastIndex = 0;
      let run;
      while ((run = DIGIT_RUN.exec(V))) {
        const groups = []; const g = /\d+/g; let x;
        while ((x = g.exec(run[0]))) groups.push([run.index + x.index, run.index + x.index + x[0].length, x[0]]);
        for (let i = 0; i < groups.length; i++) {
          let digits = '';
          for (let j = i; j < groups.length && j - i < MAX_PHONE_GROUPS; j++) {
            digits += groups[j][2];
            const all = i === 0 && j === groups.length - 1;
            // A piece of a longer run (a part of a date, a decimal) must be long enough to be a number of its own.
            if (!all && digits.length < 7) continue;
            if (isPhone(digits, idx)) {
              // Not a date ("2026-12-20" is the tail of 052-026-1220) and not a number attached to a time ("10:20").
              const from = groups[i][0]; const to = groups[j][1];
              if (isDayText(V.slice(from, to)) || /\d:$/.test(V.slice(Math.max(0, from - 2), from)) || /^:\d/.test(V.slice(to, to + 2))) continue;
              const w = widenPhone(V, from, to); span(w[0], w[1]);
            }
          }
        }
        // Numbers written together with nothing between them ("05012345670539998877"): a group that is covered end to end by
        // stored numbers is hidden whole.
        groups.forEach(([from, , text]) => {
          // (not a number attached to a time, "10:20261220", as above)
          if (/\d:$/.test(V.slice(Math.max(0, from - 2), from)) || /^:\d/.test(V.slice(from + text.length, from + text.length + 2))) return;
          if (text.length >= 8 && text.length <= MAX_GLUED_GROUP) glued(text, from, idx, span);
        });
      }
    }
  }

  // Is this run of digits a stored number (with or without a country code and the leading zero)?
  function isPhone(digits, idx) {
    const national = digits.replace(/^0+/, '');
    return idx.phones.has(digits) || idx.phones.has(national) || eachPhoneKey(digits, (t) => idx.tails.has(t));
  }

  function glued(text, from, idx, span) {
    const len = text.length;
    const ends = [];
    for (let s = 0; s < len; s++) {
      for (let L = MIN_CONTACT_LENGTH; L <= 16 && s + L <= len; L++) {
        if (isPhone(text.substr(s, L), idx)) (ends[s] || (ends[s] = [])).push(s + L);
      }
    }
    const reach = new Int32Array(len + 1).fill(-1);
    reach[0] = 0;
    for (let s = 0; s < len; s++) {
      if (reach[s] < 0 || !ends[s]) continue;
      ends[s].forEach((e) => { if (reach[e] < 0) reach[e] = s; });
    }
    if (reach[len] < 0) return;
    for (let e = len; e > 0; e = reach[e]) span(from + reach[e], from + e);
  }

  // Do the tags (as text) close what they open, among themselves? A void tag (a line break, an image) opens nothing.
  const VOID_TAGS = new Set(['br', 'hr', 'img', 'col', 'wbr']);
  function balancedTags(texts) {
    const stack = [];
    for (const t of texts) {
      if (t.startsWith('<!--')) continue;
      const m = /^<\s*(\/)?\s*([a-zA-Z0-9]+)/.exec(t);
      if (!m) return false;
      const name = m[2].toLowerCase();
      if (VOID_TAGS.has(name) || /\/\s*>$/.test(t)) continue;
      if (!m[1]) stack.push(name);
      else if (stack.pop() !== name) return false;
    }
    return stack.length === 0;
  }

  /* Where a range stands among the tags, so that nothing is cut inside one and none is left half. A range inside one tag (an address
     in an attribute) is replaced there, the tag stays. A range that starts or ends inside a tag takes the whole tag with it, and the
     tag goes. Tags that lie wholly inside a range go too when they close what they open among themselves ("alice@<b>lab</b>.org"
     is "[hidden]"); when they do not ("<b>EMP-</b>77123"), they stay and each piece of text between them is hidden on its own, so
     the markup is as balanced as it was: "<b>[hidden]</b>[hidden]". */
  function replaceRanges(s, ranges) {
    const tags = s.indexOf('<') !== -1 ? tagSpans(s) : [];
    const consumed = new Set();
    const wide = ranges.map(([a0, b0]) => {
      let a = a0; let b = b0;
      for (let again = true; again;) {
        again = false;
        for (let t = 0; t < tags.length; t++) {
          const [ts, te] = tags[t];
          if (te <= a || ts >= b || consumed.has(ts)) continue;
          if ((ts >= a && te <= b) || (ts <= a && b <= te && a0 === a && b0 === b)) continue;   // wholly inside the range, or the range wholly inside it
          consumed.add(ts); a = Math.min(a, ts); b = Math.max(b, te); again = true;
        }
      }
      return [a, b];
    });
    wide.sort((p, q) => p[0] - q[0] || q[1] - p[1]);
    const merged = [];
    wide.forEach(([a, b]) => {
      const last = merged[merged.length - 1];
      if (last && a <= last[1]) last[1] = Math.max(last[1], b); else merged.push([a, b]);
    });
    let out = ''; let at = 0; let ti = 0;
    merged.forEach(([a, b]) => {
      out += s.slice(at, a);
      while (ti < tags.length && tags[ti][1] <= a) ti += 1;
      const inside = [];
      for (let t = ti; t < tags.length && tags[t][0] < b; t++) {
        const [ts, te] = tags[t];
        if (ts >= a && te <= b && !consumed.has(ts)) inside.push([ts, te]);
      }
      if (inside.length && !balancedTags(inside.map(([ts, te]) => s.slice(ts, te)))) {
        let cursor = a;
        inside.forEach(([ts, te]) => {
          if (ts > cursor) out += HIDDEN_MARK;
          out += s.slice(ts, te);
          cursor = te;
        });
        if (b > cursor) out += HIDDEN_MARK;
      } else {
        out += HIDDEN_MARK;
      }
      at = b;
    });
    return out + s.slice(at);
  }

  // Replaces every contact value in one string. Spans are collected first and merged, so overlapping finds
  // (an ORCID iD that is also a digit run) become one mark. Cached per request.
  function scrubString(s, idx, cache) {
    if (s.length < MIN_CONTACT_LENGTH) return s;
    if (cache.has(s)) return cache.get(s);
    // A string that IS a calendar day or a time is never a contact value (a date can spell the tail of a number); it is left as it is.
    if (isDayOrTime(s)) { cache.set(s, s); return s; }
    const ranges = [];
    if (/"\s*:\s*"/.test(s) && /"(?:email|mobile|phone|work_?id|orcid|other_?id)"/i.test(s)) {
      JSON_KEY_VALUE.lastIndex = 0;
      let m;
      while ((m = JSON_KEY_VALUE.exec(s))) if (m[2].length) ranges.push([m.index + m[1].length, m.index + m[1].length + m[2].length]);
    }
    if (!idx.empty) {
      matchView(makeView(s, false, true), idx, ranges);
      if (s.indexOf('<') !== -1) matchView(makeView(s, true, true), idx, ranges);
    }
    const out = ranges.length ? replaceRanges(s, ranges) : s;
    cache.set(s, out);
    return out;
  }

  /* ---- what the assistant is told ----
     While contact details are hidden, the assistant's copy of a result is CONSTRUCTED, not filtered. Hiding a stored value
     by value inside text that also holds the caller's own words is an oracle by construction (a right guess reads "[hidden]",
     a wrong one does not), however the caller's words are marked, cut up or disguised. So nothing the caller sent is ever
     written back, in any form, and the pieces are these:
       - a refusal or a question: its `code`, a `field` that is the schema's own name (never a key the caller made up), and ONE
         FIXED SENTENCE for the code (the tables below); a command may give wording of its own for the assistant
         (`assistant: { message }`), which must hold no request text and may hold stored text (a list of allowed values), and
         is hidden by value like any stored text;
       - the success message of a change: a fixed sentence made from the command's title;
       - the data of a change (and of a lookup that works its answer out from what it was sent, `fromRequest`): numbers,
         true and false, null, dates and times, ids, and a few words fixed in code (`outcome`); every other text is left out,
         not masked. The command may name the data keys whose text comes from stored records only (`assistantKeep`);
         that text is hidden by value;
       - the data of a lookup: stored text, hidden by key and by value, with nothing that repeats the request.
     The person reads the full wording (Commands.forPerson); the assistant reads a lookup for what was stored. */

  const SAYS = {
    'admin-required': 'That needs Admin Mode. It works only if the person has allowed admin requests in the app\u2019s Settings and Admin Mode is on, and even then the person must allow each change.',
    'already-archived': 'That is already archived.',
    'already-cancelled': 'That is already cancelled.',
    'already-linked': 'That is already assigned.',
    'already-member': 'That person is already on the team.',
    'already-on-list': 'That term is already on the list.',
    'already-retired': 'That is already retired.',
    'approval-unavailable': 'This change needs a person to confirm it in the app, and nobody can be asked right now.',
    'cancelled-locked': 'That is cancelled, so its money, times and lab cannot change until it is reinstated.',
    'conflict': 'That time clashes with an existing booking. Use bookings.conflicts to see what is booked.',
    'declined': 'Not done: the person was asked to confirm this change and did not.',
    'duplicate': 'A value is listed more than once.',
    'duplicate-code': 'That project code is already in use.',
    'end-before-start': 'The end date is before the start date.',
    'expiry-before-training': 'The expiry is before the training date.',
    'identifier-required': 'A person needs at least one identifier.',
    'invalid-date': 'A date is not a real calendar day written YYYY-MM-DD.',
    'invalid-doi': 'That is not a valid DOI.',
    'invalid-input': 'The input must be plain data and may be nested at most 32 levels deep.',
    'hidden-marker': 'The text you sent contains [hidden]. Leave a field out to keep what is stored, or ask the person to type the detail.',
    'invalid-orcid': 'That is not a valid ORCID iD.',
    'invalid-range': 'The start of the range is after its end.',
    'invalid-repeat': 'The repeat settings are not valid.',
    'invalid-time': 'A time is not written HH:MM in 24 hours.',
    'invalid-time-range': 'The end time must be after the start time.',
    'invalid-type': 'A value has the wrong type for its field.',
    'invalid-url': 'That is not a full web address.',
    'invalid-value': 'That value is not allowed for this field.',
    'invalid-window': 'A staff member\'s billing window must end after it starts.',
    'is-pi': 'That person is the PI of this project.',
    'max-below-min': 'The longest booking is shorter than the shortest.',
    'negative': 'An amount cannot be negative.',
    'not-archived': 'That is not archived.',
    'not-cancelled': 'That is not cancelled.',
    'not-found': 'That record was not found.',
    'not-linked': 'That is not assigned.',
    'not-member': 'That person is not on the team.',
    'not-retired': 'That is not retired.',
    'not-staff': 'That person is not facility staff.',
    'not-whole': 'That must be a whole number.',
    'pi-conflict': 'Give an existing person as PI or a new one, not both.',
    'pi-role': 'The PI is set with the PI field, not as a team role.',
    'range-too-long': 'The range is longer than this command allows.',
    'read-only': 'This tab is read-only because the database is open in another tab.',
    'required': 'A required value is missing.',
    'retired': 'That record is retired and cannot be assigned to new work.',
    'self-trainer': 'A person cannot be their own trainer.',
    'staff-required': 'This booking category needs a facility staff member.',
    'stored-time-invalid': 'A time already saved on this booking is not a valid time. Send a start and an end time.',
    'times-incomplete': 'Give both a start and an end time, or neither.',
    'times-required': 'A booking with instruments or facility staff needs a start and an end time.',
    'too-few': 'A list has too few entries.',
    'too-large': 'That is too large for this command.',
    'too-long': 'That text is too long for its field.',
    'too-many': 'A list has too many entries.',
    'too-many-occurrences': 'That repeat would create too many bookings.',
    'too-small': 'A number is below the smallest allowed.',
    'unknown-command': 'There is no command with that name.',
    'unknown-field': 'That field does not exist on this command.',
    'window-incomplete': 'A staff member\'s billing window needs both a start and an end time, or neither.',
    'window-outside-booking': 'A staff member\'s billing window must lie inside the booking.',
    'wrong-project': 'That file belongs to a different project.'
  };
  const SAYS_OTHER = 'That could not be done. The person sees the reason in the app.';

  // A question put to a person: what the assistant is told about it.
  const ASKS = {
    'admin-decision': 'A person has to confirm a decision that needs Admin Mode.',
    'archive': 'A person has to confirm archiving this.',
    'archived-project': 'The project is archived. A person has to confirm adding work to it.',
    'cancel': 'A person has to confirm cancelling this.',
    'choice': 'A person has to confirm the choice made for this field.',
    'delete': 'A person has to confirm deleting this for good.',
    'duplicate-contact': 'A person has to confirm this change.',
    'duplicate-name': 'Another record has the same name. A person has to confirm.',
    'duplicate-project': 'A person has to confirm making a copy of this project.',
    'instrument-unavailable': 'An instrument is under maintenance or down. A person has to confirm booking it.',
    'remove': 'A person has to confirm removing this.',
    'retire': 'A person has to confirm retiring this.'
  };
  const ASKS_OTHER = 'A person has to confirm this change in the app.';
  const CHOICE_SAYS = 'This change needs a choice a person should confirm. Send it again with the field set to one of the options.';

  const SAFE_CODE = /^[a-z][a-z0-9-]{0,59}$/;
  const safeCode = (c) => (typeof c === 'string' && SAFE_CODE.test(c) ? c : 'error');
  const askKey = (code) => (/^choice-/.test(code) ? 'choice' : code);
  const FIXED_WORDS = { outcome: new Set(['deleted', 'retired', 'archived', 'cancelled', 'reinstated', 'restored', 'added']) };
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  /* A field name the caller can be told: the longest part of the path that is the command's own, by its schema. A key the
     caller made up (or a path through one) is cut off at that point, so the name never holds what the caller typed. */
  function safeField(path, schema) {
    let rest = String(path == null ? '' : path); let at = schema; let out = '';
    while (rest && at) {
      const m = /^(?:\.?([A-Za-z_][A-Za-z0-9_]*)|\[(\d{1,4})\])/.exec(rest);
      if (!m) break;
      if (m[1] !== undefined) {
        if (!at.properties || !hasOwn(at.properties, m[1])) break;
        at = at.properties[m[1]]; out += (out ? '.' : '') + m[1];
      } else {
        if (![].concat(at.type || []).includes('array') || !at.items) break;
        at = at.items; out += '[' + m[2] + ']';
      }
      rest = rest.slice(m[0].length);
    }
    return out;
  }

  const DROP = Symbol('dropped');
  const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

  // Is the text at this place one the code wrote (see `assistantFixed` in define)?
  function fixedAt(def, path, v) {
    const fixed = def && def.assistantFixed;
    if (!fixed) return false;
    for (const spec of Object.keys(fixed)) {
      const whole = spec.charAt(0) === '^';
      const at = whole ? spec.slice(1) : spec;
      if (!(whole ? path === at : (path === at || path.endsWith('.' + at)))) continue;
      const allowed = typeof fixed[spec] === 'function' ? fixed[spec]() : fixed[spec];
      if (allowed === true || (Array.isArray(allowed) && allowed.includes(v))) return true;
    }
    return false;
  }
  const stepOf = (path, k) => (path ? path + '.' + k : k);

  // The data of a change, or of a lookup that works its answer out from the request: only what cannot hold a caller's
  // text (see above). `keep` names the keys whose text comes from stored records alone.
  function constructData(v, st, def, depth, key, path) {
    if (typeof v === 'number' || typeof v === 'boolean' || v === null) return v;
    if (typeof v === 'string') {
      if (key === 'field') { const f = safeField(v, def && def.input); return f || DROP; }
      if (hasOwn(FIXED_WORDS, key) && FIXED_WORDS[key].has(v)) return v;
      if (fixedAt(def, path || '', v)) return v;
      if ((DATE_ONLY.test(v) && isCalendarDay(v)) || TIME_RE.test(v)) return v;
      if (def && def.assistantKeep.includes(key)) return scrubString(v, st.idx, st.cache);
      return DROP;
    }
    if (!v || typeof v !== 'object' || depth > 64) return DROP;
    if (Array.isArray(v)) {
      const items = v.map((x) => constructData(x, st, def, depth + 1, key, path)).filter((x) => x !== DROP);
      return v.length && !items.length ? DROP : items;
    }
    const out = {};
    Object.keys(v).forEach((k) => {
      if (contactKey(k)) {
        const x = v[k];
        if (x !== null && x !== undefined && x !== false && !(typeof x === 'string' && x.trim() === '')) out[k] = HIDDEN_MARK;
        else out[k] = x === undefined ? null : x;
        return;
      }
      const x = constructData(v[k], st, def, depth + 1, k, stepOf(path || '', k));
      if (x !== DROP) out[k] = x;
    });
    return out;
  }

  /* A name shown for a person or an instrument (a retired one reads "Name (Retired)"): the stored name is a text of its own and the suffix is
     the code's, so the name alone is looked at. Scrubbed as one string, "Shalev (Retired)" would hide "ShalevRetired" and so tell the
     assistant that a person's Other ID is exactly the name and the word (a word of the answer joined to stored text, the sixth review). */
  const RETIRED_SUFFIX = ' (Retired)';
  function scrubDisplay(v, st) {
    if (v.length > RETIRED_SUFFIX.length && v.endsWith(RETIRED_SUFFIX)) return scrubString(v.slice(0, -RETIRED_SUFFIX.length), st.idx, st.cache) + RETIRED_SUFFIX;
    return scrubString(v, st.idx, st.cache);
  }

  // The data of a lookup: stored records, the five fields hidden by key and every contact value hidden by value.
  function scrubTree(value, st, depth, def, path, key) {
    if (typeof value === 'string') {
      if (fixedAt(def, path || '', value)) return value;
      return key === 'displayName' || key === 'piName' ? scrubDisplay(value, st) : scrubString(value, st.idx, st.cache);
    }
    if (!value || typeof value !== 'object') return value;
    if (depth > 64) return HIDDEN_MARK;
    if (Array.isArray(value)) return value.map((v) => scrubTree(v, st, depth + 1, def, path, key));
    const out = {};
    Object.keys(value).forEach((k) => {
      const v = value[k];
      if (contactKey(k)) {
        const empty = v === null || v === undefined || v === false || (typeof v === 'string' && v.trim() === '');
        out[k] = empty ? v : HIDDEN_MARK;
      } else {
        out[k] = scrubTree(v, st, depth + 1, def, stepOf(path || '', k), k);
      }
    });
    return out;
  }

  /* The ONE sentence a result is introduced by, for every command, lookups included. A lookup's own message ("1 booking shown of 1220") holds
     numbers the assistant steers (the window it asked for, a filter) and can read back as a number in `data.total`: scrubbed by value it
     is an ORACLE, since a count equal to a stored Work ID reads "[hidden]" and a count one off does not, one call a number, no Allow. So the
     assistant's message never comes from the handler: it is built from the command's own title, and the counts, totals and names are in
     `data`, where a number is a JSON number (never scrubbed) and a text is stored text. */
  const sentenceOf = (full, def) => {
    const title = def.title;
    if (def.readOnly) return `${title}: here is the answer.`;
    return full.dryRun ? `${title}: this would be done.` : `${title}: done.`;
  };

  // The fields of a report of hidden characters are the command's own names, or "(unknown field)" for a key the caller made up: the cleaner
  // never reports a made-up key as it was typed (see cleanDeep).
  const reportedFields = (fields) => (Array.isArray(fields) ? fields : []).filter((f) => typeof f === 'string');

  // What an outside caller may be told when contacts are hidden: see "what the assistant is told".
  function forAssistant(full, name, def, st) {
    const out = { ok: full.ok === true, command: def ? name : 'unknown' };
    const lookup = !!def && def.readOnly && !def.fromRequest;
    if (full.ok) {
      let message = def ? sentenceOf(full, def) : '';
      if (full.hiddenCharacters && !lookup) message = (message ? message + ' ' : '') + hiddenSentence(full.hiddenCharacters.count);
      out.message = message;
      if (full.id !== undefined) out.id = full.id;
      if (full.data !== undefined) {
        let source = full.data;
        const omit = def && def.assistantOmit && !lookup && source && typeof source === 'object' ? def.assistantOmit(source) : null;
        if (omit && omit.length) { source = Object.assign({}, source); omit.forEach((k) => { delete source[k]; }); }
        const d = lookup ? scrubTree(source, st, 0, def, '', 'data') : constructData(source, st, def, 0, 'data', '');
        if (d !== DROP) out.data = d;
      }
      if (full.dryRun) out.dryRun = true;
    } else if (full.errors) {
      out.errors = full.errors.map((e) => {
        const note = failNotes.get(e);
        const err = { code: safeCode(e.code), message: note ? noteText(note.message, st) : (hasOwn(SAYS, e.code) ? SAYS[e.code] : SAYS_OTHER) };
        const f = e.field ? safeField(e.field, def && def.input) : '';
        if (f) err.field = f;
        return err;
      });
    } else if (full.choice) {
      const c = full.choice;
      out.choice = { field: safeField(c.field, def && def.input), title: c.title, message: CHOICE_SAYS, options: (c.options || []).map((o) => ({ value: o.value, label: o.label })) };
    } else if (full.confirm) {
      out.confirm = askedOf(full.confirm, null, st);
    }
    if (full.hiddenCharacters) out.hiddenCharacters = { count: full.hiddenCharacters.count, fields: reportedFields(full.hiddenCharacters.fields) };
    if (Array.isArray(full.wouldAsk)) {
      const asks = [];
      full.wouldAsk.forEach((q) => {
        const note = confirmNotes.get(q);
        if (note && note.drop) return;      // a question that exists only because a contact value matched is not mentioned
        asks.push(askedOf(q, note, st));
      });
      if (asks.length) out.wouldAsk = asks;
    }
    return out;
  }

  /* The wording a command gives for the assistant (`assistant: { message }`). A text is hidden by value as ONE string, so a sentence that joins the
     code's own words to a stored text (a list of labs) would let a contact value across the joint hide the stored text and so tell the assistant what
     it is. A command that puts stored text in its wording gives it in PIECES: an array whose strings are the code's own words (given as they are) and
     whose `{ stored: text }` are stored texts, each hidden by value on its own (`pieces` below builds one). */
  function noteText(message, st) {
    if (!Array.isArray(message)) return scrubString(message, st.idx, st.cache);
    return message.map((p) => (typeof p === 'string' ? p : scrubString(String(p && p.stored), st.idx, st.cache))).join('');
  }

  function askedOf(q, note, st) {
    const code = safeCode(q.code);
    const a = { code, title: q.title, message: note && note.message ? noteText(note.message, st) : (hasOwn(ASKS, askKey(code)) ? ASKS[askKey(code)] : ASKS_OTHER), confirmText: q.confirmText };
    if (q.cancelText) a.cancelText = q.cancelText;
    if (q.danger) a.danger = true;
    return a;
  }

  // The question as the person was shown it, for the one place that is allowed to read it: the
  // approval dialog. For a result that was never minimised it is the result itself.
  function forPerson(res) {
    return (res && typeof res === 'object' && personalViews.get(res)) || res;
  }

  /* ---------------- run ---------------- */

  const MAX_TEXT_CHARS = 20000;
  const MAX_LIST_ITEMS = 500;
  // The first string or list in an outside caller's input that is too big, at any depth, or null.
  function tooLarge(v, path) {
    const at = path || 'input';
    if (typeof v === 'string' && v.length > MAX_TEXT_CHARS) {
      return { code: 'too-large', message: `${at} is too long: ${v.length.toLocaleString('en-US')} characters, at most ${MAX_TEXT_CHARS.toLocaleString('en-US')} are accepted. Send less text.`, field: at };
    }
    if (Array.isArray(v)) {
      if (v.length > MAX_LIST_ITEMS) return { code: 'too-large', message: `${at} has too many entries: ${v.length}, at most ${MAX_LIST_ITEMS} are accepted. Send fewer.`, field: at };
      for (let i = 0; i < v.length; i++) { const r = tooLarge(v[i], `${path || ''}[${i}]`); if (r) return r; }
    } else if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) { const r = tooLarge(v[k], path ? `${path}.${k}` : k); if (r) return r; }
    }
    return null;
  }

  /* An input nested deeper than this is refused before anything reads it: real input is two or three
     levels deep (a booking's staff list is the deepest), and a structure thousands of levels down can
     only be meant to exhaust the stack of whatever walks it. The walk here keeps its own list instead
     of calling itself, so it cannot be the thing that overflows. */
  const MAX_DEPTH = 32;
  function nestedTooDeep(v) {
    const stack = [[v, 1]];
    while (stack.length) {
      const [x, depth] = stack.pop();
      if (depth > MAX_DEPTH) return true;
      for (const child of Object.values(x)) if (child && typeof child === 'object') stack.push([child, depth + 1]);
    }
    return false;
  }
  const TOO_DEEP = { code: 'invalid-input', message: `The input is nested too deeply: at most ${MAX_DEPTH} levels are accepted.` };
  const NOT_PLAIN = { code: 'invalid-input', message: 'The input must be plain data' };

  // A private copy of a caller's input, or the refusal that says why there is none. A structure so deep
  // that copying it overflows the stack is "too deep", not a bug.
  function copyInput(name, input) {
    let data;
    try {
      data = input == null ? {} : JSON.parse(JSON.stringify(input));
    } catch (e) {
      return { refused: { ok: false, command: name, errors: [e instanceof RangeError ? TOO_DEEP : NOT_PLAIN] } };
    }
    if (data && typeof data === 'object' && nestedTooDeep(data)) return { refused: { ok: false, command: name, errors: [TOO_DEEP] } };
    return { data };
  }

  const shownKey = (c) => [c.code, c.title, c.message].join('\u0000');

  // The key under which runExternal hands the app's `trusted.inspect` to the run. A symbol nobody else holds: a ctx given to run() (the
  // app's own dialogs) cannot carry one, and neither can anything an outside caller sends.
  const INSPECT = Symbol('inspect');
  const SETTLE = Symbol('settle');
  function normalizeCtx(ctx) {
    const c = ctx || {};
    return {
      actor: c.actor === 'ai' ? 'ai' : 'ui',
      admin: c.admin === true,
      dryRun: c.dryRun === true,
      // Set only by runExternal, from the app's own setting (see "Contact details stay on the computer"):
      // a lookup reads it to leave the contact fields out of what it matches.
      contactsHidden: c.contactsHidden === true,
      // Set only by runExternal while contacts are hidden: what a text would read like to the assistant (the contact
      // values in it replaced). A lookup compares THAT, never the stored text (see "NO ORACLE").
      scrub: typeof c.scrub === 'function' ? c.scrub : null,
      // Set only by runExternal, from the app's own `trusted.inspect`, and believed only for an outside caller's DRY RUN (see execute): a
      // reader that is handed the result while the dry run's changes are still in place, before they are rolled back.
      // (The key is a private symbol, so only runExternalFull and previewAsPerson below can set it: a ctx the app's dialogs build cannot carry one.)
      inspect: c.dryRun === true && typeof c[INSPECT] === 'function' ? c[INSPECT] : null,
      settle: c.dryRun === true && typeof c[INSPECT] === 'function' && typeof c[SETTLE] === 'function' ? c[SETTLE] : null,
      confirmed: Array.isArray(c.confirmed) ? c.confirmed.slice() : [],
      // Set only by runExternal: the exact questions (code + title + message) a person has said
      // yes to. When present it is used instead of `confirmed` — see h.confirm.
      shown: Array.isArray(c.shown) ? c.shown.slice() : null,
      innerLogs: [],      // commands run as steps of this one through h.call, each logged as its own line
      adminUsed: false,   // set by h.admin once Admin Mode let a step through: the person's dialog says "This change needs Admin Mode."
      asked: {},          // how many times each confirmation has been asked in this run
      now: c.now instanceof Date ? c.now : null
    };
  }

  /* Text as it should be COMPARED, never as it is stored: every character that is not drawn removed
     (direction marks, joiners, variation selectors ... exactly the classes the cleaner replaces, kept
     ones included: a name pasted from a right-to-left document can carry one), Unicode-normalised,
     trimmed and lower-cased by JavaScript, which — unlike SQLite's LOWER() and LIKE — folds É, Ö, Ł and
     every other non-ASCII capital. Anything that asks "is this the same name?" or "does this
     name contain that text?" must compare fold(a) with fold(b). A record stored before ruling H1
     may still hold a soft hyphen or a zero-width space, which new input no longer can (it is
     dropped on the way in), so those are removed here too and old and new text still compare equal. */
  const IGNORABLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;
  function fold(v) {
    // Every character that is not drawn goes first (variation selectors, joiners, the Mongolian
    // selectors, ...), so a hidden one can never make two names differ; then the text is normalised.
    return String(v == null ? '' : v).replace(IGNORABLE, '').normalize('NFC').trim().toLowerCase();
  }

  /* fold(), and also without the "_" that the cleaner puts where a hidden character was. Used where
     the question is "is this the same name or identifier?" (a duplicate check, a lookup): text
     pasted from a right-to-left document arrives as "_דנה לוי_", and must still be the same name
     as the "דנה לוי" already on record. A name that really has an underscore still matches
     itself; the cost is only that two values differing by underscores alone count as the same,
     which at worst asks one extra question. */
  function foldLoose(v) {
    return fold(v).replace(/_+/g, '');
  }

  // Does the text hold a character that is not drawn (so two names can look the same and not be)?
  const hasHidden = (v) => ANY_HIDDEN.test(String(v == null ? '' : v));

  /* An ORCID iD as it is stored: 16 characters, 15 digits and a final digit or X, written with
     dashes in fours (0000-0002-1825-0097). Accepted with or without dashes, with spaces between
     the groups ("0000 0002 1825 0097"), with an "ORCID:" label in front, and with the
     https://orcid.org/ address in front (and a slash after it), in either case. Returns null for
     anything else. The check digit is not verified. Shared by the people commands (which store it)
     and the people lookup (which searches by it), so it lives here. */
  function normalizeOrcid(v) {
    const t = String(v == null ? '' : v).trim()
      .replace(/^orcid(?:\s+id)?\s*:\s*/i, '')
      .replace(/^(?:https?:\/\/)?(?:www\.)?orcid\.org\//i, '')
      .replace(/\/+$/, '')
      .replace(/[\s\-\u2010-\u2015\u2212]+/g, '');
    if (!/^[0-9]{15}[0-9Xx]$/.test(t)) return null;
    const u = t.toUpperCase();
    return `${u.slice(0, 4)}-${u.slice(4, 8)}-${u.slice(8, 12)}-${u.slice(12)}`;
  }

  /* The labs / groups the facility knows: every lab a person belongs to, plus every lab on the
     facility's own Lab / Group list that nobody has been assigned to yet. This is exactly the
     list the app's Lab / Group pickers offer (orgNames in app.js) — one definition, so the list a
     lookup reports and the list a booking accepts cannot differ. */
  function knownLabs() {
    const DB = global.DB;
    const fromPeople = DB.rows("SELECT DISTINCT organization AS v FROM people WHERE organization IS NOT NULL AND TRIM(organization) != '' ORDER BY organization").map((r) => r.v);
    const seen = new Set(fromPeople.map((v) => v.toLowerCase()));
    const out = fromPeople.slice();
    DB.vocabList('ORG').forEach((v) => { if (v !== 'Other' && !seen.has(v.toLowerCase())) { seen.add(v.toLowerCase()); out.push(v); } });
    return out.sort((x, y) => x.localeCompare(y));
  }

  /* After a text transform (h.line, h.clean): `before` is what went in, `after` what came out.
     The input was already cleaned, so a transform that only removes whitespace and line breaks
     cannot make a hidden character. This checks that instead of assuming it: a flagged character
     in the result that the value it came from did not hold (two lone surrogate halves a line
     break had separated, joined into a tag character by removing it) is cleaned and counted. A
     stored value that already held such characters (an older record) is left alone — only what
     the transform MADE counts. */
  function settle(ctx, before, after, field) {
    if (!ctx.derived || !ANY_HIDDEN.test(after)) return after;
    const now = [];
    const person = ctx.actor === 'ui';
    const cleaned = cleanHidden(after, false, now, false, person);
    const was = [];
    cleanHidden(String(before == null ? '' : before), false, was, false, person);
    const had = new Set(was);
    // More of them than there were, or one of a kind the value did not hold.
    const made = Math.max(cleaned.count - was.length, now.filter((c) => !had.has(c)).length);
    if (made <= 0) return after;
    tallyAdd(ctx.derived, field || DERIVED_FIELD, made);
    return cleaned.text;
  }

  function makeHelpers(input, ctx, now) {
    const DB = global.DB;
    // `opts.assistant: { message }`: wording for an assistant whose contacts are hidden, in place of the fixed sentence for the
    // code. It must hold nothing the caller sent (a list of allowed values is fine: that is stored, and is hidden by value).
    const stop = (code, message, field, opts) => {
      const err = { code, message };
      if (field) err.field = field;
      if (opts && opts.assistant) failNotes.set(err, opts.assistant);
      throw new Stop('errors', [err]);
    };

    const h = {
      ctx,
      now: () => new Date(now.getTime()),
      today: () => global.UI.ymd(now),
      lastId: () => {
        const r = DB.row('SELECT last_insert_rowid() AS id');
        return r ? r.id : null;
      },
      // Trimmed text; null and undefined become ''. What every dialog does to a text field. A
      // vertical tab or form feed (PowerPoint's soft break, a PDF page break) is a line break here.
      // `field` names it for a flag, only if the transform turns out to have built a hidden character.
      clean: (v, field) => settle(ctx, v, String(v == null ? '' : v).replace(/[\u000B\u000C]/g, '\n').trim(), field),
      // The same for a field the dialog shows as a single-line box: a line break cannot be typed
      // into one, so a caller's value has its line breaks (and the Unicode line and paragraph
      // separators) removed before trimming, and a vertical tab or form feed becomes a space.
      line: (v, field) => settle(ctx, v, String(v == null ? '' : v).replace(/[\r\n\u2028\u2029]+/g, '').replace(/[\u000B\u000C]+/g, ' ').trim(), field),
      // Text a handler BUILDS from what it was given (the booking note is sanitised as HTML, which
      // turns "&#x202E;" into a real direction override): cleaned and counted exactly as the input
      // was, so the count, the result's `hiddenCharacters` and the flag include it.
      cleanText: (v, field, opts) => {
        const r = cleanHidden(String(v == null ? '' : v), false, null, !!(opts && opts.html), ctx.actor === 'ui');
        if (r.count) tallyAdd(ctx.derived, field || DERIVED_FIELD, r.count);
        return r.text;
      },

      fail: stop,

      // The text as the assistant would be shown it. For anyone else it is the text itself. A lookup's text search and
      // text comparison use this, so what they find is what the assistant could already read (owner's ruling D1).
      // A contact value already replaced reads as a private character no query can hold, so that no search or comparison can
      // match the marker itself ("[hidden]" finds nothing).
      shown: (v) => (ctx.scrub && typeof v === 'string' ? ctx.scrub(v).split(HIDDEN_MARK).join('\u0001') : v),

      /* The order of a list of stored texts (or of rows sorted by one). The database and localeCompare rank the STORED text, and while the
         assistant's contacts are hidden that text can hold a contact value that reads "[hidden]" to it: two names differing only inside
         such a value would come back in the order of the value, which tells the assistant how a hidden value ranks. So, for an assistant
         whose contacts are hidden (and only then: for everyone else the rows come back as they were, the same array), the rows are sorted by
         the text the assistant is SHOWN, in this order and no other (third review of 1.16.1: every earlier rule left a tie to the stored
         order, and two names that read the same but for a capital were ordered by the value that was hidden in them):
           1. the shown text(s) compared with capitals folded (A-Z only, as the database does);
           2. the shown text(s) compared exactly, code unit by code unit, so "Zab [hidden]" always comes before "zab [hidden]";
           3. `more(row)`, the OTHER things the row shows (a lab's discount percent and tier), each as the assistant reads it;
           4. the id, when the caller has one;
           5. the place the row was in, ONLY where the whole shown row is identical: then there is nothing in the answer the order could say.
         `key(row)` is the text(s) a row is sorted by, `id(row)` its id (optional), `more(row)` the other shown values (optional; a number, a
         text, null or an array of them). */
      byShown: (rows, key, id, more) => {
        if (!ctx.contactsHidden) return rows;
        const lower = (t) => String(t == null ? '' : t).replace(/[A-Z]/g, (c) => c.toLowerCase());
        const shownText = (t) => { const x = h.shown(t); return String(x == null ? '' : x); };
        const cmp = (a, b) => {
          if (a === b) return 0;
          if (a == null) return -1;
          if (b == null) return 1;
          if (typeof a !== typeof b) return typeof a < typeof b ? -1 : 1;
          return a < b ? -1 : 1;
        };
        const keyed = rows.map((r, i) => {
          const texts = [].concat(key(r)).map(shownText);
          const rest = more ? [].concat(more(r)).map((x) => (typeof x === 'string' ? shownText(x) : x)) : [];
          return { r, i, lower: texts.map(lower), exact: texts, rest, id: id ? id(r) : 0 };
        });
        const along = (a, b, field) => {
          for (let j = 0; j < a[field].length; j++) { const c = cmp(a[field][j], b[field][j]); if (c) return c; }
          return 0;
        };
        keyed.sort((a, b) => along(a, b, 'lower') || along(a, b, 'exact') || along(a, b, 'rest') || cmp(a.id, b.id) || a.i - b.i);
        return keyed.map((x) => x.r);
      },

      /* The terms of a managed list (DB.vocabList) in the order an assistant whose contacts are hidden may be told them: the built-in terms in
         the order the code wrote them, then the facility's own terms (stored text) in order of what is shown. Everyone else gets `terms`. */
      vocabOrder: (category, terms) => {
        if (!ctx.contactsHidden) return terms;
        const built = (global.CONST && global.CONST[category]) || [];
        return terms.filter((t) => built.includes(t)).concat(h.byShown(terms.filter((t) => !built.includes(t)), (t) => t));
      },

      // One yes answers one question. If a command asks two different things under the same
      // code — a namesake project title, then a namesake for the new PI it creates — the second
      // is asked in its turn: the Nth question with a code needs that code confirmed N times.
      // The tally lives on ctx, so a step run through h.call counts against the same answers.
      confirm(code, opts) {
        const o = opts || {};
        const c = { code, title: o.title || 'Please Confirm', message: o.message || '', confirmText: o.confirmText || 'Confirm' };
        if (o.cancelText) c.cancelText = o.cancelText;
        if (o.danger) c.danger = true;
        // A question that exists, or says what it says, only because a contact detail matched: what an
        // assistant whose contacts are hidden may be told instead is `assistant: { drop: true }` (the
        // question is left out) or `assistant: { message }` (the same question, worded without the reason).
        // Kept beside the question, not in it, so the shape every caller reads is unchanged.
        if (o.assistant) confirmNotes.set(c, o.assistant);
        // For an outside caller (runExternal) a yes is bound to the exact question the person
        // read — code, title and message — not to the code alone. If the record changed while
        // they were deciding (the charge they agreed to waive is now larger), the question is no
        // longer the one they answered, and it is asked again.
        const key = ctx.shown ? shownKey(c) : code;
        const given = ctx.shown || ctx.confirmed;
        ctx.asked[key] = (ctx.asked[key] || 0) + 1;
        if (given.filter((x) => x === key).length >= ctx.asked[key]) return;
        throw new Stop('confirm', c);
      },

      choice(field, opts) {
        const given = input[field];
        const o = opts || {};
        const options = o.options || [];
        if (given != null && given !== '') {
          const picked = options.find((op) => op.value === given);
          if (!picked) {
            stop('invalid-value', `${field} must be one of: ${options.map((op) => op.value).join(', ')}`, field,
              { assistant: { message: `That choice must be one of: ${options.map((op) => op.value).join(', ')}.` } });
          }
          // A choice is a decision reserved for a person (keep a charge or waive it). In the app
          // the person made it by pressing a button. An outside caller can only have filled the
          // field in itself — so its answer is put to a person before anything is written.
          if (ctx.actor === 'ai') {
            h.confirm(`choice-${field}-${given}`, {
              title: o.title || 'Please Confirm',
              message: `${o.message || ''} The assistant chose: ${picked.label || given}.`.trim(),
              confirmText: picked.label || 'Confirm'
            });
          }
          return given;
        }
        throw new Stop('choice', { field, title: o.title || 'Please Choose', message: o.message || '', options });
      },

      // Admin Mode gates the facility's side — people, instruments, grants, service entries,
      // creating and archiving projects — and every billing decision (a manual discount, revoking
      // a lab's discount, waiving a charge). The caller's ctx says whether it is on; a command
      // never reads browser storage itself.
      admin(message, opts) {
        const text = message || 'Only Admin Mode can do this';
        if (!ctx.admin) stop('admin-required', text);
        ctx.adminUsed = true;
        // In the app, the person who switched Admin Mode on is the one pressing the button. An
        // outside caller is not that person: Admin Mode being on must not let an assistant give
        // a discount or lower a charge unseen, so each such decision is put to a person.
        // `coveredByChoice: field` — this same run puts that field's choice to a person, and the
        // question already says what the assistant chose, so asking twice would be noise.
        const covered = opts && opts.coveredByChoice && input[opts.coveredByChoice] != null && input[opts.coveredByChoice] !== '';
        if (ctx.actor === 'ai' && !covered) {
          h.confirm('admin-decision', {
            title: 'Admin Mode Decision',
            message: `The assistant is asking for a change that needs Admin Mode. ${text}. Allow it?`,
            confirmText: 'Allow'
          });
        }
      },

      // The stored record, or a refusal. `table` is always a literal written by the command, never
      // caller input, so interpolating it is safe; the id is bound.
      need(table, id, label, field) {
        const r = DB.row(`SELECT * FROM ${table} WHERE id=?`, [id]);
        if (!r) stop('not-found', `${label} ${id} was not found`, field || 'id');
        return r;
      },

      // A value from a managed list (Position / Role, statuses, …). Allowed: blank, a term on the
      // list right now, or — when editing — the value the record already holds, which may predate
      // the list (the same allowance vocabField makes so re-saving a form cannot blank a field).
      // "Other" is the list's "add a new term" escape hatch in the form, never a storable value.
      vocab(category, value, opts) {
        const terms = DB.vocabList(category).filter((t) => t !== 'Other');
        return h.oneOf(value, terms, Object.assign({ label: category, said: h.vocabOrder(category, terms) }, opts));
      },

      // The same rule for a fixed list that is not a managed vocabulary (a status enum, a cost
      // unit). `allowBlank: false` makes blank a refusal instead of "not given".
      oneOf(value, allowed, opts) {
        const o = opts || {};
        if (value === '' || value == null) {
          if (o.allowBlank === false) stop('required', `${o.label || o.field} is required`, o.field);
          return '';
        }
        // The stored value is compared trimmed, because a caller's value arrives trimmed while an
        // old record may hold 'Visiting ' — and that record must stay editable. What is returned
        // is the stored value untouched, so re-saving cannot alter it.
        if (o.current != null && (value === o.current || value === String(o.current).trim())) return o.current;
        if (allowed.includes(value)) return value;
        // `leaveOut`: a term that is on the list but that this command refuses on its own (a role only the project's PI field gives) is not
        // offered in the refusal, for anyone.
        const offered = o.leaveOut ? allowed.filter((t) => !o.leaveOut.includes(t)) : allowed;
        const said = o.leaveOut && o.said ? o.said.filter((t) => !o.leaveOut.includes(t)) : (o.said || allowed);
        return stop('invalid-value', `"${value}" is not on the ${o.label || o.field} list. Choose one of: ${offered.join(', ')}`, o.field,
          { assistant: { message: pieces('That value is not on the list for this field. Choose one of: ', said, '.') } });
      },

      /* "Selectable = not retired OR already selected here" (CLAUDE.md, "History is preserved").
         The dialogs enforce this by what a picker offers; a caller sending ids skips the picker, so
         the rule is enforced here. `ids` is the complete list the record should end up with;
         `current` is the list it holds now. An id already on the record is always accepted — a
         retired attendee must survive an edit of something else — while a new id must exist, must
         not be retired, and (with `staff: true`) must be facility staff.
           table  'people' | 'instruments' | 'grants'
           opts   { field, label, current: [ids], staff: boolean }
         Returns the stored rows in the order given. */
      assignable(table, ids, opts) {
        const o = opts || {};
        const current = new Set(o.current || []);
        const list = ids || [];
        return list.map((id, i) => {
          const field = o.field ? (o.single ? o.field : `${o.field}[${i}]`) : undefined;
          const r = h.need(table, id, o.label || 'Record', field);
          if (current.has(id)) return r;
          const name = r.name || r.title || `${o.label || 'Record'} ${id}`;
          if (r.is_retired) stop('retired', `${name} is retired and cannot be assigned to new work`, field);
          if (o.staff && !r.is_staff) stop('not-staff', `${name} is not facility staff`, field);
          return r;
        });
      },
      // The same rule for a single optional id (a PI, a grant, a trainer). null means "none".
      assignableOne(table, id, opts) {
        if (id == null) return null;
        const o = opts || {};
        return h.assignable(table, [id], Object.assign({}, o, { single: true, current: o.current != null ? [o.current] : [] }))[0];
      },

      /* Run another command as a step of this one, inside the same transaction — for a save that
         is really two (New Project with a brand-new PI: add the person, then the project). The
         inner command's input is checked against its own schema and every one of its rules
         applies; if it refuses or needs a confirmation, the outer command stops with that. Both
         are written to change_log: the step under the record it made, then the outer command.
         The outer command should return `logInput` — its input with the step's part replaced by
         the id it produced — so that what was typed for the step is recorded once, on the step. */
      call(otherName, otherInput) {
        const other = registry[otherName];
        if (!other) throw new Error('Commands: h.call — there is no command named "' + otherName + '"');
        const errors = checkInput(otherInput, other.input);
        if (errors.length) throw new Stop('errors', errors);
        const out = other.run(otherInput, makeHelpers(otherInput, ctx, now)) || {};
        // Logged as its own line, under its own record — so that when the person it created is
        // later deleted for good, what was typed about them is blanked like any other line of theirs.
        ctx.innerLogs.push({ def: other, input: otherInput, out });
        return out;
      },

      /* New work on an archived project needs a person's yes first. An archived project is closed:
         it is off the dashboard and its overdue feeds, so something added to it is easy to lose.
         `current` is the project the record is already on — editing a record that already belongs
         to an archived project does not ask, only adding to one or moving onto one does. */
      project(id, opts) {
        const o = opts || {};
        const p = h.need('projects', id, 'Project', o.field || 'projectId');
        if (p.is_archived && id !== o.current) {
          h.confirm('archived-project', {
            title: 'Project Archived',
            message: `"${p.title}" is archived. Add this to it anyway?`,
            confirmText: 'Add Anyway'
          });
        }
        return p;
      },

      /* A second record with the same name is usually a mistake — and the mistake an outside
         caller is most likely to make — but two people really can share a name, so this asks
         rather than refuses. Case and surrounding spaces are ignored.
           opts { label: 'person', exceptId, where: 'project_id=?', params: [..] } */
      distinctName(table, column, value, opts) {
        const o = opts || {};
        // Compared in JavaScript, not with SQL LOWER(): SQLite only folds A–Z, so 'Émilie' and
        // 'émilie' would pass as two different names and the namesake would go unnoticed.
        let sql = `SELECT id, ${column} AS v FROM ${table} WHERE 1=1`;
        const params = [];
        if (o.exceptId != null) { sql += ' AND id <> ?'; params.push(o.exceptId); }
        if (o.where) { sql += ` AND ${o.where}`; (o.params || []).forEach((x) => params.push(x)); }
        const wanted = foldLoose(value);
        // The question quotes the EXISTING record's spelling (the first match), so the person sees
        // what they are about to duplicate, not what they typed.
        const existing = DB.rows(sql, params).find((r) => foldLoose(r.v) === wanted);
        if (existing) {
          // A namesake whose name holds a contact value would tell a caller whose contacts are hidden that its guess of that
          // value was right (the question exists, or it does not): such a question is the person's alone.
          const holds = ctx.scrub && ctx.scrub(String(existing.v)) !== String(existing.v);
          h.confirm('duplicate-name', {
            title: 'Duplicate Name',
            message: `There is already ${/^[aeiou]/i.test(o.label || 'record') ? 'an' : 'a'} ${o.label || 'record'} named "${String(existing.v).trim()}". Continue anyway?`,
            confirmText: 'Continue',
            assistant: holds ? { drop: true } : undefined
          });
        }
      },

      // The labs the facility knows — see knownLabs below.
      labs: knownLabs
    };
    return h;
  }

  const READ_ONLY_TAB = 'This tab is read-only because the database is open in another tab.';

  /* The in-app entry point. `ctx` is TRUSTED: it says who is acting, whether Admin Mode is on,
     which confirmations a person has already given, and what time it is. The app's own dialogs
     build it (runCommand in app.js). Nothing that originates outside the app — an AI's tool call
     in particular — may ever be passed here as ctx; that is what runExternal below is for. */
  function run(name, input, ctx) {
    return runCore(name, input, ctx, null);
  }

  /* run() and runExternal() share this. `shared` is null for a plain run(): this call cleans the
     input, runs, and records any flag itself. runExternal asks the person questions between runs
     of the same request, so it cleans ONCE and records ONCE, and hands each run the same
     { found, where } (`found` is the tally, `where` is filled in with the record the command
     reached) so none of them cleans again or flags again. */
  function runCore(name, input, ctx, shared) {
    const def = registry[name];
    if (!def) {
      return { ok: false, command: name, errors: [{ code: 'unknown-command', message: `There is no command named "${name}"` }] };
    }
    // A private copy: a handler cannot alter the caller's object, the log records what was sent,
    // and anything that is not plain data (a circular structure, a BigInt) is refused here
    // instead of surfacing later as a raw TypeError.
    let data;
    if (shared) {
      data = input;      // already a private, cleaned copy: runExternal made it
    } else {
      const copy = copyInput(name, input);
      if (copy.refused) return copy.refused;
      data = copy.data;
    }
    const c = normalizeCtx(ctx);
    const now = c.now || new Date();

    // An outside caller's input is bounded, and the bound is applied BEFORE anything scans the text: a
    // list of 500 texts of 20,000 characters is the most the cleaner is ever handed (see tooLarge).
    if (!shared && c.actor === 'ai') {
      const big = tooLarge(data, '');
      if (big) return { ok: false, command: name, errors: [big] };
    }
    // Hidden characters are replaced before anything reads the input — the schema's own length and
    // required checks included — so what is checked is what would be stored.
    const found = shared ? shared.found : cleanInput(def, data, c);
    const where = shared ? shared.where : { entity: '', id: null };
    // What the handler itself finds in text it builds or transforms (h.cleanText, h.line, h.clean)
    // is tallied here, fresh for every run, and added to what the input held.
    c.derived = new Map();
    if (shared) shared.derived = c.derived;
    // The record a flag names is the one the input's `id` points at — for a command that HAS an `id` field.
    // A create that carries a stray `id` is refused for it, and must not pin the flag on someone's record 7.
    if (data && typeof data === 'object' && Number.isInteger(data.id) && def.input.properties
      && Object.prototype.hasOwnProperty.call(def.input.properties, 'id')) where.id = data.id;
    // A save that is only the second half of one the person already confirmed (the first half was
    // flagged) is not flagged again; runExternal records its request once itself.
    const record = !shared && !(c.confirmed.length > 0);
    // A lookup is cleaned, never flagged or annotated.
    const report = () => (def.readOnly ? null : summarize(found, c.derived));
    try {
      return annotate(execute(def, name, data, c, now, where), report());
    } finally {
      if (record) recordFlags(def, c, report(), where, now);
    }
  }


  /* The text an assistant is shown in place of a contact detail ("[hidden]") is not a detail: sent back inside a change it would be STORED, and the
     real value lost (review of 1.16.0, S1). While contacts are hidden, an outside caller's change whose request holds that text in ANY string is
     refused `hidden-marker`, a dry run included, before any question. It is judged by the REQUEST ALONE, as it arrived (never by what is stored, which
     would tell a caller whether a guess is right). What is refused is the form the assistant is actually shown, SQUARE brackets round the word, and
     its trivial disguises: any capitals; blanks inside the brackets; a backslash before a bracket (the Markdown-escaped form \[hidden\]); every invisible character (\p{Cf}, default-ignorable, control and private-use
     characters, the line and paragraph separators, line breaks: a one-line field drops them) and, in a note, a tag or an entity put between the
     letters; width and compatibility forms folded (NFKC: full-width brackets and letters). A note's entities are decoded (numeric ones, the named
     ones for the brackets and for the invisible characters &shy; &ZeroWidthSpace; &zwj; &zwnj; &lrm; &rlm; &NoBreak; &nbsp;) and its tags are cut
     out (a tag whose quoted attribute holds ">" too), so `[hid<b></b>den]` reads "[hidden]" once sanitised. Round, curly and angle brackets, and other
     scripts' brackets, are NOT refused: the assistant is never shown them, "layer 3 (hidden)" is ordinary text. A lookup is not refused: a query that
     names the marker already matches nothing. With contacts shown the marker never appears, so nothing is refused for it here. The tag pattern has no
     choice between two ways to match the same text, so it is linear in the text (a request is bounded, but 500 texts of 20,000 characters is a lot). */
  const MARK_DROP = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Cc}\p{Co}\u2028\u2029]/gu;
  const MARK_RE = /\[\s*hidden\s*\]/u;
  const MARK_ESCAPE = /\\+(?=[[\]])/g;
  const TAG_RE = /<(?:[^<>"']|"[^"]*"|'[^']*')*>/g;
  const ENTITY = {
    lbrack: '[', lsqb: '[', rbrack: ']', rsqb: ']', nbsp: ' ', lpar: '(', rpar: ')', lcub: '{', rcub: '}', lt: '<', gt: '>', quot: '"', amp: '&',
    shy: '\u00ad', zerowidthspace: '\u200b', zwj: '\u200d', zwnj: '\u200c', lrm: '\u200e', rlm: '\u200f', nobreak: '\u2060'
  };
  const decodeEntities = (t) => t
    .replace(/&#x([0-9a-f]{1,6});?/gi, (m, h) => { const n = parseInt(h, 16); return n <= 0x10ffff ? String.fromCodePoint(n) : m; })
    .replace(/&#(\d{1,7});?/g, (m, d) => { const n = Number(d); return n <= 0x10ffff ? String.fromCodePoint(n) : m; })
    .replace(/&([a-z]+);/gi, (m, n) => (hasOwn(ENTITY, n.toLowerCase()) ? ENTITY[n.toLowerCase()] : m));
  function textHoldsMarker(text) {
    // A backslash in front of a bracket is dropped too: a chat window that shows "[hidden]" as Markdown writes it back as \[hidden\].
    const looks = (t) => MARK_RE.test(t.replace(MARK_DROP, '').normalize('NFKC').toLowerCase().replace(MARK_ESCAPE, ''));
    if (looks(text)) return true;
    if (!/[<&]/.test(text)) return false;
    const bare = text.replace(TAG_RE, '');
    return looks(bare) || looks(decodeEntities(bare)) || looks(decodeEntities(text)) || looks(decodeEntities(text).replace(TAG_RE, ''));
  }
  // The path of the first string in `value` that holds the marker, or ''. The depth is bounded before this runs (copyInput).
  function markerPath(value, path) {
    if (typeof value === 'string') return textHoldsMarker(value) ? (path || 'input') : '';
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) { const r = markerPath(value[i], `${path}[${i}]`); if (r) return r; }
      return '';
    }
    if (value && typeof value === 'object') {
      for (const k of Object.keys(value)) { const r = markerPath(value[k], path ? `${path}.${k}` : k); if (r) return r; }
    }
    return '';
  }

  // The first contact field (at the top, or in a new PI) whose value is the text "[hidden]" that stands in for one, as the schema names it.
  const CONTACT_KEYS = ['email', 'mobile', 'workId', 'orcid', 'otherId'];
  function hiddenMarkerField(data) {
    const isMark = (v) => typeof v === 'string' && v.trim().toLowerCase() === HIDDEN_MARK;
    if (!data || typeof data !== 'object') return '';
    for (const k of CONTACT_KEYS) if (isMark(data[k])) return k;
    if (data.newPi && typeof data.newPi === 'object') for (const k of CONTACT_KEYS) if (isMark(data.newPi[k])) return `newPi.${k}`;
    return '';
  }

  /* `trusted.inspect` (the approval dialog's way to read what a change WOULD leave behind). Called for an outside caller's DRY RUN only, from inside
     the preview, after the handler has finished and before the rollback, so a read sees the records as the command left them and anything the
     reader tries to write is rolled back with the rest. Never for a real run, a lookup, a refused command (the handler threw before this line) or a
     person's own run; and only when the APP supplied the function (`trusted.inspect`; nothing in a request can). It is handed a private copy of the
     result, so it cannot alter the answer; if it throws, the command's result is exactly what it was without it and there is no `after`. What it
     returns goes to the person's copy alone (a non-enumerable `after`, reached through Commands.forPerson) and never into the assistant's. */
  function inspectAfter(c, result) {
    if (!c.inspect) return undefined;
    try {
      return c.inspect(JSON.parse(JSON.stringify(result)));
    } catch (_) {
      return undefined;
    }
  }
  /* The second half of `trusted.inspect`, `trusted.settle` (optional). Called once, synchronously, right after the dry run's changes have been rolled back,
     with whatever `inspect` returned: the database is then exactly as it was before the request, which is the one moment the records the change
     touched can be read as they WERE (they cannot be read before the command ran without reading everything, and not during the preview, where
     they are already changed). Same rules: read-only, the app's own function, the dry run of an outside caller only, a throw leaves the result as it
     was and drops the preview, and what it returns goes to the person's copy alone. Being synchronous it cannot be interleaved with anything else
     that writes. "Read-only" is enforced, not asked for: `settle` runs inside its own `DB.preview`, so whatever it writes is rolled back with the rest (and a
     DB.transaction() it opens is refused), whether it returns or throws. */
  function settleAfter(c, partial) {
    if (!c.settle || partial === undefined) return partial;
    try {
      return global.DB.preview(() => c.settle(partial));
    } catch (_) {
      return undefined;
    }
  }

  function execute(def, name, data, c, now, where) {
    const schemaErrors = checkInput(data, def.input);
    if (schemaErrors.length) return { ok: false, command: name, errors: schemaErrors };

    // An outside caller's input is bounded; a dialog's is not (a note can be long).
    if (c.actor === 'ai') {
      const big = tooLarge(data, '');
      if (big) return { ok: false, command: name, errors: [big] };
    }

    // The text an assistant is shown in place of a contact detail is not a contact detail (review of 1.16.0, S1): an assistant sending a whole
    // record back (people.get, then people.update) would store "[hidden]" as someone's email. Refused for an outside caller before any
    // question, a dry run included, and by what the REQUEST holds alone, so it tells nothing about what is stored.
    if (c.actor === 'ai' && !def.readOnly) {
      const marked = hiddenMarkerField(data);
      if (marked) return { ok: false, command: name, errors: [{ code: 'hidden-marker', field: marked, message: SAYS['hidden-marker'] }] };
    }

    // A second tab on the same database may look things up but not change them. Said as a plain
    // refusal here — a dry run included — rather than as an exception from deep inside a write.
    if (!def.readOnly && global.DB.isReadOnly) {
      return { ok: false, command: name, errors: [{ code: 'read-only', message: READ_ONLY_TAB }] };
    }

    const h = makeHelpers(data, c, now);
    const finish = (out) => {
      const res = { ok: true, command: name, message: (out && out.message) || '' };
      if (out && out.id != null) res.id = out.id;
      if (out && out.data !== undefined) res.data = out.data;
      // An outside caller got through a step that needs Admin Mode (owner's ruling A2): the person's approval dialog says so at
      // the top (`Commands.forPerson(result).needsAdmin`). It is not an enumerable key, so it is in no copy, spread or JSON
      // text of the result: the caller is told nothing by it.
      if ((c.actor === 'ai' || c.inspect) && c.adminUsed) Object.defineProperty(res, 'needsAdmin', { value: true, enumerable: false });
      return res;
    };

    let result;
    try {
      if (def.readOnly) {
        // Rolled back whatever it did: "read-only" is enforced, not merely declared.
        global.DB.preview(() => { result = finish(def.run(data, h)); });
        return result;
      }
      if (c.dryRun) {
        // A dry run is the real thing, undone: every check ran, every write was attempted, and
        // DB.preview rolled all of it back. The id is withheld because nothing has it — the next
        // real insert will be handed that same number for a different record.
        let after;
        global.DB.preview(() => {
          result = finish(def.run(data, h) || {});
          after = inspectAfter(c, result);
        });
        after = settleAfter(c, after);
        delete result.id;
        result.dryRun = true;
        // The state the command produced, as the app's own reader saw it (see inspectAfter). Not enumerable, so it is in no copy, spread or JSON
        // text of the result; `Commands.forPerson(result).after` is the one way to it.
        if (after !== undefined) Object.defineProperty(result, 'after', { value: after, enumerable: false });
        return result;
      }
      global.DB.transaction(() => {
        const out = def.run(data, h) || {};
        result = finish(out);
        where.entity = out.entity || where.entity;
        if (out.id != null) where.id = out.id;
        c.innerLogs.forEach((step) => logChange(step.def, step.input, c, step.out, now));
        logChange(def, out.logInput !== undefined ? out.logInput : data, c, out, now);
      });
      return result;
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      if (e.kind === 'errors') return { ok: false, command: name, errors: e.payload };
      if (e.kind === 'confirm') return { ok: false, command: name, confirm: e.payload };
      return { ok: false, command: name, choice: e.payload };
    }
  }

  /* The entry point for a caller OUTSIDE the app — the AI connector. The difference from run() is
     who is believed about what:

       request   comes from the outside caller, and may only say `dryRun`. Anything else in it —
                 actor, admin, confirmed, now — is ignored. An AI cannot declare itself an admin,
                 cannot say a person already agreed, and cannot move the clock to get past a rule
                 that depends on whether a booking has started.
       trusted   comes from the app's own code, never from the caller:
                   admin    true only when the app says so: the person has allowed the assistant to request Admin Mode changes (a Settings
                            switch) AND Admin Mode is on, decided by the bridge for each request (owner's ruling A2). Only the boolean true counts.
                            Even then a gated command asks a person (the "Admin Mode Decision"), and the bridge puts every change to one
                   approve  async (confirm, { command, input }) → true | false. Asks the PERSON,
                            in the app, and resolves to their answer.
                   inspect  (result) → anything. Read-only, for a DRY RUN only: called inside the preview after the
                            handler ran and before the rollback (see inspectAfter); what it returns is
                            `Commands.forPerson(dry).after`, in the person's copy and never the assistant's.
                   settle   (whatInspectReturned) → anything. Optional, same rules, called right after the rollback
                            (see settleAfter): the records are then as they were before the request.

     When a command needs a confirmation, the outside caller is not handed a code to send back —
     it could simply send it. Instead `approve` is awaited, and only a person's yes continues.
     That yes is bound to the exact question they read: if the record changes while they are
     deciding, so that the question would now read differently, it is asked again.
     With no `approve` available the command is refused. A dry run writes nothing, so it walks
     through every confirmation without asking anyone and reports them in `wouldAsk`, which is how
     a caller can show a person exactly what a change would do before asking for it for real.
     A `choice` goes back to the caller: it is an ordinary input field, and the command itself
     refuses a choice the caller is not allowed to make.
     The request is cleaned of hidden characters once, here, and a flag is recorded once for the
     whole request (a real run only), however many questions it took. */
  async function runExternalFull(name, input, request, trusted, hiding) {
    const dryRun = !!request && request.dryRun === true;
    const t = trusted || {};
    // Whether the caller may see contact details. Only the app's own `trusted.contacts` can say yes.
    const hide = t.contacts !== true;
    // One private copy, taken now. Whatever the caller does to its own object afterwards — while
    // a person is still reading the question — cannot change what is run once they answer.
    const copy = copyInput(name, input);
    if (copy.refused) return copy.refused;
    const frozen = copy.data;
    const def = registry[name];
    // The size bound first, so that no text over it is ever scanned (see runCore).
    const big = def ? tooLarge(frozen, '') : null;
    if (big) return { ok: false, command: name, errors: [big] };
    // The text an assistant is shown in place of a contact detail must not come back inside a change (S1): see textHoldsMarker.
    if (def && !def.readOnly && hide) {
      const at = markerPath(frozen, '');
      if (at) return { ok: false, command: name, errors: [{ code: 'hidden-marker', field: at, message: SAYS['hidden-marker'] }] };
    }
    const found = def ? cleanInput(def, frozen, { actor: 'ai' }) : null;
    const shared = { found, where: { entity: '', id: null }, derived: null };
    // What was flagged, with whatever the handler's last run added (see h.cleanText).
    const report = () => (def && !def.readOnly ? summarize(found, shared.derived) : null);
    const now = new Date();
    const ctxFor = () => ({ actor: 'ai', admin: t.admin === true, dryRun, shown, contactsHidden: hide, scrub: hiding ? hiding.scrub : null, [INSPECT]: dryRun && typeof t.inspect === 'function' ? t.inspect : null, [SETTLE]: dryRun && typeof t.settle === 'function' ? t.settle : null });
    const shown = [];       // the exact questions answered yes (see h.confirm)
    const wouldAsk = [];
    try {
      for (let i = 0; i < 20; i++) {
        const res = runCore(name, frozen, ctxFor(), shared);
        if (!res.confirm) {
          if (wouldAsk.length) res.wouldAsk = wouldAsk;
          return res;
        }
        if (dryRun) {
          wouldAsk.push(res.confirm);
        } else {
          if (typeof t.approve !== 'function') {
            return annotate({ ok: false, command: name, errors: [{ code: 'approval-unavailable', message: `"${res.confirm.title}" needs a person's confirmation in the app, and nobody can be asked right now.` }] }, report());
          }
          // The approver gets its own copies: it can read what is being asked, not alter it.
          const yes = await t.approve(JSON.parse(JSON.stringify(res.confirm)), { command: name, input: JSON.parse(JSON.stringify(frozen)) });
          if (yes !== true) {
            return annotate({ ok: false, command: name, errors: [{ code: 'declined', message: `Not done: the person was asked "${res.confirm.title}" and did not confirm.` }] }, report());
          }
        }
        shown.push(shownKey(res.confirm));
      }
      throw new Error('Commands.runExternal: "' + name + '" kept asking for confirmation');
    } finally {
      // `flagRecorded`: the bridge already recorded this request when it counted it (see
      // recordExternalFlag), and it hands over the token that call filled in. A real run completes
      // that row; a request that was not recorded is flagged here.
      const recorded = t.flagRecorded;
      if (def && !recorded) recordFlags(def, { actor: 'ai', dryRun }, report(), shared.where, now);
      else if (def && !dryRun && recorded && typeof recorded === 'object') completeFlag(recorded.id, report(), shared.where);
    }
  }

  /* A DRY RUN of a person's own request, for the approval dialog's Edit (1.19.0): the same as a person's dry run through run(), but it walks through
     every question the command asks (like a dry run through runExternal) and returns them as `wouldAsk`, and it is handed the dialog's two read-only
     readers (`trusted.inspect`, `trusted.settle`) so the dialog can show Now, Will Be and Also Changes for what the person typed. It runs as the
     PERSON (actor 'ui': the person's hidden-character rule, the person's Admin Mode in `trusted.admin`), never writes (a dry run), records no flag
     and writes no change history. A real run of an edited request is NOT here: the app's own dialog path (runCommand) makes it, asking its own
     questions. `trusted` comes from the app's own code, never from a request. */
  function previewAsPerson(name, input, trusted) {
    const t = trusted || {};
    const copy = copyInput(name, input);
    if (copy.refused) return copy.refused;
    const confirmed = [];
    const wouldAsk = [];
    for (let i = 0; i < 20; i++) {
      const res = runCore(name, copy.data, {
        actor: 'ui', admin: t.admin === true, dryRun: true, confirmed: confirmed.slice(),
        [INSPECT]: typeof t.inspect === 'function' ? t.inspect : null, [SETTLE]: typeof t.settle === 'function' ? t.settle : null
      }, null);
      if (!res.confirm) {
        if (wouldAsk.length) res.wouldAsk = wouldAsk;
        return res;
      }
      wouldAsk.push(res.confirm);
      confirmed.push(res.confirm.code);
    }
    throw new Error('Commands.previewAsPerson: "' + name + '" kept asking for confirmation');
  }

  /* The entry point for a caller OUTSIDE the app. Runs the request (runExternalFull, above) and, unless
     the app says `trusted.contacts === true`, returns the MINIMISED result: see "Contact details stay on
     the computer". The full result is kept behind forPerson() for the approval dialog and goes nowhere else.
       trusted.contacts   true only when the person has allowed the assistant to see contact details */
  async function runExternal(name, input, request, trusted) {
    const t = trusted || {};
    // A lookup only a person at the app may use (`internal`: security.flags) does not exist for an outside caller, by name
    // either: it is refused as unknown, whatever Admin Mode is allowed (owner's ruling A2 keeps it closed).
    const internal = !!registry[name] && registry[name].internal === true;
    if (internal) {
      const unknown = { ok: false, command: name, errors: [{ code: 'unknown-command', message: `There is no command named "${name}"` }] };
      if (t.contacts === true) return unknown;
      return forAssistant(unknown, name, null, { idx: buildContactIndex(contactRows()), cache: new Map() });
    }
    if (t.contacts === true) return runExternalFull(name, input, request, t);
    const def = registry[name];
    // A real change may rewrite the very values that should be hidden (a person's email), so what was
    // stored before it ran is hidden too; a lookup and a dry run change nothing.
    const mayChange = !!def && !def.readOnly && !(request && request.dryRun === true);
    const before = mayChange ? contactRows() : [];
    const nowRows = contactRows();
    const cache = new Map();
    const idxNow = buildContactIndex(nowRows);
    // What the command itself sees while it runs (a lookup compares what the assistant could read).
    const hiding = { scrub: (text) => scrubString(text, idxNow, cache) };
    const full = await runExternalFull(name, input, request, t, hiding);
    const st = { idx: mayChange ? buildContactIndex(before.concat(contactRows())) : idxNow, cache: mayChange ? new Map() : cache };
    const out = forAssistant(full, name, def, st);
    personalViews.set(out, full);
    return out;
  }

  /* The managed lists a term can be added to (`lists.add`, the Settings "Lists" card and the dialogs' "+ Add New"): the name `lists.get` knows the
     list by, the vocabulary category behind it, and the label a person sees. ONE table, so the command, the card and the dialogs cannot differ.
     Never here: the fixed lists (priority, flags, statuses of an instrument or milestone, training levels), labs, pricing tiers and booking tags
     (ruling B18). `departments` is free text on a person and is left out: its "Add New" is a different picker. */
  const ADDABLE_LISTS = Object.freeze([
    ['project-status', 'STATUS', 'Project Status'], ['funding', 'FUNDING', 'Funding Source'], ['project-role', 'ROLE', 'Role on Project'],
    ['modality', 'MODALITY', 'Modality / Technique'], ['sample-type', 'SAMPLE', 'Sample Type'], ['person-position', 'PERSON_TYPES', 'Position / Role'],
    ['cost-unit', 'UNIT', 'Billed Per'], ['booking-category', 'BOOKING_CATEGORY', 'Booking Category'], ['service-unit', 'SERVICE_UNIT', 'Service Unit'],
    ['output-type', 'OUTPUT_TYPE', 'Research Output Type']
  ].map(([name, category, label]) => Object.freeze({ name, category, label })));
  const addableLists = () => ADDABLE_LISTS;

  // `ASSISTANT_SAYS`: the fixed sentences an assistant whose contacts are hidden is told (a test reads them to see that every code has one).
  global.Commands = { addableLists, define, has, list, run, runExternal, previewAsPerson, forPerson, pieces, recordExternalFlag, checkInput, isCalendarDay, fold, foldLoose, hasHidden, normalizeOrcid, knownLabs, identifierField, HIDDEN: HIDDEN_MARK, ASSISTANT_SAYS: Object.freeze({ errors: Object.freeze(Object.assign({}, SAYS)), questions: Object.freeze(Object.assign({}, ASKS)), otherError: SAYS_OTHER, otherQuestion: ASKS_OTHER, choice: CHOICE_SAYS }) };
})(window);
