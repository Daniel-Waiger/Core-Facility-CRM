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
 *     h.clean(v)                         trimmed text ('' for null/undefined)
 *     h.line(v)                          the same, with line breaks removed — for single-line fields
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
            errors.push({ code: 'unknown-field', field: sub, message: `${sub} is not a field of this command` });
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

  // What a tool-calling client is shown. `run` is deliberately not included.
  function list() {
    return Object.keys(registry).sort().map((name) => {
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
    if (text.length > MAX_LOG_INPUT) text = text.slice(0, MAX_LOG_INPUT) + '…';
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

  const shownKey = (c) => [c.code, c.title, c.message].join('\u0000');

  function normalizeCtx(ctx) {
    const c = ctx || {};
    return {
      actor: c.actor === 'ai' ? 'ai' : 'ui',
      admin: c.admin === true,
      dryRun: c.dryRun === true,
      confirmed: Array.isArray(c.confirmed) ? c.confirmed.slice() : [],
      // Set only by runExternal: the exact questions (code + title + message) a person has said
      // yes to. When present it is used instead of `confirmed` — see h.confirm.
      shown: Array.isArray(c.shown) ? c.shown.slice() : null,
      innerLogs: [],      // commands run as steps of this one through h.call, each logged as its own line
      asked: {},          // how many times each confirmation has been asked in this run
      now: c.now instanceof Date ? c.now : null
    };
  }

  /* Text as it should be COMPARED, never as it is stored: Unicode-normalised, invisible
     direction marks removed (a name pasted from a right-to-left document can carry one), trimmed
     and lower-cased by JavaScript, which — unlike SQLite's LOWER() and LIKE — folds É, Ö, Ł and
     every other non-ASCII capital. Anything that asks "is this the same name?" or "does this
     name contain that text?" must compare fold(a) with fold(b). */
  function fold(v) {
    return String(v == null ? '' : v).normalize('NFC').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().toLowerCase();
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
      // Trimmed text; null and undefined become ''. What every dialog does to a text field.
      clean: (v) => String(v == null ? '' : v).trim(),
      // The same for a field the dialog shows as a single-line box: a line break cannot be typed
      // into one, so a caller's value has its line breaks removed before trimming.
      line: (v) => String(v == null ? '' : v).replace(/[\r\n]+/g, '').trim(),

      fail: stop,

      // One yes answers one question. If a command asks two different things under the same
      // code — a namesake project title, then a namesake for the new PI it creates — the second
      // is asked in its turn: the Nth question with a code needs that code confirmed N times.
      // The tally lives on ctx, so a step run through h.call counts against the same answers.
      confirm(code, opts) {
        const o = opts || {};
        const c = { code, title: o.title || 'Please Confirm', message: o.message || '', confirmText: o.confirmText || 'Confirm' };
        if (o.cancelText) c.cancelText = o.cancelText;
        if (o.danger) c.danger = true;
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
        const wanted = fold(value);
        // The question quotes the EXISTING record's spelling (the first match), so the person sees
        // what they are about to duplicate, not what they typed.
        const existing = DB.rows(sql, params).find((r) => fold(r.v) === wanted);
        if (existing) {
          h.confirm('duplicate-name', {
            title: 'Duplicate Name',
            message: `There is already ${/^[aeiou]/i.test(o.label || 'record') ? 'an' : 'a'} ${o.label || 'record'} named "${String(existing.v).trim()}". Continue anyway?`,
            confirmText: 'Continue'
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
    const def = registry[name];
    if (!def) {
      return { ok: false, command: name, errors: [{ code: 'unknown-command', message: `There is no command named "${name}"` }] };
    }
    // A private copy: a handler cannot alter the caller's object, the log records what was sent,
    // and anything that is not plain data (a circular structure, a BigInt) is refused here
    // instead of surfacing later as a raw TypeError.
    let data;
    try {
      data = input == null ? {} : JSON.parse(JSON.stringify(input));
    } catch (_) {
      return { ok: false, command: name, errors: [{ code: 'invalid-input', message: 'The input must be plain data' }] };
    }
    const c = normalizeCtx(ctx);
    const now = c.now || new Date();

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
     refuses a choice the caller is not allowed to make. */
  async function runExternal(name, input, request, trusted) {
    const dryRun = !!request && request.dryRun === true;
    const t = trusted || {};
    // One private copy, taken now. Whatever the caller does to its own object afterwards — while
    // a person is still reading the question — cannot change what is run once they answer.
    let frozen;
    try {
      frozen = input == null ? {} : JSON.parse(JSON.stringify(input));
    } catch (_) {
      return { ok: false, command: name, errors: [{ code: 'invalid-input', message: 'The input must be plain data' }] };
    }
    const shown = [];       // the exact questions answered yes (see h.confirm)
    const wouldAsk = [];
    for (let i = 0; i < 20; i++) {
      const res = run(name, frozen, { actor: 'ai', admin: t.admin === true, dryRun, shown });
      if (!res.confirm) {
        if (wouldAsk.length) res.wouldAsk = wouldAsk;
        return res;
      }
      if (dryRun) {
        wouldAsk.push(res.confirm);
      } else {
        if (typeof t.approve !== 'function') {
          return { ok: false, command: name, errors: [{ code: 'approval-unavailable', message: `"${res.confirm.title}" needs a person's confirmation in the app, and nobody can be asked right now.` }] };
        }
        // The approver gets its own copies: it can read what is being asked, not alter it.
        const yes = await t.approve(JSON.parse(JSON.stringify(res.confirm)), { command: name, input: JSON.parse(JSON.stringify(frozen)) });
        if (yes !== true) {
          return { ok: false, command: name, errors: [{ code: 'declined', message: `Not done: the person was asked "${res.confirm.title}" and did not confirm.` }] };
        }
      }
      shown.push(shownKey(res.confirm));
    }
    throw new Error('Commands.runExternal: "' + name + '" kept asking for confirmation');
  }

  global.Commands = { define, has, list, run, runExternal, checkInput, isCalendarDay, fold, knownLabs };
})(window);
