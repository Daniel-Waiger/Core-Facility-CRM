/* assistant-requests.js (helper) — the small facility and the requests the assistant tests share.
 *
 * `SEED` is a facility every request below is valid in; `REQUEST` is one good request for each change the assistant is offered; `TABLE` is a
 * wider list of varied edits; `SIDE_EFFECTS` are requests whose point is what they change BESIDE what they name (the team row of a new PI, a
 * deleted person's links, a renamed person's bookings). Used by test/unit/assistant-accounting.test.js (every changed row of the whole database
 * must be accounted for) and test/browser/assistant-admin-requests.spec.js (the same through the real bridge and dialog).
 */
'use strict';

const DAY = '2027-03-05';

const EXTRAS = "INSERT INTO pricing_tiers (id,name,is_retired) VALUES (1,'Academic',0),(2,'Industry',0); INSERT INTO instrument_tier_rates (instrument_id,tier_id,cost) VALUES (1,1,80);"
  + " INSERT INTO group_discounts (org,percent) VALUES ('Seed Lab',10),('Other Lab',25); UPDATE people SET organization='Other Lab' WHERE id=4";

/* A small facility, put in place before every request (the demo data is wiped): every change below is valid in it, so what is checked is the
   bridge and not whether the request was good. */
const SEED = `
  INSERT INTO people (id,name,type,organization,email,mobile,is_staff,rate,is_retired) VALUES
    (1,'Ada Adept','PI','Seed Lab','ada@seed-example.org','050-111 2233',0,0,0),
    (2,'Stan Staff','Facility Staff','Core','stan@seed-example.org','',1,50,0),
    (3,'Rita Retired','PhD','Seed Lab','rita@seed-example.org','',0,0,1),
    (4,'Pat Plain','PhD','Seed Lab','pat@seed-example.org','',0,0,0);
  INSERT INTO instruments (id,name,kind,status,cost,cost_unit,is_retired) VALUES
    (1,'Seed Scope','Confocal','Available',100,'time',0),(2,'Old Scope','Confocal','Available',100,'time',1),(3,'Spare Scope','Confocal','Available',100,'time',0);
  INSERT INTO grants (id,name,number,is_retired) VALUES (1,'Seed Grant','G-1',0),(2,'Old Grant','G-2',1);
  INSERT INTO projects (id,title,code,status,priority,pi_id,is_archived) VALUES
    (1,'Seed Live','P-1','Active','High',1,0),(2,'Seed Old','P-2','Completed','High',1,1),(3,'Seed Empty','P-3','Active','High',NULL,0);
  INSERT INTO project_people (project_id,person_id,role) VALUES (1,1,'Principal Investigator'),(1,2,'PhD');
  INSERT INTO project_instruments (project_id,instrument_id) VALUES (1,1);
  INSERT INTO meetings (id,project_id,title,date,start_time,end_time,attendees,total_cost,subtotal,total_before_tax,category,is_cancelled) VALUES
    (1,1,'Future Run','2027-06-10','09:00','10:00','Ada Adept',0,0,0,'consult',0),
    (2,1,'Cancelled Run','2027-06-11','09:00','10:00','Ada Adept',0,0,0,'consult',1),
    (3,1,'Past Paid Run','2026-01-10','09:00','10:00','Ada Adept',100,100,100,'consult',0);
  INSERT INTO meeting_instruments (meeting_id,instrument_id,amount,line_cost) VALUES (1,1,0,0),(2,1,0,0),(3,1,0,100);
  INSERT INTO meeting_people (meeting_id,person_id) VALUES (1,1),(2,1),(3,1);
  INSERT INTO milestones (id,project_id,name,due_date,status) VALUES (1,1,'First Data','2027-01-01','pending');
  INSERT INTO kv (id,project_id,key,value) VALUES (1,1,'Grid','Quantifoil');
  INSERT INTO project_outputs (id,project_id,type,title,acknowledges_facility) VALUES (1,1,'publication','A Paper',1);
  INSERT INTO service_entries (id,project_id,person_id,instrument_id,grant_id,date,description,qty,unit,rate,total_cost,is_cancelled) VALUES
    (1,1,2,1,1,'2026-06-10','Sample prep',2,'hour',45,90,0),(2,1,2,1,1,'2026-06-11','Old prep',1,'hour',45,45,1);
  INSERT INTO person_instrument_training (id,person_id,instrument_id,level,trained_on) VALUES (1,1,1,'Regular','2026-01-01');
`;

// One valid request for each change. A command with no row fails its own test (see below): a new command must say what a good request looks like.
const REQUEST = {
  'bookings.cancel': { id: 1 },
  'bookings.create': { title: 'New Run', date: '2027-03-05' },
  'bookings.reinstate': { id: 2 },
  'bookings.update': { id: 1, title: 'Future Run Edited' },
  'categories.update': { category: 'consult', defaultDiscountPct: 50 },
  'customFields.create': { projectId: 1, key: 'Stain', value: 'DAPI' },
  'customFields.delete': { id: 1 },
  'customFields.update': { id: 1, value: 'C-flat' },
  'grants.create': { name: 'New Grant' },
  'grants.restore': { id: 2 },
  'grants.retire': { id: 1 },
  'grants.update': { id: 1, note: 'edited' },
  'instruments.create': { name: 'New Scope' },
  'instruments.restore': { id: 2 },
  'instruments.retire': { id: 1 },
  'instruments.update': { id: 1, cost: 150 },
  'lists.add': { name: 'modality', value: 'Cryo-EM' },
  'milestones.create': { projectId: 1, name: 'Second Data' },
  'milestones.delete': { id: 1 },
  'milestones.setStatus': { id: 1, status: 'in-progress' },
  'milestones.update': { id: 1, name: 'First Data Edited' },
  'outputs.create': { projectId: 1, type: 'publication', title: 'Another Paper' },
  'outputs.delete': { id: 1 },
  'outputs.update': { id: 1, title: 'A Better Paper' },
  'people.create': { name: 'Zed Zeta', email: 'zed@seed-example.org' },
  'people.restore': { id: 3 },
  'people.retire': { id: 4 },
  'people.update': { id: 1, note: 'edited' },
  'projects.addInstrument': { projectId: 1, instrumentId: 3 },
  'projects.addMember': { projectId: 1, personId: 4 },
  'projects.archive': { id: 3 },
  'projects.create': { title: 'Brand New Project' },
  'projects.duplicate': { id: 1 },
  'projects.removeInstrument': { projectId: 1, instrumentId: 1 },
  'projects.removeMember': { projectId: 1, personId: 2 },
  'projects.restore': { id: 2 },
  'projects.setStatus': { id: 1, status: 'On-hold' },
  'projects.update': { id: 1, title: 'Seed Live Edited' },
  'serviceEntries.cancel': { id: 1, billing: 'keep' },
  'serviceEntries.create': { description: 'New prep', qty: 1, rate: 10 },
  'serviceEntries.reinstate': { id: 2 },
  'serviceEntries.update': { id: 1, description: 'Sample prep edited' },
  'training.create': { personId: 4, instrumentId: 1 },
  'training.delete': { id: 1 },
  'training.update': { id: 1, note: 'edited' }
};


// ~50 varied requests. For each: the dialog opens, Allow is pressed, and every row the dialog showed is compared with what the SAME readers
// report on the stored record (and every folded field with what it was before). A dialog that says anything the record then does not hold fails.
const TABLE = [
  ['bookings.update', { id: 1, title: 'Renamed Run' }],
  ['bookings.update', { id: 1, title: 'Future\nRun 2' }],
  ['bookings.update', { id: 1, title: '  padded  ' }],
  ['bookings.update', { id: 1, date: '2027-06-12' }],
  ['bookings.update', { id: 1, start: '09:30', end: '10:30' }],
  ['bookings.update', { id: 1, tags: ['Alpha', 'beta'] }],
  ['bookings.update', { id: 1, note: 'plain note' }],
  ['bookings.update', { id: 1, actions: 'do things' }],
  ['bookings.update', { id: 1, attendeeIds: [1, 4] }],
  ['bookings.update', { id: 1, instruments: [{ id: 1, amount: 7 }] }],
  ['bookings.update', { id: 1, instruments: [{ id: 1 }, { id: 3, amount: 2 }] }],
  ['bookings.update', { id: 1, staff: [{ id: 2, start: '09:00', end: '09:30' }] }],
  ['bookings.update', { id: 1, groupOrg: 'other lab', groupDiscount: 'apply' }],
  ['bookings.update', { id: 1, groupOrg: 'Seed Lab' }],
  ['bookings.update', { id: 1, manualDiscountPct: 5 }],
  ['bookings.update', { id: 1, projectId: 3 }],
  ['bookings.create', { title: 'Plain Create', date: DAY }],
  ['bookings.create', { title: 'Weekly', date: DAY, start: '09:00', end: '10:00', instruments: [{ id: 1 }], groupOrg: 'seed lab', groupDiscount: 'apply', repeatUntil: '2027-03-26' }],
  ['bookings.create', { title: 'With Tags\nMore', date: DAY, tags: ['x1', 'X1'] }],
  ['bookings.create', { title: 'Staffed', date: DAY, start: '09:00', end: '11:00', staff: [{ id: 2 }], instruments: [{ id: 3, amount: 3 }], attendeeIds: [1, 4] }],
  ['projects.update', { id: 1, code: '' }],
  ['projects.update', { id: 1, code: 'p-9' }],
  ['projects.update', { id: 1, title: 'Seed Live\nEdited' }],
  ['projects.update', { id: 1, tags: 'a,A, b' }],
  ['projects.update', { id: 1, priority: 'Low' }],
  ['projects.update', { id: 1, piId: 4 }],
  ['projects.update', { id: 1, startDate: '2027-01-01', endDate: '2027-02-01', notes: 'n\nm' }],
  ['projects.create', { title: '  Spaced Title  ' }],
  ['projects.create', { title: 'With PI', piId: 1 }],
  ['projects.create', { title: 'With New PI', newPi: { firstName: 'Nia', lastName: 'New', email: 'nia@seed-example.org', orcid: 'https://orcid.org/0000-0002-1825-0097' } }],
  ['projects.setStatus', { id: 1, status: 'On-hold' }],
  ['projects.addMember', { projectId: 1, personId: 4, role: 'Postdoc' }],
  ['people.update', { id: 4, orcid: 'https://orcid.org/0000-0002-1825-0097/' }],
  ['people.update', { id: 4, name: 'Pat\nPlain' }],
  ['people.update', { id: 2, rate: 80, isStaff: false }],
  ['people.update', { id: 4, email: ' PAT@Seed-Example.org ', note: 'hello' }],
  ['people.create', { name: 'Zed Zeta', email: 'zed@seed-example.org', orcid: '0000-0002-1825-0097' }],
  ['instruments.update', { id: 1, cost: 150, minDurationMins: 30 }],
  ['instruments.update', { id: 1, tierRates: [{ tierId: 1, rate: 10 }, { tierId: 2, rate: 5 }] }],
  ['instruments.update', { id: 1, supervisorIds: [2] }],
  ['instruments.create', { name: ' Fresh Scope ', cost: 12, supervisorIds: [2] }],
  ['grants.update', { id: 1, name: 'Seed Grant 2', userIds: [1, 4] }],
  ['grants.create', { name: 'Brand Grant', number: ' G-9 ', userIds: [4, 1] }],
  ['milestones.update', { id: 1, dueDate: '2027-02-02', ownerIds: [1, 4], instrumentIds: [1, 3] }],
  ['milestones.create', { projectId: 1, name: 'Third Data', ownerIds: [2] }],
  ['milestones.setStatus', { id: 1, status: 'in-progress' }],
  ['serviceEntries.update', { id: 1, qty: 3, rate: 60 }],
  ['serviceEntries.create', { description: 'New prep', qty: 2, rate: 10.5 }],
  // Issue #72: staff time in hours is billed per hour or any part of an hour; the opt-out bills it as worked.
  ['serviceEntries.update', { id: 1, qty: 0.4 }],
  ['serviceEntries.update', { id: 1, qty: 1.5, exactHours: true }],
  ['serviceEntries.create', { description: 'Staff time', staffId: 2, unit: 'hour', qty: 1.1, rate: 100 }],
  ['training.update', { id: 1, level: 'Super User', trainedOn: '2026-02-01' }],
  ['training.create', { personId: 4, instrumentId: 3, level: 'Regular' }],
  ['outputs.update', { id: 1, doi: ' 10.1000/xyz ', acknowledgesFacility: false }],
  ['outputs.create', { projectId: 1, type: 'publication', title: 'Another\nPaper' }],
  ['customFields.update', { id: 1, value: 'C-flat' }],
  ['customFields.create', { projectId: 1, key: 'Stain', value: 'DAPI' }],
  ['serviceEntries.cancel', { id: 1, billing: 'waive' }]
];


// Links that go with a deleted person, instrument or grant, put in place on top of the SEED and EXTRAS for SIDE_EFFECTS.
const SIDE_SETUP = "INSERT INTO grants (id,name,number,is_retired) VALUES (3,'Spare Grant','G-3',0);"
  + " INSERT INTO grant_users (grant_id,person_id) VALUES (1,4),(3,4),(3,1);"
  + " INSERT INTO instrument_staff (instrument_id,person_id) VALUES (1,4),(3,4),(3,2);"
  + " INSERT INTO instrument_tier_rates (instrument_id,tier_id,cost) VALUES (3,1,50),(3,2,60);"
  + " INSERT INTO person_instrument_training (id,person_id,instrument_id,level,trainer_id) VALUES (2,1,1,'Regular',4)"
  + " ; INSERT OR REPLACE INTO app_config (key,value) VALUES ('hidden_vocab_SERVICE_UNIT','[\"day\"]')";

// Requests whose point is what they change beside what they name. Each needs the SEED, EXTRAS and SIDE_SETUP.
const SIDE_EFFECTS = [
  ['projects.update', { id: 1, piId: 4 }],                 // the old PI's team row goes, the new PI's is added
  ['projects.update', { id: 1, piId: 2 }],                 // a member already on the team becomes the PI
  ['projects.update', { id: 1, piId: null }],              // the PI is cleared, and leaves the team
  ['people.update', { id: 1, name: 'Ada Adept-Smith' }],   // the name is rewritten on every booking they attended
  ['people.retire', { id: 4 }],                            // a person with no history is deleted, with their links
  ['instruments.retire', { id: 3 }],
  ['grants.retire', { id: 3 }],
  ['projects.archive', { id: 3 }],
  ['projects.duplicate', { id: 1 }],
  ['projects.create', { title: 'With PI', piId: 1 }],
  ['bookings.create', { title: 'Tagged', date: DAY, tags: ['Brand New One'] }],
  ['bookings.update', { id: 1, tags: ['Brand New One'] }],
  ['bookings.update', { id: 1, groupOrg: 'Other Lab' }],
  ['bookings.cancel', { id: 3, billing: 'waive' }],
  ['instruments.update', { id: 1, tierRates: [{ tierId: 2, rate: 5 }] }],
  ['milestones.delete', { id: 1 }],
  ['training.create', { personId: 4, instrumentId: 3 }],
  ['lists.add', { name: 'modality', value: 'Cryo-EM' }],           // a new row on the list
  ['lists.add', { name: 'service-unit', value: 'DAY' }],           // a built-in the facility hid is shown again, not added twice
  ['categories.update', { category: 'consult', defaultDiscountPct: 100, staffPct: 40 }],   // issue #71: a category's billing policy
  ['bookings.update', { id: 1, categoryDiscount: 'revoke' }],      // issue #71: the category discount taken off one booking
  ['bookings.update', { id: 1, categoryDiscount: 'apply' }],
  ['bookings.update', { id: 1, categoryDiscountInstruments: true }],   // the owner's ruling on Q1: the category discount approved on the instruments
  ['bookings.update', { id: 1, category: 'sync', end: '10:30' }]       // a change of category (the approval, when there is one, is dropped)
];

module.exports = { SEED, REQUEST, EXTRAS, TABLE, SIDE_SETUP, SIDE_EFFECTS, DAY };
