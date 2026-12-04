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
 *     h.fail(code, message, field)      refuse — throws, nothing is written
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
      errors.push({ code: 'invalid-type', field: path, message: `${path || 'input'} must be ${types.join(' or ')}` });
      return;
    }
    if (value === null) return;
    if (schema.enum && !schema.enum.includes(value)) {
      errors.push({ code: 'invalid-value', field: path, message: `${path} must be one of: ${schema.enum.join(', ')}` });
      return;
    }
    if (typeof value === 'string') {
      if (schema.minLength != null && value.trim().length < schema.minLength) {
        errors.push({ code: 'required', field: path, message: `${path} is required` });
      }
      if (schema.maxLength != null && value.length > schema.maxLength) {
        errors.push({ code: 'too-long', field: path, message: `${path} must be at most ${schema.maxLength} characters` });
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
        errors.push({ code: 'too-small', field: path, message: `${path} must be at least ${schema.minimum}` });
      }
      if (schema.maximum != null && value > schema.maximum) {
        errors.push({ code: 'too-large', field: path, message: `${path} must be at most ${schema.maximum}` });
      }
    }
    if (Array.isArray(value)) {
      if (schema.minItems != null && value.length < schema.minItems) {
        errors.push({ code: 'too-few', field: path, message: `${path} needs at least ${schema.minItems}` });
      }
      if (schema.maxItems != null && value.length > schema.maxItems) {
        errors.push({ code: 'too-many', field: path, message: `${path} may have at most ${schema.maxItems}` });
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
            errors.push({ code: 'unknown-field', field: sub, message: `${path ? path + '.' : ''}"${key}" is not a field of this command. ${Object.keys(props).length ? `Its fields are: ${Object.keys(props).join(', ')}.` : 'It takes no fields.'}` });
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
      // `internal`: a lookup only a person at the app can use (it needs Admin Mode, which an
      // outside caller never has). It is a real command, but the assistant is not offered it.
      internal: !!def.internal,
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
     A mark beside or among the tags is judged by the text on each side of it, tags skipped. The check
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
    // A note's markup is skipped, but a tag between a mark and a letter would give the mark places to stand that carry
    // nothing a reader sees (five empty tags on each side of it are eleven places). So a mark in a note is kept only when it
    // touches a letter on at least one side: no tag between it and the nearest letter before it, or none between it and the
    // nearest letter after it. (Reviewed after the fifth round, P2.)
    let tagBeforeMark = false;   // a tag lay between the last letter and the pending mark
    let tagAfterMark = false;    // a tag lies between the pending mark and now
    let tagSinceLetter = false;  // a tag was skipped since the last letter, with no mark yet
    for (let i = 0; i < n; i++) {
      const c = t.charCodeAt(i);
      if (c === 0x200E || c === 0x200F || c === 0x061C) {
        if (pending < 0) { pending = i; tagBeforeMark = tagSinceLetter; tagAfterMark = false; }
        continue;
      }
      if (html) {
        // Markup is not text: skip a whole tag or entity, so nothing in it counts as a letter or a mark.
        if (c === 0x3C && i + 1 < n) {
          const k = t.charCodeAt(i + 1);
          if ((k >= 65 && k <= 90) || (k >= 97 && k <= 122) || k === 0x2F) {
            const close = t.indexOf('>', i + 2);
            if (close !== -1) {
              if (pending < 0) tagSinceLetter = true; else tagAfterMark = true;
              i = close; continue;
            }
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
      if (pending >= 0 && prevDir !== 0 && prevDir !== d && !(tagBeforeMark && tagAfterMark)) keep.add(pending);
      pending = -1;
      tagSinceLetter = false;
      prevDir = d;
    }
    marksFor = t;
    marksHtml = html;
    marksKept = keep;
    return keep;
  }

  const CONTEXTUAL = new Set([VS15, VS16, ZWNJ, ZWJ, 0x200E, 0x200F, 0x061C]);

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
  function cleanHidden(s, lookup, replaced, html) {
    if (!ANY_HIDDEN.test(s)) return { text: s, count: 0 };
    if (INVISIBLE_ONLY.test(s)) return blankValue(s, lookup, replaced);
    let t = s.replace(SILENT_CHARS, '');
    // A Word list bullet at the start of a value or of a line is a paste leftover, not a character.
    if (/[\uF020-\uF0FF]/.test(t)) t = t.replace(WORD_BULLET, '$1$2');
    t = dropEdges(t);
    // The same question again, on what would now be stored: a bullet or a wrapper dropped from in front of
    // a lone direction mark (or a Braille blank) leaves a value that looks empty, exactly as if the mark had
    // arrived alone. (Asked after every silent drop, not before them: "<bullet><RLM>" was kept as "<RLM>".)
    if (t !== s && INVISIBLE_ONLY.test(t)) return blankValue(t, lookup, replaced);
    if (lookup) t = t.replace(LOOKUP_DROP, '');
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
      if (CONTEXTUAL.has(cp) && keptHere(t, at, len, cp, html)) continue;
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
  function dropEdges(t) {
    const n = t.length;
    let i = 0;
    let controls = 0;
    let head = '';
    for (; i < n; i++) {
      const c = t.charCodeAt(i);
      if (c === 0xFEFF) continue;
      if (isEdgeControl(c) && controls < EDGE_CONTROLS_MAX) { controls++; continue; }
      if (c === 0x200E || c === 0x200F || c === 0x061C || isBlankChar(c) && c !== 0x2800) { head += t[i]; continue; }
      break;
    }
    if (i >= n) return head;
    let j = n - 1;
    controls = 0;
    let tail = '';
    for (; j >= i; j--) {
      const c = t.charCodeAt(j);
      if (c === 0xFEFF) continue;
      if (isEdgeControl(c) && controls < EDGE_CONTROLS_MAX) { controls++; continue; }
      if (c === 0x200E || c === 0x200F || c === 0x061C || isBlankChar(c) && c !== 0x2800) { tail = t[j] + tail; continue; }
      break;
    }
    if (head.length === i && tail.length === n - 1 - j) return t;       // nothing was dropped
    return head + t.slice(i, j + 1) + tail;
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
    if (typeof v === 'string') return cleanHidden(v, st.lookup, null, st.html && path === 'note');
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
    const st = { tally: new Map(), changed: new Map(), lookup: def.readOnly, html: HTML_NOTE_COMMANDS.test(def.name) };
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
     value reaches the assistant, and the assistant cannot CONFIRM a guessed value without a person's
     Allow. Four parts, all applied to the whole result — `data` at any depth, `message`, every error and
     question, `wouldAsk`, `hiddenCharacters`, a dry run, a refusal:

       BY KEY    wherever an object has a key that names one of the five (email, mobile, phone, workId,
                 orcid, otherId, in any case and spelling, snake_case included), a value that is there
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
                     punctuation mark and space ignored ("EMP-77123" is "EMP 77123" and "EMP77123"), standing
                     on its own: it must begin and end at the edge of a word, so a Work ID "1234" is not found
                     inside "A12345", and a value of 4 characters or more is needed (a shorter one is ignored,
                     so "12" does not blank every 12);
                   - an ID made only of digits is hidden only when written as ONE number, and not when it
                     sits inside a longer number, a date or a time ("2026" in 2026-12-04): a coincidence
                     would otherwise damage every date in a result;
                   - a mobile by its digits: any run of digits written with spaces, dashes, dots, slashes or
                     brackets between them whose digits are the stored ones, with or without the leading 0
                     and with up to three digits of country code in front (054-123 4567 is +972 54 123 4567);
                   - an ORCID iD with or without dashes, spaces, dots, the "ORCID:" label or the orcid.org
                     address;
                   - markup that splits a value ("alice.levi@<b>lab</b>-example.org") is looked through, and
                     the whole span, tags included, is replaced.
                 A value that is also an ordinary word hides that word everywhere ("confocal" is blanked in
                 "confocal LSM"); that is the price of not having to guess which words are private, and the
                 manual says to avoid ordinary words as IDs. Disguised spellings ("dana (at) x.org", a value
                 spelled out in words) are not recognised.
                 Only strings are searched, never numbers. The people table, the former values and the
                 history are read when the result is made (and again after a real change), so what was
                 stored a moment ago and what is stored now are both covered. NOTHING STORED IS CHANGED: the
                 scrubbing is applied to a copy on its way out.
       NO ECHO   A caller's own text that comes back inside a message, an error, a question or the data of
                 a change must read the same whether the text was a right guess or a wrong one, otherwise
                 "[hidden] is not a field of this command" tells the caller its guess was right. So for an
                 outside caller whose contacts are hidden, outside the data of a lookup (which shows stored
                 records, not what was asked), every QUOTED occurrence of text it sent ("the text", in straight
                 double quotes: a handler that quotes caller text writes it that way, and the walker test in
                 commands-data-minimisation-echo.test.js fails for one that does not) reads "[text you sent]",
                 as does a data string equal to one; the text is each text value and each piece of one cut at
                 commas, semicolons and line breaks (exact capitals, so a stored lab that differs from what was
                 sent is still shown), each key it made up (in a `field` path too), and an unknown command name.
                 Every contact-SHAPED word of what it sent (an "@", four digits or more, an ORCID shape) is hidden
                 wherever it is written back, even changed a little. The person's own reading
                 (Commands.forPerson) is the full wording.
       NO ORACLE While contacts are hidden a lookup matches the text a field would SHOW the assistant (every
                 contact value already replaced), never the stored text: `h.shown(text)`, used by every
                 text search and every text comparison of a lookup, so "050 123 4" finds nothing in a
                 location that reads "Room 1, ask [hidden]". A question that exists only because a contact
                 value matched (a namesake that shares an email) or because a stored name holds one is not
                 put in the result at all: a command marks such a question with `assistant: { drop: true }`
                 (or gives the wording that is safe, `assistant: { message }`) in h.confirm, and the
                 caller's wouldAsk and its "the person did not confirm" answer leave it out or word it
                 without the reason. The person still sees the real question.
       WHAT REMAINS (said plainly in the manual): an assistant that asks a person to approve a change that
                 writes a guess (a booking titled with an email), and reads it back, sees "[hidden]" if the
                 guess was right; that needs the person's yes to a request that shows the guess. A name
                 that is accepted or refused according to whether it equals a stored one (a lab, a custom
                 field's key) can confirm a guess only where the stored name itself holds a contact value.
                 A contact of a person who was never registered, or deleted for good, and a spelling that
                 is disguised, are not recognised.

     THE PERSON STILL READS EVERYTHING. A "Possible Duplicate" question that quotes an email is for the
     person in the approval dialog. runExternal does NOT hand that to the caller: it hands the caller the
     minimised result (the plain object everything else reads and posts), and keeps the full one in a
     private WeakMap behind Commands.forPerson(result), which only the dialog calls. The caller's object
     holds no unminimised text at all — not as a hidden property, not as a getter — so no spread, copy,
     JSON.stringify or postMessage of it can carry any; a copy of it is not linked to the full one at all.
     The question passed to `trusted.approve` is the full one, because approve is the person. */
  const HIDDEN_MARK = '[hidden]';
  const ECHO_MARK = '[text you sent]';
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

  function newIndex() { return { trie: new Map(), phones: new Set(), tails: new Set(), empty: true }; }

  // A number without its leading zeros, and with up to three digits (a country code) taken off the front,
  // each at least 8 digits long: 0527654321 and +972 52 765 4321 meet at 527654321. Shorter numbers are
  // compared whole only, so a 7-digit number is never taken for the tail of a stored one.
  const phoneTails = (national) => {
    const out = [];
    for (let k = 0; k <= 3 && national.length - k >= 8; k++) out.push(national.slice(k));
    return out;
  };

  // `kind` 'orcid': separators are ignored and the digits are not a number of their own, so they need no
  // care about dates. Anything else is an email or an ID; one made only of digits needs that care.
  function addKey(idx, raw, kind) {
    const A = project(makeView(String(raw == null ? '' : raw), false, false).text).A;
    if (A.length < MIN_CONTACT_LENGTH) return;
    let node = idx.trie;
    for (let k = 0; k < A.length; k++) {
      let next = node.get(A[k]);
      if (!next) { next = new Map(); node.set(A[k], next); }
      node = next;
    }
    const numeric = kind !== 'orcid' && /^[0-9]+$/.test(A);
    const prev = node.get('');
    node.set('', { numeric: prev ? (prev.numeric && numeric) : numeric });
    idx.empty = false;
  }

  function addPhone(idx, raw) {
    const d = makeView(String(raw == null ? '' : raw), false, false).text.replace(/\D+/g, '');
    if (d.length < MIN_CONTACT_LENGTH) return;
    const national = d.replace(/^0+/, '');
    idx.phones.add(d);
    if (national.length >= MIN_CONTACT_LENGTH) idx.phones.add(national);
    phoneTails(national).forEach((x) => idx.tails.add(x));
    idx.empty = false;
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
      addKey(idx, p.email, 'id'); addKey(idx, p.work_id, 'id'); addKey(idx, p.other_id, 'id');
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

  // The spans of `view` that hold a contact value, as spans of the original string.
  function matchView(view, idx, ranges) {
    const V = view.text;
    const span = (a, b) => ranges.push([view.from[a], view.to[b - 1]]);
    if (idx.trie.size) {
      const { A, pos } = project(V);
      for (let k = 0; k < A.length; k++) {
        if (k && pos[k] - pos[k - 1] === 1) continue;           // inside a word: a value starts at the edge of one
        let node = idx.trie;
        for (let m = k; m < A.length; m++) {
          node = node.get(A[m]);
          if (!node) break;
          const end = node.get('');
          if (end === undefined) continue;
          if (m + 1 < A.length && pos[m + 1] - pos[m] === 1) continue;     // and ends at the edge of one
          const a = pos[k]; const b = pos[m] + 1;
          if (end.numeric) {
            // One number, and not a part of a date, a time or a bigger number ("2026" in 2026-12-04, 1234 in 1,234.50).
            if (pos[m] - pos[k] !== m - k) continue;
            if (/\d[\-\/:.,]$/.test(V.slice(Math.max(0, a - 2), a)) || /^[\-\/:.,]\d/.test(V.slice(b, b + 2))) continue;
          }
          span(a, b);
        }
      }
    }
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
            const national = digits.replace(/^0+/, '');
            const hit = idx.phones.has(digits) || idx.phones.has(national) || phoneTails(national).some((t) => idx.tails.has(t));
            // A "+" in front of the number belongs to it.
            if (hit) span(i === 0 && V[groups[0][0] - 1] === '+' ? groups[0][0] - 1 : groups[i][0], groups[j][1]);
          }
        }
      }
    }
  }

  // Replaces every contact value in one string. Spans are collected first and merged, so overlapping finds
  // (an ORCID iD that is also a digit run) become one mark. Cached per request.
  function scrubString(s, idx, cache) {
    if (s.length < MIN_CONTACT_LENGTH) return s;
    if (cache.has(s)) return cache.get(s);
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
    let out = s;
    if (ranges.length) {
      ranges.sort((p, q) => p[0] - q[0] || q[1] - p[1]);
      out = ''; let at = 0;
      for (const [a, b] of ranges) {
        if (b <= at) continue;
        out += s.slice(at, Math.max(a, at)) + HIDDEN_MARK;
        at = b;
      }
      out += s.slice(at);
    }
    cache.set(s, out);
    return out;
  }

  /* ---- what a request sent, to be hidden where it is written back ---- */

  const MAX_ECHO_TOKENS = 2000;
  const MAX_ECHO_LENGTH = 2000;
  const MAX_ECHO_CHARS = 200000;      // all the texts together: the pattern built from them stays small
  const MIN_ECHO_LENGTH = 4;
  const DATE_OR_TIME = /^\d{4}-\d{2}-\d{2}$|^\d{1,2}:\d{2}$/;

  // Does a word look like a contact value: an address, four digits or more, an ORCID iD?
  function contactShaped(word) {
    if (word.length > 200 || DATE_OR_TIME.test(word)) return false;
    const v = makeView(word, false, true).text;
    return v.includes('@') || (v.match(/\d/g) || []).length >= 4;
  }

  /* The texts of a request that must read the same whichever way they were guessed. `tokens` are the texts to
     blank where they are written back; `shaped` the contact-shaped words (and whole values) of them, hidden even
     when written back a little changed. A value the schema fixes (an enum, a date, a time) is not a guess. */
  function collectEcho(schema, value, st) {
    if (typeof value === 'string') {
      if (schema && (schema.enum || schema.format === 'date' || schema.format === 'time')) return;
      const whole = value.trim();
      const add = (t) => {
        if (t.length >= MIN_ECHO_LENGTH && t.length <= MAX_ECHO_LENGTH && st.tokens.size < MAX_ECHO_TOKENS && !st.tokens.has(t) && st.chars + t.length <= MAX_ECHO_CHARS) { st.tokens.add(t); st.chars += t.length; }
      };
      add(whole);
      whole.split(/[,;\n\r]+/).forEach((p) => add(p.trim()));
      if (st.shaped.size < MAX_ECHO_TOKENS) {
        if (contactShaped(whole)) st.shaped.add(whole);
        whole.split(/[\s,;]+/).forEach((w) => { if (w && contactShaped(w) && st.shaped.size < MAX_ECHO_TOKENS) st.shaped.add(w); });
      }
    } else if (Array.isArray(value)) {
      value.forEach((v) => collectEcho(schema && schema.items, v, st));
    } else if (value && typeof value === 'object') {
      const props = schema && schema.properties;
      Object.keys(value).forEach((k) => {
        const known = props && Object.prototype.hasOwnProperty.call(props, k);
        if (!known) {
          if (k.length >= MIN_ECHO_LENGTH && k.length <= MAX_ECHO_LENGTH && st.tokens.size < MAX_ECHO_TOKENS && !st.tokens.has(k) && st.chars + k.length <= MAX_ECHO_CHARS) { st.tokens.add(k); st.chars += k.length; }
          if (contactShaped(k) && st.shaped.size < MAX_ECHO_TOKENS) st.shaped.add(k);
        }
        collectEcho(known ? props[k] : null, value[k], st);
      });
    }
  }

  const escapeRegExp = (s) => s.replace(/[\\^$.*+?()[\]{}|\/]/g, '\\$&');
  // The texts of a request, as the patterns that find them where they are written back: quoted (how every message
  // writes a text it was given back: "the text"), and bare (a field path such as newPi.<the key>).
  function echoPatterns(tokens) {
    const list = [...tokens].sort((a, b) => b.length - a.length);
    if (!list.length) return null;
    try {
      const alts = list.map(escapeRegExp).join('|');
      return { quoted: new RegExp('"(?:' + alts + ')"', 'gu'), bare: new RegExp(alts, 'gu'), whole: new Set(list) };
    } catch (_) { return { quoted: null, bare: null, whole: new Set(list) }; }
  }

  function echoIndex(shaped) {
    const idx = newIndex();
    shaped.forEach((w) => {
      addKey(idx, w, 'id'); addPhone(idx, w); addOrcid(idx, w);
    });
    return idx;
  }

  /* ---- the result ---- */

  // `st`: { idx, cache, echo: echoPatterns()|null, shapedIdx, shapedCache, unknown: name|null }. `echoed` says whether
  // a caller's own text can be in this part of the result (all of it except the data of a lookup).
  function scrubText(s, st, echoed, key) {
    let t = s;
    if (echoed && st.echo) {
      if (st.echo.whole.has(t.trim())) t = ECHO_MARK;
      else if (key === 'field') { if (st.echo.bare) t = t.replace(st.echo.bare, ECHO_MARK); }
      else if (st.echo.quoted) t = t.replace(st.echo.quoted, '"' + ECHO_MARK + '"');
    }
    t = scrubString(t, st.idx, st.cache);
    if (echoed && st.shapedIdx) t = scrubString(t, st.shapedIdx, st.shapedCache);
    return t;
  }

  // Not the words a caller's text can sit in: what a question's buttons say, and a code.
  const NOT_ECHOED = new Set(['code', 'confirmText', 'cancelText']);

  // A copy of `value` with the five fields hidden by key and every contact value hidden by value.
  function scrubTree(value, st, echoed, depth, key) {
    if (typeof value === 'string') return NOT_ECHOED.has(key) ? scrubString(value, st.idx, st.cache) : scrubText(value, st, echoed, key);
    if (!value || typeof value !== 'object') return value;
    if (depth > 64) return HIDDEN_MARK;
    if (Array.isArray(value)) return value.map((v) => scrubTree(v, st, echoed, depth + 1, key));
    const out = {};
    Object.keys(value).forEach((k) => {
      const v = value[k];
      if (contactKey(k)) {
        const empty = v === null || v === undefined || v === false || (typeof v === 'string' && v.trim() === '');
        out[k] = empty ? v : HIDDEN_MARK;
      } else {
        out[k] = scrubTree(v, st, echoed, depth + 1, k);
      }
    });
    return out;
  }

  // What an outside caller may be told when contacts are hidden: the result with each question that
  // exists only because a contact detail matched left out (or reworded), then minimised.
  function forAssistant(full, st, lookup) {
    let res = full;
    if (Array.isArray(full.wouldAsk)) {
      const asks = [];
      full.wouldAsk.forEach((q) => {
        const note = confirmNotes.get(q);
        if (!note) { asks.push(q); return; }
        if (note.drop) return;
        asks.push(Object.assign({}, q, { message: note.message }));
      });
      res = Object.assign({}, full);
      if (asks.length) res.wouldAsk = asks; else delete res.wouldAsk;
    }
    const out = {};
    Object.keys(res).forEach((k) => {
      const v = res[k];
      if (k === 'data') out[k] = scrubTree(v, st, !lookup, 0, k);
      else if (k === 'hiddenCharacters') out[k] = scrubTree(v, st, false, 0, k);
      else if (k === 'command') out[k] = st.unknown && v === st.unknown ? ECHO_MARK : scrubString(String(v), st.idx, st.cache);
      else out[k] = scrubTree(v, st, true, 0, k);
    });
    return out;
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
      confirmed: Array.isArray(c.confirmed) ? c.confirmed.slice() : [],
      // Set only by runExternal: the exact questions (code + title + message) a person has said
      // yes to. When present it is used instead of `confirmed` — see h.confirm.
      shown: Array.isArray(c.shown) ? c.shown.slice() : null,
      innerLogs: [],      // commands run as steps of this one through h.call, each logged as its own line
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
    const cleaned = cleanHidden(after, false, now);
    const was = [];
    cleanHidden(String(before == null ? '' : before), false, was);
    const had = new Set(was);
    // More of them than there were, or one of a kind the value did not hold.
    const made = Math.max(cleaned.count - was.length, now.filter((c) => !had.has(c)).length);
    if (made <= 0) return after;
    tallyAdd(ctx.derived, field || DERIVED_FIELD, made);
    return cleaned.text;
  }

  function makeHelpers(input, ctx, now) {
    const DB = global.DB;
    const stop = (code, message, field) => {
      const err = { code, message };
      if (field) err.field = field;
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
        const r = cleanHidden(String(v == null ? '' : v), false, null, !!(opts && opts.html));
        if (r.count) tallyAdd(ctx.derived, field || DERIVED_FIELD, r.count);
        return r.text;
      },

      fail: stop,

      // The text as the assistant would be shown it. For anyone else it is the text itself. A lookup's text search and
      // text comparison use this, so what they find is what the assistant could already read (owner's ruling D1).
      shown: (v) => (ctx.scrub && typeof v === 'string' ? ctx.scrub(v) : v),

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
            stop('invalid-value', `${field} must be one of: ${options.map((op) => op.value).join(', ')}`, field);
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
        return h.oneOf(value, terms, Object.assign({ label: category }, opts));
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
        return stop('invalid-value', `"${value}" is not on the ${o.label || o.field} list. Choose one of: ${allowed.join(', ')}`, o.field);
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

  function execute(def, name, data, c, now, where) {
    const schemaErrors = checkInput(data, def.input);
    if (schemaErrors.length) return { ok: false, command: name, errors: schemaErrors };

    // An outside caller's input is bounded; a dialog's is not (a note can be long).
    if (c.actor === 'ai') {
      const big = tooLarge(data, '');
      if (big) return { ok: false, command: name, errors: [big] };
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
        global.DB.preview(() => { result = finish(def.run(data, h) || {}); });
        delete result.id;
        result.dryRun = true;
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
                   admin    whether Admin Mode is on in this browser
                   approve  async (confirm, { command, input }) → true | false. Asks the PERSON,
                            in the app, and resolves to their answer.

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
    const found = def ? cleanInput(def, frozen, { actor: 'ai' }) : null;
    // What was sent, as it is stored from here on (hidden characters replaced): the texts a result must not echo.
    if (hiding) hiding.cleaned = frozen;
    const shared = { found, where: { entity: '', id: null }, derived: null };
    // What was flagged, with whatever the handler's last run added (see h.cleanText).
    const report = () => (def && !def.readOnly ? summarize(found, shared.derived) : null);
    const now = new Date();
    const ctxFor = () => ({ actor: 'ai', admin: t.admin === true, dryRun, shown, contactsHidden: hide, scrub: hiding ? hiding.scrub : null });
    // How the caller is told which question was put to the person: a question that exists only because a
    // contact detail matched is not named while contacts are hidden (see "Contact details stay on the computer").
    const named = (q, capital) => (hide && confirmNotes.has(q) ? (capital ? 'A question' : 'a question') + ' about this change' : `"${q.title}"`);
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
            return annotate({ ok: false, command: name, errors: [{ code: 'approval-unavailable', message: `${named(res.confirm, true)} needs a person's confirmation in the app, and nobody can be asked right now.` }] }, report());
          }
          // The approver gets its own copies: it can read what is being asked, not alter it.
          const yes = await t.approve(JSON.parse(JSON.stringify(res.confirm)), { command: name, input: JSON.parse(JSON.stringify(frozen)) });
          if (yes !== true) {
            return annotate({ ok: false, command: name, errors: [{ code: 'declined', message: `Not done: the person was asked ${named(res.confirm)} and did not confirm.` }] }, report());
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

  /* The entry point for a caller OUTSIDE the app. Runs the request (runExternalFull, above) and, unless
     the app says `trusted.contacts === true`, returns the MINIMISED result: see "Contact details stay on
     the computer". The full result is kept behind forPerson() for the approval dialog and goes nowhere else.
       trusted.contacts   true only when the person has allowed the assistant to see contact details */
  async function runExternal(name, input, request, trusted) {
    const t = trusted || {};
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
    const hiding = { scrub: (text) => scrubString(text, idxNow, cache), cleaned: null };
    // The texts this request sent, from what arrived and from what it was cleaned to (see "NO ECHO").
    const echo = { tokens: new Set(), shaped: new Set(), chars: 0 };
    if (!def) echo.tokens.add(String(name));
    try { collectEcho(def ? def.input : null, JSON.parse(JSON.stringify(input == null ? {} : input)), echo); } catch (_) { /* not plain data: refused below */ }
    const full = await runExternalFull(name, input, request, t, hiding);
    if (hiding.cleaned) collectEcho(def ? def.input : null, hiding.cleaned, echo);
    const st = {
      idx: mayChange ? buildContactIndex(before.concat(contactRows())) : idxNow, cache: mayChange ? new Map() : cache,
      echo: echoPatterns(echo.tokens), shapedIdx: echo.shaped.size ? echoIndex(echo.shaped) : null, shapedCache: new Map(),
      unknown: def ? null : String(name)
    };
    const out = forAssistant(full, st, !!def && def.readOnly === true);
    personalViews.set(out, full);
    return out;
  }

  global.Commands = { define, has, list, run, runExternal, forPerson, recordExternalFlag, checkInput, isCalendarDay, fold, foldLoose, hasHidden, normalizeOrcid, knownLabs, HIDDEN: HIDDEN_MARK };
})(window);
