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

## Open — dialogs (js/app.js), after the bookings rewire

1. **A description-only edit of a live service entry can change its stored total** (grant rewire
   review, finding 2; same as the original app). `readServiceEntryForm` always sends quantity and
   rate, so `serviceEntries.update` recomputes — a legacy row stored as 2 × 10 with total 999
   becomes 20. Fixed means: quantity and rate are sent only when the person changed them (compare
   each input with its `defaultValue`; a staff change that prefills the rate counts as a change),
   and the edit dialog shows the STORED total until one of them is edited. Browser test: a legacy
   mismatched row keeps its total through a description-only edit, and re-prices when quantity is
   changed.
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

- A booking that has started (or is cancelled with its charge kept) can have its DATE moved to a
  future day and then be cancelled as "not started", dropping the charge without Admin Mode.
- A live service entry's quantity can be edited to 0 by anyone and the entry then cancelled, which
  removes the charge without Admin Mode. (Editing a live entry's money is not admin-gated.)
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
