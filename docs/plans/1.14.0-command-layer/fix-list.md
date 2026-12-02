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

## Open — second round (from the browser review of the project rewire; all three predate this work)

6. **Edit Project silently drops values it cannot show.** A stored priority outside Low / Medium /
   High becomes Low; a stored flag not on the chip list is removed; a grant id whose grant no
   longer exists becomes none; a malformed stored date becomes blank — all on an edit of an
   unrelated field, because the form has no option or chip for the stored value. The command would
   keep each of them. Fixed means: the Priority select carries the stored value as a selected
   option; unknown stored flags render as selected chips; a missing grant stays selected (labelled
   as missing); malformed dates follow item 2's rule. Browser test per case.
7. **Edit Milestone does the same**: a stored status outside the three becomes pending; a
   malformed due date becomes blank. Same fix (stored status as a selected option, in the edit
   form AND in the status picker; item 2's rule for the date).
8. **"New Person" inside Add Team Member, and "New Member" inside Edit Project, stack a second
   Edit Project dialog.** From Add Team Member it opens Edit Project with the new person
   preselected as PI — saving it changes the PI, which nobody asked for. From Edit Project it
   opens a second copy that loses what was typed, and the stale copy underneath can then be saved
   over it. Fixed means: from Add Team Member, registering a person returns to Add Team Member
   with that person selected; from Edit Project, the new person is added to and selected in the
   PI select of the SAME open form, keeping everything already typed. Browser tests for both.
9. **Today's Agenda keeps showing a milestone's old status** after the status picker opened on top
   of it changes it. Re-render the agenda's row (or the agenda) after the change.
10. **Double-clicking a team member's remove icon can remove the next member too**, because the
   rows shift up and there is no confirmation. Add a confirmation naming the person
   ("Remove X from this project's team?", confirmText "Remove"), asked by the command.

## Open — third round (from the browser review of the booking rewire, which passed; all predate this work)

11. **The cancellation rule can be changed without Admin Mode.** Settings → Cancellation Billing
    Rules is open to everyone, so "only Admin Mode can waive a charge that stands" can be undone by
    switching "after start" to "charge dropped" and then cancelling. Fixed means: saving those two
    settings needs Admin Mode — the card's controls are disabled with a one-line hint when it is
    off, and the save function refuses. (Consistent with the owner's rulings B13, B17 and S4.)
12. **The live clash advisory checks only the first date of a repeat.** It can say "No conflicts"
    and Save then refuses on occurrence 3. Fixed means: `bookings.conflicts` accepts the repeat
    fields and reports clashes for every occurrence (date-prefixed, as the save does), and the
    dialog passes them.
13. **An untouched plain-text note is rewritten on every save.** A note stored as plain text
    (`a < b & c`) comes back from the editor escaped and is stored escaped. Fixed means: the
    booking dialog sends `note` only when the person changed it in the editor.
14. **A kept (frozen) price shows dashes for every line.** Fixed means: `bookings.price` returns
    the saved line amounts whenever it returns a saved total (not only for a cancelled booking),
    and the dialog shows them.
15. **Times and staff-hours problems are not shown before Save** (a negative amount is). The
    breakdown should say what Save will refuse: have `bookings.price` return the list of problems
    it can see (partial times, a one-sided / reversed / outside staff window), without refusing,
    and show them under the breakdown.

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
