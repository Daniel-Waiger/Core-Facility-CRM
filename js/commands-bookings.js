/* commands-bookings.js — Bookings: price, check conflicts, create (with repeats), edit, cancel, reinstate.
 *
 * Part of the command layer; see js/commands.js for the contract every command follows.
 *
 * This is where money is computed and where an instrument's or a staff member's slot is held, so
 * every rule below carries the id it comes from:
 *   - G1…G16, B1…B16   docs/plans/1.14.0-command-layer/rulings.md (binding)
 *   - BK-nn            audit-bookings-a.md (what the code at 8f71ff7 does, rule by rule)
 *   - FB/PC/CT/CE/LB-nn audit-bookings-b.md (the same code, read from the form side)
 * A comment "moved from app.js <fn>" names the original the dialog rewire will delete.
 *
 * Pure arithmetic is CALLED, never copied: UI.computeBookingBOM (every money figure),
 * UI.hoursBetween / UI.timeToMinutes / UI.billableStaffHours (hours), UI.round2,
 * UI.bookingPricedInputsChanged (the frozen-snapshot decision). Rates are resolved by DB:
 * DB.resolveOverheadForOrg, DB.resolveInstrumentCost, DB.categoryPolicy, DB.getGroupDiscount,
 * DB.getConfigNum. `priceBooking` below is the ONE place those are put together, and
 * bookings.price, bookings.create and bookings.update all go through it — so the dialog's live
 * total, what a save stores, and what an outside caller is quoted cannot drift apart (B16).
 *
 * There is deliberately no bookings.delete: the dialog's "Cancel Booking" button inside the edit
 * dialog (deleteBookingFromModal) only calls cancelBooking, so deleting an empty booking is the
 * first branch of bookings.cancel (B13).
 */
(function (global) {
  'use strict';

  const Commands = global.Commands;
  const DB = global.DB;
  const UI = global.UI;

  // moved from app.js MAX_RECURRING_OCCURRENCES — a sanity backstop against a typo'd "until"
  // date decades out (BK-15, B9).
  const MAX_RECURRING_OCCURRENCES = 52;

  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined;
  const clean = (v) => String(v == null ? '' : v).trim();
  const placeholders = (list) => list.map(() => '?').join(',');
  const isTimeBilled = (inst) => (inst.cost_unit || 'time') === 'time';

  /* ---------------- Input schema ----------------
     One table of fields, read by price, create and update, so a field cannot be accepted by one
     and forgotten by another. Dates and times are checked for shape here (G3: a real calendar
     day, a zero-padded 24-hour HH:MM — which also closes LB-12, where '9:00' slipped past the
     overlap check's string comparison and double-booked an instrument). Rules the dialog words
     itself ("Booking title required", "Date is required") stay in the handlers. */
  const INSTRUMENT_ITEM = {
    type: 'object',
    properties: {
      id: { type: 'integer', description: 'The instrument\'s id.' },
      amount: { type: 'number', description: 'Quantity billed for an instrument charged per unit (per sample, per gram, …). Ignored, and stored as 0, for an instrument charged by time — its charge comes from the booking\'s start and end. Cannot be negative.' }
    },
    required: ['id'],
    additionalProperties: false
  };
  const STAFF_ITEM = {
    type: 'object',
    properties: {
      id: { type: 'integer', description: 'The facility staff member\'s person id.' },
      start: { type: ['string', 'null'], format: 'time', description: 'Start of the time billed for this person (HH:MM). Give both start and end, or neither (blank or null) to bill the whole booking. Must lie inside the booking\'s own start–end. When editing, leave a time out to keep what is stored for a person already on the booking.' },
      end: { type: ['string', 'null'], format: 'time', description: 'End of the time billed for this person (HH:MM), or blank / null.' }
    },
    required: ['id'],
    additionalProperties: false
  };

  const FIELDS = {
    title: { type: 'string', description: 'What the session is, for example "Confocal imaging, live cells". Required when creating a booking; an edit cannot make it blank.' },
    date: { type: 'string', format: 'date', description: 'The day of the session, YYYY-MM-DD (a local calendar day). Required when creating a booking; an edit cannot make it blank. Past days are allowed, for logging a session after the fact.' },
    start: { type: ['string', 'null'], format: 'time', description: 'Start time, HH:MM (24-hour), or blank / null for none. Give start and end together or not at all; a booking with any instrument or staff member must have both.' },
    end: { type: ['string', 'null'], format: 'time', description: 'End time, HH:MM (24-hour), after the start, or blank / null for none.' },
    projectId: { type: ['integer', 'null'], description: 'The project this session is billed to, or null for facility-wide work. Booking onto an archived project asks for confirmation first.' },
    grantId: { type: ['integer', 'null'], description: 'The grant this session is billed against, or null. A retired grant cannot be newly chosen.' },
    groupOrg: { type: 'string', description: 'The lab / group being billed: blank, or a lab the facility already knows (a lab on someone\'s record, or one on the Labs list). It decides the lab\'s standing group discount and its pricing tier.' },
    category: { type: 'string', description: 'Booking category from the facility\'s category list (for example "assisted session"), or blank. Some categories bill staff at a reduced percent or require a facility staff member.' },
    note: { type: 'string', description: 'Session notes. May contain simple formatting (bold, italic, lists); anything else is removed before storing.' },
    actions: { type: 'string', description: 'Next steps / action items, plain text.' },
    tags: { type: 'array', items: { type: 'string' }, description: 'Free-form tags. Blank and repeated tags are dropped. A tag the facility\'s tag list already has (lists.get "booking-tags") is simply used. A tag that is not on the list is kept on this booking only, as a one-off tag, and is not offered for other bookings; only a person with Admin Mode in the app can add a tag to the list. When sent on an edit, this list replaces the booking\'s tags.' },
    attendeeIds: { type: 'array', items: { type: 'integer' }, uniqueItems: true, description: 'People attending (researchers using the session), by person id. Never billed. A retired person cannot be newly added.' },
    instruments: { type: 'array', items: INSTRUMENT_ITEM, description: 'Instruments used, each with its id and (for per-unit instruments) the amount. A retired instrument cannot be newly added; each instrument may appear once.' },
    staff: { type: 'array', items: STAFF_ITEM, description: 'Facility staff running or supporting the session, billed by the hour (at least one hour each, rounded up). Only people marked as facility staff can be newly added; each person may appear once.' },
    manualDiscountPct: { type: 'number', description: 'Manual discount percent on instrument time, 0–100 (anything outside is refused). Only Admin Mode can set or change it.' },
    groupDiscount: { type: 'string', enum: ['apply', 'revoke'], description: 'Admin Mode only. "revoke" removes the lab\'s group discount from this booking; "apply" puts the lab\'s current standing discount back. Omit to keep the usual rule: a new booking gets the lab\'s standing discount, an edit keeps the discount it was saved with unless the lab changes.' },
    categoryDiscount: { type: 'string', enum: ['apply', 'revoke'], description: 'Admin Mode only. "revoke" removes the booking category\'s default discount from this booking, so it bills normally (say why in the note); "apply" puts the category\'s current default discount back. Omit to keep the usual rule: a new booking gets its category\'s default discount (categories.get), an edit keeps the category discount it was saved with unless the category changes. The category discount is taken off the staff lines only, after the lab\'s and the manual discount; instruments are charged in full unless Admin Mode approves the discount for them too (categoryDiscountInstruments). Overhead and tax follow it, so a staff-only booking discounted 100 percent totals 0. "revoke" also withdraws an approval for the instruments.' },
    categoryDiscountInstruments: { type: 'boolean', description: 'Admin Mode only, to change it. true approves the booking category\'s discount on this booking\'s instrument lines too (time-billed and per-unit, after the lab\'s and the manual discount); false withdraws that approval, so the instruments are charged in full. Without an approval, which is the usual case, the category discount covers staff time only. The approval is kept with the booking and covers the instruments\' charge as it stood when it was given: an edit that raises that charge (an instrument added, a longer booking, a larger amount, a lab with a smaller discount) drops it, so the instruments are charged in full, unless Admin Mode keeps it (sending true again without Admin Mode is refused); an edit that leaves that charge the same or lowers it keeps it. It is also dropped when the category changes (send true again, in Admin Mode, in the same request to keep it) and by categoryDiscount "revoke" (sending true together with "revoke" is refused). Omit to keep what the booking holds.' }
  };
  const REPEAT_FIELDS = {
    repeatWeeks: { type: 'integer', description: 'Repeat every N weeks, at least 1 (default 1). Used only with repeatUntil.' },
    repeatUntil: { type: ['string', 'null'], format: 'date', description: 'Repeat the booking until this day (inclusive), YYYY-MM-DD, on or after the booking date. Each occurrence becomes its own independent booking; at most 52 are created at once, and every occurrence must be free before any is created. Blank or null means no repeat.' }
  };
  const ID_FIELD = { id: { type: 'integer', description: 'The booking\'s id.' } };

  /* ---------------- Reading what is stored ---------------- */

  // "9:00" and "09:00" are the same time. An older version could store a time without its leading zero; the time box cannot
  // show one, and the schema only accepts the padded form, so the dialog sends "09:00" for a stored "9:00". A time the
  // person did not change must stay exactly as stored, so a sent time that is the stored one apart from the padding is the
  // stored text (sameStoredTime); one the person really changed is stored padded, as it arrives.
  const padTime = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t == null ? '' : t)); return m ? (m[1].length === 1 ? '0' : '') + m[1] + ':' + m[2] : String(t == null ? '' : t); };
  // The same, as SQL for a stored time column: "9:00" would sort after "10:00" as text.
  const PADDED = (col) => DB.timeOrder(col);   // one expression for every ORDER BY and comparison on a time column (js/db.js)
  const sameTimeText =(a, b) => padTime(a) === padTime(b);
  const sameStoredTime = (sent, stored) => !!sent && !!stored && sent !== stored && sameTimeText(sent, stored);

  // The booking as stored, plus its three lists, in the shape a caller sends.
  function loadCurrent(h, id) {
    const row = h.need('meetings', id, 'Booking');
    return {
      row,
      attendeeIds: DB.rows('SELECT person_id AS id FROM meeting_people WHERE meeting_id=? ORDER BY person_id', [id]).map((r) => r.id),
      instruments: DB.rows('SELECT instrument_id AS id, amount FROM meeting_instruments WHERE meeting_id=? ORDER BY instrument_id', [id])
        .map((r) => ({ id: r.id, amount: Number(r.amount) || 0 })),
      staff: DB.rows('SELECT person_id AS id, start_time AS start, end_time AS end FROM meeting_staff WHERE meeting_id=? ORDER BY person_id', [id])
        .map((r) => ({ id: r.id, start: r.start || '', end: r.end || '' }))
    };
  }

  /* The booking's slot (date, start, end) as a save and the live clash line must BOTH read it, from ONE function so they cannot drift
     (third review of 1.16.1): a field that is MISSING from what was sent is the STORED value, exactly as an edit means it. The Edit
     dialog leaves a field out when its box cannot show the stored text (a date stored "2026/06/10", a start stored "9:7"), so a line
     that read a missing field as blank would say "No conflicts" about a slot Save then refuses. A field that is sent, blank or null
     included, is what was sent. A time that is the stored one apart from its leading zero IS the stored one (sameStoredTime).
     With no stored booking (a new one) a missing field is blank. */
  function slotOf(input, s) {
    const pick = (key, stored) => (has(input, key) ? input[key] : (s ? stored : ''));
    const slot = {
      date: clean(pick('date', s && s.date)),
      start: pick('start', s && (s.start_time || '')) || '',
      end: pick('end', s && (s.end_time || '')) || ''
    };
    if (s) {
      if (sameStoredTime(slot.start, s.start_time)) slot.start = s.start_time;
      if (sameStoredTime(slot.end, s.end_time)) slot.end = s.end_time;
    }
    return slot;
  }
  // Whether the slot is where the stored booking already holds it (the date and both times), judged by the one rule a save and the live line share.
  const slotAsStored = (s, slot) => (s.date || '') === slot.date && (s.start_time || '') === slot.start && (s.end_time || '') === slot.end;
  // Whether advance notice is asked again: not when neither the date nor the start time moves.
  const noticeKept = (s, slot) => (s.date || '') === slot.date && (s.start_time || '') === slot.start;

  // Input overlaid on what is stored (G5). With no `cur` (create) the defaults are the empty
  // New Booking dialog's. A list that is sent replaces the whole stored list; an omitted one is
  // kept. An omitted note or tag string is kept verbatim — not re-sanitised, not re-joined.
  function overlay(input, cur, h) {
    const s = cur ? cur.row : null;
    const pick = (key, fromStored, dflt) => (has(input, key) ? input[key] : (s ? fromStored : dflt));
    const slot = slotOf(input, s);
    const v = {
      title: h.line(pick('title', s && s.title, ''), 'title'), // G17: a single-line box
      date: slot.date,
      start: slot.start,
      end: slot.end,
      projectId: pick('projectId', s && s.project_id, null),
      grantId: pick('grantId', s && s.grant_id, null),
      groupOrg: h.line(pick('groupOrg', s && (s.group_org || ''), ''), 'groupOrg'),
      category: pick('category', s && (s.category || ''), '') || '',
      actions: h.line(pick('actions', s && (s.actions || ''), ''), 'actions'), // G17: a single-line box
      attendeeIds: (has(input, 'attendeeIds') ? input.attendeeIds : (cur ? cur.attendeeIds : [])).slice(),
      instruments: (has(input, 'instruments') ? input.instruments : (cur ? cur.instruments : []))
        .map((it) => ({ id: it.id, amount: Number(it.amount) || 0 })),
      // A staff entry that leaves out its start or end keeps what is stored for that person already on the booking (the Edit Booking dialog
      // leaves out a window time it could not show); a blank or null one is the whole booking window, as before. Someone new has no stored time.
      staff: (has(input, 'staff') ? input.staff : (cur ? cur.staff : []))
        .map((st) => {
          const was = cur ? cur.staff.find((x) => x.id === st.id) : null;
          const part = (k) => (has(st, k) || !was ? st[k] || '' : was[k]);
          return { id: st.id, start: part('start'), end: part('end') };
        }),
      groupDiscount: input.groupDiscount || '',
      categoryDiscount: input.categoryDiscount || '',
      // Whether the caller said anything about the lab (an edit that does not leaves the lab it holds alone).
      labSent: has(input, 'groupOrg'),
      // The lab text exactly as it arrived, before the single-line box's trimming: an exact echo of the stored text is "no change",
      // the same text without its stray spaces is a lab being chosen (checkLab).
      labRaw: has(input, 'groupOrg') ? input.groupOrg : undefined
    };
    if (s) {
      // (The booking's own times were read by slotOf.) A staff window that is the stored one apart from its padding is the stored one (see padTime).
      v.staff = v.staff.map((st) => {
        const was = cur.staff.find((x) => x.id === st.id);
        if (!was) return st;
        return { id: st.id, start: sameStoredTime(st.start, was.start) ? was.start : st.start, end: sameStoredTime(st.end, was.end) ? was.end : st.end };
      });
    }
    if (v.projectId == null) v.projectId = null;
    if (v.grantId == null) v.grantId = null;
    // B14: the note is HTML from the rich-text editor and is always sanitised before it is stored.
    // UI.sanitizeHtml('') is '' too; skipping the call for an empty note only spares a DOMParser.
    // The sanitiser turns an HTML entity such as &#x202E; into the real character, so what comes out is
    // cleaned and counted like the input was (H1): h.cleanText.
    v.note = has(input, 'note') ? (input.note ? h.cleanText(UI.sanitizeHtml(input.note), 'note', { html: true }) : '') : (s ? (s.note || '') : '');
    // BK-49: tags trimmed, blanks dropped, exact repeats dropped, case kept — UI.joinTags is the
    // dialog's own normaliser. G17: a tag is typed into a one-line box, so line breaks go first.
    // Title, actions and tags are plain text (B14).
    v.tags = has(input, 'tags') ? UI.joinTags(input.tags.map((t, i) => h.line(t, `tags[${i}]`))) : (s ? (s.tags || '') : '');
    return v;
  }

  /* The lab decides the discount, so the right lab is never a guess. In this order, the first that
     answers wins:
       0. the lab the booking already holds, when the value is that lab as the single-line box shows it
          (the stored text with its line breaks and outer spaces taken off, which is how every value
          arrives): the STORED spelling comes back untouched, so an old "BioLab " (a trailing space) is
          not turned into "BioLab", which may be another lab with another discount, by an edit of the title;
       1. the spelling the booking already holds, exactly, and then a lab on the list, exactly (every
          character, hidden ones included: "BioLab" is not "Bio" + a hidden character + "Lab");
       2. the same name with case, accents and hidden characters set aside. Labs that differ by more than
          capital letters and accents read the same that way (one has a hidden character the other has not):
          none is picked, the person is asked for the exact name. Labs that differ ONLY in capital letters
          ("BioLab" and "biolab") are picked between only when they bill identically, the same group
          discount and the same pricing tier: then it does not matter which, and the booking's own spelling
          is used if it is one of them, else the first. If they bill differently, none is picked either;
       3. only when no lab matches so far, the "_" the cleaner puts where a hidden character was (H1)
          is ignored too, so a name pasted with a direction mark around it ("_Bio Lab_") is still that lab.
     Two labs that differ only by an underscore ("Bio_Lab" and "BioLab") are never mixed up. */
  // What the single-line box makes of a stored text: h.line without the hidden-character check.
  const asLine = (v) => String(v == null ? '' : v).replace(/[\r\n\u2028\u2029]+/g, '').replace(/[\u000B\u000C]+/g, ' ').trim();
  // What an assistant whose contacts are hidden is told when a lab does not fit: the same sentence whichever way it failed (not on the
  // list, could be several, or could be two spellings of the one the booking holds), with the labs on the list, which are stored.
  // When the lab the booking holds is the very one that was refused (it differs from a lab on the list only by spaces), the list
  // would send the assistant round in a circle: that refusal says to leave the lab out to keep the one the booking holds.
  // The labs are listed in order of what is shown (h.byShown), never of the stored text, which can hold a contact value (the same order as lists.get).
  // The labs on the list are stored text, so they go in as pieces (Commands.pieces): each lab name is looked at on its own and never inside one
  // sentence with the code's words, where a contact value that runs across the joint could hide a lab name and so tell the assistant what it is.
  const LAB_NOTE = (h, labs, keepsOwn) => ({ assistant: { message: keepsOwn
    ? Commands.pieces('That lab does not match exactly one lab on the list. Send the exact name of one of: ', h.byShown(labs, (l) => l), ', or leave the lab out to keep the one this booking holds.')
    : Commands.pieces('That lab does not match exactly one lab on the list. Send the exact name of one of: ', h.byShown(labs, (l) => l), '.') } });

  function checkLab(value, h, s, sent, raw) {
    const stored = s && s.group_org ? s.group_org : null;
    const labs = h.labs();
    // A name that holds a hidden character is shown so that two look-alike names can be told apart.
    const shown = (l) => `"${l}"${Commands.hasHidden(l) ? ' (it holds a hidden character)' : ''}`;
    // Two labs on the list that differ only by spaces or a line break at an edge ("BioLab" and "BioLab" + a no-break space) read the same once the
    // single-line box has trimmed them, so a lab that was CHOSEN could never be told apart (third review of 1.16.1; ruling B19). The text as it ARRIVED,
    // before the trim, says which: for a person at the app, text that is exactly a lab on the list IS that lab (the select sends an option's text as it
    // is), so the booking moves to it and is re-priced. The assistant sends values without spaces around them, so a spelling it cannot give is a
    // choice it cannot make: it is refused, and the person changes the lab in the app. A value that is no lab on the list as it arrived falls through
    // to the rules below, and an untouched save (the exact echo of the stored text) is rule 0, which keeps the stored lab byte for byte.
    if (sent && typeof raw === 'string' && raw !== value && labs.includes(raw)) {
      if (h.ctx.actor !== 'ai') return raw;
      if (labs.includes(value)) {
        const keepsOwn = stored !== null && (stored === raw || stored === value);
        return h.fail('invalid-value', `"${value}" could be either of two labs on the list that differ only by spaces at an edge: ${shown(value)} or ${shown(raw)}. Every value is sent without spaces around it, so this cannot be said; ask a person to change it in the app.${keepsOwn ? ' Leave the lab out to keep the one this booking holds.' : ''}`, 'groupOrg', LAB_NOTE(h, labs, keepsOwn));
      }
    }
    // Rule 0, which also covers a stored lab that is nothing but spaces and a blank value.
    if (stored !== null && asLine(stored) === value) {
      // The Edit dialog sends the lab as stored until the person picks another (an exact echo: `raw` is the stored text, so nothing
      // moves). The same text without its stray spaces, when a lab on the list is spelled exactly so, is a lab being CHOSEN: a person
      // at the app moves the booking to the listed lab and it is re-priced (it used to answer "done" and change nothing). An outside
      // caller can leave the lab out to keep the one the booking holds: when it sends the trimmed spelling and a lab on the list has
      // exactly that spelling, it is choosing between two labs that differ only by spaces, which a value without spaces around it
      // cannot say, so the command does not pick one for it (it used to answer "done" and change nothing).
      if (sent && value && value !== stored && labs.includes(value)) {
        if (h.ctx.actor === 'ai') {
          return h.fail('invalid-value', `"${value}" could be the lab this booking holds, ${shown(stored)} (it has spaces or a line break around it), or the lab on the list, ${shown(value)}. Every value is sent without spaces around it, so leave the lab out to keep the one the booking holds, or ask a person to change it in the app.`, 'groupOrg', LAB_NOTE(h, labs, true));
        }
        if (raw !== stored) return value;
      }
      return stored;
    }
    if (!value) return '';
    if (stored !== null && stored === value) return stored;
    if (labs.includes(value)) return value;
    const ambiguous = (list) => h.fail('invalid-value', `"${value}" could be any of ${list.map(shown).join(', ')}. Send the exact name of the lab.`, 'groupOrg', LAB_NOTE(h, labs));
    const exact = Commands.fold(value);
    const same = labs.filter((l) => Commands.fold(l) === exact);
    if (stored !== null && !same.includes(stored) && Commands.fold(stored) === exact) same.push(stored);
    if (same.length) {
      // Labs that differ in a hidden character or an accent are different labs: none is picked.
      const spelling = (l) => String(l).normalize('NFC').trim().toLowerCase();
      if (new Set(same.map(spelling)).size > 1) return ambiguous(same);
      // What is left differs in capital letters only. The booking's own lab, sent in another case, is that
      // lab: nothing is being chosen. A lab being chosen: one match is that lab; several, only when they bill
      // the same (the same group discount and the same pricing tier), so that it does not matter which — the
      // first of them; otherwise none is picked and the person is asked.
      if (stored !== null && same.includes(stored)) return stored;
      const billing = (l) => `${DB.getGroupDiscount(l)}|${DB.getGroupTierId(l)}`;
      if (same.length > 1 && new Set(same.map(billing)).size > 1) return ambiguous(same);
      return same[0];
    }
    const loose = Commands.foldLoose(value);
    const near = labs.filter((l) => Commands.foldLoose(l) === loose);
    if (near.length === 1) return near[0];
    if (!near.length && stored !== null && Commands.foldLoose(stored) === loose) return stored;
    if (near.length > 1) return ambiguous(near);
    return h.fail('invalid-value', `"${value}" is not on the Group / Lab list. Choose one of: ${labs.map(shown).join(', ')}`, 'groupOrg', LAB_NOTE(h, labs));
  }

  function noRepeatedIds(h, list, field, what) {
    const seen = new Set();
    list.forEach((it, i) => {
      if (seen.has(it.id)) h.fail('duplicate', `${what} ${it.id} is listed more than once`, `${field}[${i}].id`);
      seen.add(it.id);
    });
  }

  /* Everything the form's pickers and selects prevent (G1), checked on the merged values. `cur` is
     the stored booking on an edit (so its own project, grant, lab, category and assignees stay
     acceptable even if they would not be offered today), null on create. `skipNegatives` skips
     B3's negative-amount check: for a cancelled booking (B11 forbids changing its amounts
     anyway) and for an edit that leaves every amount and the instrument list as stored (an old
     booking that holds a negative amount must stay editable — see changedParts).
     Normalises v.groupOrg, v.category and the instrument amounts in place. */
  function checkValues(v, h, cur, skipNegatives) {
    const s = cur ? cur.row : null;
    // BK-22 / FB-08: the project must exist. Whether it is archived is a confirmation (G8), asked
    // only after every refusal has had its chance — see askBeforeWriting. The project or grant a
    // booking already holds is not looked up again: a grant carries no link in the database, so an
    // old booking can name one that has since been deleted, and that must not block an edit.
    if (v.projectId != null && !(s && v.projectId === s.project_id)) h.need('projects', v.projectId, 'Project', 'projectId');
    // B7 / BK-23 / BK-24 / FB-09: an existing grant, not retired unless already on this booking.
    // The grant's Allowed Users list restricts nothing (rulings §5).
    if (!(s && v.grantId != null && v.grantId === s.grant_id)) {
      h.assignableOne('grants', v.grantId, { field: 'grantId', label: 'Grant', current: s ? s.grant_id : null });
    }
    // B4 / BK-25 / FB-19: blank, or a lab the Group / Lab select offers (h.labs — the one shared
    // list), or the one already stored. Compared with Commands.fold, so case, accents and stray
    // direction marks do not matter; what is stored is the stored value's own spelling (an edit
    // that re-sends the lab does not change it) or else the list's.
    v.groupOrg = checkLab(v.groupOrg, h, s, v.labSent, v.labRaw);
    // B6 / BK-36 / FB-18: a term on the booking-category list, exact match, or the stored value.
    v.category = h.vocab('BOOKING_CATEGORY', v.category, { field: 'category', label: 'Category', current: s ? (s.category || '') : null });
    // FB-10: a picker can never hold the same record twice.
    noRepeatedIds(h, v.instruments, 'instruments', 'Instrument');
    noRepeatedIds(h, v.staff, 'staff', 'Staff member');
    // B8 / FB-01, 04, 05, 08, 11: "not retired, or already on this booking"; staff must be
    // facility staff when newly added. A missing id is refused (G2) rather than silently dropped
    // (BK-68) or failing on a foreign key (BK-52).
    h.assignable('people', v.attendeeIds, { field: 'attendeeIds', label: 'Person', current: cur ? cur.attendeeIds : [] });
    const instRows = h.assignable('instruments', v.instruments.map((it) => it.id), { field: 'instruments', label: 'Instrument', current: cur ? cur.instruments.map((it) => it.id) : [] });
    h.assignable('people', v.staff.map((st) => st.id), { field: 'staff', label: 'Person', staff: true, current: cur ? cur.staff.map((st) => st.id) : [] });
    // B3 / BK-41 / BK-42 / LB-04: an amount is never negative, and for a time-billed instrument
    // it is not used, so it is stored as 0 rather than whatever was typed.
    v.instruments = v.instruments.map((it, i) => {
      const inst = instRows[i];
      if (!skipNegatives && it.amount < 0) h.fail('negative', `Amount for ${inst.name} cannot be negative`, `instruments[${i}].amount`);
      return { id: it.id, amount: isTimeBilled(inst) ? 0 : it.amount };
    });
  }

  /* B1 / BK-05 / BK-06 / LB-11 and B2 / BK-43 / LB-05: the shape of the booking's times and of
     each staff member's billing window. Not run on a cancelled booking: B11 forbids changing
     any of these there, so a stored legacy shape cannot be corrected and must not block a
     notes-only edit.

     timeProblems is the ONE place these rules are written. It collects instead of throwing, so
     bookings.price can list everything a save would refuse (the dialog shows it before Save), and
     checkTimes — what create and update call — refuses with the FIRST problem it finds, which is
     exactly the one the old throwing code stopped at. A problem that would only be a knock-on of an
     earlier one is not listed (an end that is missing says so once, not again as "reversed"). */
  function timeProblems(v) {
    const out = [];
    const add = (code, message, field) => out.push({ code, message, field });
    // One of the booking's OWN times is a stored text that is not a time ("9:7": an older version let it through, and the time box cannot show it, so
    // the dialog leaves it out and an edit means the stored one). Every other rule below would judge a time that is not there, and say something
    // about the OTHER time (a staff window "must lie inside the booking's 9:7-10:00"), so this is said first and alone, in plain words (third review of 1.16.1).
    const notATime = [['start', v.start], ['end', v.end]].find(([, t]) => !!t && UI.timeToMinutes(t) === null);
    if (notATime) {
      add('stored-time-invalid', `The booking's ${notATime[0]} is stored as "${notATime[1]}", which is not a time. Type ${notATime[0] === 'end' ? 'an' : 'a'} ${notATime[0]} time first.`, notATime[0]);
      return out;
    }
    if (!!v.start !== !!v.end) {
      add('times-incomplete', 'Give both a start and an end time, or neither', v.start ? 'end' : 'start');
    } else if (!v.start && (v.instruments.length || v.staff.length)) {
      add('times-required', 'A booking with instruments or facility staff needs a start and an end time', 'start');
    } else if (v.start && UI.timeToMinutes(v.end) <= UI.timeToMinutes(v.start)) {
      add('invalid-time-range', 'End time must be after the start time', 'end');
    }
    const timesOk = out.length === 0 && !!v.start;
    const bStart = UI.timeToMinutes(v.start); const bEnd = UI.timeToMinutes(v.end);
    v.staff.forEach((st, i) => {
      if (!st.start && !st.end) return; // neither = the whole booking (unchanged)
      const name = (DB.row('SELECT name FROM people WHERE id=?', [st.id]) || {}).name || `Person ${st.id}`;
      if (!st.start || !st.end) {
        add('window-incomplete', `${name}'s billing window needs both a start and an end time, or neither to bill the whole booking`, `staff[${i}]`);
        return;
      }
      const ws = UI.timeToMinutes(st.start); const we = UI.timeToMinutes(st.end);
      if (we <= ws) { add('invalid-window', `${name}'s billing window must end after it starts`, `staff[${i}].end`); return; }
      if (timesOk && (ws < bStart || we > bEnd)) {
        add('window-outside-booking', `${name}'s billing window must lie inside the booking's ${v.start}–${v.end}`, `staff[${i}]`);
      }
    });
    return out;
  }
  function checkTimes(v, h) {
    const first = timeProblems(v)[0];
    if (first) h.fail(first.code, first.message, first.field);
  }

  /* "Sent" versus "changed" (CLAUDE.md). The Edit dialog sends every field every time, and a
     booking made by 1.13.0 may hold a shape the rules above now refuse (an instrument with no
     times, a start with no end, a negative amount, a staff window with one end, backwards or
     outside the booking). If those rules ran on every save, such a booking could not even have its
     title changed. So B1–B3 apply to an edit only when the part they check differs from what is
     stored — the times, the instrument list or any amount, the staff list or any window — and
     then to the whole merged result. `cur` is the stored booking, `v` the merged values.
     bookings.price uses the same answer to decide which problems to list, so the dialog never
     shows a problem the save would not refuse (nor the reverse). */
  // B3 for a booking about to be RE-PRICED although its instrument list was not touched (the lab,
  // the category or a discount changed): a stored negative amount must not be priced again.
  function refuseNegativeAmounts(v, h) {
    v.instruments.forEach((it, i) => {
      if (it.amount < 0) {
        const inst = DB.row('SELECT name FROM instruments WHERE id=?', [it.id]) || { name: 'this instrument' };
        h.fail('negative', `Amount for ${inst.name} cannot be negative`, `instruments[${i}].amount`);
      }
    });
  }

  function changedParts(cur, v) {
    const s = cur.row;
    const before = priceSnapshot({ start: s.start_time, end: s.end_time }, cur.instruments, cur.staff);
    const after = priceSnapshot({ start: v.start, end: v.end }, v.instruments, v.staff);
    const blank = { start: '', end: '', manualPct: 0, groupPct: 0, category: '', groupOrg: '', instruments: [], staff: [] };
    const only = (snap, keys) => { const o = Object.assign({}, blank); keys.forEach((k) => { o[k] = snap[k]; }); return o; };
    const differs = (keys) => UI.bookingPricedInputsChanged(only(before, keys), only(after, keys));
    const parts = { times: differs(['start', 'end']), instruments: differs(['instruments']), staff: differs(['staff']) };
    parts.any = parts.times || parts.instruments || parts.staff;
    return parts;
  }
  const sameIds = (a, b) => {
    const x = a.slice().sort((p, q) => p - q); const y = b.slice().sort((p, q) => p - q);
    return x.length === y.length && x.every((n, i) => n === y[i]);
  };

  /* ---------------- Pricing: the one place money is put together (B16) ----------------
     moved from app.js recomputeBomTotals — the half that resolves rates. The half that paints the
     dialog stays there and reads this result instead. */
  function priceBooking(p) {
    const instIds = p.instruments.map((it) => it.id);
    const staffIds = p.staff.map((st) => st.id);
    const instItems = instIds.length ? DB.rows(`SELECT id, name, cost, cost_unit FROM instruments WHERE id IN (${placeholders(instIds)})`, instIds) : [];
    const staffItems = staffIds.length ? DB.rows(`SELECT id, name, rate FROM people WHERE id IN (${placeholders(staffIds)})`, staffIds) : [];
    const amountOf = new Map(p.instruments.map((it) => [it.id, it.amount]));
    const windowOf = new Map(p.staff.map((st) => [st.id, st]));

    // PC-10: the lab's pricing tier (or the legacy internal + external overhead) and any per-tier
    // instrument rate. A retired tier still prices (rulings §5).
    const resolved = DB.resolveOverheadForOrg(p.groupOrg);
    const instruments = instItems.map((it) => Object.assign({}, it, {
      amount: amountOf.get(it.id) || 0,
      cost: DB.resolveInstrumentCost(it.id, it.cost, resolved.tierId)
    }));
    const staff = staffItems.map((person) => {
      const w = windowOf.get(person.id) || {};
      return Object.assign({}, person, { start: w.start || '', end: w.end || '' });
    });
    // PC-12: the category's staff percent (BK-44); PC-11: tax.
    const policy = DB.categoryPolicy(p.category);
    const bom = UI.computeBookingBOM({
      start: p.start, end: p.end, instruments, staff,
      groupPct: p.groupPct || 0, manualPct: p.manualPct || 0,
      rates: { overheadPct: resolved.overheadPct, taxPct: DB.getConfigNum('tax_pct', 0) },
      staffPctFactor: (Number(policy.staff_pct) || 0) / 100,
      categoryPct: p.categoryPct || 0,
      categoryInstruments: p.categoryInstruments === true
    });
    bom.tierId = resolved.tierId;
    bom.tierOverheadPct = resolved.tierOverheadPct;
    // B6: the snapshot records what was actually billed. computeBookingBOM caps the staff factor
    // at 100%, so a policy of 150 bills 100 — and 100 is what is stored (was 150, BK audit §5.10).
    bom.categoryStaffPct = Math.min(100, Math.max(0, Number(policy.staff_pct) || 0));
    bom.categoryRequiresStaff = !!policy.requires_staff;
    return bom;
  }

  /* Everything the Cost & Time Breakdown shows, from one priceBooking result — moved from
     app.js renderBomRows / recomputeBomTotals (summary half), minus the HTML. */
  function breakdown(bom, groupOrg, category) {
    // groupPct + manualPct may exceed 100%; computeBookingBOM caps the deduction itself, and the
    // two summary rows are scaled so they add up to that capped deduction, exactly as the dialog
    // has always displayed them.
    const rawGroup = bom.instrTime * bom.groupPct / 100;
    const rawManual = bom.instrTime * bom.manualPct / 100;
    const rawTotal = rawGroup + rawManual;
    const scale = rawTotal > 0 ? bom.discountAmt / rawTotal : 1;
    return {
      bookingHours: bom.bookingHours,
      instrumentLines: bom.instrumentLines.map((l) => ({
        id: l.id, name: l.name, costUnit: l.cost_unit || 'time', isTime: l.isTime, rate: l.cost,
        hours: l.isTime ? bom.bookingHours : null, amount: l.isTime ? 0 : (l.amount || 0), line: l.line
      })),
      staffLines: bom.staffLines.map((l) => ({
        id: l.id, name: l.name, rate: l.rate, start: l.start, end: l.end,
        rawHours: l.rawHours, billHours: l.billHours, floored: l.rawHours > 0 && l.rawHours < 1, line: l.line
      })),
      instrTime: bom.instrTime, instrAmount: bom.instrAmount, staffTotal: bom.staffTotal, subtotal: bom.subtotal,
      groupOrg,
      standingGroupPct: groupOrg ? DB.getGroupDiscount(groupOrg) : 0,
      groupPct: bom.groupPct, manualPct: bom.manualPct, discPct: bom.discPct, discountAmt: bom.discountAmt,
      groupDiscountAmt: rawGroup * scale, manualDiscountAmt: rawManual * scale,
      // Issue #71: the category's discount on this booking, what it takes off, and the category's own default (whether Revoke / Apply has anything to do).
      categoryPct: bom.categoryPct, categoryDiscountAmt: bom.categoryDiscountAmt,
      // The owner's ruling on Q1: the part taken off the staff lines, the part taken off the instrument lines (0 unless Admin Mode approved it
      // for this booking, `categoryInstruments`), and the instruments' own charge before it (what an approval would discount).
      categoryInstruments: bom.categoryInstruments, categoryStaffDiscountAmt: bom.categoryStaffDiscountAmt,
      categoryInstrumentDiscountAmt: bom.categoryInstrumentDiscountAmt,
      standingCategoryPct: category ? DB.categoryPolicy(category).default_discount_pct || 0 : 0,
      afterDiscount: bom.afterDiscount,
      tierId: bom.tierId, tierOverheadPct: bom.tierOverheadPct, tierName: bom.tierId != null ? DB.tierLabel(bom.tierId) : '',
      overheadPct: bom.overheadPct, overheadAmt: bom.overheadAmt,
      beforeTax: bom.beforeTax, taxPct: bom.taxPct, taxAmt: bom.taxAmt, total: bom.total,
      staffPctFactor: bom.staffPctFactor, categoryStaffPct: bom.categoryStaffPct, categoryRequiresStaff: bom.categoryRequiresStaff
    };
  }

  /* ---------------- Discounts (B4, B5) ----------------
     The group discount percent is never an input: it follows from the lab. On create it is the
     lab's standing discount (BK-27, PC-09); on an edit the stored snapshot is kept unless the lab
     changes (BK-28, CE-08, CE-12). Admin Mode can revoke it or put the standing one back
     (BK-38/39). Gating happens in gateAdmin, after the cancelled-lock check. */
  function derivePercents(v, input, cur, h, opts) {
    const s = cur ? cur.row : null;
    let groupPct;
    if (v.groupDiscount === 'revoke') groupPct = 0;
    else if (v.groupDiscount === 'apply' || !s || v.groupOrg !== (s.group_org || '')) groupPct = DB.getGroupDiscount(v.groupOrg);
    else groupPct = Number(s.group_discount_pct) || 0;
    const manualPct = has(input, 'manualDiscountPct') ? input.manualDiscountPct : (s ? Number(s.discount_pct) || 0 : 0);
    v.groupPct = groupPct;
    v.manualPct = manualPct;
    /* Issue #71: the category discount follows the same rule as the lab's (B4). It is never an input: on create it is the category's
       default discount; on an edit the percent the booking was saved with is kept unless the category changes (then the new category's
       default) or `categoryDiscount` is sent ("apply": the category's current default, "revoke": 0). A booking saved before this existed
       holds NULL, which is 0: it is re-priced with no category discount, so its bill does not drop because it was edited (a DEFAULT). */
    let categoryPct;
    if (v.categoryDiscount === 'revoke') categoryPct = 0;
    else if (v.categoryDiscount === 'apply' || !s || v.category !== (s.category || '')) categoryPct = DB.categoryPolicy(v.category).default_discount_pct || 0;
    else categoryPct = Number(s.category_discount_pct) || 0;
    v.categoryPct = categoryPct;
    /* The owner's ruling on Q1 (2026-12-10): "instruments are always charged, no discount, unless an admin approves it." The approval is
       stored on the booking (`category_discount_instruments`, NULL or 0 = not approved) and kept like its other priced inputs. What the
       booking would hold without a word about it (`base`): nothing on a new booking; on an edit, the stored approval, which is DROPPED when
       the category changes (it was given for that category's discount) or the category discount is revoked (DEFAULTs, rulings §7). A value
       sent that differs from `base` is a billing decision (gateAdmin asks for Admin Mode); one equal to it changes nothing. */
    const revoke = v.categoryDiscount === 'revoke';
    if (revoke && input.categoryDiscountInstruments === true) {
      // Revoking is Admin Mode in itself (gateAdmin): a person without it is told that first, not asked to fix the pair (`gate`: Save only;
      // bookings.price does not check Admin Mode).
      if (opts && opts.gate && h.ctx.admin !== true) h.admin('Only Admin Mode can revoke or re-apply a booking category\'s discount');
      h.fail('invalid-value', 'A revoked category discount cannot cover the instruments: leave out the approval, or do not revoke', 'categoryDiscountInstruments');
    }
    const base = !s || revoke || v.category !== (s.category || '') ? false : Number(s.category_discount_instruments) === 1;
    const sentIt = has(input, 'categoryDiscountInstruments');
    let sent = sentIt ? input.categoryDiscountInstruments === true : base;
    /* D-o (rulings §7): an approval covers the instrument charge AS IT STOOD when Admin Mode approved it, or last kept it. When an edit of an
       approved booking re-prices it and the instruments' charge the approval discounts (instrument time plus per-unit amounts, less the lab's
       and the manual discount) comes out HIGHER than the stored one (an instrument added, a longer booking, a larger amount, a lab with a
       smaller discount, a rate that rose since), keeping the approval is an Admin Mode decision: with Admin Mode it is kept (and the
       assistant's request says it needs Admin Mode); without it the approval is DROPPED and the instruments are charged in full (not refused:
       the edit is still made, and dropping only ever raises the total, so B17 has nothing to say). Sending `true` again without Admin Mode does
       not keep it: that is `admin-required`. An edit that leaves that charge the same or lower (compared in whole cents, as stored) keeps the approval for anyone. */
    v.categoryInstrumentsDropped = false;
    v.categoryInstrumentsRaised = false;
    if (base && sent && !s.is_cancelled && approvedChargeRises(v, cur)) {
      if (h.ctx.admin === true || sentIt) v.categoryInstrumentsRaised = true;
      else { sent = false; v.categoryInstrumentsDropped = true; }
    }
    v.categoryInstruments = sent;
    // A drop is the rule's, not a decision (like D-k's).
    v.categoryInstrumentsDecided = !v.categoryInstrumentsDropped && sent !== base;
  }

  /* D-o compares what the approval TAKES OFF the instruments, never a charge re-worked from the instrument lines. The stored side is the
     figure the booking was saved with: `meetings.category_instrument_discount_amt`, the instrument part of its category discount, which
     computeBookingBOM rounds to cents on its own (from the instrument figures alone, never as "whole less staff part"), and which every priced
     save writes and every save that keeps the price keeps (B12). The two are compared in WHOLE CENTS, as stored: a rise is after > before in
     cents, nothing else, so no float tolerance decides anything. Because neither side depends on the staff lines, an edit that changes only the
     staff (a swap, an addition, a removal, a window) can never read as a rise (third review of the Q1 ruling: deriving the stored part as
     round2(whole) - round2(staff part) moved it by a cent either way, and a staff-only edit at a percent below 100 dropped the approval).
     Nothing here reads an instrument's current unit, rate or tier either (second review of 1b39c11).
     Comparing amounts is sound because the percent cannot move under an approval that is kept without Admin Mode: derivePercents keeps the
     stored percent unless the category changes (which drops the approval, D-k), or "apply" / "revoke" is sent (Admin Mode; "revoke" drops the
     approval, D-l). With the percent fixed, a larger amount taken off is exactly a larger charge covered.
     The column is NULL only on a booking saved before it existed. One that holds no approval needs no figure (the rule applies only to an
     approval). One that holds an approval can only have been saved by an interim build of this unreleased branch (commits 8881463, 1b39c11 and
     773e9a2): for it the part is derived from what the booking holds, as those builds did (the stored whole less the percent of the saved staff
     lines), and compared in cents as is. KNOWN LIMIT, accepted because no released version wrote such a row: that derived figure can be a cent
     off, so a staff-only edit of such a booking can still drop its approval once; the save then writes the column and the rule is exact. */
  function storedInstrumentDiscount(s) {
    if (s.category_instrument_discount_amt != null) return Number(s.category_instrument_discount_amt) || 0;
    const cents = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const staff = DB.row('SELECT COALESCE(SUM(line_cost), 0) AS s FROM meeting_staff WHERE meeting_id=?', [s.id]).s;
    const pct = Math.min(100, Math.max(0, Number(s.category_discount_pct) || 0));
    return Math.max(0, cents(cents(s.category_discount_amt) - cents((Number(staff) || 0) * pct / 100)));
  }
  const inCents = (n) => Math.round((Number(n) || 0) * 100);
  // True when the edit re-prices the booking (B12) and, the approval kept, the category discount on the instruments would be larger, in whole
  // cents, than the one the stored booking holds.
  function approvedChargeRises(v, cur) {
    v.categoryInstruments = true;
    if (!pricedInputsChanged(cur, v)) return false;
    const after = priceBooking(v).categoryInstrumentDiscountAmt;
    return inCents(after) > inCents(storedInstrumentDiscount(cur.row));
  }

  // Worded here, in the dialog's voice, rather than by the schema's generic "must be at most 100"
  // (G3): the discount is a percent and the repeat interval at least one week.
  function checkRanges(input, h) {
    if (has(input, 'manualDiscountPct')) {
      const pct = input.manualDiscountPct;
      if (pct > 100) h.fail('too-large', 'Manual discount must be between 0 and 100', 'manualDiscountPct');
      if (pct < 0) h.fail('too-small', 'Manual discount must be between 0 and 100', 'manualDiscountPct');
    }
    const weeks = repeatWeeksProblem(input);
    if (weeks) h.fail(weeks.code, weeks.message, weeks.field);
  }
  // The one wording of "repeat every N weeks" being under 1: create refuses with it, and
  // bookings.conflicts reports it as an advisory.
  function repeatWeeksProblem(input) {
    return has(input, 'repeatWeeks') && input.repeatWeeks < 1
      ? { code: 'too-small', message: 'Repeat every must be at least 1 week', field: 'repeatWeeks' }
      : null;
  }

  // G10 / B4 / B5 / BK-37 / FB-12 / FB-14: the dialog only renders these controls in Admin Mode.
  function gateAdmin(v, h, cur) {
    if (v.groupDiscount) h.admin('Only Admin Mode can revoke or re-apply a lab\'s group discount');
    if (v.categoryDiscount) h.admin('Only Admin Mode can revoke or re-apply a booking category\'s discount');
    if (v.categoryInstrumentsDecided) h.admin('Only Admin Mode can approve or withdraw the category discount on a booking\'s instruments');
    if (v.categoryInstrumentsRaised) h.admin('Only Admin Mode can keep the category discount on a booking\'s instruments when their charge goes up');
    if (!cur) {
      if (v.manualPct !== 0) h.admin('Only Admin Mode can set a manual discount');
    } else if (v.manualPct !== (Number(cur.row.discount_pct) || 0)) {
      // Compared exactly as stored — the save writes this value unrounded, so a rounded comparison
      // would let 12.504 replace a stored 12.5 without Admin Mode.
      h.admin('Only Admin Mode can change a booking\'s manual discount');
    }
  }

  /* ---------------- The frozen snapshot (B12) ----------------
     moved from app.js bookingPriceSnapshot. A time-billed instrument's amount is compared as 0 on
     both sides: B3 makes it meaningless (and stores 0), and the dialog never renders an input for
     it, so it can never be a priced change — exactly as today for anything a dialog can send. */
  function priceSnapshot(fields, instruments, staff) {
    const ids = instruments.map((it) => it.id);
    const timeBilled = new Set(ids.length
      ? DB.rows(`SELECT id, cost_unit FROM instruments WHERE id IN (${placeholders(ids)})`, ids).filter(isTimeBilled).map((r) => r.id)
      : []);
    return {
      start: fields.start || '', end: fields.end || '',
      manualPct: fields.manualPct || 0, groupPct: fields.groupPct || 0, categoryPct: fields.categoryPct || 0,
      categoryInstruments: fields.categoryInstruments === true,
      category: fields.category || '', groupOrg: fields.groupOrg || '',
      instruments: instruments.map((it) => ({ id: it.id, amount: timeBilled.has(it.id) ? 0 : (it.amount || 0) })),
      staff: staff.map((st) => ({ id: st.id, start: st.start || '', end: st.end || '' }))
    };
  }
  // CE-10: start, end, the three percents (manual, group, category), the category discount's approval for instruments, category, lab, instruments + amounts, staff + windows.
  // Date, project, grant, title, note, actions, tags and attendees are not priced.
  function pricedInputsChanged(cur, v) {
    const s = cur.row;
    const before = priceSnapshot({
      start: s.start_time, end: s.end_time, manualPct: Number(s.discount_pct) || 0, groupPct: Number(s.group_discount_pct) || 0,
      categoryPct: Number(s.category_discount_pct) || 0, categoryInstruments: Number(s.category_discount_instruments) === 1,
      category: s.category, groupOrg: s.group_org
    }, cur.instruments, cur.staff);
    const after = priceSnapshot(v, v.instruments, v.staff);
    return UI.bookingPricedInputsChanged(before, after);
  }

  /* ---------------- Scheduling ---------------- */

  /* A booking that holds its slot may already overlap another one on an instrument or staff member (two old bookings saved
     that way): Save does not look at the slot of an edit that has not moved it (bookings.update, slotMoved), and
     bookings.conflicts answers the same, so the dialog never warns about what Save would allow. Whether such an overlap is
     there is still worth a neutral note (`existingOverlap`), so this asks only that: the same overlap rule as findConflicts
     (a cancelled booking and a booking with no times hold no slot), none of its limits. */
  const EXISTING_OVERLAP_NOTE = 'This booking already overlaps another one. It was saved that way.';
  function holdsOverlap({ date, start, end, excludeId, instrumentIds, staffIds }, now) {
    if (!date || !start || !end) return false;
    return findClashes({ date, start, end, excludeId, instrumentIds, staffIds, skipNotice: true }, now)
      .some((c) => c.kind === 'instrument-booked' || c.kind === 'staff-booked');
  }

  /* moved from app.js findBookingConflicts — faithfully, rule for rule (BK-05…BK-12, FB-26…28).
     The only change: "now" for the advance-notice rule is the command's h.now() (G13), not the
     wall clock, so it is testable and the same instant the rest of the command sees. */
  /* Each clash is { kind, text, ...the stored facts it is made of }. `text` is the sentence a person reads (the dialog's advisory, the refusal
     create gives) and is exactly the words it always was. The rest is what the sentence was built from, kept apart: the stored names and
     titles as texts of their own, the times, and the limits as NUMBERS. A caller that must not be told stored text and numbers inside ONE
     string (the assistant while contact details are hidden, ruling D1) is given these pieces instead of the sentence, so a word of the
     sentence joined to a stored name, or a stored limit, can never be hidden as part of a contact value. */
  function findClashes({ date, start, end, excludeId, instrumentIds, staffIds, skipNotice }, now) {
    if (!start || !end) return [];
    // No day, no slot: a booking with no date holds no day, and would otherwise meet every other booking with no date (a save refuses it first: "Date is required").
    if (!date) return [];
    start = padTime(start); end = padTime(end); // times are compared as text: "9:00" sorts after "10:00", so a time stored or sent without its zero is padded first
    if (UI.timeToMinutes(end) != null && UI.timeToMinutes(start) != null &&
        UI.timeToMinutes(end) <= UI.timeToMinutes(start)) {
      return [{ kind: 'end-before-start', text: 'End time must be after the start time' }];
    }
    // is_cancelled=0: a cancelled booking has given its slot back, so it never blocks a new one.
    const overlapSql = 'm.date = ? AND m.id != ? AND m.is_cancelled = 0 AND m.start_time != \'\' AND m.end_time != \'\' AND NOT (' + PADDED('m.end_time') + ' <= ? OR ' + PADDED('m.start_time') + ' >= ?)';
    const conflicts = [];
    if (instrumentIds && instrumentIds.length) {
      DB.rows(`
        SELECT m.title, m.start_time, m.end_time, i.name
        FROM meeting_instruments mi JOIN meetings m ON m.id = mi.meeting_id JOIN instruments i ON i.id = mi.instrument_id
        WHERE mi.instrument_id IN (${placeholders(instrumentIds)}) AND ${overlapSql}`,
      [...instrumentIds, date, excludeId || 0, start, end]
      ).forEach((r) => conflicts.push({ kind: 'instrument-booked', text: `${r.name} is already booked ${r.start_time}–${r.end_time} on "${r.title}"`, instrument: r.name, title: r.title, start: r.start_time, end: r.end_time }));
    }
    // BK-08: staff overlap is checked on the whole booking window, not the person's own window.
    if (staffIds && staffIds.length) {
      DB.rows(`
        SELECT m.title, m.start_time, m.end_time, p.name
        FROM meeting_staff ms JOIN meetings m ON m.id = ms.meeting_id JOIN people p ON p.id = ms.person_id
        WHERE ms.person_id IN (${placeholders(staffIds)}) AND ${overlapSql}`,
      [...staffIds, date, excludeId || 0, start, end]
      ).forEach((r) => conflicts.push({ kind: 'staff-booked', text: `${r.name} is already booked ${r.start_time}–${r.end_time} on "${r.title}"`, staff: r.name, title: r.title, start: r.start_time, end: r.end_time }));
    }
    // Per-instrument constraints: minimum and maximum duration, minimum gap, minimum notice.
    if (instrumentIds && instrumentIds.length && date) {
      const durationMins = UI.hoursBetween(start, end) * 60;
      const rows = DB.rows(`
        SELECT id, name, min_duration_mins, max_duration_mins, min_gap_mins, min_notice_hours
        FROM instruments WHERE id IN (${placeholders(instrumentIds)})`, instrumentIds);
      rows.forEach((inst) => {
        if (inst.min_duration_mins > 0 && durationMins < inst.min_duration_mins) {
          conflicts.push({ kind: 'min-duration', text: `${inst.name} requires a minimum booking duration of ${inst.min_duration_mins} minutes`, instrument: inst.name, minutes: inst.min_duration_mins });
        }
        if (inst.max_duration_mins > 0 && durationMins > inst.max_duration_mins) {
          conflicts.push({ kind: 'max-duration', text: `${inst.name} allows a maximum booking duration of ${inst.max_duration_mins} minutes`, instrument: inst.name, minutes: inst.max_duration_mins });
        }
        if (inst.min_gap_mins > 0) {
          const neighbors = DB.rows(`
            SELECT m.start_time, m.end_time
            FROM meeting_instruments mi JOIN meetings m ON m.id = mi.meeting_id
            WHERE mi.instrument_id = ? AND m.date = ? AND m.id != ? AND m.is_cancelled = 0
              AND m.start_time != '' AND m.end_time != ''`,
          [inst.id, date, excludeId || 0]);
          const startMin = UI.timeToMinutes(start); const endMin = UI.timeToMinutes(end);
          const gapViolation = neighbors.some((n) => {
            const nStart = UI.timeToMinutes(n.start_time); const nEnd = UI.timeToMinutes(n.end_time);
            if (nStart == null || nEnd == null || startMin == null || endMin == null) return false;
            // Overlaps are reported above; only a neighbour fully outside but too close counts.
            if (nEnd <= startMin && startMin - nEnd < inst.min_gap_mins) return true;
            if (nStart >= endMin && nStart - endMin < inst.min_gap_mins) return true;
            return false;
          });
          if (gapViolation) conflicts.push({ kind: 'min-gap', text: `${inst.name} requires at least ${inst.min_gap_mins} minutes between bookings`, instrument: inst.name, minutes: inst.min_gap_mins });
        }
        if (!skipNotice && inst.min_notice_hours > 0) {
          const t = /^\d{1,2}:\d{2}$/.test(start) ? start : '00:00';
          // A local date-time (no Z) — parsed as the local calendar day, never as UTC.
          const startDt = new Date(date + 'T' + (t.length === 4 ? '0' + t : t) + ':00');
          if (!isNaN(startDt.getTime())) {
            const noticeHours = (startDt.getTime() - now.getTime()) / 3600000;
            if (noticeHours < inst.min_notice_hours) {
              conflicts.push({ kind: 'min-notice', text: `${inst.name} requires at least ${inst.min_notice_hours} hours advance notice`, instrument: inst.name, hours: inst.min_notice_hours });
            }
          }
        }
      });
    }
    return conflicts;
  }
  // The sentences only: what every caller but the assistant's constructed copy uses.
  const findConflicts = (args, now) => findClashes(args, now).map((c) => c.text);

  // What a clash is, in words that hold no stored text and no number: the `says` that goes with each `kind` in the assistant's copy.
  const CLASH_SAYS = {
    'end-before-start': 'The end time must be after the start time.',
    'instrument-booked': 'The instrument is already booked in an overlapping slot that day.',
    'staff-booked': 'The staff member is already booked in an overlapping slot that day.',
    'min-duration': 'The booking is shorter than the instrument\'s minimum booking duration, given in minutes.',
    'max-duration': 'The booking is longer than the instrument\'s maximum booking duration, given in minutes.',
    'min-gap': 'The booking is closer to another booking on the instrument than its minimum gap, given in minutes.',
    'min-notice': 'The booking starts sooner than the instrument\'s minimum advance notice, given in hours.'
  };
  // A clash as the assistant is told it while contact details are hidden: the kind, the fixed sentence for it, then the stored names and
  // titles, the times and the limits, each a value of its own.
  const clashPieces = (c) => {
    const out = { kind: c.kind, says: CLASH_SAYS[c.kind] };
    ['instrument', 'staff', 'title', 'start', 'end', 'minutes', 'hours'].forEach((k) => { if (c[k] !== undefined) out[k] = c[k]; });
    return out;
  };

  /* moved from app.js instrumentStatusAdvisory — plain text now (G11); whoever renders it escapes.
     B10 / BK-20 / CT-01: an instrument marked Maintenance or Down is bookable, but only after a
     person says so. */
  function instrumentStatusAdvisory(instIds) {
    if (!instIds || !instIds.length) return [];
    return DB.rows(
      `SELECT name, status FROM instruments WHERE id IN (${placeholders(instIds)}) AND status IN ('Maintenance','Down')`,
      instIds
    ).map((r) => `${r.name} is currently marked "${r.status}"`);
  }

  // The same instruments, as the assistant is told of them while contact details are hidden: each name and each status as a text of its own.
  function instrumentStatusPieces(instIds) {
    if (!instIds || !instIds.length) return [];
    return DB.rows(
      `SELECT name, status FROM instruments WHERE id IN (${placeholders(instIds)}) AND status IN ('Maintenance','Down')`,
      instIds
    ).map((r) => ({ instrument: r.name, status: r.status }));
  }

  // moved from app.js categoryStaffAdvisory.
  function categoryStaffAdvisory(category, staffIds) {
    return DB.categoryPolicy(category).requires_staff && !(staffIds && staffIds.length)
      ? `"${category}" bookings require a facility staff member`
      : '';
  }

  /* moved from app.js bookingHasStarted — measured against h.now() (G13). A missing date has not
     started; a missing or odd start time counts as 00:00 on that day. */
  function hasStarted(date, startTime, now) {
    if (!date) return false;
    // Older records can hold a day written with slashes or without leading zeros ('2026/6/1').
    // Read as "never started", such a booking would lose its charge on cancellation and escape
    // the Admin Mode rules — so the day is read by its numbers, whatever separates them.
    // A day that cannot be read at all ('01/06/2026', a note typed into the field) counts as
    // STARTED: the safe answer, since "not started" is the one that drops a charge and lifts the
    // Admin Mode rules. Only a missing date has not started.
    const text = String(date).trim();
    const d = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/.exec(text);
    if (!d) return true;
    const t = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(startTime || '') || [null, '0', '0'];
    const dt = new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]), Number(t[2]), 0);
    return isNaN(dt.getTime()) || dt.getTime() <= now.getTime();
  }

  /* moved from app.js computeRecurringDates — same construction (local calendar parts, advanced
     with whole days, read back with UI.ymd; never toISOString), so the dates match it under any
     time zone. The true number of occurrences is counted first, with day arithmetic in UTC
     (pure calendar-day counting, no instant involved), so the refusal can state it (B9) without
     building thousands of dates for a typo'd "until". */
  function recurringDates(startDate, everyWeeks, untilDate) {
    const weeks = Math.max(1, everyWeeks || 1);
    const [y, mo, d] = startDate.split('-').map(Number);
    const [uy, umo, ud] = untilDate.split('-').map(Number);
    const days = Math.round((Date.UTC(uy, umo - 1, ud) - Date.UTC(y, mo - 1, d)) / 86400000);
    const count = Math.floor(days / (7 * weeks)) + 1;
    if (count > MAX_RECURRING_OCCURRENCES) return { count, dates: null };
    const dates = [startDate];
    let cur = new Date(y, mo - 1, d);
    while (dates.length < count) {
      cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 7 * weeks);
      dates.push(UI.ymd(cur));
    }
    return { count, dates };
  }

  /* B9 / BK-14 / BK-15: the occurrences a create will write — or, when the repeat cannot be
     expanded, the one problem with it. Collects instead of throwing so bookings.conflicts can
     report the same problem as an advisory; occurrenceDates (create) refuses with it. */
  function planRepeat(date, input) {
    if (!input.repeatUntil) return { dates: [date] };
    if (input.repeatUntil < date) {
      return { problem: { code: 'invalid-repeat', message: '"Repeat until" date must be on or after the booking date', field: 'repeatUntil' } };
    }
    const r = recurringDates(date, input.repeatWeeks, input.repeatUntil);
    if (!r.dates) {
      return { problem: { code: 'too-many-occurrences', message: `That repeat schedule would create ${r.count} bookings — the max is ${MAX_RECURRING_OCCURRENCES}. Choose a shorter "until" date.`, field: 'repeatUntil' } };
    }
    return { dates: r.dates };
  }
  function occurrenceDates(v, input, h) {
    const plan = planRepeat(v.date, input);
    if (plan.problem) h.fail(plan.problem.code, plan.problem.message, plan.problem.field);
    return plan.dates;
  }

  /* BK-17: every occurrence is checked before any is written — all or nothing. The ONE place the
     clashes of a series are put into words: create refuses with `text`, and bookings.conflicts
     shows `list` (and the same `text` as its message), so the advisory a person reads before Save
     is the sentence Save then refuses with. A single date is worded exactly as it always was; a
     series is "Conflicts on N date(s) — <date>: <clash>; <clash> | <date>: …". Empty when free. */
  function occurrenceConflicts(dates, check, now, pieces) {
    // `pieces` (the assistant's copy while contact details are hidden) adds each clash as its pieces beside the sentence; nothing else changes.
    if (dates.length === 1) {
      const found = findClashes(Object.assign({ date: dates[0] }, check), now);
      const conflicts = found.map((c) => c.text);
      const day = { date: dates[0], conflicts };
      if (pieces) day.clashes = found.map(clashPieces);
      return { list: conflicts, text: conflicts.join('; '), byDate: conflicts.length ? [day] : [], clashes: pieces ? day.clashes : undefined };
    }
    const lines = []; const byDate = [];
    dates.forEach((d) => {
      const found = findClashes(Object.assign({ date: d }, check), now);
      if (found.length) {
        const c = found.map((x) => x.text);
        lines.push(`${d}: ${c.join('; ')}`);
        const day = { date: d, conflicts: c };
        if (pieces) day.clashes = found.map(clashPieces);
        byDate.push(day);
      }
    });
    const text = lines.length ? `Conflicts on ${lines.length} date(s) — ${lines.join(' | ')}` : '';
    return { list: text ? [text] : [], text, byDate };
  }

  // The confirmations, asked only once nothing is left to refuse, so a person is never asked a
  // question and then refused anyway. G8 first (a new booking on, or a move onto, an archived
  // project), then B10.
  function askBeforeWriting(h, v, cur, askInstrumentStatus) {
    if (v.projectId != null && !(cur && v.projectId === cur.row.project_id)) h.project(v.projectId, { current: cur ? cur.row.project_id : undefined });
    if (askInstrumentStatus) {
      const advisories = instrumentStatusAdvisory(v.instruments.map((it) => it.id));
      if (advisories.length) {
        h.confirm('instrument-unavailable', {
          title: 'Instrument Not Available',
          message: `${advisories.join('; ')}. Book it anyway?`,
          confirmText: 'Book Anyway'
        });
      }
    }
  }

  // BK-50: the attendee names shown in lists, rebuilt with the attendee rows on every save.
  function attendeeNames(ids) {
    return ids.length
      ? DB.rows(`SELECT name FROM people WHERE id IN (${placeholders(ids)})`, ids).map((r) => r.name).join(', ')
      : '';
  }

  function writeLines(mid, bom) {
    bom.instrumentLines.forEach((line) => DB.run('INSERT INTO meeting_instruments (meeting_id, instrument_id, amount, line_cost) VALUES (?,?,?,?)', [mid, line.id, line.amount || 0, line.line]));
    bom.staffLines.forEach((line) => DB.run('INSERT INTO meeting_staff (meeting_id, person_id, start_time, end_time, line_cost) VALUES (?,?,?,?,?)', [mid, line.id, line.start || '', line.end || '', line.line]));
  }

  /* Tags and the facility's tag list (owner's ruling B18). A tag is free text, but a new one also
     joins the list every tag picker offers — and that is the facility's list, so:

       with Admin Mode      a tag the list does not have joins it, as it always did (and a one-off
                            tag typed by someone with Admin Mode becomes an ordinary term);
       without Admin Mode   (and ALWAYS for the assistant, whatever Admin Mode is in the tab) the
                            tag is kept ON THAT BOOKING and recorded as one-off in the database
                            (DB.addOneOffTag): it is not offered by any tag picker, not returned by
                            lists.get, and a person without Admin Mode who types it on ANOTHER
                            booking makes it that booking's own one-off tag as well. A tag the list
                            already has is just used. A one-off tag no booking carries any more is
                            removed (DB.pruneOneOffTags).

     Only a tag that is NEW TO THIS BOOKING is decided about: an edit that sends back the tags the
     booking already holds (as the dialog always does) changes nothing — least of all promotes a
     one-off tag, which a person with Admin Mode must do on purpose in Settings. The plan is made
     before anything is written, so "is this tag in use on another booking?" never counts the
     booking being saved; it is carried out after, inside the same transaction as the booking. */
  function planTags(tags, storedTags, h) {
    const fold = Commands.fold;
    const onBooking = new Set(UI.parseTags(storedTags || '').map(fold));
    const withAdmin = h.ctx.admin === true && h.ctx.actor !== 'ai';
    const plan = [];
    UI.parseTags(tags).forEach((t) => {
      if (onBooking.has(fold(t))) return;
      const state = DB.tagStatus(t);
      if (withAdmin) {
        if (state === 'one-off') plan.push({ tag: t, action: 'promote' });
        else if (state !== 'listed') plan.push({ tag: t, action: 'list' });
      } else if (state === 'new' || state === 'one-off') {
        plan.push({ tag: t, action: 'one-off' });
      }
    });
    return plan;
  }

  function applyTagPlan(plan) {
    plan.forEach((p) => {
      if (p.action === 'list') DB.addVocab('BOOKING_TAG', p.tag);
      else if (p.action === 'promote') DB.promoteOneOffTag(p.tag);
      else DB.addOneOffTag(p.tag);
    });
    // The booking may just have dropped the last use of a one-off tag.
    DB.pruneOneOffTags();
  }

  // data.oneOffTags: the tags this save kept as one-off, only when there are any.
  const oneOffData = (plan) => {
    const tags = plan.filter((p) => p.action === 'one-off').map((p) => p.tag);
    return tags.length ? { oneOffTags: tags } : {};
  };

  // The one plain sentence a save adds when it made one-off tags.
  function oneOffSentence(plan, bookings) {
    const tags = plan.filter((p) => p.action === 'one-off').map((p) => `"${p.tag}"`);
    if (!tags.length) return '';
    const list = tags.length > 2 ? `${tags.slice(0, -1).join(', ')} and ${tags[tags.length - 1]}` : tags.join(' and ');
    return ` The new tag${tags.length === 1 ? '' : 's'} ${list} ${tags.length === 1 ? 'is a one-off tag' : 'are one-off tags'}: kept on ${bookings > 1 ? 'these bookings' : 'this booking'} only and not added to the tag list, because only Admin Mode can add a tag to the list.`;
  }

  // The lines a booking was saved with: each instrument's stored amount and charge, each staff
  // member's stored window and charge. What a frozen or locked quote shows instead of re-priced
  // lines (those use today's rates and would not add up to the saved total).
  function savedLines(id) {
    return {
      instrumentLines: DB.rows('SELECT mi.instrument_id AS id, i.name, mi.amount, mi.line_cost AS line FROM meeting_instruments mi JOIN instruments i ON i.id = mi.instrument_id WHERE mi.meeting_id=? ORDER BY mi.instrument_id', [id]),
      staffLines: DB.rows('SELECT ms.person_id AS id, p.name, ms.start_time AS start, ms.end_time AS end, ms.line_cost AS line FROM meeting_staff ms JOIN people p ON p.id = ms.person_id WHERE ms.meeting_id=? ORDER BY ms.person_id', [id])
    };
  }

  // bookings.price for a cancelled booking (B11): the stored snapshot, never a re-price.
  function lockedQuote(cur, v, id, now) {
    const s = cur.row;
    const lines = savedLines(s.id);
    const refused = pricedInputsChanged(cur, v);
    const money = UI.fmtMoney(s.total_cost);
    return {
      id,
      message: refused
        ? `This booking is cancelled: its saved total ${money} is locked, and these changes would be refused until it is reinstated`
        : `This booking is cancelled: its saved total ${money} is locked`,
      data: {
        locked: true, frozen: true, wouldBeRefused: refused, started: hasStarted(s.date, s.start_time, now),
        groupOrg: s.group_org || '', groupPct: Number(s.group_discount_pct) || 0, manualPct: Number(s.discount_pct) || 0,
        categoryPct: Number(s.category_discount_pct) || 0, categoryDiscountAmt: Number(s.category_discount_amt) || 0,
        categoryInstruments: Number(s.category_discount_instruments) === 1,
        subtotal: s.subtotal, beforeTax: s.total_before_tax, total: s.total_cost,
        instrumentLines: lines.instrumentLines,
        staffLines: lines.staffLines,
        // A cancelled booking's rules about times do not apply (they cannot be changed), so no problems.
        problems: [],
        saved: {
          subtotal: s.subtotal, totalBeforeTax: s.total_before_tax, total: s.total_cost,
          tierId: s.tier_id, tierOverheadPct: s.tier_overhead_pct, categoryStaffPct: s.category_staff_pct,
          categoryPct: Number(s.category_discount_pct) || 0, categoryDiscountAmt: Number(s.category_discount_amt) || 0,
          categoryInstruments: Number(s.category_discount_instruments) === 1,
          instrumentLines: lines.instrumentLines, staffLines: lines.staffLines
        }
      }
    };
  }

  const totalsOf = (bom) => ({ subtotal: bom.subtotal, totalBeforeTax: bom.beforeTax, total: bom.total });
  // The lab the command RESOLVED (checkLab: case, accents and spacing are not the lab's own) and the group discount percent it writes. The
  // approval dialog states these, never a lookup of its own on the text that was typed. The percent is a number (kept in the assistant's
  // copy); the lab's name is stored text, which the assistant's copy leaves out unless it already holds it.
  const labOf = (lab, pct) => ({ groupOrg: lab || '', groupPct: Number(pct) || 0 });
  // The category discount percent the command writes (issue #71), a number, as groupPct, and whether it covers the instruments (true / false).
  const categoryOf = (pct, instruments) => ({ categoryPct: Number(pct) || 0, categoryInstruments: instruments === true });

  /* ================================================================================
     bookings.price (B16)
     ================================================================================ */
  Commands.define({
    name: 'bookings.price',
    title: 'Price Booking',
    fromRequest: true,
    // Text that comes from stored records only (an instrument's or a person's name, a unit, a tier's name): the lab, the
    // problems' wording and the like repeat the request and are not given to an assistant whose contacts are hidden.
    assistantKeep: ['name', 'costUnit', 'tierName'],
    description: 'Work out what a booking costs without saving anything: every instrument and staff line (hours, billed hours with the one-hour minimum, rate, amount), the subtotal (the gross value of the session), the lab\'s group discount and any manual discount, the booking category\'s discount (`categoryPct`, `categoryDiscountAmt`; on staff time `categoryStaffDiscountAmt`, and on the instruments `categoryInstrumentDiscountAmt`, which is 0 unless Admin Mode approved the discount for this booking\'s instruments, `categoryInstruments`), overhead (from the lab\'s pricing tier), tax and the total. Takes the same fields as bookings.create. With `id`, the fields are changes to that existing booking, and the answer also says whether saving would keep the booking\'s saved total unchanged (nothing that affects price changed) or re-price it at today\'s rates, and whether the booking has already started (`started`, from its stored date and start time); whenever a saved total is kept, `saved` also holds the saved amount of every instrument line and the saved hours and amount of every staff line, which are the figures to show for it (today\'s rates may no longer produce them). Refuses unknown or retired records, and a negative amount, the same way create and update would; it does not check conflicts, and refuses nothing for Admin Mode. For a booking whose instruments an admin approved for the category discount, it answers as Save would with the Admin Mode the caller has now: `categoryInstrumentsDropped` is true when saving would drop that approval because the instruments\' charge went up, and `categoryInstrumentsNeedsAdmin` is true when saving would be refused because approving, withdrawing or keeping it needs Admin Mode. A half-filled form still gets a price: anything about the start and end times or a staff member\'s billed hours that saving would refuse (a start without an end, an instrument or staff member with no times, an end before the start, a staff window with one end, backwards or outside the booking) is listed in `problems`, each with the field and the same wording saving would use, instead of stopping the quote. When editing an existing booking, only what you changed is checked: an older booking saved in a shape the rules now refuse (for example an instrument with no times) shows no problem until its times, instruments or staff are changed, or anything else re-prices it (its lab, its category or a discount). A booking whose stored start or end is not a time (an older booking can hold such text) needs that time typed first when its times, instruments, staff or price change: it is listed in `problems` as `stored-time-invalid`, which names the time to type. For a CANCELLED booking it quotes nothing new: its money is locked until it is reinstated, so the answer is its saved total and saved lines, marked locked and frozen, with no problems listed, and says whether bookings.update would refuse the changes sent. While the person has not allowed the assistant to see contact details, the answer is terse: each problem gives only its field, and the lab is not repeated.',
    readOnly: true,
    input: { type: 'object', properties: Object.assign({ id: { type: 'integer', description: 'Optional: an existing booking to price an edit of.' } }, FIELDS, REPEAT_FIELDS) },
    run(input, h) {
      const cur = input.id != null ? loadCurrent(h, input.id) : null;
      const v = overlay(Object.assign({}, input, { note: undefined }), cur, h);
      // For an edit, what is checked is what the person CHANGED (see changedParts): an old booking
      // that holds a shape the rules now refuse is quoted, and shows no problem, until its times,
      // instruments or staff are touched.
      const parts = cur ? changedParts(cur, v) : null;
      checkValues(v, h, cur, !!(cur && (cur.row.is_cancelled || !parts.instruments)));
      derivePercents(v, input, cur, h);
      // B11: a cancelled booking's money is locked, so the only honest quote is what is stored.
      if (cur && cur.row.is_cancelled) return lockedQuote(cur, v, input.id, h.now());
      const bom = priceBooking(v);
      const out = breakdown(bom, v.groupOrg, v.category);
      // D-o: the approval for the instruments was dropped by this edit because their charge went up and Admin Mode is off (what Save will do).
      out.categoryInstrumentsDropped = v.categoryInstrumentsDropped === true;
      // ...and the approval decision Save would refuse with the caller's Admin Mode (gateAdmin's two approval checks, read from the same flags):
      // the dialog asked with the Admin Mode the tab has now, so it can say before Save that Save will refuse (an Include click made in
      // Admin Mode, Admin Mode then switched off in another tab).
      out.categoryInstrumentsNeedsAdmin = h.ctx.admin !== true && (v.categoryInstrumentsDecided === true || v.categoryInstrumentsRaised === true);
      // B12: on an edit with nothing priced changed, a save keeps the stored money untouched.
      const frozen = !!cur && !pricedInputsChanged(cur, v);
      // The same refusal bookings.update makes when something else re-prices a booking that
      // holds a negative amount — so the quote never says yes where Save says no.
      if (cur && !frozen && !parts.instruments) refuseNegativeAmounts(v, h);
      out.frozen = frozen;
      // Whenever a saved total is returned, so are the saved lines it was made of — what a save
      // keeps. (A re-price's "saved" figures are simply the lines just priced.)
      out.saved = frozen
        ? Object.assign({
          subtotal: cur.row.subtotal, totalBeforeTax: cur.row.total_before_tax, total: cur.row.total_cost,
          tierId: cur.row.tier_id, tierOverheadPct: cur.row.tier_overhead_pct, categoryStaffPct: cur.row.category_staff_pct,
          categoryPct: Number(cur.row.category_discount_pct) || 0, categoryDiscountAmt: Number(cur.row.category_discount_amt) || 0,
          categoryInstruments: Number(cur.row.category_discount_instruments) === 1
        }, savedLines(cur.row.id))
        : {
          subtotal: bom.subtotal, totalBeforeTax: bom.beforeTax, total: bom.total, tierId: bom.tierId, tierOverheadPct: bom.tierOverheadPct, categoryStaffPct: bom.categoryStaffPct,
          categoryPct: bom.categoryPct, categoryDiscountAmt: bom.categoryDiscountAmt, categoryInstruments: bom.categoryInstruments,
          instrumentLines: out.instrumentLines.map((l) => ({ id: l.id, name: l.name, amount: l.amount, line: l.line })),
          staffLines: out.staffLines.map((l) => ({ id: l.id, name: l.name, start: l.start || '', end: l.end || '', line: l.line }))
        };
      // Pricing stays lenient (a half-filled form still gets a total); what a save would refuse
      // about the times and staff hours is listed beside it, from the code the save runs.
      // For an edit, they are listed exactly when bookings.update would apply them: when the times,
      // instruments or staff changed, or anything else that re-prices the booking did. An old
      // booking whose price is being kept shows none.
      out.problems = !parts || parts.any || !frozen ? timeProblems(v).map((p) => ({ field: p.field, message: p.message })) : [];
      // Whether the stored booking has started — judged exactly as bookings.update judges it, from
      // the stored date and start time against the command's own clock — so the Edit Booking
      // dialog's "has started" hint is this answer and not a second copy of the rule.
      if (cur) out.started = hasStarted(cur.row.date, cur.row.start_time, h.now());
      return {
        id: cur ? input.id : undefined,
        message: frozen ? `Saved total ${UI.fmtMoney(cur.row.total_cost)} would be kept` : `Total ${UI.fmtMoney(bom.total)}`,
        data: out
      };
    }
  });

  /* ================================================================================
     bookings.conflicts — the dialog's live advisory
     ================================================================================ */
  Commands.define({
    name: 'bookings.conflicts',
    title: 'Check Booking Conflicts',
    fromRequest: true,
    // While contact details are hidden NO sentence of this answer reaches the assistant: a sentence joins its fixed words to stored text
    // ("on" + the title "1220 review") and to stored numbers (a limit of 1440 minutes), and scrubbed as one string either can be hidden as a
    // contact value, so what the assistant reads from it would depend on a value it can only guess (ruling D1, sixth review). The clashes come
    // as `clashes` (and `byDate[].clashes`), each a kind, a fixed sentence for the kind and its pieces: a stored instrument, staff, title and
    // time as a text of its own (hidden by value on its own, which is what `assistantKeep` names) and the limits as numbers. The instruments
    // marked Maintenance or Down come as `unavailable`, each a name and a status. The staff and repeat advisories repeat the request and are
    // not given.
    assistantKeep: ['instrument', 'staff', 'title', 'start', 'end', 'status'],
    // `existingOverlap` is a fixed sentence of the code (it holds no stored text and none of the request), so it is given as it is and is never hidden by value.
    assistantFixed: {
      kind: Object.keys(CLASH_SAYS),
      says: Object.values(CLASH_SAYS),
      existingOverlap: [EXISTING_OVERLAP_NOTE]
    },
    assistantOmit: () => ['conflicts', 'instrumentStatus'],
    description: 'Check whether a time slot is free, without saving anything. Lists every clash: an instrument or facility staff member already booked in an overlapping slot that day (cancelled bookings never block), and each instrument\'s own limits (minimum and maximum booking length, minimum gap between bookings, minimum advance notice). Also warns about instruments marked Maintenance or Down and about a category that needs a facility staff member. A booking without a start and end time never holds a slot, and a cancelled booking holds none, so neither ever clashes with anything. Pass `excludeId` when checking an existing booking\'s new times so it does not clash with itself. With `excludeId`, a date, start or end you leave out means the one stored on that booking, while one you send blank (or null) means none. Without a start and end (none sent and, for an edit, none stored) only the warnings are returned. To check a repeating booking, give `repeatUntil` (and `repeatWeeks`) as you would when creating it: every date in the series is checked, and the clashes come back worded exactly as creating the series would refuse them, with each date named. A repeat that could not be created (an end date before the start, or more than the limit of bookings) is not an error here: the reason comes back in `repeatAdvisory` and only the first date is checked. `byDate` (present only when there is a clash) lists each day that has one, with that day\'s clashes. For a booking being edited (`excludeId`) whose date, times, instruments and staff have not moved, no clash is reported, because saving does not check a slot that has not moved; if that booking already overlaps another booking, `existingOverlap` says so in a short note. While the person has not allowed the assistant to see contact details, the answer is terse. The clashes come as a list of entries in `clashes` (and in `byDate` for a repeating booking), not as sentences. Each entry gives the kind of clash, a fixed sentence for that kind, the instrument or staff member, the other booking\'s title, start and end times, and the limit in minutes or hours. The instruments marked Maintenance or Down come in `unavailable`, each with its name and status. The staff and repeat warnings are not returned.',
    readOnly: true,
    input: {
      type: 'object',
      properties: Object.assign({
        date: { type: ['string', 'null'], format: 'date', description: 'The day, YYYY-MM-DD, or blank / null for none. With `excludeId`, left out means the day stored on that booking; sent blank means none.' },
        start: { type: ['string', 'null'], format: 'time', description: 'Start time, HH:MM, or blank / null for none. With `excludeId`, left out means the start stored on that booking; sent blank means none.' },
        end: { type: ['string', 'null'], format: 'time', description: 'End time, HH:MM, or blank / null for none. With `excludeId`, left out means the end stored on that booking; sent blank means none.' },
        instrumentIds: { type: 'array', items: { type: 'integer' }, uniqueItems: true, description: 'Instrument ids to check.' },
        staffIds: { type: 'array', items: { type: 'integer' }, uniqueItems: true, description: 'Facility staff person ids to check.' },
        category: { type: 'string', description: 'The booking category, for the staff-required warning.' },
        excludeId: { type: 'integer', description: 'An existing booking being edited: it is not counted against itself.' },
        skipNotice: { type: 'boolean', description: 'Skip the advance-notice rule. When omitted with excludeId, it is skipped exactly when the date and start time are unchanged from what is stored (an edit that does not move the booking).' }
      }, REPEAT_FIELDS)
    },
    run(input, h) {
      const instrumentIds = input.instrumentIds || [];
      const staffIds = input.staffIds || [];
      const category = input.category || '';
      instrumentIds.forEach((id, i) => h.need('instruments', id, 'Instrument', `instrumentIds[${i}]`));
      staffIds.forEach((id, i) => h.need('people', id, 'Person', `staffIds[${i}]`));
      const stored = input.excludeId != null ? h.need('meetings', input.excludeId, 'Booking', 'excludeId') : null;
      // The slot, read as a save of an edit reads it (slotOf): a date or time that was not sent is the stored one.
      const { date, start, end } = slotOf(input, stored);

      // Mirrors renderBookingConflicts: an edit that keeps an old booking's category and its
      // (empty) staff does not warn, because bookings.update would not refuse it (BK-19).
      let staffAdvisory = categoryStaffAdvisory(category, staffIds);
      if (stored && !staffIds.length) {
        const storedStaff = DB.row('SELECT COUNT(*) AS n FROM meeting_staff WHERE meeting_id=?', [stored.id]).n;
        if ((stored.category || '') === category && storedStaff === 0) staffAdvisory = '';
      }
      const instrumentStatus = instrumentStatusAdvisory(instrumentIds);
      const skipNotice = input.skipNotice != null
        ? input.skipNotice
        : !!stored && noticeKept(stored, { date, start, end });

      // A repeat: every occurrence is checked, by the code create refuses with. A repeat that
      // cannot be expanded is an advisory, not an error — the date is checked on its own.
      let dates = [date];
      let repeatAdvisory = '';
      if (input.repeatUntil && date) {
        const plan = planRepeat(date, input);
        const problem = repeatWeeksProblem(input) || plan.problem;
        if (problem) repeatAdvisory = problem.message;
        else dates = plan.dates;
      }
      // Only the assistant whose contact details are hidden is also given the pieces (see assistantKeep above); everyone else reads what they always read.
      const pieces = h.ctx.contactsHidden === true;
      // The slot of an edit that has not moved is not checked by bookings.update, so it reports no clash here either (the same rule, the
      // same comparison: date, times, instruments and staff against what is stored). If the booking already overlaps another one it says
      // so in `existingOverlap`, which is a note and not a clash.
      let clash;
      let existingOverlap = '';
      const slotKept = !!stored && dates.length === 1 && slotAsStored(stored, { date, start, end }) &&
        sameIds(instrumentIds, DB.rows('SELECT instrument_id AS id FROM meeting_instruments WHERE meeting_id=?', [stored.id]).map((r) => r.id)) &&
        sameIds(staffIds, DB.rows('SELECT person_id AS id FROM meeting_staff WHERE meeting_id=?', [stored.id]).map((r) => r.id));
      if (slotKept) {
        clash = { list: [], text: '', byDate: [], clashes: pieces ? [] : undefined };
        if (!stored.is_cancelled && holdsOverlap({ date, start, end, excludeId: input.excludeId, instrumentIds, staffIds }, h.now())) existingOverlap = EXISTING_OVERLAP_NOTE;
      } else {
        clash = occurrenceConflicts(dates, { start, end, excludeId: input.excludeId, instrumentIds, staffIds, skipNotice }, h.now(), pieces);
      }
      const data = { timesGiven: !!(start && end), occurrences: dates.length, conflicts: clash.list, instrumentStatus, staffAdvisory, repeatAdvisory };
      // (A series has no flat list: its clashes are in byDate, day by day.)
      if (pieces) { if (clash.clashes) data.clashes = clash.clashes; data.unavailable = instrumentStatusPieces(instrumentIds); }
      if (clash.byDate.length) data.byDate = clash.byDate;       // only a day that has a clash is listed
      if (existingOverlap) data.existingOverlap = existingOverlap;
      return { message: !start || !end ? '' : (clash.text || 'No conflicts with existing bookings.'), data };
    }
  });

  /* ================================================================================
     bookings.create — moved from app.js bookingSave / bookingSaveImpl
     ================================================================================ */
  Commands.define({
    name: 'bookings.create',
    title: 'New Booking',
    description: 'Book a session: a date, optionally a start and end time, the people attending, the instruments and facility staff used, and who is billed (project, grant, lab). The price is worked out from the facility\'s current rates and saved with the booking; the lab\'s standing group discount and the category\'s default discount on staff time (for example a free consult) apply automatically; instruments are charged in full unless Admin Mode approves the category discount for them (categoryDiscountInstruments). Refuses a slot that clashes with another booking or breaks an instrument\'s booking limits, retired people/instruments/grants, non-staff in the staff list, a category that needs staff without any, and a manual discount, a discount change or an approval of the category discount on instruments outside Admin Mode. Asks for confirmation before booking an instrument marked Maintenance or Down, or adding work to an archived project. With repeatUntil, creates one independent booking per week (or every repeatWeeks weeks) — all of them or none. Returns the first booking\'s id; data.ids lists every booking created.',
    input: { type: 'object', properties: Object.assign({}, FIELDS, REPEAT_FIELDS), required: ['title', 'date'] },
    run(input, h) {
      checkRanges(input, h);
      const v = overlay(input, null, h);
      // BK-01, BK-02 — the dialog's own words.
      if (!v.title) h.fail('required', 'Booking title required', 'title');
      if (!v.date) h.fail('required', 'Date is required', 'date');
      checkValues(v, h, null, false);
      checkTimes(v, h);
      derivePercents(v, input, null, h, { gate: true });
      gateAdmin(v, h, null);
      // BK-19 / FB-29: before the repeat is even expanded, so every occurrence inherits it.
      if (DB.categoryPolicy(v.category).requires_staff && !v.staff.length) {
        h.fail('staff-required', `"${v.category}" bookings require a facility staff member`, 'staff');
      }
      const dates = occurrenceDates(v, input, h);

      const instrumentIds = v.instruments.map((it) => it.id);
      const staffIds = v.staff.map((st) => st.id);
      const clash = occurrenceConflicts(dates, { start: v.start, end: v.end, excludeId: 0, instrumentIds, staffIds }, h.now());
      if (clash.text) h.fail('conflict', clash.text);

      askBeforeWriting(h, v, null, true); // B10: on create, always (CE-07)

      // BK-18: one price for every occurrence, at the rates in force now.
      const bom = priceBooking(v);
      const attendees = attendeeNames(v.attendeeIds);
      const tagPlan = planTags(v.tags, '', h);
      const ids = dates.map((d) => {
        DB.run(`INSERT INTO meetings (project_id, grant_id, title, date, start_time, end_time, attendees, link, note, actions, discount_pct, group_org, group_discount_pct, subtotal, total_before_tax, total_cost, category, tier_id, tier_overhead_pct, category_staff_pct, category_discount_pct, category_discount_amt, category_instrument_discount_amt, category_discount_instruments, tags)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [v.projectId, v.grantId, v.title, d, v.start, v.end, attendees, '', v.note, v.actions, bom.manualPct, v.groupOrg, bom.groupPct,
          bom.subtotal, bom.beforeTax, bom.total, v.category, bom.tierId, bom.tierOverheadPct, bom.categoryStaffPct, bom.categoryPct, bom.categoryDiscountAmt, bom.categoryInstrumentDiscountAmt, bom.categoryInstruments ? 1 : 0, v.tags]);
        const mid = h.lastId();
        v.attendeeIds.forEach((pid) => DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?,?)', [mid, pid]));
        writeLines(mid, bom);
        return mid;
      });
      applyTagPlan(tagPlan);
      return {
        id: ids[0],
        entity: 'meetings',
        message: (ids.length > 1 ? `${ids.length} bookings created` : 'Booking saved') + oneOffSentence(tagPlan, ids.length),
        data: Object.assign({ ids, dates }, totalsOf(bom), labOf(v.groupOrg, bom.groupPct), categoryOf(bom.categoryPct, bom.categoryInstruments), oneOffData(tagPlan))
      };
    }
  });

  /* ================================================================================
     bookings.update — moved from app.js bookingEditSave / bookingEditSaveImpl
     ================================================================================ */
  Commands.define({
    name: 'bookings.update',
    title: 'Edit Booking',
    description: 'Change an existing booking. Send the id and only the fields that change; everything else stays as it is. A list that is sent (attendeeIds, instruments, staff) REPLACES the booking\'s whole list — leave someone out and they are removed. If nothing that affects the price changes (times, instruments and amounts, staff and their hours, the lab, the category, any discount), the booking keeps its saved total even if rates have changed since; otherwise the whole booking is re-priced at today\'s rates. Changing the lab applies the new lab\'s standing discount, and changing the category applies the new category\'s default discount (on staff time; an approval of the category discount on the instruments is dropped with the old category). A re-price keeps the booking\'s saved discount percents (unless the lab, the category or the discount itself is changed); a booking saved before category discounts existed has none, and keeps none when re-priced, unless the category changes or Admin Mode applies it. A cancelled booking is locked for money and holds no slot: its times, instruments, staff, lab, category and discounts (the category discount included) cannot change until it is reinstated, while its title, notes, date, project, grant, tags and attendees can, and it is not checked for clashes. Once a booking has started, two changes need Admin Mode, because they would undo a charge that now stands: moving it (cancelled or not) to a date or start time that has not arrived yet, and any change that lowers its total. The refusals are those of bookings.create, with these differences: advance notice is not re-checked when the date and start time are unchanged; the question about an instrument marked Maintenance or Down is skipped for a session that has already started when its instruments are unchanged; and a booking saved without facility staff in a category that now needs them stays editable as long as its category and (empty) staff list are unchanged. Moving a booking onto an archived project asks first; editing one already there does not. The rules about times, amounts and staff hours are applied to what you CHANGE: an older booking saved in a shape they now refuse (an instrument with no times, a start with no end, a negative amount, a staff window with one end or outside the booking) can still have its title, notes, date, project, grant and attendees edited, with everything else left exactly as stored — until its times, instruments or staff are changed, or anything else re-prices it (its lab, its category or a discount), and then the whole result must satisfy them. Likewise a clash with another booking is checked only when the date, times, instruments or staff change. A booking whose stored start or end is not a time (an older booking can hold such text) needs that time typed first when its times, instruments, staff or price change: it is refused with `stored-time-invalid`, which names the time to type.',
    input: { type: 'object', properties: Object.assign({}, ID_FIELD, FIELDS), required: ['id'] },
    run(input, h) {
      const cur = loadCurrent(h, input.id); // G2: a missing booking is 'not-found', not a silent "updated"
      checkRanges(input, h);
      const s = cur.row;
      const id = input.id;
      const locked = !!s.is_cancelled;
      const v = overlay(input, cur, h);
      // BK-01 (the edit dialog's own, different, words), BK-02.
      if (!v.title) h.fail('required', 'Title required', 'title');
      if (!v.date) h.fail('required', 'Date is required', 'date');
      // B1–B3 judge what was CHANGED, not what was sent (changedParts): a booking made by 1.13.0
      // in a shape they now refuse stays editable — title, note, attendees and the rest — until
      // its times, instruments or staff are touched, and then the whole result must satisfy them.
      const parts = changedParts(cur, v);
      checkValues(v, h, cur, locked || !parts.instruments);
      derivePercents(v, input, cur, h, { gate: true });

      const changed = pricedInputsChanged(cur, v);
      // B11: a cancelled booking is locked for money.
      if (locked && changed) {
        h.fail('cancelled-locked', 'This booking is cancelled. Reinstate it to change its times, instruments, staff or billing.');
      }
      // …or until anything else that re-prices it changes (the lab, the category, a discount):
      // pricing a shape B1–B3 forbid again would store a nonsense total (twelve staff hours on a
      // two-hour booking). Only an edit that leaves the price alone may leave the shape alone.
      if (!locked && (parts.any || changed)) checkTimes(v, h);
      if (!locked && changed && !parts.instruments) refuseNegativeAmounts(v, h);
      gateAdmin(v, h, cur);

      // B17 (owner): once a booking has started, its charge stands unless Admin Mode waives it.
      // Two edits could get around that without Admin Mode, so both need it:
      //   - moving a booking that has started (live or cancelled) to a date or start time that
      //     has not arrived yet — it could then be cancelled as "not started" and lose its charge;
      //   - any change that lowers the total of a booking that has started.
      // Corrections that keep a started booking in the past, and changes that raise or keep its
      // total, are untouched. "Started" is judged on what is stored, against h.now().
      const wasStarted = hasStarted(s.date, s.start_time, h.now());
      const whenMoved = (s.date || '') !== v.date || (s.start_time || '') !== v.start;
      if (whenMoved && wasStarted && !hasStarted(v.date, v.start, h.now())) {
        h.admin('Only Admin Mode can move a booking that has already started to a time that has not started yet');
      }
      if (wasStarted && !locked && changed && priceBooking(v).total < (Number(s.total_cost) || 0)) {
        h.admin('Only Admin Mode can lower the charge of a booking that has already started');
      }

      // BK-19: an old booking saved with this category and no staff stays editable as long as
      // neither the category nor the (empty) staff list changes.
      const staffIds = v.staff.map((st) => st.id);
      const storedStaffIds = cur.staff.map((st) => st.id).sort((a, b) => a - b);
      const sortedStaff = staffIds.slice().sort((a, b) => a - b);
      const staffUnchanged = storedStaffIds.length === sortedStaff.length && storedStaffIds.every((x, i) => x === sortedStaff[i]);
      const exempt = (s.category || '') === v.category && staffUnchanged && storedStaffIds.length === 0;
      if (DB.categoryPolicy(v.category).requires_staff && !staffIds.length && !exempt) {
        h.fail('staff-required', `"${v.category}" bookings require a facility staff member`, 'staff');
      }

      // BK-13: a cancelled booking gave its slot back, so it is not checked against others.
      // BK-12: notice is skipped when neither the date nor the start time moves.
      // The slot is checked only when it MOVED (date, times, instruments or staff): an old booking
      // that already overlaps another, or breaks a limit an instrument has since been given, must
      // still be able to have its title changed.
      const instrumentIds = v.instruments.map((it) => it.id);
      const slotMoved = !slotAsStored(s, v) ||
        !sameIds(instrumentIds, cur.instruments.map((it) => it.id)) || !sameIds(staffIds, cur.staff.map((st) => st.id));
      if (!locked && slotMoved) {
        const skipNotice = noticeKept(s, v);
        const conflicts = findConflicts({ date: v.date, start: v.start, end: v.end, excludeId: id, instrumentIds, staffIds, skipNotice }, h.now());
        if (conflicts.length) h.fail('conflict', conflicts.join('; '));
      }

      // B10 / CE-07: on an edit, ask only if the instruments changed or the session is still to come.
      const instrumentsUnchanged = sameIds(instrumentIds, cur.instruments.map((it) => it.id));
      askBeforeWriting(h, v, cur, !instrumentsUnchanged || !hasStarted(v.date, v.start, h.now()));

      // B12 / BK-54: re-price only when a priced input changed; otherwise every money column and
      // every line row stays exactly as saved.
      const bom = priceBooking(v);
      const attendees = attendeeNames(v.attendeeIds);
      const tagPlan = planTags(v.tags, s.tags, h);
      DB.run(`UPDATE meetings SET title=?, date=?, start_time=?, end_time=?, project_id=?, grant_id=?, attendees=?, note=?, actions=?,
                discount_pct=?, group_org=?, group_discount_pct=?, subtotal=?, total_before_tax=?, total_cost=?, category=?,
                tier_id=?, tier_overhead_pct=?, category_staff_pct=?, category_discount_pct=?, category_discount_amt=?, category_instrument_discount_amt=?, category_discount_instruments=?, tags=?, updated_at=datetime('now') WHERE id=?`,
      // The percents are written as stored unless something priced changed: the pricing clamps them
      // to 0–100, and an old booking's untouched save must not move a column.
      [v.title, v.date, v.start, v.end, v.projectId, v.grantId, attendees, v.note, v.actions,
        changed ? bom.manualPct : v.manualPct, v.groupOrg, changed ? bom.groupPct : v.groupPct,
        changed ? bom.subtotal : s.subtotal,
        changed ? bom.beforeTax : s.total_before_tax,
        changed ? bom.total : s.total_cost,
        v.category,
        changed ? bom.tierId : s.tier_id,
        changed ? bom.tierOverheadPct : s.tier_overhead_pct,
        changed ? bom.categoryStaffPct : s.category_staff_pct,
        // Issue #71: written as stored (NULL included, for a booking saved before the category discount existed) unless re-priced.
        changed ? bom.categoryPct : s.category_discount_pct,
        changed ? bom.categoryDiscountAmt : s.category_discount_amt,
        // ...and its instrument part (D-o's baseline), on its own: written on every re-price, kept as stored otherwise.
        changed ? bom.categoryInstrumentDiscountAmt : s.category_instrument_discount_amt,
        // The owner's ruling on Q1: the approval for the instruments, written as stored unless re-priced (an approval that changes always re-prices).
        changed ? (bom.categoryInstruments ? 1 : (s.category_discount_instruments == null ? null : 0)) : s.category_discount_instruments,
        v.tags, id]);
      // BK-55: attendees always rebuild.
      DB.run('DELETE FROM meeting_people WHERE meeting_id=?', [id]);
      v.attendeeIds.forEach((pid) => DB.run('INSERT INTO meeting_people (meeting_id, person_id) VALUES (?,?)', [id, pid]));
      if (changed) {
        DB.run('DELETE FROM meeting_instruments WHERE meeting_id=?', [id]);
        DB.run('DELETE FROM meeting_staff WHERE meeting_id=?', [id]);
        writeLines(id, bom);
      }
      applyTagPlan(tagPlan);
      const saved = changed ? totalsOf(bom) : { subtotal: s.subtotal, totalBeforeTax: s.total_before_tax, total: s.total_cost };
      return { id, entity: 'meetings', message: 'Booking updated' + oneOffSentence(tagPlan, 1), data: Object.assign({ repriced: changed }, saved, labOf(v.groupOrg, changed ? bom.groupPct : v.groupPct), categoryOf(changed ? bom.categoryPct : v.categoryPct, changed ? bom.categoryInstruments : Number(s.category_discount_instruments) === 1), oneOffData(tagPlan)) };
    }
  });

  /* ================================================================================
     bookings.cancel — moved from app.js cancelBooking (B13). Also the edit dialog's
     "Cancel Booking" button: deleteBookingFromModal only calls cancelBooking.
     ================================================================================ */
  Commands.define({
    name: 'bookings.cancel',
    title: 'Cancel Booking',
    description: 'Cancel a booking. It stays on the record with its line items and frees its instrument and staff time. Whether its charge still counts toward Project Costs follows the facility\'s cancellation rules (by default: dropped before the start time, kept after it). After the start time, in Admin Mode, a person chooses to keep or waive the charge (`billing`); without Admin Mode `billing` may only repeat what the rule gives. A booking with no attendees, instruments, staff or cost is an empty note and is deleted permanently instead. Every outcome needs a person\'s confirmation. The keep-or-waive choice exists only for a booking that has a charge. Deleting an empty booking destroys it completely — its title, notes, action items and tags are lost — and `billing` is ignored there. Returns data.outcome ("cancelled" or "deleted") and data.billingRetained. Refuses a booking that is already cancelled — use bookings.reinstate to undo.',
    destructive: true,
    input: {
      type: 'object',
      properties: Object.assign({}, ID_FIELD, {
        billing: { type: 'string', enum: ['keep', 'waive'], description: 'Keep or waive the charge. Chosen by a person in Admin Mode when a started booking with a charge is cancelled.' }
      }),
      required: ['id']
    },
    run(input, h) {
      const mt = h.need('meetings', input.id, 'Booking');
      const id = input.id;
      // G6 / BK-56 / LB-08: no longer a toggle — cancelling a cancelled booking does not reinstate it.
      if (mt.is_cancelled) h.fail('already-cancelled', `"${mt.title}" is already cancelled. To change whether its charge is kept, reinstate it and cancel it again.`, 'id');

      // BK-57 / CT-07: an empty note has nothing to keep, so it is deleted instead.
      const refs = DB.countBookingRefs(id);
      if (!refs.any) {
        h.confirm('delete', {
          title: 'Delete Booking',
          message: `"${mt.title}" has no attendees, instruments, staff or cost recorded against it, so there's no record to keep. Delete permanently?`,
          confirmText: 'Delete', danger: true
        });
        // moved from app.js deleteMeetingRaw — child rows removed explicitly (CLAUDE.md,
        // "Cascading deletes"; G7, BK-63).
        DB.run('DELETE FROM meeting_people WHERE meeting_id=?', [id]);
        DB.run('DELETE FROM meeting_instruments WHERE meeting_id=?', [id]);
        DB.run('DELETE FROM meeting_staff WHERE meeting_id=?', [id]);
        DB.run('DELETE FROM meetings WHERE id=?', [id]);
        DB.pruneOneOffTags();     // a one-off tag only this booking carried goes with it
        return { id, entity: 'meetings', message: 'Booking deleted', data: { outcome: 'deleted', billingRetained: false } };
      }

      const started = hasStarted(mt.date, mt.start_time, h.now());
      const total = Number(mt.total_cost) || 0;
      const adminOn = h.ctx.admin;
      // B13: the Settings rules decide (CLAUDE.md is out of date here — LB-14).
      const beforeCharge = DB.getConfigNum('cancel_before_start_charge', 0) === 1;
      const afterCharge = DB.getConfigNum('cancel_after_start_charge', 1) === 1;
      const ruleRetain = started ? afterCharge : beforeCharge;
      const money = UI.fmtMoney(total);
      let retained;

      if (started && adminOn && total > 0) {
        // BK-60 / CT-05: a person in Admin Mode chooses; the Settings rules do not apply. Whether the charge of a started booking is
        // kept or waived is a use of Admin Mode like any other (owner's ruling A2: an outside caller granted it says so in the
        // person's dialog, and its own `billing` answer is the one question, so the Admin Mode decision is not asked twice).
        h.admin('Only Admin Mode can choose whether the charge of a booking that has already started is kept or waived', { coveredByChoice: 'billing' });
        const billing = h.choice('billing', {
          title: 'Cancel Booking',
          message: `"${mt.title}" has already passed its start time, so the facility held that slot. The booking stays on the record either way — does its ${money} charge still count toward Project Costs?`,
          options: [{ value: 'waive', label: 'Cancel & Waive Charge' }, { value: 'keep', label: 'Cancel & Keep Charge' }]
        });
        retained = billing === 'keep';
      } else {
        retained = total > 0 && ruleRetain;
        const ruled = retained ? 'keep' : 'waive';
        if (input.billing && input.billing !== ruled) {
          // G10: only Admin Mode may override the rule — and even Admin Mode only can once the
          // booking has started and carries a charge, exactly the case handled above (AD-05).
          if (!adminOn) h.admin('Only Admin Mode can override the cancellation rule for this booking\'s charge');
          h.fail('invalid-value', `This booking's charge follows the cancellation rule (${ruled}); a choice is only offered once a booking with a charge has started`, 'billing');
        }
        // BK-58 / BK-59 / CT-06: the dialog's exact sentences, as plain text.
        const line = started
          ? (total > 0
            ? (afterCharge
              ? `Its start time has passed, so the slot was held and its ${money} charge still counts toward Project Costs.${adminOn ? '' : ' Only Admin Mode can waive it.'}`
              : `Its start time has passed, but this facility's cancellation rule drops the charge for after-start cancellations, so its ${money} charge is dropped from Project Costs.`)
            : 'Its start time has passed, so it stays on the record as a late cancellation.')
          : (total > 0
            ? (beforeCharge
              ? `It hasn't started yet, but this facility's cancellation rule keeps the charge for before-start cancellations, so its ${money} charge still counts toward Project Costs.`
              : `It hasn't started yet, so its ${money} charge is dropped from Project Costs.`)
            : "It hasn't started yet, so nothing is charged.");
        h.confirm('cancel', {
          title: 'Cancel Booking',
          message: `Cancel "${mt.title}"? ${line} The booking stays logged with its line items, and its instrument and staff time is freed up for other bookings.`,
          confirmText: 'Cancel Booking', cancelText: 'Keep Booking'
        });
      }

      DB.setBookingCancelled(id, true, retained);
      return {
        id, entity: 'meetings',
        message: retained ? 'Booking cancelled — charge kept' : 'Booking cancelled',
        data: { outcome: 'cancelled', billingRetained: retained }
      };
    }
  });

  /* ================================================================================
     bookings.reinstate — moved from app.js reinstateBooking
     ================================================================================ */
  Commands.define({
    name: 'bookings.reinstate',
    title: 'Reinstate Booking',
    description: 'Undo a cancellation: the booking holds its instrument and staff time again and its charge counts toward Project Costs as normal. Refused if that time has since been booked by someone else or breaks an instrument\'s booking limits (advance notice is not re-checked). Refuses a booking that is not cancelled. The result says data.outcome "reinstated".',
    input: { type: 'object', properties: Object.assign({}, ID_FIELD), required: ['id'] },
    run(input, h) {
      const mt = h.need('meetings', input.id, 'Booking');
      const id = input.id;
      // G6: not a toggle in either direction.
      if (!mt.is_cancelled) h.fail('not-cancelled', `"${mt.title}" is not cancelled`, 'id');
      // BK-62: the booking starts holding its slot again, so it must clear the same check.
      const instrumentIds = DB.rows('SELECT instrument_id FROM meeting_instruments WHERE meeting_id=?', [id]).map((r) => r.instrument_id);
      const staffIds = DB.rows('SELECT person_id FROM meeting_staff WHERE meeting_id=?', [id]).map((r) => r.person_id);
      const conflicts = findConflicts({
        date: mt.date, start: mt.start_time, end: mt.end_time, excludeId: id, instrumentIds, staffIds, skipNotice: true
      }, h.now());
      if (conflicts.length) h.fail('conflict', 'Cannot reinstate — ' + conflicts.join('; '));
      DB.setBookingCancelled(id, false, false);
      return { id, entity: 'meetings', message: 'Booking reinstated', data: { outcome: 'reinstated' } };
    }
  });
})(window);
