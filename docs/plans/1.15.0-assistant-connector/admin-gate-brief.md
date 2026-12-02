# Brief — Admin Mode gates the facility side (owner's ruling A1)

## The ruling (facility owner, decided)

The app is local to one computer, with no accounts. Admin Mode is a safeguard switch today and will
become the permission level when users are managed later. So:

**Without Admin Mode a person can only**
- create, edit, cancel and reinstate bookings (within the existing charge rules), and
- work inside an existing project: edit its details and status, its milestones, team members,
  instrument links, custom fields, research outputs and files.

**Admin Mode is required for everything on the facility's side**
- People: add, edit, retire-or-delete, restore — including "register a new person" from inside the
  booking dialog, the New Project dialog, Add Team Member and Edit Project. (Consequence, accepted:
  without Admin Mode only people already registered can be added to a booking or a team.)
- Instruments (every field, including cost and the booking limits), instrument training records.
- A staff member's rate (it is part of the person record, so it follows people).
- Grants, service entries (create, edit, cancel, reinstate).
- Projects: create, archive-or-delete, restore, duplicate. (Editing an existing one is open.)
- Every Settings change: billing rates and tax, pricing tiers (add, edit, retire, restore),
  category billing, group discounts and lab tiers, cancellation rules (already gated), adding or
  hiding a list term ("Add New" in any dialog, and the Settings lists), renaming or removing a
  booking category, renaming or merging a lab, the grant display option.
- Restore Backup, Clear All Data, loading or resetting sample data.

**Open to everyone, unchanged:** every screen and report, every export, Export Backup, the theme,
the tour, turning Admin Mode on and off.

## Where the gate lives

1. **In the command**, with `h.admin('Only Admin Mode can <verb phrase>')` as the FIRST check of
   the handler, before any other refusal (so a person without Admin Mode is told that, not asked to
   fix a field first). This is what binds an outside caller too: the assistant connector always
   runs with Admin Mode off, so it gets exactly a normal user's reach.
   - Commands to gate: `people.create`, `people.update`, `people.retire`, `people.restore`;
     `instruments.create`, `instruments.update`, `instruments.retire`, `instruments.restore`;
     `training.create`, `training.update`, `training.delete`; `grants.*` (all four);
     `serviceEntries.*` (all four); `projects.create`, `projects.archive`, `projects.restore`,
     `projects.duplicate`.
   - NOT gated: `bookings.*`, `projects.update`, `projects.setStatus`, `projects.addMember`,
     `projects.removeMember`, `projects.addInstrument`, `projects.removeInstrument`,
     `milestones.*`, `customFields.*`, `outputs.*`, and every read-only lookup.
   - `projects.create` with an inline new PI runs `people.create` through `h.call`: the outer
     command is already admin-only, so this needs nothing extra — but check the message a person
     sees is the project one.
   - `h.admin` asks an outside caller a question ("Admin Mode Decision") when Admin Mode is on.
     Its wording says "billing change"; make it fit any admin-only change ("a change that needs
     Admin Mode"). Do not otherwise change `js/commands.js`.
   - Each command's description gains one plain sentence: "Needs Admin Mode."
2. **In `js/app.js` for what is not a command** (Settings saves, vocabulary "Add New", renames,
   backup restore, clear data, sample data, file… no — files stay open, they are project scope):
   each save function refuses first, with a toast in the same voice, exactly as
   `saveCancellationRules` does today. One small helper (`requireAdmin(what)`), not ten copies.
3. **On the screen:** every control that would now always be refused is disabled when Admin Mode is
   off, with a one-line hint or tooltip in sentence case ("Turn on Admin Mode to add people."), as
   the Cancellation Billing Rules card does. That covers: Add / Edit / Retire / Restore buttons on
   People, Instruments, Grants; Add Training / edit / remove on the Person Profile; New Project,
   Archive, Restore, Duplicate; service-entry buttons (Project Detail and Reports); the "New
   Person" / "New Member" / "Add New" buttons inside dialogs; every Settings card's inputs and Save;
   Restore Backup, Clear All Data, the sample-data buttons. Cards that are HIDDEN without Admin
   Mode today (group discounts) become visible-but-disabled, so a person can see what exists.
   Toggling Admin Mode re-renders the screen in the right state.

## Things that must keep working

- **First use.** A new, empty installation must not be a dead end. Admin Mode defaults to what it
  is today (off unless the person turned it on); so: the empty states and the startup dialog must
  say, where they offer "add your first …", that Admin Mode is needed and how to turn it on, and
  the refusal toast must always say where the switch is ("Turn on Admin Mode in Settings to …").
  Add an Admin Mode indicator-and-switch that is visible on every screen (in the sidebar footer or
  the top bar, wherever fits the existing layout), so the safeguard is one click away and its state
  is always visible. Title Case label "Admin Mode"; state shown in words, not colour alone.
- **The demo sandbox and the guided tour.** The tour opens the Add Instrument and New Booking
  dialogs; make sure nothing in the tour breaks or shows a refusal. If a tour step demonstrates an
  admin-only dialog, the tour may open it (opening a form is not a change).
- **The loading of demo/sample data at boot in the demo sandbox** is the app's own action, not a
  person's: it must not be refused.
- **Existing edit dialogs for open actions** (Edit Project, Edit Booking) contain "New Person" /
  "Add New" buttons: disabled with the hint, the rest of the dialog works.
- **`people.update` from a rename tool or from `projects.update`'s PI sync**: check nothing open
  now calls a gated command indirectly and starts failing (grep `h.call(` and every
  `Commands.run(`/`runCommand(` in `js/`).

## Tests

- Unit: for EVERY gated command, a test that it is refused `admin-required` without Admin Mode
  (and writes nothing), and that the refusal comes before any other (send an otherwise invalid
  input); for every command listed as NOT gated, a test that it still works without Admin Mode.
  One table-driven file, `test/unit/commands-admin-gate.test.js`, is the right shape — and it must
  fail if a command is added to `Commands.list()` without being placed in one of the two lists.
  The existing command tests call gated commands hundreds of times without Admin Mode: make them
  pass `admin: true` through each file's own `run` wrapper (one line per file), never by weakening
  an assertion. Tests that deliberately check a no-Admin-Mode rule (waive, B17, S4, P9…) must
  keep checking it WITHOUT Admin Mode where the command is open, and be re-thought where the
  command is now gated entirely (a service entry's "lowering needs Admin Mode" is now subsumed:
  keep a test that says so).
- Browser: the existing specs create people, instruments, grants and service entries through the
  dialogs: they need Admin Mode on (`setFlagScript('admin-mode', '1')` in the context) except
  where a test is about Admin Mode being off. Add `test/browser/admin-gate.spec.js`: with Admin
  Mode off every gated control is disabled and has its hint; a booking and an in-project edit
  (milestone, team member, custom field, output) still work; re-enabling a disabled control from
  the page and pressing it is refused with the toast and stores nothing (try one per kind: a
  command-backed one, a Settings save, Restore Backup / Clear All Data); with Admin Mode on each
  works; the visible Admin Mode switch toggles and the screen follows; a fresh empty app explains
  how to start.
- The assistant connector's spec (`test/browser/assistant-connector.spec.js`): a call to a gated
  command (`people.create`) is refused `admin-required` even with Admin Mode ON in the tab, with
  no approval dialog; a booking still goes through the approval dialog.
- Suites, under `TZ='Asia/Jerusalem'`, glob not directory, fully green:
  `node --test 'test/unit/*.test.js'` and `node --test 'test/browser/*.spec.js'`.
- Regenerate `connector/tools.json` (`node connector/build-tools.js`) — the descriptions changed.

## Docs (in the same task)

- `CLAUDE.md`: a short section "Admin Mode is the permission level" stating the split above, where
  the gate lives (commands first; `requireAdmin` for non-commands; controls disabled on screen),
  and the rule for new work: a new facility-side command starts with `h.admin`, and
  `commands-admin-gate.test.js` forces the choice. Correct sentences elsewhere that this makes
  wrong (grep "Admin Mode").
- `CHANGELOG.md`: a `## [Unreleased]` section above the newest release, Changed: one plain
  sentence per group. `README.md` and `docs/manual/` (settings-admin, people-labs, instruments,
  projects, service-entries, bookings, big-ideas / glossary where Admin Mode is defined): what a
  person can do with and without Admin Mode, written for facility managers (no developer words —
  see CLAUDE.md). Verify every sentence against the running app.
- No version bump (index.html, sw.js, js/consts.js stay).

## Hard rules

No git command that changes the working tree or history; the orchestrator commits. LF line
endings. UI text rules from CLAUDE.md. Playwright and Chromium are pre-installed; install nothing.

## Report (under 50 lines)

The final gated / open lists as built; every control disabled; anything you gated or left open
beyond this brief and why; anything that turned out to call a gated command indirectly; the two
suite result lines; what you did not verify.
