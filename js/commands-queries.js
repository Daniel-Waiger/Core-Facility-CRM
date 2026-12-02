/* commands-queries.js — Read-only lookups: find records by name, list bookings in a date range, see what an instrument has booked, summarise a project, learn which values a field accepts.
 *
 * Part of the command layer; see js/commands.js for the contract every command follows.
 *
 * Every command here is readOnly: run() opens no transaction and writes no change_log row, and
 * nothing below issues anything but SELECT. They exist so a caller that can only send ids to the
 * write commands (an AI assistant) can first turn "the confocal" and "Dana" into ids, see what is
 * already booked, and learn which values a field accepts.
 *
 * Safe to hand to an outside caller, by construction:
 *   - no SQL (or any fragment of it) is ever taken from input; every value is a bound parameter,
 *     and the caller's search text has % _ and \ escaped before it reaches LIKE;
 *   - every list is bounded: `limit` defaults to 50 and is capped at 200 by the schema, and the
 *     result says { items, total, truncated } so the caller knows when there is more;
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
  const MAX_SCHEDULE_DAYS = 62;
  const MAX_BOOKING_LIST_DAYS = 366;

  const LIMIT = { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `How many results to return at most (default ${DEFAULT_LIMIT}, never more than ${MAX_LIMIT}). The result's total and truncated say whether more exist.` };
  const DATE = (what) => ({ type: 'string', format: 'date', minLength: 1, description: what });
  const OPT_DATE = (what) => ({ type: 'string', format: 'date', description: what });

  /* ---------------- helpers ---------------- */

  const lim = (input) => (input.limit == null ? DEFAULT_LIMIT : input.limit);

  // Lower-cased, with LIKE's own wildcards (and the escape character) made literal, wrapped for
  // "contains". Always used with ESCAPE '\'.
  function likePattern(text) {
    return '%' + String(text).trim().toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c) + '%';
  }
  const likeCol = (col) => `LOWER(COALESCE(${col},'')) LIKE ? ESCAPE '\\'`;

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
  const refOrNull = (id, name, retired) => (id == null ? null : ref(id, name, retired));
  const bool = (v) => !!v;

  // The Project Costs rule: counts unless cancelled AND the charge was waived.
  const counts = (r) => !(r.is_cancelled && !r.billing_retained);

  // Runs a bounded, counted list query. `from` is everything after the column list (FROM … JOINs),
  // `where` starts with 'WHERE'. Returns { items, total, truncated }.
  function page(q, limit, map) {
    const total = DB.row(`SELECT COUNT(*) AS c ${q.from} ${q.where}`, q.params).c;
    const found = DB.rows(`${q.select} ${q.from} ${q.where} ORDER BY ${q.order} LIMIT ?`, q.params.concat([limit]));
    return { items: found.map(map), total, truncated: total > found.length };
  }

  const inList = (ids) => ids.map(() => '?').join(',');

  /* Joined name lists for a set of bookings, from the join tables. */
  function bookingPeople(ids) {
    const out = new Map(ids.map((id) => [id, []]));
    if (!ids.length) return out;
    DB.rows(`SELECT mp.meeting_id, p.id, p.name, p.is_retired FROM meeting_people mp JOIN people p ON p.id = mp.person_id
             WHERE mp.meeting_id IN (${inList(ids)}) ORDER BY p.name COLLATE NOCASE, p.id`, ids)
      .forEach((r) => out.get(r.meeting_id).push(ref(r.id, r.name, r.is_retired)));
    return out;
  }
  function bookingInstruments(ids) {
    const out = new Map(ids.map((id) => [id, []]));
    if (!ids.length) return out;
    DB.rows(`SELECT mi.meeting_id, mi.amount, mi.line_cost, i.id, i.name, i.is_retired, i.cost_unit FROM meeting_instruments mi JOIN instruments i ON i.id = mi.instrument_id
             WHERE mi.meeting_id IN (${inList(ids)}) ORDER BY i.name COLLATE NOCASE, i.id`, ids)
      .forEach((r) => out.get(r.meeting_id).push(Object.assign(ref(r.id, r.name, r.is_retired), { costUnit: r.cost_unit || '', amount: Number(r.amount) || 0, lineCost: Number(r.line_cost) || 0 })));
    return out;
  }
  function bookingStaff(ids) {
    const out = new Map(ids.map((id) => [id, []]));
    if (!ids.length) return out;
    DB.rows(`SELECT ms.meeting_id, ms.start_time, ms.end_time, ms.line_cost, p.id, p.name, p.is_retired FROM meeting_staff ms JOIN people p ON p.id = ms.person_id
             WHERE ms.meeting_id IN (${inList(ids)}) ORDER BY p.name COLLATE NOCASE, p.id`, ids)
      .forEach((r) => {
        // A blank start means the staff member is billed for the whole booking window — not zero.
        const whole = !r.start_time;
        out.get(r.meeting_id).push(Object.assign(ref(r.id, r.name, r.is_retired), {
          window: whole ? null : { start: r.start_time, end: r.end_time || '' },
          lineCost: Number(r.line_cost) || 0
        }));
      });
    return out;
  }

  const BOOKING_SELECT = `SELECT m.*, p.code AS project_code, p.title AS project_title`;
  const BOOKING_FROM = `FROM meetings m LEFT JOIN projects p ON p.id = m.project_id`;

  function projectRef(r) {
    return r.project_id == null ? null : { id: r.project_id, code: r.project_code == null ? '' : r.project_code, title: r.project_title == null ? '' : r.project_title };
  }

  function bookingSummary(r, ppl, ins, stf) {
    return {
      id: r.id, title: r.title, date: r.date || '', start: r.start_time || '', end: r.end_time || '',
      project: projectRef(r), category: r.category || '',
      attendees: ppl.get(r.id), instruments: ins.get(r.id).map((x) => ({ id: x.id, name: x.name, displayName: x.displayName, isRetired: x.isRetired })),
      staff: stf.get(r.id).map((x) => ({ id: x.id, name: x.name, displayName: x.displayName, isRetired: x.isRetired })),
      total: Number(r.total_cost) || 0, isCancelled: bool(r.is_cancelled), billingRetained: bool(r.billing_retained),
      countsTowardCosts: counts(r)
    };
  }

  const pluralMsg = (n, total, word) => `${n} ${word}${n === 1 ? '' : 's'}${total > n ? ` shown of ${total}` : ''}`;
  const listResult = (res, word) => ({ message: pluralMsg(res.items.length, res.total, word), data: res });

  /* ================================================================ people */

  Commands.define({
    name: 'people.find',
    title: 'Find People',
    description: 'Look up people by name, lab or email, to turn a name someone said ("Dana", "the postdoc from the Levi lab") into an id. Matching is case-insensitive and finds the text anywhere in the name, lab or email. Retired people are left out unless includeRetired is true. Each result has the person\'s id, which is what attendeeIds, staffIds or piId expect in the booking and project commands; staff members (isStaff) are the only people who can be put on a booking as billable staff, and their hourly rate is shown. If two results have the same name, ask which one is meant.',
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: 'Text to look for in the name, lab or email. Leave out to list everyone.' },
        organization: { type: 'string', maxLength: 200, description: 'Only people whose lab / group is exactly this (case-insensitive). Use lists.get with name "labs" to see the labs.' },
        staffOnly: { type: 'boolean', description: 'True to list only facility staff.' },
        includeRetired: { type: 'boolean', description: 'True to include retired people. Default false.' },
        limit: LIMIT
      }
    },
    run(input) {
      const where = ['1=1']; const params = [];
      if (input.query && input.query.trim()) {
        const pat = likePattern(input.query);
        where.push(`(${likeCol('p.name')} OR ${likeCol('p.organization')} OR ${likeCol('p.email')})`);
        params.push(pat, pat, pat);
      }
      if (input.organization && input.organization.trim()) { where.push('LOWER(TRIM(COALESCE(p.organization,\'\'))) = ?'); params.push(input.organization.trim().toLowerCase()); }
      if (input.staffOnly) where.push('p.is_staff = 1');
      if (!input.includeRetired) where.push('COALESCE(p.is_retired,0) = 0');
      const res = page({
        select: 'SELECT p.*', from: 'FROM people p', where: 'WHERE ' + where.join(' AND '), params,
        order: 'p.name COLLATE NOCASE, p.id'
      }, lim(input), (p) => Object.assign(ref(p.id, p.name, p.is_retired), {
        type: p.type || '', organization: p.organization || '', department: p.department || '', email: p.email || '',
        isStaff: bool(p.is_staff), rate: p.is_staff ? (Number(p.rate) || 0) : null
      }));
      return listResult(res, 'person');
    }
  });

  Commands.define({
    name: 'people.get',
    title: 'Get Person',
    description: 'Everything about one person, by the id from people.find: their details, the projects they are on (and whether they are the PI), which instruments they are trained on and whether each training is valid today, and how many bookings they attended or staffed. Use it to check a person is trained on an instrument before booking it for them. Works for retired people too, flagged as retired.',
    readOnly: true,
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The person\'s id, from people.find.' } }, required: ['id'] },
    run(input, h) {
      const p = h.need('people', input.id, 'Person');
      const today = h.today();
      const projects = DB.rows(
        `SELECT pr.id, pr.code, pr.title, pr.status, pr.is_archived, pr.pi_id, pp.role
         FROM project_people pp JOIN projects pr ON pr.id = pp.project_id WHERE pp.person_id = ?
         UNION
         SELECT pr.id, pr.code, pr.title, pr.status, pr.is_archived, pr.pi_id, '' AS role FROM projects pr
         WHERE pr.pi_id = ? AND pr.id NOT IN (SELECT project_id FROM project_people WHERE person_id = ?)
         ORDER BY 2`, [p.id, p.id, p.id])
        .map((r) => ({ id: r.id, code: r.code, title: r.title, status: r.status, isArchived: bool(r.is_archived), role: r.role || '', isPi: r.pi_id === p.id }));
      const training = DB.listPersonTraining(p.id).map((t) => ({
        id: t.id, instrument: ref(t.instrument_id, t.instrument_name, t.instrument_retired), level: t.level || '',
        trainedOn: t.trained_on || '', expiresOn: t.expires_on || '',
        trainer: refOrNull(t.trainer_id, t.trainer_name, t.trainer_retired), note: t.note || '',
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
        mobile: p.mobile || '', campus: p.campus || '', note: p.note || '',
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
    description: 'Look up instruments by name, to turn "the confocal" into an id. Matching is case-insensitive and finds the text anywhere in the name, modality or location. Each result has the id (use it as instrumentId or instrumentLines.instrumentId when booking), its status (Maintenance or Down means a booking will ask for confirmation), what it costs and per what (costUnit "time" is per hour; anything else is per amount entered on the booking), and the booking limits it carries (shortest and longest session, gap between sessions, notice needed; 0 means no limit). Retired instruments are left out unless includeRetired is true.',
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: 'Text to look for in the name, modality or location. Leave out to list all.' },
        status: { type: 'string', maxLength: 100, description: 'Only instruments with exactly this status (case-insensitive). See lists.get "instrument-status".' },
        includeRetired: { type: 'boolean', description: 'True to include retired instruments. Default false.' },
        limit: LIMIT
      }
    },
    run(input) {
      const where = ['1=1']; const params = [];
      if (input.query && input.query.trim()) {
        const pat = likePattern(input.query);
        where.push(`(${likeCol('i.name')} OR ${likeCol('i.kind')} OR ${likeCol('i.location')})`);
        params.push(pat, pat, pat);
      }
      if (input.status && input.status.trim()) { where.push('LOWER(TRIM(COALESCE(i.status,\'\'))) = ?'); params.push(input.status.trim().toLowerCase()); }
      if (!input.includeRetired) where.push('COALESCE(i.is_retired,0) = 0');
      const res = page({
        select: 'SELECT i.*', from: 'FROM instruments i', where: 'WHERE ' + where.join(' AND '), params,
        order: 'i.name COLLATE NOCASE, i.id'
      }, lim(input), instrumentRow);
      return listResult(res, 'instrument');
    }
  });

  Commands.define({
    name: 'instruments.schedule',
    title: 'Instrument Schedule',
    description: 'What is already booked on one instrument between two dates (both days included, at most 62 days apart), so a new booking can pick a free time. Cancelled bookings are not shown: a cancellation frees the slot. Each result gives the booking id, title, date and start and end times (blank times mean the booking has no times). Use the id from instruments.find; see bookings.get for the full detail of one booking.',
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        instrumentId: { type: 'integer', description: 'The instrument\'s id, from instruments.find.' },
        from: DATE('First day, YYYY-MM-DD.'),
        to: DATE('Last day, YYYY-MM-DD (included). At most 62 days after from.'),
        limit: LIMIT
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
        order: 'm.date, m.start_time, m.id'
      }, lim(input), (m) => ({ id: m.id, title: m.title, date: m.date || '', start: m.start_time || '', end: m.end_time || '', projectId: m.project_id }));
      return { message: pluralMsg(res.items.length, res.total, 'booking') + ` on ${inst.name}`, data: Object.assign({ instrument: ref(inst.id, inst.name, inst.is_retired), from: input.from, to: input.to }, res) };
    }
  });

  /* ================================================================ projects */

  Commands.define({
    name: 'projects.find',
    title: 'Find Projects',
    description: 'Look up projects by code, title or PI name, to turn "the STORM project" into an id. Matching is case-insensitive and finds the text anywhere. Each result has the id (use it as projectId in booking, service entry, milestone and team commands), the code, title, status and the PI. Archived projects are left out unless includeArchived is true; adding new work to an archived project needs a person\'s confirmation.',
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: 'Text to look for in the code, title or PI name. Leave out to list all.' },
        status: { type: 'string', maxLength: 100, description: 'Only projects with exactly this status (case-insensitive). See lists.get "project-status".' },
        includeArchived: { type: 'boolean', description: 'True to include archived projects. Default false.' },
        limit: LIMIT
      }
    },
    run(input) {
      const where = ['1=1']; const params = [];
      if (input.query && input.query.trim()) {
        const pat = likePattern(input.query);
        where.push(`(${likeCol('p.code')} OR ${likeCol('p.title')} OR ${likeCol('pi.name')})`);
        params.push(pat, pat, pat);
      }
      if (input.status && input.status.trim()) { where.push('LOWER(TRIM(COALESCE(p.status,\'\'))) = ?'); params.push(input.status.trim().toLowerCase()); }
      if (!input.includeArchived) where.push('COALESCE(p.is_archived,0) = 0');
      const res = page({
        select: 'SELECT p.id, p.code, p.title, p.status, p.is_archived, p.pi_id, pi.name AS pi_name, pi.is_retired AS pi_retired',
        from: 'FROM projects p LEFT JOIN people pi ON pi.id = p.pi_id', where: 'WHERE ' + where.join(' AND '), params,
        order: 'p.code COLLATE NOCASE, p.id'
      }, lim(input), (p) => ({
        id: p.id, code: p.code, title: p.title, status: p.status || '', isArchived: bool(p.is_archived),
        pi: refOrNull(p.pi_id, p.pi_name, p.pi_retired), piName: p.pi_id == null ? '' : UI.retiredName(p.pi_name, p.pi_retired)
      }));
      return listResult(res, 'project');
    }
  });

  Commands.define({
    name: 'projects.get',
    title: 'Get Project',
    description: 'Everything about one project, by the id from projects.find: its details, PI, team with roles, linked instruments, milestones (with owners, status, due date and whether each is overdue today), custom fields, research outputs, grant, and a cost summary of the bookings and service entries billed to it. The cost summary counts every booking and service entry except those cancelled with the charge waived. Works for archived projects too, flagged as archived.',
    readOnly: true,
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The project\'s id, from projects.find.' } }, required: ['id'] },
    run(input, h) {
      const p = h.need('projects', input.id, 'Project');
      const today = h.today();
      const pi = p.pi_id == null ? null : DB.row('SELECT id, name, is_retired FROM people WHERE id=?', [p.pi_id]);
      const team = DB.rows(`SELECT pe.id, pe.name, pe.is_retired, pp.role FROM project_people pp JOIN people pe ON pe.id = pp.person_id
                            WHERE pp.project_id=? ORDER BY pe.name COLLATE NOCASE, pe.id`, [p.id])
        .map((r) => Object.assign(ref(r.id, r.name, r.is_retired), { role: r.role || '', isPi: r.id === p.pi_id }));
      const instruments = DB.rows(`SELECT i.id, i.name, i.is_retired, i.kind, i.status FROM project_instruments pi JOIN instruments i ON i.id = pi.instrument_id
                                   WHERE pi.project_id=? ORDER BY i.name COLLATE NOCASE, i.id`, [p.id])
        .map((r) => Object.assign(ref(r.id, r.name, r.is_retired), { modality: r.kind || '', status: r.status || '' }));
      const msRows = DB.rows('SELECT * FROM milestones WHERE project_id=? ORDER BY due_date IS NULL, due_date, id', [p.id]);
      const owners = new Map(); const msInst = new Map();
      DB.rows(`SELECT mo.milestone_id, pe.id, pe.name, pe.is_retired FROM milestone_owners mo JOIN people pe ON pe.id = mo.person_id
               JOIN milestones m ON m.id = mo.milestone_id WHERE m.project_id=? ORDER BY pe.name COLLATE NOCASE, pe.id`, [p.id])
        .forEach((r) => { if (!owners.has(r.milestone_id)) owners.set(r.milestone_id, []); owners.get(r.milestone_id).push(ref(r.id, r.name, r.is_retired)); });
      DB.rows(`SELECT mi.milestone_id, i.id, i.name, i.is_retired FROM milestone_instruments mi JOIN instruments i ON i.id = mi.instrument_id
               JOIN milestones m ON m.id = mi.milestone_id WHERE m.project_id=? ORDER BY i.name COLLATE NOCASE, i.id`, [p.id])
        .forEach((r) => { if (!msInst.has(r.milestone_id)) msInst.set(r.milestone_id, []); msInst.get(r.milestone_id).push(ref(r.id, r.name, r.is_retired)); });
      const milestones = msRows.map((m) => ({
        id: m.id, name: m.name, dueDate: m.due_date || '', status: m.status || '', note: m.note || '',
        // Overdue = not done and due before today — the same rule as DB.projectFlags.
        isOverdue: !!(m.due_date && m.status !== 'done' && m.due_date < today),
        owners: owners.get(m.id) || [], instruments: msInst.get(m.id) || []
      }));
      const customFields = DB.rows('SELECT id, key, value FROM kv WHERE project_id=? ORDER BY id', [p.id]).map((r) => ({ id: r.id, key: r.key, value: r.value }));
      const outputs = DB.rows('SELECT * FROM project_outputs WHERE project_id=? ORDER BY id', [p.id]).map((o) => ({
        id: o.id, type: o.type || '', title: o.title || '', reference: o.reference || '', date: o.date || '', note: o.note || '',
        doi: o.doi || '', url: o.url || '', authors: o.authors || '', acknowledgesFacility: bool(o.acknowledges_facility), fileId: o.file_id == null ? null : o.file_id
      }));
      const g = p.grant_id == null ? null : DB.row('SELECT id, name, number, is_retired FROM grants WHERE id=?', [p.grant_id]);
      const grant = g ? Object.assign(ref(g.id, g.name, g.is_retired), { number: g.number || '' }) : (p.grant_id == null ? null : { id: p.grant_id, name: '', displayName: '', isRetired: false, number: '' });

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
      const bk = sum(DB.rows('SELECT is_cancelled, billing_retained, total_cost FROM meetings WHERE project_id=? ORDER BY date, id', [p.id]));
      const se = sum(DB.rows('SELECT is_cancelled, billing_retained, total_cost FROM service_entries WHERE project_id=? ORDER BY date, id', [p.id]));
      const cost = { bookings: bk, serviceEntries: se, total: UI.round2(bk.total + se.total) };

      const project = {
        id: p.id, code: p.code, title: p.title, status: p.status || '', priority: p.priority || '', funding: p.funding || '',
        modality: p.modality || '', sample: p.sample || '', flags: p.flags || '', tags: p.tags || '',
        startDate: p.start_date || '', endDate: p.end_date || '', notes: p.notes || '',
        isArchived: bool(p.is_archived), archivedAt: p.archived_at || '',
        pi: pi ? ref(pi.id, pi.name, pi.is_retired) : null
      };
      return { id: p.id, message: `${p.code} — ${p.title}`, data: { project, team, instruments, milestones, customFields, outputs, grant, cost, asOf: today } };
    }
  });

  /* ================================================================ bookings */

  Commands.define({
    name: 'bookings.list',
    title: 'List Bookings',
    description: 'The bookings between two dates (both days included, at most 366 days apart), newest information first by date: id, title, date, times, project (null for a booking that belongs to no project), category, attendees, instruments, staff, the saved total, and whether it is cancelled and whether the charge was kept. Use it to see what is on the calendar, to find a booking\'s id before bookings.get, or to answer "what did Dana book last month". Narrow it with projectId, instrumentId or personId (an attendee or a staff member). Cancelled bookings are left out unless includeCancelled is true. Ids of people, instruments and projects come from people.find, instruments.find and projects.find.',
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        from: DATE('First day, YYYY-MM-DD.'),
        to: DATE('Last day, YYYY-MM-DD (included). At most 366 days after from.'),
        projectId: { type: 'integer', description: 'Only bookings of this project.' },
        instrumentId: { type: 'integer', description: 'Only bookings that use this instrument.' },
        personId: { type: 'integer', description: 'Only bookings this person attended or staffed.' },
        includeCancelled: { type: 'boolean', description: 'True to include cancelled bookings. Default false.' },
        limit: LIMIT
      },
      required: ['from', 'to']
    },
    run(input, h) {
      checkRange(h, input.from, input.to, MAX_BOOKING_LIST_DAYS);
      const where = ['m.date >= ?', 'm.date <= ?']; const params = [input.from, input.to];
      if (input.projectId != null) { where.push('m.project_id = ?'); params.push(input.projectId); }
      if (input.instrumentId != null) { where.push('EXISTS (SELECT 1 FROM meeting_instruments x WHERE x.meeting_id = m.id AND x.instrument_id = ?)'); params.push(input.instrumentId); }
      if (input.personId != null) {
        where.push('(EXISTS (SELECT 1 FROM meeting_people x WHERE x.meeting_id = m.id AND x.person_id = ?) OR EXISTS (SELECT 1 FROM meeting_staff y WHERE y.meeting_id = m.id AND y.person_id = ?))');
        params.push(input.personId, input.personId);
      }
      if (!input.includeCancelled) where.push('m.is_cancelled = 0');
      const q = { select: BOOKING_SELECT, from: BOOKING_FROM, where: 'WHERE ' + where.join(' AND '), params, order: 'm.date, m.start_time, m.id' };
      const total = DB.row(`SELECT COUNT(*) AS c ${q.from} ${q.where}`, q.params).c;
      const found = DB.rows(`${q.select} ${q.from} ${q.where} ORDER BY ${q.order} LIMIT ?`, q.params.concat([lim(input)]));
      const ids = found.map((r) => r.id);
      const ppl = bookingPeople(ids); const ins = bookingInstruments(ids); const stf = bookingStaff(ids);
      const res = { items: found.map((r) => bookingSummary(r, ppl, ins, stf)), total, truncated: total > found.length };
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
      const ppl = bookingPeople([m.id]); const ins = bookingInstruments([m.id]); const stf = bookingStaff([m.id]);
      const booking = {
        id: m.id, title: m.title, date: m.date || '', start: m.start_time || '', end: m.end_time || '',
        project: projectRef(m), category: m.category || '', tags: m.tags || '', note: m.note || '', actions: m.actions || '', link: m.link || '',
        grant: m.grant_id == null ? null : { id: m.grant_id, name: m.grant_name == null ? '' : m.grant_name, displayName: UI.retiredName(m.grant_name, m.grant_retired), isRetired: !!m.grant_retired },
        groupOrg: m.group_org || '', groupDiscountPct: Number(m.group_discount_pct) || 0, manualDiscountPct: Number(m.discount_pct) || 0,
        tier: m.tier_id == null ? null : { id: m.tier_id, name: m.tier_name == null ? '' : m.tier_name, overheadPct: m.tier_overhead_pct == null ? null : Number(m.tier_overhead_pct) },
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
    description: 'Look up grants by name or number, to get the id a booking, service entry or project takes as grantId. Matching is case-insensitive and finds the text anywhere. Retired grants are left out unless includeRetired is true; a retired grant cannot be put on new work.',
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: 'Text to look for in the grant name or number. Leave out to list all.' },
        includeRetired: { type: 'boolean', description: 'True to include retired grants. Default false.' },
        limit: LIMIT
      }
    },
    run(input) {
      const where = ['1=1']; const params = [];
      if (input.query && input.query.trim()) {
        const pat = likePattern(input.query);
        where.push(`(${likeCol('g.name')} OR ${likeCol('g.number')})`);
        params.push(pat, pat);
      }
      if (!input.includeRetired) where.push('COALESCE(g.is_retired,0) = 0');
      const res = page({
        select: 'SELECT g.*', from: 'FROM grants g', where: 'WHERE ' + where.join(' AND '), params, order: 'g.name COLLATE NOCASE, g.id'
      }, lim(input), (g) => Object.assign(ref(g.id, g.name, g.is_retired), { number: g.number || '', note: g.note || '' }));
      return listResult(res, 'grant');
    }
  });

  Commands.define({
    name: 'serviceEntries.list',
    title: 'List Service Entries',
    description: 'Billable work logged outside any booking (technician time, sample preparation, per-item charges), newest first. Each has the id, date, description, quantity, unit, rate, saved total, the project, staff member, instrument and grant, and whether it is cancelled and whether the charge was kept. Filter by dates (both optional, both days included) or by projectId. Cancelled entries are left out unless includeCancelled is true.',
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        from: OPT_DATE('Only entries on or after this day, YYYY-MM-DD.'),
        to: OPT_DATE('Only entries on or before this day, YYYY-MM-DD.'),
        projectId: { type: 'integer', description: 'Only entries of this project, from projects.find.' },
        includeCancelled: { type: 'boolean', description: 'True to include cancelled entries. Default false.' },
        limit: LIMIT
      }
    },
    run(input, h) {
      checkRange(h, input.from, input.to, 0);
      const where = ['1=1']; const params = [];
      if (input.from) { where.push('se.date >= ?'); params.push(input.from); }
      if (input.to) { where.push('se.date <= ?'); params.push(input.to); }
      if (input.projectId != null) { where.push('se.project_id = ?'); params.push(input.projectId); }
      if (!input.includeCancelled) where.push('COALESCE(se.is_cancelled,0) = 0');
      const res = page({
        select: `SELECT se.*, p.code AS project_code, p.title AS project_title, pe.name AS person_name, pe.is_retired AS person_retired,
                        i.name AS instrument_name, i.is_retired AS instrument_retired, g.name AS grant_name, g.is_retired AS grant_retired`,
        from: `FROM service_entries se LEFT JOIN projects p ON p.id = se.project_id LEFT JOIN people pe ON pe.id = se.person_id
               LEFT JOIN instruments i ON i.id = se.instrument_id LEFT JOIN grants g ON g.id = se.grant_id`,
        where: 'WHERE ' + where.join(' AND '), params, order: 'se.date DESC, se.id DESC'
      }, lim(input), (e) => ({
        id: e.id, date: e.date || '', description: e.description || '', qty: Number(e.qty) || 0, unit: e.unit || '', rate: Number(e.rate) || 0,
        total: Number(e.total_cost) || 0, project: projectRef(e),
        person: refOrNull(e.person_id, e.person_name, e.person_retired), instrument: refOrNull(e.instrument_id, e.instrument_name, e.instrument_retired),
        grant: refOrNull(e.grant_id, e.grant_name, e.grant_retired),
        isCancelled: bool(e.is_cancelled), billingRetained: bool(e.billing_retained), countsTowardCosts: counts(e)
      }));
      return listResult(res, 'service entry');
    }
  });

  /* ================================================================ lists */

  // The values a field accepts. Managed lists come from DB.vocabList (built-ins plus the facility's
  // own terms, "Other" removed — it is the form's add-a-term button, never a storable value); the
  // fixed lists come straight from CONST.
  const managed = (category) => () => DB.vocabList(category).filter((t) => t !== 'Other');
  const fixed = (key) => () => (global.CONST[key] || []).filter((t) => t !== 'Other');
  const LISTS = {
    'project-status': { about: 'Status of a project.', get: managed('STATUS') },
    'priority': { about: 'Priority of a project.', get: fixed('PRIORITY') },
    'funding': { about: 'Funding source of a project.', get: managed('FUNDING') },
    'project-role': { about: 'Role of a person on a project team.', get: managed('ROLE') },
    'modality': { about: 'Modality / technique of a project or an instrument.', get: managed('MODALITY') },
    'sample-type': { about: 'Sample type of a project.', get: managed('SAMPLE') },
    'project-flags': { about: 'Flags a project can carry.', get: fixed('FLAGS') },
    'person-position': { about: 'Position / Role of a person (the type field).', get: managed('PERSON_TYPES') },
    'instrument-status': { about: 'Status of an instrument.', get: fixed('INSTRUMENT_STATUS') },
    'cost-unit': { about: 'What an instrument is billed per. "time" is per hour; the others are per amount typed on the booking.', get: managed('UNIT') },
    'booking-category': { about: 'Category of a booking.', get: managed('BOOKING_CATEGORY') },
    'service-unit': { about: 'Unit of a service entry.', get: managed('SERVICE_UNIT') },
    'output-type': { about: 'Type of a research output.', get: managed('OUTPUT_TYPE') },
    'milestone-status': { about: 'Status of a milestone.', get: fixed('MS_STATUS') },
    'training-level': { about: 'Level of an instrument training record.', get: fixed('TRAINING_LEVELS') },
    'labs': { about: 'Labs / groups the facility knows (organization of a person, groupOrg of a booking).', get: () => DB.listAllOrgNames() },
    'departments': { about: 'Departments the facility knows.', get: () => {
      const set = new Set(DB.vocabList('DEPT').filter((t) => t !== 'Other'));
      DB.rows("SELECT DISTINCT department AS d FROM people WHERE department IS NOT NULL AND TRIM(department) != ''").forEach((r) => set.add(r.d));
      return [...set].sort((a, b) => a.localeCompare(b));
    } },
    'booking-tags': { about: 'Tags already used on bookings, most used first.', get: () => DB.bookingTagCounts().map((t) => t.tag) }
  };
  const LIST_NAMES = Object.keys(LISTS);

  Commands.define({
    name: 'lists.get',
    title: 'Get Allowed Values',
    description: 'The values a field accepts, so you can send a valid one instead of guessing: statuses, priorities, roles, positions, modalities, booking categories, cost units, training levels, output types, the labs the facility knows, and so on. Send a name to get that list; send nothing to get the names of all lists and what each is for. A value outside its list is refused by the command that stores it.',
    readOnly: true,
    input: {
      type: 'object',
      properties: { name: { type: 'string', enum: LIST_NAMES, description: 'Which list. Leave out to see every list name.' } }
    },
    run(input) {
      if (input.name == null) {
        const lists = LIST_NAMES.map((n) => ({ name: n, about: LISTS[n].about }));
        return { message: `${lists.length} lists`, data: { lists } };
      }
      const values = LISTS[input.name].get();
      return { message: `${values.length} value${values.length === 1 ? '' : 's'} in ${input.name}`, data: { name: input.name, about: LISTS[input.name].about, values } };
    }
  });

  /* ================================================================ change log */

  Commands.define({
    name: 'changes.list',
    title: 'Recent Changes',
    description: 'The most recent changes made to the facility\'s records, newest first: when, who made it (actor "ui" = a person in the app, "ai" = the assistant), which command, which record (entity and entityId) and a one-line summary. Use it to answer "what changed", to check that something you did was recorded, or to find the id of a record just created. Filter by actor, command name, entity (for example "meetings") or entityId.',
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        limit: LIMIT,
        actor: { type: 'string', enum: ['ui', 'ai'], description: '"ui" for changes made in the app, "ai" for changes made by the assistant.' },
        command: { type: 'string', maxLength: 100, description: 'Only changes made by this command, for example "people.create".' },
        entity: { type: 'string', maxLength: 100, description: 'Only changes to this kind of record, for example "people" or "meetings".' },
        entityId: { type: 'integer', description: 'Only changes to the record with this id (best combined with entity).' }
      }
    },
    run(input) {
      const where = ['1=1']; const params = [];
      if (input.actor) { where.push('actor = ?'); params.push(input.actor); }
      if (input.command && input.command.trim()) { where.push('command = ?'); params.push(input.command.trim()); }
      if (input.entity && input.entity.trim()) { where.push('entity = ?'); params.push(input.entity.trim()); }
      if (input.entityId != null) { where.push('entity_id = ?'); params.push(input.entityId); }
      const res = page({
        select: 'SELECT *', from: 'FROM change_log', where: 'WHERE ' + where.join(' AND '), params, order: 'id DESC'
      }, lim(input), (c) => {
        let inp = c.input;
        try { inp = JSON.parse(c.input); } catch (_) { /* keep the stored text */ }
        return { id: c.id, at: c.at, actor: c.actor, command: c.command, entity: c.entity || '', entityId: c.entity_id == null ? null : c.entity_id, summary: c.summary || '', input: inp };
      });
      return listResult(res, 'change');
    }
  });
})(window);
