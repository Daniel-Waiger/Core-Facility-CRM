# Bookings audit B — form side inward

Scope: booking dialogs and everything they call, `js/app.js` groupSelectField (2790) through deleteBookingFromModal (4484), plus handleAct booking cases, the dialog openers in `js/views.js`, and the helpers in `js/ui.js` / `js/db.js`.

## Method and evidence rules

- All line numbers are **commit 8f71ff7 (HEAD)**. While I worked, another agent was editing the working tree (`js/app.js`, `js/db.js`, new `js/commands*.js`), so I never trusted the working-tree numbers. `js/ui.js` and `js/views.js` were unmodified. db.js numbers come from `git show HEAD:js/db.js`.
- "Probe" evidence (P1..P29, E1, E5 and an unknown-id probe) comes from executing the real `bookingSave` / `bookingEditSave` / `cancelBooking` / `reinstateBooking` from a `git archive HEAD` extract, using `test/unit/helpers/app-harness.js` and a hand-built fake modal (so the savers read exactly the values I chose, with no form in the way). TZ=Asia/Jerusalem. Scripts: `.../scratchpad/audit/bkB_probe_head.js` (P-series) and `bkB_probe4.js` (E-series); extract in `.../scratchpad/audit/bkB_head/`.
- Anything marked **UNVERIFIED** was traced by reading code only and not executed. Anything not marked was read in executing code (and, where a probe id is quoted, run).
- The probes feed the savers values directly, which is what an AI caller would do. They bypass pickers, `<input>` types and button visibility, which is the point.
- Not executable in Node, so traced only: real DOM behaviour of the pickers, `UI.openModal` based dialogs (chooseCancelBilling, chooseDiscountScope, confirmSingleInstrumentLock), toasts.

Abbreviations: `A:` = js/app.js, `V:` = js/views.js, `U:` = js/ui.js, `D:` = js/db.js. "Save enforces" = does bookingSaveImpl (A:3916) / bookingEditSaveImpl (A:4123) / cancelBooking / reinstateBooking independently re-check it.

---

## 1. FORM-RESTRICTION TABLE

Rows whose "Save enforces" is **NO** are the ones a command layer must re-implement. YES / PARTLY rows are listed so the full picture is visible.

### 1a. Who can be attached (people, staff, instruments, project, grant)

| id | What the user cannot do / choose | Imposed by | Save enforces? | What is stored if a caller sends the forbidden value |
|---|---|---|---|---|
| FB-01 | Cannot add a **retired person** as an attendee (Assign People dropdown). Retired people stay in `items` only so existing badges render. | `bkPeopleItems` sets `retired: !!r.is_retired` (A:2810); `mountTokenPicker.render` filters `!it.retired` (A:3006) | **NO.** bookingSave reads ids from the DOM badges (A:3940) and inserts them (A:4016); edit does the same (A:4142, 4244). | Stored. P2: retired person saved to `meeting_people`; `attendees` string gets the raw name with no "(Retired)" suffix (consistent with CLAUDE.md). |
| FB-02 | Assign People dropdown is **filtered to the booking's Group/Lab** (`it.org === org`) unless "Show all labs" is ticked. Badges already picked are never hidden. | `filterOwnerPickerByGroup` (A:3310-3317), `_setFilter` (A:3089) | **NO.** No save code compares attendee org to `group_org`. | Any person from any lab is stored (traced from A:4016; same mechanism as P2). |
| FB-03 | Assign People dropdown is **locked** ("Choose Group/Lab First") while no Group/Lab is chosen and "Show all labs" is unticked. | `_setLocked` (A:3316, 3064-3068), mousedown/keydown blockers (A:3054-3063) | **NO.** | A booking with no group and any attendees saves fine (P2 had group ''). |
| FB-04 | Facility Staff dropdown offers only `people.is_staff=1` and not retired (plus anyone already assigned to this booking, so edit never drops them). | `bkStaffItems`, `retired: !!r.is_retired \|\| !r.is_staff` (A:2836-2853); `mountBookingModal` passes `opts.staffIds` (A:3715) | **NO.** Staff rows are priced from `SELECT ... FROM people WHERE id IN (...)` with no `is_staff`/`is_retired` filter (A:3455, 3407). | P3: a person with `is_staff=0`, rate 100, booked 09:00-10:30 as staff is billed 2h x 100 = 200, `meeting_staff` row written. Retired staff: same query, traced (UNVERIFIED by run). |
| FB-05 | Cannot add a **retired instrument** (dropdown hides it). | `bkInstItems` (A:2820), render filter (A:3006) | **NO.** | P12: retired instrument saved, line billed at full cost. |
| FB-06 | Retired instrument is also kept out of the *shortcuts*: Instrument Profile hides "New Booking" when `i.is_retired` (V:1175); the Timeline omits `data-inst` on a retired lane (V:1808). | V:1175, V:1808 | **NO.** `newBooking(..., instrumentId)` preselects through `_setSelected`, which only checks the id exists in `items` (A:3076-3079), and `items` includes retired ones (A:2818). | A retired instrument id passed to `newBooking` arrives preselected and saves (traced; same save path as P12). |
| FB-07 | Cannot add more than one instrument after answering **Yes** to "Single Instrument Booking?" (dropdown disabled until the badge is removed). | `singleInstrumentLock` (A:3012-3015, 3047-3049); UI-only | **NO.** Save takes whatever ids are in the DOM (A:3941). | Any number of instruments stored. Seeded edits and `_setSelected` never prompt or lock (A:3076-3080). |
| FB-08 | Pickers only offer **existing** people/instruments/projects. | `bkPeopleItems`, `bkInstItems`, `allProjects` (A:3820 / 4040) | **PARTLY.** Nonexistent person id: FK error `FOREIGN KEY constraint failed` (P1, whole save rolls back, nothing stored). Nonexistent project id: FK error (P9). **Nonexistent instrument id: silently dropped** (P8: no `meeting_instruments` row, total 0, still "Booking saved"). Nonexistent staff id: silently dropped (traced: staffLines come only from rows returned by A:3455). Nonexistent grant id: **stored** (P10: `grant_id=9999`; `meetings.grant_id` has no REFERENCES, D:116). | See left. Error text for FK failures is raw SQLite text via `handleActError`. |
| FB-09 | Grant dropdown hides **retired grants** unless already this booking's grant. | `grantSelectOptions` (A:5265-5266) | **NO.** | P10: arbitrary grant id stored, retired or not. Allowed-Users (`grant_users`) is never consulted by booking code (grep of A:2790-4490: no `grant_users`). |
| FB-10 | Duplicate selection is impossible (selected ids leave the dropdown). | A:3006 | **PARTLY.** Join inserts use `INSERT OR IGNORE` (A:4016-4020) and attendees/staff/instrument rows come from `IN (...)` queries. | P22: owner ids `[1,1]` give one `meeting_people` row and attendee string "Alice". Harmless. |
| FB-11 | Edit keeps existing retired/ex-staff assignees: their badges stay and the rebuild includes them. | `bkStaffItems(opts.staffIds)` union (A:2837-2838); `_setSelected` (A:3718-3720) | **NO.** Edit rebuilds from the DOM: `DELETE FROM meeting_people` always (A:4243); `meeting_instruments`/`meeting_staff` deleted and rebuilt when priced inputs changed (A:4250-4257). | A command that sends a partial list deletes every assignee it omits, retired or not. |

### 1b. Money inputs and derived values

| id | Restriction | Imposed by | Save enforces? | Stored if forbidden value sent |
|---|---|---|---|---|
| FB-12 | **Manual Discount %** field exists only in Admin Mode; input has `min=0 max=100` and clamps on `input`. | `bomSectionHtml(prefix, adminOn)` (A:3281-3285); `adminOn` read at A:3825 / 4044; clamp A:3690 | **PARTLY.** Range: `computeBookingBOM` clamps 0..100 (`clampPct`, U:746, 764), P24 (250 -> stored 100), P25 (-50 -> 0). **Admin gate: NO.** No admin check anywhere in bookingSave/EditSave. | Any caller-supplied `manualPct` is stored (clamped). A non-admin command can set it. |
| FB-13 | **Group discount %** is not a field. It is set from `DB.getGroupDiscount(org)` when a group/project is chosen. | `offerGroupDiscount` (A:3323-3334, line 3328); `applyProjectDrivenGroup` (A:3356) | **NO.** Save stores `bom.groupPct`, which is `m._bom.groupPct` client state (A:3488 -> 4012). It never re-derives it from `group_org`. | P7: `group_org='LabX'`, `groupPct=50`, standing discount for LabX is 0 -> stored `group_discount_pct=50`, total 50 instead of 100. A command must derive it (or admin-gate an override). |
| FB-14 | **Revoke / Apply** buttons for the group discount exist only in Admin Mode and only when the lab's standing rate > 0. | `recomputeBomTotals` A:3522-3528. Dispatcher cases `bom-group-revoke/apply` (A:1504-1505) and `handleGroupRevoke` (A:3384) do **not** re-check admin or standing rate. | **NO** (no save-side rule exists; see FB-13). | Revoke "once" = `groupPct=0` in dialog state, saved as `group_discount_pct=0`. |
| FB-15 | Tier, overhead %, instrument tier-rate override, tax %, category staff % are not editable fields. | Resolved in `recomputeBomTotals` from DB (A:3463-3485) | **YES (derived at save).** Save calls `recomputeBomTotals` (A:4004 / 4208) and writes the snapshot columns (A:4012 / 4231-4238). A caller cannot supply them. Instrument `cost` and person `rate` are also read from DB at save (A:3454-3455). | n/a |
| FB-16 | Per-unit instrument **amount** input: `min=0 step=any`. | A:3429 (hint only) | **PARTLY.** `rejectNegative` is never called in the booking path (grep of A:2790-4490). `computeBookingBOM` clamps the *line* to >= 0 (`clampNonNeg`, U:777) but the **raw amount is stored**. | P4: amount -5 stored in `meeting_instruments.amount`, `line_cost` 0, total 0, "Booking saved". |
| FB-17 | Staff **partial window** (start/end `<input type=time>`), blank = whole booking. | A:3442-3443, `m._bom.staffWindows` (A:3698-3700) | **NO.** No check that start < end, both-or-neither, or inside the booking window. | P18: start only -> billed whole booking (3h x 100 = 300) while stored window is `09:00`/`''`. P19: inverted 11:00-10:00 -> line 0, stored as given. Reports read the same way (`start && end` else whole window, reports.js:346), so it is internally consistent but surprising. |
| FB-18 | **Category** select limited to the vocab list (current value always kept as an option). | `vocabField` (A:116-133) | **NO.** | P14: `'Bogus'` stored. P27: `'Consult'` stored, and the policy lookup `WHERE category=?` (D:714-720) is case-sensitive, so it silently resolves to the default {100%, not required}. The built-in key is lowercase `'consult'`. |
| FB-19 | **Group/Lab** select limited to `orgNames()` (people orgs + ORG vocab). | `groupSelectField` (A:2790-2798) | **NO.** | P7: arbitrary string stored. Group is not tied to project, attendees or PI at save time. |
| FB-20 | Picking a **Project** overwrites the Group select (blank if the project has no PI or PI has no org) and re-offers that lab's discount, even over a hand-picked group. | `projectEl change -> applyProjectDrivenGroup` (A:3675, 3356-3361) | **NO.** Save reads project and group selects independently (A:3930, 3934). | Project A with an unrelated group stored (traced). |

### 1c. Dates, times, conflicts, repeat

| id | Restriction | Imposed by | Save enforces? | Stored if forbidden value sent |
|---|---|---|---|---|
| FB-21 | Title required. | none in the form; check is in save | **YES** (create A:3919, edit A:4126; trimmed). P28. | Blank title refused. Wording differs (see CE-03). |
| FB-22 | Date required. | save | **YES** (create A:3927, edit A:4129). | Refused with "Date is required". |
| FB-23 | Date must be a real `YYYY-MM-DD` (`<input type=date>`, A:3832 / 4051). | input type | **NO.** | P16: `date='tomorrow'` stored. Past dates are allowed everywhere (no guard except per-instrument min notice). |
| FB-24 | Start/End must be `HH:MM` (`<input type=time>`, A:3833-3834 / 4052-4053). | input type | **NO.** | P6: `'9am'` / `'25:99'` stored; cost 0 (`hoursBetween` returns 0). Unpadded `'9:00'` passes `timeToMinutes` (U:670) but breaks the lexical `<` comparisons in `overlapSql` (A:3749): traced, UNVERIFIED by run. |
| FB-25 | Start and End are both optional in the form. | none | **NO requirement.** `findBookingConflicts` returns `[]` when either is blank (A:3740). | P5a/P5b: two time-less bookings of the same instrument on the same date both saved. A time-less row also never blocks others (`start_time != ''`, A:3749). No duration/gap/notice constraint runs. Instrument time billing = 0h. |
| FB-26 | End must be after Start. | `findBookingConflicts` (A:3744-3747) | **YES** when both parse, for create (A:3973 / 3978) and edit (A:4178). **Exception:** edit of a *cancelled* booking skips the whole conflict call (A:4178). P23: inverted window stored on a cancelled booking. Garbage strings skip it (P6). | See left. |
| FB-27 | Instrument and Facility Staff cannot be double-booked (overlap on same date, cancelled rows ignored). | `findBookingConflicts` (A:3749-3765) | **YES** (hard block) for create (all occurrences pre-checked, A:3972-3985) and edit (A:4178, except cancelled). P5c: overlap refused. **Not checked:** attendees (owners) overlapping, retired status, instrument status. | Refused with toast listing conflicts. |
| FB-28 | Per-instrument min duration, max duration, min gap, min advance notice. | `findBookingConflicts` (A:3772-3814) | **YES**, same call sites as FB-27. Edit skips only the *notice* check when date and start are unchanged (`skipNotice`, A:4153). Reinstate always skips notice (A:4394). Notice uses wall-clock `Date.now()` (A:3807). Only runs if `date` truthy and times set. | Refused. |
| FB-29 | Category "requires staff" -> need at least one Facility Staff assignee. | save | **YES** create (A:3947), edit (A:4168; exemption `skipRequiresStaffCheck` A:4166 when category and staff set are unchanged and stored staff is empty). P26. Counts `staffIds.length` only (FB-04 applies). | Refused. |
| FB-30 | **Repeat**: "until" must be on/after the date; max 52 occurrences; weeks `min=1 step=1`. | save + `computeRecurringDates` (A:3889) | **YES.** Until < date refused (A:3959); > 52 refused (A:3961, `MAX_RECURRING_OCCURRENCES` A:3883); weeks normalised by `Math.max(1, parseInt(..)||1)` (A:3892): P20 (0 and -3 give weekly, 2.7 gives every 2 weeks). All occurrences conflict-checked before any insert (A:3976-3985). Create only. | Garbage date + repeat untested: UNVERIFIED. |
| FB-31 | Single click-through guard: a second Save click while a confirm is open is ignored. | `bookingSaveBusy` / `bookingEditSaveBusy` (A:3910-3914, 4117-4121) | Module-level flags, not per command. | n/a |

### 1d. Text, tags, state transitions

| id | Restriction | Imposed by | Save enforces? | Stored if forbidden value sent |
|---|---|---|---|---|
| FB-32 | Notes are limited to the sanitised tag whitelist. | `readNote` -> `UI.sanitizeHtml` (A:3262-3264); also on load (A:3721) | **YES, but inside the DOM-reading helper.** A command receiving raw HTML must call `UI.sanitizeHtml` itself (needs a real `DOMParser`). Note text is rendered with `UI.noteHtml` elsewhere. | Unsanitised HTML stored if the command skips it. UNVERIFIED (not run; stub DOMParser only handles plain text). |
| FB-33 | Tags are chips from a picker; typed text becomes a tag. | `mountTagPicker` (A:3096) | **PARTLY.** Save normalises with `parseTags`/`joinTags` (A:3938) and registers new tags (`addVocab`, A:4030 / 4260). No length/count limit. | Any comma-separated string normalised. |
| FB-34 | **Cancel Booking** button shown only when not cancelled; **Reinstate** only when cancelled. Same on the Project Detail list. | A:4085-4087; V:648-650 | **NO guard.** `cancelBooking(id)` on an already-cancelled booking **reinstates it** (A:4328). `reinstateBooking(id)` on an active booking just re-runs the conflict check and re-writes `is_cancelled=0, billing_retained=0` (A:4400). | Double-cancel = reinstate. See LB-08. |
| FB-35 | Cancelled bookings still open the edit dialog; "Cancel Booking" is not offered on them. | A:4085-4087 | n/a | Edits on cancelled bookings skip conflict validation (FB-26). |
| FB-36 | Today's Agenda "Log Booking" and Project "Add Booking" only exist on those screens; "New Booking" on an Instrument Profile is hidden for retired instruments (V:1175). | V:638, A:6015, V:1175 | n/a (openers, not rules) | See PC table. |

Row count: FB-01 .. FB-36 = **36**. Rows with Save enforces = NO (or NO for the key part): FB-01, 02, 03, 04, 05, 06, 07, 09, 11, 13, 14, 16 (raw amount), 17, 18, 19, 20, 23, 24, 25, 34, and the admin-gate part of FB-12; FB-08 is PARTLY (FK catches person/project only).

---

## 2. PRESET / CONTEXT TABLE

Values a booking gets from where the dialog was opened (or from other state) rather than from a field the user typed.

| id | Value | Where it comes from | file:line |
|---|---|---|---|
| PC-01 | **Date** from a Month-grid cell | `data-date="${ds}"`, `ds = UI.ymd(cur)` (local day) -> dispatcher `new-booking` -> `newBooking(date)` -> `<input id=bk-date value=date\|\|UI.today()>` | V:1587-1594; A:1494; A:3832 |
| PC-02 | Date from a Week all-day column | `data-date="${d.ds}"` | V:1648 |
| PC-03 | **Date + Start + End** from a Week hour slot (End omitted for the 23:00 slot) | `data-start`, `data-end` | V:1518-1519; A:1494; A:3833-3834 |
| PC-04 | **Date + Start + End + Instrument** from a Timeline lane slot; instrument omitted for a retired lane | `data-inst` | V:1537-1538, V:1808; A:1494; A:3824 (`instId`), A:3878 (`insts:[instId]`) |
| PC-05 | **Instrument** + date=today from Instrument Profile "New Booking" (button hidden if retired). `ctx.project` is null there because `applyRoute` only sets it for the project route | `data-date="${today()}" data-inst="${i.id}"` | V:1175; A:365 |
| PC-06 | **Project** from the Project Detail "Add Booking" button (date = today). Project select is preselected; the saved value is whatever the select shows at save (A:3930), not `ctx.project` | `add-meeting -> newBooking(UI.today(), ctx.project)` | V:638; A:1495; A:3851 |
| PC-07 | Project from **Today's Agenda "Log Booking"**: uses `ctx.project` of the screen *underneath* (project page -> preselected; elsewhere none). Opens as a stacked modal. Tour also opens `newBooking(UI.today())` | A:6015 -> A:1495; A:6199 | A:1495, 6015 |
| PC-08 | **Group/Lab** auto-filled from the selected project's PI's organization (blank if no PI/org). Runs once at mount for a new booking, and on every project change (new and edit) | `applyProjectDrivenGroup` | A:3356-3361, 3675, 3728 |
| PC-09 | **Group discount %**: new booking = current standing rate `DB.getGroupDiscount(org)`, re-offered on any live group/project change. Edit = the booking's own stored `group_discount_pct` (restored, so a revoke survives reopening) | `offerGroupDiscount` / `restoreGroupState` | A:3328; A:3340-3351; A:3727; A:4096; D:2084 |
| PC-10 | **Pricing tier, overhead %, instrument tier-rate override** from the group's tier, resolved from DB and snapshotted as `tier_id`, `tier_overhead_pct` | `DB.getTierForOrg`, `DB.resolveOverheadForOrg`, `DB.resolveInstrumentCost` | A:3411-3412, 3463-3467; D:2107, 2119, 2213; written A:4012 (edit: only if priced input changed, A:4236-4237) |
| PC-11 | **Tax %** from app config `tax_pct`; not snapshotted on its own (only baked into `total_cost`) | `DB.getConfigNum('tax_pct')` | A:3475 |
| PC-12 | **Category staff %** and requires-staff from the chosen category's policy; snapshotted as `category_staff_pct` | `DB.categoryPolicy` | A:3484-3485, 3494; D:722 |
| PC-13 | **Instrument cost and staff rate** read from `instruments.cost` / `people.rate` at save time (not typed by the user, not from the caller) | `recomputeBomTotals` inside save | A:3454-3455, 4004, 4208 |
| PC-14 | **Everything on Edit** comes from the stored row: owners (`meeting_people`), instruments + per-unit amounts and staff + windows (`meeting_instruments`/`meeting_staff`, `line_cost` is *not* loaded), manual %, group + group %, note, category, grant, tags, `excludeId` | `editBooking` | A:4037-4098 |
| PC-15 | **Manual discount** in the dialog's state: new = 0; edit = stored `discount_pct`, even when Admin Mode is off and the input is not rendered | `m._bom.manualPct = opts.discountPct` | A:3707 |
| PC-16 | **Admin Mode** is read once at dialog open (decides if the manual-discount input exists) and again live for Revoke/Apply (A:3522) and at cancel time (A:4346). Source = browser localStorage key `admin-mode` | `UI.storage` | A:3825, 4044, 3522, 4346 |
| PC-17 | **Skip single-instrument prompt** preference from localStorage `skip-single-instrument-prompt` (Settings -> Preferences toggle) | `UI.storage` | A:3047; V:1845, 1882 |
| PC-18 | **Not inherited**: the project's grant is not copied into the booking (`grantSelectField('bk-grant', null)`), no category, no tags, `link` always `''` on create | newBooking / insert | A:3854; A:4012 (link written as an empty string) |
| PC-19 | `excludeId` (booking id) given to the live conflict advisory so a booking does not conflict with itself, and used for `skipNotice` comparison against stored date/start | `mountBookingModal` ids | A:4097; A:3636-3655 |

Row count: PC-01 .. PC-19 = **19**.

---

## 3. CONFIRMATION TABLE

Every point where a write waits for a click or a choice.

| id | Trigger | Exact choices | What each choice writes | file:line |
|---|---|---|---|---|
| CT-01 | **Instrument Not Available.** Any selected instrument has status `Maintenance` or `Down` (not `In-use`, not retired). Create: always, after the conflict gate, one prompt even for a repeating booking. Edit: only if the instrument set changed **or** the booking has not started yet | Neutral **Cancel** (or backdrop = false) / primary **Book Anyway** | Book Anyway: the normal write proceeds unchanged and nothing records that the warning was overridden. Cancel: `return`, nothing written, dialog stays open | A:3989-3997 (create); A:4190-4201 (edit); `instrumentStatusAdvisory` A:3599 |
| CT-02 | **Single Instrument Booking?** First instrument picked by hand while it is the only one, unless skipped by preference | **No** / **Yes** / "Don't ask me again" checkbox / backdrop (= No) | Yes: locks the instrument dropdown in the DOM until the badge is removed (no DB write, not enforced at save). No: nothing. Checkbox: writes localStorage `skip-single-instrument-prompt=1` on Yes/No (not on backdrop dismiss). Never writes to the DB | A:2942-2966; A:3047-3049 |
| CT-03 | **Remove discount scope** (admin Revoke click, group has a standing discount) | **Cancel** / **Just This Booking** / **Apply to Future Too** (red) | Cancel: nothing. Once: `m._bom.groupPct = 0` in dialog state only; saved as `group_discount_pct=0` for this booking when the booking is saved. Future: same, **plus an immediate `DB.setGroupDiscount(org, 0)`** (D:2089) before the booking is saved; this write is not part of any booking transaction and is not undone if the booking dialog is cancelled | A:3367-3382; A:3384-3396 |
| CT-04 | **Apply (re-apply discount)** button | none (no confirm) | `m._bom.groupPct = DB.getGroupDiscount(org)` (current standing), recomputes; written when the booking is saved | A:3398-3401 |
| CT-05 | **Cancel Booking, billing choice.** Booking has started (`bookingHasStarted`) AND Admin Mode on AND `total_cost > 0` | **Keep Booking** (red, = abort) / **Cancel & Waive Charge** / **Cancel & Keep Charge** / backdrop (= abort) | Waive: `setBookingCancelled(id, true, false)` -> `is_cancelled=1, cancelled_at=now, billing_retained=0`. Keep: `... true, true` -> `billing_retained=1`. Abort: nothing. The Settings cancellation rules are ignored on this path | A:4297-4312; A:4355-4359; D:2464 |
| CT-06 | **Cancel Booking, plain confirm** (non-admin, or not started, or total 0) | **Keep Booking** (cancel) / **Cancel Booking** (confirm) | Confirm: `setBookingCancelled(id, true, retained)` with `retained = total > 0 && (started ? cancel_after_start_charge : cancel_before_start_charge)`; config keys default after=1, before=0 (A:4350-4352, 4377). Body text has five variants. Keep: nothing | A:4360-4380 |
| CT-07 | **Delete Booking** (empty booking: no attendees, no line items, `total_cost` 0 per `countBookingRefs`). Reached from the same "Cancel Booking" buttons (Project list `meeting-cancel`; edit dialog `booking-del`) | `danger` dialog: **Cancel** (red, safe) / **Delete** | Delete: `deleteMeetingRaw` -> in one transaction deletes `meeting_people`, `meeting_instruments`, `meeting_staff`, `meetings` row. **Notes, action items and tags are destroyed too** (they are not counted by `countBookingRefs`, D:2392-2406). P29: a booking with only an action-item text was hard-deleted. No admin gate | A:4331-4341; A:4270-4283 |
| CT-08 | **Reinstate** | none (no confirm) | Conflict check (`skipNotice: true`) then `setBookingCancelled(id, false, false)` -> `is_cancelled=0, cancelled_at='', billing_retained=0`; `total_cost` untouched. Refusal toast "Cannot reinstate - ..." writes nothing | A:4387-4403 |
| CT-09 | **Repeat (recurring) save** | none; all-or-nothing | Conflict errors listed per date, nothing written. Otherwise N independent `meetings` rows in one transaction, same price snapshot for all (A:4007-4029). **No series id exists** (schema D:113-141), so **there is no "recurring edit scope"**: an edit or cancel touches exactly one row | A:3957-3985; A:4029 |
| CT-10 | **Writes that happen before the booking is saved** and survive Cancel: "Register New Person" (A:3216 -> addPerson), category "Add New" (`vocabSave` A:215-222 `DB.addVocab`), discount scope "Future" (CT-03) | n/a | Immediate DB writes outside the booking save | A:3216-3232; A:215-222; A:3390 |
| CT-11 | **Cancel Booking pressed inside the edit dialog** | n/a | Unsaved edits in the dialog are discarded (the cancel acts on the stored row); dialog closed only if the booking ends up cancelled or deleted | A:4484-4491 |

Row count: CT-01 .. CT-11 = **11**.

---

## 4. ADMIN TABLE (Admin Mode on vs off)

Admin Mode is `localStorage['admin-mode'] === '1'`, toggled in Settings (A:4992-4996, V:2109). There is no authentication.

| id | Behaviour | Off | On | file:line |
|---|---|---|---|---|
| AD-01 | Manual Discount % input in the Cost & Time Breakdown | not rendered | rendered (`min=0 max=100`), value attr hard-coded `0` | A:3281-3285; read at dialog open A:3825, 4044 |
| AD-02 | Manual discount value actually applied | New booking: 0. Edit: **stored % preserved and applied but not editable** | Editable; edit shows `0` in the input even when a stored % applies (LB-01) | A:3707; A:3684-3690 |
| AD-03 | Group discount Revoke / Apply control | not shown | shown when lab's standing rate > 0 (Revoke if applied, Apply if currently 0). Evaluated on every recompute | A:3522-3528 |
| AD-04 | Cancelling a started booking with total > 0 | plain confirm; charge stands if `cancel_after_start_charge`=1 (default), text says "Only Admin Mode can waive it."; if the rule is 0 the charge is dropped automatically | three-way keep / waive / abort dialog; admin's choice overrides the Settings rule | A:4346, 4355-4359, 4363 |
| AD-05 | Cancelling before start, or a zero-total booking | same confirm for both modes (admin cannot waive/keep here; rule decides, total 0 means `retained=0`) | same | A:4360-4377 |
| AD-06 | **Not gated by admin** (anyone can do these): changing the Group or Project select (which changes the discount, A:3675-3677); editing any priced input on an existing booking; Reinstate; deleting an empty booking; the dispatcher actions `bom-group-revoke` / `bom-group-apply` if invoked (the gate is only the button not being rendered, A:1504-1505) | allowed | allowed | A:3675-3677; A:1504-1505; A:4387; A:4325 |
| AD-07 | Booking row buttons in lists (email, edit, cancel/reinstate) | identical | identical | V:641-651 |
| AD-08 | Also admin-gated outside the booking dialogs (context only): group-discount editor, per-tier instrument rates | hidden | shown | A:2553 |

Row count: AD-01 .. AD-08 = **8**.

---

## 5. CREATE vs EDIT DIFFERENCES

| id | Aspect | Create (bookingSaveImpl A:3916) | Edit (bookingEditSaveImpl A:4123) |
|---|---|---|---|
| CE-01 | Field ids / prefix | `bk-*` | `bke-*` (A:4049-4090) |
| CE-02 | Repeat fields | present, up to 52 occurrences, creates N rows (A:3957-4029) | absent; one row only |
| CE-03 | Error wording | "Booking title required" (A:3919), `is-invalid` on date too (A:3927) | "Title required" (A:4126); no `is-invalid` on date (A:4129) |
| CE-04 | Date default | date input is pre-filled with `UI.today()` when the opener passes no date, but save refuses a blank date | stored date; legacy `date=NULL` bookings cannot be re-saved without choosing a date (A:4051, 4129) |
| CE-05 | Conflict / constraint gate | always full (A:3973-3985) | skipped entirely when the booking is **cancelled** (A:4178); notice check skipped if date and start unchanged (A:4153) |
| CE-06 | Requires-staff | always enforced (A:3947) | enforced unless category + staff set unchanged and stored staff is empty (A:4162-4171) |
| CE-07 | Instrument not-available confirm | always if any selected instrument is Maintenance/Down (A:3989) | only if instrument set changed or booking not yet started (A:4190-4193) |
| CE-08 | Group/discount seeding | `applyProjectDrivenGroup` offers the **current** standing discount (A:3728) | `restoreGroupState` restores stored `group_org` / `group_discount_pct` (A:3727) so a revoked discount stays revoked |
| CE-09 | Money columns written | always the freshly computed `subtotal`, `total_before_tax`, `total_cost`, `tier_id`, `tier_overhead_pct`, `category_staff_pct` (A:4012) | only if a **priced input** changed; otherwise the stored money and snapshot columns are kept (A:4232-4238) |
| CE-10 | What counts as "priced input" | n/a | exactly: start, end, manual %, group %, category, group_org, instrument ids + amounts, staff ids + windows (U:823-834 via `bookingPriceSnapshot` A:4106). **Not priced:** date, project, grant, title, tags, note, actions, attendees. A tax/overhead/rate change elsewhere does not unfreeze it |
| CE-11 | Reprice scope when it does unfreeze | n/a | **everything reprices at current rates**, including lines the user did not touch. E1: created 1h Scope@100 + staff@50 = 150; rates raised to 200/80; title-only edit stays 150, date-only edit stays 150, extending end to 11:00 reprices to 560 (instrument 2h x 200 = 400 + staff 2h x 80 = 160) |
| CE-12 | Group/project change on edit | n/a | changing Project re-derives Group and re-offers the current standing discount (A:3675), which counts as a priced change if group or % differs; changing Group alone to a different org does likewise (E5: group `''` -> `LabZ`, % 0, repriced) |
| CE-13 | Join rows | inserts `meeting_people`, `meeting_instruments`, `meeting_staff` per occurrence (A:4015-4022) | `meeting_people` **always** deleted and rebuilt (A:4243-4244); instrument/staff rows rebuilt **only if priced input changed** (A:4250-4258) |
| CE-14 | `attendees` display string | recomputed from the owner ids (A:3999) | recomputed from the owner ids (A:4203) |
| CE-15 | `link` column | written as `''` (A:4012) | not touched |
| CE-16 | Timestamps / status | defaults; `is_cancelled=0` | `updated_at=datetime('now')`; never changes `is_cancelled`, `cancelled_at`, `billing_retained` |
| CE-17 | Unknown id | n/a | no existence check: `stored = ... \|\| {}` (A:4150-4152). Probe: unknown id with unchanged defaults -> raw SQLite error "tried to bind a value of an unknown type (undefined)"; unknown id with a priced change and no attendees/lines -> **toast "Booking updated", no row, no error** |
| CE-18 | After save | closes dialog, toast "Booking saved" / "N bookings created" (A:4032-4034) | closes dialog, toast "Booking updated" (A:4262-4264) |
| CE-19 | Tags vocab | `addVocab('BOOKING_TAG')` after write (A:4030) | same (A:4260) |
| CE-20 | Footer actions | Cancel / Save Booking | Cancel Booking or Reinstate, Email Attendees, Close, Save Changes (A:4085-4090) |

Row count: CE-01 .. CE-20 = **20**.

---

## 6. LATENT BUGS and CONTRADICTIONS (nothing fixed)

| id | Finding | Evidence | Confidence |
|---|---|---|---|
| LB-01 | **Admin manual-discount input shows 0 while a stored manual % still applies.** `bomSectionHtml` hard-codes `value="0"` (A:3284); `mountBookingModal` seeds only `m._bom.manualPct` (A:3707); nothing sets the input value. The summary row shows "Manual discount (X%)", the input shows 0, and saving without touching it keeps X. Typing anything replaces it | grep of `-discount` in app.js: only A:3284, 3685, 3690 | traced, UNVERIFIED in a browser |
| LB-02 | **"Group/Lab is mandatory" is not true.** The comment at A:3295-3297 says so; save never checks `groupOrg` (P2 saved with group `''`). Only the Assign People dropdown is locked (FB-03) | A:3916-4035 | run (P2) |
| LB-03 | `group_org` and `group_discount_pct` are stored independently, and the % comes from dialog state, not the DB. A caller can store a discount the lab never had | P7 | run |
| LB-04 | Negative per-unit amount is stored raw (cost clamped to 0). The comment at A:2884-2889 says every saver rejects negatives (review M7); bookings never call `rejectNegative` | P4 | run |
| LB-05 | Staff windows are unvalidated; one-sided window bills the whole booking while the stored row looks partial; inverted window silently bills $0 | P18, P19 | run |
| LB-06 | Retired people/instruments, non-staff-as-staff, nonexistent instrument/staff ids (silently dropped), nonexistent grant ids are all accepted by save. Only the form stops them. This is the "selectable = not retired OR already selected" rule living only in the picker | P2, P3, P8, P10, P12 | run |
| LB-07 | **Archived projects are selectable** for new bookings: the project select lists every project (`SELECT id, title FROM projects`, A:3820, 4040, no `is_archived` filter). CLAUDE.md applies "selectable = not retired" to pickers that assign work and scopes dashboard feeds to `is_archived=0`; this picker is inconsistent with that spirit | P13 stored a booking on an archived project | run; whether it is intended is an open question |
| LB-08 | **Cancel is a toggle.** `cancelBooking` on an already-cancelled booking calls `reinstateBooking` (A:4328). A second "cancel" from a caller reinstates and erases the keep/waive decision (`billing_retained=0`) | A:4328, 4400 | traced |
| LB-09 | **Edit of a nonexistent id** is not rejected: either a cryptic bind error or a silent "Booking updated" with no row | CE-17 | run |
| LB-10 | **Edit of a cancelled booking skips all conflict validation**, including "End time must be after the start time" (A:4178). P23 stored `11:00`-`10:00`; reinstate then refuses ("Cannot reinstate - End time must be after the start time"). The live advisory (`renderBookingConflicts`) does not mirror this (it still shows conflicts for a cancelled booking, A:3612-3662) and shows the instrument-status warning even where the edit gate would skip the confirm (A:3643 vs A:4193) | P23 | run + traced |
| LB-11 | **A booking without times bypasses every scheduling check** and holds no slot (A:3740, 3749). Two overlapping time-less bookings of one instrument both save | P5a/P5b | run |
| LB-12 | Garbage date/time strings are accepted and stored (`'tomorrow'`, `'9am'`, `'25:99'`); unpadded `H:MM` breaks the lexical overlap SQL | P6, P16; unpadded case traced | run / UNVERIFIED |
| LB-13 | **Delete path destroys notes.** "Empty booking" means no attendees/lines/cost only (D:2392-2406); title, note, action items, tags, category, project, grant are not counted. The confirm text says "no attendees, instruments, staff or cost" but the user may not realise notes are lost. Sits under a button labelled "Cancel Booking" | P29 | run |
| LB-14 | **CLAUDE.md is stale on cancellation billing.** It says before-start drops the charge and after-start keeps it, and "without Admin Mode the charge stands". Code reads configurable Settings rules `cancel_before_start_charge` (default 0) and `cancel_after_start_charge` (default 1) (A:4350-4352); with the after-start rule set to 0, a non-admin cancel drops the charge. Admin path ignores the rules. Also `retained` is forced 0 when `total_cost` is 0 | A:4350-4377 | traced |
| LB-15 | **Reinstate re-checks less than create.** Skips notice (A:4394), requires-staff, instrument status advisory, retired instruments. It also resets `billing_retained` | A:4387-4403 | traced |
| LB-16 | **Pre-save writes are not undone by Cancel**: group-discount "Future" (CT-03), Register New Person, category Add New (CT-10) | A:3390; A:3216; A:215 | traced |
| LB-17 | **"Just this booking" revoke is fragile on edit.** It is only dialog state. Re-opening restores it, but touching the Group or Project select re-offers the standing discount, silently re-applies it, and (edit) counts as a priced change that reprices every line | A:3323-3334, 3675-3677, CE-12 | traced |
| LB-18 | **Admin gate is cosmetic for discounts.** A non-admin can lower or drop a discount by changing the Group select to an org with a lower standing rate or to "All Groups" (A:3677 -> 3328). CLAUDE.md says billing decisions are admin-gated "exactly as" the Revoke/Apply control, which is itself only a hidden button | A:3677, 1504-1505 | traced |
| LB-19 | Today's Agenda modal lists cancelled bookings with no "Cancelled" marker and counts them in "Bookings Today (n)", unlike the Dashboard card (V:106, 116) and Project Detail | A:5962-5967, 6018-6027 | traced |
| LB-20 | No series link between recurring occurrences, so no "edit/cancel all future" exists; 52 identical rows priced once at today's rates and each later edited independently | A:4007-4029; D:113-141 | traced |
| LB-21 | A booking saved with a requires-staff category on a *legacy* booking keeps its exemption through edits (A:4166); fine by design but means "requires staff" is not an invariant of the table | A:4162-4171 | traced |
| LB-22 | `bookingSaveBusy` / `bookingEditSaveBusy` are module-wide booleans (A:3910, 4117). A headless command layer must not inherit them (a second concurrent AI call would be silently dropped with no result) | A:3911-3914 | traced |
| LB-23 | Category policy key matching is exact and case-sensitive; user-added categories and wrong-case values silently price at the default and skip requires-staff | D:714-737; P27 | run |

Row count: LB-01 .. LB-23 = **23**.

---

## Appendix: probe results (HEAD extract)

| Probe | Input | Result |
|---|---|---|
| P1 | owner id 9999 (does not exist) | throws `FOREIGN KEY constraint failed`; nothing stored |
| P2 | retired person as attendee, no group | saved; `attendees="Retired Ron"` |
| P3 | `is_staff=0` person (rate 100) as staff, 09:00-10:30 | saved; staff line 200 |
| P4 | per-unit instrument amount -5 | saved; `amount=-5`, `line_cost=0`, total 0 |
| P5a/b | two time-less bookings, same instrument, same date | both saved |
| P5c | 09:00-10:00 then 09:30-10:30 same instrument | second refused: `Scope is already booked 09:00-10:00 on "p5c1"` |
| P6 | start `9am`, end `25:99` | saved verbatim, total 0 |
| P7 | group `LabX`, `groupPct` 50, standing 0 | stored `group_discount_pct=50`, total 50 |
| P8 | instrument id 777 (nonexistent) | saved, no line row, total 0 |
| P9 | project id 9999 | throws FK error |
| P10 | grant id 9999 | stored `grant_id=9999` |
| P12 | retired instrument | saved, line 100 |
| P13 | archived project | saved with `project_id=2` |
| P14 / P27 | category `Bogus` / `Consult` | stored verbatim |
| P16 | date `tomorrow` | stored verbatim |
| P17 | Down instrument, confirm stubbed true | saved |
| P18 / P19 | staff window start-only / inverted | 300 / 0 |
| P20 | repeat weeks 0, -3, 2.7 | weekly, weekly, every 2 weeks |
| P22 | owner ids [1,1] | one row |
| P23 | cancelled booking edited to 11:00-10:00 | stored; reinstate refused |
| P24 / P25 | manual 250 + group 80 / manual -50 | stored manual 100, group 80, total 0 / manual 0 |
| P26 | requires-staff category, no staff | refused |
| P28 | whitespace title | refused |
| P29 | booking with only an action-item string, `cancelBooking` | hard-deleted |
| E1 | create (1h Scope@100, staff@50 = 150); raise rates; title-only / date-only / end-time edit | 150 / 150 / 560 |
| E5 | group-only edit `''` -> `LabZ` | repriced (unchanged number), `group_org='LabZ'` |
| E-unknown id | `bookingEditSave(424242)` | bind error (defaults) or silent "Booking updated" |
