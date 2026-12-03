# Tests

Two groups, deliberately separate. The first needs nothing but Node; the second needs a browser.

```bash
node --test 'test/unit/*.test.js'    # fast checks — no install, no package.json
node --test 'test/browser/*.spec.js' # browser checks — needs Playwright (skips without it)
node --test                          # both, plus every helper file
```

**`node --test test/unit/` does not work.** Node 22 tries to *execute* a directory passed this
way rather than searching it, so pass the glob (or explicit filenames) as above.

There is no `package.json` and nothing to install, which is deliberate: the app itself is
zero-install and zero-build, and the tests keep that property. Node 22 or newer is the only
requirement for the first group.

## What the fast checks cover

| File | Guards |
|---|---|
| `money.test.js` | The billing calculator: how each `cost_unit` prices, the 1-hour staff floor, a blank staff window meaning the whole booking, the discount applying **only** to time-billed instrument cost, the subtotal → discount → overhead → tax order, and the 490 / 546.25 / 589.95 figures a seeded booking must reproduce |
| `training.test.js` | Issue #47 (Person Profile + Instrument Training): the migration (`people.mobile`/`campus`, `person_instrument_training`), the ref-counters (a training row counts for the trainee/instrument, never for a bare `trainer_id`), `retirePerson`/`retireInstrument` retiring rather than deleting a trained person/instrument (and `trainer_id` nulling on a real delete), the `ON DELETE CASCADE` this table relies on, `clearAllData()`, `DB.trainingActiveOn`'s date-boundary rule, `Reports.computeStewardshipRows`'s Trained Users column (distinct people, evaluated as of the range end), `Exports.exportActivityCertificate` and the Stewardship sheet/Notes wording, the Person Profile/Instruments/People screens, `removeTraining`, the demo seed, a source lint of the dispatcher wiring, and the 1.13 rename of the entry level from 'User' to 'Regular' (the fenced migrate() UPDATE extracted from db.js, its idempotency, and that it fires on a backup restore) |
| `instrument-profile.test.js` | The Instrument Profile: em-dash fallbacks, the Xh Ym duration string, the Assisted column, cancelled rows kept and marked, the note preview (tags stripped, clipped, no DOMParser needed), the 14-day upcoming window, and utilization tiles equal to `Reports.computeInstrumentRows` over the whole calendar month (the Reports This Month range), with the Distinct Users tile ignoring a cancelled booking's attendee |
| `dates.test.js` | Dates are local calendar days. Pins the bug behind issue #14: at a UTC+ offset, converting through UTC reports the *previous* day |
| `labels.test.js` | Display helpers that must never alter stored values — money, billing units, milestone statuses, retired names, escaping, and the link guard |
| `schema.test.js` | Database invariants: the `foreign_keys` pragma `db.export()` silently clears, every cascade, the `projects.pi_id` gap cascade cannot cover, retire/archive, cancellation billing, and the denormalized attendee string staying in step with its join table |
| `aggregation.test.js` | Reports agrees with the booking modal: cancelled bookings free the slot, waived charges stop counting, a blank staff window is the whole window, project-less bookings are not dropped |
| `commands-core.test.js` | The contract every command relies on (`js/commands.js`), using throwaway commands so a failure is the core's and not a domain's: the registry and its refusal of a schema keyword that is not enforced, closed objects, the input checker (real calendar days, zero-padded times), `run()` outcomes (ok / errors / confirm / choice, one yes per question, dry run rolled back, read-only enforced), `change_log` (one row per successful write command, a step run through `h.call` on its own line under its own record, every successful write logged even when it repeats the last input, newest 2,000 kept, input blanked on a permanent delete, including a person typed in as a new project's PI), `Commands.runExternal` believing an outside caller about nothing but its input and `dryRun` (a yes bound to the exact question that was read, so a record that changes while the person decides is asked again; one private copy of the input, and an approver that cannot alter what runs), and a source lint that no command file touches the page |
| `commands-legacy-rows.test.js` | "Sent" versus "changed" for every edit command: it plants an old row below today's rules with `DB.run` (a negative rate, an end before the start, an unlisted status, a blank type and title, a DOI or address in the wrong form, a deleted staff member or grant, an untouched PI held under another role), sends the stored values back with one unrelated change, and proves it saves and nothing else moves, then that the rule still refuses once the value it concerns changes. Its second half proves every refusal comes before any question, command by command (namesake plus a retired PI, a new PI whose type is not on the list, an archived project, a bad lab). The booking and instrument and training shapes live in their own domain files |
| `commands-outside-callers.test.js` | What an outside caller needs to be told truthfully: `null` meaning none for every optional date and time (service entry, output, booking times, staff windows, "repeat until", the lookups' filters) while a required date stays required; every cancel, delete, reinstate and restore reporting `data.outcome`; a custom field's name compared with `Commands.fold`; and the descriptions ("Required." only where the schema requires it, what `people.update` asks about and what `people.retire` does to a trainer, plural wording of the lookups' messages) |
| `commands-people.test.js` | People commands: validation, position list, retire-or-delete with its two confirmation codes and explicit child cleanup, restore, the rename refreshing booking attendee names, and the owner's rule that people are told apart by email and mobile (namesake and shared-contact questions) |
| `connector-server.test.js` | The assistant helper (`connector/server.js`) run as a real process: MCP over its stdin (initialize, tool list with `dryRun` on write tools only, the not-connected sentence), the local HTTP face (401 without or with a wrong code, a bad `Host` refused, CORS only with the code, a 2 MB cap), a call travelling to a stand-in tab and back, calls one at a time, the timeout (whose answer tells the assistant not to retry blindly) and cancel (a request on screen or one queued, a late answer turned away), progress notifications every so often for a call that carries a progress token and none otherwise, a port left as the extension's placeholder meaning the default, a second tab replacing the first, the pairing code never reaching the assistant, a challenge recognised without being kept (300 `/hello` calls cannot evict the tab's; an altered, made-up, foreign, expired or spent one is refused), no lockout (60 failed requests never turn a valid session away or lose its answer), a too-short or unfilled pairing code leaving the helper running with no port and every tool answering with the plain sentence, and a second call under a waiting request id being dropped without an answer |
| `connector-bundle.test.js` | The Claude Desktop extension file (`connector/dist/core-facility-connector.mcpb`): it is a readable ZIP (checked with a reader of its own and with `unzip` / `python3 -m zipfile` where present); its content equals the sources it is built from, byte for byte, so a changed helper, tool list, manifest or icon without a rebuild fails here; the manifest follows the published format (version 0.3, required fields, no field the schema rejects, a Node server started with `${__dirname}`, every setting it passes exists, the Pairing Code is a required sensitive string and the Port an optional number defaulting to 47821); the manifest, the helper and `APP_VERSION` are one version; and the unpacked bundle answers MCP from where it was unpacked (run `node connector/build-bundle.js` after changing the helper) |
| `assistant-docs.test.js` | The manual chapter "Using an AI Assistant" says what the app says: every status line quoted exactly from `js/bridge.js`, the Settings card's and the dialog's labels, the numbers it states (290 seconds, one second, 24 and 20 characters, port 47821), which commands need Admin Mode, none of the words CLAUDE.md bans from prose, an honest list of what is untested, every link and anchor resolving, and the manual's contents matching its pages and chapter numbers |
| `connector-tools.test.js` | `connector/tools.json` equals the live `Commands.list()`, so a command cannot ship without its tool (run `node connector/build-tools.js` after changing one) |
| `commands-bookings.test.js` | Booking commands: pricing (the 490 / 546.25 / 589.95 figures through `bookings.price`), clash and instrument-limit checks, create with repeats (all or nothing), edit (frozen price unless a priced input changed), cancel and reinstate, and one named test per ruling that changed today's behaviour: times go together, staff windows inside the booking, discounts and Admin Mode, a cancelled booking locked for money, a started booking's charge needing Admin Mode to undo; a booking stored in a shape 1.13.0 allowed (an instrument with no times, a start without an end, a negative amount, a staff window with one end) staying editable until the part it concerns changes, with a clash check only when the slot moves, and `bookings.price` saying `started`; and the answers the live dialog reads, so it can never disagree with Save: `bookings.price`'s `problems` (what a save would refuse about times and staff hours, each worded as create words it) and its saved lines on a kept price, and `bookings.conflicts` checking every date of a repeat, in the very sentence create refuses with (`repeatAdvisory` for a repeat that cannot be created). Its parity group against the old dialog code passed before the rewire and was then deleted |
| `commands-projects.test.js` | Project and milestone commands: create (with a new PI in the same step), edit, the PI kept in step with the team, archive-or-delete, duplicate (leaving retired people and instruments out), team and instrument links, milestone owners and instruments, namesake titles, project codes, an end date before the start, removing a team member or an instrument link asking first (the PI and a non-member refused before any question; an outside caller asked too), and values the Edit Project form cannot show (an off-list priority, status or flag, a grant no longer on record, a milestone status off its list) accepted back unchanged |
| `commands-instruments.test.js` | Instrument commands (cost, limits, a maximum below the minimum, a stored legacy status or negative figure surviving an edit, the supervisors checked before the namesake question, per-tier rates behind Admin Mode, retire-or-delete) and training commands (trainer is not the trainee, expiry not before the training day, a retired person or instrument not newly chosen, a record with no training day or an expiry before it staying editable until a date changes, `data.outcome`) |
| `commands-grants.test.js` | Grant commands (namesake names, retire-or-delete) and service entry commands (total worked out by the command, no negative amounts, cancel with keep or waive where only Admin Mode can waive, a cancelled entry's quantity and rate locked, lowering a charge needing Admin Mode, archived projects asking first) |
| `commands-outputs.test.js` | Custom field and research output commands: namesake keys, a DOI or URL that is not valid, a field the output's type does not use being stored blank, a note-only edit leaving a stored DOI alone, a linked file belonging to the same project |
| `commands-admin-gate.test.js` | Owner's ruling A1, Admin Mode as the permission level: every facility-side command is refused `admin-required` first, with nothing written and nothing asked, and every open command (bookings, work inside a project) still works without it; fails for a command in neither list, so a new command forces the choice; an outside caller never gets past the gate, and the wording of the Admin Mode decision |
| `commands-queries.test.js` | The read-only lookups (`people.find`, `instruments.schedule`, `bookings.list`, `projects.get`, `lists.get`, `changes.list` reporting a record kind under the word its filter takes, …): each fixture pair differs in one dimension (retired, cancelled, in range, staff), accent-aware matching, bounded lists, nothing written, and the project cost summary agreeing with `js/reports.js` |
| `cancellation.test.js` | Cancelling a booking through the real dialog function and the command: has it started, the keep-or-waive decision table, the Admin Mode choice, the Settings rules (`cancel_before_start_charge`, `cancel_after_start_charge`) |
| `conflicts.test.js`, `recurring.test.js` | The clash and instrument-limit rules, and the dates a repeating booking creates (across a month boundary and a daylight-saving change), both run through the real commands (`bookings.conflicts`, `bookings.create` as a dry run) |
| `delete-paths.test.js` | The explicit child cleanup every delete path keeps beside cascade, run through the real commands and dialog functions, and that retiring or archiving never touches a join table |
| `wiring.test.js` | Every `data-act` has a handler and every handler an emitter; every icon name resolves; no file reintroduces the UTC date bug; every file parses |
| `versions.test.js` | The cache-busting strings in `index.html`, `sw.js`, `js/consts.js` and `CHANGELOG.md` stay in step — a mismatch leaves the service worker unable to serve an asset. The number of `js/` files is read from the folder: `index.html` must load every one, with `commands.js` after `ui.js`, every `commands-*.js` before `views.js`, and `app.js` last |

## What they do **not** cover

They prove the maths and the rules. **They cannot tell you the app loads.** The screens are
built as template strings assembled at render time, so a mistake in one surfaces only when that
screen is actually visited. For any UI change, still open the app in a browser — or run the
browser group, which visits every screen and fails on a single JavaScript error.

## The browser checks

`isolation.spec.js` is the important one. It creates real records, fingerprints the stored
database, has a demo tab perform a forced clear-and-reseed, and requires the fingerprint to be
unchanged — the demo sandbox guarantee, asserted on bytes rather than behaviour.
`smoke.spec.js` renders every screen and fails on any JavaScript error; it is what caught the
sandbox opening blank. `sanitize.spec.js` covers the note sanitizer, which can only run in a real
browser because Node has no `DOMParser`. `output-type-fields.spec.js` opens the Add Output dialog
and checks that switching the type really hides and shows the fields in the rendered layout, since
a `[hidden]` attribute the stylesheet overrides would pass any source-text check.
`tag-picker.spec.js` opens the new-booking and edit-booking tag pickers and checks the dropdown
becomes visible on focus, typing and Enter selects/creates chips, removing a chip updates the
stored value, and an edit dialog seeds its chips from the booking's existing tags.

**One spec per domain proves the dialogs** that call the command layer. The rules are proven in
the matching unit file; these show what only a browser can: that each dialog hands its command the
right fields (and only the fields it is showing), that a refusal leaves the dialog open with the
field marked and nothing stored, that a confirmation appears with a name escaped exactly once and
the red button on Cancel for a destructive one, and that the screens re-render with what was saved.
Any `pageerror` fails the test it happened in.

| File | Dialogs |
|---|---|
| `commands-people.spec.js` | Add / Edit Person, retire and restore; also that navigating away from an open confirmation does not leave saving frozen |
| `assistant-connector.spec.js` | The assistant connector end to end with the real helper: the Settings card (off by default, wrong code, no helper, blocked), a lookup with no dialog, the approval dialog (text escaped once, Allow, Deny, Esc, click outside, navigating away), the danger dialog with the red button on Deny, a dry run, Admin Mode decisions and `admin` / `confirmed` / `actor` / `now` refused, one request at a time, the screen re-rendering, a read-only second tab, a request the helper gives up on, Generate Code and Copy next to the Pairing Code (24 look-alike-free characters, shown, nothing stored until saved, every character reachable), the dialog built from the records as they are when it opens (a person's own dialog in the way while the booking's price moves) and the dialog opening again, with a notice and the Allow delay, when what it showed would read differently at Allow, every invisible character marked as `[U+XXXX]` with the length stated, the stored total beside the new one and what a removal belongs to, the bordered value box in both themes, the guided tour held back like a dialog, a refused answer retried and the person told when a change was made but the assistant could not be told, and a listener with a wrong proof of the right length (or one character off) never connected or sent a stream |
| `commands-instruments.spec.js` | Add / Edit Instrument (a stored legacy status stays selectable), retire and restore, Add / Edit Training (a record with no training day, or an expiry before it, saves a note change with its dates left as stored; an upgrade check over every training record in the demo) |
| `commands-grants.spec.js` | Grants and Service Entries: Admin Mode alone waives a charge, a cancelled entry's quantity and rate are locked, archived projects and namesake grants ask first |
| `commands-outputs.spec.js` | Custom Fields and Research Outputs, including a PDF dropped on the card opening Add Output with the file attached |
| `commands-projects.spec.js` | New / Edit Project, duplicate, archive, team and instrument links, milestones; answering one question does not answer the next; remove-member and remove-instrument asking first (a double click removes at most one, never the row that moves up); a stored priority, flag, status, missing grant or milestone status surviving an unrelated edit; "New Person" in Add Team Member and "New Member" in Edit Project returning to the same open form with the person chosen; Today's Agenda re-rendering after a dialog on top of it saves; markup in a milestone status printed as text |
| `commands-bookings.spec.js` | New / Edit Booking (the live Cost & Time Breakdown shows the very total a save stores, lists time and staff-hour problems before Save, and shows saved line amounts on a kept price), the live clash advisory covering every date of a repeat and a repeat that cannot be created, an edit sending its note only when changed (a legacy plain-text note survives byte for byte), cancel and reinstate, a cancelled booking's form locked for money, markup in a category name printed as text in its removal question, "Apply to Future Too" refused without Admin Mode leaving the lab's discount and the dialog untouched, and an upgrade check that every booking in the demo opens in Edit Booking and saves a title change with nothing else moving, plus the "has started" hint coming from `bookings.price` |
| `admin-gate.spec.js` | Admin Mode on screen: the top-bar switch on every screen, every refused control disabled with its hint (found from the `ADMIN_ACTS` list in `js/app.js`, so one added without the gate fails), a booking and the work inside a project still working, a control switched back on from the page refused with a toast and nothing stored (a command, a Settings save, Restore Backup, Clear All Data), the dispatcher refusing every gated act fired from the page (a button with that `data-act`, clicked with Admin Mode off, opens nothing), Restore Backup refused when Admin Mode is switched off while the file is confirmed, the guided tour with Admin Mode off, and a brand-new empty app saying how to start (and a database holding only change history or tier rates not being cleared by Start with Clean Database without Admin Mode) |
| `settings-admin.spec.js` | Settings → Cancellation Billing Rules needing Admin Mode: the two selects and Save are disabled with a hint while it is off, toggling Admin Mode re-renders the card, a disabled control switched back on still cannot save (nothing stored, a message shown), and with Admin Mode on a change saves and the next cancellation follows it |

Playwright is not a dependency of this repo. The suites find it from a local or global install, or
from `PLAYWRIGHT_MODULE`; set `CHROMIUM_PATH` if a browser is present that Playwright did not
install itself. Without Playwright they **skip** rather than fail.

## Conventions

- Run under a UTC+ timezone. `TZ='Asia/Jerusalem' node --test 'test/unit/*.test.js'` is the
  meaningful configuration — this project's date bugs are invisible at UTC, which is exactly how
  issue #14 shipped. CI runs there permanently.
- A test name states the rule, so a failure reads as a sentence.
- Never weaken an assertion to make it pass. If behaviour and `CLAUDE.md` disagree, that is a
  finding: leave it failing and say so.
- **Boot the command layer once per file.** Every `DB.boot()` claims an sql.js (asm.js) heap that
  Node never gets back, and a process runs out of memory after roughly 50 of them. A test file
  that exercises commands calls `sharedCommands()` from `unit/helpers/commands.js` once, in
  `before`, and `reset()` in `beforeEach` (every table emptied, id counters rewound, the command
  files re-evaluated so a throwaway command defined by one test is gone for the next). `app_config`
  and `category_policies` are seeded at boot and are left alone, so a test that changes a rate, a
  policy or a cancellation rule must put it back itself. `freshCommands()` is one boot, for a file
  that needs only one. Never write a test that boots per case.
- When a ruling changes behaviour, name the test after it and assert the new behaviour; do not
  keep a parity test against code that no longer exists — it would compare a command with itself.
- The helpers under `unit/helpers/` load the app's browser IIFEs into Node against a minimal
  stub, and boot a real in-memory database via the app's own never-persisting mode. Nothing is
  mocked — tests run the shipped schema, the shipped migrations, and the shipped functions.
