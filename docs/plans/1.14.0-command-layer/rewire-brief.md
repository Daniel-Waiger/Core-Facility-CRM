# Rewire brief — common to every "Rewire <domain> dialogs" task

The command files are built and independently reviewed. Your task is the other half: make ONE
domain's dialogs in `js/app.js` call the commands, and delete the copy of the rules that the
dialogs used to carry. After you, a rule for this domain exists in exactly one place.

Rewires run ONE AT A TIME, because every dialog lives in `js/app.js`. Nobody else is editing
`js/app.js` or `js/views.js` while you work; other agents may be editing other files.

## Read first

1. `CLAUDE.md` and `docs/cma-lessons.md` — especially "The trap that makes work look like it did
   nothing" and the lessons on verifying in a real browser.
2. `js/commands.js` — the header comment (the contract) and `makeHelpers`.
3. THE PATTERN, already done for People: in `js/app.js` read `runCommand` / `runCommandLoop`,
   `readPersonForm`, `markPersonField`, `pSave`, `pEditSave`, `retirePerson`, `restorePerson`; in
   `js/commands-people.js` the commands they call; and `test/browser/commands-people.spec.js`,
   the browser test that proves the dialog half. Compare with the old versions:
   `git show 8f71ff7:js/app.js`.
4. Your domain's command file and its unit test, and `docs/plans/1.14.0-command-layer/rulings.md`.
5. The notes your task gives you from the builder ("dialog rewire needs") and the reviewer.

## What a rewired dialog function looks like

- It reads its fields into a plain object, calls `await runCommand('<name>', input, opts)`, and on
  a result closes the dialog, toasts `res.message`, and refreshes — exactly the calls the old
  function made after its writes, in the same order, including any callback or navigation.
- `if (!res) return;` — runCommand already showed the refusal as a toast, or the person backed out
  of a confirmation; the dialog stays open.
- `opts.onError(error)` marks the offending input with `is-invalid` where the old code did
  (`error.field` is the command's field name; map it to the element).
- `opts.choose(choice)` answers a `choice` result with the dialog's existing multi-button dialog
  (resolve to one of `choice.options[].value`, or null if the person backed out).
- It contains NO validation, NO `DB.run`, NO `DB.transaction`, NO `UI.confirmModal` for something
  the command asks, and no rule of its own. What stays in the dialog: building the form, reading
  it, presentation (closing, toasts, refresh, focus), and anything the rulings say stays in the
  dialog.
- ids read from `data-id` / select values are strings: convert with `Number(...)`, and send `null`
  (never `NaN` or `''`) for "none". Numbers typed into inputs: `Number(value)`; decide blank → the
  command's meaning of "not given" per its schema.
- Command messages are plain text. `runCommand` escapes them for the confirmation dialog; a toast
  needs no escaping. Do not `esc()` them again.

## Sending fields: what the dialog shows is what it sends

A dialog sends every field it shows, as it always has — so a list (attendees, supervisors, owners)
is sent whole, and the commands' "already on this record" allowances keep a retired assignee that
the form still shows. Do NOT filter retired or archived records out of what an EDIT form shows
when they are the ones already assigned (CLAUDE.md, "History is preserved"): a record filtered out
of the form is removed from the record on save.

Where a command deliberately treats "not sent" differently from "sent unchanged" — your task's
notes say where — follow the notes exactly (for example: send a discount only when an admin typed
one; always send the PI).

## Form filtering stays, as courtesy

Pickers and selects keep offering only what the command will accept (not retired, staff only, the
list's values). That is no longer where the rule lives, but a person should not be offered a
choice that will be refused. Where the rulings added a refusal the form can prevent (a button that
would now always fail), hide or disable that control — your task's notes list them.

## Delete what moved

Remove from `js/app.js` every function, constant and block the command file marks
`// moved from app.js <name>` once nothing in `js/app.js` or `js/views.js` calls it; if something
still needs it for DISPLAY (a live advisory, a preview), make that caller use the matching
read-only command instead of keeping a second copy. Grep before deleting; `test/unit/wiring.test.js`
must stay green (every `data-act` has a handler and every handler an emitter).

## Tests

- Unit tests that reach the old private functions through `test/unit/helpers/app-harness.js`
  (`internals.*`, `fakeBookingModal`) keep working if the function names survive and still do the
  job; if a function you delete is exposed there, update the helper's expose list and move the
  tests that used it onto the command (they belong in `test/unit/commands-<domain>.test.js` or
  stay where they are, calling `Commands.run`). Never delete a rule's test: move it.
- The domain's PARITY tests compared the old dialog code with the command. Run the domain test
  file BEFORE you change anything and record that the parity group passed; after the rewire they
  would compare the command with itself, so delete the parity group (and its loader) in the same
  change. Say in your report how many parity tests passed before removal.
- Add `test/browser/commands-<domain>.spec.js`, modelled on `commands-people.spec.js`: for every
  dialog you rewired — open it from the real screen, submit an invalid form (toast text, field
  marked, dialog still open, nothing stored), submit a valid one (every field reaches the
  database, dialog closed, screen re-rendered, one `change_log` row with actor `ui`), walk every
  confirmation (title, body text escaped exactly once using a name containing `'` and `<b>`, which
  button is red, Cancel leaves everything, Confirm acts), and every behaviour the rulings changed.
  Fail the test on any `pageerror`.
- Suites, under `TZ='Asia/Jerusalem'`, glob not directory:
  `node --test 'test/unit/*.test.js'` must be fully green.
  `node --test 'test/browser/*.spec.js'` has exactly four known failures, all in
  `test/browser/tag-picker.spec.js` (timeout on `.modal #bk-tags`, pre-existing on untouched code
  — do not chase them unless your task is bookings and says so); everything else must pass,
  including your new spec. Playwright and Chromium are pre-installed (`require('playwright')`
  works; install nothing).

## Hard rules

- Edit only: `js/app.js`, `js/views.js` (only where your task names it), your domain's
  `test/unit/commands-<domain>.test.js`, `test/unit/helpers/app-harness.js` (expose list only),
  existing unit tests that drove functions you removed, and your new browser spec. Never
  `js/commands.js`, any `js/commands-*.js`, `js/db.js`, `js/ui.js`, `index.html`, `sw.js`,
  `CHANGELOG.md`. If a command does not give the dialog what it needs, stop and report the gap —
  do not work around it in `app.js` and do not edit the command.
- No git command that changes the working tree or history (`stash`, `reset`, `checkout`, `switch`,
  `restore`, `clean`, `commit`, `add`, `worktree`). Read-only git is fine. The orchestrator commits.
- No version bump. LF line endings. UI text rules from CLAUDE.md (Title Case for controls,
  sentence case for sentences) apply to any string you add.

## Report (final message, under 70 lines)

- Functions rewired (old → command), functions/constants deleted, anything kept and why.
- Every behaviour a dialog user will now see differently, with the ruling that causes it.
- Controls hidden/disabled because a ruling makes them always fail.
- Gaps: anything a command did not give you.
- Parity tests passed before removal (count); unit suite result line; browser suite result line;
  your new spec's result line.
- What you exercised in the browser yourself beyond the spec, and what you did NOT verify.
