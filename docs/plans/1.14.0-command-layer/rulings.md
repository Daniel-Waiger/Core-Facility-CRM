# RULINGS — binding for every builder and verifier of the command layer

The four audit files in this folder describe what the code does TODAY (commit 8f71ff7). This file
says what the commands must do. Where the two differ, this file wins. Where this file is silent,
the command reproduces today's dialog behaviour and wording exactly.

Sources: the facility owner's decisions (marked OWNER) and the orchestrator's design (DESIGN).

## 1. General

G1 (DESIGN). A command enforces everything the form prevents. If a picker hides a record, a select
    only offers certain values, or an input only accepts a certain shape, the command refuses the
    value a dialog user could never have submitted. Use the helpers in js/commands.js — do not
    re-implement them:
      h.need(table, id, label, field)            existence → code 'not-found'
      h.assignable / h.assignableOne             "not retired, or already on this record"; `staff: true`
                                                 also requires is_staff for a NEW assignment
      h.vocab(category, value, {field,label,current})   managed lists (DB.vocabList), "Other" never storable
      h.oneOf(value, list, {field,label,current,allowBlank})   fixed lists from CONST
      h.project(id, {field, current})            see G8
      h.distinctName(table, column, value, {label, exceptId, where, params})   see G9
      h.admin(message)                           see G10
G2 (DESIGN). No silent success. An id that does not exist is 'not-found'. A command that changed
    nothing because its target was missing must not report success.
G3 (DESIGN). Schema checks shape (types, `format: 'date'` = real calendar day YYYY-MM-DD,
    `format: 'time'` = zero-padded 24h HH:MM, integer ids, `uniqueItems` on id lists). Any rule the
    dialog words itself stays in the handler with the dialog's EXACT wording (e.g. 'Name required',
    not the schema's generic 'name is required') — so do not put `minLength`/`minimum` on a field
    whose refusal the dialog already words.
G4 (OWNER: tighten). Numbers: negative amounts, quantities, rates, costs are refused. A percent
    outside 0–100 is REFUSED, never clamped. Non-finite numbers cannot pass the schema.
G5 (DESIGN). Edits are patches: send the id and only the fields that change; the handler overlays
    them on the stored record and validates the whole result (see people.update). A LIST of ids,
    when sent, replaces the whole set — exactly as the dialog's picker does — and the description
    must say so in plain words. Omitted list = unchanged. An id removed from the list is removed
    from the record, retired or not (that is what clicking × does).
G6 (DESIGN). Every state change is its own command and is not a toggle: cancel on a cancelled
    record → refuse 'already-cancelled'; reinstate on an active one → 'not-cancelled'; retire on a
    retired one → 'already-retired'; restore on an active one → 'not-retired'; archive on an
    archived one → 'already-archived'; restore-project on a live one → 'not-archived'.
G7 (DESIGN). "Retire-or-delete" stays one command (`<domain>.retire`, `projects.archive`) whose two
    branches use DIFFERENT confirmation codes — 'delete' (danger: true) and 'retire'/'archive' — and
    which returns `data.outcome` ('deleted' | 'retired' | 'archived'). A caller holding only one
    code can never trigger the other branch. Keep the dialog's confirmation text verbatim.
    Every delete branch removes child rows explicitly (CLAUDE.md, "Cascading deletes").
G8 (OWNER). Archived projects: any command that adds NEW work to an archived project — a new
    booking, service entry, milestone, team member, instrument link, custom field or output, or
    MOVING an existing record onto an archived project — must call `h.project(projectId)` so the
    caller is asked first (code 'archived-project'). Editing a record that already belongs to that
    project passes `{ current: storedProjectId }` and is not asked. Changing an archived project's
    own fields/status, and duplicating one, do not ask.
G9 (OWNER: tighten). Duplicate names ask first (code 'duplicate-name', via h.distinctName): people
    (name), instruments (name), grants (name), projects (title), and a custom-field key within one
    project. On create always; on edit only when the name actually changes (case/space-insensitive).
    Project `code` stays a hard refusal on a duplicate, compared case-insensitively.
G10 (OWNER + DESIGN). Admin Mode (`h.ctx.admin`) is required for: a manual discount that differs
    from the stored one; revoking or re-applying a lab's group discount on a booking; waiving a
    charge on cancellation (bookings AND service entries); per-tier instrument rate overrides.
    Refuse with code 'admin-required'. A command never reads browser storage.
G11 (DESIGN). All messages are plain text (no HTML, no esc()). Title Case for confirmation titles
    and confirmText; sentence case for messages (CLAUDE.md, "UI text").
G12 (DESIGN). Handlers are synchronous and never call DB.transaction, UI.toast, UI.confirmModal,
    document.*, refresh() or anything in app.js / views.js. run() already wraps the handler in one
    transaction — so multi-step saves that were NOT transactional before now are. Pure helpers in
    UI (UI.ymd, UI.today, UI.hoursBetween, UI.billableStaffHours, UI.computeBookingBOM, UI.round2,
    UI.parseTags/joinTags, UI.sanitizeHtml) are fine.
G13 (DESIGN). Time-dependent rules use h.now() / h.today(), never `new Date()` or UI.today().
G14 (DESIGN). Return `{ id, entity: '<table>', message: '<the dialog\'s toast text>', data? }`.
    `data` carries anything the dialog or an AI needs next (outcome, totals, created ids).
G15 (DESIGN). Domain files never depend on each other and never add helpers to js/commands.js.
    If you need a shared helper, stop and say so in your report.
G16 (DESIGN). Descriptions are written for an AI caller choosing a tool: what it does, what it
    refuses, what needs a person's confirmation, and what each id refers to. No developer words
    (schema, join table, transaction) in title or description.

G17 (DESIGN, added after review). A field the dialog shows as a single-line box goes through
    `h.line` (line breaks removed, then trimmed) — a caller must not be able to store a line break
    no dialog could. Multi-line fields (textareas, the rich-text note) use `h.clean`.
G18 (DESIGN, added after review). Parity tests that load the working-tree `js/app.js` must skip
    themselves, with a message, once the old save logic is gone from it — otherwise they compare a
    command with itself and pass for nothing. The rewire task for a domain deletes that domain's
    parity group after confirming it passed immediately before the rewire.
G19 (DESIGN, added after review). `ctx` passed to Commands.run is trusted in-app input. An outside
    caller goes through Commands.runExternal and can supply nothing but the command's input and
    `dryRun`. No description may tell a caller it can pass admin, now, actor or confirmations.

## 2. Bookings

B1 (OWNER: tighten). Times: start and end are given together or not at all. A booking with any
    instrument or any staff member must have both. A booking with neither may be time-less (a
    note or a meeting). End must be after start (today's message: 'End time must be after the start time').
B2 (OWNER: tighten). A staff member's billing window: both ends or neither; start before end; and
    inside the booking's own start–end. Neither = the whole booking (unchanged).
B3 (OWNER: tighten). Instrument amount: never negative; for a time-billed instrument
    (cost_unit 'time') the amount is not used and is stored as 0.
B4 (DESIGN). The group discount percent is NEVER an input. Inputs are `groupOrg` and, optionally,
    `groupDiscount: 'apply' | 'revoke'` (Admin Mode only).
      create: percent = the lab's standing discount (DB.getGroupDiscount(groupOrg)), or 0 if revoked.
      edit:   the stored snapshot is kept unless groupOrg changes (→ the new lab's standing
              percent) or `groupDiscount` is sent ('apply' → current standing, 'revoke' → 0).
    `groupOrg` must be '' or a lab the facility knows (a people.organization value, an ORG vocab
    term, or — on edit — the value already stored on this booking). group_org, the discount and
    the pricing tier are all derived from that ONE value, so they cannot disagree.
B5 (OWNER + DESIGN). `manualDiscountPct` 0–100; on create a non-zero value needs Admin Mode; on
    edit a value different from the stored one needs Admin Mode.
B6 (DESIGN). Category: a term on the booking-category list the form uses, or the stored value.
    Exact match. `category_staff_pct` is stored as what was actually billed (capped at 100).
B7 (DESIGN). Grant: must exist and not be retired unless already on this booking. The grant's
    "Allowed Users" list restricts nothing today and does not start to here.
B8 (DESIGN). Attendees / instruments / staff: h.assignable with `current` = the booking's stored
    ids (empty on create); staff with `staff: true`. The "requires a facility staff member" rule
    therefore counts only real staff.
B9 (DESIGN). Repeats: `repeatWeeks` integer ≥ 1 (default 1), `repeatUntil` a date on or after the
    booking date; more than MAX occurrences is refused, and the message states the true limit
    instead of today's always-"53". Every occurrence is conflict-checked before any is written.
B10 (DESIGN). Instrument Maintenance/Down stays a confirmation (code 'instrument-unavailable',
    today's 'Instrument Not Available' / 'Book Anyway' wording), under the same conditions the
    dialogs ask today (create: always; edit: per bookingEditSaveImpl).
B11 (OWNER). A CANCELLED booking is locked for money: an edit that would change start, end,
    instruments or amounts, staff or windows, either discount, groupOrg or category is refused
    (code 'cancelled-locked', message: 'This booking is cancelled. Reinstate it to change its
    times, instruments, staff or billing.'). Title, note, actions, tags, date, project, grant and
    attendees stay editable.
B12 (DESIGN). On edit, pricing keeps today's rule exactly: if no priced input changed, every money
    column and line is written back untouched (a frozen snapshot); if any priced input changed,
    the whole booking is re-priced at current rates. The audit's §4 lists the priced inputs.
B13 (DESIGN). Cancellation follows the CODE, not CLAUDE.md (which is out of date): the Settings
    values cancel_before_start_charge (default 0) and cancel_after_start_charge (default 1) decide
    whether the charge is kept. `bookings.cancel` takes optional `billing: 'keep' | 'waive'`:
      - no attendees, lines or cost (DB.countBookingRefs(id).any false) → confirmation 'delete'
        (danger) and the booking is deleted, exactly as today; outcome 'deleted'.
      - otherwise, when started AND total > 0 AND Admin Mode: `billing` is a CHOICE (h.choice) —
        keep or waive. Without Admin Mode `billing` must be absent or equal to what the rule gives;
        asking for the other is 'admin-required'.
      - otherwise a confirmation 'cancel' with today's exact sentence for that case.
    `bookings.reinstate` re-runs the conflict check (skipNotice as today) and refuses on a clash.
    `bookings.delete` exists only if the dialog has a separate delete path today
    (deleteBookingFromModal) — reproduce whatever rule it has.
B14 (DESIGN). The note is HTML from the rich-text editor: always passed through UI.sanitizeHtml
    before storing. Title, actions and tags are plain text.
B15 (DESIGN). Past dates are allowed (logging a session after the fact is normal).
B16 (DESIGN). Pricing must be callable WITHOUT writing: export a read-only command
    `bookings.price` taking the same inputs as create and returning the full cost breakdown, built
    on the same internal function create/update use. The dialog's live total will call it.
    The 490 / 546.25 / 589.95 figures in test/unit/money.test.js must be reproducible through it.

B17 (OWNER, decided after the reviews). Once a booking has started its charge stands unless
    Admin Mode waives it — so the two edits that could undo it need Admin Mode too: moving a
    booking that has started (cancelled or not) to a date or start time that has not arrived yet,
    and any change that lowers the total of a booking that has started. Moving it within the
    past, raising its total, and every edit of a booking that has not started are unaffected.

## 3. People, training, projects, milestones

P9 (OWNER, decided after the reviews; replaces G9 for people). A name does not identify a
    person; their email address and mobile number do. Adding a person, or changing a person's
    name, email or mobile, compares them with everyone else on record:
      same name → asks ('duplicate-name') and shows each namesake's lab, email and mobile; if a
        namesake also shares the email or mobile it says this looks like the same person;
      same email or mobile under a different name → asks ('duplicate-contact').
    Emails and names compare with Commands.fold; mobiles by digits only (7 or more). The people
    lookup searches and returns email and mobile. (A dedicated ID-number field does not exist in
    the data today; adding one is a separate change.)
P1 (DESIGN). The PI lives in two places (projects.pi_id and a project_people row with role
    'Principal Investigator'). Commands keep them in step: setting/clearing the PI through
    projects.create/update syncs the membership row exactly as epSave does today;
    `projects.removeMember` of the current PI is refused ('X is the PI of this project. Choose
    another PI first.'); `projects.addMember` of someone already on the team is refused
    ('already-member') rather than overwriting their role; the role 'Principal Investigator'
    cannot be given through addMember.
P2 (DESIGN). `projects.create` accepts either `piId` or an inline `newPi` object carrying exactly
    the fields the New Project dialog's inline person form has; one command, one transaction.
P3 (DESIGN). Every command that used ctx.project takes an explicit `projectId`.
P4 (OWNER: tighten). Dates: a project's end date may not be before its start date; a training
    record's expiry may not be before its trained-on date. (A milestone due before the project's
    start is NOT refused — leave it.)
P5 (DESIGN). Training: trainer ≠ trainee (the form excludes them); trainer/trainee/instrument via
    h.assignable(One). Level from CONST.TRAINING_LEVELS.
P6 (OWNER: tighten). `projects.duplicate` copies only assignees who are not retired (people,
    instruments, milestone owners/instruments); it reports how many it left out in `data`.
    Everything else as today (including not copying the grant).
P7 (DESIGN). Status / priority / milestone status / role: h.vocab or h.oneOf against whatever list
    the form's control is built from, with the stored value allowed on edit.
P8 (DESIGN). Milestone owners and instruments: list semantics per G5, h.assignable with `current`.

## 4. Instruments, grants, service entries, custom fields, outputs

I1 (DESIGN). Instrument status, cost unit, modality: lists per the form; stored value allowed on
    edit — so a legacy status survives an edit instead of being rewritten to 'Available'.
I2 (DESIGN). Supervisors: h.assignable('people', …, { staff: true, current }).
I3 (OWNER + DESIGN). Per-tier rate overrides: Admin Mode; the tier must exist; rate ≥ 0; `null`
    for a tier removes its override. Only sent tiers change.
S1 (DESIGN). Service entry: staff via assignableOne({staff: true}), instrument and grant via
    assignableOne, project via h.project (G8). Date is a real calendar day. qty ≥ 0, rate ≥ 0.
    total = UI.round2(qty * rate), computed by the command, never accepted as input. If `rate` is
    omitted on create and a staff member is given, it defaults to that person's stored rate (what
    the form prefills).
S2 (OWNER). Cancelling a service entry: if total > 0, `billing: 'keep' | 'waive'`; 'waive' needs
    Admin Mode; without Admin Mode the charge is kept (a plain confirmation that says so). Total
    0 → plain confirmation. Reinstate is its own command.
S4 (OWNER, decided after the reviews). Lowering a live service entry's charge needs Admin Mode
    (otherwise the quantity could be set to 0 and the entry cancelled, removing a charge with no
    admin involved). Raising it does not. The total is recomputed only when quantity or rate
    actually changes — sending both back unchanged, as the Edit dialog does, never moves it.
S3 (OWNER, by extension of B11). A cancelled service entry is locked for money: qty and rate
    cannot change until it is reinstated.
O1 (OWNER: tighten; refined by DESIGN after review). Research output: a field the chosen type
    does not use is never validated, and is stored blank when a caller sends a value for it or
    when the type changes to one that does not use it. On an edit that neither sends the field nor
    changes the type, the stored value is left as it is — a note-only edit must not erase a DOI an
    older record holds. A linked file must belong to the same project; an edit may relink or
    unlink within the project.
O2 (DESIGN). Output and custom-field deletes keep today's single danger confirmation.

## 5. Left as today on purpose — do NOT "fix" these; list them in your report if you touch them

- Anyone can pick any lab as a booking's Group/Lab and so get that lab's discount and tier.
- A retired pricing tier still prices new bookings.
- A grant's Allowed Users list restricts nothing.
- No trainer eligibility rule (staff / Super User).
- Person Type 'Facility Staff' and the is_staff flag are independent; rate edits are not admin-gated.
- Project status 'Archived' (a label) and is_archived (the flag) are separate.
- Service entries cannot be deleted.
- There is no recurring series: each occurrence is an independent booking.
- A milestone may be due before its project starts.
- Email addresses are not validated.
