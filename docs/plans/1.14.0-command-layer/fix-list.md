# Fix list — collected from the reviews, for the fix pass (task F1)

Each item says where it came from, what is wrong, and what "fixed" means. Items already fixed are
kept, struck through in spirit, so the list reads as a record.

## Done

- **Stuck saving after navigating away from an open confirmation** (browser reviews of the
  instrument and grant rewires). `UI.closeAllModals` removed a confirmation without settling it, so
  `runCommand`'s one-at-a-time guard never released. Fixed in `js/ui.js` (f7f1bf1) with a browser
  test in `commands-people.spec.js`.
- **An instrument stored with a maximum booking length below its minimum could not be edited**
  (instrument rewire review). The check now runs only when one of the two values changes (f7f1bf1).
- **Edit Instrument dropped a legacy status** (instrument rewire review). The select now keeps the
  stored value as an option.

- **Two ways to drop a charge without Admin Mode** (bookings review; grant rewire review). The
  owner decided both need Admin Mode: rulings B17 (moving a started booking forward, or lowering
  its total) and S4 (lowering a live service entry's charge). In the commands, with tests.
- **People are told apart by email and mobile, not by name** (owner's decision): ruling P9.
- **The four long-failing tag-picker browser tests** were a fault in the test, not the app: it
  clicked the centre of the first calendar cell, which on some dates holds a booking chip, so an
  Edit Booking dialog opened instead. Fixed during the bookings rewire.
- **Opening Edit Booking wiped stored per-unit amounts and staff hours** (found during the
  bookings rewire; present in the original app): an unchanged save then re-priced the booking.
  Fixed during the rewire.
- **A service entry's total moved on a description-only edit** — fixed in the command: the total
  is recomputed only when quantity or rate actually changes. (The dialog still SHOWS a recomputed
  total on open: item 1 below.)

### Fixed in the fix passes

- **1** Edit Service Entry shows the stored total until quantity or rate changes — first fix pass (976d498).
- **1b** Edit Booking and Edit Service Entry carry the Admin Mode hint for B17 / S4 — first fix pass (976d498).
- **1c** Add/Edit Person does not mark the email or mobile field for the namesake question — left as it is, fine as noted.
- **1d** The raw field names in the two booking toasts are reworded in the command — first fix pass (976d498).
- **1e** The saved lines of a kept price are shown — done in the third round as item 14 (334ec17).
- **2** A blank or malformed stored date is no longer overwritten on an unrelated edit (`dateStored` / `putDate`) — first fix pass (976d498).
- **3** Max-below-min markers clear when either field is edited — first fix pass (976d498).
- **4** The Duplicate Name question quotes the existing record's spelling — first fix pass (976d498).
- **6** Edit Project keeps an off-list priority, an unknown flag, a missing grant and an off-list status — second round (2f6c032).
- **7** Edit Milestone and its status picker keep an off-list status — second round (2f6c032).
- **8** "New Person" in Add Team Member returns to it with the person chosen; "New Member" in Edit Project adds to the same open form — second round (2f6c032).
- **9** Today's Agenda re-renders after a change made from a dialog on top of it — second round (2f6c032).
- **10** Removing a team member (and an instrument link) asks first, asked by the command — second round (2f6c032).
- **11** Changing the cancellation rules needs Admin Mode (controls disabled with a hint, the save refuses) — third round (334ec17).
- **12** The live clash advisory checks every date of a repeat — third round (334ec17).
- **13** An untouched booking note is no longer rewritten on save — third round (334ec17).
- **14** A kept price shows its saved line amounts — third round (334ec17).
- **15** Time and staff-hour problems are listed under the breakdown before Save — third round (334ec17).
- **5, 6 (the CLAUDE.md part) and 7 of the documentation list** — covered by the documentation passes, including the one after the second and third rounds.

### Final review

Two independent reviewers tested the documentation against the running code, and four code commits
followed the last documentation pass.

- **An outside caller's approval is bound to the exact question** (code, title and message), and
  `runExternal` takes one private copy of the input — 6552892.
- **A step run through `h.call` is logged on its own line under its own record**, and the outer
  command returns `logInput`, so what was typed about a new PI is blanked when that person is
  deleted for good (it was not, before) — 6552892.
- **An exact repeat of the latest line for the same record is not logged again** — c0d8c1e,
  then WITHDRAWN after the review of the late fixes: the same input can be a different change
  (re-applying a discount after the lab's rate moved; a regenerated project code; a blank date
  meaning today), so the skip could hide a real change. Every successful write is logged.
- **Review of the late fixes** (ship after fixes, no blocker) — fixed in the commit after 6479d11:
  a booking in an older shape is checked against the time and amount rules whenever it is
  re-priced, not only when its times, instruments or staff change; a booking whose stored day is
  written with slashes counts as started; an old service entry's blank quantity and rate stay
  blank; an old research output with no type keeps it blank through an edit.
- **Hints outside a field are styled** (`.hint` in `css/app.css`) — c0d8c1e. The Duplicate Project
  question's button says "Duplicate" — 5bd2de9.
- **`changes.list` reports a record kind under the word its filter takes**; the project-flags list
  is enforced; an already-cancelled refusal says how to change the billing — 6552892.
- **A rule fires when a value changes, not when it is merely sent** (5bd2de9): bookings
  (`changedParts`; the clash check only when the slot moves; stored discounts written back unless a
  priced input changed), training records, service entries, outputs, people and instruments stay
  editable in a shape an older version allowed. An untouched Edit Project no longer rewrites the
  PI's team row.
- **Every refusal comes before any question** (`instruments.update` was reordered); for an outside
  caller `null` means "none" for every optional date and time, and every cancel, delete, reinstate
  and restore reports `data.outcome`; `bookings.price` returns `started`, which the Edit Booking
  hint uses (`bookingStartedForHint` is gone) — 5bd2de9.
- **Documentation corrected after the reviewers' findings:** a saved booking keeps its total on a
  plain re-save (only a change to times, instruments, staff, lab, category or a discount re-prices
  it) in `docs/manual/settings-admin.html` and its "Try it"; the Admin Mode claims on
  `docs/index.html` softened to what is guaranteed; `CLAUDE.md` no longer says every write is in a
  command, no longer names `bookingStartedForHint` or `findBookingConflicts` as existing, states the
  real change-log rule and the result shapes, and says how to add a seventh domain; the manual says
  where the locked-booking note sits, that older records stay editable, and what the change history
  keeps. The new unit files are `commands-legacy-rows.test.js` and `commands-outside-callers.test.js`.

## For the owner — left as today, by decision or pending one

These are not defects in this work. Each is a way the app behaves today that someone may want
changed; none is changed without a decision.

- Anyone can pick any lab as a booking's Group / Lab and so get that lab's discount and tier.
- A retired pricing tier still prices new bookings.
- A grant's Allowed Users list restricts nothing.
- There is no rule about who may be a trainer.
- Person Type "Facility Staff" and the staff tick box are independent; changing a staff rate is
  not admin-gated.
- Project status "Archived" (a label) and archiving a project (the flag) are separate things.
- Service entries cannot be deleted.
- A repeating booking is a set of independent bookings: there is no "edit all future ones".
- A milestone may be due before its project starts.
- Email addresses are not checked for shape.
- The other Settings billing cards (rates and tax, pricing tiers, category billing) can be changed
  without Admin Mode, and the group-discount card is hidden rather than refused when Admin Mode is
  off. Only the Cancellation Billing Rules card is gated.
- Today's Agenda lists cancelled bookings with no marker.
- "Apply to Future Too" on a booking's Revoke changes the lab's standing discount at once, even if
  the booking is then abandoned, and is not recorded in the change history.
- Without Admin Mode, the service-entry cancel confirmation shows "Keep Entry" as a neutral button
  and "Cancel Entry" as the primary one; the Admin Mode dialog shows "Keep Entry" in red.
- Moving a booking that has started, or a service entry that has a charge, to a different project or
  to none needs no Admin Mode: the charge is kept, but it leaves that project's costs.
- A stored booking time that is not zero-padded (`9:00`) cannot be shown by the time input, so the
  dialog sends it back blank; that counts as a change to the times.
- An untouched save still trims stray spaces and line breaks from stored text.
- The clash advisory can still warn about a clash on a slot the booking already holds and has not
  moved (Save does not refuse it, since the slot did not move).
- For the connector project, not this release: no undo, no "changed since" filter on the lookups,
  no size limits on what an outside caller may send, and no gate on an outside caller reading
  contact details.
