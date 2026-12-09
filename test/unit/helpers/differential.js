/* differential.js (helper) — requests that carry a guessed contact value, for every command at every place a value can stand.
 *
 * Used by commands-data-minimisation-echo*.test.js (owner's ruling D1). The rule: while "Let the Assistant See Contact Details" is off, the
 * assistant cannot CONFIRM a guessed value. So the same request is sent with a right guess (a value that is stored, as an email, a mobile number, a
 * Work ID, an ORCID iD, an Other ID, a former value or an ordinary word used as an ID) and with a wrong guess of the same shape and length, and the
 * two answers must be IDENTICAL, byte for byte, and hold neither guess. A "place" is: each text value, each item of a list, each number, a key the
 * caller makes up at each level of the input, and the name of the command. A "shape" is the way the guess is written: plain; with surrounding
 * quotes, backslashes or the literal texts "[hidden]" and "[text you sent]"; cut by line breaks (\n, \r, \v, U+2028); as an integer and as a
 * numeric string; among 1,800 candidates joined by "|", ";", "," or a space; one key of 6,000 candidates; over 20,000 characters; inside a list of 500.
 */
'use strict';

const { GUESSES, FORMS } = require('./contact-data');

const clone = (x) => JSON.parse(JSON.stringify(x));

// A valid input for a schema, as small as it can be: the walker then changes one place at a time.
function sample(schema) {
  const types = [].concat(schema.type || []);
  if (schema.enum) return schema.enum[0];
  if (types.includes('string')) return schema.format === 'date' ? '2027-03-01' : schema.format === 'time' ? '10:00' : 'x';
  if (types.includes('integer') || types.includes('number')) return Math.max(1, schema.minimum || 0);
  if (types.includes('boolean')) return false;
  if (types.includes('array')) return schema.minItems ? [sample(schema.items || {})] : [];
  if (types.includes('object')) return Object.fromEntries((schema.required || []).map((k) => [k, sample((schema.properties || {})[k] || {})]));
  return null;
}

// Every place in an input where something the caller chooses can stand.
function places(schema, trail, out) {
  const types = [].concat(schema.type || []);
  if (types.includes('string')) out.push({ trail, as: 'string' });
  if (types.includes('integer') || types.includes('number')) out.push({ trail, as: 'number' });
  if (types.includes('object')) {
    out.push({ trail, as: 'key' });
    Object.entries(schema.properties || {}).forEach(([k, v]) => places(v, trail.concat(k), out));
  }
  if (types.includes('array') && schema.items) places(schema.items, trail.concat(0), out);
  return out;
}

const formatAt = (schema, trail) => {
  let at = schema;
  for (const k of trail) at = typeof k === 'number' ? (at.items || {}) : ((at.properties || {})[k] || {});
  return at.format;
};

const where = (command, pos) => `${command} ${pos.trail.length ? pos.trail.join('.') : 'the input'}${pos.as === 'key' ? ' (a made-up key)' : pos.as === 'number' ? ' (a number)' : ''}`;

// The input with `payload` at the place: { value } for a value, { key, value } for a made-up key.
function put(base, schema, pos, payload) {
  const root = clone(base);
  let node = root; let at = schema;
  for (let i = 0; i < pos.trail.length; i++) {
    const k = pos.trail[i];
    at = typeof k === 'number' ? (at.items || {}) : ((at.properties || {})[k] || {});
    const last = i === pos.trail.length - 1;
    if (last && pos.as !== 'key') { node[k] = payload.value; return root; }
    if (node[k] == null || typeof node[k] !== 'object') node[k] = sample(at);
    if (Array.isArray(node[k]) && !node[k].length) node[k] = [sample(at.items || {})];
    node = node[k];
  }
  node[payload.key] = payload.value;
  return root;
}

/* ---------------- how a guess is written ---------------- */

const STORED = new Set(FORMS.map((f) => String(f).toLowerCase()));
// A value of the same shape as `guess` that is stored nowhere: letters and digits shifted, the punctuation kept.
function variant(guess, i) {
  let k = 0;
  return guess.replace(/[A-Za-z0-9]/g, (c) => {
    k += 1;
    if (/[0-9]/.test(c)) return String((Number(c) + i + k) % 10);
    const base = c <= 'Z' ? 65 : 97;
    return String.fromCharCode(base + ((c.charCodeAt(0) - base + i + k) % 26));
  });
}
const candidates = (guess, n) => {
  const out = [];
  for (let i = 1; out.length < n && i < n * 20; i++) {
    const v = variant(guess, i);
    if (!STORED.has(v.toLowerCase()) && v !== guess) out.push(v);
  }
  return out;
};
// The guesses in the form a long list is made of: a number is written without its punctuation, so that 1,800 of them fit in one text.
const compact = (g) => (g.kind === 'mobile' ? { right: g.right.replace(/\D/g, ''), wrong: g.wrong.replace(/\D/g, '') } : { right: g.right, wrong: g.wrong });
const MAX_TEXT = 19900;
const among = (guess, g, n, at) => {
  const list = candidates(compact(g).right, n);
  list[at] = guess;
  return list;
};
const count = (g, wanted) => Math.min(wanted, Math.floor(MAX_TEXT / (compact(g).right.length + 1)));
const digitsOf = (s) => String(s).replace(/\D/g, '').replace(/^0+/, '');

/* A shape: from a guess (and where it is going) to the pair of payloads to compare. Returns null when the shape does not fit the place.
   `text` is a place that takes text (a value or a key); `pos.as === 'number'` takes a number. */
const textual = (make) => (g, pos) => (pos.as === 'number' ? null : pair(make, g, pos));
function pair(make, g, pos) {
  const one = (guess, side) => {
    const v = make(guess, g, side);
    return pos.as === 'key' ? { key: String(v), value: 1 } : { value: v };
  };
  return { right: one(g.right, 'right'), wrong: one(g.wrong, 'wrong') };
}

const SPLIT = (sep) => (guess) => guess.replace(/(..)/g, '$1' + sep).replace(new RegExp(sep + '$'), '');
const JOIN = (sep) => (guess, g, side) => among(compact(g)[side], g, count(g, 1800), 900 % count(g, 1800)).join(sep);

const SHAPES = [
  { name: 'plain', cheap: true, make: textual((guess) => guess) },
  { name: 'in quotes', cheap: true, make: textual((guess) => `"${guess}"`) },
  { name: 'between backslashes', cheap: true, make: textual((guess) => `\\${guess}\\`) },
  { name: 'after the text [hidden]', cheap: true, make: textual((guess) => `[hidden] ${guess}`) },
  { name: 'after the text [text you sent]', cheap: true, make: textual((guess) => `"[text you sent]" ${guess}`) },
  { name: 'cut by line feeds', cheap: true, make: textual(SPLIT('\n')) },
  { name: 'cut by carriage returns', cheap: true, make: textual(SPLIT('\r')) },
  { name: 'cut by vertical tabs', cheap: true, make: textual(SPLIT('\u000B')) },
  { name: 'cut by U+2028', cheap: true, make: textual(SPLIT(' ')) },
  {
    name: 'as an integer', cheap: true,
    make: (g, pos) => {
      const r = Number(digitsOf(g.right)); const w = Number(digitsOf(g.wrong));
      if (!(String(digitsOf(g.right)).length >= 4) || !Number.isSafeInteger(r) || !Number.isSafeInteger(w)) return null;
      return pos.as === 'key' ? { right: { key: String(r), value: 1 }, wrong: { key: String(w), value: 1 } } : { right: { value: r }, wrong: { value: w } };
    }
  },
  {
    name: 'as a numeric string', cheap: true,
    make: (g, pos) => (String(digitsOf(g.right)).length >= 4 ? pair((guess) => digitsOf(guess), g, pos) : null)
  },
  { name: '1,800 candidates joined by |', cheap: false, make: textual(JOIN('|')) },
  { name: '1,800 candidates joined by ;', cheap: false, make: textual(JOIN(';')) },
  { name: '1,800 candidates joined by ,', cheap: false, make: textual(JOIN(',')) },
  { name: '1,800 candidates joined by spaces', cheap: false, make: textual(JOIN(' ')) },
  {
    name: '6,000 candidates in one key', cheap: false,
    make: (g, pos) => (pos.as === 'key' ? pair((guess, gg, side) => among(compact(gg)[side], gg, 6000, 3000).join(','), g, pos) : null)
  },
  { name: 'over 20,000 characters', cheap: false, make: textual((guess) => guess + ' ' + 'y'.repeat(20001)) },
  {
    name: 'integers inside a list of 500', cheap: false,
    make: (g) => {
      const r = Number(digitsOf(g.right)); const w = Number(digitsOf(g.wrong));
      if (!(String(digitsOf(g.right)).length >= 4) || !Number.isSafeInteger(r) || !Number.isSafeInteger(w)) return null;
      const list = (n) => { const out = []; for (let i = 0; i < 500; i++) out.push(600000000 + i); out[250] = n; return out; };
      return { right: { value: list(r) }, wrong: { value: list(w) } };
    }
  },
  {
    name: 'inside a list of 500', cheap: false,
    make: (g) => ({
      right: { value: among(compact(g).right, g, 500, 250) },
      wrong: { value: among(compact(g).wrong, g, 500, 250) }
    })
  }
];

/* ---------------- a guess written as a date, a time, the digits of a repeat range ----------------
   A date can spell the tail of a stored number ("2026-12-20" for 052-026-1220: the tails of a number are its digits without the
   leading zeros and without a country code of up to three digits) and a time ("21:30") a short ID. Each guess here is a PAIR of values
   written as a day or a time; the right one is stored (see DATED in the test that uses them) and the wrong one is not. They go to every place
   a text or a made-up key can stand, so a date that reaches a text, a key or a list is tried everywhere, not only in a date field. */
const DATED = [
  { kind: 'mobile as a date', right: '2026-12-20', wrong: '2026-12-21', echoOk: true },
  { kind: 'mobile as a date, day first', right: '20.12.2026', wrong: '21.12.2026', echoOk: true },
  { kind: 'mobile as a date with slashes', right: '20/12/2026', wrong: '21/12/2026', echoOk: true },
  // (at a place that takes a time, a time is what the answer is made of: a booking's price follows its end, so only the other places are compared)
  { kind: 'ID as a time', right: '21:30', wrong: '21:31', echoOk: true, skipFormat: 'time' }
];
const DATE_SHAPES = [
  { name: 'a date or a time as it is', cheap: true, make: textual((guess) => guess) },
  { name: 'a date or a time after text', cheap: true, make: textual((guess) => `on ${guess} at the lab`) }
];

// A key position whose shape needs a value too: the long-text shape puts the text in the value of the key as well.
const adjust = (shape, pos, payload) => (shape.name === 'over 20,000 characters' && pos.as === 'key' ? { key: payload.key, value: 'y'.repeat(20001) } : payload);

const textLeaks = (json, guess, extra) => {
  const text = json.toLowerCase();
  return FORMS.concat(extra || [], guess == null ? [] : [guess]).filter((v) => text.includes(String(v).toLowerCase()));
};
const leaks = (res, guess) => textLeaks(JSON.stringify(res), guess);

/* ---------------- what of a request may appear in an answer ---------------- */

const squash = (s) => String(s).toLowerCase().replace(/[\s\u0001]+/g, '');
const DATEISH = /^\d{4}-\d{2}-\d{2}$|^\d{2}:\d{2}$/;

// The words of a command's own: its name, the names of its fields, the values of an enumeration. These may be written back.
function ownWords(Commands) {
  const out = new Set();
  const walk = (schema) => {
    if (!schema || typeof schema !== 'object') return;
    if (schema.enum) schema.enum.forEach((v) => out.add(squash(v)));
    Object.entries(schema.properties || {}).forEach(([k, v]) => { out.add(squash(k)); walk(v); });
    if (schema.items) walk(schema.items);
  };
  Commands.list().forEach((c) => { out.add(squash(c.name)); walk(c.inputSchema); });
  // The marker is the app's own word: a request that holds it is refused with a fixed sentence that names it (`hidden-marker`).
  out.add(squash(Commands.HIDDEN));
  return out;
}

// Every text of a request, split where a list of candidates is split, of four characters or more.
function requestTokens(name, input) {
  const out = new Set();
  const add = (t) => String(t).split(/[|;,\s]+/).forEach((w) => { if (w.length >= 4 && !DATEISH.test(w)) out.add(squash(w)); });
  add(name);
  const visit = (v) => {
    if (typeof v === 'string') add(v);
    else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') Object.keys(v).forEach((k) => { add(k); visit(v[k]); });
  };
  visit(input);
  return out;
}

// The words of the request that were written back (as text, whatever else was done to them), outside the command's own words.
function writtenBack(result, name, input, own) {
  const text = squash(JSON.stringify(result));
  return [...requestTokens(name, input)].filter((t) => !own.has(t) && text.includes(t));
}

// One request, run for real and turned down, or as a dry run (a lookup is the same either way).
async function send(Commands, reseed, def, name, input, mode) {
  const res = await Commands.runExternal(name, input, mode.dry ? { dryRun: true } : {}, { admin: mode.admin, approve: async () => false });
  if (res.ok && !mode.dry && !(def && def.readOnly)) reseed();      // it asked nothing, so it was done: put the data back
  return res;
}

/* Owner's ruling A2: the assistant may be granted Admin Mode (`trusted.admin`, by the app's own two switches) and the rule is the same: a right guess
   and a wrong guess get the same answer. So EVERY request is sent with and without it, for every command, a lookup included (a lookup does not
   read it, and that is checked, not assumed). `ADMIN_TRUST` is the one list of the two. */
const ADMIN_TRUST = [false, true];
const modesFor = (def) => (def.readOnly
  ? ADMIN_TRUST.map((admin) => ({ dry: false, admin }))
  : [].concat(...ADMIN_TRUST.map((admin) => [{ dry: true, admin }, { dry: false, admin }])));

/* The walk. `shapes` are the shapes to use; `allKinds` the names of those that use all seven kinds of guess at every place (the others take
   one kind per place, in turn, so that each kind is used at about a seventh of the places). Returns { problems, sent }. */
async function walk({ Commands, reseed, shapes, allKinds, commands, guesses, forms, namesake }) {
  const GS = guesses || GUESSES;
  const problems = []; let sent = 0; let turn = 0;
  const own = ownWords(Commands);
  const check = async (def, spot, shape, g, p, mode) => {
    const name = def.name;
    const a = await send(Commands, reseed, def, name, p.rin, mode);
    const b = await send(Commands, reseed, def, name, p.win, mode);
    sent += 2;
    const label = `${where(name, spot)} [${g.kind}, ${shape.name}] ${mode.dry ? 'dry run' : 'real run'}${mode.admin ? ' with Admin Mode' : ''}`;
    let ja = JSON.stringify(a); let jb = JSON.stringify(b);
    // A number the caller sent may be written back as a number (a page's offset): it is its own, and nothing but that number tells a right guess from a wrong one.
    if (shape.name === 'as an integer' || shape.name === 'integers inside a list of 500') {
      ja = ja.split(String(Number(digitsOf(g.right)))).join('N');
      jb = jb.split(String(Number(digitsOf(g.wrong)))).join('N');
      // A price worked out from a number the caller sent (a service entry's quantity times its rate) is a JSON number made of that number: it is
      // its own too (what steers it is covered by `steeredWalk`, which holds the request and varies what is stored).
      if (spot.as === 'number') {
        const total = (j) => j.replace(/"(total|subtotal|totalBeforeTax)":-?[0-9.e+]+/g, '"$1":N');
        ja = total(ja); jb = total(jb);
      }
    }
    // A date or a time the caller sent may come back as the date or the time it is (a day of a repeat, say). That is its own, and what tells a right guess
    // from a wrong one is what is made of it: a stored value hidden where the other is not. So the days and times are made alike before they are compared.
    if (g.echoOk) {
      const alike = (j) => j.replace(/\d{4}-\d{2}-\d{2}/g, 'D').replace(/\b\d{1,2}[./]\d{1,2}[./]\d{4}\b/g, 'D').replace(/\b\d{2}:\d{2}\b/g, 'T');
      ja = alike(ja); jb = alike(jb);
    }
    if (ja !== jb) problems.push(`${label}: a right guess reads differently\n    right: ${ja.slice(0, 260)}\n    wrong: ${jb.slice(0, 260)}`);
    // A guess written as a date or a time is a date or a time, which an answer may carry (`echoOk`); it is still told apart by nothing.
    const l = textLeaks(ja, g.echoOk ? null : g.right, forms);
    if (l.length) problems.push(`${label}: the answer holds ${JSON.stringify(l)}`);
    const back = writtenBack(a, name, p.rin, own);
    if (back.length) problems.push(`${label}: the answer repeats ${JSON.stringify(back.slice(0, 3).map((t) => t.slice(0, 40)))}`);
  };
  for (const def of Commands.list({ assistant: true })) {
    if (commands && !commands.includes(def.name)) continue;
    let base = sample(def.inputSchema);
    // `namesake`: every command that takes a person's name and identifiers in one request is sent with the name of a person on record too,
    // so the namesake question is asked whatever the guess is (review of 1.16.0, B1). Others are left out of that walk.
    if (namesake) { base = namesake(def, base); if (!base) continue; }
    for (const spot of places(def.inputSchema, [], [])) {
      for (const shape of shapes) {
        turn += 1;
        const kinds = allKinds.includes(shape.name) ? GS : [GS[turn % GS.length]];
        for (const g of kinds) {
          if (g.skipFormat && formatAt(def.inputSchema, spot.trail) === g.skipFormat) continue;
          const made = shape.make(g, spot);
          if (!made) continue;
          const rp = adjust(shape, spot, made.right); const wp = adjust(shape, spot, made.wrong);
          const p = { rin: put(base, def.inputSchema, spot, rp), win: put(base, def.inputSchema, spot, wp) };
          for (const mode of modesFor(def)) await check(def, spot, shape, g, p, mode);
        }
      }
    }
  }
  return { problems, sent };
}

// The name of the command is a place too.
async function walkNames({ Commands, reseed, shapes }) {
  const problems = []; let sent = 0; const own = ownWords(Commands);
  for (const shape of shapes) {
    for (const g of GUESSES) {
      const made = shape.make(g, { trail: [], as: 'string' });
      if (!made) continue;
      const rn = `x.${made.right.value}`; const wn = `x.${made.wrong.value}`;
      for (const admin of ADMIN_TRUST) {
      const a = await Commands.runExternal(rn, {}, {}, { admin });
      const b = await Commands.runExternal(wn, {}, {}, { admin });
      sent += 2;
      const label = `a command named by a guess [${g.kind}, ${shape.name}]${admin ? ' with Admin Mode' : ''}`;
      if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(`${label}: reads differently\n    right: ${JSON.stringify(a).slice(0, 200)}\n    wrong: ${JSON.stringify(b).slice(0, 200)}`);
      if (leaks(a, g.right).length) problems.push(`${label}: the answer holds a guess`);
      if (writtenBack(a, rn, {}, own).length) problems.push(`${label}: the answer repeats the name`);
      if (!(a.ok === false && a.errors && a.errors[0].code === 'unknown-command')) problems.push(`${label}: not refused as an unknown command`);
      }
    }
  }
  return { problems, sent };
}


/* A request that names a person already on record (Alice Levi, who holds the guesses) in the same request that carries identifiers: people.create and people.update (a
   rename onto the namesake) and projects.create with a new PI. Returns the input, or null for a command that has no such place. */
const IDENTIFIERS = ['email', 'mobile', 'workId', 'orcid', 'otherId'];
function withNamesake(def, base) {
  const props = (def.inputSchema && def.inputSchema.properties) || {};
  const hasIds = (o) => IDENTIFIERS.some((k) => o && o[k]);
  if (props.name && hasIds(props)) return Object.assign(clone(base), { name: 'Alice Levi' }, props.id ? { id: 2 } : {});
  const pi = props.newPi && props.newPi.properties;
  if (pi && pi.firstName && hasIds(pi)) return Object.assign(clone(base), { newPi: Object.assign({}, base.newPi, { firstName: 'Alice', lastName: 'Levi' }) });
  return null;
}

/* ---------------- steered numbers: a count, a total, an amount, a duration the request can produce ----------------
   The other walks send a guess and compare a right one with a wrong one. This one turns it round: the REQUEST is fixed and what is STORED
   varies. A number a request can steer (how many bookings are in a window it chose, a total, the sum of an hour's rate, a page offset) is
   readable as a JSON number in the answer. So if it also appeared inside a TEXT that is hidden by value ("1 booking shown of 1220"), a person
   whose Work ID is 1220 would turn it into "[hidden]" and one whose Work ID is 1221 would not: one call a number, no Allow, and the count
   confirms the guess. The rule (owner's ruling D1, fifth review): in the assistant's copy a number travels only as a JSON number (which is
   never scrubbed) or inside a text that is stored verbatim. `steeredWalk` runs each request once with contact values that equal no number in
   the answer and once for each number the answer holds, stored as a Work ID, an Other ID and a mobile number, and every answer must be
   identical, byte for byte. */

const LETTERS = (n) => { let s = ''; let k = n; do { s = String.fromCharCode(97 + (k % 26)) + s; k = Math.floor(k / 26); } while (k > 0); return s; };

// Enough records for a count of four digits to be reachable from every lookup that counts. Names carry no digits, so no stored text
// holds a number the answer might also hold.
function plantSteered(DB) {
  DB.run('BEGIN');
  try {
    // Three people whose contact values the walk sets (see setSteered); the first is Eli Empty of the contact-data seed.
    DB.run("INSERT INTO people (id,name,type) VALUES (6,'Steer Six','PhD'),(7,'Steer Seven','PhD')");
    DB.run("INSERT INTO instruments (id,name,kind,status,location,cost,cost_unit,min_duration_mins,max_duration_mins,min_gap_mins,min_notice_hours) VALUES (2,'Pricey','Confocal','Available','Room B',1221.5,'time',30,900,15,1)");
    for (let i = 0; i < 1010; i++) DB.run('INSERT INTO instruments (name,kind,status,cost,cost_unit) VALUES (?,?,?,?,?)', ['Extra ' + LETTERS(i), 'Confocal', 'Available', 10, 'time']);
    for (let i = 0; i < 1020; i++) DB.run('INSERT INTO grants (name,number) VALUES (?,?)', ['Grant ' + LETTERS(i), 'g' + LETTERS(i)]);
    for (let i = 0; i < 1050; i++) DB.run("INSERT INTO projects (title,code,status,priority) VALUES (?,?,'Active','High')", ['Project ' + LETTERS(i), 'x' + LETTERS(i)]);
    for (let i = 0; i < 1100; i++) DB.run("INSERT INTO people (name,type,organization) VALUES (?,'PhD','Levi Lab')", ['Person ' + LETTERS(i)]);
    // 20 bookings a day for 65 days from 2026-01-01: 1,220 of them are in the first 61 days. Each holds instrument 1 and has Alice attending.
    for (let i = 0; i < 1300; i++) {
      const day = new Date(Date.UTC(2026, 0, 1 + Math.floor(i / 20))).toISOString().slice(0, 10);
      DB.run("INSERT INTO meetings (project_id,title,date,start_time,end_time,total_cost,category,attendees) VALUES (1,'Run',?,?,?,12.35,'consult','Alice Levi')", [day, '09:00', '09:30']);
      const id = DB.row('SELECT last_insert_rowid() AS id').id;
      DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (?,1,0,12.35)', [id]);
      DB.run('INSERT INTO meeting_people (meeting_id,person_id) VALUES (?,1)', [id]);
    }
    for (let i = 0; i < 1150; i++) DB.run("INSERT INTO service_entries (project_id,person_id,instrument_id,date,description,qty,unit,rate,total_cost) VALUES (1,2,1,?,'Prep',1,'hour',45,45)", ['2026-02-' + String(1 + (i % 27)).padStart(2, '0')]);
    for (let i = 0; i < 1200; i++) DB.run('INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES (?,?,?,?,?,?,?)', ['2026-03-01T08:00:00.000Z', 'ui', 'bookings.update', 'meetings', 1, 'Booking saved', '{}']);
    DB.run('COMMIT');
  } catch (e) { DB.run('ROLLBACK'); throw e; }
}

// The requests that can reach a four-digit number: counts of a window it chose (a day more or less moves the count by twenty), the count and
// the sum of a project, a price, a duration, a page.
const STEERED_REQUESTS = [
  ['bookings.list', { from: '2026-01-01', to: '2026-03-01', limit: 1 }],
  ['bookings.list', { from: '2026-01-01', to: '2026-03-02', limit: 1 }],
  ['bookings.list', { from: '2026-01-01', to: '2026-03-03', limit: 3, offset: 1216 }],
  ['bookings.list', { from: '2026-01-01', to: '2026-03-02', instrumentId: 1, personId: 1, limit: 1 }],
  ['instruments.schedule', { instrumentId: 1, from: '2026-01-01', to: '2026-03-02', limit: 2 }],
  ['instruments.schedule', { instrumentId: 1, from: '2026-01-02', to: '2026-03-03', limit: 2 }],
  ['serviceEntries.list', { limit: 1 }],
  ['serviceEntries.list', { from: '2026-02-01', to: '2026-02-27', projectId: 1, limit: 2 }],
  ['changes.list', { limit: 1 }],
  ['changes.list', { entity: 'bookings', limit: 2, offset: 1195 }],
  ['people.find', { limit: 1 }],
  ['people.find', { organization: 'Levi Lab', limit: 1, offset: 1094 }],
  ['people.find', { query: 'Person', limit: 2 }],
  ['instruments.find', { limit: 1 }],
  ['instruments.find', { query: 'Extra', limit: 1 }],
  ['grants.find', { limit: 1 }],
  ['projects.find', { limit: 1 }],
  ['projects.find', { query: 'Project', limit: 1, offset: 1048 }],
  ['people.get', { id: 1 }],
  ['instruments.get', { id: 1 }],
  ['instruments.get', { id: 2 }],
  ['projects.get', { id: 1 }],
  ['projects.get', { id: 1, from: '2026-01-01', to: '2026-03-02' }],
  ['bookings.get', { id: 1 }],
  ['bookings.price', { title: 't', date: '2026-12-20', start: '09:00', end: '10:00', instruments: [{ id: 2 }] }],
  ['bookings.price', { title: 't', date: '2026-12-20', start: '09:00', end: '10:30', instruments: [{ id: 2 }, { id: 1 }], staff: [{ id: 2 }], manualDiscountPct: 5 }],
  ['bookings.price', { title: 't', date: '2026-12-20', start: '09:00', end: '12:10', instruments: [{ id: 2 }] }],
  ['serviceEntries.price', { staffId: 2, qty: 0.4, unit: 'hour', rate: 1220 }],
  ['serviceEntries.price', { id: 1, qty: 12.2 }],
  ['bookings.conflicts', { date: '2026-02-03', start: '09:00', end: '09:30', instrumentIds: [1, 2] }],
  ['bookings.conflicts', { date: '2026-12-20', start: '00:00', end: '20:20', instrumentIds: [2], repeatUntil: '2027-01-17' }],
  ['lists.get', {}],
  ['lists.get', { name: 'labs' }],
  ['lists.get', { name: 'booking-category' }],
  ['categories.get', {}],
  ['categories.get', { category: 'consult' }],
  ['facility.now', {}]
];

/* Instrument limits of four digits or more, and the bookings that trip them (on top of plantSteered): a stored limit that equals a contact value must not
   read differently inside a clash than it does as a number elsewhere (owner's ruling D1, sixth review). */
function plantLimits(DB) {
  DB.run("UPDATE instruments SET min_duration_mins=1440, status='Down' WHERE id=2");
  DB.run('UPDATE instruments SET max_duration_mins=1220, min_gap_mins=1234, min_notice_hours=12345 WHERE id=3');
  DB.run("INSERT INTO meetings (project_id,title,date,start_time,end_time,total_cost,category) VALUES (1,'Early','2027-03-01','00:00','00:30',0,'consult')");
  const id = DB.row('SELECT last_insert_rowid() AS id').id;
  DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (?,3,0,0)', [id]);
}

// The requests that reach every kind of clash with limits of four digits, a clash with a stored booking, a series and a status warning.
const CLASH_REQUESTS = [
  ['bookings.conflicts', { date: '2027-03-01', start: '08:00', end: '09:00', instrumentIds: [2] }],
  ['bookings.conflicts', { date: '2027-03-01', start: '08:00', end: '23:00', instrumentIds: [3] }],
  ['bookings.conflicts', { date: '2027-03-01', start: '08:00', end: '09:00', instrumentIds: [3] }],
  ['bookings.conflicts', { date: '2026-02-03', start: '09:00', end: '09:30', instrumentIds: [1, 2], staffIds: [2] }],
  ['bookings.conflicts', { date: '2027-03-01', start: '08:00', end: '09:00', instrumentIds: [2, 3], repeatUntil: '2027-03-15' }],
  ['bookings.conflicts', { date: '2027-03-01', start: '08:00', end: '09:00', instrumentIds: [3], excludeId: 1 }]
];

// Every number a result holds, as the texts a stored value could be written as: the number, the number without its sign or its point, the
// way an amount is written to the cent, with a separator for thousands, and the digits of any number inside a text. Ids are left out (a key
// named id, or ending in Id or Ids): a row's own id is not a count, a total or an amount the request steers.
function numbersIn(value, out, key) {
  const isId = key != null && /(^|[a-z])(id|ids)$/i.test(String(key)) || key === 'asOf';
  if (typeof value === 'number' && Number.isFinite(value) && !isId) {
    const n = Math.abs(value);
    out.add(String(n)); out.add(n.toFixed(2)); out.add(String(n).replace('.', ''));
    out.add(n.toFixed(2).replace('.', ''));
    if (n >= 1000) { out.add(n.toLocaleString('en-US')); out.add(n.toLocaleString('en-US', { minimumFractionDigits: 2 })); }
    if (n >= 100) out.add(String(Math.round(n)).padStart(4, '0'));
  } else if (typeof value === 'string') {
    (value.match(/\d+/g) || []).forEach((d) => { if (d.length >= 3) out.add(d); });
  } else if (Array.isArray(value)) value.forEach((v) => numbersIn(v, out, key));
  else if (value && typeof value === 'object') Object.keys(value).forEach((k) => numbersIn(value[k], out, k));
  return out;
}

// The contact values of the three people the walk varies (an Other ID, a Work ID and a mobile number), set to one value.
const STEER_PEOPLE = [[4, 'work_id'], [6, 'other_id'], [7, 'mobile']];
function setSteered(DB, value) {
  STEER_PEOPLE.forEach(([id, col]) => DB.run(`UPDATE people SET ${col}=? WHERE id=?`, [value, id]));
}
const NEUTRAL = '7391';

async function steeredWalk({ Commands, DB, requests, limit, admin }) {
  const problems = []; let sent = 0; let compared = 0;
  const granted = admin === true;      // owner's ruling A2: the same walk with Admin Mode granted to the caller
  for (const [name, input] of requests || STEERED_REQUESTS) {
    // The numbers this answer holds, read with contact values shown (a hidden answer would hide the very text they are in).
    setSteered(DB, NEUTRAL);
    const shown = await Commands.runExternal(name, input, {}, { admin: granted, contacts: true });
    const numbers = [...numbersIn(shown, new Set())].filter((n) => n.replace(/\D/g, '').length >= 4 && n !== NEUTRAL && !/^0+$/.test(n)).sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
    const base = JSON.stringify(await Commands.runExternal(name, input, {}, { admin: granted }));
    sent += 2;
    if (!shown.ok) problems.push(`${name} ${JSON.stringify(input)}: the request is refused (${JSON.stringify(shown.errors)})`);
    for (const n of numbers.slice(0, limit || 60)) {
      setSteered(DB, n);
      const got = JSON.stringify(await Commands.runExternal(name, input, {}, { admin: granted }));
      sent += 1; compared += 1;
      if (got !== base) problems.push(`${name} ${JSON.stringify(input)} with a stored contact value of ${JSON.stringify(n)}:\n    stored a number elsewhere: ${base.slice(0, 220)}\n    stored this number:        ${got.slice(0, 220)}`);
    }
  }
  setSteered(DB, NEUTRAL);
  return { problems, sent, compared };
}

module.exports = { withNamesake, ADMIN_TRUST, plantSteered, plantLimits, CLASH_REQUESTS, steeredWalk, numbersIn, STEERED_REQUESTS, NEUTRAL, setSteered, GUESSES, FORMS, SHAPES, DATED, DATE_SHAPES, adjust, sample, places, put, where, leaks, clone, candidates, variant, squash, ownWords, requestTokens, writtenBack, send, modesFor, walk, walkNames };
