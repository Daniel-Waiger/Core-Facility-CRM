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
