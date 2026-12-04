/* contact-data.js (helper) — a database in which every kind of contact detail is stored somewhere it should be hidden.
 *
 * Shared by the tests of owner's ruling D1 (the assistant does not get people's contact details unless a person with
 * Admin Mode allowed it): commands-data-minimisation-*.test.js. Each person has distinctive values in all five fields;
 * the instrument, the grant, the project, the booking and so on quote them in free text, the way a real facility's notes do.
 */
'use strict';

const ALICE = { email: 'alice.levi@lab-example.org', mobile: '050-123 4567', workId: 'EMP-77123', orcid: '0000-0002-1825-0097', otherId: 'VISA-9981X' };
const BEN = { email: 'ben.carmel@core-example.org', mobile: '+972 52 765 4321', workId: 'EMP-88456', orcid: '0000-0003-4567-1239', otherId: 'BADGE 5550-77' };
const RINA = { email: 'rina.shalev@old-example.org', mobile: '0539998877', workId: 'EMP-00042', orcid: '', otherId: '' };
// An ordinary word used as an ID (the price of hiding by value, see the manual): it blanks that word everywhere.
const WORDY = { email: '', mobile: '', workId: 'rainbow', orcid: '', otherId: '' };
// A value Alice used to have (kept in former_contacts, as people.update does): hidden like the ones she has.
const FORMER = { person: 1, kind: 'email', value: 'alice.old@lab-example.org' };

/* A right guess and a wrong one of each kind, the same length and the same shape, so that nothing but the value itself
   tells them apart. `right` is stored (on Alice, Ben or Wordy), `wrong` is stored nowhere. */
const GUESSES = [
  { kind: 'email', right: ALICE.email, wrong: 'bob.nobody@lab-example.org' },
  { kind: 'mobile', right: ALICE.mobile, wrong: '058-765 0000' },
  { kind: 'workId', right: ALICE.workId, wrong: 'EMP-55009' },
  { kind: 'orcid', right: ALICE.orcid, wrong: '0000-0005-5555-1239' },
  { kind: 'otherId', right: ALICE.otherId, wrong: 'VISA-1234Y' },
  { kind: 'word', right: WORDY.workId, wrong: 'sunrise' },
  { kind: 'former', right: FORMER.value, wrong: 'bobby.old@lab-example.org' }
];

const FORMS = [
  ...Object.values(ALICE), ...Object.values(BEN), ...Object.values(RINA), WORDY.workId, FORMER.value,
  'ALICE.LEVI@LAB-EXAMPLE.ORG', 'visa-9981x', 'emp-77123',
  '0501234567', '972527654321', '527654321', '0539998877', '0000000218250097', '0000000345671239', '000000021825', '18250097',
  '+972 50 123 4567', '052.765.4321', '052-765-4321'
].filter(Boolean);

function person(DB, id, name, org, who, extra) {
  DB.run(
    'INSERT INTO people (id,name,type,organization,department,email,mobile,work_id,orcid,other_id,is_staff,rate,is_retired) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [id, name, (extra && extra.type) || 'PhD', org, 'Biology', who.email, who.mobile, who.workId, who.orcid, who.otherId, (extra && extra.staff) ? 1 : 0, (extra && extra.rate) || 0, (extra && extra.retired) ? 1 : 0]
  );
}

function seedContacts(DB) {
  person(DB, 1, 'Alice Levi', 'Levi Lab', ALICE, { type: 'PI' });
  person(DB, 2, 'Ben Carmel', 'Core', BEN, { type: 'Facility Staff', staff: true, rate: 90 });
  person(DB, 3, 'Rina Shalev', 'Old Lab', RINA, { retired: true });
  person(DB, 4, 'Eli Empty', 'Levi Lab', { email: '', mobile: '', workId: '', orcid: '', otherId: '' });
  person(DB, 5, 'Wordy Wendy', 'Levi Lab', WORDY);
  DB.run('INSERT INTO former_contacts (person_id, kind, value, at) VALUES (?,?,?,?)', [FORMER.person, FORMER.kind, FORMER.value, '2026-05-01T08:00:00.000Z']);
  DB.run("INSERT INTO instruments (id,name,kind,status,location,cost,cost_unit,note) VALUES (1,'Scope','Confocal','Available','Room 1, ask 050 123 4567',200,'time','Keys: call 050 123 4567')");
  DB.run("INSERT INTO grants (id,name,number,note) VALUES (1,'NIH R01','R01-1','Ask EMP-77123 for the invoice')");
  DB.run("INSERT INTO projects (id,title,code,status,priority,pi_id,grant_id,start_date,end_date,notes) VALUES (1,'Live','P-1','Active','High',1,1,'2026-01-01','2026-12-31',?)",
    ['Contact Alice at alice.levi@lab-example.org or +972 50 123 4567; ORCID https://orcid.org/0000000218250097; badge visa-9981x; Ben on 052.765.4321.']);
  DB.run("INSERT INTO project_people (project_id,person_id,role) VALUES (1,1,'Principal Investigator')");
  DB.run("INSERT INTO project_people (project_id,person_id,role) VALUES (1,2,'PhD')");
  DB.run('INSERT INTO project_instruments (project_id,instrument_id) VALUES (1,1)');
  DB.run("INSERT INTO kv (project_id,key,value) VALUES (1,'Contact','Ben: 052-765-4321 / EMP-88456')");
  DB.run("INSERT INTO project_outputs (project_id,type,title,authors,doi,acknowledges_facility) VALUES (1,'publication','A paper','A. Levi (0000-0002-1825-0097)','10.1/x',1)");
  DB.run("INSERT INTO milestones (id,project_id,name,due_date,status,note) VALUES (1,1,'Late','2026-06-01','pending','Rina rina.shalev@old-example.org')");
  DB.run('INSERT INTO milestone_owners (milestone_id,person_id) VALUES (1,2)');
  DB.run("INSERT INTO person_instrument_training (person_id,instrument_id,level,trained_on,expires_on,trainer_id,note) VALUES (1,1,'Regular','2026-01-01','',2,'Trained by Ben, EMP-88456')");
  DB.run("INSERT INTO meetings (id,project_id,title,date,start_time,end_time,total_cost,note,category,attendees) VALUES (1,1,'Imaging','2026-06-10','09:00','10:00',100,'Please write to ALICE.LEVI@LAB-EXAMPLE.ORG about the sample, staff badge BADGE 5550-77.','consult','Alice Levi')");
  DB.run('INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (1,1,0,100)');
  DB.run('INSERT INTO meeting_people (meeting_id,person_id) VALUES (1,1)');
  DB.run("INSERT INTO meeting_staff (meeting_id,person_id,start_time,end_time,line_cost) VALUES (1,2,'','',90)");
  DB.run("INSERT INTO service_entries (id,project_id,person_id,instrument_id,grant_id,date,description,qty,unit,rate,total_cost) VALUES (1,1,2,1,1,'2026-06-10','Prep for EMP-00042',2,'hour',45,90)");
  DB.run('INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES (?,?,?,?,?,?,?)',
    ['2026-06-01T08:00:00.000Z', 'ui', 'people.create', 'people', 1, 'Registered Alice (alice.levi@lab-example.org, 050-123 4567)',
      JSON.stringify({ name: 'Alice Levi', email: ALICE.email, mobile: ALICE.mobile, workId: ALICE.workId, orcid: ALICE.orcid, otherId: ALICE.otherId, note: 'write to alice.levi@lab-example.org' })]);
  // An older row whose input was cut off (not JSON any more): the text is returned as it is stored.
  DB.run('INSERT INTO change_log (at,actor,command,entity,entity_id,summary,input) VALUES (?,?,?,?,?,?,?)',
    ['2026-06-02T08:00:00.000Z', 'ui', 'people.update', 'people', 2, 'Person updated', '{"email":"ben.carmel@core-example.org","note":"cut off…']);
}

// Every table emptied and the same data put back (the two tables boot seeds are left as they are): what a test did is undone
// without booting again and without loading the command files again.
function reseedContacts(DB) {
  const tables = DB.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name).filter((t) => !['app_config', 'category_policies'].includes(t));
  DB.run('PRAGMA foreign_keys = OFF');
  tables.forEach((t) => DB.run(`DELETE FROM ${t}`));
  try { DB.run('DELETE FROM sqlite_sequence'); } catch (_) { /* nothing inserted yet */ }
  DB.run('PRAGMA foreign_keys = ON');
  seedContacts(DB);
}

module.exports = { reseedContacts, ALICE, BEN, RINA, WORDY, FORMER, GUESSES, FORMS, person, seedContacts };
