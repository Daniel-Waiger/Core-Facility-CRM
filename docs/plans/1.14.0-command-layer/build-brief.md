# Build brief — common to every "Build <domain>" task

You are building ONE domain of the command layer: `js/commands-<domain>.js` and
`test/unit/commands-<domain>.test.js`. The orchestrator (another session) built the core and the
People domain as the pattern to copy, will rewire the dialogs later, and commits your work.

## Read first, in this order

1. `CLAUDE.md` and `docs/cma-lessons.md` (repo rules; the lessons are about how runs here go wrong).
2. `js/commands.js` — the contract. Read the header comment and `makeHelpers` in full.
3. `js/commands-people.js` and `test/unit/commands-people.test.js` — the pattern. Copy its shape.
4. `docs/plans/1.14.0-command-layer/rulings.md` — what your commands must do. It overrides today's
   behaviour wherever it speaks. Sections 1 and 5 apply to everyone; your task names the others.
5. The audit file(s) your task names, in the same folder — what the code does today, rule by rule,
   with the verbatim messages. Line numbers in the audits are for commit `8f71ff7`; use
   `git show 8f71ff7:js/app.js` (read-only) to read the code they cite, because `js/app.js` in the
   working tree has moved since.

## Hard rules

- Edit ONLY the files your task names. In particular: never `js/app.js`, `js/views.js`,
  `js/db.js`, `js/ui.js`, `js/commands.js`, `js/commands-people.js`, `index.html`, `sw.js`,
  `CHANGELOG.md`, or any other domain's files. Your `js/commands-<domain>.js` already exists as an
  empty file that is wired into `index.html`, `sw.js` and the test helper.
- Other agents are working in this same checkout at the same time, on other files. So: NO git
  command that changes the working tree or history — no `stash`, `reset`, `checkout`, `switch`,
  `restore`, `clean`, `commit`, `add`, `worktree`. Read-only git (`git show`, `git diff`,
  `git log`, `git status`) is fine. If the tree looks wrong, report it; do not "clean up".
  To experiment with modified app code, copy what you need into your own folder under
  `/tmp/claude-0/-home-user-Core-Facility-CRM/3a771b7f-86f0-5237-96ba-d76d30e64efc/scratchpad/build-<domain>/`.
- No version bump anywhere. No new dependencies. LF line endings.
- If you need something `js/commands.js` does not offer, or a `DB.*` / `UI.*` function that does
  not exist, do NOT add it elsewhere and do NOT fork a private copy of shared logic (especially
  money or hours arithmetic — see CLAUDE.md, "Never fork a second copy"). Put what you need inside
  your own domain file if it is domain-specific; otherwise finish what you can and name the gap in
  your report.
- The old dialog code in `js/app.js` stays exactly as it is for now. Logic you need from it
  (for example a conflict check) is re-implemented in your command file, faithfully, and marked
  with a comment `// moved from app.js <functionName>` so the later rewire task knows which
  original to delete.

## What "done" means

1. Every operation your task lists exists as a command and follows the rulings.
2. `test/unit/commands-<domain>.test.js` exists, boots through `test/unit/helpers/commands.js`
   (`freshCommands()`), and has, at minimum, for each command: the success path with the stored
   rows asserted column by column; every refusal and every confirmation with its exact code and
   message; a test that a list edit keeps an already-assigned retired record and refuses a new
   one; a test that a dry run leaves nothing; and one test per ruling in your sections, named so
   that a failure reads as the rule ("a cancelled booking cannot have its times changed").
   Fixtures must contain two rows that differ only in the dimension the test pins.
3. PARITY TESTS wherever the old save function is reachable: `test/unit/helpers/app-harness.js`
   boots the real `js/app.js` and can expose its private functions (see `injectAppInternals`; you
   may NOT edit that helper — if a function you need is not exposed, build your own tiny loader
   inside your test file using the same technique, or compare against the documented behaviour in
   the audit instead and say so). For inputs both paths accept, the old save function driven by a
   fake dialog and your command must leave identical rows in every table they touch (ignore
   `change_log`, `created_at`/`updated_at`). Where a ruling deliberately changes behaviour, assert
   the NEW behaviour and say in the test name that it is a ruling.
4. Mutation check, done by you before reporting: in a scratch copy, break each rule you
   implemented (delete the check, flip the condition) and confirm at least one of your tests goes
   red. List any rule you could not get a test to pin.
5. `TZ='Asia/Jerusalem' node --test 'test/unit/*.test.js'` (pass the glob, never the directory):
   your new tests pass and you caused no new failure. At the time of writing the suite is
   422 / 422. Other agents are adding test files concurrently, so judge by "no failure in a file I
   own or because of a file I own", and say which failures you saw that were not yours.
6. `node --check` passes on every file you wrote.

## Report format (your final message, under 60 lines)

- Commands defined (name → one line).
- Rulings implemented, by id; and any ruling you could NOT implement, with why.
- Every place you chose behaviour the rulings and the audit did not settle — state the choice.
- Behaviour that differs from today's dialog for a dialog user (the later rewire must know).
- What the dialog rewire needs from the dialog side: for each command, which dialog state maps to
  which input field, and anything in `js/app.js` that will have to change to call it.
- Helper gaps (things you wanted from `js/commands.js`).
- Test count, the exact suite result line, surviving mutations, and anything you did not verify.
