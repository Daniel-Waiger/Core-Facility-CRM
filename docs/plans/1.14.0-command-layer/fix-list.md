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

## Open — dialogs (js/app.js)

1. **The Edit Service Entry dialog shows quantity × rate, not the stored total, when it opens**
   (grant rewire review, finding 2). The stored total no longer moves on such an edit (fixed in
   the command), but a legacy row stored as 2 × 10 with total 999 still DISPLAYS 20. Fixed means:
   the dialog shows the stored total until quantity or rate is edited. Browser test: a legacy
   mismatched row shows and keeps its total through a description-only edit, and re-prices when
   quantity is changed.
1b. **Dialogs do not yet reflect rulings B17 and S4.** The commands refuse; the dialogs only show
   the refusal as a toast. Add a one-line hint where it helps: on Edit Booking for a booking that
   has started, and on Edit Service Entry, saying that lowering the charge (or moving a started
   booking forward) needs Admin Mode.
1c. **Add/Edit Person does not mark the email or mobile field** when the 'Possible Duplicate'
   question is about one of them, and the confirmation uses the generic dialog. Fine as is; noted.
1d. **Raw field names reach two toasts** (bookings rewire report): "manualDiscountPct must be at
   most 100", "repeatWeeks must be at least 1". Word them in the booking command's handler.
1e. **Where the booking price shown is a saved one** (a cancelled booking, or an edit that keeps
   its total), the breakdown shows only subtotal / before tax / total with dashes for the rest.
   Decide whether the saved lines should be shown too.
2. **A blank or malformed stored date is overwritten on an unrelated edit** (same review, finding
   3; same as the original app). The date input renders such a value as empty, and the dialog then
   sends "today" (service entries) or blank (outputs). Fixed means: `date` is omitted when the
   input is empty and its `defaultValue` was not a value the person cleared — i.e. when the stored
   date could not be shown. Applies to the service entry and output edit dialogs, and to any other
   edit dialog with a date input (check milestones, training, projects, bookings).
3. **Max-below-min marks only Max Duration** (instrument rewire review, nit). If the person fixes
   Min instead, Max keeps its red border. Clear both markers when either field is edited.

## Open — wording

4. **The Duplicate Name question quotes the name as typed**, not the existing record's name
   ("leica sp8 falcon" rather than "Leica SP8 FALCON"). Quote the existing record's spelling, so
   the person sees what they are about to duplicate. (`h.distinctName` in `js/commands.js`.)

## Open — documentation (task Z2)

5. `docs/manual/service-entries.html` (around lines 96 and 126) and `docs/manual/cancelling.html`
   (around line 153) say a service entry has no Admin Mode gate and always offers keep or waive.
   No longer true: only Admin Mode can waive.
6. `CLAUDE.md`: the cancellation section states fixed rules; the code reads two Settings values
   (`cancel_before_start_charge`, `cancel_after_start_charge`). It also says `DB.setRetired` is
   used for people and instruments only; grants and pricing tiers use it too. Add a section on the
   command layer (where rules live, `Commands.run` vs `Commands.runExternal`, how a dialog calls a
   command, how to add one).
7. `test/README.md`: the new unit and browser files, and the boot-once-per-file rule
   (`sharedCommands`).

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
- Without Admin Mode, the service-entry cancel confirmation shows "Keep Entry" as a neutral button
  and "Cancel Entry" as the primary one; the Admin Mode dialog shows "Keep Entry" in red.
