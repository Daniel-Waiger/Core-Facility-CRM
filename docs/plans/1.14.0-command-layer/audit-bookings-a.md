# Bookings and booking pricing: rules audit (bookings-A)

**Commit audited:** `8f71ff7`. All `file:line` refs are against that commit. Line numbers were checked against a clean `git archive 8f71ff7` copy at `scratchpad/audit/bkA/head/`, because the live working tree was being edited during the audit and its `js/app.js` line numbers had already shifted.

**Evidence labels:**
- **PROBED**: run against the real code. `scratchpad/audit/bkA/p1..p5.js` drives the real `bookingSave`, `bookingEditSave`, `cancelBooking` and `reinstateBooking` from that clean copy, through its own `test/unit/helpers/app-harness.js`, with `TZ=Asia/Jerusalem`. The fake modal has owner, inst and staff tokens plus `m._bom` state. Raw output is in `p*.out`.
- **TRACED**: followed by reading the code.
- **INFERRED**: reasoned about, but not executed.
- **UNVERIFIED**: not followed.

Code comments were not used as evidence.

A fresh database has `PRAGMA foreign_keys = 1` after boot (PROBED). Overhead and tax are 0, so in the examples below subtotal equals total.

---

## 1. Operations

### 1.1 Create booking (`case 'booking-save'` app.js:1496 → `bookingSave` 3911 → `bookingSaveImpl` 3916)

**How the form is opened.** `newBooking(date, projectId, start, end, instrumentId)` (3819) is reached three ways:
- `case 'new-booking'` (1494) passes `el.dataset.date`, `ctx.project`, `el.dataset.start`, `el.dataset.end` and `el.dataset.inst`.
- `case 'add-meeting'` (1495) passes `UI.today()` and `ctx.project`.
- Tour `action` (6199).

`mountBookingModal` (3704) then initialises `m._bom = {instrAmounts:{}, staffWindows:{}, manualPct:0, groupPct:0, groupOrg:''}` (3707). It mounts the pickers and finally calls `applyProjectDrivenGroup` (3728). That sets the Group select to the selected project PI's `people.organization` and `m._bom.groupPct = DB.getGroupDiscount(org)` (3356-3361 → 3323-3334).

#### (a) Inputs

| Input | Source element | Type / normalisation (save code) |
|---|---|---|
| title | `#bk-title` input | `.value.trim()` (3918) |
| date | `#bk-date` `<input type=date>`, default `date \|\| UI.today()` (3832) | raw `.value`. Only emptiness is checked (3926-3927). |
| start, end | `#bk-start`, `#bk-end` `<input type=time>` | `.value \|\| ''` (3928-3929). Not parsed or validated beyond `findBookingConflicts`. |
| projectId | `#bk-project` select, ALL projects (3820) | `v ? Number(v) : null` (3930-3931) |
| grantId | `#bk-grant` select (`grantSelectField` 5268, options from 5265) | `v ? Number(v) : null` (3932-3933) |
| groupOrg | `#bk-group` select (`groupSelectField` 2790) | `.value \|\| ''` (3934). Stored as `group_org`. |
| category | `#bk-category` select (`vocabField` 116) | `.value \|\| ''` (3935) |
| note | `#bk-note` contenteditable | `UI.sanitizeHtml(innerHTML)` (`readNote` 3262-3264; ui.js:1029). Needs `DOMParser`. |
| actions | `#bk-act` input | `.value.trim()` (3937) |
| tags | `#bk-tags` hidden input (`mountTagPicker` 3096) | `UI.joinTags(UI.parseTags(v))` (3938): trim, drop empties, exact-match dedupe, case preserved |
| ownerIds | owner token badges | `Number(t.dataset.id)` (`readTokenIds` 3209-3211). Not deduped and not checked. |
| instIds | inst token badges | same |
| staffIds | staff token badges | same |
| repeatWeeks | `#bk-repeat-weeks` `type=number min=1 step=1` (3840) | raw string → `computeRecurringDates`: `Math.max(1, parseInt(w,10) \|\| 1)` (3892) |
| repeatUntil | `#bk-repeat-until` `type=date` | `.value \|\| ''` (3954) |

**State that is not a form field but changes the result:**
- `m._bom.groupOrg`: decides tier and overhead (3463, 3411). It is set only by `offerGroupDiscount` or `restoreGroupState`. It is **not** re-read from `#bk-group` at save.
- `m._bom.groupPct`: the group discount percent, read from `group_discounts` **when the group was chosen**, not at save (3328). It is zeroed by Revoke and reset by Apply.
- `m._bom.manualPct`: only writable through the admin-only `#bk-discount` input, clamped 0..100 per keystroke (3690).
- `m._bom.instrAmounts[id]`: `Number(v) || 0`, **not clamped** (3696).
- `m._bom.staffWindows[id]` = `{start, end}`: raw `<input type=time>` strings (3698-3700).
- `UI.storage 'admin-mode'`: whether the manual discount input and the Revoke/Apply buttons render (3825, 3281, 3522-3528).
- `UI.storage 'skip-single-instrument-prompt'` (3047).
- DB config values read at save: `tax_pct`, `overhead_internal`, `overhead_external`, `group_tiers`, `pricing_tiers`, `instrument_tier_rates`, `instruments.cost/cost_unit`, `people.rate`, `category_policies`.
- "now": `findBookingConflicts`' notice check uses `Date.now()` (3807).
- `bookingSaveBusy`: module-level re-entry flag (3910).

#### (b) Checks in order

| # | Check | file:line | Message (verbatim) |
|---|---|---|---|
| 0 | Re-entry guard: silently returns if a save is already running | app.js:3912 | (none) |
| 1 | `title` empty after trim | 3919 | `Booking title required` |
| 2 | `date` empty | 3927 | `Date is required` |
| 3 | Category policy `requires_staff` and `staffIds.length === 0`. Counts raw token ids, so a nonexistent or non-staff id satisfies it. | 3947-3950 | `"${category}" bookings require a facility staff member` |
| 4 | Repeat: `repeatUntil < date` (string compare) | 3959 | `"Repeat until" date must be on or after the booking date` |
| 5 | Repeat: `dates.length > 52` | 3961-3963 | `That repeat schedule would create ${dates.length} bookings — the max is 52. Choose a shorter "until" date.` (`dates.length` is always 53 here, see §5) |
| 6a | Single date: `findBookingConflicts({date,start,end,instrumentIds,staffIds})`. Errors joined with `; `. | 3972-3974 | see 6c |
| 6b | Repeating: same check for every date (`excludeId:0`), all-or-nothing | 3976-3984 | `Conflicts on ${n} date(s) — ${d}: ${msgs} \| …` |
| 6c | Inside `findBookingConflicts` (3739), in order:<br>• if `!start \|\| !end` → `[]` and **every check below is skipped** (3740)<br>• `timeToMinutes(end) <= timeToMinutes(start)` (3744-3747)<br>• instrument overlap, same `date`, other non-cancelled bookings with both times set, lexical `NOT(end<=? OR start>=?)` (3749-3758)<br>• staff overlap (3759-3766)<br>• if `instrumentIds.length && date`, per instrument: min duration (3778), max duration (3781), min gap (3784-3802), min notice unless `skipNotice` (3803-3812) | 3739-3817 | `End time must be after the start time` · `${inst} is already booked ${s}–${e} on "${title}"` · `${person} is already booked ${s}–${e} on "${title}"` · `${name} requires a minimum booking duration of ${n} minutes` · `${name} allows a maximum booking duration of ${n} minutes` · `${name} requires at least ${n} minutes between bookings` · `${name} requires at least ${h} hours advance notice` |
| 7 | **CONFIRM**: any selected instrument has `status IN ('Maintenance','Down')` | 3989-3997 (`instrumentStatusAdvisory` 3599) | Dialog title `Instrument Not Available`. Body `${esc(name)} is currently marked "${esc(status)}"; … . Book it anyway?` Buttons **Cancel** (resolves false → abort) and **Book Anyway**. Dismissing it = Cancel. |
| 8 | `attendees` = `SELECT name FROM people WHERE id IN (ownerIds)` joined with `, ` | 3999-4001 | (no check) |
| 9 | `recomputeBomTotals(m, ids)` re-resolves every rate now; `bom = m._bom.last` | 4004-4005 | (no check) |

#### (c) Writes

All writes are in **one** `DB.transaction` (4029). For each date in `dates`, `insertBookingRow` (4009-4023) runs:

1. `INSERT INTO meetings` (4010-4012). Columns and values:
   - `project_id = projectId`
   - `grant_id = grantId`
   - `title`
   - `date = dateStr` (raw for occurrence 1; `UI.ymd` for later ones)
   - `start_time = start`, `end_time = end`
   - `attendees` (step 8)
   - `link = ''`
   - `note`, `actions`
   - `discount_pct = bom.manualPct`
   - `group_org = groupOrg` (**from the select**)
   - `group_discount_pct = bom.groupPct`
   - `subtotal = bom.subtotal`, `total_before_tax = bom.beforeTax`, `total_cost = bom.total`
   - `category`
   - `tier_id = bom.tierId`, `tier_overhead_pct = bom.tierOverheadPct`
   - `category_staff_pct = bom.categoryStaffPct` (unclamped policy value)
   - `tags`
   - Defaults fill in `is_cancelled=0`, `cancelled_at=''`, `billing_retained=0`, `created_at`, `updated_at`.
2. `mid = last_insert_rowid()`.
3. For each owner id: `INSERT OR IGNORE INTO meeting_people (mid, oid)` (4016).
4. For each `bom.instrumentLines`: `INSERT OR IGNORE INTO meeting_instruments (mid, line.id, line.amount||0, line.line)` (4017). `line.amount` is the raw `m._bom.instrAmounts` value, unclamped.
5. For each `bom.staffLines`: `INSERT OR IGNORE INTO meeting_staff (mid, line.id, win.start||'', win.end||'', line.line)` (4018-4021).

**After the transaction**, outside it: `DB.addVocab('BOOKING_TAG', t)` for each tag (4030). Then `UI.closeDim`, toast `Booking saved` or `${n} bookings created`, `refresh()` (4032-4034).

`DB.refreshAttendeesForMeeting` is **not** used.

An exception thrown in the transaction rolls back and propagates to `handleActError` (1303-1308). That shows `Something went wrong and nothing was saved: ${err.message}`, for example `FOREIGN KEY constraint failed`, and leaves the modal open.

### 1.2 Edit booking (`case 'edit-booking'` 1497 → `editBooking` 4037; `case 'booking-edit-save'` 1498 → `bookingEditSave` 4118 → `bookingEditSaveImpl` 4123)

**Mount (4091-4098):**
- The pickers are seeded from stored `meeting_people`, `meeting_instruments` and `meeting_staff`.
- `m._bom.instrAmounts` comes from stored `amount`. `m._bom.staffWindows` comes from stored `start_time/end_time`. `m._bom.manualPct = mt.discount_pct`.
- `restoreGroupState(org = mt.group_org, pct = mt.group_discount_pct)` (3340) uses the **stored** percent. There is no re-offer.
- The staff picker uses `bkStaffItems(storedStaffIds)`, so currently-assigned non-staff people stay as badges.
- If the user later changes the Project select, `applyProjectDrivenGroup` fires (3675). It **overwrites** the Group with the new project PI's org and the **current** standing discount.
- The admin-only `#bke-discount` input always renders `value="0"` (3284). No code ever writes the stored percent into it, but `m._bom.manualPct` holds the stored value. See §5.

**There is no recurring-series concept.** No series id exists, and there is no "this one / future" choice. Each occurrence is an independent row (TRACED: no series column in the schema at db.js:113-141, no such code in app.js).

#### (a) Inputs

Same as create, with prefix `bke-` and no repeat fields. Differences:
- `date = .value || null` (4128).
- `stored` = `SELECT date, start_time, end_time, category, group_org, discount_pct, group_discount_pct, is_cancelled, subtotal, total_before_tax, total_cost, tier_id, tier_overhead_pct, category_staff_pct FROM meetings WHERE id=?`. It falls back to `{}` when the row is missing (4150-4152).
- `storedInstruments` = `(id, amount)` and `storedStaff` = `(id, start, end)` (4154-4155).
- "now": used by `bookingHasStarted` at 4193 and by the notice check.

#### (b) Checks in order

| # | Check | file:line | Message |
|---|---|---|---|
| 0 | Re-entry guard | 4119 | (none) |
| 1 | title empty | 4126 | `Title required` (**differs from create**) |
| 2 | date empty | 4129 | `Date is required` (no `is-invalid` marker) |
| 3 | `skipNotice = stored.date === date && stored.start_time === start` | 4153 | (no message) |
| 4 | `requires_staff` and no staff, **unless** category unchanged AND staff set unchanged AND stored staff was empty (legacy exemption) | 4162-4171 | `"${category}" bookings require a facility staff member` |
| 5 | `findBookingConflicts({…, excludeId:id, skipNotice})`. **Skipped entirely when `stored.is_cancelled`**, which also skips the end-after-start check, durations and gaps. | 4178-4179 | as in 6c |
| 6 | **CONFIRM** `Instrument Not Available`. Only runs if the instrument set changed OR the booking has not started yet. | 4190-4201 | as create |
| 7 | attendees string | 4203-4205 | |
| 8 | `recomputeBomTotals`, then the price-freeze decision `pricedChanged = UI.bookingPricedInputsChanged(before, after)` (ui.js:823). It compares start, end, manualPct (round2), groupPct (round2), category, groupOrg, the `{id, round2(amount)}` instrument set, and the `{id, start, end}` staff set. **`date`, project and grant are not compared.** | 4208-4222 | |

There is no existence check. A nonexistent `id` with no owners toasts `Booking updated` and writes nothing (PROBED). With owners, it throws a foreign key error (PROBED).

#### (c) Writes

All in one `DB.transaction` (4227-4259):

1. `UPDATE meetings SET` title, date, start_time, end_time, project_id, grant_id, attendees, note, actions, `discount_pct = bom.manualPct`, `group_org = select value`, `group_discount_pct = bom.groupPct`, category, tags, `updated_at = datetime('now')`. The money columns depend on `pricedChanged`:
   - **if `pricedChanged`**: `subtotal`, `total_before_tax`, `total_cost`, `tier_id`, `tier_overhead_pct` and `category_staff_pct` take the fresh `bom` values.
   - **else**: the stored values are written back.
2. `DELETE FROM meeting_people WHERE meeting_id`, then `INSERT OR IGNORE` each owner. This always happens.
3. **Only if `pricedChanged`**: `DELETE` meeting_instruments and meeting_staff, then re-insert both from `bom` exactly as in create.

After the transaction: tags go to `BOOKING_TAG` vocab (4260, outside the transaction). Then close, toast `Booking updated`, `refresh()`.

`is_cancelled` and `billing_retained` are never touched by an edit.

### 1.3 Cancel booking (`case 'meeting-cancel'` 1499 → `cancelBooking` 4325; also the edit modal's button `booking-del` 1501 → `deleteBookingFromModal` 4484 → `cancelBooking`)

**Inputs:**
- `id`
- the row `(id, title, date, start_time, total_cost, is_cancelled)`
- `DB.countBookingRefs(id)` (db.js:2392)
- "now", via `bookingHasStarted` (4287): `date` plus `start_time`, with the regex `^\d{1,2}:\d{2}$` else `00:00`, parsed as local time. A missing date counts as not started.
- `UI.storage 'admin-mode'`
- config `cancel_before_start_charge` (default 0) and `cancel_after_start_charge` (default 1) (4350-4351)

**Sequence:**

1. Row missing → silent return (4327).
2. **Already cancelled → calls `reinstateBooking(id)` instead** (4328). This is a toggle; PROBED.
3. `refs.any = instruments + staff + attendees + (total_cost > 0 ? 1 : 0)`. If it is 0, show a **CONFIRM**:
   - Title `Delete Booking`. Body `"${esc(title)}" has no attendees, instruments, staff or cost recorded against it, so there's no record to keep. Delete permanently?`
   - Options: danger, `confirmText:'Delete'`. Buttons red **Cancel** and **Delete**.
   - Delete → `deleteMeetingRaw` (§1.5), toast `Booking deleted`, `refresh()` (4331-4342).
4. `started && adminOn && total > 0` → **ADMIN + CONFIRM** `chooseCancelBilling` (4297):
   - Title `Cancel Booking`. Body `"${title}" has already passed its start time, so the facility held that slot. The booking stays on the record either way — does its ${money} charge still count toward Project Costs?`
   - Buttons: red **Keep Booking** (→ null, abort), **Cancel & Waive Charge** (→ `retained = false`), **Cancel & Keep Charge** (→ `retained = true`).
   - **The config rules are ignored on this path.**
5. Otherwise, **CONFIRM** `Cancel Booking`:
   - Body `Cancel "${title}"? ${line} The booking stays logged with its line items, and its instrument and staff time is freed up for other bookings.`
   - `line` is one of six sentences (4360-4370), chosen by started, total and the rule, plus `Only Admin Mode can waive it.` when not admin.
   - Buttons **Keep Booking** (abort) and **Cancel Booking**.
   - `retained = total > 0 && (started ? afterCharge : beforeCharge)` (4377).

**Writes:**
- `DB.setBookingCancelled(id, true, retained)` (db.js:2464-2467): `UPDATE meetings SET is_cancelled=1, cancelled_at=datetime('now'), billing_retained=?, updated_at=datetime('now')`.
- This is a single statement with no transaction. Join rows are untouched.
- Then toast `Booking cancelled — charge kept` or `Booking cancelled`, and `refresh()`.
- `deleteBookingFromModal` then closes the top dialog if the row is gone or cancelled (4487-4490).

PROBED:
- Future booking with defaults → retained 0.
- Past booking, non-admin, defaults → retained 1.
- Past booking, non-admin, `cancel_after_start_charge=0` → retained 0.

### 1.4 Reinstate (`case 'booking-reinstate'` 1500 → `reinstateBooking` 4387; also reached by `cancelBooking` on a cancelled row)

1. Row missing → silent return.
2. Re-runs `findBookingConflicts({date, start, end, excludeId:id, instrumentIds: stored, staffIds: stored, skipNotice: true})` (4392-4395). On failure: `Cannot reinstate — ${msgs}`.
3. No confirmation. It does **not** re-check `requires_staff`, instrument status, or retired or archived references.

**Writes:** `setBookingCancelled(id, false, false)` → `is_cancelled=0, cancelled_at='', billing_retained=0, updated_at`. Then toast `Booking reinstated` and `refresh()`.

### 1.5 Delete (`deleteMeetingRaw` 4270)

The only route is the `refs.any === 0` branch of `cancelBooking`, after the danger confirm. One transaction (4277-4282) runs `DELETE FROM meeting_people`, then `meeting_instruments`, then `meeting_staff`, then `meetings WHERE id`. No `attendees` refresh is needed.

### 1.6 Group discount Revoke / Re-apply (`case 'bom-group-revoke'` 1504, `case 'bom-group-apply'` 1505)

**Rendering.** The buttons only render when `UI.storage admin-mode === '1'` AND `DB.getGroupDiscount(m._bom.groupOrg) > 0` (3520-3528):
- **Revoke** shows when `bom.groupPct > 0`.
- **Apply** shows otherwise.

The handlers re-check **neither** admin mode nor the standing percent.

**Revoke** (`handleGroupRevoke` 3384) asks for **CONFIRM** with `chooseDiscountScope(org)` (3367):
- Title `Remove ${org}’s Discount`. Body `Remove it just for this booking, or for every future booking under ${org} too? Applying it to future bookings changes that lab’s standing discount in Settings.`
- Buttons **Cancel** (→ null), **Just This Booking** (→ `'once'`), red **Apply to Future Too** (→ `'future'`).
- Then `m._bom.groupPct = 0`.
- If `'future'`: `DB.setGroupDiscount(org, 0)` **immediately** (db.js:2089-2093, an UPSERT into `group_discounts`). This is a persistent settings write that happens before, and independent of, saving the booking. Toast `${org}’s standing discount removed going forward`. Otherwise toast `Discount removed for this booking`.
- Then `recomputeBomTotals`.

**Re-apply** (`handleGroupReapply` 3398): `m._bom.groupPct = DB.getGroupDiscount(org)`. This is the **current** standing rate, not the booking's previous snapshot. Then recompute. No DB write.

### 1.7 Add person from the booking dialog (`case 'bk-add-person'` 1409 → `bookingAddPerson` 3216 → `addPerson(cb)` 2142 → `pSave` 2174)

**Inputs (`pSave`):**
- `#p-name` trim
- `#p-type` vocab select, raw, may be `''`
- `#p-org` and `#p-dept` trim
- `#p-email`, `#p-mobile`, `#p-campus`, `#p-note` trim
- `#p-is-staff` checkbox → 0 or 1
- `#p-rate` → `Number() || 0`

**Checks:**
- name empty → `Name required` (2179)
- `rejectNegative(rate,'Rate')` → `Rate cannot be negative` (2189, 2890-2893)

**Writes:**
- `INSERT INTO people (name,type,organization,department,email,note,is_staff,rate,mobile,campus)` (2191). No transaction.
- Toast `Registered ${name}`.
- The callback (3218-3231) re-reads the person and calls `picker._addItem` on the **owner** picker only. The new person is added as a selected badge, with no `org` field and no `retired` flag.
- A newly registered Facility Staff person is **not** added to the staff picker.
- If the booking modal or picker is gone, `refresh()` runs instead.

Org and Dept "+ Add New" (`listAddSave` 171) write vocab immediately (UNVERIFIED beyond the call site).

---

## 2. Rule inventory

KIND values:
- **SAVE**: enforced in the save function.
- **FORM**: enforced only by what the dialog renders.
- **DB**: enforced by the schema or a `DB.*` helper.
- **CONFIRM**: needs the user to click through a dialog.
- **ADMIN**: gated on Admin Mode.

Where a rule has two kinds, the first is the one counted.

| id | Rule | file:line | KIND | Message |
|---|---|---|---|---|
| BK-01 | Title required (trimmed, non-empty) | app.js:3919 / 4126 | SAVE | `Booking title required` / `Title required` |
| BK-02 | Date required | 3927 / 4129 | SAVE | `Date is required` |
| BK-03 | Date is a real `YYYY-MM-DD` local day. Only the `type=date` input guarantees it; the save stores any string. | 3832, 4051 | FORM | — |
| BK-04 | Times are zero-padded `HH:MM` within 00:00–23:59. Only `type=time` guarantees it. `timeToMinutes` accepts `25:00` or `9:00`, and the overlap SQL compares strings lexically. | 3833-3834, 4052-4053; ui.js:670; app.js:3749 | FORM | — |
| BK-05 | End after start, when both are set | 3744-3747 | SAVE | `End time must be after the start time` |
| BK-06 | If start or end is blank, no conflict, duration, gap or notice check runs | 3740 | SAVE (permissive) | — |
| BK-07 | No instrument overlap with another non-cancelled booking on the same date | 3749-3758 | SAVE | `${inst} is already booked ${s}–${e} on "${title}"` |
| BK-08 | No Facility Staff overlap. Checks the whole booking window, not the staff member's own window. | 3759-3766 | SAVE | `${name} is already booked …` |
| BK-09 | Instrument minimum duration | 3778-3780 | SAVE | `${name} requires a minimum booking duration of ${n} minutes` |
| BK-10 | Instrument maximum duration | 3781-3783 | SAVE | `${name} allows a maximum booking duration of ${n} minutes` |
| BK-11 | Instrument minimum gap to neighbouring bookings | 3784-3802 | SAVE | `${name} requires at least ${n} minutes between bookings` |
| BK-12 | Instrument minimum advance notice, measured from now. Skipped on edit when date and start are unchanged, and always skipped on reinstate. | 3803-3812, 4153, 4394 | SAVE | `${name} requires at least ${h} hours advance notice` |
| BK-13 | Editing a **cancelled** booking skips BK-05 through BK-12 | 4178 | SAVE (exemption) | — |
| BK-14 | Repeat-until must be on or after the date | 3959 | SAVE | `"Repeat until" date must be on or after the booking date` |
| BK-15 | At most 52 occurrences | 3883, 3961-3963 | SAVE | `That repeat schedule would create ${n} bookings — the max is 52. …` |
| BK-16 | Repeat interval is a whole number of weeks ≥ 1. The form enforces it with `min=1 step=1`; the save coerces `parseInt`, max 1, `\|\| 1`. | 3840, 3892 | FORM | — (`-3` silently becomes 1, PROBED) |
| BK-17 | Repeating saves are all-or-nothing: every date is conflict-checked before any insert, and all inserts share one transaction | 3976-3984, 4029 | SAVE | `Conflicts on ${n} date(s) — …` |
| BK-18 | Every occurrence shares one price snapshot | 4005-4012 | SAVE | — |
| BK-19 | A category with `requires_staff` needs at least one staff token. Edit exempts unchanged legacy rows. Any id counts. | 3947-3950, 4162-4171 | SAVE | `"${category}" bookings require a facility staff member` |
| BK-20 | An instrument in `Maintenance` or `Down` needs confirmation. Edit skips it when the instrument set is unchanged and the booking has started. | 3989-3997, 4190-4201 | CONFIRM | `Instrument Not Available` / `… Book it anyway?` [Cancel / Book Anyway] |
| BK-21 | Project select offers **all** projects, archived included. No archived filter exists anywhere. | 3820, 4040 | FORM (none) | — |
| BK-22 | Project id must exist: `meetings.project_id REFERENCES projects` | db.js:115 | DB | `Something went wrong and nothing was saved: FOREIGN KEY constraint failed` |
| BK-23 | Grant select offers non-retired grants plus the current one | app.js:5265-5277 | FORM | — |
| BK-24 | Grant id is not validated at all: no foreign key, not checked against `grant_users`, project or attendees | db.js:116, 441 | (none) | — |
| BK-25 | Group/Lab select offers `orgNames()` = distinct `people.organization` ∪ `ORG` vocab. The stored org is **not** added back on edit. | app.js:2790-2797, 91 | FORM | — |
| BK-26 | Group drives the group discount and the pricing tier. It is auto-filled from the project PI's org on new-booking mount and on any Project change. | 3323-3334, 3356-3361, 3675, 3728 | FORM | — |
| BK-27 | Group discount for a new booking = the lab's standing `group_discounts.percent` when the group was set. The save never re-derives it. | 3328 | FORM | — |
| BK-28 | Edit keeps the stored `group_discount_pct` and does not re-offer it | 3340-3351, 4096 | FORM | — |
| BK-29 | Assign People: dropdown = all people minus retired; a retired person already on the booking stays as a badge | 2803-2816, 3006 | FORM | — |
| BK-30 | Assign People dropdown narrowed to `it.org === group`, unless "Show all labs" is ticked | 3310-3317 | FORM | — |
| BK-31 | Assign People dropdown locked until a group is picked or "Show all labs" is ticked. The save does **not** require a group. | 3316, 3054-3063 | FORM | lock hint `Choose Group/Lab First — or tick Show all labs` |
| BK-32 | Assign Instruments: dropdown = all instruments minus retired; existing retired badges kept | 2817-2823, 3006 | FORM | — |
| BK-33 | Assign Facility Staff: dropdown = `is_staff=1` and not retired; already-assigned non-staff or retired people kept as badges | 2836-2853 | FORM | — |
| BK-34 | New Booking from an instrument profile or timeline lane preselects the instrument only if it is not retired | views.js:1175, 1808 | FORM | — |
| BK-35 | Optional single-instrument lock: a per-browser preference, not a data rule | app.js:2942-2966, 3047-3049 | FORM / CONFIRM | `Single Instrument Booking?` [No / Yes] |
| BK-36 | Category: `vocabList('BOOKING_CATEGORY')` plus the current value. "Other" opens Add New, which writes vocab **immediately**. Any string is accepted at save; an unknown category gets the default policy (100%, no staff required). | 116-133, 1251-1261, 215-222; db.js:714-732 | FORM | — |
| BK-37 | Manual discount: input rendered only in Admin Mode, clamped 0–100 while typing. The save never checks admin mode or range; `computeBookingBOM` clamps silently. | 3281-3285, 3690; ui.js:764 | ADMIN / FORM | — (no `rejectOutOfPercentRange` call) |
| BK-38 | Revoke group discount: button only in Admin Mode with a standing percent > 0. Opens a three-way scope dialog. "Future" writes the lab's standing discount at once. | 3384-3396, 3520-3528 | ADMIN / CONFIRM | `Remove ${org}’s Discount` [Cancel / Just This Booking / Apply to Future Too] |
| BK-39 | Re-apply group discount: Admin Mode only; uses the **current** standing percent | 3398-3401 | ADMIN | — |
| BK-40 | Group and manual discount add up, capped at 100%, and apply **only** to time-billed instrument cost | ui.js:793-794 | SAVE (compute) | — |
| BK-41 | Instrument amount ≥ 0: input has `min=0`. Pricing clamps the line but the **raw** amount is stored. | app.js:3429, 3696; ui.js:777 | FORM | — |
| BK-42 | Amount only matters for instruments whose `cost_unit` is not `'time'`. An amount sent for a time instrument is stored but ignored. | ui.js:775-778 | SAVE (compute) | — |
| BK-43 | Staff window: both blank → whole booking; one end blank → whole booking; inverted → 0 h; no containment check against the booking | ui.js:785 | (none) | — |
| BK-44 | Staff billing: 1-hour floor, rounded up, × category `staff_pct` (factor capped at 1.0) | ui.js:683-685, 762, 787 | SAVE (compute) | — |
| BK-45 | Overhead = the group's assigned tier `overhead_pct` if it has one, else `overhead_internal + overhead_external`; clamped 0–100. A **retired** tier still applies. | db.js:2107-2124; ui.js:760 | DB | — |
| BK-46 | Per-tier instrument rate override replaces `instruments.cost` | db.js:2205-2216 | DB | — |
| BK-47 | Tax = `tax_pct` config, clamped 0–100 | app.js:3475; ui.js:761 | DB | — |
| BK-48 | Note is HTML-sanitised to a whitelist; script and style are dropped. Title, actions and tags are **not** sanitised. | 3262-3264; ui.js:1028-1060 | SAVE | — |
| BK-49 | Tags: trimmed and exact-deduped at save. The picker dedupes case-insensitively. Each tag goes into `BOOKING_TAG` vocab outside the transaction. | 3938, 4030; ui.js:691-701; 3142-3150 | SAVE (+FORM for case) | — |
| BK-50 | `attendees` string rebuilt from people names on every save, in step with `meeting_people` | 3999-4001, 4016; 4203-4205, 4243-4244 | SAVE | — |
| BK-51 | Join tables have composite primary keys plus `INSERT OR IGNORE`, so duplicate ids collapse | db.js:142-161 | DB | — |
| BK-52 | `meeting_people.person_id`, `meeting_instruments.instrument_id` and `meeting_staff.person_id` reference real rows. Only `meeting_people` can actually fire: unknown instrument and staff ids are filtered out before INSERT. | db.js:144, 149, 156 | DB | `… FOREIGN KEY constraint failed` |
| BK-53 | `meetings.title NOT NULL` | db.js:117 | DB | — |
| BK-54 | Edit price freeze: totals, tier, category snapshot and line rows are kept unless a priced input changed | app.js:4216-4258; ui.js:815-834 | SAVE | — |
| BK-55 | Edit always rebuilds attendees | 4243-4244 | SAVE | — |
| BK-56 | Cancel on an already-cancelled booking reinstates it | 4328 | SAVE | — |
| BK-57 | Cancel on an empty booking (no lines, attendees or cost) deletes it after confirmation | 4330-4342 | CONFIRM | `Delete Booking` … `Delete permanently?` [Cancel / Delete] |
| BK-58 | Cancel before start: `retained = total>0 && cancel_before_start_charge==1` (default 0) | 4350, 4377 | CONFIRM | `Cancel Booking` [Keep Booking / Cancel Booking] |
| BK-59 | Cancel after start, non-admin or zero total: `retained = total>0 && cancel_after_start_charge==1` (default 1) | 4351, 4377 | CONFIRM | same dialog |
| BK-60 | Cancel after start, admin, total > 0: three-way choice; config ignored | 4355-4358, 4297-4312 | ADMIN / CONFIRM | `Cancel Booking` [Keep Booking / Cancel & Waive Charge / Cancel & Keep Charge] |
| BK-61 | `cancelled_at`, `billing_retained` and `is_cancelled` are written only by `DB.setBookingCancelled` | db.js:2464-2471 | DB | — |
| BK-62 | Reinstate re-checks conflicts with `skipNotice`; resets `billing_retained=0`; no confirmation | 4387-4403 | SAVE | `Cannot reinstate — …` |
| BK-63 | Delete removes child rows explicitly, in one transaction | 4270-4283 | SAVE | — |
| BK-64 | Re-entry guard: one booking save at a time | 3910-3915, 4117-4122 | SAVE | — |
| BK-65 | Register person: name required; rate ≥ 0 | 2179, 2189 | SAVE | `Name required`, `Rate cannot be negative` |
| BK-66 | A person registered from a booking goes into Assign People only, never Assign Facility Staff | 3222-3227 | FORM | — |
| BK-67 | A new booking's date defaults to today or the clicked calendar slot | 3832, 1494-1495 | FORM | — |
| BK-68 | Instrument and staff ids that don't exist are silently **dropped**: `recomputeBomTotals` selects `WHERE id IN (...)` | 3454-3455 | SAVE (implicit) | — |
| BK-69 | Group discount percent is clamped 0–100 when stored | db.js:2091 | DB | — |

**Counts by primary KIND (69 rules):**

| KIND | Count | Notes |
|---|---|---|
| SAVE | 30 | Includes compute rules (BK-40/42/44), exemptions (BK-06/13) and the implicit silent drop (BK-68) |
| FORM | 20 | BK-21 counts here although it is a form with **no** filter |
| DB | 9 | |
| CONFIRM | 4 | BK-20, 57, 58, 59. BK-35, 38 and 60 also confirm but are counted elsewhere. |
| ADMIN | 4 | BK-37, 38, 39, 60 |
| (none) | 2 | BK-24 and BK-43: rules nobody enforces |

Multi-kind rows are BK-35, BK-37, BK-38, BK-49 and BK-60.

### FORM-only detail: what each picker offers and whether the save re-checks it

| Control | Offered | Excluded | Save re-checks? |
|---|---|---|---|
| Project select | `SELECT id,title FROM projects`: **all**, archived included | nothing | No. Only the foreign key catches a nonexistent id. |
| Grant select | `is_retired=0 OR id=current` | retired grants not already on the record | No. There isn't even a foreign key; any integer is stored. |
| Group select | `orgNames()` | an org no person or `ORG` vocab still carries, even if it is the booking's own stored org (edit) | No. Any string is stored; it drives discount and tier through `m._bom`. |
| Category select | `vocabList` (built-ins and custom, minus hidden) plus current; "Other" goes to Add New | hidden or removed categories | No. Any string is stored. |
| Assign People | all people not retired, narrowed by `org === group` unless "Show all labs"; locked with no group; badges always kept | retired; other labs when filtered | No. Retired people are accepted; nonexistent ids throw a foreign key error. |
| Assign Instruments | not retired; optional single-instrument lock; preselect only if not retired | retired | No. Retired instruments are accepted and billed; nonexistent ids are silently dropped. |
| Assign Facility Staff | `is_staff=1 AND not retired` in the dropdown; assigned non-staff and retired kept as badges; **not** filtered by group | retired, non-staff | No. Non-staff people are accepted and billed at `people.rate`; nonexistent ids are silently dropped yet still satisfy `requires_staff`. |
| Manual discount | input exists only in Admin Mode, clamped 0–100 | all non-admin users | No admin check; silently clamped |
| Revoke / Apply | Admin Mode and standing percent > 0 | non-admin | No |
| Instrument amount | `min=0 step=any` | — | No. The negative value is stored; the line is clamped to 0. |
| Staff window | two `type=time` inputs | — | No containment or order check |
| Date / time / repeat | `type=date`, `type=time`, `type=number min=1` | malformed values | Only emptiness, end > start, until ≥ date and ≤ 52 occurrences |

---

## 3. Hostile input: what the current code does with raw values

"New" means `bookingSave`. "Edit" means `bookingEditSave`.

| Input | Current behaviour | Evidence |
|---|---|---|
| Nonexistent person id in owners | Foreign key throws. The transaction rolls back and nothing is written. The UI shows `Something went wrong and nothing was saved: FOREIGN KEY constraint failed`. | PROBED (new and edit) |
| Nonexistent instrument id | **Silently dropped.** The booking saves without it and without a line. | PROBED (new and edit) |
| Nonexistent staff id | **Silently dropped.** It also **satisfies `requires_staff`**, so a staff-required booking can save with zero staff rows. | PROBED |
| Nonexistent project id | Foreign key throws, rollback | PROBED |
| Nonexistent grant id | **Stored** as `grant_id=999`. No foreign key. | PROBED |
| Retired person or instrument, new to this booking | Accepted. The instrument is billed. | PROBED |
| Retired person or instrument already on this booking (edit) | Kept, which is correct. The save never distinguishes "already selected". | TRACED (4243, 4250-4257) |
| Non-staff person in the staff list | Accepted, and billed at `people.rate`. `rate=55` produced a $55 line. | PROBED |
| Archived project | Accepted | PROBED |
| Grant not linked to the project or attendees | Accepted. No code reads `grant_users` here. | TRACED |
| End before or equal to start | Rejected: `End time must be after the start time` | PROBED |
| …on edit of a **cancelled** booking | **Accepted.** `11:00–09:00` was saved and repriced to $0 (the retained charge dropped from $200 to $0). | PROBED |
| Only start set, or only end | Saves. All conflict, duration, gap and notice checks are skipped. Time instruments and whole-window staff bill $0. A `min_duration 120` instrument was booked with no end. | PROBED |
| No times, but a staff window | Saves and bills the window: 09–12 → $270 | PROBED |
| Unpadded `9:00`–`9:30` | Saves. **Overlap is not detected** against an existing `09:00–10:00` on the same instrument (lexical compare). Double booking. | PROBED |
| `25:00`–`26:00` | Saves; billed 1 hour | PROBED |
| Malformed date `2026-13-40` | Stored verbatim. Equality-based conflict checks never match; the notice check gets an invalid `Date` and is skipped. | PROBED |
| Malformed date plus repeat | Occurrence 1 is stored as `2026-13-40`. Later occurrences come from `new Date(2026,12,40)`, which rolls over to `2027-03-09` and onward. 5 rows were created. | PROBED |
| Empty date | Rejected: `Date is required` | PROBED |
| Timestamp `2027-03-01T10:00:00Z` | Stored verbatim | PROBED |
| Date in the past | Accepted, unless an instrument has `min_notice_hours > 0`; then `requires at least 24 hours advance notice` | PROBED |
| Unknown category string | Stored. Default policy applies. Not added to vocab. | PROBED |
| Category case mismatch (`Consult` vs `consult`) | Stored as given. `category_policies` lookup is exact, so the default policy applies. | INFERRED (db.js:716 exact `WHERE category=?`) |
| `manualPct` -50, `groupPct` 250 | Silently clamped: stored `discount_pct=0`, `group_discount_pct=100`, total $0. No rejection. | PROBED |
| `manualPct` 150 | Stored 100; total $0 | PROBED |
| Group percent 50 for a lab with no standing discount | **Accepted.** Stored 50; total halved. The save trusts `m._bom.groupPct`. | PROBED |
| Group select differs from `m._bom.groupOrg` | `group_org` comes from the select; the discount and tier come from `m._bom`. They can disagree (`Nowhere Lab` stored with Bio Lab's 20%). | PROBED |
| Negative instrument amount (-5) | Stored `amount=-5`, `line_cost=0` | PROBED |
| Amount on a time instrument | Stored `amount=7`; ignored in pricing | PROBED |
| Duplicate ids | Collapsed: one row each; attendees `Alice` | PROBED |
| Staff window outside the booking (14:00–18:30 on a 09–10 booking) | Saves; bills 5 h → $450 | PROBED |
| Staff window inverted | Saves; line $0; window stored verbatim | PROBED |
| Staff window with only a start | Saves; bills the whole booking | PROBED |
| HTML or script in the note | Through the form: `UI.sanitizeHtml` drops `script`/`style`, unwraps unknown tags and strips attributes except a capped `font-size`. A command that skips `readNote` stores raw HTML. Title, actions and tags are never sanitised; only rendering escapes them. | TRACED (ui.js:1029-1060). Rendering of title, actions and tags is UNVERIFIED. |
| Editing or repricing a cancelled booking | Allowed with **no** validation (BK-13). A priced change reprices `total_cost`, and `billing_retained` is left as it was, so a retained charge moved $200 → $900. | PROBED |
| Repeat-until equal to the date | 1 row | PROBED |
| Repeat-until before the date | Rejected | PROBED |
| Repeat producing more than 52 | Rejected, but the message always says **53** (3 years weekly → "53") | PROBED |
| Repeat weeks `0`, `-3`, `abc` | Coerced to 1 week, silently | PROBED (`-3`); TRACED (others) |
| Repeat with a malformed start date | Rolls over silently, see above | PROBED |
| Editing a booking in a repeat series | There is no series: the edit affects only that row, and nothing is propagated or asked | TRACED |
| Cancel on an already-cancelled booking | **Reinstates it** | PROBED |
| Cancel or edit with a nonexistent booking id | Cancel: silent no-op. Edit with no owners: toasts `Booking updated` and writes nothing. Edit with owners: foreign key throws. | PROBED |
| Reinstate a booking whose window is inverted | Refused: `Cannot reinstate — End time must be after the start time` | PROBED |
| Category policy `staff_pct = 150` | Billing uses 100% (factor capped) but `category_staff_pct = 150` is stored | PROBED |
| Lab assigned a **retired** pricing tier | The tier still applies: `tier_id` stored and 50% overhead charged | PROBED |
| Admin-only actions (manual discount, revoke, waive) sent without Admin Mode | The save and DB functions don't check admin mode; whatever value is in `m._bom` is stored | TRACED |

---

## 4. Pricing

### Formula

`UI.computeBookingBOM` (ui.js:755-807) works as follows:

- **Booking hours** = `hoursBetween(start, end)`. A missing or non-positive span counts as 0.
- **Instrument lines:**
  - `cost_unit === 'time'`: line = `round2(clampNonNeg(cost) × bookingHours)`
  - any other unit: line = `round2(clampNonNeg(cost) × clampNonNeg(amount))`
- **Staff lines:**
  - `rawHours` = the staff window hours when **both** window ends are set, else `bookingHours`
  - `billHours` = 1-hour floor, rounded up
  - line = `round2(clampNonNeg(rate) × billHours × clampFactor(staff_pct/100))`
- **Totals:**
  - `subtotal` = time-instrument lines + amount-instrument lines + staff lines
  - `discPct` = `min(100, clampPct(groupPct) + clampPct(manualPct))`, applied **only** to time-instrument cost
  - `overheadAmt` = `(subtotal − discount) × clampPct(overheadPct)`
  - `beforeTax` = `(subtotal − discount) + overheadAmt`
  - `total` = `beforeTax + beforeTax × clampPct(taxPct)`
  - Each result is rounded to 2 decimals once.

### Where each stored column comes from

| Column | Value | Resolved where |
|---|---|---|
| `meetings.subtotal`, `total_before_tax`, `total_cost` | `bom.subtotal`, `bom.beforeTax`, `bom.total` | Computed at save (`recomputeBomTotals` is called again inside the save, 4004 / 4208) from the current DB rates plus dialog state |
| `discount_pct` | `bom.manualPct`, clamped from `m._bom.manualPct` | Dialog state. Admin input only. Edit seeds it with the stored value. |
| `group_discount_pct` | `bom.groupPct`, clamped from `m._bom.groupPct` | Dialog state, read from `group_discounts` when the group was set (new booking), or the stored snapshot (edit), or 0 after Revoke, or the current standing rate after Apply |
| `group_org` | `#bk-group` / `#bke-group` select value | Dialog field (not `m._bom.groupOrg`) |
| `tier_id`, `tier_overhead_pct` | `DB.resolveOverheadForOrg(m._bom.groupOrg)`: tier id and percent, or null/null for the legacy fallback | DB at save |
| overhead percent (not stored unless a tier applies) | tier `overhead_pct`, or config `overhead_internal + overhead_external` | DB at save |
| tax | config `tax_pct` (not stored as a percent) | DB at save |
| `category_staff_pct` | `DB.categoryPolicy(category).staff_pct`: raw, unclamped above 100; follows `'assisted session'` if `follow_assisted` | DB at save |
| `meeting_instruments.line_cost` | `line.line` | Computed. `instruments.cost` (or the `instrument_tier_rates` override for the resolved tier) read at save. |
| `meeting_instruments.amount` | `line.amount \|\| 0` = raw `m._bom.instrAmounts[id]` (unclamped) | Dialog state |
| `meeting_staff.start_time`, `end_time` | raw `m._bom.staffWindows[id].start/end` or `''` | Dialog state |
| `meeting_staff.line_cost` | `line.line`, from `people.rate` read at save and the category factor | Computed |

### On edit

- **No priced input changed** (start, end, manual %, group %, group org, category, instrument set and amounts, staff set and windows) → the total is a **frozen snapshot**. `subtotal`, `total_before_tax`, `total_cost`, `tier_id`, `tier_overhead_pct`, `category_staff_pct` and every line row are written back unchanged, even if rates, tax, tiers or category policies changed elsewhere. Changing only the **date**, project, grant, title, note, tags or attendees keeps the freeze. PROBED: a rate change to 300 plus a date move kept $200.
- **Any priced input changed** → the **whole booking is repriced at current rates**: every instrument cost and tier override, staff rate, tier and overhead, tax and category policy. This applies to all lines, not only the one that changed.
  - The group percent stays at the booking's **stored** snapshot unless the group or project changed, or Revoke or Apply was used.
  - The manual percent stays at the stored value unless an admin typed in the input.
  - So a repriced booking mixes a historical discount percent with current rates. PROBED: extending 09–10 to 09–12 at the new rate gave $900.
- Cancelled bookings follow the same freeze and reprice rule, but with no validation (§3).

### A new booking's group discount when nobody with admin rights touches it

1. On open, `applyProjectDrivenGroup` takes the preselected project (from `ctx.project`, or none) and reads its PI's `people.organization`. If there is no project, no PI or no org, the group is `''` and the percent is **0**.
2. Otherwise `m._bom.groupPct = DB.getGroupDiscount(org)`: the lab's current standing `group_discounts.percent`, or 0 if it has none.
3. Any change to the Project select, or to the Group select, re-runs this with the new org's current standing percent.

Any user, admin or not, can pick **any** Group/Lab from the select and so get that lab's discount and tier. Nothing ties the billed group to the attendees or to the project. The percent is not re-read at save, so a standing-rate change made in another tab between opening and saving is missed (INFERRED).

Recurring bookings: one `bom` is shared by every occurrence (4005-4012).

---

## 5. Open questions, contradictions and likely bugs

1. **CLAUDE.md says the cancellation billing rule is fixed. The code makes it configurable.** CLAUDE.md says "Before the start time → … retained = 0" and "Without Admin Mode the charge stands". The code reads `cancel_before_start_charge` (default 0) and `cancel_after_start_charge` (default 1) at app.js:4350-4351. PROBED: with after-start set to 0, a non-admin past cancel gave `retained=0`. The admin three-way dialog ignores both settings.
2. **Archived projects are offered on every booking form** (app.js:3820, 4040) and accepted by the save. The project page's "Add Booking" button renders with no archived check (views.js:638; the wrapper was UNVERIFIED). This contradicts the spirit of "selectable = not retired OR already selected here". Decide whether a command should reject a new booking on an archived project.
3. **Retired, non-staff and nonexistent ids are only a form concern.**
   - The save accepts retired people and instruments, and bills non-staff people at their `rate`.
   - Nonexistent owner and project ids throw a foreign key error.
   - Nonexistent instrument and staff ids are dropped silently, and a dropped staff id still satisfies `requires_staff`.
   - Nonexistent grant ids are stored.

   The command layer must implement "selectable = not retired OR already on this booking" itself.
4. **The group is split between the select and `m._bom`.** `group_org` is written from the select, while the discount and tier come from `m._bom.groupOrg` and `m._bom.groupPct`. In the UI they stay in step through change listeners, with one exception.
   - INFERRED: on **edit**, if the stored `group_org` is no longer in `orgNames()`, `groupSelectField` has no option for it, so `restoreGroupState` sets `value` to a non-existent option and the select reads `''`.
   - On a notes-only save, `groupOrg '' ≠ stored` → `pricedChanged` → the booking is repriced at current rates and `group_org` is blanked, while the stored group percent is still applied.
   - This needs a browser check.
5. **Edit dialog's Manual Discount input always shows 0.** It is `value="0"` at 3284 and never populated, while `m._bom.manualPct` holds the stored percent. An admin who sees 0 and "re-types 0" silently removes the discount and reprices. TRACED.
6. **Editing a cancelled booking skips all validation (4178) yet can still reprice it.** A cancelled booking with its charge kept can have its `total_cost` changed, or zeroed by inverting the times, with `billing_retained` untouched. PROBED. Reinstate then refuses the inverted window, but the money has already changed.
7. **"Apply to Future Too" writes Settings immediately** (`DB.setGroupDiscount(org,0)`, 3390), before the booking is saved and even if it never is. Neither Revoke nor Apply re-checks Admin Mode.
8. **Cancel is a toggle.** `cancelBooking` on a cancelled booking reinstates it (4328). That isn't safe to repeat, which matters for an AI caller that retries.
9. **Recurring cap message is wrong.** `computeRecurringDates` stops at 53 dates (3895), so the toast always says "53 bookings" whatever the real count. A malformed start date rolls over into valid later dates (PROBED).
10. **`category_staff_pct` snapshot can disagree with what was billed.** `categoryPolicy` does not cap `staff_pct` at 100, and `computeBookingBOM` caps the factor at 1.0, so 150 is stored while 100% is billed (PROBED). Settings rejects values over 100, but the raw column can still hold one (for example from a restored backup — INFERRED).
11. **A retired pricing tier still prices new bookings.** `getTierForOrg` ignores `pricing_tiers.is_retired` (db.js:2111). Intended or not?
12. **`meeting_instruments.amount` stores the raw value**: negative amounts, or amounts on time-billed instruments (PROBED). Exports and reports that show `amount` would display -5 (UNVERIFIED).
13. **Missing end time bypasses every constraint** (duration, gap, notice, overlap), while instrument time bills $0 and a staff window still bills (PROBED). Is a booking with no end time legitimate for an instrument?
14. **Time format is trusted.** Unpadded `9:00` defeats the lexical overlap SQL and produced a real double booking (PROBED). `25:00` is accepted. A command must normalise to zero-padded `HH:MM` and validate the range.
15. **Create and edit disagree:**
   - title message (`Booking title required` vs `Title required`);
   - the date field gets an `is-invalid` marker only on create;
   - edit has three exemptions create doesn't (`skipNotice`, the legacy `requires_staff` exemption, the status-confirm skip);
   - create re-offers the live group discount, edit restores the stored one.
16. **The live advisory and the save disagree on a blank date.** `renderBookingConflicts` treats a blank new-booking date as today (3620), but the save rejects it (3927). This is cosmetic.
17. **Tag vocab writes happen after the transaction commits** (4030, 4260). A failure there leaves the booking saved without its vocab entries. The tag picker dedupes case-insensitively, but the save dedupes by exact match (`a, A` survives, PROBED).
18. **"Group/Lab is mandatory" is not true of the save.** The owner picker lock is cosmetic: "Show all labs" escapes it, and the save accepts `group_org=''`.
19. **The grant on a booking is unconstrained.** It isn't checked against the project, attendees or `grant_users`, and has no foreign key. CLAUDE.md doesn't promise otherwise; cma-lessons records the same gap for "Allowed Users".
20. **A person registered from the booking dialog is never added to the staff picker**, even when ticked as Facility Staff, and the new item carries no `org` field.
21. **Notes need a real `DOMParser`.** `UI.sanitizeHtml` throws under Node: the harness stub rejects any `<`. A headless command layer that sanitises notes can't be unit-tested on real HTML outside the browser group.
22. **No existence checks.** `bookingEditSave` on a missing id toasts success and writes nothing, and `cancelBooking` and `reinstateBooking` return silently. Commands should return "not found".
