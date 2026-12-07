/* commands-data-minimisation-dates.test.js — a date, a time or a number written like one confirms nothing (owner's ruling D1, third review).
 *
 * The rule: while "Let the Assistant See Contact Details" is off, no contact value of a registered person reaches the assistant, and the assistant
 * cannot CONFIRM a guessed value without a person's Allow. The third review found a number could be guessed through a DATE: the tails of a
 * number are its digits without the leading zeros and without a country code, so 052-026-1220 has the tail 20261220, which is the day 2026-12-20,
 * and bookings.conflicts wrote the day it was asked about inside a sentence that was hidden by value ("Conflicts on 2 date(s) — [hidden]: ..."
 * for a right guess, "2026-12-21: ..." for a wrong one). Three guards, each tested here:
 *   (a) the matcher reads a date or a time as a date or a time, not as a number (and a string that IS one is never touched);
 *   (b) text the caller sent never sits inside a string that is hidden by value: a series' clashes come back day by day in `byDate`, each
 *       day in a field of its own;
 *   (c) the differential: a guess written as a date (and a time, and the two ends of a repeat range) is tried at every place of every command.
 * Also here: the contact value inside text that is kept (an instrument's or a person's name, a clashing booking's title) is hidden by value, and the
 * refusal of a lab that is the one the booking already holds does not send the assistant round in a circle.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { sharedCommands } = require('./helpers/commands');
const { installNoteSanitizerStubs } = require('./helpers/app-harness');
const { seedContacts, reseedContacts } = require('./helpers/contact-data');
const D = require('./helpers/differential');

let Commands; let DB; let shared;
before(async () => { shared = await sharedCommands(); installNoteSanitizerStubs(); });

// People whose numbers end in a date or a time: 052-026-1220 (2026-12-20), 052-012-2026 (20.12.2026 and 20/12/2026), 2130 (21:30), and one whose
// digits are the two ends of a repeat range, 2026-12-20 and 2026-12-27.
const extras = () => {
  const ins = 'INSERT INTO people (id,name,type,email,mobile,work_id) VALUES (?,?,?,?,?,?)';
  DB.run(ins, [30, 'Date Phone', 'PhD', '', '052-026-1220', '']);
  DB.run(ins, [31, 'Dotted Phone', 'PhD', '', '052-012-2026', '']);
  DB.run(ins, [32, 'Short Id', 'PhD', '', '', '2130']);
  DB.run(ins, [33, 'Range Phone', 'PhD', '', '2026 1220 2026 1227', '']);
};
const reseed = () => { reseedContacts(DB); extras(); };
beforeEach(() => { const app = shared.reset(); Commands = app.Commands; DB = app.DB; seedContacts(DB); extras(); });

const HIDE = { admin: false };
const ext = (name, input, request, trusted) => Commands.runExternal(name, input, request || {}, trusted || HIDE);
const dry = { dryRun: true };
const H = '[hidden]';
const note = async (text) => {
  DB.run('UPDATE projects SET notes=? WHERE id=1', [text]);
  return (await ext('projects.get', { id: 1 })).data.project.notes;
};
const NUMBERS = ['0520261220', '052-026-1220', '520261220', '0520122026', '052-012-2026', '2026 1220 2026 1227'];

describe('M1(a): a date or a time is not a phone number, and a stored day is never hidden', () => {
  test('a stored booking day that spells the tail of a number reads as it is stored, in every lookup that shows it', async () => {
    DB.run("INSERT INTO meetings (id,project_id,title,date,start_time,end_time,total_cost,category) VALUES (2,1,'Dated','2026-12-20','09:00','10:00',0,'consult')");
    DB.run("INSERT INTO meetings (id,project_id,title,date,start_time,end_time,total_cost,category) VALUES (3,1,'Dotted','2026-12-21','09:00','10:00',0,'consult')");
    const one = (await ext('bookings.get', { id: 2 })).data;
    assert.equal(one.date, '2026-12-20');
    assert.equal(one.startTime || one.start, '09:00');
    const list = (await ext('bookings.list', { from: '2026-12-01', to: '2026-12-31' })).data.items;
    assert.deepEqual(list.map((b) => b.date).sort(), ['2026-12-20', '2026-12-21']);
    const sched = (await ext('instruments.schedule', { id: 1, from: '2026-12-01', to: '2026-12-31' }));
    assert.ok(!JSON.stringify(sched).includes(H) || !/"date":"\[hidden\]"/.test(JSON.stringify(sched)));
    // and the same through a milestone's due date and a project's dates
    DB.run("INSERT INTO milestones (id,project_id,name,due_date,status) VALUES (7,1,'Due','2026-12-20','pending')");
    const proj = JSON.stringify((await ext('projects.get', { id: 1 })).data.milestones);
    assert.ok(proj.includes('"2026-12-20"'), proj);
  });

  test('a day or a time in a note is left alone, whichever of the written forms it takes, and the numbers beside it are still hidden', async () => {
    const day = 'due 2026-12-20, then 20.12.2026 or 20/12/2026 at 21:30';
    assert.equal(await note(day), day);
    assert.equal(await note('2026-12-20'), '2026-12-20', 'a string that is a day is never touched');
    assert.equal(await note('09:00'), '09:00');
    assert.equal(await note('call 0520261220 on 2026-12-20'), `call ${H} on 2026-12-20`);
    assert.equal(await note('call 052-026-1220 or +972 52 026 1220, due 20.12.2026'), `call ${H} or ${H}, due 20.12.2026`);
    assert.equal(await note('052-012-2026 / 20/12/2026'), `${H} / 20/12/2026`);
    assert.equal(await note('2026-12-20 10:00 and 0520261220'), `2026-12-20 10:00 and ${H}`);
  });

  test('a number glued to a time by a colon is not read as a number (the colon makes it the end of a time)', async () => {
    assert.equal(await note('at 10:20261220 sharp'), 'at 10:20261220 sharp');
  });

  test('the known gap: a number written exactly like a date, inside a note, reads as the date it looks like', async () => {
    assert.equal(await note('call me on 2026-12-20'), 'call me on 2026-12-20');
    // ... but the same digits written any other way are the number
    assert.equal(await note('call me on 2026 12 20'), `call me on ${H}`);
    assert.equal(await note('call me on 20261220'), `call me on ${H}`);
    // and a day that is not a day (a 31st of November) is a number like any other
    DB.run("UPDATE people SET mobile='052-023-1131' WHERE id=30");
    assert.equal(await note('call 2023-11-31'), `call ${H}`);
  });

  test('the hiding of a number a date does not spell is untouched, in every form', async () => {
    for (const v of ['050-123-4567', '+972 52 765 4321', '052.765.4321']) assert.ok(!(await note(`x ${v} y`)).match(/\d{3}/), v);
  });
});

describe('N1: a stored ID written as a time or a day does not blank a booking\'s own time or day', () => {
  // The skip in scrubString is exact: a string that IS a calendar day or a time is never a contact value (a date can spell the tail of a number).
  // The case where it matters is a person whose Work ID is literally "21:30" or "2026-06-10": the booking that starts at 21:30 on that day must
  // still read 21:30 and 2026-06-10, wherever a lookup shows them.
  test('a Work ID "21:30" leaves a booking\'s start time alone, and a Work ID "2026-06-10" leaves its day alone', async () => {
    DB.run("INSERT INTO people (id,name,type,work_id,other_id) VALUES (50,'Clock Carl','PhD','21:30','2026-06-10')");
    DB.run("INSERT INTO meetings (id,project_id,title,date,start_time,end_time,total_cost,category) VALUES (60,1,'Late','2026-06-10','21:30','22:30',0,'consult')");
    DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (60,1,0,0)');
    const got = (await ext('bookings.get', { id: 60 })).data;
    assert.equal(got.start, '21:30');
    assert.equal(got.end, '22:30');
    assert.equal(got.date, '2026-06-10');
    const list = (await ext('bookings.list', { from: '2026-06-10', to: '2026-06-10' })).data.items.find((b) => b.id === 60);
    assert.deepEqual([list.date, list.start, list.end], ['2026-06-10', '21:30', '22:30']);
    const sched = (await ext('instruments.schedule', { instrumentId: 1, from: '2026-06-10', to: '2026-06-10' })).data.items.find((b) => b.id === 60);
    assert.deepEqual([sched.date, sched.start, sched.end], ['2026-06-10', '21:30', '22:30']);
    DB.run("INSERT INTO milestones (id,project_id,name,due_date,status) VALUES (9,1,'Due','2026-06-10','pending')");
    assert.equal((await ext('projects.get', { id: 1 })).data.milestones.items.find((m) => m.id === 9).dueDate, '2026-06-10');
    const clash = (await ext('bookings.conflicts', { date: '2026-06-10', start: '21:45', end: '22:00', instrumentIds: [1] })).data;
    // (W-B: while contacts are hidden the clash is given as pieces, not as a sentence: the stored times are times of their own)
    assert.ok(clash.clashes.some((c) => c.kind === 'instrument-booked' && c.start === '21:30' && c.end === '22:30'), JSON.stringify(clash));
    assert.ok(!('conflicts' in clash), 'no sentence is given');
    // beside other text the ID is still an ID: only a string that IS a day or a time is left alone
    assert.equal(await note('sign in at 21:30 sharp'), `sign in at ${H} sharp`);
    assert.equal(await note('badge 21:30'), `badge ${H}`);
    assert.equal(await note('21:30'), '21:30', 'a string that is only the time is a time');
  });
});

describe('M1(b): what the caller sent never sits inside a string that is hidden by value', () => {
  test('a series\' clashes come back day by day, each day raw in a field of its own, from stored text only', async () => {
    DB.run('UPDATE instruments SET min_duration_mins=120 WHERE id=1');
    const ask = (d, until) => ext('bookings.conflicts', { date: d, start: '09:00', end: '10:00', instrumentIds: [1], repeatUntil: until });
    const right = await ask('2026-12-20', '2026-12-27');
    const wrong = await ask('2026-12-21', '2026-12-28');
    assert.equal(right.ok, true);
    const minDuration = { kind: 'min-duration', says: 'The booking is shorter than the instrument\'s minimum booking duration, given in minutes.', instrument: 'Scope', minutes: 120 };
    assert.deepEqual(right.data.byDate, [
      { date: '2026-12-20', clashes: [minDuration] },
      { date: '2026-12-27', clashes: [minDuration] }
    ]);
    assert.ok(!('conflicts' in right.data), 'the sentence that holds the dates is not given');
    assert.equal(JSON.stringify(right).replace(/2026-12-2\d/g, 'D'), JSON.stringify(wrong).replace(/2026-12-2\d/g, 'D'), 'a right guess and a wrong guess read the same');
    assert.ok(!JSON.stringify(right).includes(H));
  });

  test('a single day keeps its list of clashes, and says the day too', async () => {
    DB.run('UPDATE instruments SET min_duration_mins=120 WHERE id=1');
    const r = await ext('bookings.conflicts', { date: '2026-12-20', start: '09:00', end: '10:00', instrumentIds: [1] });
    const minDuration = { kind: 'min-duration', says: 'The booking is shorter than the instrument\'s minimum booking duration, given in minutes.', instrument: 'Scope', minutes: 120 };
    assert.deepEqual(r.data.clashes, [minDuration]);
    assert.deepEqual(r.data.byDate, [{ date: '2026-12-20', clashes: [minDuration] }]);
    assert.ok(!('conflicts' in r.data), 'W-B: the sentence is not given while contacts are hidden');
  });

  test('a person at the app and an assistant allowed contact details read the series sentence as before, with the days beside it', async () => {
    DB.run('UPDATE instruments SET min_duration_mins=120 WHERE id=1');
    const input = { date: '2026-12-20', start: '09:00', end: '10:00', instrumentIds: [1], repeatUntil: '2026-12-27' };
    const person = Commands.run('bookings.conflicts', input, { actor: 'ui' });
    assert.match(person.data.conflicts[0], /^Conflicts on 2 date\(s\) — 2026-12-20: .* \| 2026-12-27: /);
    assert.equal(person.data.byDate.length, 2);
    const shown = await ext('bookings.conflicts', input, {}, { admin: false, contacts: true });
    assert.match(shown.data.conflicts[0], /^Conflicts on 2 date\(s\) — 2026-12-20: /);
  });

  test('a clash with a stored booking names the stored title and the stored times, hidden by value, for every day of a series', async () => {
    DB.run("UPDATE meetings SET title='Imaging with alice.levi@lab-example.org' WHERE id=1");
    const r = await ext('bookings.conflicts', { date: '2026-06-10', start: '09:00', end: '10:00', instrumentIds: [1], repeatUntil: '2026-06-17' });
    assert.deepEqual(r.data.byDate, [{ date: '2026-06-10', clashes: [{ kind: 'instrument-booked', says: 'The instrument is already booked in an overlapping slot that day.', instrument: 'Scope', title: `Imaging with ${H}`, start: '09:00', end: '10:00' }] }]);
  });

  test('the audit: no string of any answer holds a date, a time or a number the caller sent beside other text', async () => {
    const strings = (v, out) => { if (typeof v === 'string') out.push(v); else if (Array.isArray(v)) v.forEach((x) => strings(x, out)); else if (v && typeof v === 'object') Object.keys(v).forEach((k) => strings(v[k], out)); return out; };
    const marks = { date: '2031-04-09', time: '13:47', number: 7777711 };
    const found = [];
    for (const def of Commands.list({ assistant: true })) {
      const base = D.sample(def.inputSchema);
      for (const spot of D.places(def.inputSchema, [], [])) {
        if (spot.as === 'key') continue;
        let at = def.inputSchema;
        spot.trail.forEach((k) => { at = typeof k === 'number' ? at.items : at.properties[k]; });
        const probe = spot.as === 'number' ? marks.number : at.format === 'date' ? marks.date : at.format === 'time' ? marks.time : null;
        if (probe === null) continue;
        const inputs = [D.put(base, def.inputSchema, spot, { value: probe })];
        // the two ends of a repeat range, and a repeating series asked about
        if (def.name === 'bookings.conflicts' || def.name === 'bookings.price' || def.name === 'bookings.create') {
          inputs.push(Object.assign(D.put(base, def.inputSchema, spot, { value: probe }), { date: '2031-04-09', repeatUntil: '2031-04-23', repeatWeeks: 1 }));
        }
        for (const input of inputs) for (const admin of D.ADMIN_TRUST) {
          const res = await ext(def.name, input, def.readOnly ? {} : dry, { admin, approve: async () => false });
          if (!def.readOnly && res.ok) reseed();
          strings(res, []).forEach((s) => {
            const t = String(probe);
            if (s !== t && !/^\d{4}-\d{2}-\d{2}$/.test(s) && (s.includes(t) || s.includes('2031-04-'))) found.push(`${def.name} ${spot.trail.join('.')}${admin ? ' with Admin Mode' : ''}: ${s.slice(0, 120)}`);
          });
        }
      }
    }
    assert.deepEqual(found, []);
  });

  test('a guess written as the two ends of a repeat range reads the same, right or wrong, in every command that repeats', async () => {
    DB.run('UPDATE instruments SET min_duration_mins=120 WHERE id=1');
    const alike = (r) => JSON.stringify(r).replace(/\d{4}-\d{2}-\d{2}/g, 'D');
    const RANGES = [['2026-12-20', '2026-12-27', '2026-12-21', '2026-12-28'], ['2026-12-13', '2026-12-20', '2026-12-14', '2026-12-21']];
    for (const [d1, d2, w1, w2] of RANGES) {
      const make = (name, a, b) => {
        const base = { date: a, start: '09:00', end: '10:00', repeatUntil: b };
        return name === 'bookings.conflicts' ? Object.assign({ instrumentIds: [1] }, base)
          : name === 'bookings.price' ? Object.assign({ title: 't', instruments: [{ id: 1 }] }, base)
            : Object.assign({ title: 't', instruments: [{ id: 1 }] }, base);
      };
      for (const name of ['bookings.conflicts', 'bookings.price', 'bookings.create']) {
        for (const mode of name === 'bookings.conflicts' || name === 'bookings.price' ? [{}] : [dry, {}]) for (const admin of D.ADMIN_TRUST) {
          const a = await ext(name, make(name, d1, d2), mode, { admin, approve: async () => false });
          const b = await ext(name, make(name, w1, w2), mode, { admin, approve: async () => false });
          assert.equal(alike(a), alike(b), `${name} ${JSON.stringify(mode)} ${d1}..${d2}${admin ? ' with Admin Mode' : ''}`);
          NUMBERS.concat(['20261220', '20261227', '2026122020261227']).forEach((n) => assert.ok(!JSON.stringify(a).includes(n), `${name} holds ${n}`));
        }
      }
    }
  });
});

describe('M1(c): a guess written as a date or a time reads the same at every place of every command', () => {
  test('every command, every place, with a right guess and a wrong one written as a day (three forms) or as a time', async () => {
    const { problems, sent } = await D.walk({
      Commands, reseed, shapes: D.DATE_SHAPES, allKinds: D.DATE_SHAPES.map((s) => s.name), guesses: D.DATED, forms: NUMBERS
    });
    assert.ok(sent > 5000, `walked only ${sent} requests`);
    assert.deepEqual(problems.slice(0, 8), [], `${problems.length} problem(s) in ${sent} requests`);
  });
});

describe('S1: a contact value inside text the assistant is given as stored reads [hidden]', () => {
  const setup = () => {
    DB.run("UPDATE meetings SET title='Imaging with alice.levi@lab-example.org' WHERE id=1");
    DB.run("UPDATE instruments SET name='Scope EMP-77123', status='Maintenance' WHERE id=1");
    DB.run("UPDATE people SET name='Ben 052-765-4321' WHERE id=2");
  };

  test('bookings.conflicts: an instrument\'s name, a staff member\'s name and a booking\'s title in the clash sentences and the status warning', async () => {
    setup();
    const r = await ext('bookings.conflicts', { date: '2026-06-10', start: '09:00', end: '10:00', instrumentIds: [1], staffIds: [2] });
    // W-B: each stored text is hidden on its own, in a piece of its own, and no sentence is given
    assert.deepEqual(r.data.clashes.map((c) => [c.kind, c.instrument, c.staff, c.title]), [
      ['instrument-booked', `Scope ${H}`, undefined, `Imaging with ${H}`],
      ['staff-booked', undefined, `Ben ${H}`, `Imaging with ${H}`]
    ]);
    assert.deepEqual(r.data.unavailable, [{ instrument: `Scope ${H}`, status: 'Maintenance' }]);
    assert.ok(!('conflicts' in r.data) && !('instrumentStatus' in r.data));
    assert.ok(!/EMP-77123|alice\.levi|765-4321/i.test(JSON.stringify(r)));
  });

  test('bookings.price: the names on the lines of a quote and of a saved booking', async () => {
    setup();
    const q = await ext('bookings.price', { title: 't', date: '2027-03-01', start: '09:00', end: '10:00', instruments: [{ id: 1 }], staff: [{ id: 2 }] });
    assert.deepEqual(q.data.instrumentLines.map((l) => l.name), [`Scope ${H}`]);
    assert.deepEqual(q.data.staffLines.map((l) => l.name), [`Ben ${H}`]);
    const saved = await ext('bookings.price', { id: 1, title: 'x' });
    assert.deepEqual(saved.data.saved.instrumentLines.map((l) => l.name), [`Scope ${H}`]);
    assert.deepEqual(saved.data.saved.staffLines.map((l) => l.name), [`Ben ${H}`]);
    assert.ok(!/EMP-77123|765-4321/i.test(JSON.stringify([q, saved])));
  });

  test('a tier\'s name and an instrument\'s unit are hidden by value too', async () => {
    DB.run("INSERT INTO pricing_tiers (id,name,overhead_pct) VALUES (1,'Tier alice.levi@lab-example.org',10)");
    DB.run("UPDATE instruments SET cost_unit='sample EMP-77123' WHERE id=1");
    DB.setGroupDiscount && DB.setGroupDiscount('Levi Lab', 0);
    const q = await ext('bookings.price', { title: 't', date: '2027-03-01', start: '09:00', end: '10:00', instruments: [{ id: 1 }], groupOrg: 'Levi Lab' });
    const text = JSON.stringify(q);
    assert.ok(!/EMP-77123|alice\.levi/i.test(text), text);
  });
});

describe('S2: a lab refused because it is not the exact lab the booking holds says how to keep the one it holds', () => {
  test('a booking holding "BioLab " and the lab "BioLab" on the list: the refusal does not send the assistant round in a circle', async () => {
    DB.run("INSERT INTO people (id,name,type,organization) VALUES (40,'Bio One','PhD','BioLab')");
    DB.run("INSERT INTO meetings (id,project_id,title,date,group_org,category) VALUES (4,1,'Old','2027-03-01','BioLab ','consult')");
    const r = await ext('bookings.update', { id: 4, groupOrg: 'BioLab' }, dry);
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].code, 'invalid-value');
    assert.equal(r.errors[0].field, 'groupOrg');
    assert.equal(r.errors[0].message, 'That lab does not match exactly one lab on the list. Send the exact name of one of: BioLab, Core, Levi Lab, Old Lab, or leave the lab out to keep the one this booking holds.');
    // every other refusal of a lab keeps the sentence it had
    const other = await ext('bookings.update', { id: 4, groupOrg: 'Unknown Lab' }, dry);
    assert.equal(other.errors[0].message, 'That lab does not match exactly one lab on the list. Send the exact name of one of: BioLab, Core, Levi Lab, Old Lab.');
  });
});
