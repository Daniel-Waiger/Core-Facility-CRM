/* commands-queries.js — Read-only lookups: find records by name, list bookings in a date range, see what an instrument has booked, summarise a project, learn which values a field accepts.
 *
 * Part of the command layer; see js/commands.js for the contract every command follows.
 *
 * Every command here is readOnly: run() rolls back whatever it does and writes no change_log row, and
 * nothing below issues anything but SELECT. They exist so a caller that can only send ids to the
 * write commands (an AI assistant) can first turn "the confocal" and "Dana" into ids, see what is
 * already booked, and learn which values a field accepts.
 *
 * Safe to hand to an outside caller, by construction:
 *   - no SQL (or any fragment of it) is ever taken from input; every value is a bound parameter.
 *     Text matching (names, labs, statuses) is done in JavaScript with Commands.fold on both sides,
 *     because SQLite's LOWER() and LIKE only fold A-Z: 'Émilie' must be found by 'ÉMILIE';
 *   - every list is bounded: `limit` defaults to 50 and is capped at 200 by the schema, `offset`
 *     reaches the rows after that, and the result says { items, total, truncated, offset };
 *   - date ranges are capped (62 days for an instrument schedule, 366 for a booking list).
 *
 * Money: nothing here prices anything. A project's cost summary only ADDS UP stored totals under
 * the Project Costs rule (CLAUDE.md, "Reports: aggregation lives in one place"): a booking or
 * service entry counts unless it is cancelled AND its charge was waived.
 *
 * Names: every record that has a name is returned as { id, name, displayName, isRetired } — `name`
 * is exactly what is stored, `displayName` is UI.retiredName(name, isRetired) for showing to a
 * person, `isRetired` is for reasoning.
 *
 * Data-model traps (CLAUDE.md): attendees / instruments / staff always come from their join tables,
 * never from the meetings.attendees display string; meetings.project_id is nullable, so projects
 * are LEFT JOINed and a project-less booking is never dropped; a staff line with a blank start_time
 * is the WHOLE booking window and is reported as window: null.
 */
(function (global) {
  'use strict';

  const Commands = global.Commands;
  const DB = global.DB;
  const UI = global.UI;

  const DEFAULT_LIMIT = 50;
  const MAX_LIMIT = 200;
  const SECTION_CAP = 100;
  const MAX_SCHEDULE_DAYS = 62;
  const MAX_BOOKING_LIST_DAYS = 366;

  const LIMIT = { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `How many results to return at most (default ${DEFAULT_LIMIT}, never more than ${MAX_LIMIT}).` };
  const OFFSET = { type: 'integer', minimum: 0, description: 'How many results to skip, to reach the next page: send the previous result\'s offset plus the number of items it returned. Default 0.' };
  const DATE = (what) => ({ type: 'string', format: 'date', minLength: 1, description: what });
  const OPT_DATE = (what) => ({ type: ['string', 'null'], format: 'date', description: what + ' Blank or null means no limit.' });
  const PAGING = ' The result says total (how many match), truncated (true when more remain after this page) and offset.';

  /* ---------------- helpers ---------------- */

  const lim = (input) => (input.limit == null ? DEFAULT_LIMIT : input.limit);
  const off = (input) => (input.offset == null ? 0 : input.offset);
  const fold = (v) => Commands.fold(v);

  // Days from a to b (both 'YYYY-MM-DD'), by calendar arithmetic only — no local-time Date, no
  // toISOString (CLAUDE.md, "Dates are local calendar days").
  function dayNumber(s) {
    const [y, m, d] = s.split('-').map(Number);
    return Math.round(Date.UTC(y, m - 1, d) / 86400000);
  }

  // from/to must be in order, and (when maxDays is given) no more than maxDays calendar days
  // counting both ends.
  function checkRange(h, from, to, maxDays) {
    if (from && to && from > to) h.fail('invalid-range', 'from must not be after to', 'from');
    if (maxDays && from && to && dayNumber(to) - dayNumber(from) + 1 > maxDays) {
      h.fail('range-too-long', `The range may cover at most ${maxDays} days. Ask for a shorter range, or several.`, 'to');
    }
  }

  const ref = (id, name, retired) => ({ id, name: name == null ? '' : name, displayName: UI.retiredName(name, retired), isRetired: !!retired });
  // A reference to a record that may no longer exist (a plain id column with no foreign key): the
  // joined name is NULL only when the row is gone, and then the answer is { id, missing: true } —
  // never a nameless record that looks real.
  const link = (id, name, retired) => (id == null ? null : (name == null ? { id, missing: true } : ref(id, name, retired)));
  const bool = (v) => !!v;

  // The Project Costs rule: counts unless cancelled AND the charge was waived.
  const counts = (r) => !(r.is_cancelled && !r.billing_retained);

  const inList = (ids) => ids.map(() => '?').join(',');

  // Counted, paged SQL list. `from` is everything after the column list, `where` starts with WHERE.
  function page(q, input, map) {
    const limit = lim(input); const offset = off(input);
    const total = DB.row(`SELECT COUNT(*) AS c ${q.from} ${q.where}`, q.params).c;
    const found = DB.rows(`${q.select} ${q.from} ${q.where} ORDER BY ${q.order} LIMIT ? OFFSET ?`, q.params.concat([limit, offset]));
    return { items: found.map(map), total, truncated: offset + found.length < total, offset };
  }
  // The same result shape for rows already filtered in JavaScript (text matching).
  function pageJs(list, input, map) {
    const offset = off(input);
    const items = list.slice(offset, offset + lim(input));
    return { items: items.map(map), total: list.length, truncated: offset + items.length < list.length, offset };
  }
  // A capped section of a detail view.
  function section(q, map, h, sortBy) {
    const total = DB.row(`SELECT COUNT(*) AS c ${q.from} ${q.where}`, q.params).c;
    // Sorted by a name: while contacts are hidden the whole set is read and sorted by what is shown BEFORE the cap, because the cap would
    // otherwise keep the rows whose stored names rank first (see byShown).
    const hide = !!(h && sortBy && h.ctx.contactsHidden);
    let found = DB.rows(`${q.select} ${q.from} ${q.where} ORDER BY ${q.order}${hide ? '' : ` LIMIT ${SECTION_CAP}`}`, q.params);
    if (hide) found = byShown(h, found, sortBy.key, sortBy.id).slice(0, SECTION_CAP);
    return { items: found.map(map), total, truncated: total > found.length };
  }
  // Does this text appear in any of these values? Compared folded on both sides.
  // Compared folded on both sides. A query that has no "_" of its own is also compared with the
  // "_" the cleaner stores where a hidden character was taken out of the stored value, so text
  // pasted from a right-to-left document (whose direction controls a lookup drops) still finds
  // the name it was stored under; a query that has one is matched literally ("und_" is not "und").
  // While the assistant's contacts are hidden it is the text the assistant could READ that is searched (h.shown: every contact
  // value in it already replaced), never the stored text, so a search cannot find a number in a field that shows "[hidden]".
  const matcher = (query, h) => {
    const q = fold(query);
    if (!q) return () => true;
    const loose = !q.includes('_');
    return (...vals) => vals.some((v) => { const f = fold(h.shown(v)); return f.includes(q) || (loose && f.includes('_') && f.replace(/_+/g, '').includes(q)); });
  };
  // The same for a comparison of a stored text with a text asked for: the stored text as it reads to the assistant.
  const same = (a, b, h) => fold(h.shown(a)) === fold(b);

  /* The order of a list that is sorted by a NAME or a CODE. The database sorts by the stored text, and while the assistant's contacts are hidden
     that text can hold a contact value that reads "[hidden]" to it: two records whose names differ only inside such a value would come back in
     the order of the value, which tells the assistant how a hidden value ranks. So, for an assistant whose contacts are hidden (and only then:
     for everyone else the database's own order stands, untouched), a list is sorted by the text the assistant is SHOWN (capitals folded, then exactly),
     then by what else the row shows (`more(row)`), then by id, and by the place the row held only where the whole shown row is identical, so the
     order depends on nothing it cannot read. `key(row)` is the text(s) the row is sorted by, `id(row)` its id, `more(row)` its other shown values. */
  // The one definition is in the core (h.byShown): the booking-conflict and refusal wordings and the lists use it too.
  const byShown = (h, rows, key, id, more) => h.byShown(rows, key, id, more);
  // A record id given as a filter must exist: asking for the bookings of a person that is not there is a mistake to be told of, not an empty
  // answer (the same for every lookup, and for an assistant whose contacts are hidden: an id is not a contact value, so the answer says nothing a
  // caller could not learn from the id's own lookup).
  function needIds(h, checks) {
    checks.forEach(([table, id, label, field]) => { if (id != null) h.need(table, id, label, field); });
  }

  /* Joined name lists for a set of bookings, from the join tables. LEFT JOINs: a line whose
     person or instrument no longer exists is reported as missing, not dropped. */
  function bookingPeople(ids, h) {
    const out = new Map(ids.map((id) => [id, []]));
    if (!ids.length) return out;
    byShown(h, DB.rows(`SELECT mp.meeting_id, mp.person_id, p.name, p.is_retired FROM meeting_people mp LEFT JOIN people p ON p.id = mp.person_id
             WHERE mp.meeting_id IN (${inList(ids)}) ORDER BY p.name COLLATE NOCASE, mp.person_id`, ids), (r) => r.name, (r) => r.person_id)
      .forEach((r) => out.get(r.meeting_id).push(link(r.person_id, r.name, r.is_retired)));
    return out;
  }
  function bookingInstruments(ids, h) {
    const out = new Map(ids.map((id) => [id, []]));
    if (!ids.length) return out;
    byShown(h, DB.rows(`SELECT mi.meeting_id, mi.instrument_id, mi.amount, mi.line_cost, i.name, i.is_retired, i.cost_unit FROM meeting_instruments mi LEFT JOIN instruments i ON i.id = mi.instrument_id
             WHERE mi.meeting_id IN (${inList(ids)}) ORDER BY i.name COLLATE NOCASE, mi.instrument_id`, ids), (r) => r.name, (r) => r.instrument_id)
      .forEach((r) => out.get(r.meeting_id).push(Object.assign(link(r.instrument_id, r.name, r.is_retired), { costUnit: r.cost_unit || '', amount: Number(r.amount) || 0, lineCost: Number(r.line_cost) || 0 })));
    return out;
  }
  function bookingStaff(ids, h) {
    const out = new Map(ids.map((id) => [id, []]));
    if (!ids.length) return out;
    byShown(h, DB.rows(`SELECT ms.meeting_id, ms.person_id, ms.start_time, ms.end_time, ms.line_cost, p.name, p.is_retired FROM meeting_staff ms LEFT JOIN people p ON p.id = ms.person_id
             WHERE ms.meeting_id IN (${inList(ids)}) ORDER BY p.name COLLATE NOCASE, ms.person_id`, ids), (r) => r.name, (r) => r.person_id)
      .forEach((r) => {
        // A blank start means the staff member is billed for the whole booking window — not zero.
        const whole = !r.start_time;
        out.get(r.meeting_id).push(Object.assign(link(r.person_id, r.name, r.is_retired), {
          window: whole ? null : { start: r.start_time, end: r.end_time || '' },
          lineCost: Number(r.line_cost) || 0
        }));
      });
    return out;
  }

  const BOOKING_SELECT = `SELECT m.*, p.code AS project_code, p.title AS project_title`;
  const BOOKING_FROM = `FROM meetings m LEFT JOIN projects p ON p.id = m.project_id`;

  function projectRef(r) {
    if (r.project_id == null) return null;
    if (r.project_code == null && r.project_title == null) return { id: r.project_id, missing: true };
    return { id: r.project_id, code: r.project_code == null ? '' : r.project_code, title: r.project_title == null ? '' : r.project_title };
  }
  const slim = (x) => (x && x.missing ? x : x && { id: x.id, name: x.name, displayName: x.displayName, isRetired: x.isRetired });

  function bookingSummary(r, ppl, ins, stf) {
    return {
      id: r.id, title: r.title, date: r.date || '', start: r.start_time || '', end: r.end_time || '',
      project: projectRef(r), category: r.category || '',
      attendees: ppl.get(r.id), instruments: ins.get(r.id).map(slim), staff: stf.get(r.id).map(slim),
      total: Number(r.total_cost) || 0, isCancelled: bool(r.is_cancelled), billingRetained: bool(r.billing_retained),
      countsTowardCosts: counts(r)
    };
  }

  // A lookup's message is for a person at the app and for an assistant allowed contact details. While contacts are hidden the core
  // replaces it with one fixed sentence (sentenceOf in commands.js): a count written into text that is hidden by value is an oracle,
  // so the counts are in `data`, and a number is never to be written into any other text of a lookup's data either (see
  // test/unit/commands-data-minimisation-steered.test.js).
  // `word` is the singular; a noun that does not just add an "s" is given as [singular, plural].
  const pluralMsg = (n, total, word) => {
    const [one, many] = Array.isArray(word) ? word : [word, word + 's'];
    return `${n} ${n === 1 ? one : many}${total > n ? ` shown of ${total}` : ''}`;
  };
  const listResult = (res, word) => ({ message: pluralMsg(res.items.length, res.total, word), data: res });

  /* ================================================================ people */

  Commands.define({
    name: 'people.find',
    title: 'Find People',
    description: 'Look up people by name or lab, to turn a name someone said ("Dana", "the postdoc from the Levi lab") into an id. A name does not identify a person — two people can share one — so each result carries the lab and the identifiers (email, mobile, workId, orcid, otherId) that tell them apart. Contact details are private: unless the person has allowed the assistant to see them in the app\'s Settings, each of those five fields reads "[hidden]" when the person has one and is empty when they do not, and they cannot be searched, so searching by an email, phone number, ID or ORCID iD finds nobody; tell the person it is hidden rather than guessing it. When the person has allowed them, they are shown and a search by them works: it finds the text anywhere in the name, lab, email, work ID or other ID, a mobile number by its digits, and an ORCID iD by its 16 characters or any part of them, with or without dashes or the https://orcid.org/ address. Matching ignores upper/lower case and accents (so "emilie" finds "Émilie") and finds the text anywhere in the name or lab. An empty result means nobody matches that text: try a shorter piece of the name before concluding the person is not registered. Retired people are left out unless includeRetired is true. The id identifies the person in bookings.create, bookings.update, projects.create, projects.addMember, training.create and serviceEntries.create; only staff members (isStaff) can be billable staff on a booking, and their hourly rate is shown. If two results share a name, ask which one is meant.' + PAGING,
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: 'Text to look for in the name or lab. (Only when the person has allowed contact details: also the email, work ID, other ID, an ORCID iD, or digits of a mobile number.) Leave out to list everyone.' },
        organization: { type: 'string', maxLength: 200, description: 'Only people whose lab / group is exactly this (ignoring case and accents). Use lists.get with name "labs" to see the labs.' },
        staffOnly: { type: 'boolean', description: 'True to list only facility staff.' },
        includeRetired: { type: 'boolean', description: 'True to include retired people. Default false.' },
        limit: LIMIT, offset: OFFSET
      }
    },
    run(input, h) {
      // Contact details are matched only when the caller may see them: a search that found a person by
      // an email would confirm the email even if the result then hid it (owner's ruling D1).
      const contacts = !h.ctx.contactsHidden;
      const where = ['1=1'];
      if (input.staffOnly) where.push('p.is_staff = 1');
      if (!input.includeRetired) where.push('COALESCE(p.is_retired,0) = 0');
      const has = matcher(input.query, h);
      const queryOrcid = Commands.normalizeOrcid(input.query);
      // The same ORCID search the People screen has: any part of the 16 characters, with or without dashes.
      const queryOrcidPart = String(input.query || '').trim().toLowerCase().replace(/-/g, '');
      const queryDigits = /[a-z@]/i.test(String(input.query || '')) ? '' : String(input.query || '').replace(/\D+/g, '');
      const list = byShown(h, DB.rows(`SELECT p.* FROM people p WHERE ${where.join(' AND ')} ORDER BY p.name COLLATE NOCASE, p.id`), (p) => p.name, (p) => p.id)
        // A mobile number is matched on its digits alone, so "050-123 4567" finds "0501234567".
        .filter((p) => has(p.name, p.organization) || (contacts && (has(p.email, p.work_id, p.other_id) || (p.orcid && ((queryOrcid && p.orcid === queryOrcid) || (queryOrcidPart && p.orcid.replace(/-/g, '').toLowerCase().includes(queryOrcidPart)))) || (queryDigits.length >= 4 && String(p.mobile || '').replace(/\D+/g, '').includes(queryDigits)))))
        .filter((p) => input.organization == null || !fold(input.organization) || same(p.organization, input.organization, h));
      return listResult(pageJs(list, input, (p) => Object.assign(ref(p.id, p.name, p.is_retired), {
        type: p.type || '', organization: p.organization || '', department: p.department || '', email: p.email || '',
        mobile: p.mobile || '', workId: p.work_id || '', orcid: p.orcid || '', otherId: p.other_id || '',
        isStaff: bool(p.is_staff), rate: p.is_staff ? (Number(p.rate) || 0) : null
      })), ['person', 'people']);
    }
  });

  Commands.define({
    name: 'people.get',
    title: 'Get Person',
    // The status of a training record is a word the code works out (valid, expired, pending), never a stored text: it is not hidden by value.
    assistantFixed: { 'training.status': ['valid', 'pending', 'expired'] }, // the three words DB.trainingStatusOn answers with
    description: 'Everything about one person, by the id from people.find: their details (email, mobile, workId, orcid and otherId read "[hidden]" when the person has one, unless the person has allowed the assistant to see contact details in the app\'s Settings), the projects they are on (and whether they are the PI), which instruments they are trained on and whether each training is valid today, and how many bookings they attended or staffed. Use it to check a person is trained on an instrument before booking it for them. Works for retired people too, flagged as retired.',
    readOnly: true,
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The person\'s id, from people.find.' } }, required: ['id'] },
    run(input, h) {
      const p = h.need('people', input.id, 'Person');
      const today = h.today();
      const projects = byShown(h, DB.rows(
        `SELECT pr.id, pr.code, pr.title, pr.status, pr.is_archived, pr.pi_id, pp.role
         FROM project_people pp JOIN projects pr ON pr.id = pp.project_id WHERE pp.person_id = ?
         UNION
         SELECT pr.id, pr.code, pr.title, pr.status, pr.is_archived, pr.pi_id, '' AS role FROM projects pr
         WHERE pr.pi_id = ? AND pr.id NOT IN (SELECT project_id FROM project_people WHERE person_id = ?)
         ORDER BY 2`, [p.id, p.id, p.id]), (r) => r.code, (r) => r.id)
        .map((r) => ({ id: r.id, code: r.code, title: r.title, status: r.status, isArchived: bool(r.is_archived), role: r.role || '', isPi: r.pi_id === p.id }));
      const training = DB.listPersonTraining(p.id).map((t) => ({
        id: t.id, instrument: link(t.instrument_id, t.instrument_name, t.instrument_retired), level: t.level || '',
        trainedOn: t.trained_on || '', expiresOn: t.expires_on || '',
        trainer: link(t.trainer_id, t.trainer_name, t.trainer_retired), note: t.note || '',
        status: DB.trainingStatusOn(t, today), isValidToday: DB.trainingActiveOn(t, today)
      }));
      const n = (sql) => DB.row(sql, [p.id]).c;
      const bookings = {
        attended: n('SELECT COUNT(*) AS c FROM meeting_people mp JOIN meetings m ON m.id = mp.meeting_id WHERE mp.person_id=? AND m.is_cancelled=0'),
        attendedCancelled: n('SELECT COUNT(*) AS c FROM meeting_people mp JOIN meetings m ON m.id = mp.meeting_id WHERE mp.person_id=? AND m.is_cancelled=1'),
        staffed: n('SELECT COUNT(*) AS c FROM meeting_staff ms JOIN meetings m ON m.id = ms.meeting_id WHERE ms.person_id=? AND m.is_cancelled=0'),
        staffedCancelled: n('SELECT COUNT(*) AS c FROM meeting_staff ms JOIN meetings m ON m.id = ms.meeting_id WHERE ms.person_id=? AND m.is_cancelled=1')
      };
      const person = Object.assign(ref(p.id, p.name, p.is_retired), {
        type: p.type || '', organization: p.organization || '', department: p.department || '', email: p.email || '',
        mobile: p.mobile || '', workId: p.work_id || '', orcid: p.orcid || '', otherId: p.other_id || '', campus: p.campus || '', note: p.note || '',
        isStaff: bool(p.is_staff), rate: p.is_staff ? (Number(p.rate) || 0) : null, retiredAt: p.retired_at || ''
      });
      return { id: p.id, message: `${p.name}`, data: { person, projects, training, bookings, asOf: today } };
    }
  });

  /* ================================================================ instruments */

  function instrumentRow(i) {
    return Object.assign(ref(i.id, i.name, i.is_retired), {
      modality: i.kind || '', status: i.status || '', location: i.location || '',
      cost: Number(i.cost) || 0, costUnit: i.cost_unit || 'time',
      bookingConstraints: {
        minDurationMins: Number(i.min_duration_mins) || 0, maxDurationMins: Number(i.max_duration_mins) || 0,
        minGapMins: Number(i.min_gap_mins) || 0, minNoticeHours: Number(i.min_notice_hours) || 0
      }
    });
  }

  Commands.define({
    name: 'instruments.find',
    title: 'Find Instruments',
    description: 'Look up instruments by name, to turn "the confocal" into an id. Matching ignores upper/lower case and accents and finds the text anywhere in the name, modality or location. The id identifies the instrument in bookings.create, bookings.update, bookings.conflicts, instruments.schedule, training.create and projects.addInstrument. Each result also has its status (Maintenance or Down means a booking will ask for a person\'s confirmation), what it costs and per what (costUnit "time" is per hour; anything else is per amount entered on the booking), and the booking limits it carries (shortest and longest session in minutes, gap between sessions, notice in hours; 0 means no limit). Retired instruments are left out unless includeRetired is true.' + PAGING,
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: 'Text to look for in the name, modality or location. Leave out to list all.' },
        status: { type: 'string', maxLength: 100, description: 'Only instruments with exactly this status (ignoring case and accents). See lists.get "instrument-status".' },
        includeRetired: { type: 'boolean', description: 'True to include retired instruments. Default false.' },
        limit: LIMIT, offset: OFFSET
      }
    },
    run(input, h) {
      const where = ['1=1'];
      if (!input.includeRetired) where.push('COALESCE(i.is_retired,0) = 0');
      const has = matcher(input.query, h);
      const list = byShown(h, DB.rows(`SELECT i.* FROM instruments i WHERE ${where.join(' AND ')} ORDER BY i.name COLLATE NOCASE, i.id`), (i) => i.name, (i) => i.id)
        .filter((i) => has(i.name, i.kind, i.location))
        .filter((i) => input.status == null || !fold(input.status) || same(i.status, input.status, h));
      return listResult(pageJs(list, input, instrumentRow), 'instrument');
    }
  });

  Commands.define({
    name: 'instruments.get',
    title: 'Get Instrument',
    description: 'Everything about one instrument, by the id from instruments.find: what instruments.find shows, plus its current supervisors, its per-tier rate overrides (the price a pricing tier pays instead of the standard cost), how many training records it has and which people are cleared on it today, and how many bookings hold it. Read this before changing an instrument\'s supervisors with instruments.update (the supervisor list is replaced as a whole, so you need the current one) or its per-tier rates (only the tiers you send change; the ids of the tiers come from lists.get "pricing-tiers"). Works for retired instruments too, flagged as retired, and keeps a retired supervisor or a retired tier\'s override in the lists.',
    readOnly: true,
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The instrument\'s id, from instruments.find.' } }, required: ['id'] },
    run(input, h) {
      const inst = h.need('instruments', input.id, 'Instrument');
      const today = h.today();
      const supervisors = byShown(h, DB.rows(`SELECT s.person_id, p.name, p.is_retired, p.is_staff FROM instrument_staff s LEFT JOIN people p ON p.id = s.person_id
                                   WHERE s.instrument_id = ? ORDER BY p.name COLLATE NOCASE, s.person_id`, [inst.id]), (r) => r.name, (r) => r.person_id)
        .map((r) => (r.name == null ? { id: r.person_id, missing: true } : Object.assign(ref(r.person_id, r.name, r.is_retired), { isStaff: bool(r.is_staff) })));
      const tierRates = byShown(h, DB.rows(`SELECT r.tier_id, r.cost, t.name, t.is_retired FROM instrument_tier_rates r LEFT JOIN pricing_tiers t ON t.id = r.tier_id
                                 WHERE r.instrument_id = ? ORDER BY t.name COLLATE NOCASE, r.tier_id`, [inst.id]), (r) => r.name, (r) => r.tier_id)
        .map((r) => ({ tierId: r.tier_id, tierName: r.name == null ? null : r.name, rate: Number(r.cost) || 0, tierIsRetired: bool(r.is_retired), missing: r.name == null }));
      const records = byShown(h, DB.listInstrumentTraining(inst.id), (t) => t.person_name, (t) => t.id);
      const validNow = records.filter((t) => DB.trainingActiveOn(t, today)).map((t) => Object.assign(link(t.person_id, t.person_name, t.person_retired) || { id: t.person_id, missing: true }, { level: t.level || '', expiresOn: t.expires_on || '' }));
      const n = (cancelled) => DB.row('SELECT COUNT(*) AS c FROM meetings m JOIN meeting_instruments mi ON mi.meeting_id = m.id WHERE mi.instrument_id = ? AND m.is_cancelled = ?', [inst.id, cancelled]).c;
      return {
        id: inst.id, message: inst.name,
        data: {
          instrument: Object.assign(instrumentRow(inst), { retiredAt: inst.retired_at || '', note: inst.note || '' }),
          supervisors, tierRates,
          training: { records: records.length, validToday: validNow.length, people: validNow },
          bookings: { live: n(0), cancelled: n(1) },
          asOf: today
        }
      };
    }
  });

  Commands.define({
    name: 'instruments.schedule',
    title: 'Instrument Schedule',
    description: 'Who holds one instrument between two dates (both days included, at most 62 days apart): the live bookings on it, with id, title, date, start and end. Cancelled bookings are not shown, because a cancellation frees the slot. Each booking says blocks: true when it really holds the slot; a booking with no start or no end time is listed but never blocks. The instrument\'s own status and booking limits come back with the bookings. This is a view of what is booked, NOT the answer to "can I book this?": that answer comes from bookings.conflicts, which also applies staff clashes, the instrument\'s minimum gap between sessions, its minimum and maximum length and its notice rule. The id from instruments.find identifies the instrument; see bookings.get for the full detail of one booking.' + PAGING,
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        instrumentId: { type: 'integer', description: 'The instrument\'s id, from instruments.find.' },
        from: DATE('First day, YYYY-MM-DD.'),
        to: DATE('Last day, YYYY-MM-DD (included). At most 62 days after from.'),
        limit: LIMIT, offset: OFFSET
      },
      required: ['instrumentId', 'from', 'to']
    },
    run(input, h) {
      const inst = h.need('instruments', input.instrumentId, 'Instrument', 'instrumentId');
      checkRange(h, input.from, input.to, MAX_SCHEDULE_DAYS);
      const res = page({
        select: 'SELECT m.id, m.title, m.date, m.start_time, m.end_time, m.project_id',
        from: 'FROM meetings m JOIN meeting_instruments mi ON mi.meeting_id = m.id',
        where: 'WHERE mi.instrument_id = ? AND m.is_cancelled = 0 AND m.date >= ? AND m.date <= ?',
        params: [inst.id, input.from, input.to],
        order: `m.date, ${DB.timeOrder('m.start_time')}, m.id`
      }, input, (m) => ({
        id: m.id, title: m.title, date: m.date || '', start: m.start_time || '', end: m.end_time || '',
        blocks: !!(m.start_time && m.end_time), projectId: m.project_id
      }));
      // While the assistant's contacts are hidden the answer does not repeat the request (the two days it asked for): a day that
      // is also a stored identifier would read "[hidden]" for a right guess and as itself for a wrong one.
      const asked = h.ctx.contactsHidden ? {} : { from: input.from, to: input.to };
      return { message: pluralMsg(res.items.length, res.total, 'booking') + ` on ${inst.name}`, data: Object.assign({ instrument: instrumentRow(inst) }, asked, res) };
    }
  });

  /* ================================================================ projects */

  Commands.define({
    name: 'projects.find',
    title: 'Find Projects',
    description: 'Look up projects by code, title or PI name, to turn "the STORM project" into an id. Matching ignores upper/lower case and accents and finds the text anywhere. Each result has the id, the code, title, status and the PI. The id identifies the project in bookings.create, bookings.update, serviceEntries.create, milestones.create, projects.update, projects.addMember, projects.addInstrument and the other project commands. Archived projects are left out unless includeArchived is true; adding new work to an archived project needs a person\'s confirmation.' + PAGING,
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: 'Text to look for in the code, title or PI name. Leave out to list all.' },
        status: { type: 'string', maxLength: 100, description: 'Only projects with exactly this status (ignoring case and accents). See lists.get "project-status".' },
        includeArchived: { type: 'boolean', description: 'True to include archived projects. Default false.' },
        limit: LIMIT, offset: OFFSET
      }
    },
    run(input, h) {
      const where = ['1=1'];
      if (!input.includeArchived) where.push('COALESCE(p.is_archived,0) = 0');
      const has = matcher(input.query, h);
      const list = byShown(h, DB.rows(`SELECT p.id, p.code, p.title, p.status, p.is_archived, p.pi_id, pi.name AS pi_name, pi.is_retired AS pi_retired
                            FROM projects p LEFT JOIN people pi ON pi.id = p.pi_id WHERE ${where.join(' AND ')} ORDER BY p.code COLLATE NOCASE, p.id`), (p) => p.code, (p) => p.id)
        .filter((p) => has(p.code, p.title, p.pi_name))
        .filter((p) => input.status == null || !fold(input.status) || same(p.status, input.status, h));
      return listResult(pageJs(list, input, (p) => ({
        id: p.id, code: p.code, title: p.title, status: p.status || '', isArchived: bool(p.is_archived),
        pi: link(p.pi_id, p.pi_name, p.pi_retired), piName: p.pi_name == null ? '' : UI.retiredName(p.pi_name, p.pi_retired)
      })), 'project');
    }
  });

  Commands.define({
    name: 'projects.get',
    title: 'Get Project',
    description: 'Everything about one project, by the id from projects.find: its details, PI, team with roles, linked instruments, milestones (with owners, status, due date and whether each is overdue today), custom fields, research outputs, grant, and a cost summary of the bookings and service entries billed to it. The cost summary counts every booking and service entry except those cancelled with the charge waived; with from and/or to (days included) it covers only bookings and service entries dated in that range, and says which range it covers. Team, instruments, milestones, custom fields and outputs each show at most 100 entries, with their own total and truncated flag. Works for archived projects too, flagged as archived.',
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'The project\'s id, from projects.find.' },
        from: OPT_DATE('Cost summary only: count bookings and service entries on or after this day, YYYY-MM-DD.'),
        to: OPT_DATE('Cost summary only: count bookings and service entries on or before this day, YYYY-MM-DD.')
      },
      required: ['id']
    },
    run(input, h) {
      checkRange(h, input.from, input.to, 0);
      const p = h.need('projects', input.id, 'Project');
      const today = h.today();
      const pi = p.pi_id == null ? null : DB.row('SELECT id, name, is_retired FROM people WHERE id=?', [p.pi_id]);
      const team = section({
        select: 'SELECT pp.person_id, pe.name, pe.is_retired, pp.role', from: 'FROM project_people pp LEFT JOIN people pe ON pe.id = pp.person_id',
        where: 'WHERE pp.project_id=?', params: [p.id], order: 'pe.name COLLATE NOCASE, pp.person_id'
      }, (r) => Object.assign(link(r.person_id, r.name, r.is_retired), { role: r.role || '', isPi: r.person_id === p.pi_id }), h, { key: (r) => r.name, id: (r) => r.person_id });
      const instruments = section({
        select: 'SELECT pi.instrument_id, i.name, i.is_retired, i.kind, i.status', from: 'FROM project_instruments pi LEFT JOIN instruments i ON i.id = pi.instrument_id',
        where: 'WHERE pi.project_id=?', params: [p.id], order: 'i.name COLLATE NOCASE, pi.instrument_id'
      }, (r) => Object.assign(link(r.instrument_id, r.name, r.is_retired), r.name == null ? {} : { modality: r.kind || '', status: r.status || '' }), h, { key: (r) => r.name, id: (r) => r.instrument_id });

      const msRows = DB.rows(`SELECT * FROM milestones WHERE project_id=? ORDER BY due_date IS NULL, due_date, id LIMIT ${SECTION_CAP}`, [p.id]);
      const msTotal = DB.row('SELECT COUNT(*) AS c FROM milestones WHERE project_id=?', [p.id]).c;
      const msIds = msRows.map((m) => m.id);
      const owners = new Map(); const msInst = new Map();
      if (msIds.length) {
        byShown(h, DB.rows(`SELECT mo.milestone_id, mo.person_id, pe.name, pe.is_retired FROM milestone_owners mo LEFT JOIN people pe ON pe.id = mo.person_id
                 WHERE mo.milestone_id IN (${inList(msIds)}) ORDER BY pe.name COLLATE NOCASE, mo.person_id`, msIds), (r) => r.name, (r) => r.person_id)
          .forEach((r) => { if (!owners.has(r.milestone_id)) owners.set(r.milestone_id, []); owners.get(r.milestone_id).push(link(r.person_id, r.name, r.is_retired)); });
        byShown(h, DB.rows(`SELECT mi.milestone_id, mi.instrument_id, i.name, i.is_retired FROM milestone_instruments mi LEFT JOIN instruments i ON i.id = mi.instrument_id
                 WHERE mi.milestone_id IN (${inList(msIds)}) ORDER BY i.name COLLATE NOCASE, mi.instrument_id`, msIds), (r) => r.name, (r) => r.instrument_id)
          .forEach((r) => { if (!msInst.has(r.milestone_id)) msInst.set(r.milestone_id, []); msInst.get(r.milestone_id).push(link(r.instrument_id, r.name, r.is_retired)); });
      }
      const milestones = {
        items: msRows.map((m) => ({
          id: m.id, name: m.name, dueDate: m.due_date || '', status: m.status || '', note: m.note || '',
          // Overdue = not done and due before today — the same rule as DB.projectFlags.
          isOverdue: !!(m.due_date && m.status !== 'done' && m.due_date < today),
          owners: owners.get(m.id) || [], instruments: msInst.get(m.id) || []
        })),
        total: msTotal, truncated: msTotal > msRows.length
      };
      const customFields = section({ select: 'SELECT id, key, value', from: 'FROM kv', where: 'WHERE project_id=?', params: [p.id], order: 'id' },
        (r) => ({ id: r.id, key: r.key, value: r.value }));
      const outputs = section({ select: 'SELECT *', from: 'FROM project_outputs', where: 'WHERE project_id=?', params: [p.id], order: 'id' }, (o) => ({
        id: o.id, type: o.type || '', title: o.title || '', reference: o.reference || '', date: o.date || '', note: o.note || '',
        doi: o.doi || '', url: o.url || '', authors: o.authors || '', acknowledgesFacility: bool(o.acknowledges_facility), fileId: o.file_id == null ? null : o.file_id
      }));
      const g = p.grant_id == null ? null : DB.row('SELECT id, name, number, is_retired FROM grants WHERE id=?', [p.grant_id]);
      const grant = p.grant_id == null ? null : (g ? Object.assign(ref(g.id, g.name, g.is_retired), { number: g.number || '' }) : { id: p.grant_id, missing: true });

      // Cost summary: only ADDS UP stored totals, under the Project Costs rule.
      const sum = (list) => {
        const s = { counted: 0, total: 0, cancelledCharged: 0, cancelledWaived: 0 };
        list.forEach((r) => {
          if (r.is_cancelled) { if (r.billing_retained) s.cancelledCharged += 1; else s.cancelledWaived += 1; }
          if (counts(r)) { s.counted += 1; s.total += Number(r.total_cost) || 0; }
        });
        s.total = UI.round2(s.total);
        return s;
      };
      const dated = (col) => {
        let w = ''; const prm = [p.id];
        if (input.from) { w += ` AND ${col} >= ?`; prm.push(input.from); }
        if (input.to) { w += ` AND ${col} <= ?`; prm.push(input.to); }
        return { w, prm };
      };
      const bq = dated('date'); const sq = dated('date');
      const bk = sum(DB.rows('SELECT is_cancelled, billing_retained, total_cost FROM meetings WHERE project_id=?' + bq.w + ' ORDER BY date, id', bq.prm));
      const se = sum(DB.rows('SELECT is_cancelled, billing_retained, total_cost FROM service_entries WHERE project_id=?' + sq.w + ' ORDER BY date, id', sq.prm));
      const cost = { bookings: bk, serviceEntries: se, total: UI.round2(bk.total + se.total) };
      // Not repeated to an assistant whose contacts are hidden (see instruments.schedule): the days it asked for are its own.
      if (!h.ctx.contactsHidden) {
        cost.range = { from: input.from || null, to: input.to || null };
        cost.covers = (input.from || input.to)
          ? `Only bookings and service entries dated ${input.from ? 'from ' + input.from : ''}${input.from && input.to ? ' ' : ''}${input.to ? 'to ' + input.to : ''}.`
          : 'All bookings and service entries of the project, whatever their date.';
      }

      const project = {
        id: p.id, code: p.code, title: p.title, status: p.status || '', priority: p.priority || '', funding: p.funding || '',
        modality: p.modality || '', sample: p.sample || '', flags: p.flags || '', tags: p.tags || '',
        startDate: p.start_date || '', endDate: p.end_date || '', notes: p.notes || '',
        isArchived: bool(p.is_archived), archivedAt: p.archived_at || '',
        pi: p.pi_id == null ? null : (pi ? ref(pi.id, pi.name, pi.is_retired) : { id: p.pi_id, missing: true })
      };
      return { id: p.id, message: `${p.code} — ${p.title}`, data: { project, team, instruments, milestones, customFields, outputs, grant, cost, asOf: today } };
    }
  });

  /* ================================================================ bookings */

  Commands.define({
    name: 'bookings.list',
    title: 'List Bookings',
    description: 'The bookings between two dates (both days included, at most 366 days apart), oldest first: by date, then start time, then id. Each has the id, title, date, times, project (null for a booking that belongs to no project), category, attendees, instruments, staff, the saved total, and whether it is cancelled and whether the charge was kept. Use it to see what is on the calendar, to find a booking\'s id before bookings.get, bookings.update or bookings.cancel, or to answer "what did Dana book last month". Narrow it with projectId, instrumentId or personId (an attendee or a staff member). Cancelled bookings are only listed when includeCancelled is true. summary.countedTotal is the sum of the saved totals of ALL matching bookings that count toward costs, not just this page: a cancelled booking whose charge was kept IS included in it even when it is not listed, and one whose charge was waived is not. Ids of people, instruments and projects come from people.find, instruments.find and projects.find.' + PAGING,
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        from: DATE('First day, YYYY-MM-DD.'),
        to: DATE('Last day, YYYY-MM-DD (included). At most 366 days after from.'),
        projectId: { type: 'integer', description: 'Only bookings of this project.' },
        instrumentId: { type: 'integer', description: 'Only bookings that use this instrument.' },
        personId: { type: 'integer', description: 'Only bookings this person attended or staffed.' },
        includeCancelled: { type: 'boolean', description: 'True to list cancelled bookings too. Default false.' },
        limit: LIMIT, offset: OFFSET
      },
      required: ['from', 'to']
    },
    run(input, h) {
      checkRange(h, input.from, input.to, MAX_BOOKING_LIST_DAYS);
      needIds(h, [['projects', input.projectId, 'Project', 'projectId'], ['instruments', input.instrumentId, 'Instrument', 'instrumentId'], ['people', input.personId, 'Person', 'personId']]);
      const where = ['m.date >= ?', 'm.date <= ?']; const params = [input.from, input.to];
      if (input.projectId != null) { where.push('m.project_id = ?'); params.push(input.projectId); }
      if (input.instrumentId != null) { where.push('EXISTS (SELECT 1 FROM meeting_instruments x WHERE x.meeting_id = m.id AND x.instrument_id = ?)'); params.push(input.instrumentId); }
      if (input.personId != null) {
        where.push('(EXISTS (SELECT 1 FROM meeting_people x WHERE x.meeting_id = m.id AND x.person_id = ?) OR EXISTS (SELECT 1 FROM meeting_staff y WHERE y.meeting_id = m.id AND y.person_id = ?))');
        params.push(input.personId, input.personId);
      }
      // The money summary spans every matching booking, cancelled or not, under the Project Costs rule.
      const moneyRows = DB.rows(`SELECT m.is_cancelled, m.billing_retained, m.total_cost ${BOOKING_FROM} WHERE ${where.join(' AND ')} ORDER BY m.date, m.id`, params);
      const countedRows = moneyRows.filter(counts);
      const summary = { countedTotal: UI.round2(countedRows.reduce((t, r) => t + (Number(r.total_cost) || 0), 0)), countedBookings: countedRows.length };
      if (!input.includeCancelled) where.push('m.is_cancelled = 0');
      const q = { select: BOOKING_SELECT, from: BOOKING_FROM, where: 'WHERE ' + where.join(' AND '), params, order: `m.date, ${DB.timeOrder('m.start_time')}, m.id` };
      const total = DB.row(`SELECT COUNT(*) AS c ${q.from} ${q.where}`, q.params).c;
      const offset = off(input);
      const found = DB.rows(`${q.select} ${q.from} ${q.where} ORDER BY ${q.order} LIMIT ? OFFSET ?`, q.params.concat([lim(input), offset]));
      const ids = found.map((r) => r.id);
      const ppl = bookingPeople(ids, h); const ins = bookingInstruments(ids, h); const stf = bookingStaff(ids, h);
      const res = { items: found.map((r) => bookingSummary(r, ppl, ins, stf)), total, truncated: offset + found.length < total, offset, summary };
      return listResult(res, 'booking');
    }
  });

  Commands.define({
    name: 'bookings.get',
    title: 'Get Booking',
    description: 'Everything stored about one booking, by the id from bookings.list or instruments.schedule: title, date, times, project, grant, category, tags, note, actions, who attended, each instrument line (amount and what it cost), each staff line (the hours billed — window null means the whole booking — and what it cost), every money figure (subtotal, discounts, total before tax, total), and whether it was cancelled and whether the charge was kept. Use it before changing or cancelling a booking. Works for cancelled bookings too.',
    readOnly: true,
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The booking\'s id.' } }, required: ['id'] },
    run(input, h) {
      const m = DB.row(`${BOOKING_SELECT}, g.name AS grant_name, g.is_retired AS grant_retired, t.name AS tier_name ${BOOKING_FROM}
                        LEFT JOIN grants g ON g.id = m.grant_id LEFT JOIN pricing_tiers t ON t.id = m.tier_id WHERE m.id = ?`, [input.id]);
      if (!m) h.fail('not-found', `Booking ${input.id} was not found`, 'id');
      const ppl = bookingPeople([m.id], h); const ins = bookingInstruments([m.id], h); const stf = bookingStaff([m.id], h);
      const booking = {
        id: m.id, title: m.title, date: m.date || '', start: m.start_time || '', end: m.end_time || '',
        project: projectRef(m), category: m.category || '', tags: m.tags || '', note: m.note || '', actions: m.actions || '', link: m.link || '',
        grant: link(m.grant_id, m.grant_name, m.grant_retired),
        groupOrg: m.group_org || '', groupDiscountPct: Number(m.group_discount_pct) || 0, manualDiscountPct: Number(m.discount_pct) || 0,
        tier: m.tier_id == null ? null : (m.tier_name == null ? { id: m.tier_id, missing: true } : { id: m.tier_id, name: m.tier_name, overheadPct: m.tier_overhead_pct == null ? null : Number(m.tier_overhead_pct) }),
        categoryStaffPct: m.category_staff_pct == null ? null : Number(m.category_staff_pct),
        subtotal: Number(m.subtotal) || 0, totalBeforeTax: Number(m.total_before_tax) || 0, total: Number(m.total_cost) || 0,
        isCancelled: bool(m.is_cancelled), cancelledAt: m.cancelled_at || '', billingRetained: bool(m.billing_retained),
        countsTowardCosts: counts(m), createdAt: m.created_at || '', updatedAt: m.updated_at || '',
        attendees: ppl.get(m.id), instruments: ins.get(m.id), staff: stf.get(m.id)
      };
      return { id: m.id, message: m.title, data: booking };
    }
  });

  /* ================================================================ grants, service entries */

  Commands.define({
    name: 'grants.find',
    title: 'Find Grants',
    description: 'Look up grants by name or number. The id identifies the grant in bookings.create, bookings.update, serviceEntries.create, projects.create and projects.update. Matching ignores upper/lower case and accents and finds the text anywhere. Retired grants are left out unless includeRetired is true; a retired grant cannot be put on new work.' + PAGING,
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: 'Text to look for in the grant name or number. Leave out to list all.' },
        includeRetired: { type: 'boolean', description: 'True to include retired grants. Default false.' },
        limit: LIMIT, offset: OFFSET
      }
    },
    run(input, h) {
      const where = ['1=1'];
      if (!input.includeRetired) where.push('COALESCE(g.is_retired,0) = 0');
      const has = matcher(input.query, h);
      const list = byShown(h, DB.rows(`SELECT g.* FROM grants g WHERE ${where.join(' AND ')} ORDER BY g.name COLLATE NOCASE, g.id`), (g) => g.name, (g) => g.id).filter((g) => has(g.name, g.number));
      return listResult(pageJs(list, input, (g) => Object.assign(ref(g.id, g.name, g.is_retired), { number: g.number || '', note: g.note || '' })), 'grant');
    }
  });

  Commands.define({
    name: 'serviceEntries.list',
    title: 'List Service Entries',
    description: 'Billable work logged outside any booking (technician time, sample preparation, per-item charges), newest first: by date, then id. Each has the id, date, description, quantity, unit, rate, saved total, billedHours (the hours billed for staff time in hours, where any part of an hour is billed as a whole hour and the saved total was worked out as billedHours x rate; null for an entry not billed by the hour, or saved before that rule and not billed again since) and exactHours (true when the entry bills its hours exactly as worked), the project, staff member, instrument and grant, and whether it is cancelled and whether the charge was kept. Filter by dates (both optional, both days included) or by projectId. Cancelled entries are left out unless includeCancelled is true. summary.countedTotal is the sum of the saved totals of ALL matching entries that count toward costs, not just this page: a cancelled entry whose charge was kept IS included in it even when it is not listed, and one whose charge was waived is not.' + PAGING,
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        from: OPT_DATE('Only entries on or after this day, YYYY-MM-DD.'),
        to: OPT_DATE('Only entries on or before this day, YYYY-MM-DD.'),
        projectId: { type: 'integer', description: 'Only entries of this project, from projects.find.' },
        includeCancelled: { type: 'boolean', description: 'True to include cancelled entries. Default false.' },
        limit: LIMIT, offset: OFFSET
      }
    },
    run(input, h) {
      checkRange(h, input.from, input.to, 0);
      needIds(h, [['projects', input.projectId, 'Project', 'projectId']]);
      const where = ['1=1']; const params = [];
      if (input.from) { where.push('se.date >= ?'); params.push(input.from); }
      if (input.to) { where.push('se.date <= ?'); params.push(input.to); }
      if (input.projectId != null) { where.push('se.project_id = ?'); params.push(input.projectId); }
      // The money summary spans every matching entry, cancelled or not, under the Project Costs rule.
      const moneyRows = DB.rows(`SELECT se.is_cancelled, se.billing_retained, se.total_cost FROM service_entries se WHERE ${where.join(' AND ')}`, params);
      const countedRows = moneyRows.filter(counts);
      const summary = { countedTotal: UI.round2(countedRows.reduce((t, r) => t + (Number(r.total_cost) || 0), 0)), countedEntries: countedRows.length };
      if (!input.includeCancelled) where.push('COALESCE(se.is_cancelled,0) = 0');
      const res = page({
        select: `SELECT se.*, p.code AS project_code, p.title AS project_title, pe.name AS person_name, pe.is_retired AS person_retired,
                        i.name AS instrument_name, i.is_retired AS instrument_retired, g.name AS grant_name, g.is_retired AS grant_retired`,
        from: `FROM service_entries se LEFT JOIN projects p ON p.id = se.project_id LEFT JOIN people pe ON pe.id = se.person_id
               LEFT JOIN instruments i ON i.id = se.instrument_id LEFT JOIN grants g ON g.id = se.grant_id`,
        where: 'WHERE ' + where.join(' AND '), params, order: 'se.date DESC, se.id DESC'
      }, input, (e) => ({
        id: e.id, date: e.date || '', description: e.description || '', qty: Number(e.qty) || 0, unit: e.unit || '', rate: Number(e.rate) || 0,
        total: Number(e.total_cost) || 0,
        // Issue #72: the figures that explain a staff-time total (a JSON number or null, and a boolean; D1 keeps both).
        billedHours: e.billed_hours == null || e.billed_hours === '' ? null : (Number(e.billed_hours) || 0), exactHours: bool(e.exact_hours),
        project: projectRef(e),
        person: link(e.person_id, e.person_name, e.person_retired), instrument: link(e.instrument_id, e.instrument_name, e.instrument_retired),
        grant: link(e.grant_id, e.grant_name, e.grant_retired),
        isCancelled: bool(e.is_cancelled), billingRetained: bool(e.billing_retained), countsTowardCosts: counts(e)
      }));
      res.summary = summary;
      return listResult(res, ['service entry', 'service entries']);
    }
  });

  /* ================================================================ now */

  Commands.define({
    name: 'facility.now',
    title: 'Today\'s Date and Time',
    // The weekdays are the code's own words and the time zone is the machine's: nothing stored, nothing sent.
    assistantFixed: { weekday: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], timeZone: true }, // the time zone is the runtime's: it cannot be listed, and nothing stored or sent reaches it
    description: 'Today\'s date, the weekday, the current local time and time zone, and the dates and weekdays of the next 7 days. Call it before using any relative date ("today", "tomorrow", "Thursday", "next week"), so the date you send is a real calendar day and not a guess.',
    readOnly: true,
    input: { type: 'object', properties: {} },
    run(input, h) {
      const now = h.now();
      const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
      const dayOf = (offset) => { const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12); return { date: UI.ymd(d), weekday: WEEKDAYS[d.getDay()] }; };
      let zone = '';
      try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) { zone = ''; }
      const today = h.today();
      const next = []; for (let i = 1; i <= 7; i++) next.push(dayOf(i));
      const time = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
      return { message: `${WEEKDAYS[now.getDay()]} ${today}, ${time}`, data: { today, weekday: WEEKDAYS[now.getDay()], time, timeZone: zone, next7Days: next } };
    }
  });

  /* ================================================================ lists */

  // The values a field accepts. Managed lists come from DB.vocabList (built-ins plus the facility's
  // own terms, "Other" removed — it is the form's add-a-term button, never a storable value); the
  // fixed lists come straight from CONST. Each `about` says whether the storing command enforces it.
  // (While contacts are hidden the facility's own terms come in order of what is shown: h.vocabOrder.)
  const managed = (category) => (h) => h.vocabOrder(category, DB.vocabList(category).filter((t) => t !== 'Other'));
  const fixed = (key) => () => (global.CONST[key] || []).filter((t) => t !== 'Other');
  const LISTS = {
    'project-status': { about: 'Status of a project. Enforced: projects.create, projects.update and projects.setStatus refuse a value not on this list. Add a term with lists.add (needs Admin Mode).', get: managed('STATUS') },
    'priority': { about: 'Priority of a project. Enforced by projects.create and projects.update.', get: fixed('PRIORITY') },
    'funding': { about: 'Funding source of a project. Enforced by projects.create and projects.update. Add a term with lists.add (needs Admin Mode).', get: managed('FUNDING') },
    'project-role': { about: 'Role of a person on a project team. Enforced by projects.addMember. "Principal Investigator" is not offered here: the PI is set with the PI field of projects.create or projects.update, and projects.addMember refuses that role. Add a term with lists.add (needs Admin Mode).', get: (h) => managed('ROLE')(h).filter((t) => t !== 'Principal Investigator') },
    'modality': { about: 'Modality / technique of a project or an instrument. Enforced by projects.create, projects.update, instruments.create and instruments.update. Add a term with lists.add (needs Admin Mode).', get: managed('MODALITY') },
    'sample-type': { about: 'Sample type of a project. Enforced by projects.create and projects.update. Add a term with lists.add (needs Admin Mode).', get: managed('SAMPLE') },
    'project-flags': { about: 'Flags a project can carry. Enforced by projects.create and projects.update (a flag the project already holds may stay).', get: fixed('FLAGS') },
    'person-position': { about: 'Position / Role of a person (the type field). Enforced by people.create and people.update. Add a term with lists.add (needs Admin Mode).', get: managed('PERSON_TYPES') },
    'instrument-status': { about: 'Status of an instrument. Enforced by instruments.create and instruments.update.', get: fixed('INSTRUMENT_STATUS') },
    'cost-unit': { about: 'What an instrument is billed per. "time" is per hour; the others are per amount typed on the booking. Enforced by instruments.create and instruments.update. Add a term with lists.add (needs Admin Mode).', get: managed('UNIT') },
    'booking-category': { about: 'Category of a booking. Enforced by bookings.create and bookings.update. Add a term with lists.add (needs Admin Mode).', get: managed('BOOKING_CATEGORY') },
    'service-unit': { about: 'Unit of a service entry. Enforced by serviceEntries.create and serviceEntries.update. Add a term with lists.add (needs Admin Mode).', get: managed('SERVICE_UNIT') },
    'output-type': { about: 'Type of a research output. Enforced by outputs.create and outputs.update. Add a term with lists.add (needs Admin Mode).', get: managed('OUTPUT_TYPE') },
    'milestone-status': { about: 'Status of a milestone. Enforced by milestones.create, milestones.update and milestones.setStatus.', get: fixed('MS_STATUS') },
    'training-level': { about: 'Level of an instrument training record. Enforced by training.create and training.update.', get: fixed('TRAINING_LEVELS') },
    'pricing-tiers': { about: 'Pricing tiers. Not enforced as a stored value: the id is what a per-tier rate refers to, overheadPct is added to a booking of a lab on that tier. Not a value to store as text; see instruments.get for an instrument\'s per-tier rates.', get: () => DB.rows('SELECT name FROM pricing_tiers ORDER BY name COLLATE NOCASE, id').map((t) => t.name),
      details: () => DB.rows('SELECT id, name, overhead_pct, is_retired FROM pricing_tiers ORDER BY name COLLATE NOCASE, id').map((t) => ({ id: t.id, name: t.name, overheadPct: Number(t.overhead_pct) || 0, isRetired: bool(t.is_retired) })) },
    'labs': { details: () => Commands.knownLabs().map((lab) => {
        const t = DB.getTierForOrg(lab);
        const tr = t ? DB.row('SELECT name FROM pricing_tiers WHERE id=?', [t.tier_id]) : null;
        return { name: lab, groupDiscountPct: DB.getGroupDiscount(lab), tier: t ? { id: t.tier_id, name: tr ? tr.name : '', overheadPct: t.overhead_pct } : null };
      }), about: 'Labs / groups the facility knows: every lab a person belongs to plus the facility\'s own lab list. Enforced for the lab on a booking (bookings.create and bookings.update refuse any other). Not enforced for a person\'s lab: people.create and people.update take free text, and a new name creates a new lab. details gives each lab\'s standing group discount percent and pricing tier, which is what a booking for that lab is billed with.', get: () => Commands.knownLabs() },
    'departments': { about: 'Departments the facility knows. Not enforced: a person\'s department is free text.', get: () => {
      const set = new Set(DB.vocabList('DEPT').filter((t) => t !== 'Other'));
      DB.rows("SELECT DISTINCT department AS d FROM people WHERE department IS NOT NULL AND TRIM(department) != ''").forEach((r) => set.add(r.d));
      return [...set].sort((a, b) => a.localeCompare(b));
    } },
    'booking-tags': { about: 'The facility\'s tag list: tags already used on bookings, most used first. Not enforced: tags are free text. A tag that is not on this list is kept on the one booking it was sent with (a one-off tag) and does not appear here.', get: (h) => DB.bookingTagCounts(h.ctx.contactsHidden ? (t) => { const s = String(h.shown(t)); return s.replace(/[A-Z]/g, (c) => c.toLowerCase()) + '\u0000' + s; } : null).map((t) => t.tag) }
  };
  const LIST_NAMES = Object.keys(LISTS);

  Commands.define({
    name: 'lists.get',
    title: 'Get Allowed Values',
    // What a list is called and what it says about itself are the code's own words (the values and the details are the facility's).
    assistantFixed: { about: () => LIST_NAMES.map((n) => LISTS[n].about), '^name': () => LIST_NAMES, 'lists.name': () => LIST_NAMES },
    description: 'The values a field accepts, so you can send a valid one instead of guessing: statuses, priorities, roles, positions, modalities, booking categories, cost units, training levels, output types, the labs the facility knows, and so on. Send a name to get that list; send nothing to get the names of all lists. Every list says in its "about" whether the command that stores the value enforces it (most do; labs on a person, departments and booking tags are free text). A term missing from a managed list can be added with lists.add (it needs Admin Mode and a person\'s Allow).',
    readOnly: true,
    input: {
      type: 'object',
      properties: { name: { type: 'string', enum: LIST_NAMES, description: 'Which list. Leave out to see every list name.' } }
    },
    run(input, h) {
      if (input.name == null) {
        const lists = LIST_NAMES.map((n) => ({ name: n, about: LISTS[n].about }));
        return { message: `${lists.length} lists`, data: { lists } };
      }
      let values = LISTS[input.name].get(h);
      let details = LISTS[input.name].details ? LISTS[input.name].details() : null;
      // The lists that are kept in order of NAME are put in order of what is shown while contacts are hidden (see byShown); the managed
      // lists are put so by h.vocabOrder (the built-in terms stay as the code wrote them), and the tags' tie-break by DB.bookingTagCounts.
      if (['pricing-tiers', 'labs', 'departments'].includes(input.name)) {
        values = byShown(h, values, (v) => v, (v) => 0);
        // What a row shows besides its name decides next (a lab's discount percent and tier), then its id: two labs that read the same are ordered by what
        // the answer shows of them, never by the value hidden in the name.
        if (details) details = byShown(h, details, (d) => d.name, (d) => d.id || 0, (d) => [d.groupDiscountPct, d.overheadPct, d.isRetired ? 1 : 0, d.tier ? 1 : 0, d.tier ? d.tier.id : 0, d.tier ? d.tier.name : '', d.tier ? d.tier.overheadPct : 0]);
      }
      const data = { name: input.name, about: LISTS[input.name].about, values };
      if (details) data.details = details;
      return { message: `${values.length} value${values.length === 1 ? '' : 's'} in ${input.name}`, data };
    }
  });

  /* ================================================================ change log */

  // The words an assistant would use, mapped to what the log stores.
  const ENTITIES = {
    people: 'people', instruments: 'instruments', training: 'person_instrument_training', projects: 'projects',
    milestones: 'milestones', bookings: 'meetings', grants: 'grants', serviceEntries: 'service_entries',
    customFields: 'kv', outputs: 'project_outputs', categories: 'category_policies'
  };
  const ENTITY_WORDS = Object.keys(ENTITIES).reduce((map, word) => { map[ENTITIES[word]] = word; return map; }, {});

  Commands.define({
    name: 'changes.list',
    title: 'Recent Changes',
    // Who made a change, by which command, to which kind of record: words the code writes (the change history holds them, but they are not a record's text).
    // Only the words themselves: a row whose actor, command or entity is anything else (a restored backup can hold any text there) is stored text.
    assistantFixed: { actor: ['ui', 'ai'], command: () => Commands.list().map((c) => c.name), entity: () => Object.keys(ENTITIES).concat(Object.values(ENTITIES), ['']) },
    description: 'The most recent changes made to the facility\'s records, newest first: when, who made it (actor "ui" = a person in the app, "ai" = the assistant), which command, which kind of record (entity) and its id (entityId), and a one-line summary. Use it to answer "what changed", to check that something you did was recorded, or to find the id of a record just created. Each change also gives localDay and localTime (when it was made, in the facility\'s local time zone); since and until (days included) filter on that local day. Filter by actor, by command (a real command name such as "people.create"), by entity (people, instruments, training, projects, milestones, bookings, grants, serviceEntries, customFields, outputs, categories) or by entityId. The details that were sent with each change can include emails, phone numbers and note text, so they are left out unless includeInput is true; people\'s emails, phone numbers and IDs in them read "[hidden]" unless the person has allowed the assistant to see contact details in the app\'s Settings.' + PAGING,
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        limit: LIMIT, offset: OFFSET,
        actor: { type: 'string', enum: ['ui', 'ai'], description: '"ui" for changes made in the app, "ai" for changes made by the assistant.' },
        command: { type: 'string', maxLength: 100, description: 'Only changes made by this command, for example "people.create". Must be a real command name.' },
        entity: { type: 'string', enum: Object.keys(ENTITIES), description: 'Only changes to this kind of record.' },
        entityId: { type: 'integer', description: 'Only changes to the record with this id (best combined with entity).' },
        since: { type: ['string', 'null'], format: 'date', description: 'Only changes made on or after this local calendar day, YYYY-MM-DD.' },
        until: { type: ['string', 'null'], format: 'date', description: 'Only changes made on or before this local calendar day, YYYY-MM-DD.' },
        includeInput: { type: 'boolean', description: 'True to include the details that were sent with each change. Default false.' }
      }
    },
    run(input, h) {
      if (input.since && input.until && input.since > input.until) h.fail('invalid-range', 'since must not be after until', 'since');
      const where = ['1=1']; const params = [];
      if (input.actor) { where.push('actor = ?'); params.push(input.actor); }
      if (input.command != null && input.command.trim()) {
        const cmd = input.command.trim();
        if (!Commands.list().some((c) => c.name === cmd)) h.fail('unknown-command', `There is no command named "${cmd}"`, 'command');
        where.push('command = ?'); params.push(cmd);
      }
      if (input.entity) { where.push('entity = ?'); params.push(ENTITIES[input.entity]); }
      if (input.entityId != null) { where.push('entity_id = ?'); params.push(input.entityId); }
      // `at` is a UTC instant; a day filter is about the LOCAL calendar day, so each row's instant
      // is converted before it is compared (never compared as text).
      const localOf = (at) => {
        const d = new Date(at);
        if (isNaN(d.getTime())) return { day: '', time: '' };
        return { day: UI.ymd(d), time: String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') };
      };
      const mapRow = (c) => {
        const lt = localOf(c.at);
        // Reported under the same word the `entity` filter takes ('bookings', not the stored
        // 'meetings'), so what a caller reads back can be used to filter again.
        const row = { id: c.id, at: c.at, actor: c.actor, command: c.command, entity: ENTITY_WORDS[c.entity] || c.entity || '', entityId: c.entity_id == null ? null : c.entity_id, summary: c.summary || '', localDay: lt.day, localTime: lt.time };
        if (input.includeInput) {
          let inp = c.input;
          try { inp = JSON.parse(c.input); } catch (_) { /* keep the stored text */ }
          row.input = inp;
        }
        return row;
      };
      let res;
      if (input.since || input.until) {
        const all = DB.rows('SELECT * FROM change_log WHERE ' + where.join(' AND ') + ' ORDER BY id DESC', params)
          .filter((c) => { const d = localOf(c.at).day; return d && (!input.since || d >= input.since) && (!input.until || d <= input.until); });
        res = pageJs(all, input, mapRow);
      } else {
        res = page({ select: 'SELECT *', from: 'FROM change_log', where: 'WHERE ' + where.join(' AND '), params, order: 'id DESC' }, input, mapRow);
      }
      return listResult(res, 'change');
    }
  });

  /* ================================================================ security flags */

  Commands.define({
    name: 'security.flags',
    title: 'Security Flags',
    description: 'The security flags the app has recorded, newest first: each time hidden characters (invisible or text-reordering characters) were found in what a person typed or the assistant sent, and were stored as an underscore instead. Each flag gives when it happened, who (actor "ui" = a person in the app, "ai" = the assistant), which command, which kind of record (entity) and its id, which fields (one flag for each save or request, naming its fields), and how many characters. A flag never holds a copy of the text. Filter by actor.' + PAGING + ' Needs Admin Mode.',
    readOnly: true,
    internal: true,       // a person at the app reads it; the assistant is not offered the tool, and runExternal answers it as unknown (ruling A2)
    input: {
      type: 'object',
      properties: {
        limit: LIMIT, offset: OFFSET,
        actor: { type: 'string', enum: ['ui', 'ai'], description: '"ui" for flags raised by a person in the app, "ai" for flags raised by the assistant.' }
      }
    },
    run(input, h) {
      h.admin('Only Admin Mode can read the security flags');
      const where = ['1=1']; const params = [];
      if (input.actor) { where.push('actor = ?'); params.push(input.actor); }
      const res = page({ select: 'SELECT *', from: 'FROM security_flags', where: 'WHERE ' + where.join(' AND '), params, order: 'id DESC' }, input, (f) => ({
        id: f.id, at: f.at, actor: f.actor, command: f.command, entity: ENTITY_WORDS[f.entity] || f.entity || '',
        entityId: f.entity_id == null ? null : f.entity_id, field: f.field || '', kind: f.kind, count: f.count
      }));
      return listResult(res, 'flag');
    }
  });
})(window);
