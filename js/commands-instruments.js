/* commands-instruments.js — Instruments and instrument training: create, edit, retire-or-delete,
 * restore, and the training records that say who may run which instrument.
 *
 * The rules here used to live in iSave / iEditSave / retireInstrument / restoreInstrument and in
 * trainingSave / removeTraining in app.js, mixed with reading the dialog and showing toasts.
 * Message wording is kept exactly as the dialogs had it (minus the HTML escaping: messages here
 * are plain text, and whoever renders one escapes it).
 *
 * Part of the command layer; see js/commands.js for the contract every command follows.
 */
(function (global) {
  'use strict';

  const Commands = global.Commands;
  const DB = global.DB;

  const clean = (v) => String(v == null ? '' : v).trim();
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  /* ---------------- Instruments ---------------- */

  // Every editable column, in one place: the field an outside caller sends. instruments.create and
  // instruments.update both read this, so a field added later cannot be accepted by one and
  // forgotten by the other. The four booking constraints are read by the booking conflict check.
  const FIELDS = {
    name: { type: 'string', description: 'Instrument name, a single line. Required when adding an instrument; an edit cannot make it blank.' },
    kind: { type: 'string', description: 'Modality / Technique — a term from the facility\'s Modality list (for example Confocal, SEM, TEM), or blank. An instrument that already holds a value that is no longer on the list keeps it, but it cannot be newly chosen.' },
    status: { type: 'string', description: 'Operational status: Available, In-use, Maintenance or Down. A new instrument is Available unless told otherwise. An instrument that already holds some other status keeps it, but it cannot be newly chosen.' },
    location: { type: 'string', description: 'Where the instrument is, for example a room number. A single line.' },
    note: { type: 'string', description: 'Configuration notes, for example the laser lines. A single line.' },
    cost: { type: 'number', description: 'Price per billing unit. Cannot be negative. 0 means no charge.' },
    costUnit: { type: 'string', description: 'What the cost is charged per, a term from the facility\'s Billed per list (time, unit, weight, other, or one the facility added). "time" bills per hour of the booking; any other unit bills per amount typed in on the booking. Blank means time. An instrument that already holds a unit that is no longer on the list keeps it, but it cannot be newly chosen.' },
    minDurationMins: { type: 'number', description: 'Shortest booking allowed, in whole minutes. 0 = no minimum. Cannot be negative. When both a minimum and a maximum are set, the maximum cannot be shorter than the minimum.' },
    maxDurationMins: { type: 'number', description: 'Longest booking allowed, in whole minutes. 0 = no maximum. Cannot be negative. When both a minimum and a maximum are set, the maximum cannot be shorter than the minimum.' },
    minGapMins: { type: 'number', description: 'Minimum gap required before and after another booking on this instrument, in whole minutes. 0 = no minimum. Cannot be negative.' },
    minNoticeHours: { type: 'number', description: 'Minimum advance notice before a booking\'s start time, in hours. 0 = no minimum. Cannot be negative.' },
    supervisorIds: {
      type: 'array', items: { type: 'integer' }, uniqueItems: true,
      description: 'Ids of the facility staff who supervise this instrument. When sent, this REPLACES the whole list (an id left out is removed; send an empty list to remove everyone), so read the current supervisors first with the instruments.get lookup and send the full list you want; when omitted, supervisors are left as they are. Only facility staff who are not retired can be newly added; an existing supervisor who has since retired or is no longer facility staff may stay, but cannot be newly added.'
    }
  };

  // Stored row → the same shape a caller sends, so an edit can overlay "what was sent" on "what is
  // stored" and validate the whole record, not just the changed part.
  function fromRow(r) {
    return {
      name: r.name || '', kind: r.kind || '', status: r.status || 'Available', location: r.location || '', note: r.note || '',
      cost: Number(r.cost) || 0, costUnit: r.cost_unit || 'time',
      minDurationMins: Number(r.min_duration_mins) || 0, maxDurationMins: Number(r.max_duration_mins) || 0,
      minGapMins: Number(r.min_gap_mins) || 0, minNoticeHours: Number(r.min_notice_hours) || 0
    };
  }

  const MINUTE_FIELDS = [
    ['minDurationMins', 'Min Duration', 'min_duration_mins'],
    ['maxDurationMins', 'Max Duration', 'max_duration_mins'],
    ['minGapMins', 'Min Gap', 'min_gap_mins']
  ];

  // The checks both create and edit make. Returns the values ready to store. `current` is the
  // stored row on an edit, null on a create. The Edit dialog sends every field every time, so a
  // rule that an older record could already break (a negative price, a fraction of a minute, a
  // maximum below the minimum) is applied on an edit only when the value it concerns CHANGES from
  // what is stored — otherwise that record could not have even its location edited.
  function validate(v, h, current) {
    const name = h.line(v.name, 'name');
    if (!name) h.fail('required', 'Instrument name required', 'name');
    const cost = Number(v.cost) || 0;
    const minDuration = Number(v.minDurationMins) || 0;
    const maxDuration = Number(v.maxDurationMins) || 0;
    const minGap = Number(v.minGapMins) || 0;
    const minNotice = Number(v.minNoticeHours) || 0;
    // Same order as the dialog, so the same mistake is named first.
    const negative = (n, column) => n < 0 && !(current && n === (Number(current[column]) || 0));
    if (negative(cost, 'cost')) h.fail('negative', 'Cost cannot be negative', 'cost');
    if (negative(minDuration, 'min_duration_mins')) h.fail('negative', 'Min Duration cannot be negative', 'minDurationMins');
    if (negative(maxDuration, 'max_duration_mins')) h.fail('negative', 'Max Duration cannot be negative', 'maxDurationMins');
    if (negative(minGap, 'min_gap_mins')) h.fail('negative', 'Min Gap cannot be negative', 'minGapMins');
    if (negative(minNotice, 'min_notice_hours')) h.fail('negative', 'Min Notice cannot be negative', 'minNoticeHours');
    // Minutes are whole numbers (the form's step is 1). A fraction already stored is let through,
    // so a dialog that sends back what it was given can still save.
    MINUTE_FIELDS.forEach(([field, label, column]) => {
      const n = Number(v[field]) || 0;
      if (!Number.isInteger(n) && !(current && n === (Number(current[column]) || 0))) {
        h.fail('not-whole', `${label} must be a whole number of minutes`, field);
      }
    });
    // A maximum shorter than the minimum would make every booking on the instrument fail. Only
    // checked when one of the two actually CHANGES — the Edit dialog sends every field every
    // time, so "was it sent" cannot tell an edit of the location from an edit of the limits, and
    // an old instrument stored with such a pair must still be editable.
    const durationsChanged = !current
      || minDuration !== (Number(current.min_duration_mins) || 0)
      || maxDuration !== (Number(current.max_duration_mins) || 0);
    if (durationsChanged && minDuration && maxDuration && maxDuration < minDuration) {
      h.fail('max-below-min', 'Maximum duration cannot be shorter than the minimum duration', 'maxDurationMins');
    }

    // The status select offers CONST.INSTRUMENT_STATUS and nothing else; a stored value outside the
    // list is allowed to stay (ruling I1) rather than being rewritten to 'Available'.
    const status = (current && v.status === current.status)
      ? v.status
      : h.oneOf(v.status, global.CONST.INSTRUMENT_STATUS, { field: 'status', label: 'status', allowBlank: false });
    const kind = h.vocab('MODALITY', clean(v.kind), { field: 'kind', label: 'modality', current: current ? current.kind : null });
    // Only 'time' bills per hour; every other value bills per amount, so an unknown value would
    // silently change how bookings are priced. Blank means time, as in the dialog.
    const costUnit = h.vocab('UNIT', clean(v.costUnit), { field: 'costUnit', label: 'cost unit', current: current ? current.cost_unit : null }) || 'time';
    return {
      name, kind, status, location: h.line(v.location, 'location'), note: h.line(v.note, 'note'), cost, costUnit,
      minDuration, maxDuration, minGap, minNotice
    };
  }

  const currentSupervisors = (id) => DB.rows('SELECT person_id FROM instrument_staff WHERE instrument_id=?', [id]).map((r) => r.person_id);

  function writeSupervisors(id, ids) {
    DB.run('DELETE FROM instrument_staff WHERE instrument_id=?', [id]);
    ids.forEach((pid) => DB.run('INSERT OR IGNORE INTO instrument_staff (instrument_id, person_id) VALUES (?,?)', [id, pid]));
  }

  Commands.define({
    name: 'instruments.create',
    title: 'Add Instrument',
    description: 'Register a new core instrument with its price, booking constraints and supervising staff. Returns the new instrument\'s id. If an instrument with the same name already exists, it asks for confirmation before adding a second one. Per-tier rate overrides cannot be set here; add them afterwards with instruments.update. Needs Admin Mode.',
    input: { type: 'object', properties: FIELDS, required: ['name'] },
    run(input, h) {
      h.admin('Only Admin Mode can add an instrument');
      const defaults = { kind: '', status: 'Available', location: '', note: '', cost: 0, costUnit: 'time', minDurationMins: 0, maxDurationMins: 0, minGapMins: 0, minNoticeHours: 0 };
      const v = validate(Object.assign(defaults, input), h, null);
      // Every refusal first, then the question: a person is never asked about a namesake and then
      // told no.
      const supervisors = input.supervisorIds || [];
      h.assignable('people', supervisors, { field: 'supervisorIds', label: 'Person', staff: true, current: [] });
      h.distinctName('instruments', 'name', v.name, { label: 'instrument' });
      DB.run('INSERT INTO instruments (name, kind, status, location, note, cost, cost_unit, min_duration_mins, max_duration_mins, min_gap_mins, min_notice_hours) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [v.name, v.kind, v.status, v.location, v.note, v.cost, v.costUnit, v.minDuration, v.maxDuration, v.minGap, v.minNotice]);
      const id = h.lastId();
      supervisors.forEach((pid) => DB.run('INSERT OR IGNORE INTO instrument_staff (instrument_id, person_id) VALUES (?,?)', [id, pid]));
      return { id, entity: 'instruments', message: 'Instrument added' };
    }
  });

  Commands.define({
    name: 'instruments.update',
    title: 'Edit Instrument',
    description: 'Change an existing instrument. Send the id and only the fields that change; everything else is left as it is. A list of supervisorIds replaces the whole supervisor list, so read the current supervisors first with the instruments.get lookup and send the full list you want. tierRates sets per-tier price overrides: each entry is a pricing-tier id (the instruments.get lookup returns them) and a rate, and a rate of null removes that tier\'s override so the tier pays the normal cost; tiers you do not mention are untouched. Past bookings keep the price they were saved with. Needs Admin Mode.',
    input: {
      type: 'object',
      properties: Object.assign({ id: { type: 'integer', description: 'The instrument\'s id.' } }, FIELDS, {
        tierRates: {
          type: 'array',
          description: 'Per-tier rate overrides. Each entry names a pricing tier and the rate that tier pays for this instrument (0 is a real override: free). A rate of null removes the override. Only the tiers listed change.',
          items: {
            type: 'object',
            properties: {
              tierId: { type: 'integer', description: 'The pricing tier\'s id.' },
              rate: { type: ['number', 'null'], description: 'Rate for this tier, or null to remove its override. Cannot be negative.' }
            },
            required: ['tierId', 'rate'],
            additionalProperties: false
          }
        }
      }),
      required: ['id']
    },
    run(input, h) {
      h.admin('Only Admin Mode can edit an instrument');
      const before = h.need('instruments', input.id, 'Instrument');
      const id = input.id;
      const patch = Object.assign({}, input);
      delete patch.id; delete patch.supervisorIds; delete patch.tierRates;
      const v = validate(Object.assign(fromRow(before), patch), h, before);
      // Every refusal comes before the one question (the namesake): the supervisors are checked
      // here, not after it, so a person is never asked and then told no.
      const supervisorIds = input.supervisorIds;
      if (supervisorIds) h.assignable('people', supervisorIds, { field: 'supervisorIds', label: 'Person', staff: true, current: currentSupervisors(id) });

      const tierRates = input.tierRates || [];
      if (tierRates.length) {
        // (Per-tier rates are a billing decision, ruling I3; since A1 the whole edit needs Admin
        // Mode, checked at the top of this handler.)
        const have = new Set(DB.listInstrumentTierRates(id).map((r) => r.tier_id));
        const seen = new Set();
        tierRates.forEach((t, i) => {
          const field = `tierRates[${i}]`;
          const tier = h.need('pricing_tiers', t.tierId, 'Pricing tier', `${field}.tierId`);
          if (seen.has(t.tierId)) h.fail('duplicate', `Pricing tier ${t.tierId} is listed twice`, `${field}.tierId`);
          seen.add(t.tierId);
          if (t.rate != null && t.rate < 0) h.fail('negative', 'Tier Rate cannot be negative', `${field}.rate`);
          // The form lists only tiers that are not retired, plus ones this instrument already has an override for.
          if (tier.is_retired && t.rate != null && !have.has(t.tierId)) {
            h.fail('retired', `${tier.name} is retired and cannot be given a new rate override`, `${field}.tierId`);
          }
        });
      }

      const sameName = Commands.fold(v.name) === Commands.fold(before.name || '');
      if (!sameName) h.distinctName('instruments', 'name', v.name, { label: 'instrument', exceptId: id });

      DB.run('UPDATE instruments SET name=?, kind=?, status=?, location=?, note=?, cost=?, cost_unit=?, min_duration_mins=?, max_duration_mins=?, min_gap_mins=?, min_notice_hours=? WHERE id=?',
        [v.name, v.kind, v.status, v.location, v.note, v.cost, v.costUnit, v.minDuration, v.maxDuration, v.minGap, v.minNotice, id]);
      if (supervisorIds) writeSupervisors(id, supervisorIds);
      tierRates.forEach((t) => {
        if (t.rate == null) DB.deleteInstrumentTierRate(id, t.tierId);
        else DB.setInstrumentTierRate(id, t.tierId, t.rate);
      });
      return { id, entity: 'instruments', message: 'Instrument updated' };
    }
  });

  Commands.define({
    name: 'instruments.retire',
    title: 'Retire or Delete Instrument',
    description: 'Take an instrument out of use. An instrument that appears anywhere in the facility\'s history (a project, a milestone, a booking, a service entry, a training record) is RETIRED: every record stays exactly as it is, billing line items included, it is labelled "(Retired)" and stops being offered for new bookings, and instruments.restore undoes it. Only an instrument nothing refers to — a typo or a duplicate — is deleted permanently, together with its supervisors and per-tier rates. Both outcomes need a person\'s confirmation; the result says which happened. Needs Admin Mode.',
    destructive: true,
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The instrument\'s id.' } }, required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can retire or delete an instrument');
      const i = h.need('instruments', input.id, 'Instrument');
      const id = input.id;
      if (i.is_retired) h.fail('already-retired', `${i.name} is already retired`, 'id');
      const refs = DB.countInstrumentRefs(id);

      if (!refs.total) {
        const held = (sql) => (DB.row(sql, [id]) || {}).n || 0;
        const supervisors = held('SELECT COUNT(*) AS n FROM instrument_staff WHERE instrument_id = ?');
        const rates = held('SELECT COUNT(*) AS n FROM instrument_tier_rates WHERE instrument_id = ?');
        const goes = [];
        if (supervisors) goes.push(plural(supervisors, 'supervisor'));
        if (rates) goes.push(plural(rates, 'per-tier rate'));
        h.confirm('delete', {
          title: 'Delete Instrument',
          message: `"${i.name}" isn't assigned to any project, milestone, booking or training record, so there's no history to keep.${goes.length ? ' Deleting it also removes its ' + goes.join(' and ') + '.' : ''} Delete permanently?`,
          confirmText: 'Delete', danger: true
        });
        // moved from app.js retireInstrument
        // instrument_staff and instrument_tier_rates aren't counted in countInstrumentRefs
        // (supervision and per-tier rates are current configuration, not history), so an instrument
        // with no real references can still have either. Cascade would catch them too, but every
        // delete path here removes child rows explicitly (CLAUDE.md, "Cascading deletes").
        DB.run('DELETE FROM instrument_staff WHERE instrument_id=?', [id]);
        DB.run('DELETE FROM instrument_tier_rates WHERE instrument_id=?', [id]);
        DB.run('UPDATE service_entries SET instrument_id=NULL WHERE instrument_id=?', [id]);
        DB.run('DELETE FROM person_instrument_training WHERE instrument_id=?', [id]);
        DB.run('DELETE FROM instruments WHERE id=?', [id]);
        return { id, entity: 'instruments', message: 'Instrument deleted', data: { outcome: 'deleted' } };
      }

      const where = [];
      if (refs.projects) where.push('assigned to ' + plural(refs.projects, 'project'));
      if (refs.milestones) where.push('used by ' + plural(refs.milestones, 'milestone'));
      if (refs.bookings) where.push('booked on ' + plural(refs.bookings, 'booking'));
      if (refs.entries) where.push('attributed on ' + refs.entries + ' service ' + (refs.entries === 1 ? 'entry' : 'entries'));
      if (refs.training) where.push('on ' + plural(refs.training, 'training record'));

      h.confirm('retire', {
        title: 'Retire Instrument',
        message: `"${i.name}" is ${where.join(', ')}. Those records are history and are kept exactly as they are, billing line items included — retiring only labels it "(Retired)" and stops it being offered for new bookings. Nothing is deleted, and you can restore it at any time.`,
        confirmText: 'Retire'
      });
      DB.setRetired('instruments', id, true);
      return { id, entity: 'instruments', message: `${i.name} retired`, data: { outcome: 'retired' } };
    }
  });

  Commands.define({
    name: 'instruments.restore',
    title: 'Restore Instrument',
    description: 'Undo a retirement: the instrument is offered for new bookings again and loses the "(Retired)" label. Its history was never changed, so nothing else moves. Refused if the instrument is not retired. Needs Admin Mode.',
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The instrument\'s id.' } }, required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can restore an instrument');
      const i = h.need('instruments', input.id, 'Instrument');
      if (!i.is_retired) h.fail('not-retired', `${i.name} is not retired`, 'id');
      DB.setRetired('instruments', input.id, false);
      return { id: input.id, entity: 'instruments', message: `${i.name} restored`, data: { outcome: 'restored' } };
    }
  });

  /* ---------------- Instrument training ---------------- */

  const TRAINING_FIELDS = {
    instrumentId: { type: 'integer', description: 'The instrument the person was trained on. Required when adding a record; must not be retired (unless the record already points at it).' },
    level: { type: 'string', description: 'Training level: Regular (may run the instrument unsupervised) or Super User (may also train and supervise others). Defaults to Regular on a new record.' },
    trainedOn: { type: 'string', format: 'date', description: 'The day the training happened, YYYY-MM-DD. Optional on a new record, where it defaults to today; it cannot be made blank, although an older record that has none can keep it.' },
    trainerId: { type: ['integer', 'null'], description: 'Id of the person who gave the training, or null for none. Cannot be the person being trained, and must not be retired (unless already recorded).' },
    expiresOn: { type: ['string', 'null'], format: 'date', description: 'The day the training lapses, YYYY-MM-DD, or blank / null if it does not expire. Cannot be before trainedOn (an older record that already has it that way can keep it until one of the two dates changes).' },
    note: { type: 'string', description: 'A one-line note.' }
  };

  // Stored row → the shape a caller sends, so an edit can overlay what was sent on what is stored.
  function trainingFromRow(r) {
    return {
      instrumentId: r.instrument_id, level: r.level || '', trainedOn: r.trained_on || '', trainerId: r.trainer_id == null ? null : r.trainer_id,
      expiresOn: r.expires_on || '', note: r.note || ''
    };
  }

  // The checks create and edit share. `cur` is the stored record on an edit, null on a create;
  // `personId` is the trainee either way.
  function validateTraining(v, h, personId, cur) {
    if (!v.instrumentId) h.fail('required', 'Choose an instrument', 'instrumentId');
    const instrument = h.assignableOne('instruments', v.instrumentId, { field: 'instrumentId', label: 'Instrument', current: cur ? cur.instrument_id : null });
    const level = cur && v.level === cur.level
      ? v.level
      : h.oneOf(v.level, global.CONST.TRAINING_LEVELS, { field: 'level', label: 'level', allowBlank: false });
    const trainedOn = clean(v.trainedOn);
    const expiresOn = clean(v.expiresOn);
    // The Edit dialog sends both dates back every time, so the two date rules judge what CHANGED
    // from what is stored, not what was sent: an old record with no training day, or with an
    // expiry before it, must stay editable (its note, its trainer) until one of the dates moves.
    const trainedChanged = !cur || trainedOn !== clean(cur.trained_on);
    const expiresChanged = !cur || expiresOn !== clean(cur.expires_on);
    if (!trainedOn && trainedChanged) h.fail('required', 'Training date required', 'trainedOn');
    // Both are real calendar days of the form YYYY-MM-DD, so a plain string comparison is a date
    // comparison. The error names the date that changed: moving only the training date past a
    // stored expiry is a problem with the training date.
    if ((trainedChanged || expiresChanged) && expiresOn && expiresOn < trainedOn) {
      h.fail('expiry-before-training', 'Expiry cannot be before the training date', trainedChanged && !expiresChanged ? 'trainedOn' : 'expiresOn');
    }
    const trainerId = v.trainerId == null ? null : v.trainerId;
    // Only a trainer being chosen is checked: a legacy record whose trainer is the trainee can still
    // have its note edited, because the trainer is then not being changed.
    if (trainerId != null && trainerId === personId && !(cur && trainerId === cur.trainer_id)) {
      h.fail('self-trainer', 'A person cannot be their own trainer', 'trainerId');
    }
    h.assignableOne('people', trainerId, { field: 'trainerId', label: 'Person', current: cur && cur.trainer_id != null ? cur.trainer_id : null });
    return { instrumentId: instrument.id, level, trainedOn, trainerId, expiresOn, note: h.line(v.note, 'note') };
  }

  Commands.define({
    name: 'training.create',
    title: 'Add Training Record',
    description: 'Record that a person was trained on an instrument: the level, the day, who trained them and when it expires. The person (personId) and the instrument (instrumentId) are required. Returns the new record\'s id. The person and the instrument must not be retired, the trainer must be someone other than the trainee, and the expiry cannot be before the training day. A person can have several records for one instrument. Needs Admin Mode.',
    input: {
      type: 'object',
      properties: Object.assign({ personId: { type: 'integer', description: 'The person who was trained (the trainee).' } }, TRAINING_FIELDS),
      required: ['personId']
    },
    run(input, h) {
      h.admin('Only Admin Mode can add a training record');
      const person = h.assignableOne('people', input.personId, { field: 'personId', label: 'Person', current: null });
      const defaults = { level: 'Regular', trainedOn: h.today(), trainerId: null, expiresOn: '', note: '' };
      const v = validateTraining(Object.assign(defaults, input), h, input.personId, null);
      DB.run('INSERT INTO person_instrument_training (person_id, instrument_id, level, trained_on, trainer_id, expires_on, note) VALUES (?,?,?,?,?,?,?)',
        [person.id, v.instrumentId, v.level, v.trainedOn, v.trainerId, v.expiresOn, v.note]);
      return { id: h.lastId(), entity: 'person_instrument_training', message: 'Training record saved' };
    }
  });

  Commands.define({
    name: 'training.update',
    title: 'Edit Training Record',
    description: 'Change an existing training record. Send the id and only the fields that change; everything else is left as it is. The person who was trained cannot be changed — delete the record and add a new one instead. Needs Admin Mode.',
    input: {
      type: 'object',
      properties: Object.assign({ id: { type: 'integer', description: 'The training record\'s id.' } }, TRAINING_FIELDS),
      required: ['id']
    },
    run(input, h) {
      h.admin('Only Admin Mode can edit a training record');
      const cur = h.need('person_instrument_training', input.id, 'Training record');
      const patch = Object.assign({}, input);
      delete patch.id;
      const v = validateTraining(Object.assign(trainingFromRow(cur), patch), h, cur.person_id, cur);
      // A date that did not change is written back exactly as it is stored (a NULL stays NULL).
      const keep = (now, stored) => (clean(now) === clean(stored) ? stored : now);
      DB.run('UPDATE person_instrument_training SET instrument_id=?, level=?, trained_on=?, trainer_id=?, expires_on=?, note=? WHERE id=?',
        [v.instrumentId, v.level, keep(v.trainedOn, cur.trained_on), v.trainerId, keep(v.expiresOn, cur.expires_on), v.note, input.id]);
      return { id: input.id, entity: 'person_instrument_training', message: 'Training record saved' };
    }
  });

  Commands.define({
    name: 'training.delete',
    title: 'Remove Training Record',
    description: 'Permanently remove one training record. It cannot be undone, so it needs a person\'s confirmation. Nothing else refers to a training record. The result says data.outcome "deleted". Needs Admin Mode.',
    destructive: true,
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The training record\'s id.' } }, required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can remove a training record');
      const rec = h.need('person_instrument_training', input.id, 'Training record');
      const inst = DB.row('SELECT name FROM instruments WHERE id=?', [rec.instrument_id]);
      h.confirm('delete', {
        title: 'Remove Training Record',
        message: `Remove the ${rec.level} training record on "${inst ? inst.name : ''}"? This cannot be undone.`,
        confirmText: 'Remove', danger: true
      });
      DB.run('DELETE FROM person_instrument_training WHERE id=?', [input.id]);
      return { id: input.id, entity: 'person_instrument_training', message: 'Training record removed', data: { outcome: 'deleted' } };
    }
  });
})(window);
