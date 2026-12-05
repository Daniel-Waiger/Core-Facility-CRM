/* commands-data-minimisation-steered.test.js — a number the assistant steers confirms nothing (owner's ruling D1, fifth review).
 *
 * The rule: while "Let the Assistant See Contact Details" is off, no contact value of a registered person reaches the assistant, and the assistant
 * cannot CONFIRM a guessed value without a person's Allow.
 *
 * What the fourth review found. A lookup's count sentence was an oracle. "1 booking shown of 1220" was hidden by value like any stored text, and the
 * 1220 is a number the assistant steers (the window it asks for, a filter) and reads back as a number in `data.total`. With a person whose Work ID is
 * 1220 the sentence read "1 booking shown of [hidden]" and for the next window "... of 1230": one call a number, no Allow, and every all-digit Work
 * ID or Other ID (and short mobile number) of four digits or more within reach of a count was open to it.
 *
 * The invariant these tests hold, from which the fix follows: THE ASSISTANT'S COPY CARRIES NO NUMBER INSIDE A STRING THAT IS HIDDEN BY VALUE. A
 * number travels as a JSON number (which is never scrubbed) or inside a text that comes verbatim from storage (an instrument's limits written in a
 * sentence about it are stored configuration; the request does not steer them). So, while contacts are hidden, every lookup is introduced by a fixed
 * sentence made from its own title and the counts, totals and names are in `data`.
 *
 *   1. the sentence is fixed, for every lookup the assistant is offered (and a person, and an assistant who may see contacts, read what they read);
 *   2. the reviewer's repro, written out;
 *   3. the walk (helpers/differential.js, "steered numbers"): the request is fixed and the STORED contact value varies; every answer is identical
 *      whether the stored value equals a number the answer holds or not;
 *   4. the same for a probe at every place of every command (a stored value that equals what the caller sent);
 *   5. the scan: no digit run of four or more sits in a string of a lookup's answer unless it is verbatim in a stored text.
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
const ext = (name, input, request, trusted) => Commands.runExternal(name, input, request || {}, trusted || HIDE);

const lookups = () => Commands.list({ assistant: true }).filter((d) => d.readOnly);

describe('1. a lookup\'s message is one fixed sentence while contact details are hidden', () => {
  test('every lookup the assistant is offered has a request in the walk, so a new one cannot ship unwalked', () => {
    const walked = new Set(D.STEERED_REQUESTS.map(([name]) => name));
    const missing = lookups().map((d) => d.name).filter((n) => !walked.has(n));
    assert.deepEqual(missing, [], 'a lookup with no request in helpers/differential.js STEERED_REQUESTS');
    assert.ok(lookups().length >= 16, `${lookups().length} lookups`);
  });

  test('the message of every lookup is "<its title>: here is the answer." and holds no digit', async () => {
    D.plantSteered(DB);
    const byName = new Map(Commands.list({ assistant: true }).map((d) => [d.name, d]));
    for (const [name, input] of D.STEERED_REQUESTS) {
      const res = await ext(name, input);
      assert.equal(res.ok, true, `${name} ${JSON.stringify(input)}`);
      assert.equal(res.message, `${byName.get(name).title}: here is the answer.`, name);
      assert.ok(!/\d/.test(res.message), `${name}: ${res.message}`);
    }
  });

  test('a person at the app and an assistant allowed contact details read the lookups\' own messages, as before', async () => {
    D.plantSteered(DB);
    const input = { from: '2026-01-01', to: '2026-03-02', limit: 1 };
    assert.equal((await ext('bookings.list', input, {}, SHOW)).message, '1 booking shown of 1220');
    assert.equal(Commands.run('bookings.list', input, { actor: 'ui' }).message, '1 booking shown of 1220');
    assert.equal((await ext('instruments.schedule', { instrumentId: 1, from: '2026-01-01', to: '2026-03-02', limit: 2 }, {}, SHOW)).message, '2 bookings shown of 1220 on Scope');
    assert.equal(Commands.run('facility.now', {}, { actor: 'ui' }).message.slice(-5).replace(/\d/g, 'd'), 'dd:dd');
    assert.equal(Commands.run('lists.get', {}, { actor: 'ui' }).message.replace(/\d+/, 'N'), 'N lists');
  });
});

describe('2. the reviewer\'s repro: a Work ID that equals the number of bookings in a window', () => {
  const windows = ['2026-03-01', '2026-03-02', '2026-03-03'];                // 1,200, 1,220 and 1,240 bookings (twenty a day)
  const ask = (to, extra) => ext('bookings.list', Object.assign({ from: '2026-01-01', to, limit: 1 }, extra || {}));

  test('with the Work ID 1220 the answers read exactly as with the Work ID 7391, in every window', async () => {
    D.plantSteered(DB);
    for (const id of ['1220', '1200', '1240', '1,220', '0001220', '01220']) {
      for (const to of windows) {
        D.setSteered(DB, D.NEUTRAL); const base = JSON.stringify(await ask(to));
        D.setSteered(DB, id); const got = JSON.stringify(await ask(to));
        assert.equal(got, base, `${id} ${to}`);
      }
    }
    D.setSteered(DB, '1220');
    const r = await ask('2026-03-02');
    assert.equal(r.data.total, 1220, 'the count is in the data, as a number');
    assert.equal(r.message, 'List Bookings: here is the answer.');
  });

  test('the neighbouring windows differ only in the numbers: the total and the page', async () => {
    D.plantSteered(DB);
    D.setSteered(DB, '1220');
    const shape = (r) => JSON.stringify(r).replace(/\],"total":\d+,"truncated":(true|false)/, '],"total":N,"truncated":T').replace(/"countedTotal":[\d.]+/, '"countedTotal":N').replace(/"countedBookings":\d+/, '"countedBookings":N');
    const a = await ask('2026-03-01'); const b = await ask('2026-03-02'); const c = await ask('2026-03-03');
    assert.deepEqual([a.data.total, b.data.total, c.data.total], [1200, 1220, 1240]);
    assert.equal(shape(a), shape(b));
    assert.equal(shape(b), shape(c));
  });

  test('the other places a count can be steered: a page offset, a filter, a person\'s count, an instrument\'s, a project\'s sum', async () => {
    D.plantSteered(DB);
    const same = async (name, input) => {
      D.setSteered(DB, D.NEUTRAL); const base = JSON.stringify(await ext(name, input));
      for (const id of ['1220', '1300', '1105', '1104', '1150', '1200', '16055', '1550', '1210']) {
        D.setSteered(DB, id);
        assert.equal(JSON.stringify(await ext(name, input)), base, `${name} with ${id}`);
      }
    };
    await same('people.find', { limit: 1 });
    await same('people.find', { query: 'Person', limit: 1, offset: 1094 });
    await same('people.get', { id: 1 });
    await same('instruments.get', { id: 1 });
    await same('instruments.schedule', { instrumentId: 1, from: '2026-01-01', to: '2026-03-02', limit: 1 });
    await same('projects.get', { id: 1 });
    await same('serviceEntries.list', { limit: 1 });
    await same('changes.list', { limit: 1 });
    await same('instruments.find', { limit: 1 });
    await same('grants.find', { limit: 1 });
    await same('projects.find', { limit: 1 });
  });
});

describe('3. the walk: the request is fixed, the stored contact value varies, no answer changes', () => {
  test('every lookup, every number its answer holds (counts, totals, amounts, pages, durations), stored as a Work ID, an Other ID and a mobile number', async () => {
    D.plantSteered(DB);
    const { problems, sent, compared } = await D.steeredWalk({ Commands, DB });
    assert.ok(compared > 250, `compared only ${compared} (sent ${sent})`);
    assert.deepEqual(problems.slice(0, 5), [], `${problems.length} problem(s) in ${sent} requests`);
  });

  test('owner\'s ruling A2: the same walk with Admin Mode granted to the caller (a lookup does not read it, and that is checked)', async () => {
    D.plantSteered(DB);
    const { problems, sent, compared } = await D.steeredWalk({ Commands, DB, admin: true });
    assert.ok(compared > 250, `compared only ${compared} (sent ${sent})`);
    assert.deepEqual(problems.slice(0, 5), [], `${problems.length} problem(s) in ${sent} requests`);
  });

  test('the walk can see the problem: a lookup that writes its count into a text of its data is caught, one that gives it as a number is not', async () => {
    D.plantSteered(DB);
    const count = () => DB.row('SELECT COUNT(*) AS c FROM people').c;
    Commands.define({
      name: 'test.countText', title: 'Count Text', description: 'A lookup that writes its count into a text.', readOnly: true, input: { type: 'object', properties: {} },
      run: () => ({ message: 'x', data: { note: `${count()} people` } })
    });
    Commands.define({
      name: 'test.countNumber', title: 'Count Number', description: 'A lookup that gives its count as a number.', readOnly: true, input: { type: 'object', properties: {} },
      run: () => ({ message: 'x', data: { people: count() } })
    });
    const caught = await D.steeredWalk({ Commands, DB, requests: [['test.countText', {}]] });
    assert.equal(caught.problems.length > 0, true, `a count of ${count()} written into a text must be caught`);
    const fine = await D.steeredWalk({ Commands, DB, requests: [['test.countNumber', {}]] });
    assert.deepEqual(fine.problems, []);
    assert.ok(fine.compared > 0);
  });
});

describe('4. a probe at every place of every command, the stored value equal to it or not', () => {
  const SP = ['12:20', '20:26', '2026-12-20', '20.12.2026', '20/12/2026', '1220', '2026', '0520261220', 'x 1220 y'];
  const NP = [1220, 2026, 20261220, 520261220];
  const A = () => DB.run("UPDATE people SET mobile='052-026-1220', work_id='1220', other_id='2026' WHERE id=40");
  const B = () => DB.run("UPDATE people SET mobile='058-777-3913', work_id='7391', other_id='8463' WHERE id=40");

  test('the answer never depends on whether a stored value equals what the request holds', async () => {
    DB.run("INSERT INTO people (id,name,type,email,mobile,work_id,orcid,other_id) VALUES (40,'Num Id','PhD','','','','','')");
    DB.run('UPDATE instruments SET min_duration_mins=30, max_duration_mins=600, min_gap_mins=15, min_notice_hours=1 WHERE id=1');
    const diffs = []; let sent = 0;
    for (const def of Commands.list({ assistant: true })) {
      const base = D.sample(def.inputSchema);
      for (const spot of D.places(def.inputSchema, [], [])) {
        if (spot.as === 'key') continue;
        for (const probe of spot.as === 'number' ? NP : SP) {
          const input = D.put(base, def.inputSchema, spot, { value: probe });
          const variants = [input];
          if (/^bookings\.(conflicts|price|create)$/.test(def.name)) {
            const series = Object.assign({}, input, { date: '2026-12-20', start: input.start || '12:00', end: input.end || '12:20', repeatUntil: '2027-01-17' });
            if (def.name === 'bookings.conflicts') series.instrumentIds = [1];
            variants.push(series);
          }
          for (const inp of variants) for (const admin of D.ADMIN_TRUST) {
            const mode = def.readOnly ? {} : { dryRun: true };
            A(); const ra = JSON.stringify(await ext(def.name, inp, mode, { admin, approve: async () => false }));
            B(); const rb = JSON.stringify(await ext(def.name, inp, mode, { admin, approve: async () => false }));
            sent += 2;
            if (ra !== rb) diffs.push(`${def.name}${admin ? ' with Admin Mode' : ''} ${spot.trail.join('.')} = ${JSON.stringify(probe)}\n  A=${ra.slice(0, 240)}\n  B=${rb.slice(0, 240)}`);
          }
        }
      }
    }
    assert.ok(sent > 8000, `sent only ${sent}`);
    assert.deepEqual(diffs.slice(0, 5), [], `${diffs.length} difference(s) in ${sent} requests`);
  });
});

describe('5. the scan: no number the request can steer sits inside a text of the assistant\'s answer', () => {
  // Every text value stored anywhere: what a text of an answer may hold digits from. (A number cell is not a stored text: a count or a total
  // that happens to equal one must not excuse a sentence that writes it.)
  const storedText = () => {
    const out = [];
    DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").forEach(({ name }) => {
      DB.rows(`SELECT * FROM ${name}`).forEach((row) => Object.keys(row).forEach((k) => { if (typeof row[k] === 'string') out.push(row[k]); }));
    });
    return out.join('\u0000');
  };
  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  const RUN = /\d(?:\d|[ ,.'  -](?=\d))*/g;       // a number as written: digits, with the separators of thousands, decimals, groups
  // The runs of four digits or more (as written, separators included) of every text of a result that are not verbatim in a stored text.
  const strangers = (result, hay) => {
    const found = [];
    const walk = (v, path) => {
      if (typeof v === 'string') {
        if (DAY.test(v)) return;
        (v.match(RUN) || []).forEach((r) => { if (r.replace(/\D/g, '').length >= 4 && !hay.includes(r)) found.push(`${path}: ${JSON.stringify(r)} in ${JSON.stringify(v.slice(0, 100))}`); });
      } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
      else if (v && typeof v === 'object') Object.keys(v).forEach((k) => walk(v[k], `${path}.${k}`));
    };
    walk(result, 'result');
    return found;
  };

  test('the scanner itself: a count in a sentence is found, a stored text, a day and a time are not', () => {
    const hay = 'Room 1, ask 050 123 4567\u0000call 2026-06-01T08:00:00.000Z';
    assert.equal(strangers({ message: '1 booking shown of 1220' }, hay).length, 1);
    assert.equal(strangers({ a: 'Total $1,220.00' }, hay).length, 1);
    assert.equal(strangers({ a: 'Total 12 20' }, hay).length, 1, 'digits with a space between them are read as one number: they could be its groups');
    assert.equal(strangers({ a: 'a 12, then 20' }, hay).length, 0, 'two small numbers are not');
    assert.equal(strangers({ a: 'Room 1, ask 050 123 4567', b: '2026-12-20', c: 'x 09:00–10:00', d: '2026-06-01T08:00:00.000Z' }, hay).length, 0);
  });

  test('every lookup on a rich dataset, with contacts hidden: nothing but stored text carries digits', async () => {
    D.plantSteered(DB);
    DB.run("INSERT INTO meetings (id,project_id,title,date,start_time,end_time,total_cost,category,tier_id,subtotal,total_before_tax) VALUES (2000,1,'Late','2026-06-10','09:15','09:45',0,'consult',NULL,0,0)");
    DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (2000,2,0,0)');
    const hay = storedText();
    const found = []; let n = 0;
    const requests = D.STEERED_REQUESTS.concat([
      ['bookings.conflicts', { date: '2026-06-10', start: '09:30', end: '09:40', instrumentIds: [1, 2], staffIds: [2] }],
      ['bookings.conflicts', { date: '2026-06-10', start: '09:20', end: '12:50', instrumentIds: [1, 2], repeatUntil: '2026-07-08' }],
      ['bookings.conflicts', { date: '2026-06-10', start: '10:00', end: '10:05', instrumentIds: [2] }],
      ['bookings.price', { id: 1, title: 'again', instruments: [{ id: 2 }] }],
      ['bookings.price', { id: 2000, title: 'again' }],
      ['people.find', { query: 'a', limit: 200 }],
      ['projects.get', { id: 1, from: '2026-01-01' }],
      ['changes.list', { includeInput: true, limit: 50 }],
      ['lists.get', { name: 'pricing-tiers' }]
    ]);
    for (const [name, input] of requests) {
      const res = await ext(name, input);
      n += 1;
      assert.equal(res.ok, true, `${name} ${JSON.stringify(input)}: ${JSON.stringify(res.errors)}`);
      strangers(res, hay).forEach((f) => found.push(`${name} ${JSON.stringify(input).slice(0, 80)} -> ${f}`));
    }
    assert.ok(n >= 40, `${n}`);
    assert.deepEqual(found.slice(0, 8), [], `${found.length} text(s) hold a number that is not stored text`);
  });

  test('the same scan over the dry run of every change: a message, a question, a refusal holds no steered number', async () => {
    D.plantSteered(DB);
    const hay = storedText();
    const found = []; let n = 0;
    for (const def of Commands.list({ assistant: true }).filter((d) => !d.readOnly)) {
      const base = D.sample(def.inputSchema);
      for (const input of [base, Object.assign({}, base, { id: 1220, amount: 1220, qty: 1220, rate: 1220, title: 'x' })]) {
        for (const admin of D.ADMIN_TRUST) {
          const res = await ext(def.name, input, { dryRun: true }, { admin, approve: async () => false });
          n += 1;
          strangers(res, hay).forEach((f) => found.push(`${def.name}${admin ? ' with Admin Mode' : ''} -> ${f}`));
        }
      }
    }
    assert.ok(n >= 160, `${n}`);
    assert.deepEqual(found.slice(0, 8), []);
  });
});
