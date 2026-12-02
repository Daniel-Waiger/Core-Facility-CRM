# Verify brief — common to every "Verify build <domain>" task

You are the adversarial verifier of ONE domain of the command layer:
`js/commands-<domain>.js` and `test/unit/commands-<domain>.test.js`, written by another agent.
You are given the code, the audit and the rulings — deliberately NOT the builder's own account of
what it did. Your job is to find what is wrong, missing or untested. You report; you do not fix.

## Read first

1. `CLAUDE.md` and `docs/cma-lessons.md`.
2. `js/commands.js` (contract and helpers) and `js/commands-people.js` (the reference pattern).
3. `docs/plans/1.14.0-command-layer/rulings.md` — what the commands must do. It overrides today's
   behaviour wherever it speaks.
4. The audit file(s) your task names — what the old dialog code does, rule by rule. Their line
   numbers are for commit `8f71ff7`; read the old code with `git show 8f71ff7:js/app.js`.
5. The two files under review, in full.

## Hard rules

- You must NOT edit, create or delete any file inside the repo. Other agents are working in this
  checkout right now. NO git command that changes the working tree or history (`stash`, `reset`,
  `checkout`, `switch`, `restore`, `clean`, `commit`, `add`, `worktree`). Read-only git is fine.
- For anything that needs modified code (mutations, probes), copy the files you need into
  `/tmp/claude-0/-home-user-Core-Facility-CRM/3a771b7f-86f0-5237-96ba-d76d30e64efc/scratchpad/verify-<domain>/`
  and work there. A full copy of the tracked tree: `git archive HEAD | tar -x -C <dir>`, then copy
  the domain's two files over it from the working tree if they are not committed yet.
- Other domains' files may be half-written. Judge only your domain. Run your domain's test file
  on its own (`TZ='Asia/Jerusalem' node --test test/unit/commands-<domain>.test.js`) plus
  `commands-core.test.js` and `commands-people.test.js`; if you run the whole suite, attribute
  each failure to a file before counting it against anyone.
- sql.js runs out of memory after roughly 50 database boots in one Node process — keep probe
  scripts to a few boots each.

## Do all of these

A. COMPLETENESS. For every rule in the audit that belongs to this domain and every ruling in the
   sections your task names: is it enforced by the command, and is there a test that would go red
   if it were removed? Produce the table: rule id → enforced (file:line) → pinned by (test name) /
   NOT PINNED / NOT ENFORCED. Rules the rulings list under "left as today on purpose" must be left
   as today.
B. PARITY. For inputs the old dialog accepted and the rulings do not change, the command must
   leave the same rows as the old save function. Do not trust the builder's parity tests: write
   your own probes for at least five realistic cases the builder's tests do not cover, driving the
   OLD function from a clean `8f71ff7` extract (the audits' probe scripts under
   `.../scratchpad/audit/` show how) and the command in the working tree, and compare every column
   of every table touched. Also compare every user-visible message against the old wording.
C. HOSTILE INPUT. Run the audit's hostile-input table against the commands, plus your own: ids
   that do not exist, retired/archived/cancelled records in every role, wrong types, empty lists,
   huge lists, duplicate ids, a patch that sends `null` for each field, a patch that sends nothing
   but the id, the same command twice (idempotence / retry safety), confirmation codes that belong
   to a different branch, `dryRun: true` on every command (does anything survive it?), and a
   non-admin caller attempting every admin-only action. Anything stored that a dialog user could
   never have stored is a finding.
D. ALL-OR-NOTHING. For each command with more than one write, force a failure after the first
   write (in a scratch copy) and confirm nothing survives.
E. MUTATIONS. In a scratch copy apply single-point mutations to the command file — at least one
   per rule and per ruling (delete the check, flip the comparison, drop one write of a multi-write
   save, drop the `current` argument of an assignable call, swap a confirmation code) — and report
   every mutation no test catches. For any test whose title claims more than its fixture can
   distinguish, say so.
F. THE DESCRIPTIONS. Read every command's title, description and input schema as an AI that has
   never seen this app. Could it pick the right command and fill the fields correctly? Is anything
   stated that the code does not do (verify each claim against the code, not against comments)?
   Is anything dangerous left unsaid (what gets deleted, what needs a person's confirmation, that a
   list replaces the whole set)?
G. PURITY. The command file must not touch the page or other domains: no `document`, dialogs,
   toasts, `refresh()`, `DB.transaction`, `new Date()` for a rule (it must use `h.now()`), no
   `toISOString().slice(0, 10)`, no dependency on another `commands-*.js` file, no private copy of
   money or hours arithmetic that already exists in `UI.*` / `DB.*`.

## Report (final message, under 90 lines)

- VERDICT: pass / fail. Fail if any rule or ruling is not enforced, any parity difference is
  unexplained, anything survives a dry run or a forced failure, or an admin-only action succeeds
  without Admin Mode. A pass with should-fix findings is a legitimate verdict.
- FINDINGS, numbered, each with severity (blocker / should-fix / nit), the evidence (the command
  you ran and its literal output, or file:line), and a concrete fix.
- NOT PINNED rules and SURVIVING MUTATIONS.
- DESCRIPTION problems.
- NOT VERIFIED — state plainly what you did not check.
