# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Core Facility Tracker: a project/CRM tracker for microscopy, bioimaging, and scientific
core facilities (projects, milestones, people, instruments, meetings), built as a **single-page,
100% client-side, static web app** — vanilla JS, hand-written CSS, no framework, no bundler,
no build step. It runs from `file://` or any static host and is a PWA (installable, offline-capable).

There is **no backend, no server, no accounts/auth**. All data lives in a SQLite database
(`sql.js`, compiled to asm.js) that runs entirely in the browser and is persisted to the
browser's IndexedDB. This has two direct consequences for any feature work:
- Nothing can be "sent" anywhere (email, sync, notifications) without either a real backend/API
  key (a major, explicitly-avoided architecture change) or handing off to something already on
  the user's device — e.g. the meeting "Email Attendees" feature opens a `mailto:` link/modal
  rather than sending mail itself, because there is nothing else it *can* do.
- Data is per-browser, per-device. There is no multi-user or live collaboration; syncing between
  devices is a manual JSON export/import (Settings → Export/Restore Backup).

## Commands

There is no build step and no lint step, and `package.json` deliberately doesn't exist — the app
is zero-install by design. "Running" the app means serving the static files and opening it in a
browser:

```bash
python3 -m http.server 8000   # from the repo root
# then open http://localhost:8000/index.html
```

(Opening `index.html` directly via `file://` also works on desktop, but a local server avoids
storage restrictions on some browsers/tablets — see README's "Running on Tablets" section.)

There **is** a test suite, and it keeps the zero-install property: Node's built-in runner needs
nothing installed.

```bash
TZ='Asia/Jerusalem' node --test 'test/unit/*.test.js'      # fast; no install of any kind
TZ='Asia/Jerusalem' node --test 'test/browser/*.spec.js'   # needs Playwright; skips without it
```

Pass the glob, not the directory — `node --test test/unit/` tries to *execute* the directory in
Node 22 rather than searching it. Run under a UTC+ timezone: this app's date bugs are invisible at
UTC, which is exactly how issue #14 shipped. CI runs both jobs at `Asia/Jerusalem`.

`test/README.md` lists what each file guards. In short, the unit group covers the command layer
(the core contract in `commands-core.test.js`, then one file per domain), the billing
calculator (including the 490 / 546.25 / 589.95 figures a seeded booking must reproduce), the
local-calendar-day date rules, the database invariants described under "Cascading deletes" and
"History is preserved" below, the Reports aggregations agreeing with the booking modal, and the
`data-act`/icon/version wiring this app is assembled from. The browser group covers the demo
sandbox isolation guarantee, every screen rendering without a JavaScript error, Settings'
Admin Mode gating the facility's side (`admin-gate.spec.js`, `settings-admin.spec.js`), the note
sanitizer (which needs a real `DOMParser`, so it cannot run under Node), and one spec per domain
proving that each dialog hands its command the right fields and shows what it answers (see "The
command layer" below). The browser group is fully green: the four tag-picker failures that
lingered through 1.13 were a fault in the test (it clicked the middle of a calendar cell, which on
some days holds a booking chip, so Edit Booking opened instead of New Booking), not in the app.

**What the suite does not do is prove the app loads.** The screens are template strings assembled
at render time, so a mistake in one surfaces only when that screen is visited. `node --check
js/<file>.js` remains a cheap syntax check, and neither it nor the unit tests substitute for
loading the app and exercising the change — for any UI work, run the browser group or open it
yourself. When adding a rule that matters (a money rule, a date rule, a delete path), add the
test with it: several of the invariants documented in this file are now executable, and the ones
that are stay true.

## Architecture

### Module layout (plain `<script>` tags, load order matters)

Each `js/*.js` file is an IIFE that attaches one namespace to `window`, loaded in this order
by `index.html`: `consts.js` (`window.CONST`, `window.APP_VERSION`, `window.IS_DEMO`) →
`db.js` (`DB`) → `ui.js` (`UI`) → `commands.js` (`Commands`) → `commands-<domain>.js` (each adds
commands to `Commands` and exports nothing of its own) → `bridge.js` (`Bridge`, the assistant connector's half in the tab) → `sync.js` (`Sync`, Device Sync, see its section) → `sync-folder.js` and `sync-gdrive.js` (each registers one adapter with `Sync`, attaches nothing of its own) → `views.js` (`Views`) → `reports.js`
(`Reports`) → `exports.js` (`Exports`) → `app.js` (`App`, boots last). The domain files may
use `DB`, `UI` and `Commands` but never each other and never `views.js`/`app.js`: one that needs
what another has stops and moves the shared piece into `commands.js` (see "The command layer").
Later files freely call into earlier ones' globals (e.g. `app.js` calls `DB.run`, `UI.toast`,
`Views.*`); there is no module system, so a file can only use what's already loaded before it.

- `js/db.js` — the SQL schema (a single `CREATE TABLE` string), sql.js engine init,
  IndexedDB persistence + debounced autosave, migrations, the seed/demo dataset, backup/restore.
  `DB.transaction` (a real change, committed) and `DB.preview` (the same code, always rolled back —
  what dry runs and read-only lookups use).
- `js/commands.js` and `js/commands-<domain>.js` — every rule and every write for people,
  bookings, projects, milestones, instruments, training, grants, service entries, custom fields
  and research outputs. `commands-people`, `-bookings`, `-projects` (projects and milestones),
  `-instruments` (instruments and training), `-grants` (grants and service entries), `-outputs`
  (custom fields and research outputs), `-lists` (adding a term to a managed list: `lists.add`, 1.18.0) and `-queries` (read-only lookups). They touch no page.
- `js/app.js` — routing, the central action dispatcher, and the dialogs: each reads its fields,
  calls a command through `runCommand`, and shows what comes back (by far the largest file;
  organized into commented sections per entity — Projects, Milestones, People, Instruments,
  Bookings/Meetings, etc.). It no longer holds the rules.
- `js/views.js` — pure(ish) HTML-string renderers per screen (Dashboard, Projects, Project
  Detail, People, Instruments, Calendar, Settings).
- `js/reports.js` — the Reports & Utilization screen and every aggregation behind it. Its
  compute functions are exported so `exports.js` builds its sheets from the same numbers the
  screen renders — see "Reports: aggregation lives in one place" below.
- `js/ui.js` — toasts, the modal system, theme switching, the centralized SVG icon set
  (`ICONS` map + `icon(name)`/`ic(name)` helper), the guided-tour engine, clipboard helper.
- `js/bridge.js` (`Bridge`) and `connector/server.js` — the assistant connector (off until the person
  turns it on in Settings). The helper is a dependency-free Node program an AI assistant talks to over
  MCP; the bridge is the tab's half. Neither holds a rule or a write: every request ends in
  `Commands.runExternal`, with `admin` true only while the person has switched on "Let the Assistant
  Request Admin Changes" AND Admin Mode is on in the tab (owner's ruling A2, decided per request by the
  bridge from the app's own storage and again at Allow), and every change, with or without Admin Mode,
  waits for an Allow in the approval dialog. Rules that keep it safe, each with a test (`test/unit/connector-server.test.js`,
  `test/browser/assistant-connector.spec.js`): the helper must prove it knows the pairing code
  (HMAC challenge–response, `connector/README.md`) before the tab sends anything derived from it, and
  the code itself is never sent; the session token travels in a header and dies with its stream;
  the dialog shows every value whole (in a bordered, tinted, scrollable box, with its length;
  every `\p{Cf}` / default-ignorable / control character is replaced by `[U+XXXX]` — direction
  controls by their short names — and blank runs by a marker, and a value that holds a marker always
  shows its length) and, for an edit, what is stored now beside what will be (a booking's stored total
  beside the new one); a removal also names what the record belongs to; requests are
  handled one at a time with only a few allowed to wait. Anything from a request that reaches the
  page is escaped; none of it is HTML, a selector or a `data-act`.
- `js/exports.js` — XLSX (SheetJS)/DOCX (`docx`)/PDF (`jsPDF`) report generation. Each format
  is a separate code path; a new field on a record type needs updating in each one it should
  appear in — they are not driven from one shared field list.

### Action dispatch: `data-act` attributes, not per-element listeners

UI actions are wired declaratively: buttons/elements carry `data-act="some-action"` (plus
`data-id`, etc. as needed), and a single delegated click handler in `app.js` switches on
`el.dataset.act` to call the right function. To add a new button, add a `data-act` value in
the HTML string (`views.js` or an `app.js`-built modal) and a matching `case` in that switch —
there is no separate registration step. A `data-act` that saves or deletes a record does not
contain the rule: its handler reads the dialog and calls a command (next section).

### The command layer: rules live in commands, dialogs only ask

Since 1.14.0, **every rule that decides whether a change is allowed, and every database write
that carries it out, for people, bookings, projects, milestones, instruments, training, grants,
service entries, custom fields and research outputs, lives in a command** in
`js/commands-<domain>.js`; `app.js` only asks. Not everything is behind a command, and what is not
is neither checked by one nor written to `change_log`: the Settings cards (rates and tax, pricing
tiers, category billing, the two cancellation rules, group discounts, the Assistant Connection card's own settings), including
`DB.renameOrganization` and `DB.renameBookingCategory`, which rewrite `people.organization`,
`meetings.group_org` and `meetings.category` directly, "Apply to Future Too" (`DB.setGroupDiscount`)
and the Lab / Group and Department "Add New" saves (`listAddSave`, which still call `DB.addVocab`; the managed lists' "+ Add New" and the Settings Lists card go through `lists.add` since 1.18.0, and a list term can still not be removed or renamed from anywhere); and a project's files (`fSave`, `deleteFile`
and `importOutputFile` in `app.js`). A connector would have to leave those alone or give them
commands first. The reason is the assistant connector (1.15.0, see "Assistant connector"), whose
only way in is `Commands.runExternal`: it has to make the same changes under the same rules as the
dialogs, and that is only true if there is exactly one place each rule is written. The decisions behind the
rules, with the facility owner's marked, are in `docs/plans/1.14.0-command-layer/rulings.md` —
where it and an older comment disagree, it wins.

**Admin Mode is the permission level** (owner's ruling A1). Without Admin Mode a person can only
create, edit, cancel and reinstate bookings, and work inside an existing project: edit its details
and status, its milestones, team members, instrument links, custom fields, research outputs and
files. Everything on the facility's side needs it: people (including a staff member's rate),
instruments, training records, grants, service entries, creating / archiving / restoring /
duplicating a project, every Settings change (rates and tax, pricing tiers, category billing,
group discounts and lab tiers, cancellation rules, list terms, category and lab renames, the grant
display option, **the Assistant Connection card**), Restore Backup, Clear All Data and resetting the demo
sandbox. Every screen, report and export, Export Backup, the theme, the tour and the Admin Mode switch itself stay open.

**The Assistant Connection card is gated like every other Settings card** (1.16.1, ruling A1 addendum; it was
left open by 1.15.0 and 1.16.0). Needing Admin Mode, each in `ADMIN_ACTS` and each through `requireAdmin`, with its control
drawn disabled and the usual hint (`gate` / `gateField` in `views.js`, and one line on the card): `assistant-on` (turning the connection ON),
`assistant-save` (Save Connection Settings: the port and the pairing code), `assistant-code-generate`, `assistant-code-copy`, `assistant-contacts-on`
and `assistant-admin-on`; Show is checked in its own handler (`toggleAssistantCodeVisible`: hiding the code again never is). A code that was
shown stays shown when the card is drawn again only while Admin Mode is on. Always open: `assistant-off`, `assistant-contacts-off`,
`assistant-admin-off`, Hide and Deny and Turn Off. The check box is two acts, `assistant-on` and `assistant-off`, chosen when the card is drawn, so
a control switched back on from the page still reaches `requireAdmin`. **A connection that is on keeps working when Admin Mode is switched
off**: turning Admin Mode off is not a request to stop the assistant, and every change still waits for an Allow; a connection turned off for
sending hidden characters (three strikes) still comes back only through Admin Mode. The browser spec is `assistant-card-admin.spec.js`.
That every gated act of the card is in `ADMIN_ACTS` and its handler calls `requireAdmin` is a unit source check. There is no login, so this is a safeguard on one browser, not access control; it is the permission
level the app will use when users are managed later. It is held in three places, in this order:

1. **The command** — `h.admin('Only Admin Mode can <verb phrase>')` is the FIRST statement of the
   handler, before any other refusal, so a person without Admin Mode is told that and not asked to
   fix a field. This is what binds an outside caller: the assistant bridge runs with Admin Mode off
   unless the person has switched on "Let the Assistant Request Admin Changes" (ruling A2) and Admin
   Mode is on, so by default it gets exactly a normal user's reach, and when it does have Admin Mode
   `h.admin` puts each use of it to a person as an "Admin Mode Decision" (folded into the one
   approval dialog, which also says "This change needs Admin Mode."). Each gated command's description
   ends "Needs Admin Mode." The gated commands are `people.*`, `instruments.*`, `training.*`, `grants.*`,
   `serviceEntries.*`, `lists.add` and `projects.create|archive|restore|duplicate`; `bookings.*`,
   `projects.update|setStatus|addMember|removeMember|addInstrument|removeInstrument`,
   `milestones.*`, `customFields.*`, `outputs.*` and the read-only lookups are open.
   **A new facility-side command starts with `h.admin`**, and `test/unit/commands-admin-gate.test.js`
   forces the choice: it fails for any command in neither `ADMIN_COMMANDS`
   (`test/unit/helpers/commands.js`) nor `OPEN_COMMANDS` (that file), and checks both lists —
   gated ones refuse `admin-required` first with nothing written, open ones still work. The one
   read-only lookup that needs Admin Mode, `security.flags`, is on `ADMIN_LOOKUPS` in that test and is
   defined `internal: true`: `Commands.list({ assistant: true })`, and with it `connector/tools.json`,
   leaves it out, and `runExternal` answers it as an unknown command, by name too, whatever Admin Mode
   the assistant is granted (ruling A2 keeps it closed).
2. **`requireAdmin(what)` in `js/app.js`** for what is not a command (the Settings saves, "Add New"
   list terms, renames, backup restore, clearing data, Clear Flags, Keep in List on a one-off tag). One helper, one toast
   ("Turn on Admin Mode (the switch in the top bar) to …"). Every `data-act` that starts something
   gated is listed in `ADMIN_ACTS`, which `handleAct` consults first, so a control switched back on
   from the page still does nothing; the guided tour opens these dialogs by calling their
   functions directly, which is not a change and is not refused. The demo sandbox's own seeding at
   boot is the app's action, not a person's, and is not refused.
3. **The screen** — a control that would always be refused is drawn disabled with its reason as a
   tooltip (`Views.adminGate`, `data-admin-gate="<what>"`), cards that were hidden are
   visible-but-disabled, and the always-visible Admin Mode switch in the top bar (`paintAdminMode`)
   flips the state and redraws the screen. Admin Mode stays off by default, including on an empty
   installation, so the empty states and the welcome dialog say how to turn it on.

**Where does a new rule go?** In the command, never in the dialog. A rule that exists only
because a picker hides a record, a select offers certain values, or an input has `min="0"` is not
a rule: a caller that never sees the form can send what the form never would. A command enforces
everything the form prevents (ruling G1). The dialog may *also* hint (the Edit Booking dialog's
"needs Admin Mode" line), but the command is what refuses.

**Hidden characters (ruling H1) are cleaned in ONE place, the core, and the rule depends on WHO SENDS THE TEXT**
(1.16.1, the H1 addendum in `rulings.md`, a DEFAULT the owner can reverse). What follows is the STRICT rule, which is the assistant's
(`actor 'ai'`, every request through `runExternal`) and is unchanged. A PERSON at the app (`actor 'ui'`, `person` in `cleanHidden`,
`st.person` in `cleanDeep`, `ctx.actor === 'ui'` in `h.cleanText`) pastes ordinary text from Word, the web and chat apps, and the strict
position rules altered it and flagged the person, so for a person: **C1** a direction mark (U+200E, U+200F, U+061C) is kept wherever it
stands and never flagged (a run of the SAME mark in a row collapses silently to one, `collapseMarks`; a run of DIFFERENT marks is kept as it is,
up to four, because "LRM RLM" collapsed to the first changed which way the text read); **C2** a BALANCED pair of direction embedding or isolate
controls is KEPT, in place and unflagged (`keptPairs`; the first version dropped it, which changed how the text READS, because the app draws its text
left to right with no isolation: a wrapped phone number inside Hebrew displayed "4567 123 54 972+"). Exactly what is kept: an outermost pair, and
the pairs properly nested in it to a depth of TWO, matching in kind (U+202A/U+202B end with U+202C; U+2066-2068 end with U+2069) and in order,
spanning at most 64 characters with no line break and no override (U+202D/U+202E) among them, round at least one visible character. Anything else in
a structure (an unmatched or mismatched control, a third level, an override, a line break, a span over 64, a stray end) is replaced and flagged AS A
WHOLE. A pair round nothing or round spaces only is dropped silently. The edge rule (up to four controls at each end of a value, `dropEdges`) still
drops a pair that wraps the WHOLE value (its start at one edge and its end at the other); a pair with only one end at an edge, such as the Hebrew
sentence that ends with a wrapped phone number, is kept whole. **C3** kept where
it does its job (`keptForPerson`): the Arabic number sign before a digit, a joiner or non-joiner after a virama of the Indic scripts and a
joiner between two of their letters, a variation selector after a Han ideograph or a kana, a Mongolian free variation selector after a
Mongolian letter. Still replaced and flagged for a person: the characters that reorder text, an unmatched, nested-too-deep or long wrapper, hidden
tag characters, and a value of only invisible characters and spaces. **Identifier fields keep no direction character at all** (`identifierField` in the
core, one declared list by field path: a person's email, mobile, Work ID, ORCID iD and Other ID, the same five under `newPi`, a project's `code`, a grant's `number` and a research output's `doi` and `url`;
`commands-hidden-characters-identifiers.test.js` walks every schema so a new one is not missed): a mark inside "dana\u200F.levi@lab.org" is copied into
the address Email Attendees hands to the mail program, "054 123\u200F 4567 89" reads "054 12389 4567", "\u200F12 34" reads "34 12". For a person at the
app they are dropped silently wherever they stand; for the assistant they are replaced and flagged, the one
mark the strict rule keeps at each end of a value included. **Embedding, override and isolate controls:** an override INSIDE the value ("12<RLO>34" stores "12_34") is replaced and flagged for both; an embedding or isolate control inside the value is replaced and flagged for the assistant and dropped silently for a person ("12<LRI>34<PDI>56" stores "123456");
up to four such controls at either END of a value (the wrapper a copied value comes in, `dropEdges`) are removed WITHOUT a flag, for a person and the assistant alike (RLO + "1234" + PDF stores "1234"). A stored identifier that already holds one is left alone until it is changed (`restoreEchoes`),
and the places that HAND an identifier on strip hidden characters with `UI.withoutHidden`: Email Attendees, the project code copy button and every export (`idv` in `js/exports.js`: the People sheet, the Activity Certificate, a project report's PI and team email, every project code, a grant number, a DOI and a web address; the stored value is never changed; `exports-hidden-identifiers.test.js` scans every sheet and paragraph). In a booking's HTML note a pair is kept only inside one line of one paragraph: ANY tag between the two controls disqualifies the pair (the span check in `keptPairs` stops at the first `<` that starts a tag), and a pair must sit in one text node (the core's comment has the rule; a pair that wraps nothing or only spaces is dropped). Read this paragraph against `js/commands.js` once the round's command changes are merged: the sentences about the identifier list and the note come from the ruling, not from this file's own code.
**The stated cost:** a person at the app can now store a direction mark wherever it stands (outside an identifier) and a kept mark or pair can carry
a hidden bit; the assistant cannot, and the approval dialog shows each such character in its
request as a marker. `fold` and `foldLoose` are unchanged, so a kept mark or pair cannot make two names differ, and the contact hiding reads the text
through a normalised view that drops these characters, so a phone number wrapped in a kept pair still reads `[hidden]` (a test in
`commands-hidden-characters-pairs.test.js`). **C4: every `h.line` and
`h.clean` call in every `js/commands-<domain>.js` passes its field name** so a flag says which field held the characters (a source scan in
`commands-hidden-characters-people.test.js` fails for one that does not, and `commands-field-names.test.js` requires the literal to name a property the
same statement reads). **A stored text a dialog cannot hold** (`restoreFormEchoes`, actor `ui` only): the HTML parser turns a carriage return into a line
feed and a NUL or a lone surrogate into U+FFFD in the control an Edit dialog shows a stored text in, so an untouched control sends that back; a
top-level text field that arrives as exactly that form of the stored column of its own name is put back to the stored text. Only these three changes
count (a one-line box dropping a line break is a thing a person can do by deleting it). Everything below the next sentence describes the strict rule.

`Commands.run` and `runExternal`
clean every string anywhere in a command's input (any depth) before the handler sees it, for every
actor, so a domain file has no rule of its own about them and a new text field needs nothing. The rule is
"every `\p{Cf}`, `\p{Default_Ignorable_Code_Point}`, `\p{Cc}` and `\p{Co}` character, lone surrogate halves and
noncharacters (unassigned code points are NOT flagged), unless it is on a short allowlist, and the allowlist
is by POSITION": a run of the flagged ones becomes ONE `_` and is flagged. Kept only where they do a job
(`keptHere` in `commands.js`): ONE U+FE0E/FE0F straight after an emoji (a keycap digit, `#` or `*` needs U+20E3
after it), ONE ZWJ between two `Extended_Pictographic` code points (an emoji's own FE0F and a skin tone may
stand before it), ONE ZWNJ between two letters of a script that uses it (Arabic, Syriac, the Indic scripts,
Khmer, Myanmar, Sinhala; a combining mark such as a virama may stand before it), a direction mark
(U+200E/200F/061C) in exactly two kinds of place (`directionMarksKept`): one at the very start and one at the
very end of a value, and ONE (the first) in the stretch of non-letters between two letters that read in
DIFFERENT directions (Hebrew, Arabic, Syriac, Thaana, N'Ko, Samaritan, Mandaic, Adlam and Hanifi Rohingya right to
left; every other letter left to right), never beside another hidden character; in a booking's note, which is HTML
(`HTML_NOTE_COMMANDS`, the top-level `note` of every `bookings.*` command, and `h.cleanText(text, field, { html: true })`
for the sanitised result), a tag (`<` to `>`) and an entity (`&nbsp;`) are NOT text: their letters count as neither
direction and a mark inside one is never kept, so `<b> </b>` between two Hebrew words is not "a change of direction"
(the fourth review decoded a key from exactly that); no other field gets this, because there `<b>` is visible text; and the England, Scotland and Wales flag emoji whole. Everything else of these
classes, every other variation selector included, is flagged. That keeps what a kept character can carry small,
not at nothing (the third review found a mark was kept beside every space, about four bits a space): direction
marks give 2 bits at each end of a value and the mark's kind and place at each change of direction, so one-language
text carries 4 bits a value, and the worst case, a text that changes direction at nearly every letter, about 2 bits a
change (roughly 850 marks, 300 bytes, in 2,000 characters); the ZWNJ in Arabic-script and Indic words (one bit per letter pair) and the emoji
joiner and selector (one bit per emoji) are the larger residuals and were not tightened. Never write that a
kept character "can never carry a message". `REMOVED_SILENTLY` (soft hyphen, zero-width space, U+034F, a byte-order mark at the
very start or end, up to four direction embedding / override / isolate controls U+202A-202E and U+2066-2069 at each
end of a value — a chat app wraps a copied phone number or address in one — and a Word list bullet, a private-use
character U+F020-F0FF, at the start of a value, a line or a paragraph, `dropEdges` and `WORD_BULLET`) is dropped;
a value of ONLY invisible characters and spaces (a name that is only U+200F) is replaced and flagged so a name cannot look empty, and that question is asked AGAIN after the bullet, the wrappers and the silent characters have been dropped (`cleanHidden` checks the text that would be stored: `<bullet><RLM>` is a lone mark); `WORD_BULLET`'s "right after a `>`" case applies in a one-line field too, where it only drops a bullet that is never stored (so it carries nothing); a lookup whose query is only invisible becomes `""`, which every lookup treats as no query; a vertical tab or form feed is a space (`h.line`) or a line break (`h.clean`)
and U+2028/2029 go from a single-line field, all without a flag; the no-break spaces and Hebrew points are
untouched. The scan is a loop over the matches of one simple pattern (`SCAN`), so a ten-million-character
value is cleaned in time proportional to its length and cannot overflow the stack; input nested deeper than 32
levels is refused (`invalid-input`) before anything walks it, in `run` and `runExternal`, lookups included.
`Commands.fold` and `foldLoose` drop every `\p{Default_Ignorable_Code_Point}` and `\p{Cf}` character, so a hidden
one cannot make two names differ. Which comparison: a NAME (people, instruments, grants, project titles, a
custom field's key) uses `foldLoose` (`fold` without the `_`, whose question wording is neutral); an
IDENTIFIER (email, Work ID, Other ID, ORCID fallback, a project code) uses `fold`. A lab (`checkLab`) is looked up
by its exact spelling FIRST (`===`, hidden characters included, the booking's own stored spelling before the list),
then by `fold`, refusing as ambiguous when labs differing by more than capitals and accents match, and also when labs
differing only in capitals match but do not bill the same (a different group discount or pricing tier; the same
bill: the first), the booking's own stored lab always being that lab, then by `foldLoose` only when none matched;
the lab a booking already holds comes back untouched when the value is that stored text as the one-line box shows
it (`asLine`: a stored `BioLab ` is not turned into `BioLab`, another lab at another discount); a value that arrives exactly as an existing lab (the `groupOrg` and
`organization` fields only, `restoreKnownLabs`) is that lab picked again and is left as it arrived, so an old
lab with a hidden character stays choosable and nothing is flagged. An outside caller's size limits are applied
BEFORE the cleaner scans anything, to what ARRIVED (a test must use text that collapses when cleaned, such as 20,002
direction overrides, or it cannot tell the order apart). `recordExternalFlag` and the echo read `input.id` only for a command whose schema
has an `id` field. `Bridge.timing` is a frozen copy; tests shorten it through `Bridge.setTiming`, which exists only
when the page's harness set `window.__CFT_TEST_HOOKS__` before the scripts loaded (`TEST_HOOKS` in
`test/browser/helpers/browser.js`). The full sets and their reasons
are the comment in `commands.js` and ruling H1 in `rulings.md`; the DEFAULT choices there can be reversed by the owner.
**Order, and why it is sound:** the input is cleaned FIRST; whatever a handler then does either only
removes whitespace and line breaks (`h.line`, `h.clean`, trim) or builds new text (the booking note is
sanitised as HTML, which turns `&#x202E;` into a real override). The core covers both: `h.line` and
`h.clean` clean again a result holding a flagged character the value it came from did not, and
`h.cleanText(text, field)` cleans text a handler builds (the note goes through it); what they find joins
the same count, `hiddenCharacters` and flag. **A new transform that can add characters (decoding,
sanitising, normalising) must go through `h.cleanText`.** A lookup (a read-only command) is cleaned more
gently: direction controls and a byte-order mark are dropped, not replaced, so pasted right-to-left text
still finds the person.
The result carries `hiddenCharacters: { count, fields }` (also on a dry run and a refusal; a key the
command does not have is reported as `(unknown field)`, never as the caller's text) and a success adds one
sentence to `message`, which the dialogs' toast shows. The flag is ONE `security_flags` row per save
(its `field` lists the fields; no copy of the text, no `REFERENCES`, newest 500) written by `recordFlags` in
its OWN transaction AFTER the command's has ended, because a refusal rolls its writes back and a flag
written inside would go with them; a dry run and a lookup never write one through `run`/`runExternal`
(the bridge asks for the rows of the requests it counts, see "Assistant connector"), field names in a result and
a flag are cut at 60 code points, the change history's cut never leaves stray tag letters, and a confirmed save
run again is flagged once. A stored value that already holds such a character is untouched until changed:
an Edit dialog echoes every field back, so, for actor `ui` only, a top-level text field that arrives
exactly as ITS OWN column of the named record holds it, and an element of a top-level list (`tags[1]`,
`flags[0]`: the stored column split on commas holds that element exactly), is left as it arrived
(`restoreEchoes`; a field is compared with its own column, never any column, and the assistant never gets
it); that keeps "changed, not
sent" true for H1, and `commands-legacy-rows.test.js` plants such rows. A person at the app is only flagged
(there are no accounts to lock out); for the assistant see "Assistant connector".

**A person needs one of five identifiers (ruling P10).** Email, mobile, Work ID (`work_id`), ORCID iD
(`orcid`) and Other ID (`other_id`). `people.create` refuses none (`identifier-required`); `people.update`
refuses only an edit that REMOVES the last one of a person who had one, so a person saved with none stays
editable. An ORCID iD is stored as `0000-0000-0000-000X` (`Commands.normalizeOrcid`, in the core because
the people lookup searches by it too; it accepts dashes, spaces, an `ORCID:` label and the
`https://orcid.org/` address with a trailing slash, and `people.find` also finds any part of it, as the
People screen does) and is checked only when it changes, for a person at the app. For the assistant while contact details are hidden it is checked whenever the request SENDS one (`validate` in `commands-people.js`): "only when changed" would answer a dry run, with no Allow, ok to a guess that equals a stored value of an older malformed shape and `invalid-orcid` to a wrong guess (review of 1.16.0). An edit that does not mention the ORCID iD leaves it alone for everyone. The same Work ID, ORCID iD or
Other ID on another person asks `duplicate-contact` exactly as an email does (P9). A new place that shows
or reads a person's email or mobile must decide about the other three (the exports decided: the full
People sheet and the Activity Certificate carry them, a project report's team list does not).

**A new booking tag is a one-off tag without Admin Mode (ruling B18).** `planTags` / `applyTagPlan` in
`js/commands-bookings.js`. With Admin Mode a tag the list lacks joins it (`DB.addVocab`); without it, and
ALWAYS for the assistant, the tag stays on that booking and is a `vocab` row with `one_off = 1`
(`DB.addOneOffTag`): `DB.vocabList` and `DB.bookingTagCounts` leave it out, so no picker and not
`lists.get` offers it, and on another booking it becomes that booking's one-off tag again. Only a tag NEW
TO THAT BOOKING is decided about, so an edit that sends the stored tags back changes nothing. A one-off tag
no booking uses is removed (`DB.pruneOneOffTags`, after every save and delete); Settings' Booking Tags card
lists them under "One-Off Tags" and `keep-tag` (Admin Mode) promotes one. No other command adds a term to a
managed list, and `commands-one-off-tags.test.js` fails if one starts to.

**B18 addendum (1.18.0, owner's request 2026-12-09): the other managed lists are extended by `lists.add`, Admin Mode only; booking tags keep B18.**
`lists.add { name, value }` (`js/commands-lists.js`, `h.admin` first) takes exactly the lists that had "+ Add New" in a form: `Commands.addableLists()`
in `js/commands.js` is the ONE table (name as `lists.get` knows it, vocabulary category, Title Case label): project-status, funding, project-role,
modality, sample-type, person-position, cost-unit, booking-category, service-unit and output-type. Never a fixed list, the labs, the pricing tiers,
departments (free text; its "Add New" is `listAddSave`) or booking tags. The rules are the old button's, now in the command: `h.line`, empty is `required`,
"Other" is `invalid-value` (the escape, never storable, on every list), a term the list shows is `already-on-list` (compared with `foldLoose`, which
is accent-aware: only capitals, including those of accented letters, and hidden characters are ignored), and a built-in the facility hid
(`hidden_vocab_<CATEGORY>` in `app_config`) is un-hidden (`data.outcome` `restored`, the built-in's own spelling) instead of inserted
(`added`). The command file is the only one besides `commands-bookings.js` that writes the `vocab` table, never for BOOKING_TAG or a one-off tag
(`commands-one-off-tags.test.js` allows exactly those two files). The Settings "Lists" card (`listsCard` in `views.js`, `lists-add` in `ADMIN_ACTS`, `addListTerm`
in `app.js`) and the dialogs' `vocab-add` (`vocabSave`: a refusal leaves the add dialog open; `already-on-list` selects the existing term) call it through
`runCommand`; a new list that gains an "Add New" must be added to `addableLists` (the unit test compares each with `lists.get`). The approval dialog reads
`value` with `readListTerm` (Now: is it on the list; Will Be: the term as the list holds it), `name` is IDENTITY, and the changed `vocab` / `hidden_vocab_` rows are
covered by `coverageRules`. For D1 the assistant's copy is `{ list, outcome }` (`assistantFixed` names the list words; `outcome` `added` is a fixed word).
`DB.vocabList` leaves a custom MODALITY term out when it is `foldLoose`-equal to a shown built-in (the five modalities added in 1.18.0), and only there:
ruling P1 and others read the other lists as the facility wrote them.

**The contract** (the header of `js/commands.js` is the full text). `Commands.run(name, input,
ctx)` returns exactly one of:

- `{ ok: true, command, message, id?, data?, dryRun? }` — done (or, with `ctx.dryRun`, would be done);
- `{ ok: false, command, errors: [{ code, message, field? }] }` — refused, nothing written;
- `{ ok: false, command, confirm: { code, title, message, confirmText, cancelText?, danger? } }` — a
  person must say yes first; the caller asks, then calls again with that `code` in `ctx.confirmed`;
- `{ ok: false, command, choice: { field, title, message, options } }` — a value only a person
  should pick (keep or waive a charge); the caller calls again with `input[field]` set.

`command` is the name that was run, on every shape. `runExternal` returns the same four and, on a
dry run that passed through questions, adds `wouldAsk: [confirm, …]` (the questions a real run
would put to a person).

`ctx` is `{ actor: 'ui'|'ai', admin, dryRun, confirmed: [codes], now }`. A handler is
**synchronous** and never opens a transaction (`run` wraps it in one, so a command is
all-or-nothing and a dry run is the real code path rolled back), and never touches the page (no
`document`, toast, dialog or `refresh()` — `commands-core.test.js` greps for it). Messages are
plain text; whoever renders them escapes. Wording a dialog used to have is kept verbatim.

**`Commands.run` versus `Commands.runExternal`.** `run` takes a `ctx` it *believes*: the app's
own dialogs build it, so it must never be handed anything that came from outside. `runExternal`
is for a caller outside the app (the assistant bridge, `js/bridge.js`). It believes only the command's input and
`dryRun`; whatever else the request says (`actor`, `admin`, `confirmed`, `now`) is ignored, so an
assistant cannot declare itself an admin, claim a person already agreed, or move the clock past
a "has it started?" rule. Admin Mode comes from the app's own `trusted.admin` (only the boolean `true` counts; the bridge computes it, see "Assistant connector", and a field named `admin` or `trusted` anywhere in a request grants nothing), and whether contact details may be shown from `trusted.contacts` (ruling D1, see "Assistant connector"). With `trusted.admin` true, `h.admin` marks the result `needsAdmin` (a non-enumerable key, read only through `Commands.forPerson(result).needsAdmin` by the approval dialog, in no copy or JSON text the caller gets). A `confirm` is
**never handed back as a code to send again** (the caller could simply send it): `runExternal`
awaits `trusted.approve(confirm, …)`, which asks the person in the app, and only their yes
continues — with no `approve` the command is refused (`approval-unavailable`), and a no is
`declined`. The yes is bound to **the exact question the person read** (code, title and message
together, not the code alone): if the record changes while they decide so that the question would
now read differently, they are asked again. `runExternal` takes one private copy of the input
before the first question and runs that copy every time, and hands `approve` copies too, so
nothing the caller does to its own object mid-question changes what is run. A dry run writes
nothing, so it walks through every confirmation without asking and reports them as `wouldAsk`.
**A create or an edit that asks no question runs with no person's yes at all**: `approve` is
called only when a command asks, so whether an outside caller may add or change a record
unattended is for the connector to decide, not this layer (the bridge decides: it asks a person
before every change that is not a lookup or a dry run). A `choice` does go back to the caller (it is an ordinary field), but
`h.choice` routes an outside caller's own answer through a confirmation too, so the decision still
reaches a person. A command's description may therefore never tell a caller it can pass `admin`,
`now`, `actor` or confirmations (ruling G19).

**How a dialog calls a command.** Three pieces, all in `app.js`:

- `runCommand(name, input, { onError, choose })` — runs the command as `actor: 'ui'` with Admin
  Mode read from storage, shows a refusal as a toast, asks a `confirm` with `UI.confirmModal`
  (title and message escaped here, once) and calls again, answers a `choice` through `choose`
  (a function resolving to one of the options' values, or null), and resolves to the result or
  `null`. So a caller reads `if (!res) return;` and leaves its dialog open. One command runs at
  a time (`commandBusy`); `UI.closeAllModals` runs each dialog's own dismissal handler so a
  confirmation abandoned by navigating away still settles — before that fix, it left the guard
  held and every save dead until reload.
- A `read<Thing>Form(m, prefix)` helper (`readPersonForm`, `readProjectForm`, `readBookingForm`,
  …) turns the open dialog into the command's input. One helper serves the New and Edit dialogs
  (the `prefix` is the id prefix). It sends what the dialog *shows*: ids as numbers, "none" as
  `null`, a locked input (quantity on a cancelled service entry) not at all. Dates go through
  `putDate`/`dateStored`: an Edit dialog marks each date input with what is stored, and the date
  is left unsent when the box is empty because the stored value could not be shown in it
  (otherwise an unrelated edit overwrites a malformed or blank stored date).
- `onError(error)` — `error.field` is the command's own field name; a `mark<Thing>Field` helper
  maps it to the input to put `is-invalid` on.

A dialog that must show a stored value it cannot offer (a status or priority no longer on the
list, a flag, a grant that is gone) renders it as a selected option or chip rather than dropping
it: an Edit dialog that cannot display a stored value sends something else in its place, and the
edit silently overwrites it. The helpers that do this are `priorityOptions`, `msStatusOptions`,
`instrumentStatusOptions`, `vocabField` (a stored term not on the list is appended and selected)
and `grantSelectField(id, selected, { keepMissing: true })` (a grant id with no grant behind it
is shown as "Grant no longer on record"); `editProject` also renders a stored flag that is not in
`C.FLAGS` as a selected chip. See "History is preserved" for the rule they share.

**A person registered from inside another dialog does not open a second copy of it.** The "New
Person" / "New Member" buttons in Add Team Member and Edit Project call `addPerson` with a callback
that runs `injectPersonOption` on the still-open form (the `<select>` gets the new person,
selected), so everything typed stays and nothing is saved until the form's own Save. Capture the
form with `UI.topModal()` *before* calling `addPerson`, and the callback must do nothing if that
form has been closed meanwhile (`injectPersonOption` checks). The role list Add Team Member offers (and `projects.addMember` accepts) leaves out
Principal Investigator: the PI is the project's PI field, and the team entry with that role is written only by a change of PI.

**The shared helpers (`h.*` in `commands.js`) and when each is mandatory.**

- `h.assignable(table, ids, { current, staff, field, label })` / `h.assignableOne` — **this is
  now the "selectable = not retired OR already selected here" rule** (see "History is preserved").
  Mandatory for every person, instrument or grant a command assigns. `current` is what the record
  already holds: an id in it is always accepted (a retired attendee must survive an edit of
  something else); a new id must exist, must not be retired, and with `staff: true` must be
  facility staff. A missing id is `not-found`, never silently dropped.
- `h.project(id, { current })` — mandatory for anything that adds *new work* to a project: asks
  (`archived-project`) first if it is archived. Pass `current` when editing a record that already
  belongs to it: that is not asked, only adding to or moving onto one is.
- `h.distinctName(table, column, value, { exceptId, where, params, label })` — asks
  (`duplicate-name`) when another record has the same name. Used for instruments, grants, projects
  and a custom field's key within one project; people have their own, stronger rule (email and
  mobile, in `commands-people.js`). On an edit call it only when the name actually changes.
- `Commands.fold(text)` — text as it should be *compared*: accent-aware, case and invisible
  direction marks handled. **Never compare names with SQL `LOWER()` or `LIKE`:** SQLite folds only
  A–Z, so `Émilie` and `émilie` would pass as two names. Fetch the rows and compare `fold(a)` with
  `fold(b)` in JavaScript.
- `h.line(v)` versus `h.clean(v)` — `line` for a field the dialog shows as a single-line box
  (removes line breaks, then trims), `clean` (trim only) for a textarea or the rich-text note. A
  caller must not be able to store a line break no dialog could.
- `h.admin(message)` — mandatory as the FIRST line of every facility-side command (see "Admin
  Mode is the permission level") and for a billing decision inside an open one (a manual discount
  that differs from the stored one, revoking or re-applying a lab's discount, and the booking
  rule B17). Refuses `admin-required`. A command never reads browser storage.
- `h.vocab(category, value, …)` / `h.oneOf(value, list, …)` — a value from a managed list or a
  fixed list, with the record's own stored value always allowed (so a legacy value survives an
  edit of something else). `Other` is the list's "add a new term" escape, never storable.
- `h.call(name, input)` — run another command as a step of this one (New Project with a brand-new
  PI runs `people.create`), inside the same transaction; its refusals and questions become this
  command's. Both are logged, each on its own line under its own record (the step first, under the
  record it made, then the outer command). The outer command should return `logInput`, its input
  with the step's part replaced by the id the step produced, so that what was typed for the step
  is recorded once, on the step: the person's lines are blanked if they are later deleted for good.
- `h.confirm`, `h.choice`, `h.fail`, `h.need(table, id, label, field)` (existence → `not-found`),
  `h.now()` / `h.today()` (never `new Date()`; see "Dates"), `h.labs()`.
- **Order matters: every refusal comes before any question**, so a person is never asked something
  and then told no. That includes a refusal that only a later step would find (`instruments.update`
  checks the supervisors before it asks about a namesake). **One yes answers one question.** A
  command that asks the same code twice (a namesake project title and a namesake new PI) needs that
  code confirmed twice — the core counts them — and for an outside caller each yes is for that
  exact question, as described above.

**The live booking dialog never disagrees with Save.** The New / Edit Booking dialog asks two
read-only commands on every change and shows their answers, so each must be built from the code
create/update refuse with, not from a second copy:

- `bookings.price` returns the figures and also `problems`: what a save would refuse about the
  times and staff hours, collected by `timeProblems` (the one place those rules are written;
  `checkTimes` throws the first of them). Pricing stays lenient, so a half-filled form still gets a
  total and the dialog lists the problems under it. It also returns the saved lines in `saved`
  (`instrumentLines`, `staffLines`, from `savedLines`) whenever a saved total is kept, so a frozen
  price shows the amounts it was saved with, not today's re-priced lines, which would not add up.
  For an edit (`id` sent) it returns `started` too — whether the stored booking has begun, judged
  by `hasStarted` against the command's own clock — and the Edit Booking dialog's "has started"
  hint (`showBookingStartedHint`) is that answer, so the dialog keeps no copy of the rule.
- `bookings.conflicts` accepts `repeatUntil` / `repeatWeeks` and checks **every occurrence** of a
  repeating booking (`planRepeat`, `occurrenceConflicts`), returning the very sentence create
  refuses with ("Conflicts on N date(s) — …"); a repeat that cannot be created comes back as
  `repeatAdvisory`, not an error. The reason: a screen that previews only the first date tells a
  person all is well and then Save refuses.
- A booking edit sends its note only if the editor's content changed since the dialog opened
  (`readBookingForm` compares with `noteAtOpen`): the editor re-serialises a stored plain-text note,
  so sending it back untouched would rewrite it.

**Schema rules.** `input` is a JSON Schema *subset*: `type`, `enum`, `minimum`/`maximum`,
`minLength`/`maxLength`, `format` (`date` — a real calendar day — and `time`, zero-padded 24-hour
only), `items`, `minItems`/`maxItems`, `uniqueItems`, `properties`, `required`,
`additionalProperties`, and the annotations `title`/`description`/`default`. `define()` **refuses
any other keyword** (`pattern`, `oneOf`, `format: 'email'`): a schema is a promise to an AI
caller, so it may only contain rules that are enforced. Every object level is **closed** unless
it says `additionalProperties: true`, so a misspelled key anywhere is refused rather than ignored.
Domain rules (does this id exist? is that person retired?) are never schema, and neither is a
rule whose refusal a dialog words itself: `minLength`/`minimum` would replace "Name required"
with the schema's generic text, so those stay in the handler. Descriptions are written for an AI
choosing a tool and use no developer words (schema, join table, transaction).

**"Sent" versus "changed" — a rule fires when a value CHANGES, not when it is merely sent.** An
Edit dialog sends *every* field every time, so a rule on an edit must compare the new value with
the **stored** one; asking "was this field sent?" cannot tell an edit of the location from an edit
of the limits. The general rule: **a record stored in a shape an older version allowed must stay
editable**, and a time, amount, date, range or required-value rule applies only to the part the
person changed. This bit real bugs in 1.14.0: an instrument stored with a maximum booking length
below its minimum could not be edited at all (the check now runs only when one of the two numbers
changes); a service entry's total moved on a description-only edit (it is recomputed only when
quantity or rate differs); a project's code and title and a person's name, email and mobile are
re-checked for duplicates only when they change; and an untouched Edit Project rewrote the PI's team
row (it now runs only when the PI actually changes). The same reasoning is why a patch overlays on
the stored record and the whole result is validated, why a *list* that is sent replaces the whole
set (an omitted list is unchanged), and why the stored value of a list-backed field is always
allowed. The biggest instance is bookings: a booking made by 1.13.0 may hold an instrument with no
times, a start without an end, a negative amount or a staff window with one end. `changedParts`
(`js/commands-bookings.js`) compares the stored times, instrument list and amounts, and staff list
and windows with the new ones, and the time and staff-hour rules (B1–B3) apply when one of those
parts differs **or when anything else re-prices the booking** (its lab, its category, a discount),
and then to the whole merged result — pricing a forbidden shape again would store a nonsense total
(twelve staff hours on a two-hour booking), so only an edit that leaves the price alone may leave
the shape alone. That second condition was missing at first and an independent review found it:
**when you gate a rule on "changed", list every other path that consumes what the rule protects.**
`bookings.price` lists problems by the same answer, so the dialog never shows one the save would
not refuse. The clash check runs only when the
date, times, instruments or staff move; a project or grant the booking already holds is not looked
up again; the stored discount percents are written back unless a priced input changed. Service
entries, training records, outputs, people and instruments do the same in their own files, and
`test/unit/commands-legacy-rows.test.js` plants each old shape and edits something else. Any new
rule on an edit needs a case there.

**Adding a command.** Add it to the domain's file (or a new `js/commands-<domain>.js`, which also
needs a `<script>` tag and a `sw.js` entry — `versions.test.js` checks the folder against both),
with `name: '<domain>.<verb>'`, a `title`, a `description`, `readOnly` or `destructive` where true,
a closed `input`, and a handler that returns `{ id, entity, message, data? }` (`entity` names the
table for `change_log`). State changes are their own commands and never toggles: cancelling a
cancelled booking is `already-cancelled`, not a reinstate. Retire-or-delete is one command whose
two branches use *different* confirmation codes (`delete` and `retire`/`archive`), so a caller
holding one can never trigger the other. Every delete branch removes child rows explicitly (see
"Cascading deletes"). Then:

1. Unit tests in `test/unit/commands-<domain>.test.js`: each refusal with its exact code and
   message, each confirmation, each ruling by name. The file boots the database **once**, through
   `sharedCommands()` in `test/unit/helpers/commands.js`, and calls `reset()` before each test —
   every `DB.boot()` claims an sql.js heap that is never given back, and a process runs out of
   memory after roughly 50 boots. `freshCommands()` is a single boot, for a file that needs one.
2. A browser spec per dialog in `test/browser/commands-<domain>.spec.js`: the dialog hands the
   command the right fields, a refusal leaves it open with the field marked and nothing stored,
   a confirmation appears with its text escaped exactly once.
3. Rewiring a dialog deletes the old save logic from `app.js`; a parity test that compared the
   command with that logic must skip itself once it is gone (ruling G18), or it compares the
   command with itself and passes for nothing.

**`change_log`.** One row per **successful write command**, inside the same transaction: `at` (a
full timestamp — one of the few legitimate `toISOString()` uses), `actor` (`ui` for the dialogs,
`ai` for an outside caller), `command`, `entity`, `entity_id`, a one-line `summary`, and the
`input` as JSON (cut at 4,000 characters; a command may return `logInput` to record something else,
see `h.call`). A step run through `h.call` also gets its own row under its own record. **A save
that changed nothing is logged too.** Skipping "repeats" of the same input was tried and withdrawn
within this release: the same input can change a record differently each time it is sent
(re-applying a lab's discount after the lab's rate moved, a blank project code that is regenerated,
a blank date that means today), so a skipped line can be a real change — one of those moves money.
Do not reintroduce it without detecting that the command wrote nothing. A dry run, a read-only
lookup and a refusal write nothing. The newest 2,000 rows are
kept (the database is rewritten on every autosave, so the log cannot grow without bound). When a
record is deleted for good, its rows stay (when, who, which command) but their `input` is blanked,
so an email or a note does not outlive it. The log blanks a record's typed input only if the
command's name ends in `.delete`, or it returned `data.outcome` `'deleted'` (or `forget: true`)
together with `entity` and `id`; a new delete path must do one of those. The table has no
`REFERENCES`: it must outlive the record it describes. **There is no screen for it in 1.14.0**; the
only reader is the `changes.list` lookup.

**Adding a seventh domain (or a new kind of record).** The things that are easy to get wrong:

- Add the record's table to the `ENTITIES` map in `js/commands-queries.js` (`changes.list` reports
  and filters a record kind by that word), and to the `LISTS` table that `lists.get` reads wherever
  the kind has a managed list. Add a table that boot seeds to `SEEDED_TABLES` in
  `test/unit/helpers/commands.js`, or `reset()` empties it between tests.
- Return `data.outcome` from every cancel, delete, retire, archive, reinstate and restore
  (`'deleted'`, `'retired'`, `'archived'`, `'cancelled'`, `'reinstated'`, `'restored'`), because a
  caller cannot tell the branches of a retire-or-delete apart from the message, and the log uses it.
- A helper two domains need goes into `js/commands.js`, added by whoever owns it; never copy it
  into two domain files, and never call one domain's file from another.
- Every refusal comes before any question, and one yes answers one question (see the helpers).
- A lookup (or a command's `data`) that returns a person must be covered by
  `test/unit/commands-data-minimisation.test.js`: give it a sample input in `SAMPLES` there (the test fails
  for a lookup without one), and if it matches on a person's email, mobile, Work ID, ORCID iD or Other ID, make
  it skip them while `h.ctx.contactsHidden` is true. A question that exists only because one of them matched
  needs `assistant: { drop: true }` in `h.confirm` (ruling D1).
- A rule compares with the **stored** value (previous section), never "was it sent".
- `null` means *none* for an optional id, date or time, exactly as blank does, so declare such a
  field `type: ['string', 'null']` (or `['integer', 'null']`) and treat both alike.
- Under `runExternal`, a command that asks nothing runs with no person's yes at all. The bridge
  already puts every non-read-only command to a person (the Assistant Request dialog), so a new
  write command needs nothing extra there; add it to `connector/tools.json` (see below), and give it a
  row in the `REQUEST` table of `test/browser/assistant-admin-requests.spec.js` (its test fails until it has
  one: that table proves, for every change, that nothing is written before Allow).

### Assistant connector (1.15.0): an AI assistant in Claude Desktop, through the open tab

Three parts, and none holds a rule or a write of its own (everything ends in `Commands.runExternal`):

1. **The helper**, `connector/server.js`: plain Node 18+, **no dependencies**, speaks MCP (JSON-RPC,
   one object per line) on stdin/stdout to Claude Desktop and HTTP + Server-Sent Events on
   `127.0.0.1` to the tab (and, since 1.19.1, plain HTTP on the same port to other copies of itself, see
   "Several copies, one port" below). It holds no data. Its tools are `connector/tools.json`, a snapshot of
   `Commands.list({ assistant: true })` (every command except those defined `internal: true`; MCP name `bookings_create` for `bookings.create`; every write tool also takes an
   optional `dryRun` the helper strips out), plus its own `connector_status`.
2. **The bridge**, `js/bridge.js` (`Bridge`): off until switched on in Settings; connects only from
   the tab that may write; turns each request into `Commands.runExternal(name, input, ctx,
   { admin, contacts, approve })`. **`admin` (ruling A2) is true only while the person has switched on
   "Let the Assistant Request Admin Changes" (`assistant-bridge-admin`) AND Admin Mode is on in this tab**
   (`trustedNow()` reads both from `UI.storage`, per request, never from the request), so by default the
   assistant has a normal user's reach (see "Admin Mode is the permission level"). It is read again for the dry
   run that fills the dialog, for the dry run after Allow and for the real run: a change that needs Admin
   Mode is then refused `admin-required` by the command layer if either was switched off while the dialog
   was open, nothing is run, and the person gets a toast. A lookup and a dry run run at once; any other request waits until the person has no dialog open (the guided tour
   counts as one), does a dry run **at that moment** and builds the Assistant Request dialog from it,
   and after Allow does one more dry run: if anything the dialog showed (message, totals, Now values,
   questions) would now read differently, nothing is run and the dialog opens again with "This request
   changed while you were deciding." and the one-second Allow delay. Only then does it run for real.
   Deny, Esc, navigating away, the helper withdrawing the request and 290 seconds of silence are all
   Deny. One request at a time, a few allowed to wait. An answer the helper refuses is retried three
   times; if a change was made and the assistant still could not be told, the person gets a toast.
   **There is no setting, flag or code path that lets a change run without the dialog**: the only real run of
   a change in `bridge.js` comes after `askPerson` resolved true and a fresh dry run still read as the dialog
   did; a dry run and a lookup run at once because they change nothing (a lookup runs inside `DB.preview`).
   `test/browser/assistant-admin-requests.spec.js` proves it for every change in `connector/tools.json`: a
   command with no row in its `REQUEST` table fails its own test, so a new command cannot go uncovered.
3. **The Settings card** (`assistantCard` in `views.js`, the `assistant-*` cases in `app.js`): switch,
   Helper Port, Pairing Code (Show, Generate Code, Copy), the status line, the two choices below (contact
   details, admin requests) and Recent Assistant Changes.

**The handshake, in three lines** (HMAC-SHA-256, details in `connector/README.md`): the tab sends a
random nonce and the helper must answer with a proof of the pairing code bound to its port, plus a
one-use challenge; only then does the tab open the event stream with a token made from the code and
that challenge; the token dies with the stream. The code itself is never sent, and never appears in
a tool result. Codes are at least 20 characters: with a shorter one, or the extension's unfilled
`${user_config.…}` placeholder, the helper keeps speaking MCP **without opening its port** and every
tool (`connector_status` too) answers, as an error, with a plain sentence about the extension's
Pairing Code. **There is no lockout** (it was removed: any web page could set it off and then the real
tab's answer was refused); a valid session token is never refused because of anyone else's requests,
and challenges are recognised by a mark only the helper can make, so flooding `/hello` cannot evict the
tab's (see "Challenges" in `connector/README.md`).

**Contact details stay on the computer (owner's ruling D1).** What the assistant reads goes to the company that
runs it, and a lookup needs no approval, so a person's email, mobile, Work ID, ORCID iD and Other ID are
**hidden from it by default**, in ONE place: `Commands.runExternal` (the block "Contact details stay on the
computer" in `js/commands.js`). The rule it defends: while the setting is off, no contact value reaches the
assistant, and the assistant cannot CONFIRM a guessed value without a person's Allow. It takes the decision from
`trusted.contacts === true` (anything else hides; no field of a request, at any depth, can say it:
`test/unit/commands-data-minimisation-trust.test.js` sends the choice in every shape to commands that accept any input,
and `assistant-connector.spec.js` does it through the real bridge) and what it RETURNS is already minimised. Four parts:

- **By key:** the five fields by key read `"[hidden]"` (an empty one stays empty) at any depth, and a value after such a
  key in a string that is the front of a cut-off JSON text is hidden too.
- **By value:** every contact value ever held, inside ANY string of the result (`message`, `errors`, `confirm`,
  `wouldAsk`, `data`, a note, a change summary). "Ever held" is the people now (retired too), the table
  `former_contacts` (a value a person had before `people.update` changed or removed it; dropped by the delete branch of
  `people.retire`, emptied by Clear All Data, in a backup because it is in the database bytes; written because the change
  history keeps only 2,000 lines, blanks a deleted record's input and is cut at 4,000 characters, so it cannot be the lasting
  record), and what the people lines of `change_log` show was typed. A string is compared through a NORMALISED VIEW (entities
  decoded, tags out by a fixed tag-name list, `%XX` of printable ASCII decoded, every script's digits as 0-9, dash and space
  variants unified, NFKC, hidden characters out; both with and without tags) and the matching span of the ORIGINAL string is
  replaced: an email, Work ID, Other ID or ORCID iD by its letters and digits with punctuation and spacing ignored (a trie, at the
  edge of a word (a change of script is an edge), 4 or more; an address wherever it stands with its `@`, the run of address
  characters around it going with it; an ORCID iD wherever its sixteen characters stand; two values written together are one run; an
  all-digit ID only as one number and not inside a date, as stored or, from six digits, with single spaces, dots or dashes between
  its groups), a mobile by its digits (`eachPhoneKey`: every stored number is indexed as all its digits, without its leading zeros, with up
  to three digits of country code taken off and each again without its trunk "0" ("+972 (0)54 ..." meets "054 ..." and "+972 54 ..."), and
  again for the part before an extension marker (`x`, `ext`, `ext.`, `#`, `שלוחה`); it is found with any separators, its brackets and `+`
  with it, numbers written together found when stored numbers cover the run). **A day or a time is never a phone number (third review):**
  a window of digits that reads as a real calendar day in `YYYY-MM-DD`, `DD.MM.YYYY` or `DD/MM/YYYY` form (`isDayText`), or is attached to a
  time by a colon (`10:20261220`), is skipped, and a string that IS a day or a time is returned untouched (`isDayOrTime` in `scrubString`),
  because the tail of 052-026-1220 is the day 2026-12-20 and a date the caller sent must confirm nothing. KNOWN GAP, said in the manual: a
  phone number written exactly like a date inside a note is shown. A "+tag" address is the same mailbox, whichever of the two is stored (`idx.addresses` holds the mailbox without its tag, found by `plusAddresses`, a walk over the "@" signs; an apostrophe is part of a mailbox). A stored phone number is not found inside an unbroken longer run of digits (an area code the stored value lacks): documented in the manual. A span never cuts inside a tag: tags that close what they open inside it go with it,
  the others stay and each piece of text is hidden (`replaceRanges`). The scrubber never changes stored data. An ID that is an ordinary word hides that word everywhere (N1, said
  in the manual: avoid it); disguised spellings ("dana (at) x.org") are not recognised.
- **The assistant's copy is constructed, not filtered (no echo).** Hiding a stored value by value inside text that also holds the
  caller's own words is an oracle by construction (a right guess reads `[hidden]`, a wrong one does not); quoting, capping or hiding
  contact-shaped words was got round five ways (over a cap, a made-up key of any length, line breaks in a one-line field, an
  unquoted key path, an integer), so `forAssistant` builds the copy from parts that hold nothing of the request. While contacts are
  hidden, for actor `ai`: a refusal is `{ code, message, field? }` where the message is ONE FIXED SENTENCE per code (`SAYS` in the core;
  a general sentence for a code with none, and a test that every code in the sources has one), the `field` is cut at the last name
  the command's schema has (`safeField`: a made-up key, or a path through one, is never named), and a command may give wording of
  its own (`assistant: { message }` in `h.confirm` and `h.fail`, and a list of allowed values through `h.oneOf` and the lab
  check), which holds no request text and is hidden by value; a question (`wouldAsk`) is its code, its title and a fixed sentence
  (`ASKS`); a choice is its field, title, options and a fixed sentence; the success message of a change is `"<Title>: done."` or
  `"<Title>: this would be done."`; the `data` of a change keeps numbers, true and false, null, dates and times, ids and the words
  fixed in code (`outcome`), and every other text is DROPPED, not masked. A lookup that works its answer out from what it was
  sent (`fromRequest: true`: `bookings.price`, `bookings.conflicts`) is built like a change, and names the data keys whose text
  comes from stored records only (`assistantKeep`: instrument and staff names, a unit, a tier's name, the clash sentences); the
  lab, the problems' wording and the advisories repeat the request and are not given. **Request text never sits inside a string
  that is hidden by value** (third review): a series' sentence "Conflicts on N date(s) — <date>: …" held the dates the caller sent, and a
  date can spell the tail of a stored number, so `bookings.conflicts` also returns `byDate: [{ date, conflicts: [stored sentences] }]`
  (the date raw, in a field of its own) and the command's `assistantOmit(data)` leaves the sentence out of the assistant's copy when
  the request repeats; audited, nothing else interpolates a date, time, number or id into a kept or looked-up string (the
  audit test walks every command with a marked date, time and number). The data of any other lookup is stored text
  (by key and by value, below) and repeats nothing of the request: `instruments.schedule` and `projects.get` do not hand back the
  days and the filter they were asked for (`h.ctx.contactsHidden`). **A lookup's message is one fixed sentence (D1, fourth review):**
  while contacts are hidden every read-only command is introduced by `"<Title>: here is the answer."` (`sentenceOf` in the core), never by
  the handler's own message, because "1 booking shown of 1220" put a number the assistant steers (the window, a filter; it also reads
  it as `data.total`) inside a string that is hidden by value: with a Work ID of 1220 it read `[hidden]` and the next window did not, one
  call a number, no Allow. Counts, totals and names are in `data`. **The invariant: in the assistant's copy no number (count, total, id,
  amount, duration, percentage, index) is ever inside a string that is scrubbed by value** — a number travels as a JSON number (never
  scrubbed; the older wording "numbers are never hidden by value, so they confirm nothing" was true of those only) or inside a string that
  comes verbatim from storage (a stored text on its own). **A fixed word and a stored text, or a stored number, are never scrubbed as one
  string** (1.16.1, sixth review, the join class): an Other ID `ON1220` runs across the word "on" and the start of a stored title "1220 review",
  so a sentence "<fixed words> on "<title>"" read `[hidden]` exactly when the title was that one. So while contacts are hidden a clash is not a
  sentence: `bookings.conflicts` gives `clashes` and `byDate[].clashes` from `findClashes` in `js/commands-bookings.js` (`findConflicts` is
  `findClashes(...).map(c => c.text)`, so a person's wording is unchanged), each `{ kind, says, instrument | staff, title, start, end,
  minutes | hours }`: `says` is `CLASH_SAYS[kind]` (a fixed sentence with no stored text and no number, declared in `assistantFixed`), the stored
  names, titles and times are texts of their own (`assistantKeep`) and each limit is a JSON number, so a stored limit that equals a Work ID is
  no longer told; the instruments marked Maintenance or Down come as `unavailable`; `conflicts`, `instrumentStatus` and the staff and repeat
  advisories are left out of the assistant's copy; `existingOverlap` is a fixed sentence (`assistantFixed`). **`assistantFixed`** (a command's
  `define` option) names the places where the CODE wrote the text (a kind, a weekday, a training status word, the explanation of a list): such a
  text is given as it is and never hidden by value. An entry is a WORD LIST, not a path to free text: a value that is not on its list (a stored
  status that is none of the known words, say) is treated as stored text and hidden by value like any other. **Wording that holds stored text is given in pieces**: `Commands.pieces(before, stored,
  after)` for `assistant: { message }` (the refusal that lists the labs, `h.oneOf`'s list of allowed values), `noteText` in the core: the code's
  words as they are, each stored text hidden on its own; a source scan in `commands-data-minimisation-joins.test.js` fails for an
  `assistant: { message }` built from a template string or a `join` (the options of a choice are the code's own words and are the one
  exception). The JOIN WALK in that file (`joinWalk`) plants every alphanumeric join of one to three adjacent pieces of every answer as a Work
  ID, an Other ID and a mobile number and requires the answer not to change by a byte; a new lookup is covered by adding its request to
  `REQUESTS` there. **Lists the assistant reads are sorted by the text it is shown** (`byShown` in `js/commands-queries.js`: the database sorts by
  the stored text, which would rank a name that reads `[hidden]` by its hidden value; ties broken by the shown text compared case-sensitively, then the shown fields, then the id, and by position only when the whole shown row is identical; for
  everyone else the database's order stands). That covers the labs the lab refusal lists, the allowed values `h.oneOf` lists, every list of `lists.get` and the booking tags' order (a tie
  between two tags is broken by what is shown, never by the stored text); **an id filter that names a record that does not exist is refused `not-found`** (`needIds`), and a plus-tagged mailbox is found by a
  walk that is linear in the text (`plusAddresses`, not a pattern that backtracks; a tagged address after an apostrophe is hidden whatever its length, the boundary being the character class of the mailbox and not a length). A stored contact has a size bound when it CHANGES for a person at the app (an email over 254 characters, an ID or a phone number over 100): a stored value over the bound stays editable until that field changes. For the assistant while contact details are hidden the bound applies whenever the request SENDS the field, even equal to the stored value (`validate` in `commands-people.js`, as for the ORCID iD), or a dry run would confirm a guess of an over-long stored value. A new lookup, a new `data` text or a new `assistantKeep` key
  must not write a count, an amount, a duration or an index into a string; the "steered numbers" walk
  (`steeredWalk` in `helpers/differential.js`: the request fixed, the STORED contact varied to every number the answer holds, every answer
  byte-identical) and the scan in `commands-data-minimisation-steered.test.js` (no digit run of four or more in any text of an answer unless
  it is verbatim in a stored text) fail for it, and so does a lookup with no request in `STEERED_REQUESTS`. The answers are terse by design (the helper's
  `CONTACTS_SENTENCE` says so); the person reads the full wording through `forPerson`; allowing contacts restores full answers.
  **A new command needs nothing for this, but a new refusal code needs a sentence in `SAYS`** (the test fails until it has one),
  a new question code one in `ASKS`, and a handler must never put request text in an `assistant` wording.
  `test/unit/commands-data-minimisation-echo.test.js` (with `-echo-big` and `-echo-random`, and `helpers/differential.js`) is the test
  that decides: for EVERY command the assistant is offered and EVERY place a value can stand (each text, each list item, each
  number, a made-up key at each level, the command's name) a right guess and a wrong guess of the same shape and length (of each of
  five kinds, a former value and an ordinary word) written plain, quoted, cut by `\n` `\r` `\v` U+2028, as an integer or a numeric
  string, among 1,800 candidates joined by `|` `;` `,` or a space, as one key of 6,000, over 20,000 characters or inside a list of
  500 get answers that are IDENTICAL byte for byte (`-dates` adds guesses written as a day in three forms and as a time, and the two
  ends of a repeat range; `-steered` turns it round, the request fixed and the STORED contact varied to every number an answer holds),
  dry runs and turned-down runs, with and without Admin Mode; a seeded random
  walk checks that no text of four characters or more of a request appears in its answer; `assistant-connector.spec.js` repeats a
  handful of shapes through the real bridge.
- **No oracle:** a lookup compares the text the assistant would be SHOWN, never the stored text: `h.shown(text)` (set only by
  `runExternal`), used by the shared `matcher` and `same` in `js/commands-queries.js` and by every text search or text filter
  of a lookup; a new one must use them (`commands-data-minimisation-search.test.js` asks every question about a stored value and
  compares the answer with the one for a field that holds `[hidden]`). `people.find` does not match on the five fields, and a
  question that exists only because a contact value matched, or because a stored name holds one (`h.distinctName`), is marked in
  `h.confirm` with `assistant: { drop: true }` (or `assistant: { message }`): it is left out of the assistant's `wouldAsk` and a
  "no" to it is reported in the one fixed sentence every "no" gets. A lookup matches what is shown, and the marker is replaced by a
  character no query can hold, so a query naming `[hidden]` finds nothing. What remains and is said plainly in the manual: a change
  the person approves that writes the guess and is then read back; a name accepted or refused by equality with a stored one
  (`checkLab`, a list term, a project code, a custom field's key) where the stored name itself holds a contact value; disguised
  spellings; contacts of people never registered or deleted for good.

The person's own reading of a result (a "Possible Duplicate" that quotes an email) is `Commands.forPerson(result)`, kept in a
private `WeakMap` and NOT a property of the returned object, so a spread, a copy or `JSON.stringify` of what is posted holds none
of it; only the approval dialog and the toast in `bridge.js` call it, and `trusted.approve` is handed the full question. `run` (a
person at the app) is never minimised. `bridge.js` holds no rule: it keeps the Settings choice (`UI.storage`
`assistant-bridge-contacts`, namespaced in the demo sandbox like every key) and passes it as `trusted.contacts` with each request, so
a change applies to the next one with no reconnecting. The control is "Let the Assistant See Contact Details" on the Assistant
Connection card: turning it ON is `assistant-contacts-on` (in `ADMIN_ACTS`, `requireAdmin`, the control disabled with the usual hint,
and a danger confirmation whose button is "Show Contact Details"; the box shows the STORED state until it is accepted, and
`handleAct` puts any check box whose Admin Mode refusal it made back to what it was), turning it OFF is `assistant-contacts-off` and is
open. The connection and this choice are held in storage that every tab shares and read by the one tab that is connected, so a
read-only tab cannot change them (`tabGate` in `views.js`, `assistantReadOnly` in `app.js`: the controls are disabled and say why)
and a `storage` event repaints the card in every tab (`repaintAssistantCard`, `Bridge.isSettingKey`), so it never shows a state it is
not in. The helper tells the assistant, in its `instructions` and in `connector_status`, what `[hidden]` means (`CONTACTS_SENTENCE` in
`connector/server.js`); `people.find`, `people.get` and `changes.list` say it in their descriptions. Tests:
`commands-data-minimisation.test.js` (every lookup needs a sample, every sample must succeed and leak nothing; the matching
rules, the questions, the change history, a read of `bridge.js`), the four files above and `-spellings` (every form) and `-former`
(every kind of change, removal, delete, backup), and the last block of `test/browser/assistant-connector.spec.js` (the stand-in
helper is sent no contact detail for a lookup, a dry run or an approved change; the dialog still shows the person the question; the
switch, two tabs). Still visible to the assistant: names, labs, departments, positions, notes, projects, bookings, costs, staff rates
and grants (the owner may decide to hide more).

**The assistant may REQUEST Admin Mode changes (1.16.0, owner's ruling A2), and each takes effect only after a
person approves it.** It replaces the earlier decision "the assistant never has Admin Mode". The rule is coded,
not worded: nothing sent to the assistant makes it so, and the sentences the helper and the descriptions say
are a courtesy to it.

- **The setting**: "Let the Assistant Request Admin Changes" on the Assistant Connection card, `UI.storage` key
  `assistant-bridge-admin` (namespaced in the demo sandbox like the others), off by default. Turning it ON is
  `assistant-admin-on` (in `ADMIN_ACTS`, `requireAdmin`, the control disabled with the usual hint, a danger
  confirmation whose button is "Allow Admin Requests", the box shows the STORED state until it is accepted);
  turning it OFF is `assistant-admin-off` and is open. It is held with the same guarantees as the
  contact-details control: a read-only tab cannot change it (`tabGate`, `assistantReadOnly`), a `storage` event
  repaints the card in every tab (`Bridge.isSettingKey` also names `admin-mode`, so the control's disabled state
  follows Admin Mode in another tab), and a refused click puts the box back (`handleAct`). With it on and Admin
  Mode off the card says so and the assistant is still refused: the control shows the state it is in, not
  whether it works.
- **When the assistant has Admin Mode**: `trusted.admin = adminRequestsAllowed() && adminModeOn()`, computed
  by `trustedNow()` in `js/bridge.js` from the app's own storage for each dry run and the real run (never from
  anything in the request; `Commands.runExternal` believes only the boolean `true`). Without it a gated
  command is refused `admin-required` at the first dry run, with no dialog, in one fixed sentence that says how a
  person allows it (`SAYS['admin-required']`).
- **What it can then request**: every command in `Commands.list({ assistant: true })`. The gated ones (`people.*`,
  `instruments.*`, `training.*`, `grants.*`, `serviceEntries.*`, `projects.create|archive|restore|duplicate`) and
  the billing decisions inside open commands (a manual discount, revoking or re-applying a lab's discount,
  waiving a started booking's charge through `billing`, B17 moves, lowering a started booking's total). What
  stays closed is everything that is not a command (Settings, Restore Backup, Clear All Data, list terms,
  renames, files) and `security.flags`, which `runExternal` answers as an unknown command even by name.
- **The dialog**: `h.admin` records that Admin Mode let a step through (`ctx.adminUsed`), and the successful
  result carries a non-enumerable `needsAdmin`. `bridge.js` reads it through `Commands.forPerson`: the dialog
  gets a red line, "This change needs Admin Mode.", is a danger dialog (the red button is Deny), and lists the
  core's "Admin Mode Decision" and every other question under "Allowing This Also Answers Yes To", so the person
  answers ONE dialog; Allow answers exactly those questions, each once, and anything the real run asks beyond them
  is asked as before. It shows Now beside Will Be, the record it belongs to and a booking's old and new totals as
  it does for any change; each billing decision reaches the person with its real consequence (the choice
  question carries the charge and "The assistant chose: ..."). **A field that carries money or decides who pays
  never reads "Current value not shown"** (review of 1.16.0): `EDITS` in `bridge.js` has an entry for every property
  of every `*.update` / `*.setStatus` schema (`assistant-admin-guards.test.js` walks `tools.json` against it, and
  `assistant-admin-requests.spec.js` reads the money fields in the dialog; a new property needs an entry), and the three that are not a
  plain column are special: `instruments.update` `tierRates` is compared tier by tier (the stored override from
  `instrument_tier_rates`, the tier named, `null` worded "No override (the instrument's normal cost applies)"),
  a booking's `instruments` and `staff` lines show the stored amount and window whole (`lineList`), and
  `groupDiscount` ("apply"/"revoke") shows the percent the booking was saved with; a service entry's saved
  total is set beside the new one (`totalRows`). "Current value not shown" remains only for the case that the read
  itself failed. `bridge.js` reads fixed tables with fixed SQL, as it already did: no rule and no write. A
  command that registers a person as a step (`projects.create` with `newPi`) puts `data.person` in its result, and
  the dialog says so in the person's copy only ("A new person is registered too: ..."); the assistant's copy drops
  that text. The `people.retire` delete question adds, for the PERSON and only for the assistant's request while
  contact details are hidden, that the person's contact details will no longer be hidden where they appear in other
  text (after a delete they are in no table the hiding reads from).
- **Allow-time check**: after Allow the bridge dry-runs again with a fresh `trustedNow()`; if Admin Mode or the
  setting went off while the dialog was open, the command layer refuses `admin-required`, nothing runs, the
  assistant is told in the fixed sentence and the person gets a toast (`notifyIfAdminLost`). If that fresh dry
  run is not ok for any other reason (a booking slot was taken, a question became a choice), the dialog does not
  close silently: the toast is "Nothing was changed: the request can no longer be carried out as shown." and the
  assistant gets the command's own refusal. A change that needs
  no Admin Mode is unaffected. If the dialog would read differently (for example a started booking's choice
  vanishes with Admin Mode), the usual "This request changed while you were deciding." dialog opens again.
- **Contact details (ruling D1) with admin on**: the people commands take contact values as input, and the
  assistant's copy is still constructed (a fixed sentence per code, no echo; the namesake and duplicate
  questions are marked `assistant: { drop: true }` where they exist only because a value matched). The
  differential walks (`helpers/differential.js`: `modesFor` sends every command with `admin: true` as well as
  without, `ADMIN_TRUST`; `steeredWalk({ admin: true })`) and `commands-data-minimisation-admin.test.js`
  (duplicate-contact, namesake, `identifier-required`, `invalid-orcid`, "removes the last identifier", for
  `people.create`, `people.update` and `projects.create` with `newPi`) hold with `trusted.admin === true`; the person's dialog
  shows the full "Possible Duplicate". **A namesake question is the same sentence whether or not an identifier is shared too**
  (second review of 1.16.0, B1): `askAboutLookAlikes` gives the assistant the fixed `duplicate-name` sentence for a name match and
  drops the question only when it exists because a contact value matched (a namesake's description, or "the email is the same
  too", would confirm a guess, and the interpolated sentence echoes the request's name). The walker's `namesake` option
  (`D.withNamesake`) sends every command that takes a name and identifiers in one request with the name of a person on record.
  **"[hidden]" is never sent back inside a change** (S1, third round): while contacts are hidden, `runExternalFull` in
  `js/commands.js` (`markerPath`, `textHoldsMarker`) refuses, as `hidden-marker`, any non-read-only command whose request holds the
  text `[hidden]` in ANY string at any depth, before any question, a dry run included, judged by the REQUEST ALONE as it arrived (never
  by what is stored, which would be an oracle). Only the form the assistant is actually SHOWN is refused, and its trivial disguises
  (fourth review, F6/F7): SQUARE brackets round `hidden` (their full-width forms through NFKC), any case, blanks inside the brackets,
  and hidden and default-ignorable characters, U+2028/2029 and line breaks (a one-line field drops them) dropped. A note's tags are cut
  out with a linear pattern (`TAG_RE`, which also handles a quoted attribute holding `>`) and its entities are DECODED (numeric ones, the
  named ones for brackets and for the invisible characters `&shy; &ZeroWidthSpace; &zwj; &zwnj; &lrm; &rlm; &NoBreak; &nbsp;`): the
  docs' older wording "entities are looked through" meant exactly that and no more. `(hidden)`, `{hidden}`, `<hidden>` and other
  scripts' brackets are NOT refused (the assistant is never shown them: "layer 3 (hidden)" is ordinary text). Never write the tag pattern
  as `/<[^>]*>/g`: it is quadratic on many `<` without `>` (3.4 s for a 5 MB request); `commands-hidden-marker.test.js` times it. The fixed sentence in `SAYS` tells
  the assistant to leave the field out or ask the person to type the detail; the `field` is cut at a name the schema has. A lookup is not
  refused, a person at the app (`run`) is not, and with contacts shown the marker never appears, so only the narrow contact-field check
  in `execute` (the five fields and `newPi`) remains for that case. Test: `commands-hidden-marker.test.js` (every text place of every
  change, every variant) and `assistant-admin-requests.spec.js`.
  **The dialog states what the command resolved, never its own lookup (M1, third round):** `bookings.create` and `bookings.update`
  return `data.groupOrg` (the lab `checkLab` resolved) and `data.groupPct` (the percent they write); `describeInput` in `js/bridge.js`
  builds the `groupDiscount` row and the "typed -> resolved" `groupOrg` row from `Commands.forPerson(dry).data`. In the assistant's own
  copy the percent is a number (kept) and the lab's name is stored text (dropped). Every other value `describeInput`, `EDITS`, `ABOUT`
  and `chargeRows` derive is keyed on a record id (an integer the schema checked) or compared with the stored column, not on typed
  names; a new row that resolves typed text (a lab, a tier name, a category) must read the dry run's answer the same way. The approval dialog also says what a
  reinstated booking or service entry's charge does (`chargeRows` in `js/bridge.js`: reads only).
  **"Will Be" is READ from the state the command produced, never from the request (fourth review).** The dialog used to build "Will Be"
  from what the assistant typed, while a command normalises, resolves or ignores some of it (a blank project code becomes a generated
  one, a line break is dropped from a one-line title, a lab in other capitals is the listed lab, an ORCID iD is stored in its own form,
  an amount on a time-billed instrument is ignored, a repeat makes several bookings): four reviews in a row found another such case, so
  the cause is fixed and not the cases. `Commands.runExternal` takes an app-supplied, read-only **`trusted.inspect(result)`**
  (`inspectAfter` in `js/commands.js`). It is called for a DRY RUN only, INSIDE `DB.preview`, after the handler ran and before the
  rollback; it is handed a private copy of the result (with the id a create made, which the dry run itself withholds); what it returns
  is `Commands.forPerson(dry).after`, a non-enumerable property of the person's copy that is in no spread, copy or JSON text and that
  `forAssistant` never reads. It is never called for a real run, a lookup, a refused command or a run that stopped to ask a question
  (only the run that completes), a request or an input cannot supply one (the ctx key is a private symbol, `INSPECT`), any write it
  attempts is rolled back with the preview, and an exception in it leaves the result exactly as it would have been, with no `after`.
  Tests: `test/unit/commands-inspect.test.js` (each guarantee, the assistant's copy with contacts hidden and shown).
  `js/bridge.js` runs the SAME fixed readers twice (`readState`: the `EDITS` columns, lists, `lineList`, `readTierRates`, `readNewPi`,
  `COMMAND_FIELDS`, `readTotals`): on the current records for "Now" and, through `inspect` in `execute()`, on the after-state for
  "Will Be". A field is folded into "N unchanged fields" only when the record is left as it is AND what was typed is what is stored; where
  the stored value differs from the typed one the typed value gets a box of its own ("Typed", beside "Will Be" and "Now": three
  boxes, a list one entry to a line, NEVER joined in one string, because typed text can hold any arrow or line break) with a note; for a create there is no "Now" and the stored
  values of the new record (by the id the dry run made) are shown; a repeat labels each figure "per Booking" and adds "Total for All N
  Bookings" (summed from the saved rows) and every date (also when a repeat field was sent and ONE booking results: `readRepeat` says
  "No repeat: one booking is made (repeatUntil was not sent)." and the one date is listed). A field with no reader is shown as typed with
  a visible note ("As typed"); none remains (`AS_TYPED` is gone), so the only fields without a reader are the `IDENTITY` ones (the `id`
  and the pair of ids of a membership: they name the record, as it is now). **A command that gains a field must give it a reader or
  name it in IDENTITY:** `test/unit/assistant-readers.test.js` fails otherwise (it reads `coverageOf`,
  exposed under the test hooks, for every property of every change in `connector/tools.json`). If `inspect` fails or returns nothing the
  dialog says "The stored result could not be previewed; the values below are as typed." and shows typed values beside "Now", never
  silently. The readers are fixed SQL reads and write nothing (a unit test reads `bridge.js` for it), and `ABOUT` / `chargeRows` stay
  context read from the current record (a deleted record has no after-state). Because the after-state is part of the dialog's text, the
  re-check after Allow compares it too: a change in what would be stored reopens the dialog. Tests: `assistant-admin-requests.spec.js`
  ("what the dialog says will be stored is what is stored": each case above, and a table of ~50 requests whose rows are compared after
  Allow with the readers' output on the stored record).
  **Everything the change writes is in the dialog (fifth review, "Also Changes").** The readers above show what the request NAMED; a change
  also writes what it did not name (a new PI replaces the old one on the team and a member already there has a role replaced; a deleted
  person's `grant_users` and `instrument_staff` rows go; a renamed person's name is rewritten in `meetings.attendees`; a new one-off tag).
  The cause is fixed, not the cases: `hooksFor` in `js/bridge.js` gives the command layer TWO read-only hooks, `trusted.inspect` (inside the
  dry run: the state it leaves) and `trusted.settle` (`settleAfter` in `js/commands.js`: called synchronously right after the rollback with
  what `inspect` returned, when the database is as it was, so no write can come between them; it runs inside its OWN `DB.preview`, so whatever it
  writes is rolled back with the rest, a `DB.transaction` it opens is refused, and a throw leaves the command's answer as it was) and compares the database ROW BY ROW, by
  primary key, column by column. **Every changed row is accounted for by one of three things, and nothing else may be ignored:** a field the
  request named and a reader shows (`coverageRules`: the record itself and its own derived columns `OWN_COLUMNS`, the list tables of
  `LIST_TABLES`, the tiers a `tierRates` names, `PRIMARY_LINK` for the four membership commands); a line of the new **Also Changes** section
  (`TABLE_SPECS`: a label and a row describer per table, built from stored text; a table with no describer is said by the number of its
  records, never silenced); or bookkeeping in `IGNORED_TABLES` (`change_log`, `security_flags`, `sqlite_sequence`, `former_contacts`, which
  shows only the two fixed sentences and never a value) / `IGNORED_COLUMNS` (`updated_at`), each with its reason.
  `test/unit/assistant-accounting.test.js` enumerates `sqlite_master` and fails for a table that is in none of those lists, so **a new table
  needs a `TABLE_SPECS` entry (or an IGNORED entry with its reason) in the same change**. A removal in Also Changes (a team member, a grant's
  user, an instrument's supervisor, an attendee, any deleted record; not `danger: false` bookkeeping such as a one-off tag) makes the dialog
  a danger dialog (`removesSomething`), and so does a list the REQUEST names that loses someone on it now (`listLosesSomeone` in `js/bridge.js`:
  attendees, a booking's instruments and staff, a milestone's owners, a grant's users, an instrument's supervisors; tags and flags are no alarm;
  read from the preview, or from the typed lists against the stored ones when the preview could not be read; the person is shown under
  "Removed", and the red button must be Deny). **A booking's pricing tier, tier overhead and category staff share and its two discount percents
  are NOT in `OWN_COLUMNS`:** a lab, a category or a time that changes the price changes them too, so each is an Also Changes line unless the request
  named the column (a manual discount, `apply` or `revoke`), one line to a column (`perColumn` in `TABLE_SPECS`), a percent read as "25 percent". A
  line about a record that sits inside another (a milestone, a file, a custom field, a service entry, a research output) names the project
  ("First Data in Seed Live (P-1)"). When the preview cannot be read, ONE line says "The stored result could not be previewed; the values below
  are as typed, and the other records this request changes could not be checked." (`PREVIEW_FAILED`), not two lines that could disagree. "Nothing will change." (with the small line that the change history still gets its entry) is shown
  when the whole-database difference is empty apart from IGNORED. The dialog marks its body `data-ar-tables` (every table that changed) and
  each Also Changes row `data-ar-table`, which the browser property test reads. An `after` that is not an object with `fields` (a Promise,
  anything else) is ignored like none (`validAfter`), and an `after` with no usable `changes` says "The other records this request changes
  could not be checked." and claims nothing. Also Changes is part of the HTML the Allow-time dry run compares. None of it reaches the
  assistant (`after` is not enumerable; the unit test greps the answer).
  **How the rows are found without reading the database** (a 5,000-booking one costs 300 ms a pass; the whole accounting usually adds
  6–35 ms there, and about 0.1–0.2 s for a rename that touches 1,000 bookings, where rows are read in chunks of 500 up to 20,000 rowids and
  a bigger statement reads its whole table): `DB.previewWrites()` (`js/db.js`, kept only during a preview) logs every statement a dry run
  made with SQLite's own count of the rows it changed (`total_changes()`: includes foreign-key actions and triggers, NOT an OR REPLACE
  conflict) and, where it can be certain, WHICH rows: an UPDATE or DELETE with a WHERE records the rowids that WHERE selects, read just
  before it ran (`readWhere`, which follows quotes and parentheses); `exact` when their number is the number of changes; a plain one-row
  INSERT records its rowid; no WHERE, an upsert, a REPLACE, **or a text of several statements** (`hasTail` in `js/db.js`: only the first statement
  of such a text is compiled when it is prepared, so a read of its WHERE says nothing about the rest, and `db.exec` runs them all) records nothing,
  and a statement that changed rows and names no table of the schema makes every table be read. `planTables` then reads only those rows; a statement it cannot
  localise reads its whole table; a count higher than the rows matched means a foreign-key action ran, and the declared CASCADE / SET NULL /
  SET DEFAULT edges are followed (`pragma_foreign_key_list`) to whole child tables. **Why it cannot miss a write:** a statement whose text holds ONE statement changes only the rows it matches in the table it names, plus what
  that table's declared foreign-key actions reach (which show as a count above the match); a text of several statements is never localised (above),
  and an OR REPLACE that deletes a second row is not counted by SQLite, which is why the statement text is also checked for REPLACE and such a
  statement reads the tables it names; there are no triggers (if one is ever added, every table is read); the log is trusted only when the
  statements' counts add up to SQLite's count for the whole dry run (a write that bypassed `run()` would make every table be read); and the row COUNT of every table that was not read is compared as a last net. The unit test
  compares the narrowed result with an independent full snapshot of the whole database, and with reading every table, for ~115 requests,
  and checks a mixed script of statements against full snapshots with rowids. **Any new write path must go through `DB.run` / `DB.rows`.**
  Tests: `assistant-accounting.test.js` (unit) and "Also Changes" in `assistant-admin-requests.spec.js` (the three PI cases, the delete
  links, the rename line, "Nothing will change.", the repeat, a malformed `after`, the Allow-time comparison and a property over ~70 requests
  that diffs the whole database itself).
  The Delete question of `people.retire`, `instruments.retire` and `grants.retire` (the command's own wording, for the person) names the
  links that go with the record; the assistant's copy of a question is still its fixed sentence.
- **Order**: `h.admin` stays the FIRST statement of a gated handler, so for an outside caller with the grant
  the Admin Mode question comes before the command's own refusals. The bridge never runs a change that a dry run
  refused, so a person is not asked something that is then refused; a caller of `runExternal` other than the
  bridge must do the same (dry run first).
- **Tests that guard it**: `commands-assistant-admin.test.js` (the core: the grant, `approve`,
  `approval-unavailable`, a field named `admin` at any depth, every change writes nothing on a dry run and when
  turned down), `commands-data-minimisation-admin.test.js` and the walks above, `connector-tools.test.js`
  (internal commands are unknown by name), `assistant-docs.test.js`, and `test/browser/assistant-admin-requests.spec.js`
  (the table over every change, the Allow-time check, the setting's control in one tab and two, the end-to-end
  flows: `people.create` with contact details hidden, `instruments.update` of a cost, `serviceEntries.cancel` with
  waive, `projects.archive` in both branches, a booking's manual discount).

**Anything from a request is untrusted text:** escaped before it reaches the page, never HTML, a
selector or a `data-act`. **Hidden characters (H1):** the bridge only COUNTS the requests whose result carries `hiddenCharacters`
(real runs and dry runs, once per request, in `UI.storage` `assistant-bridge-flagged`), shows a red line in
the approval dialog, and at the third declines it and everything queued, turns the connection off and sets
`assistant-bridge-suspended`; the Settings card then shows the `suspended` status line and switching it on
again needs Admin Mode (`turnOnAssistant`), which clears the mark and the count. Every request the
bridge counts has its `security_flags` row, whatever becomes of it (denied, refused, the third strike):
before Allow the bridge only dry-runs, so `countHidden` asks the core for it (`Commands.recordExternalFlag`:
actor `ai`, the fields and the count, no text) and the same request, if it then runs for real, is told not
to flag again (`trusted.flagRecorded` is the token `recordExternalFlag` filled in with the row's id: the real run
COMPLETES that row, filling in the record it made and raising the count if it found more than the dry run; a
`flagRecorded` that is not such a token is the older "already recorded" and writes nothing, one that is false
lets the real run record its own). The bridge writes no record itself.
**Timeouts:** the helper waits 5 minutes for the person and the tab lets go
at 290 s; to cope with a client that gives up sooner, it sends `notifications/progress` every 15 s
when the call carries `_meta.progressToken`, honours `notifications/cancelled` (the tab is told, so a
late Allow does nothing), and its "not approved in time" answer tells the assistant not to retry
blindly. Whether Claude Desktop resets its timer on progress is **UNVERIFIED** (see the README).

**After adding or changing a command, rebuild both files, in this order:**

```bash
node connector/build-tools.js      # rewrites connector/tools.json from Commands.list({ assistant: true })
node connector/build-bundle.js     # rewrites connector/dist/core-facility-connector.mcpb
```

The bundle is a ZIP written by `connector/build-bundle.js` with Node's own `zlib`, in the layout the
published extension format asks for (`manifest.json` at the root; `connector/manifest.json` is the
source, the tool list is added at build time). It is committed so a facility manager can download it
with no tools. **A release rebuilds it**: the manifest `version`, `HELPER_VERSION` in
`connector/server.js` and `APP_VERSION` move together with the `?v=` strings.

**Tests that guard it:** `connector-server.test.js` (the helper as a real process: MCP, the HTTP
face, the handshake, queueing, cancellation, progress, and several copies sharing one port), `connector-tools.test.js` (`tools.json`
equals the live `Commands.list({ assistant: true })`), `connector-bundle.test.js` (the archive reads back; its content
equals its sources, compared by content, so a stale bundle fails; manifest fields follow the
published format; one version; the unpacked bundle answers MCP), `commands-admin-gate.test.js` (every
command is classed admin or open), `assistant-docs.test.js` (the manual chapter quotes the app's own
status lines and control labels), and the browser spec `assistant-connector.spec.js` (Settings card,
Generate Code, the approval dialog end to end, Deny paths, Admin Mode refusals).

**Skip and Edit in the approval dialog (1.19.0).** Two more buttons, and neither weakens "no change without a person's click".

- **Skip** (`data-act="skip"`, every change request, never a lookup) changes nothing, exactly as Deny, and answers the assistant with ONE fixed sentence
  (`SKIP_SENTENCE`, code `skipped`, built in `bridge.js` like `declined`, so it repeats no request text; Deny keeps its own). It is counted for nothing
  (no strike, no flag, no cool-down difference: the next dialog waits as after Deny) and never turns the connection off. It is a neutral secondary
  button; on a danger dialog Deny stays the red one and Esc stays Deny. `askPerson` resolves `true` (Allow), `SKIP` or `false`.
- **Edit** (`edit-request`; offered when `editSpec(def, input)` finds a box) turns the request's SIMPLE top-level fields into inputs: text (a textarea
  for `note`, `notes`, `actions`), numbers, `format: date` / `time` (the date or time box when the typed text is one, a plain box when not), booleans
  (check box), enums (the schema's words) and list-backed fields (`LIST_FIELDS`: the values `Commands.run('lists.get')` gives that field's list, the
  typed value kept as an option if it is not on it). Lists, objects and every id (`id`, `*Id`, `*Ids`) and a booking's rich-text `note` stay read-only
  with "Change this in the app after saving." and are carried into the edited request as the assistant sent them; a request whose carried list or object
  holds a hidden character is not offered Edit (it would be saved as the person's text under the person's lenient rule). A box is prefilled with the TYPED
  value, hidden characters shown as `_`. The edited input is `buildEdited(spec, input, values)`: the carried fields, and every box's value from the box,
  never from the request. **Check Changes** (`check-edit`) dry-runs it with `Commands.previewAsPerson` (below) and redraws the whole dialog from that dry
  run (Will Be, Typed, Now, Also Changes, totals, "You Will Be Asked" for the questions, a banner that the person edited it); a refusal is written into the
  dialog (`data-ar="edit-error"`) and the boxes stay. **Cancel Edit** (`cancel-edit`) returns to the request from a fresh dry run of it. `state.seen` is
  always the text of the dialog on screen and `state.edit` the edited input an Allow would save; Allow is disabled again for `allowDelayMs` after every
  redraw, and the Allow-time re-check compares the dialog with a fresh dry run of the same thing (the edited one for an edit), reopening with "This
  request changed while you were deciding." exactly as before.
- **An edited request is saved as the PERSON's change**: `runEdited` calls `App.runCommand` (the app's own path: `Commands.run` as actor `ui` with the
  person's Admin Mode read from storage, a question asked with `confirmModal`, a refusal toasted). So the change history says `ui`, the hidden-character
  rule is the person's (`actor 'ui'`: a direction mark kept, no flag against the assistant, no strike: `countHidden` is never called for an edited run),
  and a command that needs Admin Mode is refused while it is off (at Check Changes, and again after Allow). The assistant gets `editedDone`: ONE fixed
  sentence and the record's id as a JSON number if the command returned one, no field value and no message (D1); `editNotSaved` (code `edit-not-saved`)
  when the person said no to a question or the app refused. An unedited Allow is exactly the 1.18 path (actor `ai`, `Commands.runExternal`).
- **`Commands.previewAsPerson(name, input, trusted)`** (`js/commands.js`) is the one new core entry: a DRY RUN as actor `ui` (`trusted.admin` is the person's
  Admin Mode, from the bridge's `adminModeOn()`, never the assistant's grant) that walks through every question like a dry run through `runExternal` and
  returns them as `wouldAsk`, and is handed the dialog's readers (`trusted.inspect` / `trusted.settle`, through the private `INSPECT` / `SETTLE` keys, so a
  ctx an app dialog builds still cannot carry one). It writes nothing, records no flag and no change history. `needsAdmin` is set for it too, so the edited
  dialog is a danger dialog exactly when the original would be. The edited helpers in `bridge.js` call no `forPerson` (a person's own result is never minimised);
  `forPerson` stays inside `execute()` as the tests require, and `previewEdited` is the only place `hooksFor` reaches `previewAsPerson`.
- Tests: `test/browser/assistant-approval-edit.spec.js` (Skip, Edit, Check Changes, a refusal, Cancel Edit, a direction mark, an unedited Allow, a danger
  dialog, Admin Mode), `test/unit/assistant-approval-edit.test.js` (`editSpec`, `buildEdited`, `previewAsPerson`), `assistant-docs.test.js`, `wiring.test.js`.

**Remote mode (1.17.0): the same helper, a second way in, for claude.ai through ngrok.** `node connector/server.js --remote` (or `CFT_REMOTE=1`) adds a
Streamable HTTP MCP endpoint (`/mcp`, spec 2025-06-18) on `127.0.0.1:<CFT_REMOTE_PORT>` (default 3000), next to the unchanged tab face. The JSON-RPC
handling is `createMcpHandler` (`handle(msg, send, ctx)`), shared by stdio and HTTP; `createRemote` is the HTTP half. Rules, each with a test in
`test/unit/connector-remote.test.js`: every request needs `Authorization: Bearer <CFT_REMOTE_KEY>` (constant time through `sameToken`; a bare 401 with
`WWW-Authenticate: Bearer`, no reason, **no lockout** for the reason given above); the key is 32+ characters and differs from the pairing code, and remote
mode refuses to start (stderr sentence, exit 1) without a usable key and pairing code, or when the tab port is taken (Claude Desktop's own copy); neither
secret is ever logged or put in a response (`[removed]`); an `Origin` outside `CFT_REMOTE_ORIGINS` is 403 and no CORS header is sent; sessions are
`Mcp-Session-Id` (50 at most, idle 24 h); a client that closes the connection mid-call withdraws it like `notifications/cancelled`. **There is no remote
Allow: every change still waits for the approval dialog at the PC**, contact details stay hidden by default, and nothing in remote mode changes what
`Commands.runExternal` believes. Settings come from the environment or `connector/remote/.env` (git-ignored; `.env.example` has placeholders);
`connector/remote/start-remote.ps1` starts the helper and the tunnel on Windows. The bundle holds only `server.js`, `tools.json`, the manifest and the
readme, never `connector/remote/`. What claude.ai's UI accepts and how long it waits for a result are UNVERIFIED (`connector/README.md`).

**Several copies, one port (1.19.1).** Claude Desktop starts more than one copy of the helper (a background copy, one for a Desktop chat, one for a chat
reached from another device; seen on Windows) and only one process can hold the tab port; until 1.19.1 a later copy said "already in use", reported
`helperListening: false` and never tried again. Now the copy that holds the port serves the tab as before, and a copy that finds it taken keeps running and
**passes each tool call on to the holder**, so every copy reaches the one paired tab. It lives in `connector/server.js` only (`js/bridge.js` and
`Commands.runExternal` are unchanged, and the tab cannot tell which copy a request came through): `createPeerClient` (the asking side: `hello`, `status`,
`call`), `createPortShare` (who holds the port; its `call` / `status` are the `link` the MCP face uses, so `createMcpHandler` does not know which case it is
in) and `POST /peer/call` / `POST /peer/status` in `createHttp`. The rules that keep it safe, each with a test in the `describe('several copies, one port')`
block of `test/unit/connector-server.test.js` (and one in `connector-remote.test.js`): **proof before anything derived from the code is sent** (the copy does
the tab's first two steps, `GET /hello?nonce`, and checks `helperProof` before it makes a token); **a label of its own**, `P = HMAC(code,
'cft-peer-v1|<port>|C')` in `Authorization: Bearer C.P`, so a tab token never opens `/peer/*` and a peer token never opens `/events` or `/result`; **a
one-use challenge** (each token is spent on its one request); **a request with an `Origin` header is refused 403 even with a good token** and no `/peer/*`
answer carries a CORS header (an `OPTIONS` to any `/peer/` path is a bare 403), so no web page can use it; **only a command in the holder's own `tools.json`** is accepted (400 otherwise; `dryRun` only for a
change); the holder makes the answer text and scrubs the pairing code and remote key from it (`createScrub`), and the passing copy scrubs again; **a call is
never sent twice**: while nothing was sent (`unsent`: the holder is gone or foreign) the copy may take the port and serve the call itself or pass it to the
new holder once, but once it has left, a broken connection is `lost` (the `LOST` sentence), because the tab may have made the change; a withdrawn call
destroys the request and the holder withdraws it at the tab, and a withdrawn call is answered `cancelled` at once even mid-`hello` (the id is free
again). **No deadline on a passed-on call, a keep-alive instead:** the holder answers `/peer/call` 200 at once (after its 400/403/413 checks) and writes
one space every `PEER_KEEPALIVE_MS` (15 s) while the call waits; the copy gives up only after `3 * PEER_KEEPALIVE_MS` of silence (`lost`), so a call
queued behind others waits as with one copy. **`hello` and `/peer/status` have a whole-exchange deadline** (`deadlineMs: PEER_PROBE_MS`, 3 s), not
an idle timeout, so a program that drips bytes cannot hang a call or `connector_status`. **A 401 straight after a fresh proof is asked once more** (hello
and POST again: the holder may have changed in between; a 401 comes before the body is read, so nothing ran); only a second 401 is `older`, a 404 is
`older` at once, and nothing is re-sent after a 200 or a broken connection. Tests a to f of the block guard these (the dripping holder, the reused id,
the queued call and the leading spaces, the silent holder, the 401 retry, one log line each). **A copy without the port tries it again every 2 s**
(`REBIND_MS`, also after a `listen` that threw at once), so another copy takes over when the holder exits and the tab reconnects on its usual backoff
(2 s up to 30 s). When sharing is impossible the answer is one plain sentence
(`portForeign` for a program that answers and is not this helper; a holder that accepts and then says nothing within the probe limit or drops the connection is `portNotReached`, not `portForeign`; a passed-on call whose POST is refused (ECONNREFUSED) was never sent and is `unsent`/`gone`, any other failure after the proof is `lost`; `portOtherCode`, `portOlder` for a holder from before 1.19.1 that answers 401/404, `PEER_REFUSED`, `PEER_TOO_LARGE`, `portNotReached`);
`connector_status` from a passing copy says `helperListening: true` (now "a helper holds the port and this copy can use it") and `viaAnotherCopy: true`.
**Which copy holds the port (for debugging):** `connector_status` adds `thisCopy` (`{ pid, startedAt, client, mode, holdsPort }`; `client` is the stdio
client's `clientInfo` name and version, '' in remote mode), `portHolder` (left out when unknown: a pre-feature holder, a foreign program) and `otherCopies`
(left out when empty). A passing copy sends `from: <identity>` in the body of `/peer/call` and `/peer/status` (so only after the holder's proof); the holder
keeps a Map by pid (at most 20, dropping the one seen longest ago; one not seen for 10 min is pruned and not listed; `calls` counts `/peer/call`) and
`/peer/status` answers `holder` and `copies`. EVERY identity, own or received in either direction, goes through `cleanIdentity` (pid an integer 1..4294967295,
client only `[A-Za-z0-9 ._-]` cut at 60, `startedAt` a plain UTC timestamp, `mode` stdio or remote, any other key dropped) before it is kept, logged or shown,
and the status text, the `/peer/status` answer and the log line ("... (version X, process N, started by C)") go through `scrub`. The helper cannot know which
chat a copy serves; a pid and a client name reach the assistant. Tests: the last six of the block (one copy, two copies and takeover, hostile `from` sent
directly, a stand-in holder answering hostile `holder` and 500 `copies`, a pre-feature holder, the 20 cap) and `portHolder.mode` in `connector-remote.test.js`.
**Remote mode still refuses to start when the tab port is taken** (`onBusy`: it would be a public address in front of a connection it does not hold); a
remote-mode helper that holds the port does accept peers. The stated cost (`connector/README.md`): a program on the computer that knows the pairing code
can now send requests through a running helper (with the code it could already pose as the helper or the tab); every change still waits for Allow,
lookups run without it and contact details stay hidden, as before. UNVERIFIED on Windows and against the real Claude Desktop (tested with copies the suite
starts on Linux); after updating, the person reinstalls the `.mcpb` and quits Claude Desktop completely, or a pre-1.19.1 copy keeps the port and cannot share.

### Device Sync (1.21.0): the whole database as one encrypted file, never record by record

Two connections ("adapters") exist. **A folder** (`js/sync-folder.js`, 1.21.0, the default and first choice): the app writes into a
folder the person picks and their own file-sync program carries it; no Google API, no Client ID. **Google Drive directly**
(`js/sync-gdrive.js`): needs the person's OWN Google Client ID saved on the card. Both are **proven only against stand-ins
(a pretend folder and a pretend Google); no real tablet, folder-sync program or Google account has been used yet**. Nothing
contacts Google unless a person chooses that connection and starts set-up. It never runs in the demo sandbox, in
the in-memory session or in a read-only tab. The design and its limits are `docs/plans/device-sync-architecture.md`
(section 15 lists what an independent review changed and what is still open). The rules to keep:

- **The unit of sync is the whole database.** A device sends one encrypted copy of `core.db` to a folder where no
  file is ever overwritten, and a pure function, `Sync.decide(names, state)`, reads the list of file names and
  answers idle / push / pull / adopt / conflict. Two devices' changes are never merged: if both changed, a person
  picks a side. Do not add record-level merging here; several people editing at once is the server track.
- **Where things live.** `js/sync.js`: above the marker "The engine (phase 3)" the pure part (names, `decide`,
  `prunable`, crypto), which `sync-names.test.js` scans for clocks, timers, random numbers, network and `DB.`;
  below it the engine. The whole file touches no page and no storage: page events, the gate and the dialogs are
  in `js/app.js`, the card in `js/views.js`. An adapter (sign in, `list`, `get`, `put`, `remove`) holds no rule.
- **`js/db.js` is the only way the engine reaches the data**: `localRev()` (a counter stored in the `core.db`
  record, moved once per save that holds a person's change and never by `migrate()` or other upgrade writes, which
  run inside `asUpgrade`), `hasUnsavedChanges()`, `snapshot()`, `replaceDatabase(bytes, { uploadNames, addUploads,
  alsoSet, expectRev, allow, onSwap, onRevert })`, `onPersisted`, `syncStore` (keys starting `sync:`),
  `referencedUploadNames()`, `listUploadNames()`. `restoreBackup` and `replaceDatabase` share one body
  (`swapInDatabaseNow`), and every whole-database operation (replace, restore, clear, seed, snapshot) takes a turn
  through `wholeDatabaseTurn`. **A new code path that replaces or empties the database goes through that turn,
  and marks the database changed in its first synchronous step**, before any `await` (Clear All Data did not, and
  a receive could land in the gap).
- **The four checks made at the instant of the swap**, in one synchronous block with no `await`: the tab may
  write, the counter still equals `expectRev` (nothing was saved meanwhile), `allow()` returns true (the app's
  gate: no dialog, no tour, no command, no file import, no assistant request, no whole-database action), and only
  then the swap. A check made before an `await` proves nothing about the moment of the swap.
- **A stored record with no counter never reads as 0.** An older version of the app saves without one; it reads
  as a fresh number above `core.rev-reserved`, so sync sees "changed". 0 means only "an installation nobody has
  touched", which is also part of what "empty" means for a device that joins.
- **Attachments are listed by what the data refers to**, not by what is stored on the sending device, and a
  receiver deletes only files the received data does not refer to. A device that merely lacks a file must never
  cause another device to delete it. What is missing is worked out from truth at every check, not from a note.
- **Never silently:** a base copy missing from the folder is taken for cleanup only when cleanup can explain it
  (`Sync.KEEP_COPIES`), and is asked about only after a second listing agrees (a provider's listing may lag); an
  interrupted upload is adopted only at its full size; a copy that would leave a device holding data with none is
  a question (`would-empty`); a copy from a newer app version is not applied.
- **The screen.** Setting up, joining, changing the passphrase, resetting and answering a conflict need Admin Mode
  (`ADMIN_ACTS`, `requireAdmin`, `gate`); Sync Now, Reconnect, Reload and turning off are open. **Clear All Data
  turns Device Sync off on that device first** (a default the owner can reverse), so a clear does not travel;
  Restore Backup travels and its confirmation says so. From `Sync.onApplying` until `Sync.onApplied` the page
  takes no action (see the second review below for the overlay's failsafe). A passphrase is never logged, toasted, stored or put in an attribute; a new one needs 12
  characters, a rule held in the engine. Device names and messages come from other devices and are escaped.
- **Progress and the time estimate are display only.** While files move, `status().progress` is `{ direction,
  filesDone, filesTotal, bytesDone, bytesTotal, secondsLeft }` and no decision reads it (a unit test runs the same
  seeded history with and without progress reports and requires identical results). The estimate is ONE pure
  function, `Sync.estimateTimeLeft` (bytes still to go divided by a smoothed speed; nothing for the first 2 seconds,
  at zero speed or above 6 hours), and the wording is ONE pure function, `Views.syncRoundTimeLeft`; each carries its
  explanation in plain words. An adapter may call `onProgress(bytesSoFar)` inside `get` / `put`; without it progress
  moves file by file. A progress change repaints only the indicator and `#sync-status-area`.
- **The Google Drive adapter (`js/sync-gdrive.js`) holds no rule.** It registers one adapter (nothing in the demo, and
  nothing when a test handed over a stand-in), and loading the file touches no network, page or storage. Google's sign-in
  script is loaded from Google only on a person's click (it may not be self-hosted) and is never in `PRECACHE_URLS`;
  `sw.js` returns early for every other origin. Sign-in without a window succeeds only with a token held in memory or
  this tab's `sessionStorage` (never `localStorage`, a log, a toast or `status()`); otherwise the device shows
  "Reconnect to Sync". Turning off never revokes (that would sign out the other devices). The client ID
  (`UI.storage` `sync-gdrive-client-id`, per browser) is checked by ONE function, `Views.googleClientIdProblem`; saving
  it is `sync-gdrive-client-save` (Admin Mode). `list` reads every page and treats an incomplete page as an error, never
  a shorter list; `put` is multipart up to 5,000,000 bytes and resumable above, and fails `cannot-resume` rather than
  leave a partial file. Text from Google is capped and escaped. Tests: `sync-gdrive.test.js`, `sync-gdrive.spec.js`
  (a strict in-test Google). What only a real account can show is listed in the plan, section 16.
- **What a second independent review changed (1.20.0), each with a test.** (1) **Using another device's data**
  (`syncUseTheirs` in `js/app.js`): the page is blocked from the click until the replace ends ("Replacing this device's
  data…", lifted in a `finally`, never by a timer); the backup is taken AFTER the block; a danger dialog says the file
  was sent to the downloads and that the app cannot know whether the browser saved it (`Download Again`, `Replace This
  Device's Data`, Cancel), and nothing is replaced without that yes; the engine reads the counter when the choice is made
  and the swap refuses (`changed-since-choice`, `not-now`, `cannot-save-now`) if anything moved, so this path too has
  `expectRev` and `allow`. (2) **One attachment never blocks the rest:** a `put` or `get` of an attachment that fails
  with kind `other` is skipped, the copy and the other files still move, the file is retried by timer (2 minutes, then
  doubling, at most an hour, in memory), and the card shows a NOTE from `status().files`, not an error; only `auth` and
  `offline` stop a check. (3) **The account is pinned** where the adapter offers `accountKey()` (Google Drive; the folder pins by `checkPlace` instead, below): `accountKey` /
  `accountName` in the stored state, a different account after a sign-in refused before any listing (`wrong-account`,
  state `needs-sign-in`); a device that WAS syncing and finds no key file is told to check the account first and is
  never offered Set Up (a new history from such a device goes through Reset Cloud Copy). (4) **Nothing waits for ever:**
  `wholeDatabaseTurn` gives up after 6 seconds (`busy` / `wholeBusy`), each attachment step of a replace or clear has a
  15-second deadline with everything put back, and a turn is never handed on while the first operation may still write;
  the applying overlay lasts until `onApplied`, and its 10-minute failsafe RELOADS the page, it never just lifts.
  (5) **A stopped engine is inert** (`stop()`, `idle()`; `Sync.start()` waits for the old one), Turn Off and `stop()`
  abort transfers in flight through an `AbortSignal`, and a click while another action runs always gets a toast.
  (6) An own upload whose answer was lost is looked for again after 10 seconds before another copy is sent. The adapter
  contract gained `accountKey()`, `get(ref, { expectedSize, signal })`, `put(name, bytes, { resumeByName, signal })`.
  Test hooks: `window.__CFT_DB_TIMING__`, `window.__CFT_SYNC_FAILSAFE_MS__` (only with `__CFT_TEST_HOOKS__`).
- **The Google Drive adapter after that review.** Every upload ends (5 attempts in a row that move nothing, 20 in all,
  waits doubling from 1 to 32 seconds, 2 hours at most per file; then `upload-keeps-failing` / `upload-too-long` and no
  file); an upload interrupted by the sign-in running out carries on after Reconnect (the session is remembered in
  memory, never in storage); every response body has a time limit; a sign-in answer that arrives late or after
  `signOut` is thrown away; a download is checked against the listed size (`short-download`) and its host
  (`not-from-drive`). The in-test Google fails the way networks do (lost pieces, lost answers, stalls, a sign-in that
  expires by time, one folder per account): a new adapter test must use those, not only the happy path.
- **OWNER'S RULING: the app never ships a Google Client ID** (the owner will not pay Google API usage for other people).
  `DEFAULT_CLIENT_ID` stays `''`; each person who wants Google Drive directly registers their own. The test in
  `test/unit/sync-folder.test.js` scans every `js/*.js`, `index.html` and `sw.js` for a Client ID shape and for a non-empty
  default in storage code. The folder is the connection for everyone else.
- **The folder connection (`js/sync-folder.js`, 1.21.0).** Uses only the browser's folder access (`showDirectoryPicker`,
  handles; Chrome or Edge) and `DB.syncStore` `sync:folder` for the remembered handle; no network. It touches only the engine's
  own names (`snap-`, `key-`, `file-`), writes to `cft-part-<hex>.tmp` and `move()`s it into place (without `move()`, an
  unfinished file under the real name is never its full size), never overwrites a name, and removes only its own leftovers
  older than a day. **Identity:** no marker file (an earlier build's `cft-folder.json` raced the key file and locked devices
  out; it is ignored). The folder a device syncs through is the handle it remembers; a folder picked again at Reconnect is
  HELD (`{ picked }`) until the engine has checked that its key file in force names this device's `vaultId`
  (`checkPlace`), then `keepPlace()` or `dropPlace()`; a refusal never forgets the remembered folder. A true COPY of the
  folder cannot be told apart and is accepted: the card's "Last Change Received" (`status().lastReceivedAt`) is how a person
  notices; a stale copy surfaces as `rolled-back` / `base-missing`. **Waiting (`settleMs`, 10 minutes):** an adapter that
  declares it holds every QUESTION (never a send or a receive) until its listing has stayed the same that long, `holdMax`
  (1 hour) at most, after which the question is asked with `conflict.arriving`; a size of `null` is UNKNOWN (never "a
  different size": no remove, no adopt); a key file unchanged and unreadable for that long is damaged (`bad-key-file`,
  `bad-key-join`). A folder missing at every look for 5 minutes is `place-gone` (kind `auth`: Reconnect). After a reset or a
  join the previous vault's keys are kept in `sync:key-retired` so its leftover copies and attachments are removed, not
  questioned. Set-up refuses a folder holding any sync file (`folder-not-empty`). Choosing the connection
  (`sync-choose`, `UI.storage` `sync-connection`) needs no Admin Mode and is refused while sync is set up. Test hooks
  (`__CFT_TEST_HOOKS__` only): `__CFT_SYNC_FOLDER_SETTLE_MS__`, `__CFT_SYNC_FOLDER_GONE_MS__`, `__CFT_SYNC_FOLDER_REVIVE__`.
  The pretend folder (`test/unit/helpers/fake-folder.js`, `test/browser/helpers/folders.js`) models Chrome's empty file
  and `.crswap` during a write, conflict copies in Drive / Dropbox / OneDrive naming, locks, online-only files, a bin,
  case-insensitive disks and scrambled listing order: a new folder test must use those, not only the happy path. What only
  a real tablet and PC can settle is listed in the plan, section 18.
- **Not synced, per browser:** Admin Mode, the theme, the assistant connection and its pairing code, the
  auto-backup folder, the chosen connection, the sync folder and the Google Client ID.
- **Tests:** `test/README.md` lists them. A stand-in cloud is supplied only under `window.__CFT_TEST_HOOKS__`
  (`registerSyncTestAdapter` in `js/app.js`, the one caller of `Sync.registerAdapter`).

### The database is relational, but display strings are denormalized alongside it

Several entities keep a human-readable, denormalized text column *in addition to* a real
many-to-many join table — e.g. `meetings.attendees` is a comma-joined list of attendee **names**
for display, while `meeting_people` (meeting_id, person_id) is the actual relational link. The
denormalized column is convenient for rendering a list view without a join, but **any feature
that needs real per-attendee data (email, role, etc.) must query the join table**, not parse the
display string. Keep both in sync on every save (see `bookings.create`/`bookings.update` in
`js/commands-bookings.js`, which rebuild the join rows and recompute the display string together,
and `people.update`, which refreshes the display string on every booking a renamed person
attended).

This split bit a real bug during the "Email Attendees" feature build: the seed/demo dataset
populated `meetings.attendees` (names) but never inserted the corresponding `meeting_people`
rows, so a demo meeting displayed attendee names while any join-based feature saw zero attendees.
Milestones' analogous tables (`milestone_owners`) didn't have this gap. When adding seed data or
a new denormalized+relational pair, populate both, and check for this class of drift.

### Cascading deletes: cascade works, but delete paths clean up child rows explicitly anyway

Verified empirically (running the bundled `libs/sql-asm.js` under Node against this schema):
sql.js's `db.export()` (called by every autosave) really does silently reset the connection's
`foreign_keys` pragma to OFF as a side effect — it reads 1 right up until the first `export()`
call, then 0. `db.js`'s `currentBytes()` reasserts `PRAGMA foreign_keys = ON` immediately after
every export, and with that reassert in place `ON DELETE CASCADE` verifiably fires for every
child/join table (`meeting_people`, `meeting_instruments`, `meeting_staff`, `milestones` and
their joins, `project_people`, …) and `ON DELETE SET NULL` fires for `meetings.project_id`.
A database reopened from exported bytes starts with the pragma OFF (standard SQLite
per-connection behavior); `db.js` re-sets it on boot and restore.

Despite cascade working, every delete path deletes dependent join-table/child rows explicitly as a
defensive belt-and-suspenders measure. Those paths now live in the commands: the empty-booking
branch of `bookings.cancel` (it replaced `deleteMeetingRaw`, which no longer exists), and the
zero-reference delete branches of `projects.archive`, `people.retire`, `instruments.retire` and
`grants.retire`, plus `milestones.delete` (`msDel` in `app.js` now only calls it). (`archiveProject`, `retirePerson` and `retireInstrument` still exist in
`app.js`, but only as the dialog half: they call the command and report. Three delete paths are
still outside the command layer and so are not logged: retiring or deleting a pricing tier, and a
project's file delete (`deleteFile`; `importOutputFile` also removes a file row whose upload failed).) The reason holds: if any future code path ever calls `db.export()` directly
without the pragma reassert, cascades would silently stop firing and only the explicit deletes
would keep data consistent. Follow the same pattern in any new delete path. Note two things
cascade can never handle here: `projects.pi_id` carries no `REFERENCES` clause (a deleted
person's pi_id must be nulled explicitly), and the denormalized `meetings.attendees` display
string must be recomputed from `meeting_people` when attendee rows are removed.

### History is preserved: people/instruments retire, projects archive

Deleting a person, instrument or project would destroy historical fact — who attended a booking,
which instrument ran a session, who was PI, and the billing behind a saved cost snapshot. So
those three are never deleted while anything references them:

- `people.is_retired` / `retired_at`, `instruments.is_retired` / `retired_at`,
  `projects.is_archived` / `archived_at` (all additive migrations in `db.js`).
- `DB.countPersonRefs` / `countInstrumentRefs` / `countProjectRefs` report how much history a
  record carries. **Zero references is the only case where a real delete is offered** (a typo or
  duplicate, with nothing to protect); anything else retires/archives instead.
- `DB.setRetired('people'|'instruments'|'grants'|'pricing_tiers', id, bool)` and
  `DB.setProjectArchived(id, bool)` are the only writers of those flags. (Grants and pricing tiers
  use the same `is_retired`/`retired_at` pair; the people, instrument and grant writers are the
  retire/restore commands, the pricing-tier one is still in `app.js`.) Retiring/archiving never touches a join table.
- Display only: `UI.retiredName(name, isRetired)` appends " (Retired)"; the stored name is never
  modified, so historical records read back exactly as entered. SQL that renders a concatenated
  list (milestone owners, exports) appends the same suffix with a `CASE WHEN ... is_retired`.

**The rule for any picker or form that assigns work: "selectable = not retired OR already
selected here."** The commands now enforce it, through `h.assignable` / `h.assignableOne` (see
"The command layer"): a retired person, instrument or grant that is already on the record is
always accepted, and a new one is refused (`retired`), whoever sends it. The pickers and forms
still apply it too, because the rule is not cosmetic: a *list* sent to a command replaces the
whole set, and `msEditSave`, `bookingEditSave` and the project PI form send whatever the form
currently renders, so a retired assignee that is filtered out of the form is silently deleted
from that record on the next save. `editMilestone` and `editProject` therefore keep a retired record in the list when it
is the one already assigned, and `mountTokenPicker` keeps retired entries in `items` (so an
existing badge still renders) while excluding them from the dropdown via `it.retired`.

The same idea covers a stored value the form's *widget* cannot show, not only a retired record:
an Edit dialog marks a date `<input>` with what is stored (`dateStored`), and `putDate` /
`dateSent` leave the date unsent when the box is empty only because the stored text (malformed
or blank) could not be displayed in it; and the select helpers named in "The command layer"
(`priorityOptions`, `msStatusOptions`, `instrumentStatusOptions`, `vocabField`, `grantSelectField`
with `keepMissing`) keep an off-list priority, status or grant id as the selected option. Any new
Edit form with a select or date must do the same, and a browser spec should open it on such a
stored value and save an unrelated change.

Lists hide retired/archived rows behind a "Show retired/archived (N)" toggle held in
`views.js`'s `peopleFilter` / `instrumentFilter` / `projectFilter` state; the dashboard's counters
and overdue feeds are scoped to `is_archived=0`.

### Bookings are cancelled, not deleted

`meetings.is_cancelled` / `cancelled_at` / `billing_retained`, written only by
`DB.setBookingCancelled(id, cancelled, retained)`, which only `bookings.cancel` and
`bookings.reinstate` (in `js/commands-bookings.js`) call. `DB.countBookingRefs(id)` decides whether
a booking is an empty note (no attendees, line items or cost → deleted, confirmation code `delete`)
or a record (→ cancelled, code `cancel`).

**The cancellation rule is two Settings values, not a fixed rule:** `cancel_before_start_charge`
(default 0 — dropped) and `cancel_after_start_charge` (default 1 — kept), read with
`DB.getConfigNum` inside `bookings.cancel` and edited on the Cancellation Billing Rules card
(`saveCancellationRules`). The confirmation's sentence is built from whichever applies, so it can
never describe a rule that is not being applied. **Changing the two settings needs Admin Mode**
(owner's rulings B13/B17/S4): were it open, setting the after-start rule to "dropped" would waive
every started booking's charge without Admin Mode. It is enforced in `app.js`, not in a command,
because Settings writes `DB.setConfig` directly: `views.js` renders the card's two selects and its
Save button `disabled` with the hint "Turn on Admin Mode to change these rules." when Admin Mode is
off, and `saveCancellationRules` refuses with a toast regardless, because a disabled control can
be switched back on from the page (`test/browser/settings-admin.spec.js`). Since ruling A1 every
other Settings card is gated the same way — see "Admin Mode is the permission level". (An older version of this file said before-start
always drops and after-start always keeps; that was only the factory default.)

- Whether the booking has *started* is `hasStarted` inside `commands-bookings.js`, measured against
  `h.now()`: `date` + `start_time` (missing time ⇒ `00:00`; a missing date has not started). The
  Edit Booking hint does not copy it: `showBookingStartedHint` in `app.js` asks `bookings.price`,
  whose `started` is this very answer. `bookingHasStarted` no longer exists.
- Only **Admin Mode** (`ctx.admin`, which the dialogs read from
  `UI.storage.getItem('admin-mode') === '1'`) can override the rule, and only for a booking that
  has started and carries a charge: `bookings.cancel` then returns a `choice` (`billing`: `keep` or
  `waive`), which the dialog answers with `chooseCancelBilling`. Without Admin Mode `billing` may
  only repeat what the rule gives; asking for the other is `admin-required`. An outside caller's
  `billing` is put to a person as a confirmation too (see `runExternal`).
- `cancelBooking(id)` and `reinstateBooking(id)` in `app.js` are the dialog half: they call
  `runCommand('bookings.cancel' | 'bookings.reinstate')`. `bookings.delete` does not exist — the
  empty-note delete is the first branch of `bookings.cancel`.
- A cancelled booking stops blocking its slot: the clash check inside `commands-bookings.js`
  (`findConflicts`, exposed as the read-only `bookings.conflicts`; the old `app.js` function of
  another name no longer exists) filters on `m.is_cancelled = 0`. `bookings.reinstate` re-runs it before clearing the flag
  (advance notice skipped), since the booking starts holding its slot again. `bookings.conflicts` skips the notice rule by the same time comparison Save
  uses (the padded times, `DB.timeOrder`'s expression), so the dialog and Save cannot disagree about a time stored without its zero.
- **B11 — a cancelled booking is locked for money.** `bookings.update` refuses
  (`cancelled-locked`) any edit that would change start, end, instruments or amounts, staff or
  windows, either discount, the lab or the category; title, note, actions, tags, date, project,
  grant and attendees stay editable, and a cancelled booking is not clash-checked. The edit dialog
  disables the locked controls (`setBookingLocked`) and reinstating from inside it unlocks them.
- **B17 — once a booking has started its charge stands unless Admin Mode waives it, so the two
  edits that could undo it need Admin Mode too:** moving a booking that has started (cancelled or
  not) to a date or start time that has not arrived yet, and any change that lowers the total of a
  live booking that has started. Moving it within the past, raising its total, and every edit of
  a booking that has not started are unaffected. "Started" is judged on what is *stored*.
- Project Costs sums `is_cancelled && !billing_retained` rows as 0, and the XLSX/DOCX/PDF exports
  carry the status so a total reconciles against its rows.
- Service entries follow the same shape, with one difference: `serviceEntries.cancel` has no start
  time to consult, so a charge above zero is kept unless a person in **Admin Mode** waives it (a
  `choice`). Its quantity and rate are locked while it is cancelled (S3). Since ruling A1 every
  service-entry command needs Admin Mode, which is why lowering a live entry's charge (S4) and
  waiving one have no separate check of their own and the no-Admin-Mode wording is gone.

### Booking shapes an older version stored: the lab, the times and an overlap (1.16.1)

The Edit Booking dialog sends the stored value of every field, so a rule on an edit compares with what is stored ("Sent versus changed"). Four more
cases of it, each with a unit test in `commands-booking-leftovers.test.js` and a browser one in `booking-leftovers.spec.js`:

- **The lab (ruling B19, `labRaw`).** `overlay` keeps the lab text EXACTLY as it arrived (`labRaw`) beside the trimmed one `h.line` makes, and `checkLab`
  takes it as its fifth argument. A booking holding `BioLab ` (a stray space, another lab at another discount) keeps it when the value is an exact echo
  of the stored text (`raw === stored`). The same text without its stray space, when a lab on the list is spelled exactly so, is a lab being CHOSEN:
  for a person (actor `ui`) it is a deliberate move and the booking is re-priced with the new lab's discount (it used to answer "done" and change
  nothing); for the assistant it is a choice between two labs that differ only by spaces, which a value without spaces cannot say, so it is refused
  `invalid-value` (the wording says to leave the lab out to keep the one the booking holds). A save that leaves the lab alone changes nothing.
  **The dialog selects the stored lab by a MARK, never by its text (third review, B19):** an HTML attribute cannot carry every text a lab may be stored
  as (the parser turns a carriage return into a line feed and a NUL into U+FFFD), so a select matched by `.value` found no option, left nothing selected
  and sent "" (a booking stored as "BioLab\r" lost its lab and its discount on ANY unrelated edit, the 1.16.0 bug too). `groupSelectField` marks the
  option of the lab the booking holds (`data-stored`, selected by that mark); `labsFixed` gives every option the exact text of its lab and remembers the
  stored one in `m._bom.storedLab`; `selectLab` chooses an option (the marked one when the lab is the stored text); `readBookingForm` sends the STORED text
  verbatim (`labSent`) while the marked option is the chosen one, and the chosen option's value otherwise. For every other control the same
  guarantee is the core's `restoreFormEchoes` (see "Hidden characters" above): a stored text a control cannot hold comes back as stored. Tests: unit rows in
  `commands-legacy-rows.test.js`, browser cases (nine stored texts, four unrelated edits each) in `booking-leftovers.spec.js`.
- **An overlap the booking already holds (ruling B20, `existingOverlap`).** `bookings.update` does not clash-check a slot that has not moved, so
  `bookings.conflicts` for an edit (`excludeId`) whose date, times, instruments and staff equal the stored ones (`slotKept`) reports no clash and,
  when the booking already overlaps another live booking, adds `data.existingOverlap` ("This booking already overlaps another one. It was saved that
  way."): a note, not a clash. `holdsOverlap` is built on `findClashes` (only the two "booked" kinds count, no limit), so there is one overlap rule.
  For the assistant while contacts are hidden it is a fixed sentence declared in `assistantFixed`, never hidden by value. The dialog shows the note in
  place of "No conflicts with existing bookings." (`#bke-existing-overlap`).
- **Times stored without their zero (ruling B21, `padTime`).** `"9:00"` sorts after `"10:00"` as text, so the overlap SQL compares `PADDED(col)`
  (`'0' || col` when the text is four characters long) and `findClashes` pads the times it is given. `sameStoredTime(sent, stored)`: a sent time
  that is the stored one apart from its padding IS the stored one (`overlay`, for the booking's times and each staff window), so an unrelated edit
  leaves the text, the price and the clash check alone; a time a person really changes is stored padded. The dialog shows `timeShown` (`09:00`) and
  marks the box with `data-stored`. A stored text that is not a time at all (`"9:7"`) is shown blank and left OUT of what is sent while the box is
  untouched (`timeSent`, and for a staff window `storedStart` / `storedEnd` with `startTouched` / `endTouched` in `m._bom.staffWindows`); a staff entry
  that leaves out its `start` or `end` keeps what is stored for a person already on the booking (`overlay`), and a blank or null one is still the whole
  booking window. A new Edit form with a time or a date must do the same. **A stored text that is not a time is shown and can be cleared (third
  review):** `storedTimeHint` puts "Stored: 9:7 \u2014 not a time; type a time to replace it." (escaped) beside the booking's start and end box and, with "Start
  time." or "End time." in front, under a staff window's boxes (`.stored-time-hint`; it is hidden once the box holds a time). Typing in the
  booking's own start or end box and clearing it again is a decision to clear: the box is marked touched and `timeSent` then sends the blank. **The hint never promises what Save will not do (fourth review):** `repaintTimeHints` repaints the hint of BOTH booking boxes and of every staff window on every input in any of them, from `timesSent` / `windowSent`, the functions Save uses. While an end is left out of what is sent the hint says "type a time to replace it"; when Save will send that end blank (the both-blank rule, or the box was cleared) it says "Stored: <text> \u2014 not a time; saving will clear it."; a typed time hides it. **The both-blank rule
  (third review, round 3):** a booking needs both times or neither, and two blank boxes do not show that one holds a stored text. `timesSent` (the booking's
  own start and end): when one end is such a kept text and the OTHER end was cleared by the person (`timeCleared`: blank, something was stored, and it was a
  time they emptied or a text they typed over and cleared again), both are sent blank, and a booking with instruments or staff then gets the command's own
  `times-required` answer, which `bookings.price`'s `problems` already shows under the total before Save; `paintBom` marks both boxes (`is-invalid`, held by
  `data-live-mark` so the page's input listener does not remove it). `windowSent` (a staff window): when the window holds a stored text its boxes cannot show,
  EITHER end is cleared and BOTH boxes are blank, both are sent blank (the whole booking window), the cleared box being the one that holds the text or the other one;
  a box that holds a time is always sent as it reads, so a typed time is never thrown away (a window left with one end is the command's `window-incomplete` to refuse, listed under the total before Save). A kept
  text beside a TYPED time is sent as it stands and the command decides. The expectations are written out in `time-clearing.spec.js` (every start, end,
  stored-shape and action). ****The live clash line and price line ask the way Save will see the booking:** `renderBookingConflicts` builds its question from `readBookingForm` (the date
  by `putDate`, the times by `timesSent`), so a field the dialog cannot show (a stored date "2026/06/10", a stored time "9:7") is LEFT OUT of the
  `bookings.conflicts` request exactly when it is left out of the save, and `bookings.price` already took the same form. The commands treat a left-out
  field as the stored value (the command half of the round), so the line shows the clash that Save would refuse. A new live line must read the form, never
  the boxes. **A stored odd text is SHOWN through `UI.visibleText(text, { edges })`** (`js/ui.js`, the approval dialog's markers): a direction control or
  other hidden character is `[RLO]` or `[U+200B]`, and `edges` marks blank space at either end (`[space]`, `[U+00A0]`, `[CR]`), so `storedTimeHint` cannot be
  reversed by a stored override (it wraps the text in `<bdi>`) and two labs that differ only by an edge character are told apart in the Group / Lab list,
  the person's lab list and the cost panel's "Group discount" line. The option VALUE stays the exact text. **The calendar cell sorts by `UI.timeOrderKey`**
  (minutes; a blank or a non-time last) and shows `UI.timeShown` (the one copy of the zero-padding rule that the dialogs, the chips and the lists read);
  `time-order-keys.test.js` reads every ORDER BY clause key by key and fails for a JavaScript `.sort(` that compares the text of a time. **Every ORDER BY on a time column uses `DB.timeOrder(col)`** (`js/db.js`, the same
  expression as the clash check's `PADDED`): the Dashboard's agenda, the person and instrument lists, the exports and the two lookups. The domain files
  never reach into each other, and `time-order.test.js` scans `js/` and fails for a plain `ORDER BY` on `start_time` or `end_time`.
- **Screens.** Today's Agenda (the dialog and the Dashboard card) marks a cancelled booking (a `Cancelled` badge, `Cancelled · charged` when the
  charge stands, the row dim) with ONE helper, `UI.cancelledBadge(booking)` in `js/ui.js`: the same label, the same class (`badge neutral`) and the same
  tooltip on the card, in Today's Agenda, in a project's bookings and in a person's and an instrument's activity (a service entry's mark is `UI.cancelledEntryBadge`, beside it in `js/ui.js`: the same label, class and tooltip on the project's Service Entries card and the Reports screen, worded for an entry); the project `<select>` of both booking dialogs appends `(Archived)`; `grantSelectField(..., { keepMissing: true })` keeps
  a grant id with no grant behind it as "Grant no longer on record".

### Dates are local calendar days, never UTC instants

Every date a user picks or sees is a plain `'YYYY-MM-DD'` **local** calendar day, taken verbatim
from an `<input type="date">` and stored verbatim in TEXT columns (`meetings.date`,
`milestones.due_date`, …). No column holds a timestamp or an offset.

So **never use `new Date(...).toISOString().slice(0, 10)` to produce one of those strings.** A
`Date` is a single instant; `toISOString()` re-describes that instant in UTC, and at a UTC+ offset
local midnight fell on the *previous* UTC day — so the conversion silently returns yesterday. Use
`UI.ymd(date)` (local calendar fields) or `UI.today()` / `UI.todayPlusDays(n)`, which are built on
it. Going the other way, `UI.fmtDate` appends `'T00:00:00'` (no `Z`) to force local parsing —
that's deliberate, don't "simplify" it.

This caused a real bug (issue #14, fixed in 1.5.0): the calendar labelled each cell with
`cur.getDate()` (local) but keyed its events with `cur.toISOString()` (UTC), so east of Greenwich
every cell was captioned with one day and filled with the previous day's bookings — while the edit
form, reading the DB string directly, showed the truth. It was invisible at UTC and UTC−, so
**test any date change under a UTC+ timezone** (`TZ='Asia/Jerusalem'`), not just locally. Full
timestamps (`created_at`, backup filenames, `last-auto-backup-at`) are a different thing and
legitimately use `toISOString()`. Inside a command, "today" and "now" are `h.today()` and
`h.now()` (built on `UI.ymd` and an injectable clock), never `new Date()` or `UI.today()`, so a
rule that depends on whether a booking has started can be tested at a fixed instant and an outside
caller cannot move it.

**The demo sandbox keeps up with today (1.16.2).** The seed counts its dates from `UI.today()` and records that day in `app_config`
`demo_anchor_day`; the sandbox keeps its data between visits, so on every later open `seedSampleData()` (its "already has data" branch) calls
`DB.shiftDemoDates()`, which moves every value that starts with a real calendar day, in every column named `date`, `at`, `*_date`, `*_at` or
`*_on` of every table (found from `sqlite_master`, so a new table is covered), by the days since that anchor, keeping what follows the day (a
time) as it is. A sandbox seeded before the anchor existed reads it back from project 1 (`PRJ-2026-001`, backdated 100 days by the seed).
It refuses outside `IS_DEMO` and in a read-only tab, is all-or-nothing, and a failure never stops the sandbox opening (caught in `seedSampleData`). A demo tab left open past midnight checks the day again (`watchDemoDay` in `app.js`: on `visibilitychange`, `focus` and once a minute, never while a dialog is open, because an Edit dialog would send back the dates it showed), so what a person adds the next morning is not moved a second time (`test/browser/demo-dates.spec.js`, a fake clock). A day that would leave the years 1000-9999 is left as it is. A new date column in the seed needs a name of that shape, or it goes stale
(`test/unit/demo-dates.test.js` compares the whole database before and after).

Booking durations are minute arithmetic on `'HH:MM'` strings on a single day — no `Date` objects
involved. `UI.timeToMinutes`, `UI.hoursBetween` and `UI.billableStaffHours` (the 1-hour floor,
rounding up) live in `ui.js` precisely so `app.js`'s cost calculator and `reports.js`'s
aggregations count hours identically. Never fork a second copy: a report that disagrees with the
booking modal about money is worse than no report.

### Reports: aggregation lives in one place, screen and export both read it

`js/reports.js` (`window.Reports`) owns the Reports & Utilization screen. Its aggregation
functions are the single source for both the rendered tables and `Exports.exportReportsXlsx`, so an
exported figure can never drift from the on-screen one. Two rules it encodes, both inherited from
elsewhere in the app and both worth restating in any new aggregation:

- **Occupancy excludes all cancelled bookings** (`is_cancelled = 1`) — a cancellation frees the
  slot (see `findConflicts` in `js/commands-bookings.js`), so the instrument was never held.
- **Money follows the Project Costs rule**: a row counts unless `is_cancelled && !billing_retained`.

Two data-model traps: `meeting_staff.start_time = ''` means *the whole booking window*, not zero
(so a naive `SUM` over those columns reports ~0), and `meetings.project_id` is nullable, so
anything grouping by project needs a `LEFT JOIN` and a "Facility-wide" label or it silently drops
rows. Retired people/instruments and archived projects **do** appear in reports — that's the point
of keeping them — labelled via `UI.retiredName`.

### Confirmation dialogs: the red button is Cancel

`UI.confirmModal(title, body, { danger, confirmText, cancelText })`. On a `danger` dialog the
**Cancel** button carries `btn-danger` and the action button is `btn-secondary` — colour draws
the eye, and on a dialog meant to prevent an accident that attention belongs to the safe way out.
Always pass `confirmText` naming the actual verb ("Delete", "Retire", "Archive") rather than
leaving the generic "Confirm". Non-destructive confirmations keep neutral Cancel / primary Confirm.

### UI text: Title Case for controls, sentence case for sentences

One rule, so a screen never mixes both styles in the same row of buttons:

- **Title Case** for anything the user acts on or reads as a column heading — buttons, `<th>`
  cells, form labels, tab and nav items, dialog and card titles, menu items, and select options
  that name a thing. `Save Booking`, `Assign People`, `Billed Hours`, `Display Grants By`.
- **Sentence case** for anything that reads as prose — help and hint text, placeholders, toasts,
  confirmation-dialog bodies, empty states, validation and conflict messages, sentence-shaped
  tooltips. `This slot is already booked.`, `Nothing here yet — add your first project.`
- Inside Title Case, keep short joining words lowercase unless they are first or last: *a, an,
  and, as, at, but, by, for, from, in, nor, of, on, or, per, the, to, vs, with*. Acronyms stay as
  they are (PI, XLSX, PDF, DOCX, JSON, PWA, VAT).
- A confirmation dialog's `confirmText` is a control, so it is Title Case and names the verb
  ("Delete", "Retire", "Archive") — see the section above.

**The trap:** plenty of user-visible strings are also data. A vocabulary value, a `data-act`
name, an XLSX sheet name, anything compared with `===` or used as an object key — recapitalising
one of those changes behaviour, silently, with no error. Before changing any string's case, grep
the exact text across `js/`: if it appears anywhere but the one place that renders it, leave it
alone. Category and status values stored in the database are display strings *and* comparison
targets, so they keep whatever case the data already has.

Prose in `docs/` and `README.md` is written for facility managers, not developers: no CRUD,
schema, join table, denormalized, boolean, modal (say "dialog"), or foreign key. Explain a rule
by what it does for the reader.

### Modal system

`UI.openModal(html, onMount)` injects a `.modal` into a `.modal-dim` overlay; `data-act="close"`
(handled generically in the dispatcher) closes the topmost modal, and `Esc` does the same via a
global listener. Modals are built as template-string HTML (see any `newX`/`editX` function in
`app.js` for the pattern), optionally with an `onMount(modalEl)` callback for wiring up
non-declarative behavior (e.g. token pickers, rich-text editors) after insertion.

### Stored text is never trusted as HTML

Every text a screen shows was typed by a person, restored from a backup or written by an older version, so any of it may be hostile. The rules:

- **Everything interpolated into a template string is escaped with `esc()`**: text nodes, `title=`, `value=`, `data-*=`, `aria-label=`, `style=`, option values.
  That includes what looks harmless: a TEXT column that holds a date or a time, a number column (SQLite stores text in any column), a colour, a status used
  as a class name. A figure that is a number is `esc(String(n))` or comes from a helper that returns safe text (`UI.fmtMoney` drops markup characters from
  the currency symbol, because it is stored text and many callers do not escape a money figure).
- **A web address becomes a link only through `UI.isSafeUrl`** (http and https only, so a `javascript:` address is plain text) and is then escaped; a DOI
  link is built from `UI.doiUrl`, which always starts with `https://doi.org/`.
- **A stored note is HTML and goes through `UI.sanitizeHtml`/`UI.noteHtml` before it reaches the page**; to read its text, parse it in an inert document
  (`new DOMParser().parseFromString`), never assign it to a live element's `innerHTML` (an `<img>` in it loads and runs its `onerror`: Email Attendees did).
- **The proof is `test/browser/stored-text-hostile.spec.js`**: it reads every table and column from `sqlite_master`, plants hostile text in them (text
  columns together, each date column alone, the number columns, the address columns with a script address and with a safe address and a hostile tail),
  visits every screen and opens every dialog, and asserts that no script ran (`window.__pwned`), that no element was made from stored text and that no page
  error was thrown. A new table or column is covered without a line; a new screen or dialog needs to be added to its visit. `time-order-keys.test.js` is the
  neighbouring scan for times.

### Versioning: two places, not one

`?v=X.Y.Z` cache-busting query strings on every `<script>`/`<link>` tag in `index.html`, mirrored
in `sw.js` (`CACHE_VERSION` and `PRECACHE_URLS`), must be bumped together on **any** JS/CSS
change — otherwise the service worker keeps serving stale cached assets and changes won't appear
without a hard refresh. The number of `js/` files is not typed anywhere: `test/unit/versions.test.js` reads the folder and
requires `index.html` to carry one `?v=` tag per file plus one for the stylesheet, every file to be
loaded, `commands.js` after `ui.js`, every `commands-*.js` after it and before `views.js`, and
`app.js` last — so a new `js/` file needs its `<script>` tag and its `sw.js` entry or that test
fails. This version string is **independent** from `window.APP_VERSION` in
`js/consts.js`, which drives the "Version:" text shown in the app's own Settings screen — bump
both (and the connector's own three: `connector/manifest.json` `version`, `HELPER_VERSION` in `connector/server.js` and a rebuilt `connector/dist/core-facility-connector.mcpb`, see "Assistant connector"), and add a `CHANGELOG.md` entry (this project's convention: one `## [X.Y.Z] — date` section
per version, with `### Added`/`Changed`/`Fixed` subsections) matching whichever version
`APP_VERSION` ends up at.

`docs/index.html` (the hosted release-notes page) is **half live, half hand-written** — don't
assume it updates itself.

Derived from `CHANGELOG.md` at load time, so these look after themselves: the `## Full changelog`
section, the `#footer-version` string, and the `#hero-release` version+date inside the
`Release X.Y.Z · DD Mon YYYY` eyebrow. All three come from the newest `## [x.y.z] — YYYY-MM-DD`
heading, parsed by the script at the bottom of the file. The static text inside those spans is
only a no-JS fallback; leave it be.

Hand-written per release, and genuinely easy to forget: the hero **lede**, the `Highlights`
**cards**, and the `In detail` **feature blocks**. Update them whenever a release changes behaviour
enough to warrant a card or a screenshot. `In detail` blocks reference `docs/screenshots/*.png`
with an `onerror` handler that adds a `.pending` class, so a block may be written before its
screenshot exists and degrades gracefully until one is added — and screenshot **numbering is
sequential across the whole directory**, so check the highest existing number before picking one
rather than assuming a free filename means a free slot. That section's own sub-head says it is for
"the changes worth a screenshot": a fix with nothing to show (a caching bug, say) belongs in a
Highlights card, not a feature block, which would otherwise leave an empty image column.

A docs-only change needs no version bump and no `CHANGELOG.md` entry — the versioning rules above
are about cache-busting the app shell, and this page isn't part of it.
