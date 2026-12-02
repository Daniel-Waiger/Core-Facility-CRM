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
 *     admin:     boolean          Admin Mode — billing decisions are refused without it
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
 *     h.need(table, id, label, field)    the stored row, or refuse with "not-found"
 *     h.vocab(category, value, {field, label, current})
 *                                        a value from a managed list, or refuse
 *
 *   A thrown Error that is not one of the above is a bug or a database failure: the transaction
 *   rolls back and the error propagates to the caller unchanged.
 */
(function (global) {
  'use strict';

  const registry = Object.create(null);

  /* ---------------- Outcomes a handler can stop with ---------------- */

  function Stop(kind, payload) {
    this.kind = kind;       // 'errors' | 'confirm' | 'choice' | 'dry-run'
    this.payload = payload;
  }

  /* ---------------- Input checking (a small JSON Schema subset) ----------------
     Supported: type (string | integer | number | boolean | array | object, or a list of those plus
     'null'), enum, minimum, maximum, minLength, maxLength, format ('date' | 'time'), items,
     properties, required, additionalProperties: false, uniqueItems. This is deliberately the
     subset MCP tool definitions can carry verbatim, so the schema an AI is shown is the schema
     that is enforced. Domain rules (does this id exist? is this person retired?) are NOT schema —
     they belong in the handler, where they can read the database. */

  const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

  // A real calendar day, not just the right shape: '2026-02-30' has the shape and is not a day.
  function isCalendarDay(s) {
    const m = DATE_RE.exec(s);
    if (!m) return false;
    const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1) return false;
    const daysInMonth = new Date(y, mo, 0).getDate();
    return d <= daysInMonth;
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
      if (schema.items) value.forEach((item, i) => checkValue(item, schema.items, `${path}[${i}]`, errors));
      if (schema.uniqueItems && new Set(value.map((x) => JSON.stringify(x))).size !== value.length) {
        errors.push({ code: 'duplicate', field: path, message: `${path} must not repeat a value` });
      }
    }
    if (typeOf(value) === 'object') {
      const props = schema.properties || {};
      (schema.required || []).forEach((key) => {
        if (value[key] === undefined) {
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
    if (!def || typeof def.name !== 'string' || !/^[a-z]+(\.[a-zA-Z]+)+$/.test(def.name)) {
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
      input: Object.assign({ additionalProperties: false }, def.input),
      run: def.run
    };
  }

  function has(name) { return !!registry[name]; }

  // What a tool-calling client is shown. `run` is deliberately not included.
  function list() {
    return Object.keys(registry).sort().map((name) => {
      const d = registry[name];
      return { name: d.name, title: d.title, description: d.description, readOnly: d.readOnly, destructive: d.destructive, inputSchema: d.input };
    });
  }

  /* ---------------- change_log ----------------
     One row per command that actually changed something. Written inside the command's own
     transaction, so a change and its log line land together or not at all. `at` is a full
     timestamp (an instant), which is the one legitimate use of toISOString() — see CLAUDE.md,
     "Dates are local calendar days". */
  function logChange(def, input, ctx, out, now) {
    global.DB.run(
      'INSERT INTO change_log (at, actor, command, entity, entity_id, summary, input) VALUES (?,?,?,?,?,?,?)',
      [now.toISOString(), ctx.actor, def.name, out.entity || '', out.id != null ? out.id : null, out.message || '', JSON.stringify(input)]
    );
  }

  /* ---------------- run ---------------- */

  function normalizeCtx(ctx) {
    const c = ctx || {};
    return {
      actor: c.actor === 'ai' ? 'ai' : 'ui',
      admin: c.admin === true,
      dryRun: c.dryRun === true,
      confirmed: Array.isArray(c.confirmed) ? c.confirmed.slice() : [],
      now: c.now instanceof Date ? c.now : null
    };
  }

  function makeHelpers(input, ctx, now) {
    return {
      ctx,
      now: () => new Date(now.getTime()),
      today: () => global.UI.ymd(now),
      lastId: () => {
        const r = global.DB.row('SELECT last_insert_rowid() AS id');
        return r ? r.id : null;
      },
      // The stored record, or a refusal. `table` is always a literal written by the command, never
      // caller input, so interpolating it is safe; the id is bound.
      need(table, id, label, field) {
        const r = global.DB.row(`SELECT * FROM ${table} WHERE id=?`, [id]);
        if (!r) throw new Stop('errors', [{ code: 'not-found', field: field || 'id', message: `${label} ${id} was not found` }]);
        return r;
      },
      // A value from a managed list (Position / Role, statuses, …). Allowed: blank, a term on the
      // list right now, or — when editing — the value the record already holds, which may predate
      // the list (the same allowance vocabField makes so re-saving a form cannot blank a field).
      // "Other" is the list's "add a new term" escape hatch in the form, never a storable value.
      vocab(category, value, opts) {
        const o = opts || {};
        if (value === '' || value == null) return '';
        if (o.current != null && value === o.current) return value;
        const terms = global.DB.vocabList(category).filter((t) => t !== 'Other');
        if (terms.includes(value)) return value;
        throw new Stop('errors', [{
          code: 'invalid-value', field: o.field || '',
          message: `"${value}" is not on the ${o.label || category} list. Choose one of: ${terms.join(', ')}`
        }]);
      },
      fail(code, message, field) {
        const err = { code, message };
        if (field) err.field = field;
        throw new Stop('errors', [err]);
      },
      confirm(code, opts) {
        if (ctx.confirmed.includes(code)) return;
        const o = opts || {};
        const c = { code, title: o.title || 'Please Confirm', message: o.message || '', confirmText: o.confirmText || 'Confirm' };
        if (o.cancelText) c.cancelText = o.cancelText;
        if (o.danger) c.danger = true;
        throw new Stop('confirm', c);
      },
      choice(field, opts) {
        const given = input[field];
        const o = opts || {};
        const options = o.options || [];
        if (given != null && given !== '') {
          if (!options.some((op) => op.value === given)) {
            throw new Stop('errors', [{ code: 'invalid-value', field, message: `${field} must be one of: ${options.map((op) => op.value).join(', ')}` }]);
          }
          return given;
        }
        throw new Stop('choice', { field, title: o.title || 'Please Choose', message: o.message || '', options });
      }
    };
  }

  function run(name, input, ctx) {
    const def = registry[name];
    if (!def) {
      return { ok: false, command: name, errors: [{ code: 'unknown-command', message: `There is no command named "${name}"` }] };
    }
    const data = input == null ? {} : input;
    const c = normalizeCtx(ctx);
    const now = c.now || new Date();

    const schemaErrors = checkInput(data, def.input);
    if (schemaErrors.length) return { ok: false, command: name, errors: schemaErrors };

    const h = makeHelpers(data, c, now);
    const finish = (out) => {
      const res = { ok: true, command: name, message: (out && out.message) || '' };
      if (out && out.id != null) res.id = out.id;
      if (out && out.data !== undefined) res.data = out.data;
      return res;
    };

    let result;
    try {
      if (def.readOnly) return finish(def.run(data, h));

      global.DB.transaction(() => {
        const out = def.run(data, h) || {};
        result = finish(out);
        // A dry run is the real thing, undone: every check ran, every write was attempted, and
        // throwing here makes DB.transaction roll all of it back.
        if (c.dryRun) throw new Stop('dry-run', null);
        logChange(def, data, c, out, now);
      });
      return result;
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      if (e.kind === 'dry-run') return Object.assign(result, { dryRun: true });
      if (e.kind === 'errors') return { ok: false, command: name, errors: e.payload };
      if (e.kind === 'confirm') return { ok: false, command: name, confirm: e.payload };
      return { ok: false, command: name, choice: e.payload };
    }
  }

  global.Commands = { define, has, list, run, checkInput, isCalendarDay };
})(window);
