/* commands-grants.js — Grants and service entries: create, edit, retire-or-delete, restore, cancel, reinstate.
 *
 * Part of the command layer; see js/commands.js for the contract every command follows.
 *
 * The rules here used to live in gSave / gEditSave / retireGrant / restoreGrant and in seSave /
 * seEditSave / cancelServiceEntry / reinstateServiceEntry in app.js, mixed with reading the dialog
 * and showing toasts. Message wording is kept exactly as the dialogs had it, except where a ruling
 * (docs/plans/1.14.0-command-layer/rulings.md: G1, G6, G8, G9, G10, S1–S3) says otherwise.
 */
(function (global) {
  'use strict';

  const Commands = global.Commands;
  const DB = global.DB;
  const UI = global.UI;

  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const ID_OR_NULL = { type: ['integer', 'null'] };

  /* ================================================================================================
     Grants
     ================================================================================================ */

  const GRANT_FIELDS = {
    name: { type: 'string', description: 'The grant\'s name. Required when adding a grant; an edit cannot make it blank.' },
    number: { type: 'string', description: 'The grant number, for example "NIH R01-AI154920". Optional.' },
    note: { type: 'string', description: 'A short note. Optional.' },
    userIds: {
      type: 'array', uniqueItems: true, items: { type: 'integer' },
      description: 'Ids of the people listed as this grant\'s Allowed Users. Any person who is not retired can be listed (they need not be facility staff). When sent, this is the COMPLETE list: people not in it are removed from the grant; leave it out to keep the list as it is. The list is informational only — nothing else in the app uses it to restrict who can be picked for this grant on a booking, project or service entry.'
    }
  };

  // The Allowed Users list: not retired, or already on this grant (so editing something else
  // cannot drop a person who has since been retired). No staff requirement — the form's picker
  // (grantUserItems) never had one.
  // moved from app.js grantUserItems
  function allowedUsers(userIds, h, current) {
    return h.assignable('people', userIds, { field: 'userIds', label: 'Person', current });
  }

  function writeAllowedUsers(grantId, userIds) {
    DB.run('DELETE FROM grant_users WHERE grant_id=?', [grantId]);
    userIds.forEach((pid) => DB.run('INSERT OR IGNORE INTO grant_users (grant_id, person_id) VALUES (?,?)', [grantId, pid]));
  }

  Commands.define({
    name: 'grants.create',
    title: 'Add Grant',
    description: 'Add a grant that bookings, projects and service entries can be billed against. Returns the new grant\'s id. If a grant with the same name already exists, it asks for confirmation before adding a second one. Needs Admin Mode.',
    input: { type: 'object', properties: GRANT_FIELDS, required: ['name'] },
    run(input, h) {
      h.admin('Only Admin Mode can add a grant');
      const name = h.line(input.name, 'name');
      if (!name) h.fail('required', 'Grant name required', 'name');
      const users = allowedUsers(input.userIds, h, []);
      h.distinctName('grants', 'name', name, { label: 'grant' });
      DB.run('INSERT INTO grants (name, number, note) VALUES (?,?,?)', [name, h.line(input.number, 'number'), h.line(input.note, 'note')]);
      const id = h.lastId();
      users.forEach((u) => DB.run('INSERT OR IGNORE INTO grant_users (grant_id, person_id) VALUES (?,?)', [id, u.id]));
      return { id, entity: 'grants', message: 'Grant added' };
    }
  });

  Commands.define({
    name: 'grants.update',
    title: 'Edit Grant',
    description: 'Change a grant\'s name, number, note or Allowed Users list. Send the id and only the fields that change; everything else is left as it is. A retired grant can still be edited. Renaming a grant onto a name another grant already has asks for confirmation first. Needs Admin Mode.',
    input: { type: 'object', properties: Object.assign({ id: { type: 'integer', description: 'The grant\'s id.' } }, GRANT_FIELDS), required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can edit a grant');
      const before = h.need('grants', input.id, 'Grant');
      const name = input.name !== undefined ? h.line(input.name, 'name') : h.clean(before.name, 'name');
      if (!name) h.fail('required', 'Grant name required', 'name');
      let users = null;
      if (input.userIds !== undefined) {
        const current = DB.rows('SELECT person_id FROM grant_users WHERE grant_id=?', [input.id]).map((r) => r.person_id);
        users = allowedUsers(input.userIds, h, current);
      }
      // Only a rename can create a namesake; an edit of anything else must not start asking.
      if (Commands.fold(name) !== Commands.fold(before.name)) h.distinctName('grants', 'name', name, { label: 'grant', exceptId: input.id });
      const number = input.number !== undefined ? h.line(input.number, 'number') : (before.number || '');
      const note = input.note !== undefined ? h.line(input.note, 'note') : (before.note || '');
      DB.run('UPDATE grants SET name=?, number=?, note=? WHERE id=?', [name, number, note, input.id]);
      if (users) writeAllowedUsers(input.id, users.map((u) => u.id));
      return { id: input.id, entity: 'grants', message: 'Grant updated' };
    }
  });

  Commands.define({
    name: 'grants.retire',
    title: 'Retire or Delete Grant',
    description: 'Remove a grant from active use. A grant that any project, booking or service entry is billed against is RETIRED: every record stays exactly as it is, the grant is labelled "(Retired)" and stops being offered for new work, and grants.restore undoes it. Only a grant nothing refers to — a typo or a duplicate — is deleted permanently. The Allowed Users list is not history: it goes with the grant when it is deleted, and is left in place when the grant is retired. A grant that is already retired is refused. Both outcomes need a person\'s confirmation. Needs Admin Mode.',
    destructive: true,
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The grant\'s id.' } }, required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can retire or delete a grant');
      const g = h.need('grants', input.id, 'Grant');
      const id = input.id;
      if (g.is_retired) h.fail('already-retired', `${g.name} is already retired`, 'id');
      const refs = DB.countGrantRefs(id);

      if (!refs.total) {
        const allowed = (DB.row('SELECT COUNT(*) AS n FROM grant_users WHERE grant_id = ?', [id]) || {}).n || 0;
        h.confirm('delete', {
          title: 'Delete Grant',
          message: `"${g.name}" isn't referenced by any project or booking, so there's no history to keep.${allowed ? ` Deleting it also removes its ${allowed} allowed user${allowed === 1 ? '' : 's'}.` : ''} Delete permanently?`,
          confirmText: 'Delete', danger: true
        });
        // Explicit cleanup even though refs.total === 0 already implies nothing points at this
        // grant — the convention every delete path here follows (CLAUDE.md, "Cascading deletes"),
        // and grant_id on these three tables carries no REFERENCES clause, so nothing cascades.
        // moved from app.js retireGrant
        DB.run('UPDATE meetings SET grant_id=NULL WHERE grant_id=?', [id]);
        DB.run('UPDATE projects SET grant_id=NULL WHERE grant_id=?', [id]);
        DB.run('UPDATE service_entries SET grant_id=NULL WHERE grant_id=?', [id]);
        DB.run('DELETE FROM grant_users WHERE grant_id=?', [id]);
        DB.run('DELETE FROM grants WHERE id=?', [id]);
        return { id, entity: 'grants', message: 'Grant deleted', data: { outcome: 'deleted' } };
      }

      const where = [];
      if (refs.projects) where.push('billed on ' + plural(refs.projects, 'project'));
      if (refs.bookings) where.push('billed on ' + plural(refs.bookings, 'booking'));
      if (refs.entries) where.push('billed on ' + refs.entries + ' service ' + (refs.entries === 1 ? 'entry' : 'entries'));

      h.confirm('retire', {
        title: 'Retire Grant',
        message: `"${g.name}" is ${where.join(', ')}. Those records are history and are kept exactly as they are — retiring only labels it "(Retired)" and stops it being offered for new work. Nothing is deleted, and you can restore it at any time.`,
        confirmText: 'Retire'
      });
      DB.setRetired('grants', id, true);
      return { id, entity: 'grants', message: `${g.name} retired`, data: { outcome: 'retired' } };
    }
  });

  Commands.define({
    name: 'grants.restore',
    title: 'Restore Grant',
    description: 'Undo a retirement: the grant is offered for new work again and loses the "(Retired)" label. Its history was never changed, so nothing else moves. Needs Admin Mode.',
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The grant\'s id.' } }, required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can restore a grant');
      const g = h.need('grants', input.id, 'Grant');
      if (!g.is_retired) h.fail('not-retired', `${g.name} is not retired`, 'id');
      DB.setRetired('grants', input.id, false);
      return { id: input.id, entity: 'grants', message: `${g.name} restored`, data: { outcome: 'restored' } };
    }
  });

  /* ================================================================================================
     Service entries
     ================================================================================================
     A standalone billable line item outside any booking: technician time, sample prep, per-unit
     items. total_cost is a snapshot worked out here and never sent in: quantity x rate, except that
     staff time in hours is billed like a booking's staff line (issue #72, "The hour rule" below). */

  const ENTRY_FIELDS = {
    description: { type: 'string', description: 'What was done, for example "Retroactive image analysis support". Required when adding an entry; an edit cannot make it blank.' },
    date: { type: ['string', 'null'], format: 'date', description: 'The day the work was done, written YYYY-MM-DD. Leave blank (or null) for today.' },
    staffId: Object.assign({ description: 'Id of the facility staff member who did the work, or null for none. Must be facility staff and not retired (unless already on this entry).' }, ID_OR_NULL),
    projectId: Object.assign({ description: 'Id of the project the work is billed to, or null for a facility-wide entry. Asks for confirmation first when the project is archived.' }, ID_OR_NULL),
    grantId: Object.assign({ description: 'Id of the grant the work is billed against, or null for none. Must not be retired (unless already on this entry).' }, ID_OR_NULL),
    instrumentId: Object.assign({ description: 'Id of the instrument the work relates to, or null for none. Must not be retired (unless already on this entry).' }, ID_OR_NULL),
    qty: { type: 'number', description: 'How many units of work. Cannot be negative.' },
    unit: { type: 'string', description: 'What one unit is — a term from the facility\'s Service Entry Unit list (hour, sample, unit, day, other, or one the facility added). Blank means hour.' },
    rate: { type: 'number', description: 'Price per unit. Cannot be negative.' },
    exactHours: { type: 'boolean', description: 'Only matters for staff time in hours (an entry with a staff member and the unit hour). Such time is billed per hour or any part of an hour, like a booking\'s staff line: 0.4 hours worked bill 1 hour and 1.1 hours bill 2, and the quantity stays the hours worked. True bills the hours exactly as worked instead, for the rare entry where that is right. Default false; leave it out on an edit to keep what the entry has.' }
  };

  /* The hour rule (issue #72; the DEFAULTS the owner can reverse are in docs/plans/1.14.0-command-layer/rulings.md,
     "S5"). Facility policy bills staff time per hour or any part of an hour, and a booking's staff line already does
     (UI.billableStaffHours, the one copy of that rule, used here as it is). A service entry is billed by it when it has a
     staff member and its unit is hour (in any capitals; a blank unit, which the list documents as hour, counts too) and
     the person did not opt out (`exactHours`). Three modes:
       'rounded' - billed hours = UI.billableStaffHours(quantity): at least 1, rounded UP to a whole hour (0 stays 0);
       'exact'   - the opt-out: billed hours = the quantity exactly as worked;
       'plain'   - every other entry (another unit, or no staff member): no billed hours; total = quantity x rate, as before.
     The total is UI.round2(billed hours x rate), or UI.round2(quantity x rate) in the 'plain' mode, and the quantity is
     always the hours WORKED. Rounding is per entry: eight entries of 0.55 h bill 8 hours, not the 5 their sum would. */
  function isHourUnit(unit) {
    const u = Commands.foldLoose(unit);
    return u === '' || u === 'hour';
  }
  // "Has a staff member" means a person on record: an older entry can still hold the id of someone since deleted (the
  // column carries no link), and that is no staff member to bill.
  function hourMode(personId, unit, exactHours) {
    if (personId == null || !isHourUnit(unit) || !DB.row('SELECT 1 AS x FROM people WHERE id=?', [personId])) return 'plain';
    return exactHours ? 'exact' : 'rounded';
  }

  // The one place the total is worked out. Quantity first, as the dialog checked it.
  function checkAmounts(qty, rate, mode, h) {
    if (qty < 0) h.fail('negative', 'Quantity cannot be negative', 'qty');
    if (rate < 0) h.fail('negative', 'Rate cannot be negative', 'rate');
    const billedHours = mode === 'rounded' ? UI.billableStaffHours(qty) : mode === 'exact' ? qty : null;
    const total = UI.round2((billedHours == null ? qty : billedHours) * rate);
    if (!Number.isFinite(total)) h.fail('too-large', 'Quantity times rate is too large to store', 'qty');
    return { total, billedHours };
  }

  /* When an EXISTING entry is billed again ("sent versus changed", ruling S4): only when its quantity or rate really
     changes, or when what decides the hour rule does (a staff member added or removed, the unit moved to or from hour, the
     opt-out switched): the mode before and after differ. Anything else - the description, the date, the project, one
     staff member for another, one unit that is not hour for another - keeps the saved total and billed hours exactly as
     they are, so an entry saved before the hour rule keeps its total until one of those changes. A cancelled entry's
     money never moves (S3): every change that would bill it again is refused first (refuseLockedMoney), and its saved
     figures are kept WITHOUT being checked again, so a cancelled entry stored in an older shape (a negative rate, a
     quantity too large to multiply) stays editable. Used by serviceEntries.update and by serviceEntries.price, so the
     dialog's live figures are the save's. */
  function settle(before, qty, rate, mode, h) {
    const kept = { total: before.total_cost, billedHours: before.billed_hours == null ? null : before.billed_hours, kept: true };
    if (before.is_cancelled) return kept;
    const modeBefore = hourMode(before.person_id, before.unit, !!before.exact_hours);
    if (qty === (Number(before.qty) || 0) && rate === (Number(before.rate) || 0) && mode === modeBefore) return kept;
    return Object.assign(checkAmounts(qty, rate, mode, h), { kept: false });
  }

  /* S3 (owner, by extension of B11; issue #72 adds the opt-out): a cancelled entry is locked for money. Its quantity, rate
     and `exactHours` cannot change until it is reinstated; resending the stored value is not a change. Called before
     anything else is looked at. One copy for serviceEntries.update and serviceEntries.price, so the dialog's live line
     never says yes where Save says no. */
  function refuseLockedMoney(before, change, h) {
    if (!before.is_cancelled) return;
    const locked = 'This service entry is cancelled. Reinstate it to change its quantity or rate.';
    if (change.qty !== (Number(before.qty) || 0)) h.fail('cancelled-locked', locked, 'qty');
    if (change.rate !== (Number(before.rate) || 0)) h.fail('cancelled-locked', locked, 'rate');
    if (change.exactHours !== !!before.exact_hours) {
      h.fail('cancelled-locked', 'This service entry is cancelled. Reinstate it to change whether its hours are billed exactly as worked.', 'exactHours');
    }
  }

  /* S5 (orchestrator's DEFAULT, the owner may reverse it): on a cancelled entry, an edit that would SWITCH the hour rule on
     or off (a staff member added to or removed from an entry in hours, the unit moved to or from hour on an entry with a
     staff member) is a change to how the entry is billed, and is refused like its quantity and rate. Were it allowed, the
     saved figures would stay (S3) while the stored staff member and unit said otherwise, and after reinstating the entry
     would be billed under the wrong rule until its quantity next moved. Swapping one staff member for another and moving
     between two units that are not hour stay open. Called once the staff member and the unit are resolved. */
  function refuseLockedMode(before, personId, unit, exactHours, h) {
    if (!before.is_cancelled) return;
    const plainBefore = hourMode(before.person_id, before.unit, exactHours) === 'plain';
    const plainAfter = hourMode(personId, unit, exactHours) === 'plain';
    if (plainBefore === plainAfter) return;
    const onRecord = (id) => id != null && !!DB.row('SELECT 1 AS x FROM people WHERE id=?', [id]);
    if (onRecord(before.person_id) !== onRecord(personId)) {
      h.fail('cancelled-locked', 'This service entry is cancelled. Reinstate it to add or remove its staff member: on staff time in hours that changes how it is billed.', 'staffId');
    }
    h.fail('cancelled-locked', 'This service entry is cancelled. Reinstate it to change its unit to or from hour: with a staff member that changes how it is billed.', 'unit');
  }

  // The unit an edit leaves (serviceEntries.update and serviceEntries.price, one copy so the preview refuses what Save
  // refuses). A blank unit stays blank unless the person picks one: the dialog's select would otherwise turn a stored blank
  // into 'hour'. Any other value is checked against the Service Entry Unit list, the stored one always allowed.
  function editedUnit(input, before, h) {
    if (input.unit === undefined) return before.unit;
    if (h.clean(input.unit, 'unit') === '' && h.clean(before.unit, 'unit') === '') return before.unit;
    return entryUnit(input.unit, h, before.unit);
  }

  // What create, update and serviceEntries.price return, each a JSON number (or null, or true/false): the total and, for
  // staff time in hours, the hours worked (the quantity) and the hours billed. billedHours is null for an entry the rule
  // does not bill (another unit, no staff member) and for an older entry whose total was saved before the rule and has
  // not been billed again since.
  function figures(total, mode, qty, billedHours, exactHours) {
    return {
      total: Number(total) || 0,
      // A kept (saved) figure is reported as it is stored, so the answer always agrees with the entry's row.
      workedHours: mode === 'plain' && billedHours == null ? null : qty,
      billedHours: billedHours == null ? null : Number(billedHours),
      exactHours: !!exactHours
    };
  }

  // Staff, instrument and grant carry no foreign key in the database, so these existence checks
  // are the only ones; the picker rule is "not retired, or already on this entry".
  // moved from app.js serviceStaffSelectOptions / serviceInstrumentSelectOptions / grantSelectOptions
  function entryStaff(id, h, current) {
    return h.assignableOne('people', id, { field: 'staffId', label: 'Staff member', staff: true, current });
  }
  function entryInstrument(id, h, current) {
    return h.assignableOne('instruments', id, { field: 'instrumentId', label: 'Instrument', current });
  }
  function entryGrant(id, h, current) {
    return h.assignableOne('grants', id, { field: 'grantId', label: 'Grant', current });
  }
  // The Unit select is built from DB.vocabList('SERVICE_UNIT') plus the entry's own current value.
  // moved from app.js newServiceEntry / editServiceEntry (vocabField)
  function entryUnit(value, h, current) {
    return h.vocab('SERVICE_UNIT', h.clean(value, 'unit'), { field: 'unit', label: 'Unit', current }) || 'hour';
  }

  Commands.define({
    name: 'serviceEntries.create',
    title: 'Add Service Entry',
    description: 'Record a billable piece of work that is not part of a booking — technician time, sample preparation, per-unit items. The total is worked out here (never sent in): quantity x rate, except staff time in hours (a staff member and the unit hour), which is billed per hour or any part of an hour like a booking\'s staff line: 0.4 hours worked bill 1 hour, 1.1 hours bill 2 (`exactHours` true bills them as worked). If the rate is left out and a staff member is given, the rate is that person\'s own hourly rate. Quantity defaults to 1 and unit to hour. Returns the new entry\'s id, its total and, for staff time in hours, the hours worked and the hours billed (data.workedHours, data.billedHours). If the project is archived, it asks for confirmation first. Needs Admin Mode.',
    input: { type: 'object', properties: ENTRY_FIELDS, required: ['description'] },
    run(input, h) {
      h.admin('Only Admin Mode can add a service entry');
      const description = h.line(input.description, 'description');
      if (!description) h.fail('required', 'Description required', 'description');
      const qty = input.qty !== undefined ? input.qty : 1;
      const staff = entryStaff(input.staffId, h, null);
      // What the form prefills when a staff member is picked (people.rate); nothing picked is 0.
      // A legacy row with a negative stored rate is not the caller's mistake: it defaults to 0.
      const rate = input.rate !== undefined ? input.rate : (staff ? Math.max(0, Number(staff.rate) || 0) : 0);
      const exactHours = input.exactHours === true;
      const unit = entryUnit(input.unit, h, null);
      const mode = hourMode(staff ? staff.id : null, unit, exactHours);
      const { total, billedHours } = checkAmounts(qty, rate, mode, h);
      const instrument = entryInstrument(input.instrumentId, h, null);
      const grant = entryGrant(input.grantId, h, null);
      const date = input.date || h.today();
      // The only step that can ask a person to confirm comes last, after every refusal.
      const project = input.projectId != null ? h.project(input.projectId, { field: 'projectId' }) : null;

      DB.run(`INSERT INTO service_entries (project_id, grant_id, person_id, instrument_id, date, description, qty, unit, rate, total_cost, billed_hours, exact_hours)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [project ? project.id : null, grant ? grant.id : null, staff ? staff.id : null, instrument ? instrument.id : null, date, description, qty, unit, rate, total,
          billedHours, exactHours ? 1 : 0]);
      return { id: h.lastId(), entity: 'service_entries', message: 'Service entry saved', data: figures(total, mode, qty, billedHours, exactHours) };
    }
  });

  Commands.define({
    name: 'serviceEntries.update',
    title: 'Edit Service Entry',
    description: 'Change a service entry. Send the id and only the fields that change; everything else is left as it is. The total is worked out again only when the quantity or the rate really changes, or when what decides the hour rule changes (a staff member added or removed, the unit changed to or from hour, `exactHours` switched), using the stored value for anything not sent; so editing the description alone never moves the total, neither does sending back the quantity and rate unchanged, and an entry saved before staff time was billed by the hour keeps its saved total until one of those changes. Staff time in hours (a staff member and the unit hour) is billed per hour or any part of an hour, like a booking\'s staff line (0.4 hours worked bill 1 hour), unless `exactHours` is true. Changing the staff member for another does not change the rate. Send null for staffId, projectId, grantId or instrumentId to clear it. A CANCELLED entry cannot have its quantity, rate or `exactHours` changed until it is reinstated, nor a change that switches the hour rule on or off (a staff member added to or removed from an entry in hours, the unit changed to or from hour on an entry with a staff member); everything else stays editable (one staff member for another, one unit that is not hour for another), and its saved total and billed hours do not move while it is cancelled. Returns the total and, for staff time in hours, the hours worked and the hours billed (data.workedHours, data.billedHours). Moving an entry onto an archived project asks for confirmation first. Needs Admin Mode.',
    input: { type: 'object', properties: Object.assign({ id: { type: 'integer', description: 'The service entry\'s id.' } }, ENTRY_FIELDS), required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can edit a service entry');
      const before = h.need('service_entries', input.id, 'Service entry');
      const has = (key) => input[key] !== undefined;
      const storedQty = Number(before.qty) || 0;
      const storedRate = Number(before.rate) || 0;
      const storedExact = !!before.exact_hours;
      const exactHours = has('exactHours') ? input.exactHours === true : storedExact;

      // A cancelled entry is locked for money (ruling S3): refused first, before anything else is looked at.
      refuseLockedMoney(before, { qty: has('qty') ? input.qty : storedQty, rate: has('rate') ? input.rate : storedRate, exactHours }, h);

      // Judged on what changed throughout this handler (the Edit dialog sends every field every
      // time): an older entry with no description, a negative stored figure, a blank unit, no date,
      // or a staff member / instrument / grant that has since been deleted stays editable.
      const description = has('description') ? h.line(input.description, 'description') : h.clean(before.description, 'description');
      if (!description && description !== h.clean(before.description, 'description')) h.fail('required', 'Description required', 'description');
      const qty = has('qty') ? input.qty : storedQty;
      const rate = has('rate') ? input.rate : storedRate;

      // Staff, instrument and grant carry no link in the database, so a stored id whose record has
      // since been deleted is left alone — only a change is looked up.
      const unit = editedUnit(input, before, h);
      let personId = before.person_id; let instrumentId = before.instrument_id; let grantId = before.grant_id;
      if (has('staffId') && input.staffId !== before.person_id) { const r = entryStaff(input.staffId, h, before.person_id); personId = r ? r.id : null; }
      if (has('instrumentId') && input.instrumentId !== before.instrument_id) { const r = entryInstrument(input.instrumentId, h, before.instrument_id); instrumentId = r ? r.id : null; }
      if (has('grantId') && input.grantId !== before.grant_id) { const r = entryGrant(input.grantId, h, before.grant_id); grantId = r ? r.id : null; }

      // A cancelled entry cannot switch the hour rule on or off (S5), then the mode after this edit.
      refuseLockedMode(before, personId, unit, exactHours, h);
      const mode = hourMode(personId, unit, exactHours);
      // Billed again — and the figures checked (negative, too large) — only when a figure or the mode actually CHANGES
      // (settle). The Edit dialog sends every field every time, so "was it sent" cannot tell an edit of the description
      // from an edit of the money; a row whose stored total disagrees with its figures, or whose stored rate is negative,
      // keeps it until one of them moves. S4 (owner): lowering a charge is a billing decision, like waiving one. It needs
      // Admin Mode, and since A1 so does every service-entry command, so the check at the top of this handler covers it.
      const { total, billedHours } = settle(before, qty, rate, mode, h);

      // Blank means today (documented) — except that an entry that has no date stays without one.
      const date = has('date') ? (input.date || (before.date ? h.today() : before.date)) : before.date;
      let projectId = before.project_id;
      if (has('projectId') && input.projectId !== before.project_id) {
        // Editing an entry that already belongs to an archived project does not ask; moving onto one does.
        const p = input.projectId != null ? h.project(input.projectId, { field: 'projectId', current: before.project_id }) : null;
        projectId = p ? p.id : null;
      }

      DB.run(`UPDATE service_entries SET project_id=?, grant_id=?, person_id=?, instrument_id=?, date=?, description=?, qty=?, unit=?, rate=?, total_cost=?, billed_hours=?, exact_hours=? WHERE id=?`,
        // An unchanged figure is written back exactly as stored — a blank (NULL) quantity or rate
        // on an old entry stays blank instead of becoming 0, which matters most on a cancelled
        // entry, whose money columns are locked.
        [projectId, grantId, personId, instrumentId, date, description,
          qty === storedQty ? before.qty : qty, unit, rate === storedRate ? before.rate : rate, total, billedHours,
          exactHours === storedExact ? before.exact_hours : (exactHours ? 1 : 0), input.id]);
      return { id: input.id, entity: 'service_entries', message: 'Service entry updated', data: figures(total, mode, qty, billedHours, exactHours) };
    }
  });

  Commands.define({
    name: 'serviceEntries.price',
    title: 'Price Service Entry',
    fromRequest: true,
    description: 'Work out what a service entry costs without saving anything: the total and, for staff time in hours (a staff member and the unit hour), the hours worked and the hours billed, any part of an hour being billed as a whole hour (0.4 hours bill 1, 1.1 bill 2) unless `exactHours` is true. Takes the fields of serviceEntries.create that decide the price (staffId, qty, unit, rate, exactHours); a rate left out is the staff member\'s own, as create does. With `id`, the fields are changes to that existing entry, and the answer says whether saving would keep the entry\'s saved total (`kept`: nothing that decides the price changed, or the entry is cancelled) or bill it again. Refuses an unknown entry or staff member, a unit not on the list, a negative quantity or rate, and on a cancelled entry a change that saving would refuse, as saving would; it does not check Admin Mode.',
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'Optional: an existing service entry to price an edit of.' },
        staffId: ENTRY_FIELDS.staffId, qty: ENTRY_FIELDS.qty, unit: ENTRY_FIELDS.unit, rate: ENTRY_FIELDS.rate, exactHours: ENTRY_FIELDS.exactHours
      }
    },
    run(input, h) {
      const before = input.id != null ? h.need('service_entries', input.id, 'Service entry', 'id') : null;
      const has = (key) => input[key] !== undefined;
      const exactHours = has('exactHours') ? input.exactHours === true : (before ? !!before.exact_hours : false);
      let qty; let rate; let unit; let personId;
      // Each branch asks in the order its save does (create, or update), so the first refusal is the same one.
      if (before) {
        qty = has('qty') ? input.qty : Number(before.qty) || 0;
        rate = has('rate') ? input.rate : Number(before.rate) || 0;
        refuseLockedMoney(before, { qty, rate, exactHours }, h);
        unit = editedUnit(input, before, h);
        personId = before.person_id;
        if (has('staffId') && input.staffId !== before.person_id) { const r = entryStaff(input.staffId, h, before.person_id); personId = r ? r.id : null; }
        refuseLockedMode(before, personId, unit, exactHours, h);
      } else {
        const staff = entryStaff(input.staffId, h, null);
        personId = staff ? staff.id : null;
        qty = has('qty') ? input.qty : 1;
        rate = has('rate') ? input.rate : (staff ? Math.max(0, Number(staff.rate) || 0) : 0);
        unit = entryUnit(input.unit, h, null);
      }
      const mode = hourMode(personId, unit, exactHours);
      const priced = before ? settle(before, qty, rate, mode, h) : Object.assign(checkAmounts(qty, rate, mode, h), { kept: false });
      return {
        id: before ? input.id : undefined,
        message: priced.kept ? `Saved total ${UI.fmtMoney(priced.total)} would be kept` : `Total ${UI.fmtMoney(priced.total)}`,
        data: Object.assign(figures(priced.total, mode, qty, priced.billedHours, exactHours), { kept: priced.kept })
      };
    }
  });

  Commands.define({
    name: 'serviceEntries.cancel',
    title: 'Cancel Service Entry',
    description: 'Cancel a service entry. It is never deleted: it stays on the record. A person is ALWAYS asked before a charged entry is cancelled. Whether the charge stays counted toward Project Costs or is waived is a decision for the person, not for the caller: the person is asked which to do (leave `billing` out and the command asks; a value you send is put to the person to confirm). An entry with no charge (total 0) needs only a plain confirmation, and `billing` is ignored for it. A cancelled entry cannot be cancelled again, and its quantity and rate are locked until it is reinstated. data.outcome is "cancelled" and data.billingRetained says whether the charge still counts. Needs Admin Mode.',
    destructive: true,
    input: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'The service entry\'s id.' },
        billing: { type: 'string', enum: ['keep', 'waive'], description: 'Only for an entry with a charge: "keep" leaves the charge counting toward Project Costs, "waive" drops it.' }
      },
      required: ['id']
    },
    run(input, h) {
      h.admin('Only Admin Mode can cancel a service entry');
      const e = h.need('service_entries', input.id, 'Service entry');
      if (e.is_cancelled) h.fail('already-cancelled', `"${e.description}" is already cancelled. To change whether its charge is kept, reinstate it and cancel it again.`, 'id');
      const total = Number(e.total_cost) || 0;
      let retained = false;

      if (total > 0) {
        // Every service-entry command needs Admin Mode (A1), so a person is always the one
        // choosing here: keep the charge or waive it. An outside caller's own `billing` is put to
        // a person as a confirmation by h.choice.
        retained = h.choice('billing', {
          title: 'Cancel Service Entry',
          message: `"${e.description}" stays on the record either way — does its ${UI.fmtMoney(total)} charge still count toward Project Costs?`,
          options: [{ value: 'keep', label: 'Cancel & Keep Charge' }, { value: 'waive', label: 'Cancel & Waive Charge' }]
        }) === 'keep';
      } else {
        h.confirm('cancel', {
          title: 'Cancel Service Entry',
          message: `Cancel "${e.description}"? It stays on the record; there's no charge to reconcile.`,
          confirmText: 'Cancel Entry', cancelText: 'Keep Entry'
        });
      }

      DB.setServiceEntryCancelled(input.id, true, retained);
      return {
        id: input.id, entity: 'service_entries',
        message: retained ? 'Service entry cancelled — charge kept' : 'Service entry cancelled',
        data: { outcome: 'cancelled', billingRetained: retained }
      };
    }
  });

  Commands.define({
    name: 'serviceEntries.reinstate',
    title: 'Reinstate Service Entry',
    description: 'Undo a cancellation: the entry is active again and its charge counts toward Project Costs as normal. Only a cancelled entry can be reinstated. Its quantity and rate can be changed again afterwards. Needs Admin Mode.',
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The service entry\'s id.' } }, required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can reinstate a service entry');
      const e = h.need('service_entries', input.id, 'Service entry');
      if (!e.is_cancelled) h.fail('not-cancelled', `"${e.description}" is not cancelled`, 'id');
      DB.setServiceEntryCancelled(input.id, false, false);
      return { id: input.id, entity: 'service_entries', message: 'Service entry reinstated', data: { outcome: 'reinstated' } };
    }
  });
})(window);
