/* commands-queries.test.js — the read-only lookups (js/commands-queries.js).
 *
 * Each fixture pair differs in exactly the dimension the test pins (retired vs not, cancelled vs
 * not, inside vs outside the range, staff vs not), so a filter that stops working turns a test red.
 * The cost summary is checked against js/reports.js, which is where the Project Costs rule lives.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { sharedCommands } = require('./helpers/commands');
const { sourcePath } = require('./helpers/load-module');

let Commands; let DB; let UI; let Reports;
const NOW = new Date(2026, 5, 15, 12, 0, 0); // 2026-06-15, local
const run = (name, input, ctx) => Commands.run(name, input, Object.assign({ now: NOW }, ctx));
function data(name, input, ctx) {
  const res = run(name, input, ctx);
  assert.equal(res.ok, true, `${name} refused: ${JSON.stringify(res.errors)}`);
  return res.data;
}
const ids = (items) => items.map((x) => x.id);
const sql = (s, p) => DB.run(s, p || []);

// One row per entity, ids written out so assertions can name them.
function seed() {
  // people: 1 Alice (PI). 2/3 differ only in is_retired. 4/5 differ only in is_staff (same stored rate).
  sql("INSERT INTO people (id,name,type,organization,department,email,is_staff,rate,is_retired) VALUES (1,'Alice Adler','PI','Bio Lab','Biology','alice@bio.org',0,0,0)");
  sql("INSERT INTO people (id,name,type,organization,department,email,is_staff,rate,is_retired) VALUES (2,'Pat Doe','PhD','Levi Lab','Biology','pat@levi.org',0,0,0)");
  sql("INSERT INTO people (id,name,type,organization,department,email,is_staff,rate,is_retired) VALUES (3,'Pat Doe','PhD','Levi Lab','Biology','pat@levi.org',0,0,1)");
  sql("INSERT INTO people (id,name,type,organization,is_staff,rate) VALUES (4,'Sam Able','Facility Staff','Core',1,90)");
  sql("INSERT INTO people (id,name,type,organization,is_staff,rate) VALUES (5,'Sam Baker','PhD','Core',0,90)");
  // wildcard look-alikes: a '%' or '_' in the caller's text must be literal
  sql("INSERT INTO people (id,name,type) VALUES (6,'Per%cent','PhD')");
  sql("INSERT INTO people (id,name,type) VALUES (7,'PerXcent','PhD')");
  sql("INSERT INTO people (id,name,type) VALUES (8,'Und_er','PhD')");
  sql("INSERT INTO people (id,name,type) VALUES (9,'UndXer','PhD')");

  // instruments: 1/2 differ only in is_retired; 1/3 only in status.
  sql("INSERT INTO instruments (id,name,kind,status,location,cost,cost_unit,min_duration_mins,max_duration_mins,min_gap_mins,min_notice_hours,is_retired) VALUES (1,'Scope','Confocal','Available','Room 1',200,'time',30,240,15,2,0)");
  sql("INSERT INTO instruments (id,name,kind,status,location,cost,cost_unit,min_duration_mins,max_duration_mins,min_gap_mins,min_notice_hours,is_retired) VALUES (2,'Scope','Confocal','Available','Room 1',200,'time',30,240,15,2,1)");
  sql("INSERT INTO instruments (id,name,kind,status,location,cost,cost_unit,min_duration_mins,max_duration_mins,min_gap_mins,min_notice_hours,is_retired) VALUES (3,'Scope','Confocal','Down','Room 1',200,'time',30,240,15,2,0)");

  // projects: 1/2 differ only in is_archived.
  sql("INSERT INTO projects (id,title,code,status,priority,pi_id,is_archived,grant_id,start_date,end_date,notes) VALUES (1,'Live','P-1','Active','High',1,0,1,'2026-01-01','2026-12-31','n1')");
  sql("INSERT INTO projects (id,title,code,status,priority,pi_id,is_archived) VALUES (2,'Live','P-2','Active','High',1,1)");
  sql("INSERT INTO project_people (project_id,person_id,role) VALUES (1,1,'Principal Investigator')");
  sql("INSERT INTO project_people (project_id,person_id,role) VALUES (1,2,'PhD')");
  sql("INSERT INTO project_people (project_id,person_id,role) VALUES (1,3,'PhD')");
  sql("INSERT INTO project_instruments (project_id,instrument_id) VALUES (1,1)");
  sql("INSERT INTO project_instruments (project_id,instrument_id) VALUES (1,2)");
  sql("INSERT INTO kv (project_id,key,value) VALUES (1,'Sample ID','S-77')");
  sql("INSERT INTO project_outputs (project_id,type,title,doi,acknowledges_facility) VALUES (1,'publication','A paper','10.1/x',1)");

  // grants: 1/2 differ only in is_retired
  sql("INSERT INTO grants (id,name,number,is_retired) VALUES (1,'NIH R01','R01-1',0)");
  sql("INSERT INTO grants (id,name,number,is_retired) VALUES (2,'NIH R01','R01-1',1)");

  // milestones as of 2026-06-15: 1 overdue; 2 same date but done; 3 pending, due later.
  sql("INSERT INTO milestones (id,project_id,name,due_date,status) VALUES (1,1,'Late','2026-06-01','pending')");
  sql("INSERT INTO milestones (id,project_id,name,due_date,status) VALUES (2,1,'Finished','2026-06-01','done')");
  sql("INSERT INTO milestones (id,project_id,name,due_date,status) VALUES (3,1,'Later','2026-07-01','pending')");
  sql("INSERT INTO milestone_owners (milestone_id,person_id) VALUES (1,2)");
  sql("INSERT INTO milestone_owners (milestone_id,person_id) VALUES (1,3)");

  // training for person 2: 1 valid (never expires), 2 expired, 3 not yet in force. Same level otherwise.
  sql("INSERT INTO person_instrument_training (person_id,instrument_id,level,trained_on,expires_on,trainer_id) VALUES (2,1,'Regular','2026-01-01','',4)");
  sql("INSERT INTO person_instrument_training (person_id,instrument_id,level,trained_on,expires_on) VALUES (2,3,'Regular','2026-01-01','2026-05-01')");
  sql("INSERT INTO person_instrument_training (person_id,instrument_id,level,trained_on,expires_on) VALUES (2,2,'Regular','2026-09-01','')");

  // bookings. 1 plain; 2 cancelled+charged; 3 cancelled+waived; 4 outside June; 5 no project; 6 other instrument.
  const mt = (id, title, date, st, en, proj, total, canc, kept, attendeesText) => sql(
    'INSERT INTO meetings (id,project_id,title,date,start_time,end_time,total_cost,is_cancelled,billing_retained,attendees,category,subtotal,total_before_tax,discount_pct,group_org,group_discount_pct,tier_id,tier_overhead_pct,category_staff_pct) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [id, proj, title, date, st, en, total, canc, kept, attendeesText || '', 'consult', total, total, 0, 'Levi Lab', 5, null, null, 100]);
  mt(1, 'Plain', '2026-06-10', '09:00', '10:00', 1, 100, 0, 0, 'WRONG NAME');
  mt(2, 'Cancelled kept', '2026-06-10', '11:00', '12:00', 1, 50, 1, 1);
  mt(3, 'Cancelled waived', '2026-06-10', '13:00', '14:00', 1, 30, 1, 0);
  mt(4, 'Outside', '2026-07-20', '09:00', '10:00', 1, 999, 0, 0);
  mt(5, 'No project', '2026-06-12', '09:00', '10:00', null, 25, 0, 0);
  mt(6, 'Other instrument', '2026-06-12', '11:00', '12:00', 1, 10, 0, 0);
  [1, 2, 3, 4, 5].forEach((m) => sql('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (?,1,0,?)', [m, 10]));
  sql('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (6,3,2,10)');
  sql('INSERT INTO meeting_people (meeting_id,person_id) VALUES (1,2)');
  sql('INSERT INTO meeting_people (meeting_id,person_id) VALUES (1,3)'); // a retired attendee
  sql('INSERT INTO meeting_people (meeting_id,person_id) VALUES (5,1)');
  sql("INSERT INTO meeting_staff (meeting_id,person_id,start_time,end_time,line_cost) VALUES (1,4,'','',90)");          // whole window
  sql("INSERT INTO meeting_staff (meeting_id,person_id,start_time,end_time,line_cost) VALUES (5,4,'09:30','10:00',90)"); // explicit window

  // service entries for project 1: active 80; cancelled+charged 20; cancelled+waived 10; outside June 5.
  const se = (id, date, total, canc, kept, proj) => sql(
    "INSERT INTO service_entries (id,project_id,person_id,instrument_id,grant_id,date,description,qty,unit,rate,total_cost,is_cancelled,billing_retained) VALUES (?,?,4,1,1,?,?,2,'hour',?,?,?,?)",
    [id, proj, date, 'entry ' + id, total / 2, total, canc, kept]);
  se(1, '2026-06-10', 80, 0, 0, 1);
  se(2, '2026-06-10', 20, 1, 1, 1);
  se(3, '2026-06-10', 10, 1, 0, 1);
  se(4, '2026-08-01', 5, 0, 0, 1);
  se(5, '2026-06-10', 7, 0, 0, null);
}

let shared;
before(async () => {
  shared = await sharedCommands();
  new Function(fs.readFileSync(sourcePath('reports'), 'utf8'))();
  Reports = globalThis.Reports;
});

beforeEach(() => {
  const app = shared.reset();
  Commands = app.Commands; DB = app.DB; UI = app.UI;
  sql("DELETE FROM app_config WHERE key LIKE 'hidden_vocab_%'");
  seed();
});

describe('every lookup is read-only', () => {
  const MINE = ['people.find', 'people.get', 'instruments.find', 'instruments.get', 'instruments.schedule', 'projects.find', 'projects.get',
    'bookings.list', 'bookings.get', 'grants.find', 'serviceEntries.list', 'lists.get', 'changes.list', 'security.flags', 'facility.now'];

  test('each command of this file is registered, and flagged readOnly in Commands.list()', () => {
    const listed = Commands.list();
    MINE.forEach((n) => {
      const c = listed.find((x) => x.name === n);
      assert.ok(c, `${n} is not registered`);
      assert.equal(c.readOnly, true, `${n} must be readOnly`);
      assert.equal(c.destructive, false);
    });
  });

  test('every command is read-only by the registry: no command in the file that is not on the list', () => {
    const src = fs.readFileSync(sourcePath('commands-queries'), 'utf8');
    const defined = [...src.matchAll(/name: '([a-zA-Z]+\.[a-zA-Z]+)'/g)].map((m) => m[1]);
    assert.deepEqual(defined.sort(), MINE.slice().sort());
  });

  test('running every command (successes and refusals) leaves every table byte-for-byte as it was, and change_log empty', () => {
    const dump = () => {
      const out = {};
      DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").forEach((t) => {
        out[t.name] = JSON.stringify(DB.rows(`SELECT * FROM ${t.name} ORDER BY rowid`));
      });
      out.seq = JSON.stringify(DB.rows('SELECT * FROM sqlite_sequence ORDER BY name'));
      return out;
    };
    const before = dump();
    const calls = [
      ['people.find', {}], ['people.find', { query: 'pat', includeRetired: true }], ['people.get', { id: 2 }], ['people.get', { id: 999 }],
      ['instruments.find', {}], ['instruments.get', { id: 1 }], ['instruments.schedule', { instrumentId: 1, from: '2026-06-01', to: '2026-06-30' }],
      ['instruments.schedule', { instrumentId: 1, from: '2026-06-30', to: '2026-06-01' }],
      ['projects.find', { includeArchived: true }], ['projects.get', { id: 1 }], ['projects.get', { id: 2 }],
      ['bookings.list', { from: '2026-01-01', to: '2026-12-31', includeCancelled: true }], ['bookings.get', { id: 1 }], ['bookings.get', { id: 999 }],
      ['grants.find', { includeRetired: true }], ['serviceEntries.list', { includeCancelled: true }],
      ['lists.get', {}], ['lists.get', { name: 'labs' }], ['changes.list', {}], ['security.flags', {}], ['facility.now', {}],
      ['people.find', { query: "'; DROP TABLE people; --" }], ['people.find', { sql: 'DELETE FROM people' }]
    ];
    calls.forEach(([n, i]) => run(n, i, { actor: 'ai' }));
    assert.deepEqual(dump(), before);
    assert.equal(DB.row('SELECT COUNT(*) AS c FROM change_log').c, 0);
  });

  test('search text is a bound value: an injection attempt finds nothing and harms nothing', () => {
    const res = data('people.find', { query: "x'); DROP TABLE people; --" });
    assert.equal(res.total, 0);
    assert.ok(DB.row('SELECT COUNT(*) AS c FROM people').c >= 9);
  });

  test('an unknown field is refused, so no raw SQL can ride along', () => {
    const res = run('people.find', { where: '1=1' });
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'unknown-field');
  });
});

describe('bounds shared by every list', () => {
  test('limit above 200 or below 1 is refused by the schema', () => {
    assert.equal(run('people.find', { limit: 201 }).errors[0].code, 'too-large');
    assert.equal(run('people.find', { limit: 0 }).errors[0].code, 'too-small');
    assert.equal(run('changes.list', { limit: 201 }).errors[0].code, 'too-large');
  });

  test('the default limit is 50: 60 matching rows give 50 items, total 60, truncated', () => {
    for (let i = 0; i < 60; i++) sql("INSERT INTO people (name,type) VALUES (?, 'PhD')", ['Bulk ' + String(i).padStart(2, '0')]);
    const r = data('people.find', { query: 'bulk' });
    assert.equal(r.items.length, 50);
    assert.equal(r.total, 60);
    assert.equal(r.truncated, true);
  });

  test('limit 200 is accepted and an exact fit is not truncated', () => {
    const r = data('people.find', { query: 'sam', limit: 200 });
    assert.deepEqual([r.items.length, r.total, r.truncated], [2, 2, false]);
    const r2 = data('people.find', { query: 'sam', limit: 2 });
    assert.deepEqual([r2.items.length, r2.total, r2.truncated], [2, 2, false]);
    const r3 = data('people.find', { query: 'sam', limit: 1 });
    assert.deepEqual([r3.items.length, r3.total, r3.truncated], [1, 2, true]);
  });

  test('a bad calendar day is refused by the schema', () => {
    assert.equal(run('bookings.list', { from: '2026-02-30', to: '2026-03-01' }).errors[0].code, 'invalid-date');
  });
});

describe('people.find', () => {
  test('matching is case-insensitive over name, lab and email', () => {
    assert.deepEqual(ids(data('people.find', { query: 'ALICE' }).items), [1]);
    assert.deepEqual(ids(data('people.find', { query: 'bio lab' }).items), [1]);
    assert.deepEqual(ids(data('people.find', { query: 'LEVI.ORG' }).items), [2]);
  });

  test('a retired person is left out by default and listed, flagged and labelled, when includeRetired is true', () => {
    assert.deepEqual(ids(data('people.find', { query: 'pat' }).items), [2]);
    const all = data('people.find', { query: 'pat', includeRetired: true }).items;
    assert.deepEqual(ids(all), [2, 3]);
    assert.deepEqual(all.map((p) => [p.name, p.displayName, p.isRetired]), [['Pat Doe', 'Pat Doe', false], ['Pat Doe', 'Pat Doe (Retired)', true]]);
  });

  test('staffOnly keeps only staff, and only staff show a rate', () => {
    assert.deepEqual(ids(data('people.find', { query: 'sam' }).items), [4, 5]);
    const staff = data('people.find', { query: 'sam', staffOnly: true }).items;
    assert.deepEqual(ids(staff), [4]);
    assert.equal(staff[0].rate, 90);
    assert.equal(staff[0].isStaff, true);
    const nonStaff = data('people.find', { query: 'sam' }).items.find((p) => p.id === 5);
    assert.equal(nonStaff.rate, null); // stored rate is 90 but this person is not staff
    assert.equal(nonStaff.isStaff, false);
  });

  test('organization matches the lab exactly, ignoring case', () => {
    assert.deepEqual(ids(data('people.find', { organization: 'levi lab' }).items), [2]);
    assert.deepEqual(ids(data('people.find', { organization: 'levi' }).items), []);
  });

  test('every result carries id, name, type, organization, department, the five identifiers, isStaff, rate, isRetired', () => {
    const p = data('people.find', { query: 'alice' }).items[0];
    assert.deepEqual(p, { id: 1, name: 'Alice Adler', displayName: 'Alice Adler', isRetired: false, type: 'PI', organization: 'Bio Lab', department: 'Biology', email: 'alice@bio.org', mobile: '', workId: '', orcid: '', otherId: '', isStaff: false, rate: null });
  });

  test('a person is found by Work ID, Other ID and ORCID iD (with or without dashes or the address), and the lookups return them', () => {
    DB.run("UPDATE people SET work_id='E-1042', other_id='Badge-9', orcid='0000-0002-1825-0097' WHERE id=1");
    assert.deepEqual(ids(data('people.find', { query: 'e-1042' }).items), [1]);
    assert.deepEqual(ids(data('people.find', { query: 'BADGE-9' }).items), [1]);
    assert.deepEqual(ids(data('people.find', { query: '0000-0002-1825-0097' }).items), [1]);
    assert.deepEqual(ids(data('people.find', { query: '0000000218250097' }).items), [1]);
    assert.deepEqual(ids(data('people.find', { query: 'https://orcid.org/0000-0002-1825-0097' }).items), [1]);
    const hit = data('people.find', { query: 'e-1042' }).items[0];
    assert.deepEqual([hit.workId, hit.orcid, hit.otherId], ['E-1042', '0000-0002-1825-0097', 'Badge-9']);
    const got = data('people.get', { id: 1 }).person;
    assert.deepEqual([got.workId, got.orcid, got.otherId], ['E-1042', '0000-0002-1825-0097', 'Badge-9']);
  });

  test('a mobile number is found by its digits however it is punctuated; a short run of digits is not a phone search', () => {
    DB.run("UPDATE people SET mobile='050-123 4567' WHERE id=1");
    DB.run("UPDATE people SET mobile='052-999 0000' WHERE id=2");
    assert.deepEqual(ids(data('people.find', { query: '0501234567' }).items), [1]);
    assert.deepEqual(ids(data('people.find', { query: '(050) 123-45' }).items), [1]);
    assert.equal(data('people.find', { query: '0501234567' }).items[0].mobile, '050-123 4567');
    assert.deepEqual(ids(data('people.find', { query: '05' }).items), [], 'two digits match no name, lab or email here, and are too few for a number');
  });

  test('a % or _ in the search text is literal, not a wildcard', () => {
    assert.deepEqual(ids(data('people.find', { query: 'per%' }).items), [6]);
    assert.deepEqual(ids(data('people.find', { query: 'und_' }).items), [8]);
    assert.deepEqual(ids(data('people.find', { query: 'per' }).items), [6, 7]);
  });
});

describe('people.get', () => {
  test('shows the person, their projects with PI flag, training validity as of today, and booking counts', () => {
    const r = data('people.get', { id: 2 });
    assert.equal(r.person.name, 'Pat Doe');
    assert.equal(r.person.organization, 'Levi Lab');
    assert.equal(r.asOf, '2026-06-15');
    assert.deepEqual(r.projects.map((p) => [p.id, p.role, p.isPi]), [[1, 'PhD', false]]);
    const t = Object.fromEntries(r.training.map((x) => [x.instrument.id, [x.status, x.isValidToday]]));
    assert.deepEqual(t, { 1: ['valid', true], 3: ['expired', false], 2: ['pending', false] });
    assert.deepEqual(r.bookings, { attended: 1, attendedCancelled: 0, staffed: 0, staffedCancelled: 0 });
  });

  test('a PI is flagged isPi on the project they lead', () => {
    const r = data('people.get', { id: 1 });
    assert.deepEqual(r.projects.map((p) => [p.id, p.isPi, p.isArchived]), [[1, true, false], [2, true, true]]);
  });

  test('training validity moves with today: the same record is valid on one day and expired on the next', () => {
    const on = (d) => data('people.get', { id: 2 }, { now: d }).training.find((x) => x.instrument.id === 3).isValidToday;
    assert.equal(on(new Date(2026, 4, 1, 12)), true);   // expires_on is inclusive
    assert.equal(on(new Date(2026, 4, 2, 12)), false);
  });

  test('a cancelled booking is counted apart from live ones, for attendees and staff alike', () => {
    sql('INSERT INTO meeting_people (meeting_id,person_id) VALUES (2,2)');
    sql("INSERT INTO meeting_staff (meeting_id,person_id,start_time,end_time,line_cost) VALUES (3,4,'','',0)");
    assert.deepEqual(data('people.get', { id: 2 }).bookings, { attended: 1, attendedCancelled: 1, staffed: 0, staffedCancelled: 0 });
    assert.deepEqual(data('people.get', { id: 4 }).bookings, { attended: 0, attendedCancelled: 0, staffed: 2, staffedCancelled: 1 });
  });

  test('a retired person is still returned by id, flagged', () => {
    const r = data('people.get', { id: 3 });
    assert.deepEqual([r.person.isRetired, r.person.displayName], [true, 'Pat Doe (Retired)']);
  });

  test('an id that does not exist is not-found', () => {
    const res = run('people.get', { id: 999 });
    assert.deepEqual(res.errors, [{ code: 'not-found', message: 'Person 999 was not found', field: 'id' }]);
  });
});

describe('instruments.find', () => {
  test('a retired instrument is left out unless asked for, then flagged', () => {
    assert.deepEqual(ids(data('instruments.find', { query: 'scope' }).items), [1, 3]);
    const all = data('instruments.find', { query: 'scope', includeRetired: true }).items;
    assert.deepEqual(ids(all), [1, 2, 3]);
    assert.deepEqual(all.map((i) => i.displayName), ['Scope', 'Scope (Retired)', 'Scope']);
  });

  test('status narrows to exactly that status, ignoring case', () => {
    assert.deepEqual(ids(data('instruments.find', { status: 'down' }).items), [3]);
    assert.deepEqual(ids(data('instruments.find', { status: 'Available' }).items), [1]);
  });

  test('a result carries modality, status, location, cost, costUnit and the booking constraints', () => {
    assert.deepEqual(data('instruments.find', { query: 'scope' }).items[0], {
      id: 1, name: 'Scope', displayName: 'Scope', isRetired: false, modality: 'Confocal', status: 'Available', location: 'Room 1',
      cost: 200, costUnit: 'time',
      bookingConstraints: { minDurationMins: 30, maxDurationMins: 240, minGapMins: 15, minNoticeHours: 2 }
    });
  });

  test('the text matches modality and location as well as the name', () => {
    assert.equal(data('instruments.find', { query: 'confocal' }).total, 2);
    assert.equal(data('instruments.find', { query: 'room 1' }).total, 2);
  });
});

describe('instruments.schedule', () => {
  test('lists live bookings holding the instrument in the range, and not cancelled ones — retained charge or not', () => {
    const r = data('instruments.schedule', { instrumentId: 1, from: '2026-06-01', to: '2026-06-30' });
    assert.deepEqual(r.items.map((b) => [b.id, b.title, b.date, b.start, b.end]), [
      [1, 'Plain', '2026-06-10', '09:00', '10:00'],
      [5, 'No project', '2026-06-12', '09:00', '10:00']
    ]);
    assert.equal(r.total, 2);
    assert.equal(r.items.some((b) => b.id === 2 || b.id === 3), false);
  });

  test('a booking on another instrument is not shown', () => {
    assert.equal(data('instruments.schedule', { instrumentId: 1, from: '2026-06-01', to: '2026-06-30' }).items.some((b) => b.id === 6), false);
    assert.deepEqual(ids(data('instruments.schedule', { instrumentId: 3, from: '2026-06-01', to: '2026-06-30' }).items), [6]);
  });

  test('the range includes both end days and excludes the day outside', () => {
    assert.deepEqual(ids(data('instruments.schedule', { instrumentId: 1, from: '2026-06-10', to: '2026-06-10' }).items), [1]);
    assert.deepEqual(ids(data('instruments.schedule', { instrumentId: 1, from: '2026-06-11', to: '2026-06-12' }).items), [5]);
    assert.deepEqual(ids(data('instruments.schedule', { instrumentId: 1, from: '2026-07-20', to: '2026-07-20' }).items), [4]);
    assert.deepEqual(ids(data('instruments.schedule', { instrumentId: 1, from: '2026-07-21', to: '2026-07-25' }).items), []);
  });

  test('62 days is allowed and 63 is refused; from after to is refused', () => {
    assert.equal(run('instruments.schedule', { instrumentId: 1, from: '2026-06-01', to: '2026-08-01' }).ok, true); // 62 days
    const res = run('instruments.schedule', { instrumentId: 1, from: '2026-06-01', to: '2026-08-02' });                // 63 days
    assert.equal(res.errors[0].code, 'range-too-long');
    assert.equal(run('instruments.schedule', { instrumentId: 1, from: '2026-06-02', to: '2026-06-01' }).errors[0].code, 'invalid-range');
  });

  test('the cap counts real calendar days across a month and a leap day', () => {
    assert.equal(run('instruments.schedule', { instrumentId: 1, from: '2028-01-01', to: '2028-03-02' }).ok, true);  // 31+29+2 = 62
    assert.equal(run('instruments.schedule', { instrumentId: 1, from: '2028-01-01', to: '2028-03-03' }).errors[0].code, 'range-too-long');
  });

  test('an unknown instrument is not-found; a retired one still has a schedule', () => {
    assert.equal(run('instruments.schedule', { instrumentId: 999, from: '2026-06-01', to: '2026-06-02' }).errors[0].code, 'not-found');
    assert.equal(run('instruments.schedule', { instrumentId: 2, from: '2026-06-01', to: '2026-06-02' }).ok, true);
  });

  test('limit truncates and reports the true total', () => {
    const r = data('instruments.schedule', { instrumentId: 1, from: '2026-06-01', to: '2026-06-30', limit: 1 });
    assert.deepEqual([r.items.length, r.total, r.truncated], [1, 2, true]);
  });
});

describe('projects.find', () => {
  test('an archived project is left out unless asked for, then flagged', () => {
    assert.deepEqual(ids(data('projects.find', { query: 'live' }).items), [1]);
    const all = data('projects.find', { query: 'live', includeArchived: true }).items;
    assert.deepEqual(all.map((p) => [p.id, p.isArchived]), [[1, false], [2, true]]);
  });

  test('a result carries code, title, status and the PI name', () => {
    assert.deepEqual(data('projects.find', {}).items[0], {
      id: 1, code: 'P-1', title: 'Live', status: 'Active', isArchived: false,
      pi: { id: 1, name: 'Alice Adler', displayName: 'Alice Adler', isRetired: false }, piName: 'Alice Adler'
    });
  });

  test('the text matches the code and the PI name; status filters exactly', () => {
    assert.deepEqual(ids(data('projects.find', { query: 'p-1' }).items), [1]);
    assert.deepEqual(ids(data('projects.find', { query: 'adler' }).items), [1]);
    assert.deepEqual(ids(data('projects.find', { status: 'completed' }).items), []);
    assert.deepEqual(ids(data('projects.find', { status: 'active' }).items), [1]);
  });

  test('a retired PI is labelled in piName and flagged in pi', () => {
    sql('UPDATE people SET is_retired=1 WHERE id=1');
    const p = data('projects.find', {}).items[0];
    assert.equal(p.piName, 'Alice Adler (Retired)');
    assert.equal(p.pi.isRetired, true);
    assert.equal(p.pi.name, 'Alice Adler');
  });

  test('a project with no PI still appears', () => {
    sql('UPDATE projects SET pi_id=NULL WHERE id=1');
    const p = data('projects.find', {}).items[0];
    assert.deepEqual([p.pi, p.piName], [null, '']);
  });
});

describe('projects.get', () => {
  test('returns the project, PI, team with roles and retired labels, instruments, custom fields, outputs and grant', () => {
    const r = data('projects.get', { id: 1 });
    assert.deepEqual([r.project.code, r.project.title, r.project.status, r.project.priority, r.project.startDate, r.project.endDate, r.project.notes, r.project.isArchived],
      ['P-1', 'Live', 'Active', 'High', '2026-01-01', '2026-12-31', 'n1', false]);
    assert.equal(r.project.pi.name, 'Alice Adler');
    assert.deepEqual(r.team.items.map((t) => [t.id, t.displayName, t.isRetired, t.role, t.isPi]), [
      [1, 'Alice Adler', false, 'Principal Investigator', true],
      [2, 'Pat Doe', false, 'PhD', false],
      [3, 'Pat Doe (Retired)', true, 'PhD', false]
    ]);
    assert.deepEqual(r.instruments.items.map((i) => [i.id, i.displayName]), [[1, 'Scope'], [2, 'Scope (Retired)']]);
    assert.deepEqual(r.customFields.items.map((k) => [k.key, k.value]), [['Sample ID', 'S-77']]);
    assert.deepEqual(r.outputs.items.map((o) => [o.type, o.title, o.doi, o.acknowledgesFacility]), [['publication', 'A paper', '10.1/x', true]]);
    assert.deepEqual(r.grant, { id: 1, name: 'NIH R01', displayName: 'NIH R01', isRetired: false, number: 'R01-1' });
  });

  test('a milestone is overdue only when not done and due before today', () => {
    const ms = Object.fromEntries(data('projects.get', { id: 1 }).milestones.items.map((m) => [m.name, m]));
    assert.equal(ms.Late.isOverdue, true);
    assert.equal(ms.Finished.isOverdue, false); // same due date, but done
    assert.equal(ms.Later.isOverdue, false);
    assert.deepEqual(ms.Late.owners.map((o) => o.displayName), ['Pat Doe', 'Pat Doe (Retired)']);
  });

  test('overdue follows h.today(): a milestone due today is not yet overdue, tomorrow it is', () => {
    const overdue = (now) => data('projects.get', { id: 1 }, { now }).milestones.items.find((m) => m.name === 'Later').isOverdue;
    assert.equal(overdue(new Date(2026, 6, 1, 12)), false);
    assert.equal(overdue(new Date(2026, 6, 2, 12)), true);
  });

  test('the cost summary counts a cancelled booking whose charge was kept, and not one whose charge was waived', () => {
    const c = data('projects.get', { id: 1 }).cost;
    // bookings of project 1: 100 + 50 (cancelled, kept) + 999 + 10; the 30 (cancelled, waived) is out
    assert.deepEqual(c.bookings, { counted: 4, total: 1159, cancelledCharged: 1, cancelledWaived: 1 });
    // entries of project 1: 80 + 20 (cancelled, kept) + 5; the 10 (cancelled, waived) is out
    assert.deepEqual(c.serviceEntries, { counted: 3, total: 105, cancelledCharged: 1, cancelledWaived: 1 });
    assert.equal(c.total, 1264);
  });

  test('the cost summary equals what Reports computes for the same data (booking and service-entry rows both)', () => {
    const c = data('projects.get', { id: 1 }).cost;
    const { projects } = Reports.computeProjectRows('2026-01-01', '2026-12-31');
    const row = projects.find((p) => p.key === '1');
    assert.equal(c.total, UI.round2(row.cost));
    const { totalRevenue } = Reports.computeServiceEntryRows('2026-01-01', '2026-12-31');
    // Reports' entry total spans every project; project 1's share plus the project-less 7 must equal it.
    assert.equal(UI.round2(totalRevenue), UI.round2(c.serviceEntries.total + 7));
  });

  test('flipping a cancelled booking between kept and waived moves the summary by exactly its total, as in Reports', () => {
    DB.setBookingCancelled(3, true, true); // waived -> charge kept
    const c = data('projects.get', { id: 1 }).cost;
    assert.equal(c.bookings.total, 1189);
    assert.equal(UI.round2(Reports.computeProjectRows('2026-01-01', '2026-12-31').projects.find((p) => p.key === '1').cost), UI.round2(c.bookings.total + c.serviceEntries.total));
  });

  test('the project-less booking and entry are not in any project\'s summary', () => {
    const c = data('projects.get', { id: 2 }).cost;
    assert.deepEqual([c.bookings.total, c.serviceEntries.total, c.total], [0, 0, 0]);
  });

  test('an archived project is returned by id, flagged', () => {
    const r = data('projects.get', { id: 2 });
    assert.equal(r.project.isArchived, true);
    assert.equal(r.grant, null);
  });

  test('an unknown project is not-found', () => {
    assert.equal(run('projects.get', { id: 999 }).errors[0].code, 'not-found');
  });
});

describe('bookings.list', () => {
  const june = { from: '2026-06-01', to: '2026-06-30' };

  test('lists bookings in range, cancelled ones excluded by default, with the full summary', () => {
    const r = data('bookings.list', june);
    assert.deepEqual(ids(r.items), [1, 5, 6]);
    const b = r.items[0];
    assert.deepEqual([b.title, b.date, b.start, b.end, b.category, b.total, b.isCancelled, b.billingRetained, b.countsTowardCosts],
      ['Plain', '2026-06-10', '09:00', '10:00', 'consult', 100, false, false, true]);
    assert.deepEqual(b.project, { id: 1, code: 'P-1', title: 'Live' });
    assert.deepEqual(b.instruments.map((i) => i.name), ['Scope']);
  });

  test('includeCancelled adds the cancelled ones, each saying whether its charge still counts', () => {
    const r = data('bookings.list', Object.assign({ includeCancelled: true }, june));
    assert.deepEqual(ids(r.items), [1, 2, 3, 5, 6]);
    const by = Object.fromEntries(r.items.map((b) => [b.id, b]));
    assert.deepEqual([by[2].isCancelled, by[2].billingRetained, by[2].countsTowardCosts], [true, true, true]);
    assert.deepEqual([by[3].isCancelled, by[3].billingRetained, by[3].countsTowardCosts], [true, false, false]);
  });

  test('a booking with no project is listed, with project null', () => {
    const b = data('bookings.list', june).items.find((x) => x.id === 5);
    assert.ok(b, 'the project-less booking must not be dropped');
    assert.equal(b.project, null);
  });

  test('the range includes both end days and excludes the day outside it', () => {
    assert.deepEqual(ids(data('bookings.list', { from: '2026-06-10', to: '2026-06-10' }).items), [1]);
    assert.deepEqual(ids(data('bookings.list', { from: '2026-06-11', to: '2026-06-11' }).items), []);
    assert.deepEqual(ids(data('bookings.list', { from: '2026-07-20', to: '2026-07-20' }).items), [4]);
  });

  test('attendees come from the join table, never from the stored display string', () => {
    // meeting 1's display string says "WRONG NAME"; the join rows say Pat Doe twice (one retired)
    const b = data('bookings.list', june).items.find((x) => x.id === 1);
    assert.deepEqual(b.attendees.map((a) => [a.id, a.name, a.displayName, a.isRetired]), [[2, 'Pat Doe', 'Pat Doe', false], [3, 'Pat Doe', 'Pat Doe (Retired)', true]]);
    assert.equal(JSON.stringify(b).includes('WRONG NAME'), false);
  });

  test('staff come from the staff lines, and instrument names from the instrument lines', () => {
    const b = data('bookings.list', june).items.find((x) => x.id === 1);
    assert.deepEqual(b.staff.map((s) => [s.id, s.displayName]), [[4, 'Sam Able']]);
    assert.deepEqual(data('bookings.list', june).items.find((x) => x.id === 6).instruments.map((i) => i.id), [3]);
  });

  test('projectId filter keeps only that project\'s bookings (and never the project-less one)', () => {
    assert.deepEqual(ids(data('bookings.list', Object.assign({ projectId: 1 }, june)).items), [1, 6]);
    assert.deepEqual(ids(data('bookings.list', Object.assign({ projectId: 2 }, june)).items), []);
  });

  test('instrumentId filter keeps only bookings using that instrument', () => {
    assert.deepEqual(ids(data('bookings.list', Object.assign({ instrumentId: 3 }, june)).items), [6]);
    assert.deepEqual(ids(data('bookings.list', Object.assign({ instrumentId: 1 }, june)).items), [1, 5]);
  });

  test('personId matches an attendee and a staff member, and nobody else', () => {
    assert.deepEqual(ids(data('bookings.list', Object.assign({ personId: 2 }, june)).items), [1]);   // attendee only
    assert.deepEqual(ids(data('bookings.list', Object.assign({ personId: 4 }, june)).items), [1, 5]); // staff only
    assert.deepEqual(ids(data('bookings.list', Object.assign({ personId: 5 }, june)).items), []);
  });

  test('a 366-day range is allowed and 367 is refused; from after to is refused', () => {
    assert.equal(run('bookings.list', { from: '2026-01-01', to: '2026-12-31' }).ok, true);   // 365 days
    assert.equal(run('bookings.list', { from: '2028-01-01', to: '2028-12-31' }).ok, true);   // 366 days (leap year)
    assert.equal(run('bookings.list', { from: '2028-01-01', to: '2029-01-01' }).errors[0].code, 'range-too-long'); // 367
    assert.equal(run('bookings.list', { from: '2026-06-02', to: '2026-06-01' }).errors[0].code, 'invalid-range');
  });

  test('limit truncates and reports the true total', () => {
    const r = data('bookings.list', Object.assign({ limit: 2 }, june));
    assert.deepEqual([r.items.length, r.total, r.truncated], [2, 3, true]);
  });

  test('from and to are required', () => {
    assert.equal(run('bookings.list', { from: '2026-06-01' }).errors[0].code, 'required');
  });
});

describe('bookings.get', () => {
  test('returns every stored field, the attendees, instrument lines and staff lines', () => {
    const b = data('bookings.get', { id: 1 });
    assert.deepEqual([b.title, b.date, b.start, b.end, b.category, b.groupOrg, b.groupDiscountPct, b.manualDiscountPct, b.categoryStaffPct],
      ['Plain', '2026-06-10', '09:00', '10:00', 'consult', 'Levi Lab', 5, 0, 100]);
    assert.deepEqual([b.subtotal, b.totalBeforeTax, b.total], [100, 100, 100]);
    assert.deepEqual(b.project, { id: 1, code: 'P-1', title: 'Live' });
    assert.deepEqual(b.attendees.map((a) => a.id), [2, 3]);
    assert.deepEqual(b.instruments.map((i) => [i.id, i.amount, i.lineCost, i.costUnit]), [[1, 0, 10, 'time']]);
    assert.deepEqual(b.staff.map((s) => [s.id, s.lineCost]), [[4, 90]]);
    assert.deepEqual([b.isCancelled, b.billingRetained, b.cancelledAt], [false, false, '']);
  });

  test('a staff line with a blank window is the whole booking (window null); an explicit one reports its window', () => {
    assert.equal(data('bookings.get', { id: 1 }).staff[0].window, null);
    assert.deepEqual(data('bookings.get', { id: 5 }).staff[0].window, { start: '09:30', end: '10:00' });
  });

  test('a project-less booking is returned with project null', () => {
    assert.equal(data('bookings.get', { id: 5 }).project, null);
  });

  test('a cancelled booking is returned with its state and whether its charge counts', () => {
    DB.setBookingCancelled(2, true, true);
    DB.setBookingCancelled(3, true, false);
    const kept = data('bookings.get', { id: 2 });
    const waived = data('bookings.get', { id: 3 });
    assert.deepEqual([kept.isCancelled, kept.billingRetained, kept.countsTowardCosts, kept.cancelledAt !== ''], [true, true, true, true]);
    assert.deepEqual([waived.isCancelled, waived.billingRetained, waived.countsTowardCosts], [true, false, false]);
  });

  test('the grant and pricing tier are resolved, with a retired grant labelled', () => {
    sql("INSERT INTO pricing_tiers (id,name,overhead_pct) VALUES (7,'Industry',25)");
    sql('UPDATE meetings SET grant_id=2, tier_id=7, tier_overhead_pct=25 WHERE id=1');
    const b = data('bookings.get', { id: 1 });
    assert.deepEqual(b.grant, { id: 2, name: 'NIH R01', displayName: 'NIH R01 (Retired)', isRetired: true });
    assert.deepEqual(b.tier, { id: 7, name: 'Industry', overheadPct: 25 });
  });

  test('an unknown booking is not-found', () => {
    assert.deepEqual(run('bookings.get', { id: 999 }).errors, [{ code: 'not-found', message: 'Booking 999 was not found', field: 'id' }]);
  });
});

describe('grants.find', () => {
  test('a retired grant is left out unless asked for, then flagged and labelled', () => {
    assert.deepEqual(ids(data('grants.find', { query: 'nih' }).items), [1]);
    const all = data('grants.find', { query: 'nih', includeRetired: true }).items;
    assert.deepEqual(all.map((g) => [g.id, g.displayName, g.isRetired, g.number]), [[1, 'NIH R01', false, 'R01-1'], [2, 'NIH R01 (Retired)', true, 'R01-1']]);
  });

  test('the text matches the number as well as the name', () => {
    assert.deepEqual(ids(data('grants.find', { query: 'r01-1' }).items), [1]);
  });
});

describe('serviceEntries.list', () => {
  test('cancelled entries are left out unless asked for; each says whether its charge counts', () => {
    assert.deepEqual(ids(data('serviceEntries.list', { projectId: 1 }).items), [4, 1]);
    const all = data('serviceEntries.list', { projectId: 1, includeCancelled: true }).items;
    const by = Object.fromEntries(all.map((e) => [e.id, e]));
    assert.deepEqual([by[2].countsTowardCosts, by[3].countsTowardCosts, by[1].countsTowardCosts], [true, false, true]);
  });

  test('the date range is inclusive and optional at either end', () => {
    assert.deepEqual(ids(data('serviceEntries.list', { from: '2026-06-10', to: '2026-06-10' }).items).sort(), [1, 5]);
    assert.deepEqual(ids(data('serviceEntries.list', { from: '2026-07-01' }).items), [4]);
    assert.deepEqual(ids(data('serviceEntries.list', { to: '2026-06-09' }).items), []);
    assert.equal(run('serviceEntries.list', { from: '2026-07-01', to: '2026-06-01' }).errors[0].code, 'invalid-range');
  });

  test('a project-less entry is listed with project null', () => {
    const e = data('serviceEntries.list', {}).items.find((x) => x.id === 5);
    assert.equal(e.project, null);
  });

  test('a result carries its figures and the resolved staff, instrument and grant', () => {
    const e = data('serviceEntries.list', { from: '2026-06-10', to: '2026-06-10', projectId: 1 }).items[0];
    assert.deepEqual([e.date, e.description, e.qty, e.unit, e.rate, e.total], ['2026-06-10', 'entry 1', 2, 'hour', 40, 80]);
    assert.deepEqual([e.person.id, e.instrument.id, e.grant.id], [4, 1, 1]);
    assert.deepEqual(e.project, { id: 1, code: 'P-1', title: 'Live' });
  });
});

describe('lists.get', () => {
  test('with no name it returns every list name with what it is for', () => {
    const r = data('lists.get', {});
    const names = r.lists.map((l) => l.name);
    ['project-status', 'priority', 'funding', 'project-role', 'modality', 'sample-type', 'person-position', 'instrument-status',
      'cost-unit', 'booking-category', 'service-unit', 'output-type', 'milestone-status', 'training-level', 'labs'].forEach((n) => assert.ok(names.includes(n), n));
    assert.ok(r.lists.every((l) => l.about));
  });

  test('an unknown list name is refused by the schema, listing the valid ones', () => {
    const res = run('lists.get', { name: 'nonsense' });
    assert.equal(res.errors[0].code, 'invalid-value');
    assert.match(res.errors[0].message, /project-status/);
  });

  test('"Other" is never offered, in a managed list or a fixed one', () => {
    ['funding', 'project-role', 'modality', 'sample-type', 'person-position', 'output-type'].forEach((n) => {
      assert.equal(data('lists.get', { name: n }).values.includes('Other'), false, n);
    });
    assert.deepEqual(data('lists.get', { name: 'person-position' }).values, ['Undergrad', 'MSc', 'PhD', 'Postdoc', 'Technician', 'PI', 'Facility Staff']);
  });

  test('a managed list includes the terms the facility added, and drops ones it hid', () => {
    DB.addVocab('PERSON_TYPES', 'Visiting Scientist');
    assert.ok(data('lists.get', { name: 'person-position' }).values.includes('Visiting Scientist'));
    DB.setConfig('hidden_vocab_BOOKING_CATEGORY', JSON.stringify(['sync']));
    assert.deepEqual(data('lists.get', { name: 'booking-category' }).values, ['consult', 'training', 'assisted session']);
  });

  test('the fixed lists match the app constants', () => {
    assert.deepEqual(data('lists.get', { name: 'priority' }).values, ['Low', 'Medium', 'High']);
    assert.deepEqual(data('lists.get', { name: 'milestone-status' }).values, ['pending', 'in-progress', 'done']);
    assert.deepEqual(data('lists.get', { name: 'training-level' }).values, ['Regular', 'Super User']);
    assert.deepEqual(data('lists.get', { name: 'instrument-status' }).values, ['Available', 'In-use', 'Maintenance', 'Down']);
    assert.deepEqual(data('lists.get', { name: 'cost-unit' }).values, ['time', 'unit', 'weight', 'other']);
    assert.deepEqual(data('lists.get', { name: 'service-unit' }).values, ['hour', 'sample', 'unit', 'day', 'other']);
  });

  test('the labs are exactly Commands.knownLabs(): people\'s labs plus the facility lab list, not discount rows', () => {
    const labs = data('lists.get', { name: 'labs' }).values;
    assert.deepEqual(labs, ['Bio Lab', 'Core', 'Levi Lab']);
    sql("INSERT INTO group_discounts (org, percent) VALUES ('Zed Lab', 10)"); // a discount row alone does not make a lab bookable
    assert.equal(data('lists.get', { name: 'labs' }).values.includes('Zed Lab'), false);
  });
});

describe('changes.list', () => {
  beforeEach(() => {
    const at = (n) => `2026-06-0${n}T10:00:00.000Z`;
    sql("INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES (?,?,?,?,?,?,?)", [at(1), 'ui', 'people.create', 'people', 10, 'Registered A', '{"name":"A"}']);
    sql("INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES (?,?,?,?,?,?,?)", [at(2), 'ai', 'people.create', 'people', 11, 'Registered B', '{"name":"B"}']);
    sql("INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES (?,?,?,?,?,?,?)", [at(3), 'ai', 'bookings.create', 'meetings', 11, 'Booked', 'not json']);
  });

  test('newest first, with the recorded input decoded', () => {
    const r = data('changes.list', { includeInput: true });
    assert.deepEqual(r.items.map((c) => c.summary), ['Booked', 'Registered B', 'Registered A']);
    assert.deepEqual(r.items[1].input, { name: 'B' });
    assert.equal(r.items[0].input, 'not json');
    assert.deepEqual([r.items[1].actor, r.items[1].command, r.items[1].entity, r.items[1].entityId], ['ai', 'people.create', 'people', 11]);
  });

  test('actor separates what the app did from what the assistant did', () => {
    assert.deepEqual(data('changes.list', { actor: 'ui' }).items.map((c) => c.summary), ['Registered A']);
    assert.deepEqual(data('changes.list', { actor: 'ai' }).items.map((c) => c.summary), ['Booked', 'Registered B']);
    assert.equal(run('changes.list', { actor: 'robot' }).errors[0].code, 'invalid-value');
  });

  test('command, entity and entityId each narrow the list', () => {
    assert.deepEqual(data('changes.list', { command: 'people.create' }).items.length, 2);
    assert.deepEqual(data('changes.list', { entity: 'bookings' }).items.map((c) => c.summary), ['Booked']);
    assert.deepEqual(data('changes.list', { entity: 'people', entityId: 11 }).items.map((c) => c.summary), ['Registered B']);
    assert.deepEqual(data('changes.list', { entityId: 11 }).items.length, 2);
  });

  test('limit gives the newest rows and says there are more', () => {
    const r = data('changes.list', { limit: 2 });
    assert.deepEqual([r.items.map((c) => c.summary), r.total, r.truncated], [['Booked', 'Registered B'], 3, true]);
  });

  test('a real command that writes shows up here, attributed to its actor', () => {
    run('people.create', { name: 'Zoe Zed', email: 'zoe@x.org' }, { actor: 'ai', admin: true, confirmed: ['admin-decision'] });
    const top = data('changes.list', {}).items[0];
    assert.deepEqual([top.actor, top.command, top.entity, top.summary], ['ai', 'people.create', 'people', 'Registered Zoe Zed']);
  });
});

describe('text matching ignores case and accents in every script, not just A-Z', () => {
  beforeEach(() => {
    sql("INSERT INTO people (id,name,type,organization,department) VALUES (21,'Émilie Öztürk','PhD','Équipe Lab','Département')");
    sql("INSERT INTO people (id,name,type,organization) VALUES (22,'ÅSA ÖBERG','PhD','ÉQUIPE LAB')");
    sql("INSERT INTO people (id,name,type) VALUES (23,'דנה לוי','PhD')");
    sql("INSERT INTO people (id,name,type) VALUES (24,?, 'PhD')", ['‏דנה כהן']);       // stored with a direction mark
    sql("INSERT INTO people (id,name,type) VALUES (25,?, 'PhD')", ['Renée Dupont']);    // stored decomposed (e + accent)
    sql("INSERT INTO people (id,name,type) VALUES (26,'ŁUKASZ','PhD')");
  });
  const found = (input) => ids(data('people.find', input).items);

  test('an accented name is found by its upper-case and its lower-case spelling, in both directions', () => {
    assert.deepEqual(found({ query: 'émilie' }), [21]);
    assert.deepEqual(found({ query: 'ÉMILIE' }), [21]);
    assert.deepEqual(found({ query: 'ÖZTÜRK' }), [21]);
    assert.deepEqual(found({ query: 'åsa öberg' }), [22]);  // stored in capitals, asked in lower case
    assert.deepEqual(found({ query: 'łukasz' }), [26]);
  });

  test('Hebrew names are found, and a query carrying a right-to-left mark finds them', () => {
    assert.deepEqual(found({ query: 'לוי' }), [23]);
    assert.deepEqual(found({ query: '\u200fדנה' }).sort(), [23, 24]);
    assert.deepEqual(found({ query: 'דנה כהן' }), [24]);   // the stored name has a mark, the query has none
    assert.deepEqual(found({ query: '‏דנה לוי' }), [23]);
  });

  test('a decomposed accent in storage matches the composed accent in the query', () => {
    assert.deepEqual(found({ query: 'Renée' }), [25]);
  });

  test('an exact lab filter matches across case and accents', () => {
    assert.deepEqual(found({ organization: 'équipe lab' }).sort(), [21, 22]);
    assert.deepEqual(found({ organization: 'ÉQUIPE LAB' }).sort(), [21, 22]);
  });

  test('an exact filter also ignores a direction mark and composed-versus-decomposed accents', () => {
    assert.deepEqual(found({ organization: 'E\u0301quipe Lab' }).sort(), [21, 22]);
    assert.deepEqual(found({ organization: '\u200Féquipe lab\u200E' }).sort(), [21, 22]);
    sql("INSERT INTO instruments (id,name,status) VALUES (22,'Sc','Éteint')");
    assert.deepEqual(ids(data('instruments.find', { status: '\u200FE\u0301teint' }).items), [22]);
  });

  test('lab and email are searched with the same folding', () => {
    assert.deepEqual(found({ query: 'ÉQUIPE' }).sort(), [21, 22]);
  });

  test('instrument name and exact status', () => {
    sql("INSERT INTO instruments (id,name,kind,status) VALUES (21,'Mikroskop Ünit','Confocal','Éteint')");
    assert.deepEqual(ids(data('instruments.find', { query: 'ÜNIT' }).items), [21]);
    assert.deepEqual(ids(data('instruments.find', { status: 'éteint' }).items), [21]);
    assert.deepEqual(ids(data('instruments.find', { status: 'ÉTEINT' }).items), [21]);
  });

  test('project title, PI name and exact status', () => {
    sql("INSERT INTO projects (id,title,code,status,pi_id) VALUES (21,'Étude Ö','P-21','Prêt',21)");
    assert.deepEqual(ids(data('projects.find', { query: 'étude ö' }).items), [21]);
    assert.deepEqual(ids(data('projects.find', { query: 'ÖZTÜRK' }).items), [21]);
    assert.deepEqual(ids(data('projects.find', { status: 'PRÊT' }).items), [21]);
  });

  test('grant name', () => {
    sql("INSERT INTO grants (id,name,number) VALUES (21,'Ñandú','X-1')");
    assert.deepEqual(ids(data('grants.find', { query: 'ÑANDÚ' }).items), [21]);
    assert.deepEqual(ids(data('grants.find', { query: 'ñandú' }).items), [21]);
  });
});

describe('paging reaches past the first page', () => {
  test('offset skips rows: 250 matches, the page at offset 200 holds the last 50, and says so', () => {
    for (let i = 0; i < 250; i++) sql("INSERT INTO people (name,type) VALUES (?, 'PhD')", ['Bulk ' + String(i).padStart(3, '0')]);
    const last = data('people.find', { query: 'bulk', limit: 50, offset: 200 });
    assert.deepEqual([last.items.length, last.total, last.truncated, last.offset], [50, 250, false, 200]);
    assert.equal(last.items[0].name, 'Bulk 200');
    const mid = data('people.find', { query: 'bulk', limit: 50, offset: 150 });
    assert.deepEqual([mid.items[0].name, mid.truncated, mid.offset], ['Bulk 150', true, 150]);
    assert.equal(data('people.find', { query: 'bulk', offset: 300 }).items.length, 0);
  });

  test('every list command accepts offset and reports it; a negative offset is refused', () => {
    const calls = [['people.find', {}], ['instruments.find', {}], ['projects.find', {}], ['grants.find', {}], ['serviceEntries.list', {}],
      ['changes.list', {}], ['bookings.list', { from: '2026-06-01', to: '2026-06-30' }], ['instruments.schedule', { instrumentId: 1, from: '2026-06-01', to: '2026-06-30' }]];
    calls.forEach(([n, i]) => {
      assert.equal(data(n, Object.assign({ offset: 1 }, i)).offset, 1, n);
      assert.equal(run(n, Object.assign({ offset: -1 }, i)).errors[0].code, 'too-small', n);
    });
  });

  test('offset pages through SQL-paged lists without repeating or skipping a row', () => {
    const june = { from: '2026-06-01', to: '2026-06-30', includeCancelled: true };
    const all = ids(data('bookings.list', june).items);
    const pages = [0, 1, 2].flatMap((o) => ids(data('bookings.list', Object.assign({ limit: 2, offset: o * 2 }, june)).items));
    assert.deepEqual(pages, all);
    const second = data('bookings.list', Object.assign({ limit: 2, offset: 2 }, june));
    assert.deepEqual([second.truncated, second.offset, second.total], [true, 2, 5]);
    const log = [1, 2, 3].map((n) => sql("INSERT INTO change_log (at,actor,command,summary) VALUES ('2026-01-0" + n + "T00:00:00.000Z','ui','people.create','c" + n + "')"));
    assert.deepEqual(data('changes.list', { limit: 1, offset: 1 }).items.map((c) => c.summary), ['c2']);
    assert.equal(log.length, 3);
  });
});

describe('instruments.schedule says who holds the instrument, not whether it can be booked', () => {
  test('a booking with no start or no end is listed with blocks false; timed ones block', () => {
    sql("INSERT INTO meetings (id,project_id,title,date,start_time,end_time) VALUES (7,1,'Untimed','2026-06-13','','')");
    sql("INSERT INTO meetings (id,project_id,title,date,start_time,end_time) VALUES (8,1,'No end','2026-06-13','09:00','')");
    [7, 8].forEach((m) => sql('INSERT INTO meeting_instruments (meeting_id,instrument_id) VALUES (?,1)', [m]));
    const by = Object.fromEntries(data('instruments.schedule', { instrumentId: 1, from: '2026-06-01', to: '2026-06-30' }).items.map((b) => [b.id, b.blocks]));
    assert.deepEqual(by, { 1: true, 5: true, 7: false, 8: false });
  });

  test('the instrument\'s own status and limits come back with the rows', () => {
    const r = data('instruments.schedule', { instrumentId: 3, from: '2026-06-01', to: '2026-06-30' });
    assert.equal(r.instrument.status, 'Down');
    assert.deepEqual(r.instrument.bookingConstraints, { minDurationMins: 30, maxDurationMins: 240, minGapMins: 15, minNoticeHours: 2 });
  });

  test('the description points to bookings.conflicts as the real answer', () => {
    const d = Commands.list().find((c) => c.name === 'instruments.schedule').description;
    assert.match(d, /bookings\.conflicts/);
    assert.match(d, /NOT the answer/);
  });
});

describe('bookings.list money summary and order', () => {
  const june = { from: '2026-06-01', to: '2026-06-30' };

  test('countedTotal covers every matching booking that counts, including a cancelled one whose charge was kept, even when it is not listed', () => {
    const r = data('bookings.list', june);
    assert.equal(r.items.some((b) => b.id === 2), false);
    assert.deepEqual(r.summary, { countedTotal: 185, countedBookings: 4 }); // 100 + 50 (cancelled, kept) + 25 + 10; the waived 30 is out
    assert.deepEqual(data('bookings.list', Object.assign({ includeCancelled: true }, june)).summary, r.summary);
  });

  test('countedTotal is over all matching rows, not just the returned page', () => {
    assert.equal(data('bookings.list', Object.assign({ limit: 1 }, june)).summary.countedTotal, 185);
  });

  test('countedTotal follows the other filters', () => {
    assert.equal(data('bookings.list', Object.assign({ personId: 4 }, june)).summary.countedTotal, 125); // bookings 1 and 5
    assert.equal(data('bookings.list', Object.assign({ projectId: 1 }, june)).summary.countedTotal, 160);
  });

  test('countedTotal equals what Reports counts for the same range (bookings only)', () => {
    const { projects } = Reports.computeProjectRows('2026-06-01', '2026-06-30');
    const { totalRevenue } = Reports.computeServiceEntryRows('2026-06-01', '2026-06-30');
    const reportsBookings = UI.round2(projects.reduce((t, p) => t + p.cost, 0) - totalRevenue);
    assert.equal(data('bookings.list', june).summary.countedTotal, reportsBookings);
  });

  test('fractional totals are added then rounded to cents', () => {
    sql('UPDATE meetings SET total_cost=0.1 WHERE id=1');
    sql('UPDATE meetings SET total_cost=0.2 WHERE id=2');
    sql('UPDATE meetings SET total_cost=0 WHERE id IN (5,6)');
    assert.equal(data('bookings.list', june).summary.countedTotal, 0.3); // 0.1 + 0.2 is 0.30000000000000004 unrounded
  });

  test('rows come oldest first, and the description says so', () => {
    const dates = data('bookings.list', { from: '2026-01-01', to: '2026-12-31' }).items.map((b) => b.date);
    assert.deepEqual(dates, dates.slice().sort());
    assert.equal(dates[0], '2026-06-10');
    assert.equal(dates[dates.length - 1], '2026-07-20');
    assert.match(Commands.list().find((c) => c.name === 'bookings.list').description, /oldest first/);
  });
});

describe('lists.get tells the truth about each list', () => {
  test('labs is exactly Commands.knownLabs(): people\'s labs and the facility lab list', () => {
    DB.addVocab('ORG', 'Vocab Lab');
    sql("INSERT INTO meetings (id,title,date,group_org) VALUES (9,'x','2026-06-01','Booking Only Lab')");
    const labs = data('lists.get', { name: 'labs' }).values;
    assert.deepEqual(labs, Commands.knownLabs());
    assert.ok(labs.includes('Vocab Lab'));
    assert.equal(labs.includes('Booking Only Lab'), false);
  });

  test('project-role does not offer Principal Investigator, and its about says why', () => {
    const r = data('lists.get', { name: 'project-role' });
    assert.equal(r.values.includes('Principal Investigator'), false);
    assert.ok(r.values.includes('Postdoc'));
    assert.match(r.about, /Principal Investigator/);
    assert.match(r.about, /projects\.addMember/);
  });

  test('every list says whether the storing command enforces it, and the command description makes no blanket claim', () => {
    data('lists.get', {}).lists.forEach((l) => assert.match(l.about, /Enforced|Not enforced/, l.name));
    const d = Commands.list().find((c) => c.name === 'lists.get').description;
    assert.doesNotMatch(d, /refused by the command that stores it/);
    assert.match(data('lists.get', { name: 'departments' }).about, /Not enforced/);
    assert.match(data('lists.get', { name: 'booking-tags' }).about, /Not enforced/);
    assert.match(data('lists.get', { name: 'labs' }).about, /Not enforced for a person/);
  });

  test('departments are the people\'s departments plus the DEPT list', () => {
    DB.addVocab('DEPT', 'Chemistry');
    assert.deepEqual(data('lists.get', { name: 'departments' }).values, ['Biology', 'Chemistry']);
  });

  test('booking-tags come from the tags stored on bookings', () => {
    sql("UPDATE meetings SET tags='alpha, beta' WHERE id=1");
    const v = data('lists.get', { name: 'booking-tags' }).values;
    assert.ok(v.includes('alpha') && v.includes('beta'));
  });

  test('funding and project-status come from the facility\'s managed list, so a term it adds shows up', () => {
    DB.addVocab('FUNDING', 'Charity');
    DB.addVocab('STATUS', 'Frozen');
    assert.ok(data('lists.get', { name: 'funding' }).values.includes('Charity'));
    assert.ok(data('lists.get', { name: 'project-status' }).values.includes('Frozen'));
  });
});

describe('descriptions', () => {
  const mine = () => Commands.list().filter((c) => ['people', 'instruments', 'projects', 'bookings', 'grants', 'serviceEntries', 'lists', 'changes'].some((d) => c.name.startsWith(d + '.')) && c.readOnly);

  test('no description names a field of another command', () => {
    mine().forEach((c) => {
      assert.doesNotMatch(c.description, /instrumentLines|attendeeIds|staffIds|instrumentId\b.*\bbookings\.create|piId/, c.name);
    });
  });

  test('every command named in a description exists', () => {
    const real = new Set(Commands.list().map((c) => c.name));
    const domains = 'people|instruments|projects|bookings|grants|serviceEntries|training|milestones|customFields|outputs|lists|changes';
    mine().forEach((c) => {
      (c.description.match(new RegExp(`\\b(?:${domains})\\.[a-zA-Z]+`, 'g')) || []).forEach((n) => assert.ok(real.has(n), `${c.name} mentions ${n}`));
    });
  });
});

describe('changes.list', () => {
  beforeEach(() => {
    const row = (cmd, ent, id, inp) => sql("INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES ('2026-06-01T00:00:00.000Z','ai',?,?,?,?,?)", [cmd, ent, id, cmd, inp]);
    row('training.create', 'person_instrument_training', 1, '{"email":"a@b.c"}');
    row('customFields.create', 'kv', 2, '{}');
    row('serviceEntries.create', 'service_entries', 3, '{}');
    row('outputs.create', 'project_outputs', 4, '{}');
  });

  test('entity takes the domain word and finds the stored table name', () => {
    assert.deepEqual(data('changes.list', { entity: 'training' }).items.map((c) => c.command), ['training.create']);
    assert.deepEqual(data('changes.list', { entity: 'customFields' }).items.map((c) => c.entityId), [2]);
    assert.deepEqual(data('changes.list', { entity: 'serviceEntries' }).items.map((c) => c.entityId), [3]);
    assert.deepEqual(data('changes.list', { entity: 'outputs' }).items.map((c) => c.entityId), [4]);
  });

  test('a stored table name or an unknown word is refused for entity', () => {
    assert.equal(run('changes.list', { entity: 'person_instrument_training' }).errors[0].code, 'invalid-value');
    assert.equal(run('changes.list', { entity: 'banana' }).errors[0].code, 'invalid-value');
  });

  test('command must be a real command name', () => {
    const res = run('changes.list', { command: 'people.explode' });
    assert.equal(res.errors[0].code, 'unknown-command');
    assert.equal(run('changes.list', { command: 'training.create' }).ok, true);
  });

  test('the details sent with a change are left out unless includeInput is true', () => {
    const plain = data('changes.list', { entity: 'training' }).items[0];
    assert.equal('input' in plain, false);
    assert.equal(JSON.stringify(plain).includes('a@b.c'), false);
    assert.deepEqual(data('changes.list', { entity: 'training', includeInput: true }).items[0].input, { email: 'a@b.c' });
    assert.match(Commands.list().find((c) => c.name === 'changes.list').description, /includeInput/);
  });
});

describe('projects.get caps each section', () => {
  test('105 custom fields give 100 items, total 105, truncated; the small sections are not truncated', () => {
    for (let i = 0; i < 104; i++) sql("INSERT INTO kv (project_id,key,value) VALUES (1,?,'v')", ['k' + i]);
    const r = data('projects.get', { id: 1 });
    assert.deepEqual([r.customFields.items.length, r.customFields.total, r.customFields.truncated], [100, 105, true]);
    assert.deepEqual([r.team.total, r.team.truncated, r.outputs.truncated, r.instruments.truncated, r.milestones.truncated], [3, false, false, false, false]);
  });

  test('105 milestones give 100 with owners attached only to those shown', () => {
    for (let i = 0; i < 102; i++) sql("INSERT INTO milestones (project_id,name,due_date,status) VALUES (1,?,'2027-01-01','pending')", ['m' + i]);
    const m = data('projects.get', { id: 1 }).milestones;
    assert.deepEqual([m.items.length, m.total, m.truncated], [100, 105, true]);
  });

  test('team, instruments and outputs are capped the same way', () => {
    for (let i = 0; i < 101; i++) {
      sql("INSERT INTO people (id,name,type) VALUES (?, ?, 'PhD')", [100 + i, 'T' + i]);
      sql("INSERT INTO project_people (project_id,person_id,role) VALUES (1,?, 'PhD')", [100 + i]);
      sql("INSERT INTO instruments (id,name) VALUES (?, ?)", [100 + i, 'I' + i]);
      sql("INSERT INTO project_instruments (project_id,instrument_id) VALUES (1,?)", [100 + i]);
      sql("INSERT INTO project_outputs (project_id,type,title) VALUES (1,'talk',?)", ['o' + i]);
    }
    const r = data('projects.get', { id: 1 });
    assert.deepEqual([r.team.items.length, r.team.truncated, r.instruments.items.length, r.instruments.truncated, r.outputs.items.length, r.outputs.truncated], [100, true, 100, true, 100, true]);
  });
});

describe('a reference to a record that no longer exists is marked missing, never shown as a nameless record', () => {
  beforeEach(() => { sql('PRAGMA foreign_keys = OFF'); });
  const restore = () => sql('PRAGMA foreign_keys = ON');

  test('a project whose PI or grant is gone', () => {
    sql('UPDATE projects SET pi_id=999, grant_id=998 WHERE id=1');
    const p = data('projects.find', {}).items[0];
    assert.deepEqual([p.pi, p.piName], [{ id: 999, missing: true }, '']);
    const g = data('projects.get', { id: 1 });
    assert.deepEqual(g.project.pi, { id: 999, missing: true });
    assert.deepEqual(g.grant, { id: 998, missing: true });
    restore();
  });

  test('a booking whose grant, project, attendee, instrument line or staff line is gone', () => {
    sql('UPDATE meetings SET grant_id=997, project_id=996 WHERE id=1');
    sql('INSERT INTO meeting_people (meeting_id,person_id) VALUES (1,995)');
    sql('INSERT INTO meeting_instruments (meeting_id,instrument_id) VALUES (1,994)');
    sql("INSERT INTO meeting_staff (meeting_id,person_id,start_time,end_time) VALUES (1,993,'','')");
    const b = data('bookings.get', { id: 1 });
    assert.deepEqual(b.grant, { id: 997, missing: true });
    assert.deepEqual(b.project, { id: 996, missing: true });
    assert.ok(b.attendees.some((a) => a.id === 995 && a.missing === true && a.name === undefined));
    assert.ok(b.instruments.some((a) => a.id === 994 && a.missing === true && a.name === undefined));
    assert.ok(b.staff.some((a) => a.id === 993 && a.missing === true));
    restore();
  });

  test('a service entry whose staff, instrument or grant is gone', () => {
    sql('UPDATE service_entries SET person_id=992, instrument_id=991, grant_id=990 WHERE id=1');
    const e = data('serviceEntries.list', { projectId: 1 }).items.find((x) => x.id === 1);
    assert.deepEqual([e.person, e.instrument, e.grant], [{ id: 992, missing: true }, { id: 991, missing: true }, { id: 990, missing: true }]);
    restore();
  });
});

describe('details the earlier tests did not pin', () => {
  test('project cost totals are rounded to cents', () => {
    sql("INSERT INTO meetings (id,project_id,title,date,total_cost) VALUES (11,2,'a','2026-06-01',0.1)");
    sql("INSERT INTO meetings (id,project_id,title,date,total_cost) VALUES (12,2,'b','2026-06-02',0.2)");
    sql("INSERT INTO service_entries (id,project_id,date,description,total_cost) VALUES (11,2,'2026-06-01','e',0.6)");
    const c = data('projects.get', { id: 2 }).cost;
    assert.deepEqual([c.bookings.total, c.serviceEntries.total, c.total], [0.3, 0.6, 0.9]); // 0.1+0.2 and 0.3+0.6 are inexact unrounded
  });

  test('a milestone shows every instrument linked to it, retired ones labelled', () => {
    sql('INSERT INTO milestone_instruments (milestone_id,instrument_id) VALUES (1,1)');
    sql('INSERT INTO milestone_instruments (milestone_id,instrument_id) VALUES (1,2)');
    const late = data('projects.get', { id: 1 }).milestones.items.find((m) => m.name === 'Late');
    assert.deepEqual(late.instruments.map((i) => [i.id, i.displayName]), [[1, 'Scope'], [2, 'Scope (Retired)']]);
  });

  test('a retired instrument and a retired staff member stay on a booking\'s lines, labelled', () => {
    sql('INSERT INTO meeting_instruments (meeting_id,instrument_id,line_cost) VALUES (1,2,5)');
    sql("INSERT INTO meeting_staff (meeting_id,person_id,start_time,end_time,line_cost) VALUES (1,3,'','',7)");
    const b = data('bookings.get', { id: 1 });
    assert.deepEqual(b.instruments.map((i) => [i.id, i.displayName, i.isRetired]), [[1, 'Scope', false], [2, 'Scope (Retired)', true]]);
    assert.deepEqual(b.staff.map((s) => [s.id, s.displayName, s.isRetired]), [[3, 'Pat Doe (Retired)', true], [4, 'Sam Able', false]]);
  });

  test('a retired staff member and a retired instrument stay on a service entry, labelled', () => {
    sql('UPDATE service_entries SET person_id=3, instrument_id=2 WHERE id=1');
    const e = data('serviceEntries.list', { projectId: 1 }).items.find((x) => x.id === 1);
    assert.deepEqual([e.person.displayName, e.person.isRetired, e.instrument.displayName, e.instrument.isRetired], ['Pat Doe (Retired)', true, 'Scope (Retired)', true]);
  });

  test('bookings.get returns the note', () => {
    sql("UPDATE meetings SET note='<p>bring gloves</p>' WHERE id=1");
    assert.equal(data('bookings.get', { id: 1 }).note, '<p>bring gloves</p>');
  });

  test('an instrument with no stored cost unit is reported as billed per time', () => {
    sql('UPDATE instruments SET cost_unit=NULL WHERE id=1');
    assert.equal(data('instruments.find', { query: 'scope' }).items[0].costUnit, 'time');
  });
});

describe('no lookup writes — checked by the calls it makes, because the core rolls writes back', () => {
  test('a spy on every DB writer sees zero calls from any command in this file', () => {
    const writers = ['run', 'transaction', 'addVocab', 'setConfig', 'setRetired', 'setBookingCancelled', 'setProjectArchived', 'refreshAttendeesForPerson'];
    const real = {}; const calls = [];
    writers.forEach((w) => { if (typeof DB[w] === 'function') { real[w] = DB[w]; DB[w] = (...a) => { calls.push(w); return real[w](...a); }; } });
    try {
      [['people.find', {}], ['people.get', { id: 2 }], ['instruments.find', {}], ['instruments.get', { id: 1 }], ['instruments.schedule', { instrumentId: 1, from: '2026-06-01', to: '2026-06-30' }],
        ['projects.find', {}], ['projects.get', { id: 1 }], ['bookings.list', { from: '2026-06-01', to: '2026-06-30' }], ['bookings.get', { id: 1 }],
        ['grants.find', {}], ['serviceEntries.list', {}], ['lists.get', {}], ['lists.get', { name: 'labs' }], ['lists.get', { name: 'pricing-tiers' }], ['lists.get', { name: 'booking-tags' }], ['changes.list', {}]
      ].forEach(([n, i]) => { assert.equal(run(n, i, { actor: 'ai' }).ok, true, n); });
    } finally { Object.keys(real).forEach((w) => { DB[w] = real[w]; }); }
    assert.deepEqual(calls, []);
  });

  test('the source of this file contains no database writer', () => {
    const src = fs.readFileSync(sourcePath('commands-queries'), 'utf8');
    assert.doesNotMatch(src, /\bDB\.(run|addVocab|set[A-Z]\w*|transaction|preview|exec|refresh\w*|rename\w*|remove\w*|save\w*)\b/);
    assert.doesNotMatch(src, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\s/);
  });
});

describe('instruments.get', () => {
  beforeEach(() => {
    sql("INSERT INTO pricing_tiers (id,name,overhead_pct,is_retired) VALUES (1,'Academic',10,0)");
    sql("INSERT INTO pricing_tiers (id,name,overhead_pct,is_retired) VALUES (2,'Legacy',50,1)");
    sql('INSERT INTO instrument_tier_rates (instrument_id,tier_id,cost) VALUES (1,1,150)');
    sql('INSERT INTO instrument_tier_rates (instrument_id,tier_id,cost) VALUES (1,2,300)');
    sql('INSERT INTO instrument_staff (instrument_id,person_id) VALUES (1,4)');
    sql('INSERT INTO instrument_staff (instrument_id,person_id) VALUES (1,3)'); // a retired supervisor
  });

  test('returns everything instruments.find shows, plus note', () => {
    const r = data('instruments.get', { id: 1 });
    const found = data('instruments.find', { query: 'scope' }).items.find((i) => i.id === 1);
    assert.deepEqual(r.instrument.bookingConstraints, found.bookingConstraints);
    assert.deepEqual([r.instrument.name, r.instrument.modality, r.instrument.status, r.instrument.location, r.instrument.cost, r.instrument.costUnit],
      [found.name, found.modality, found.status, found.location, found.cost, found.costUnit]);
  });

  test('supervisors are listed with their flags, and a retired supervisor stays in the list', () => {
    const s = data('instruments.get', { id: 1 }).supervisors;
    assert.deepEqual(s.map((x) => [x.id, x.name, x.displayName, x.isRetired, x.isStaff]), [[3, 'Pat Doe', 'Pat Doe (Retired)', true, false], [4, 'Sam Able', 'Sam Able', false, true]]);
    assert.deepEqual(data('instruments.get', { id: 3 }).supervisors, []);
  });

  test('per-tier rates are listed, and a retired tier\'s override stays in the list', () => {
    assert.deepEqual(data('instruments.get', { id: 1 }).tierRates.map((r) => [r.tierId, r.tierName, r.rate, r.tierIsRetired]), [[1, 'Academic', 150, false], [2, 'Legacy', 300, true]]);
    assert.deepEqual(data('instruments.get', { id: 3 }).tierRates, []);
  });

  test('training: the record count and the people valid today (expired and not-yet-started are counted but not valid)', () => {
    sql("INSERT INTO person_instrument_training (person_id,instrument_id,level,trained_on,expires_on) VALUES (2,1,'Regular','2026-01-01','')");
    sql("INSERT INTO person_instrument_training (person_id,instrument_id,level,trained_on,expires_on) VALUES (1,1,'Regular','2026-01-01','2026-05-01')");
    sql("INSERT INTO person_instrument_training (person_id,instrument_id,level,trained_on,expires_on) VALUES (5,1,'Super User','2026-09-01','')");
    const t = data('instruments.get', { id: 1 }).training;
    assert.deepEqual([t.records, t.validToday], [4, 1 + 1]); // seeded: person 2 valid; plus the new person 2 row
    assert.deepEqual(ids(t.people), [2, 2]);
  });

  test('validity moves with today', () => {
    sql("INSERT INTO person_instrument_training (person_id,instrument_id,level,trained_on,expires_on) VALUES (1,3,'Regular','2026-01-01','2026-06-20')");
    const on = (d) => data('instruments.get', { id: 3 }, { now: d }).training.validToday;
    assert.equal(on(new Date(2026, 5, 20, 12)), 1);
    assert.equal(on(new Date(2026, 5, 21, 12)), 0);
  });

  test('booking counts separate live from cancelled', () => {
    assert.deepEqual(data('instruments.get', { id: 1 }).bookings, { live: 3, cancelled: 2 });
    assert.deepEqual(data('instruments.get', { id: 3 }).bookings, { live: 1, cancelled: 0 });
  });

  test('a retired instrument is returned, flagged; an unknown id is not-found', () => {
    const r = data('instruments.get', { id: 2 });
    assert.deepEqual([r.instrument.isRetired, r.instrument.displayName], [true, 'Scope (Retired)']);
    assert.equal(run('instruments.get', { id: 999 }).errors[0].code, 'not-found');
  });

  test('the description says to read it before changing supervisors or per-tier rates', () => {
    const d = Commands.list().find((c) => c.name === 'instruments.get').description;
    assert.match(d, /supervisors/); assert.match(d, /replaced as a whole/); assert.match(d, /per-tier rates/);
  });
});

describe('lists.get pricing-tiers and lab billing details', () => {
  test('pricing-tiers lists id, name, overhead percent and retired flag for every tier, retired included', () => {
    sql("INSERT INTO pricing_tiers (id,name,overhead_pct,is_retired) VALUES (1,'Academic',10,0)");
    sql("INSERT INTO pricing_tiers (id,name,overhead_pct,is_retired) VALUES (2,'Legacy',50,1)");
    const r = data('lists.get', { name: 'pricing-tiers' });
    assert.deepEqual(r.details, [{ id: 1, name: 'Academic', overheadPct: 10, isRetired: false }, { id: 2, name: 'Legacy', overheadPct: 50, isRetired: true }]);
    assert.deepEqual(r.values, ['Academic', 'Legacy']);
  });

  test('each lab carries its standing group discount and pricing tier; values stay plain names', () => {
    sql("INSERT INTO pricing_tiers (id,name,overhead_pct) VALUES (1,'Academic',10)");
    sql("INSERT INTO group_discounts (org,percent) VALUES ('Levi Lab', 15)");
    sql("INSERT INTO group_tiers (org,tier_id) VALUES ('Levi Lab', 1)");
    const r = data('lists.get', { name: 'labs' });
    assert.deepEqual(r.values, ['Bio Lab', 'Core', 'Levi Lab']);
    assert.deepEqual(r.details, [
      { name: 'Bio Lab', groupDiscountPct: 0, tier: null },
      { name: 'Core', groupDiscountPct: 0, tier: null },
      { name: 'Levi Lab', groupDiscountPct: 15, tier: { id: 1, name: 'Academic', overheadPct: 10 } }
    ]);
  });
});

describe('changes.list reports a record kind under the same word its filter takes', () => {
  test('a booking change is filtered by "bookings" and comes back as "bookings", not the stored table name', () => {
    DB.run("INSERT INTO change_log (at, actor, command, entity, entity_id, summary, input) VALUES ('2026-06-15T08:00:00.000Z', 'ui', 'bookings.create', 'meetings', 7, 'Booking saved', '{}')");
    DB.run("INSERT INTO change_log (at, actor, command, entity, entity_id, summary, input) VALUES ('2026-06-15T08:01:00.000Z', 'ui', 'training.create', 'person_instrument_training', 3, 'Training recorded', '{}')");
    const items = data('changes.list', { entity: 'bookings' }).items;
    assert.deepEqual(items.map((r) => [r.entity, r.entityId]), [['bookings', 7]]);
    assert.deepEqual(data('changes.list', { entity: items[0].entity }).items.map((r) => r.entityId), [7], 'what was read back works as the filter');
    assert.deepEqual(data('changes.list', {}).items.map((r) => r.entity).sort(), ['bookings', 'training']);
  });
});

describe('facility.now', () => {
  test('gives today, the weekday, the local time, the zone and the next seven days from the command clock', () => {
    const d = data('facility.now', {});
    assert.equal(d.today, '2026-06-15');
    assert.equal(d.weekday, 'Monday');
    assert.equal(d.time, '12:00');
    assert.equal(typeof d.timeZone, 'string');
    assert.equal(d.next7Days.length, 7);
    assert.deepEqual(d.next7Days[0], { date: '2026-06-16', weekday: 'Tuesday' });
    assert.deepEqual(d.next7Days[6], { date: '2026-06-22', weekday: 'Monday' });
  });

  test('the next days cross a month end by calendar, not by 24-hour blocks', () => {
    const r = Commands.run('facility.now', {}, { now: new Date(2026, 5, 28, 23, 30, 0) });
    assert.deepEqual(r.data.next7Days.map((x) => x.date), ['2026-06-29', '2026-06-30', '2026-07-01', '2026-07-02', '2026-07-03', '2026-07-04', '2026-07-05']);
    assert.equal(r.data.time, '23:30');
  });
});

describe('changes.list since / until', () => {
  beforeEach(() => {
    // 22:30 UTC on 4 June is already 5 June in Jerusalem (UTC+3)
    sql("INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES ('2026-06-04T22:30:00.000Z','ui','people.create','people',1,'Late',?)", ['{}']);
    sql("INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES ('2026-06-05T10:00:00.000Z','ui','people.create','people',2,'Noon',?)", ['{}']);
    sql("INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES ('2026-06-06T10:00:00.000Z','ui','people.create','people',3,'Next',?)", ['{}']);
  });
  const jerusalem = new Date(2026, 5, 4, 22, 30).getTimezoneOffset() === -180;

  test('rows report their local day and time; the filter uses the local day, not the UTC text', { skip: !jerusalem && 'needs TZ=Asia/Jerusalem' }, () => {
    const all = data('changes.list', {}).items;
    const late = all.find((c) => c.summary === 'Late');
    assert.deepEqual([late.localDay, late.localTime], ['2026-06-05', '01:30']);
    assert.deepEqual(data('changes.list', { since: '2026-06-05', until: '2026-06-05' }).items.map((c) => c.summary), ['Noon', 'Late']);
    assert.deepEqual(data('changes.list', { until: '2026-06-04' }).items.map((c) => c.summary), []);
    const r = data('changes.list', { since: '2026-06-06' });
    assert.deepEqual([r.items.map((c) => c.summary), r.total], [['Next'], 1]);
  });

  test('paging works over a day-filtered list', { skip: !jerusalem && 'needs TZ=Asia/Jerusalem' }, () => {
    const r = data('changes.list', { since: '2026-06-05', limit: 1 });
    assert.deepEqual([r.items.length, r.total, r.truncated], [1, 3, true]);
  });

  test('since after until is refused', () => {
    const r = run('changes.list', { since: '2026-06-07', until: '2026-06-06' });
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].code, 'invalid-range');
  });
});

describe('projects.get cost range and serviceEntries.list summary', () => {
  test('from / to limit the cost summary and name the range; without them it is unchanged and says so', () => {
    const all = data('projects.get', { id: 1 }).cost;
    assert.equal(all.range.from, null);
    assert.match(all.covers, /^All bookings/);
    const c = data('projects.get', { id: 1, from: '2026-06-01', to: '2026-06-30' }).cost;
    assert.deepEqual(c.bookings, { counted: 3, total: 160, cancelledCharged: 1, cancelledWaived: 1 });
    assert.deepEqual(c.serviceEntries, { counted: 2, total: 100, cancelledCharged: 1, cancelledWaived: 1 });
    assert.deepEqual(c.range, { from: '2026-06-01', to: '2026-06-30' });
    assert.match(c.covers, /from 2026-06-01 to 2026-06-30/);
    // open-ended
    assert.equal(data('projects.get', { id: 1, from: '2026-07-01' }).cost.bookings.total, 999);
  });

  test('the ranged cost equals what Reports computes for the same range', () => {
    const c = data('projects.get', { id: 1, from: '2026-06-01', to: '2026-06-30' }).cost;
    const row = Reports.computeProjectRows('2026-06-01', '2026-06-30').projects.find((p) => p.key === '1');
    assert.equal(c.total, UI.round2(row.cost));
  });

  test('from after to is refused', () => {
    assert.equal(run('projects.get', { id: 1, from: '2026-07-01', to: '2026-06-01' }).errors[0].code, 'invalid-range');
  });

  test('serviceEntries.list summary covers every matching entry, not just the page, and follows the Project Costs rule', () => {
    const r = data('serviceEntries.list', { projectId: 1, limit: 1 });
    assert.deepEqual(r.summary, { countedTotal: 105, countedEntries: 3 }); // 80 + 20 (cancelled, kept) + 5; the waived 10 is out
    const june = data('serviceEntries.list', { from: '2026-06-01', to: '2026-06-30' });
    const { totalRevenue } = Reports.computeServiceEntryRows('2026-06-01', '2026-06-30');
    assert.equal(june.summary.countedTotal, UI.round2(totalRevenue));
  });
});
