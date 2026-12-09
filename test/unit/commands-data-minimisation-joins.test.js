/* commands-data-minimisation-joins.test.js — a word of the answer joined to stored text, or a stored limit, confirms nothing (owner's ruling D1, sixth review).
 *
 * The rule: while "Let the Assistant See Contact Details" is off, no contact value of a registered person reaches the assistant, and the assistant
 * cannot CONFIRM a guessed value without a person's Allow.
 *
 * What the sixth review found. The clash sentences of bookings.conflicts ("Scope is already booked 09:00-10:00 on "1220 review"", "Scope requires
 * a minimum booking duration of 1440 minutes") were hidden by value as ONE string. (a) A contact value is compared by its letters and digits with the
 * spaces and the punctuation ignored, so an Other ID "ON1220" is a word of the sentence ("on") joined to the start of a stored title: the title
 * read "[hidden]" exactly when the title was "1220 review", and a value like "BOOKED0930" confirmed a start time the same way. (b) A stored limit of
 * four digits or more that equals a person's all-digit Work ID read "[hidden]" inside the sentence while the same number is readable as a number
 * elsewhere. Both are one cause: a sentence joins fixed words and numbers to stored text, and a contact value can be any alphanumeric run across
 * the joints. So, while contacts are hidden, the clash is not given as a sentence: it is a kind, a fixed sentence for the kind that holds no stored
 * text and no number, and its pieces, each stored text a value of its own (hidden by value on its own) and each limit a JSON number.
 *
 * What is tested here:
 *   1. the two reproductions, written out;
 *   2. the JOIN WALK: for every request on a rich dataset, every alphanumeric join of one to three adjacent pieces of what the answer holds (a fixed
 *      word and stored text, stored text and a number, a number and a unit, and every number alone) is planted, one at a time, as the Work ID, the Other
 *      ID or the mobile number of a person, and the assistant's answer must be IDENTICAL, byte for byte, to the answer when no such value is stored.
 *      (A join that lies wholly inside ONE stored text is left out: a contact value that equals a stored name hides that name, which is the documented
 *      cost of hiding by value, N1, and says nothing about a guess.) Zero differences are allowed;
 *   3. the walk can see the problem: a command that builds a sentence out of a fixed word and a stored title is caught;
 *   4. the steered walk (helpers/differential.js) over the clashes: every number an answer holds, stored as a contact value, changes nothing.
 *
 * Booted once, wiped between tests (every database boot keeps its heap for the process).
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { seedContacts } = require('./helpers/contact-data');
const D = require('./helpers/differential');

let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });
beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); });

const HIDE = { admin: false };
const SHOW = { admin: false, contacts: true };
const ext = (name, input, trusted) => Commands.runExternal(name, input, {}, trusted || HIDE);
const H = '[hidden]';

// Only the person whose contact values the tests set; everyone else keeps the seed's. He has a value in each of the three fields all the time
// (the answer says whether a person has one: "[hidden]" or empty), so what a test plants replaces a value and never adds one.
const setContact = (col, value) => DB.run(`UPDATE people SET ${col}=? WHERE id=4`, [value]);
const clearContacts = () => DB.run("UPDATE people SET work_id='QX-4417-R', other_id='QX-5528-S', mobile='059-111-2233', email='', orcid='' WHERE id=4");

describe('1. the reproductions', () => {
  const REQ = { date: '2026-06-10', start: '09:00', end: '10:00', instrumentIds: [1], staffIds: [2] };

  test('(a) an Other ID "ON1220" does not tell a booking titled "1220 review" from one titled "1221 review"', async () => {
    const answer = async (title, other) => {
      DB.run('UPDATE meetings SET title=? WHERE id=1', [title]);
      setContact('other_id', other);
      return JSON.stringify(await ext('bookings.conflicts', REQ));
    };
    for (const guess of ['ON1220', 'on 1220', 'ON-1220', 'ISON1220']) {
      const right = await answer('1220 review', guess);
      const wrong = await answer('1221 review', guess);
      const none = await answer('1220 review', 'ZZ9999');
      assert.equal(right, none, guess);
      assert.equal(wrong.replace(/1221/g, '1220'), none, guess);
      assert.ok(right.includes('1220 review'), 'the stored title is given, as a text of its own');
    }
  });

  test('(a) the same through the times: "BOOKED0930" and "booked 09:30" confirm no start time', async () => {
    DB.run("UPDATE meetings SET start_time='09:30', end_time='10:30' WHERE id=1");
    const none = JSON.stringify(await ext('bookings.conflicts', REQ));
    for (const guess of ['BOOKED0930', 'booked 0930', 'ALREADYBOOKED0930', 'booked09301030']) {
      setContact('other_id', guess);
      assert.equal(JSON.stringify(await ext('bookings.conflicts', REQ)), none, guess);
    }
    clearContacts();
    assert.equal(JSON.stringify(await ext('bookings.conflicts', REQ)), none);
  });

  test('(b) a stored limit of 1440 minutes equal to a Work ID is a number, as it is everywhere else, and nothing is hidden', async () => {
    DB.run('UPDATE instruments SET min_duration_mins=1440, min_gap_mins=1440, max_duration_mins=1440, min_notice_hours=9999 WHERE id=1');
    const ask = () => ext('bookings.conflicts', { date: '2027-03-01', start: '09:00', end: '09:30', instrumentIds: [1] });
    for (const id of ['1440', '9999', '01440', '1,440']) {
      DB.run("UPDATE people SET work_id='7391' WHERE id=4");
      const base = JSON.stringify(await ask());
      setContact('work_id', id);
      const got = await ask();
      assert.equal(JSON.stringify(got), base, id);
      const text = JSON.stringify(got);
      assert.ok(!text.includes(H), `${id}: ${text}`);
      assert.ok(got.data.clashes.some((c) => c.kind === 'min-duration' && c.minutes === 1440), 'the limit is read as a number');
      assert.ok(got.data.clashes.some((c) => c.kind === 'min-notice' && c.hours === 9999));
    }
    // and the instrument's own record gives the same number, as before
    assert.equal((await ext('instruments.get', { id: 1 })).data.instrument.bookingConstraints.minDurationMins, 1440);
  });

  test('no clash is a sentence: the answer holds the fixed sentence of each kind, no stored text inside it and no number', async () => {
    DB.run('UPDATE instruments SET min_duration_mins=1440, max_duration_mins=20, min_gap_mins=45, min_notice_hours=9999, status=\'Down\' WHERE id=1');
    DB.run("INSERT INTO meetings (id,project_id,title,date,start_time,end_time,total_cost,category) VALUES (2,1,'Next','2026-06-10','10:20','10:50',0,'consult')");
    DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (2,1,0,0)');
    const r = await ext('bookings.conflicts', { date: '2026-06-10', start: '10:05', end: '10:35', instrumentIds: [1], staffIds: [2] });
    const kinds = r.data.clashes.map((c) => c.kind);
    assert.deepEqual(kinds, ['instrument-booked', 'staff-booked', 'min-duration', 'max-duration', 'min-gap', 'min-notice'].filter((k) => kinds.includes(k)));
    ['min-duration', 'max-duration', 'min-gap', 'min-notice'].forEach((k) => assert.ok(kinds.includes(k), k));
    r.data.clashes.forEach((c) => {
      assert.ok(c.says && !/\d/.test(c.says), c.says);
      assert.ok(!c.says.includes('Scope') && !c.says.includes('Ben'));
    });
    assert.ok(!('conflicts' in r.data) && !('instrumentStatus' in r.data) && !('staffAdvisory' in r.data) && !('repeatAdvisory' in r.data));
    assert.deepEqual(r.data.unavailable, [{ instrument: 'Scope', status: 'Down' }]);
  });

  test('a person at the app and an assistant allowed contact details read the sentences, and only the sentences, exactly as before', async () => {
    DB.run('UPDATE instruments SET min_duration_mins=1440, status=\'Down\' WHERE id=1');
    const expected = ['Scope is already booked 09:00–10:00 on "Imaging"', 'Ben Carmel is already booked 09:00–10:00 on "Imaging"', 'Scope requires a minimum booking duration of 1440 minutes'];
    const person = Commands.run('bookings.conflicts', REQ, { actor: 'ui' });
    assert.deepEqual(person.data.conflicts, expected);
    assert.deepEqual(person.data.instrumentStatus, ['Scope is currently marked "Down"']);
    assert.deepEqual(Object.keys(person.data), ['timesGiven', 'occurrences', 'conflicts', 'instrumentStatus', 'staffAdvisory', 'repeatAdvisory', 'byDate']);
    assert.deepEqual(person.data.byDate, [{ date: '2026-06-10', conflicts: expected }]);
    const shown = await ext('bookings.conflicts', REQ, SHOW);
    assert.deepEqual(shown.data, person.data);
    assert.equal(shown.message, person.message);
  });
});

/* ---------------- the join walk ---------------- */

const norm = (t) => String(t).toLowerCase().replace(/[^a-z0-9]/g, '');
const tokensOf = (t) => String(t).match(/[A-Za-z0-9]+/g) || [];

// A rich dataset: clashes of every kind, a status warning, a quote, and the seed's people, notes, grants and history.
function rich() {
  DB.run("UPDATE instruments SET min_duration_mins=1440, max_duration_mins=45, min_gap_mins=45, min_notice_hours=9999, status='Down' WHERE id=1");
  DB.run("INSERT INTO instruments (id,name,kind,status,location,cost,cost_unit,min_duration_mins,max_duration_mins,min_gap_mins,min_notice_hours) VALUES (2,'Pricey','Confocal','Maintenance','Room B',1221.5,'sample',30,900,15,1)");
  DB.run("INSERT INTO meetings (id,project_id,title,date,start_time,end_time,total_cost,category) VALUES (2,1,'1220 review','2026-06-10','10:20','10:50',0,'consult')");
  DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (2,1,0,0)');
  DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (2,2,0,0)');
  DB.run("INSERT INTO meeting_staff (meeting_id,person_id,start_time,end_time,line_cost) VALUES (2,2,'','',0)");
  DB.run("INSERT INTO pricing_tiers (id,name,overhead_pct) VALUES (1,'Gold',12.5)");
  // retired records: a name is shown with the code's own words after it ("Rina Shalev (Retired)")
  DB.run("INSERT INTO instruments (id,name,kind,status,location,cost,cost_unit,is_retired) VALUES (3,'Old Zeiss','Confocal','Available','Room C',10,'time',1)");
  DB.run("INSERT INTO people (id,name,type,organization,is_retired) VALUES (6,'Rita Retiree','PhD','Levi Lab',1)");
  DB.run("INSERT INTO projects (id,title,code,status,priority,pi_id) VALUES (2,'Second','P-2','Active','High',6)");
  DB.run('INSERT INTO meeting_people (meeting_id,person_id) VALUES (2,3)');
}

const REQUESTS = [
  ['bookings.conflicts', { date: '2026-06-10', start: '09:30', end: '10:15', instrumentIds: [1, 2], staffIds: [2] }],
  ['bookings.conflicts', { date: '2026-06-10', start: '10:05', end: '10:15', instrumentIds: [1] }],
  ['bookings.conflicts', { date: '2026-06-10', start: '10:05', end: '10:15', instrumentIds: [1, 2], repeatUntil: '2026-06-17' }],
  ['bookings.conflicts', { date: '2027-03-01', start: '09:00', end: '09:30', instrumentIds: [1, 2], staffIds: [2], category: 'consult' }],
  ['bookings.conflicts', { date: '2026-06-10', start: '10:30', end: '10:10', instrumentIds: [1] }],
  ['bookings.price', { title: 't', date: '2027-03-01', start: '09:00', end: '10:30', instruments: [{ id: 1 }, { id: 2, amount: 5 }], staff: [{ id: 2 }], groupOrg: 'Levi Lab' }],
  ['bookings.price', { id: 1, title: 'again' }],
  ['bookings.price', { id: 2, title: 'again', instruments: [{ id: 2 }] }],
  ['serviceEntries.price', { staffId: 2, qty: 0.4, unit: 'hour', rate: 100 }],
  ['serviceEntries.price', { id: 1, qty: 1.1 }],
  ['serviceEntries.price', { id: 1, unit: 'sample' }],
  ['people.find', { query: 'a' }],
  ['people.find', { organization: 'Levi Lab' }],
  ['people.find', { includeRetired: true }],
  ['instruments.find', { includeRetired: true }],
  ['instruments.get', { id: 3 }],
  ['people.get', { id: 3 }],
  ['people.get', { id: 6 }],
  ['people.get', { id: 1 }],
  ['people.get', { id: 2 }],
  ['instruments.find', {}],
  ['instruments.get', { id: 1 }],
  ['instruments.get', { id: 2 }],
  ['instruments.schedule', { instrumentId: 1, from: '2026-06-01', to: '2026-06-30' }],
  ['projects.find', {}],
  ['projects.get', { id: 1 }],
  ['bookings.list', { from: '2026-06-01', to: '2026-06-30' }],
  ['bookings.get', { id: 1 }],
  ['bookings.get', { id: 2 }],
  ['grants.find', {}],
  ['serviceEntries.list', {}],
  ['changes.list', { includeInput: true }],
  ['lists.get', {}],
  ['lists.get', { name: 'labs' }],
  ['lists.get', { name: 'pricing-tiers' }],
  ['lists.get', { name: 'booking-category' }],
  ['categories.get', {}],
  ['categories.get', { category: 'consult' }],
  ['facility.now', {}]
];

// Every leaf of an answer, and the pieces a join may be made of: the alphanumeric tokens of each text and the digits of each number, in
// order, per container (so the pieces of one object stand next to one another as they would in a sentence).
function pieces(value, out) {
  const flat = [];
  const take = (v) => {
    if (typeof v === 'string') tokensOf(v).forEach((t) => flat.push(t));
    else if (typeof v === 'number' && Number.isFinite(v)) flat.push(String(Math.abs(v)).replace('.', ''));
  };
  if (Array.isArray(value)) value.forEach((x) => { take(x); pieces(x, out); });
  else if (value && typeof value === 'object') Object.keys(value).forEach((k) => { take(value[k]); pieces(value[k], out); });
  else take(value);
  if (flat.length) out.push(flat);
  return out;
}

function candidatesFrom(answers, hay) {
  const found = new Set();
  const runs = [];
  answers.forEach((a) => pieces(a, runs));
  runs.forEach((flat) => {
    for (let i = 0; i < flat.length; i++) {
      for (let n = 1; n <= 3 && i + n <= flat.length; n++) {
        const join = flat.slice(i, i + n).join('');
        const c = norm(join);
        if (c.length < 4 || c.length > 48) continue;
        // a join that lies inside one stored text hides that text, and says nothing about a guess
        if (hay.includes(c)) continue;
        found.add(join);
      }
    }
  });
  return [...found].sort();
}

const storedTexts = () => {
  const out = [];
  // the built-in terms of the lists (statuses, modalities, categories ...) stand where stored terms stand: a contact value equal to one hides it (N1)
  const walk = (v) => { if (typeof v === 'string') out.push(norm(v)); else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') Object.keys(v).forEach((k) => walk(v[k])); };
  walk(globalThis.CONST);
  DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").forEach(({ name }) => {
    DB.rows(`SELECT * FROM ${name}`).forEach((row) => Object.keys(row).forEach((k) => {
      // (the change history's actor, command and entity are words the code wrote, not text: they must not excuse a join)
      if (name === 'change_log' && ['actor', 'command', 'entity'].includes(k)) return;
      if (typeof row[k] === 'string') out.push(norm(row[k]));
    }));
  });
  return '|' + out.join('|') + '|';
};

async function joinWalk(requests, perRequest) {
  const hay = storedTexts();
  const problems = []; let sent = 0; let planted = 0;
  for (const [name, input] of requests) {
    clearContacts();
    const base = JSON.stringify(await ext(name, input));
    const shown = await ext(name, input, SHOW);
    assert.equal(shown.ok, true, `${name} ${JSON.stringify(input)}: ${JSON.stringify(shown.errors)}`);
    // the pieces of what the answer holds when it may show everything, of what the assistant is given, and of what a person reads
    const person = Commands.run(name, input, { actor: 'ui' });
    let list = candidatesFrom([shown.data, JSON.parse(base).data, person.data], hay);
    if (perRequest && list.length > perRequest) {
      // every number and every join that holds a digit is kept; the rest is thinned evenly
      const must = list.filter((c) => /\d/.test(c));
      const rest = list.filter((c) => !/\d/.test(c));
      const keep = Math.max(0, perRequest - must.length);
      list = must.concat(rest.filter((c, i) => i % Math.ceil(rest.length / Math.max(1, keep)) === 0));
    }
    for (const c of list) {
      const cols = /^\d+$/.test(c) ? ['work_id', 'other_id', 'mobile'] : ['other_id', 'work_id'];
      for (const col of cols) {
        clearContacts(); setContact(col, c);
        const got = JSON.stringify(await ext(name, input));
        sent += 1; planted += 1;
        if (got !== base) problems.push(`${name} ${JSON.stringify(input).slice(0, 90)} with ${col} = ${JSON.stringify(c)}:\n    none: ${base.slice(0, 240)}\n    this: ${got.slice(0, 240)}`);
      }
    }
  }
  clearContacts();
  return { problems, sent, planted };
}

describe('2. the join walk: every join of the answer\'s own pieces, planted as a contact value, changes nothing', () => {
  test('every request on a rich dataset, every join of one to three adjacent pieces, as a Work ID, an Other ID and a mobile number', async () => {
    rich();
    const { problems, sent } = await joinWalk(REQUESTS, 70);
    assert.ok(sent > 1500, `planted only ${sent}`);
    assert.deepEqual(problems.slice(0, 5), [], `${problems.length} problem(s) in ${sent} requests`);
  });

  test('the same with Admin Mode granted to the caller (a lookup does not read it, and that is checked)', async () => {
    rich();
    const hay = storedTexts();
    const problems = [];
    for (const [name, input] of REQUESTS.filter(([n]) => /^bookings\.(conflicts|price)$/.test(n))) {
      clearContacts();
      const base = JSON.stringify(await ext(name, input, { admin: true }));
      const list = candidatesFrom([(await ext(name, input, { admin: true, contacts: true })).data], hay).slice(0, 40);
      for (const c of list) {
        clearContacts(); setContact('other_id', c);
        if (JSON.stringify(await ext(name, input, { admin: true })) !== base) problems.push(`${name} ${c}`);
      }
    }
    assert.deepEqual(problems, []);
  });

  test('the walk can see the problem: a lookup that builds a sentence of a fixed word and a stored title is caught, and the structured form is not', async () => {
    rich();
    Commands.define({
      name: 'test.sentence', title: 'A Sentence', description: 'Joins a fixed word to a stored title.', readOnly: true, fromRequest: true,
      assistantKeep: ['note'], input: { type: 'object', properties: {} },
      run: () => ({ message: 'x', data: { note: `Booked on "${DB.row('SELECT title FROM meetings WHERE id=2').title}"` } })
    });
    Commands.define({
      name: 'test.pieces', title: 'Pieces', description: 'Gives the stored title on its own.', readOnly: true, fromRequest: true,
      assistantKeep: ['title'], input: { type: 'object', properties: {} },
      run: () => ({ message: 'x', data: { word: 'on', title: DB.row('SELECT title FROM meetings WHERE id=2').title } })
    });
    const caught = await joinWalk([['test.sentence', {}]], 0);
    assert.ok(caught.problems.length > 0, 'ON1220 hides the title inside the sentence');
    const fine = await joinWalk([['test.pieces', {}]], 0);
    assert.deepEqual(fine.problems, []);
  });
});

describe('4. the steered walk over the clashes: every number the answer holds, stored as a contact value, changes nothing', () => {
  test('limits of four digits (minutes, gaps, hours of notice), a quote and a clash day, with and without Admin Mode', async () => {
    D.plantSteered(DB);
    D.plantLimits(DB);
    for (const admin of [false, true]) {
      const { problems, sent, compared } = await D.steeredWalk({ Commands, DB, requests: D.CLASH_REQUESTS, admin });
      assert.ok(compared >= 12, `compared only ${compared} (sent ${sent})`);
      assert.deepEqual(problems.slice(0, 5), [], `${problems.length} problem(s) in ${sent} requests`);
    }
  });

  test('the walk sees a limit written into a sentence: the same limits through a command that writes them as text are caught', async () => {
    D.plantSteered(DB);
    D.plantLimits(DB);
    Commands.define({
      name: 'test.limitText', title: 'Limit Text', description: 'Writes a stored limit into a text of its data.', readOnly: true, fromRequest: true,
      assistantKeep: ['note'], input: { type: 'object', properties: {} },
      run: () => ({ message: 'x', data: { note: `Pricey requires a minimum booking duration of ${DB.row('SELECT min_duration_mins AS m FROM instruments WHERE id=2').m} minutes`, minutes: 1440 } })
    });
    const caught = await D.steeredWalk({ Commands, DB, requests: [['test.limitText', {}]] });
    assert.ok(caught.problems.length > 0, 'a stored limit of 1440 inside a sentence is told by a Work ID of 1440');
  });
});

/* ---------------- 5. the wording a refusal gives (L1 of 1.16.1) ---------------- */

describe('5. the wording of a refusal: a stored name is looked at on its own, never inside one sentence with the code\'s words', () => {
  const labs = () => Commands.knownLabs();
  const refuse = (trusted, groupOrg) => ext('bookings.create', { title: 'Join', date: '2027-03-01', groupOrg }, trusted);

  test('the refusal of a lab lists the labs, and a contact value that runs across "of:" and a lab name hides nothing and tells nothing', async () => {
    const names = labs();
    assert.ok(names.length >= 2, 'the sample data has labs');
    clearContacts();
    const base = await refuse(HIDE, 'No Such Lab');
    assert.equal(base.ok, false);
    const text = base.errors[0].message;
    names.forEach((n) => assert.ok(text.includes(n), `${n} is listed: ${text}`));
    const tokens = tokensOf(text);
    const guesses = new Set();
    names.forEach((n) => {
      const t = tokensOf(n);
      ['of', 'one', 'oneof', 'name', 'list', 'lab'].forEach((w) => { guesses.add(w + t.join('')); guesses.add(w + t[0]); });
      guesses.add(t.join('') + 'Send'); guesses.add(t.join('') + 'or');
    });
    tokens.forEach((a, i) => { if (tokens[i + 1]) guesses.add(a + tokens[i + 1]); });
    const hay = storedTexts();
    let planted = 0; const problems = [];
    for (const g of [...guesses].filter((x) => norm(x).length >= 4 && !hay.includes(norm(x)))) {
      for (const col of ['other_id', 'work_id']) {
        clearContacts(); setContact(col, g); planted += 1;
        const got = await refuse(HIDE, 'No Such Lab');
        if (JSON.stringify(got) !== JSON.stringify(base)) problems.push(`${col}=${g}: ${got.errors[0].message}`);
      }
    }
    clearContacts();
    assert.ok(planted > 40, `planted only ${planted}`);
    assert.deepEqual(problems.slice(0, 5), []);
  });

  test('a lab name that is itself a contact value is hidden, on its own, and the rest of the sentence is untouched', async () => {
    const names = labs();
    clearContacts(); setContact('other_id', names[0].replace(/\s+/g, '').toUpperCase().padEnd(4, 'X'));
    const got = await refuse(HIDE, 'No Such Lab');
    assert.ok(got.errors[0].message.includes(H) || !got.errors[0].message.includes(names[0]), 'the stored lab is hidden by value');
    assert.ok(got.errors[0].message.startsWith('That lab does not match exactly one lab on the list. Send the exact name of one of: '));
    clearContacts();
  });

  test('every wording the code gives for an assistant is pieces or words of its own: no stored text inside a template string', () => {
    const fs = require('node:fs'); const path = require('node:path');
    const dir = path.join(__dirname, '..', '..', 'js');
    const bad = [];
    fs.readdirSync(dir).filter((f) => /^commands.*\.js$/.test(f)).forEach((f) => {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      // an `assistant: { message: ... }` whose text is a template string or a concatenation with a ${...} or a join is a sentence of words and stored text
      const re = /assistant:\s*\{\s*message:\s*(`[^`]*`|[^}]*\.join\()/g;
      let m;
      while ((m = re.exec(src))) {
        const body = m[1];
        if (/\$\{/.test(body) || /\.join\(/.test(body)) {
          if (f === 'commands.js' && /op\.value/.test(body)) continue; // the options of a choice are the code's own words ('keep', 'waive')
          bad.push(`${f}: ${body.slice(0, 80)}`);
        }
      }
    });
    assert.deepEqual(bad, []);
  });
});
