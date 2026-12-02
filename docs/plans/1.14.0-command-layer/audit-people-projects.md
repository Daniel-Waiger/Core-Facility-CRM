# Audit: PEOPLE / TRAINING / PROJECTS / MILESTONES (+ project links) — pre-extraction rule inventory

Baseline: commit 8f71ff7. **All `app.js:NNNN` references are to `git show HEAD:js/app.js`** (saved verbatim at
`.../scratchpad/audit/app.HEAD.js`) and `db.js:NNNN` to `git show HEAD:js/db.js` (`db.HEAD.js`). The live working
tree was being edited by someone else while this audit ran (`js/app.js` and `js/db.js` modified, new
`js/commands.js`, `js/commands-people.js`) so working-tree line numbers have drifted by ~37-42 lines; I did not read
or rely on those edits.

Evidence labels: **RAN** = executed the real HEAD `app.js`/`db.js` (scratchpad `harness.js` + `probe2/3/4.js`, fake
modal object feeding the real save function, real sql.js, FK pragma ON, real `DB.transaction`; outputs in
`probe2.out`, `probe3.out`, `probe4.out`, DB-level in `probe1.js`). **TRACED** = read the code path, did not execute.
**UNVERIFIED** = inferred (browser behaviour, etc.).
Not run in a real browser: dialog rendering, stacking, `<select>` default-selection behaviour.

No ADMIN-gated rule exists anywhere in this domain (`grep admin-mode` hits only billing/settings code at
app.js:2553, 3522, 3825, 4044, 4346, 4993). Person billing `rate` is editable by anyone.

Cross-cutting plumbing every operation shares:
- Click -> `handleAct` (app.js:1310) -> function; any thrown error goes to `handleActError` (app.js:1303): `err.dbReadOnly`
  is swallowed silently (db.js:1385 `assertWritable` already toasted), anything else toasts
  `Something went wrong and nothing was saved: <raw sqlite message>` and leaves the dialog open. Raw messages seen (RAN):
  `FOREIGN KEY constraint failed`, `NOT NULL constraint failed: milestones.project_id`,
  `UNIQUE constraint failed: projects.code`.
- `DB.run` (db.js:1909) = `assertWritable()` + prepared statement + `markDirty()`. **`INSERT OR IGNORE` suppresses NOT NULL
  and PK violations but NOT foreign-key violations** (RAN, probe1): a nonexistent id throws; a `NaN` id (bound as NULL) is
  silently skipped.
- `DB.transaction` (db.js:1955) is synchronous only, **rejects nesting** (throws). A command that calls another
  transactional command inside its own transaction will throw. (npSave inlines a person INSERT rather than calling pSave
  for exactly this reason.)
- IDs arrive from `data-*` attributes as **strings**; the DB coerces them through INTEGER affinity. Commands receive numbers.
- `ctx.project` (set only by `applyRoute` for the `project` route, app.js:365; `onHashChange` app.js:~396 validates the
  project exists before routing) is read by: `setProjectStatus` 1817-1818, `archiveProject` 1832, `restoreProject` fallback
  1905, `addMilestone` 1986 (-> button `data-project-id`), `msSave` fallback 2001, `addProjectPerson` 2698/2707/2719,
  `appPersonSave` fallback 2729, `removeProjectPerson` 2738, `addProjectInstrument` 2744/2764, `appInstSave` fallback 2772,
  `removeProjectInstrument` 2780, plus dispatcher fallbacks 1414/1418. `ctx.person` and `ctx.instrument` are **not read** by
  any function in this domain (trainee id comes from `data-person-id`). Functions with NO id parameter (`archiveProject`,
  `setProjectStatus`, `removeProjectPerson`, `removeProjectInstrument`, `addProjectPerson`, `addProjectInstrument`) need an
  explicit `projectId` in the command layer.

---------------------------------------------------------------------------------------------------------------------

## 1. PER-OPERATION DETAIL

### 1.1 PEOPLE

#### addPerson / pSave — create person (app.js:2142 / 2174; case `p-save` 1463; `_personSavedCallback` 11,2143,2198)
(a) Inputs (all read from `UI.topModal()`):
| element | type | normalisation |
|---|---|---|
| `#p-name` | text | `.trim()` |
| `#p-type` | vocab `<select>` (`PERSON_TYPES`, placeholder value `''`) | raw `.value`, **no trim, no default** |
| `#p-org` | list `<select>` (orgNames(), `— None —` = `''`) | `.trim()` |
| `#p-dept` | list `<select>` (deptNames()) | `.trim()` |
| `#p-email` | `type=email` | `.trim()` (no format check) |
| `#p-mobile` | `type=tel` | `.trim()` |
| `#p-campus` | text | `.trim()` |
| `#p-note` | text | `.trim()` |
| `#p-is-staff` | checkbox | `? 1 : 0` |
| `#p-rate` | `type=number min=0 step=any` | `Number(v) \|\| 0` (so `"abc"`/`""` -> 0; `"Infinity"` -> Infinity, stored: RAN) |
(b) Checks in order: 1. name empty -> `Name required` (2179, field gets `is-invalid`). 2. `rejectNegative(rate,'Rate')` (2189,
helper 2890) -> `Rate cannot be negative`. Nothing else: no type/org/email/duplicate-name check (RAN: type `''`, `'Wizard'`, duplicate
`Alice` all stored; rate `'abc'` -> 0).
(c) Writes: single `INSERT INTO people (name,type,organization,department,email,note,is_staff,rate,mobile,campus)` (2191) — not
transactional; `rate_unit` stays default `'hour'`, `is_retired` 0. Then `SELECT last_insert_rowid()` (2192). Side effects:
`UI.closeDim`, toast `Registered <name>`, then **either** `_personSavedCallback(newId)` (cleared first) **or** `refresh()`.
No `DB.addVocab` is called (ORG/DEPT/PERSON_TYPES values are persisted only at pick time by `list-save`/`vocab-save`). Callback
users: `editProjectAddPerson` (1750 -> reopens Edit Project with new PI preselected) and `bookingAddPerson` (adds a picker badge).
`addPerson(cb)` always overwrites `_personSavedCallback` (incl. with `null`), so a cancelled open does not leak into the next
`addPerson()` (TRACED; RAN-simulated in probe4 — the "leak" shown there was my contrived call order, not reachable from the UI).

#### editPerson / pEditSave — edit person (2207 / 2240; case `p-edit-save` 1465)
(a) Same ten fields with `pe-` ids; `id` from `data-id` (string). `#pe-rate` -> `Number(v)||0`. Vocab select for type **retains
an unknown current value** (vocabField 116-125); `pe-org`/`pe-dept` retain current via `listPickerField` 143-148.
(b) Checks: name empty -> `Name required` (2243); `rate < 0` -> `Rate cannot be negative` (2254; inline, not via rejectNegative,
same text). **No existence check on `id`** (RAN: nonexistent id -> `Person updated`, nothing written).
(c) Writes inside `DB.transaction` (2263): `UPDATE people SET name,type,organization,department,email,note,is_staff,rate,mobile,campus WHERE id=?`
(**every field overwritten from the form**; a blank field blanks the column — RAN: blank type/org/email wiped; `is_retired`
untouched), then `if (before && before.name !== name) DB.refreshAttendeesForPerson(id)` (2271; db.js:2423 -> per meeting
`UPDATE meetings SET attendees=<names from meeting_people>`). `before` is read just before the transaction (2259). Post: closeDim,
toast `Person updated`, `refresh()`.

#### retirePerson — retire OR delete (async, 2286; case 1466)
Reads `SELECT name,is_staff` (is_staff unused), returns silently if the person does not exist. `refs = DB.countPersonRefs(id)` (db.js:2246).
Branch `!refs.total` (2290): confirm `Delete Person` (danger, confirmText `Delete`, body `"<name>" isn't referenced by any project, milestone, booking or training record, so there's no history to keep. Delete permanently?`)
-> in one `DB.transaction` (2305): `DELETE instrument_staff WHERE person_id`; `DELETE grant_users WHERE person_id`;
`UPDATE service_entries SET person_id=NULL`; `DELETE person_instrument_training WHERE person_id`; `UPDATE person_instrument_training SET trainer_id=NULL WHERE trainer_id`;
`DELETE people WHERE id`. Toast `Person deleted`, `refresh()`.
Else branch: confirm `Retire Person` (neutral, confirmText `Retire`, body `"<name>" is <PI on N project(s), on N project team(s), owner of N milestone(s), an attendee on N booking(s), billable staff on N booking(s), performing staff on N service entr(y/ies), trained on N instrument(s)>. Those records are history and are kept exactly as they are — retiring only labels them "(Retired)" and stops them being offered for new work. Nothing is deleted, and you can restore them at any time.`)
-> `DB.setRetired('people', id, true)` (db.js:2491: `UPDATE people SET is_retired=1, retired_at=datetime('now')`), toast `<name> retired`, `refresh()`.
Declining either confirm is a no-op. **One function, two outcomes, chosen by a live count — a command named "retire" must never fall into the delete branch.**
Calling it on an already-retired person re-runs the Retire dialog and overwrites `retired_at` (TRACED).

#### restorePerson (2346; case 1467)
Existence check (silent return if absent) -> `DB.setRetired('people', id, false)` (`is_retired=0, retired_at=''`) -> toast `<name> restored` -> `refresh()`.
No check that the person was retired (RAN: restore of a non-retired project/person succeeds with the toast).

### 1.2 TRAINING (Person Profile)

#### openTrainingModal / trainingSave (2359 / 2401; cases 1468-1470)
(a) Inputs: `data-id` (`''` = create), `data-person-id` -> `Number(personId)` (2425 `const pid`), `#tr-instrument` select -> `Number(v)||0`,
`#tr-level` select -> raw, `#tr-trained-on` `type=date` -> raw string (default today), `#tr-expires-on` `type=date` -> raw `''` if blank,
`#tr-trainer` select -> `Number(v)||null`, `#tr-note` -> trim.
(b) Checks in order: 1. instrumentId falsy -> `Choose an instrument` (2406). 2. trainedOn empty -> `Training date required` (2414). 3. `expiresOn && expiresOn < trainedOn` (**JS string comparison**) -> `Expiry cannot be before the training date` (2420).
Nothing else (RAN: level `'Super Duper'`, trained_on `'garbage'`, expires `'zzz'`, self-trainer, retired trainee, retired instrument all accepted).
(c) Writes (no transaction): edit (`id` truthy): `UPDATE person_instrument_training SET instrument_id,level,trained_on,trainer_id,expires_on,note WHERE id` (2428) — **`person_id` never rewritten, nonexistent id is a silent no-op with toast `Training record saved`** (RAN). Create: `INSERT ... (person_id,instrument_id,level,trained_on,trainer_id,expires_on,note)` (2433). DB: FK on person/instrument/trainer (RAN: nonexistent -> raw `FOREIGN KEY constraint failed` via handleActError; `NaN` person -> `NOT NULL constraint failed`), **no UNIQUE** (duplicate rows allowed, RAN). Post: closeDim, toast `Training record saved`, `refresh()`.

#### removeTraining (2443; case 1471)
Join `person_instrument_training t JOIN instruments i` (silent return if missing). Confirm `Remove Training Record` (danger, confirmText `Remove`, body `Remove the <level> training record on "<instrument>"? This cannot be undone.`) -> `DELETE FROM person_instrument_training WHERE id` (no child tables) -> toast `Training record removed` -> `refresh()`.

### 1.3 PROJECTS

#### generateProjectCode (1540)
`PRJ-<YY><MM>-<NNN>` from **local** `new Date()`; `SELECT code FROM projects WHERE code LIKE 'PRJ-YYMM-%'`, regex `-(\d+)$`, max+1 zero-padded to 3 (RAN: with `PRJ-2612-099` present -> `PRJ-2612-100`). Not in a transaction with the INSERT; uniqueness backstop is only `projects.code UNIQUE` (db.js:10, case-sensitive).

#### newProject / npSave — create project (1554 / 1625; cases 1412-1413)
(a) Inputs: `#np-title` trim; `#np-pi` select (non-retired people only) -> `Number(v)` or null; inline new person `#np-p-first`,`#np-p-last` trim (-> `fullName = "first last".trim()`), `#np-p-type` (vocab select, default `PI`, raw), `#np-p-org` (list select, trim), `#np-p-email` trim; code = `generateProjectCode()` (not user input); `#np-status` vocab select `STATUS` (default `Initiated`, placeholder `''` selectable) raw; `#np-priority` plain select `C.PRIORITY` default `Medium`, raw; `#np-modality`,`#np-funding`,`#np-sample` vocab selects raw (`''` selectable); `#np-grant` select (non-retired grants) -> `Number(v)` or null (element optional); flags = `[data-flag].on` chips from `C.FLAGS` -> `.join(',')`; `#np-start` date default today -> `||null`; `#np-end` -> `||null`; `#np-tags` trim; `#np-notes` textarea trim.
(b) Checks: only `title` empty -> `Project title is required` (1628). Everything else unchecked (RAN: status `Nonsense`/`''`, priority `Urgent`, start `2026-13-45`, end before start, grant `888` nonexistent, retired PI id, flag text containing a comma all stored).
(c) Writes in ONE `DB.transaction` (1661): (i) if `pFirst||pLast`: `INSERT INTO people (name,type,organization,email)` (**no department/mobile/campus/note/is_staff/rate**; no duplicate or non-empty-type check), `piId = last_insert_rowid()` — **overrides the PI `<select>` silently** (RAN); (ii) `INSERT INTO projects (title,code,status,priority,pi_id,grant_id,modality,funding,sample,flags,start_date,end_date,tags,notes)`; (iii) `SELECT id FROM projects WHERE code=?`; (iv) `if (piId && inserted) INSERT OR IGNORE INTO project_people (project_id,person_id,'Principal Investigator')`. Any throw (RAN: nonexistent PI -> FK on step iv) rolls back **including the just-created person**; toast `Could not create project: <msg>`, dialog stays open. Success: toast `Registered <fullName> (<type>)` (only if a person was created), closeDim, toast `Project created successfully`, `route('project', id)`. No vocab additions, no instruments/milestones created.

#### editProject / epSave — edit project (1691 / 1756; cases 1414-1415; `ep-add-person` 1416 -> editProjectAddPerson 1750)
(a) Inputs `ep-*`: `#ep-title` trim; `#ep-code` trim `|| generateProjectCode()` (blank regenerates, 1762); `#ep-status`,`#ep-priority`; `#ep-pi` (all non-retired people **plus the current PI even if retired**, 1698; with `selectPersonId` the "current" is the newly registered person instead) -> `Number(v)` or null; modality/funding/sample; `#ep-grant`; flags chips; `#ep-start`,`#ep-end` -> `||null`; `#ep-tags`,`#ep-notes` trim. `id` = `data-id` string.
(b) Checks: title empty -> `Title is required` (1759; note the different wording from npSave). Nothing else.
(c) Reads `priorPiId` (1761). `DB.transaction` (1782): `UPDATE projects SET title,code,status,priority,pi_id,grant_id,modality,funding,sample,flags,start_date,end_date,tags,notes,updated_at WHERE id` (**all fields overwritten; `is_archived` untouched**). Then PI sync: `if (priorPiId && priorPiId !== piId)`: if that person's `project_people.role === 'Principal Investigator'` -> **DELETE their membership row** (1796-1800); `if (piId)` -> `INSERT ... 'Principal Investigator' ON CONFLICT(project_id,person_id) DO UPDATE SET role='Principal Investigator'` (**overwrites an existing role, e.g. Postdoc**). RAN: PI Alice->Sam removed Alice's membership and left Sam as PI; PI->blank deleted the PI row and nulled `pi_id`; nonexistent project id with no PI -> `Project updated` (silent no-op); with PI -> `Could not save project: FOREIGN KEY constraint failed`; duplicate code -> `Could not save project: UNIQUE constraint failed: projects.code` (rolled back). Post: closeDim (top modal only), toast `Project updated`, `refresh()`.
Quirk (TRACED): `ep-add-person` -> `addPerson(cb)` -> after save `editProject(projectId, newId)` opens a **second** Edit Project dialog on top of the first (modals stack); the original stays open underneath with stale values. The same `ep-add-person` button also lives in the *Add Team Member* dialog (2707) and lands in Edit Project, not back in Add Team Member.

#### setProjectStatus (1816; case 1417)
Input `status` = `data-status` of a button generated from `DB.vocabList('STATUS')` (views.js:380) or any string. `if (!ctx.project) return`. `UPDATE projects SET status=?, updated_at=datetime('now') WHERE id=ctx.project`; toast `Status updated to <status>`; `refresh()`. No validation, no existence check (RAN: `Bogus` stored; nonexistent project id -> success toast, no row). Does not touch `is_archived`; `Archived` is just a string in `CONST.STATUS` (consts.js:19).

#### archiveProject — archive OR delete (async, 1831; case 1419, **reads `ctx.project`**)
Reads `title,is_archived`; silent return if missing. `refs = DB.countProjectRefs(pid)` (db.js:2367; counts team, instruments, milestones, bookings, service entries, files, custom fields, outputs; `billed` = money following the Project Costs rule).
`!refs.total` (1835): confirm `Delete Project` (danger, `Delete`, body `"<title>" has no team, instruments, milestones, bookings, files or custom fields recorded against it, so there's no history to keep. Delete permanently?`); collects upload paths `SELECT path FROM files WHERE project_id AND kind='upload'`; transaction (1857): `DELETE files`, `DELETE service_entries`, `DELETE project_outputs`, `DELETE projects WHERE id`; **after** commit `await DB.deleteUploads(paths)` (failure toast `Project deleted, but some of its attached files could not be fully cleared from local storage.`); toast `Project deleted`; `route('projects')`.
Else: confirm `Archive Project` (neutral, `Archive`, body `"<title>" holds <N team member(s), N assigned instrument(s), N milestone(s), N booking(s), N service entr(y/ies), N file(s), N custom field(s), N research output(s)>.[ It carries $X of billing (bookings and service entries), which stays on the record.] Archiving keeps all of it exactly as it is and only takes the project out of the active registry — nothing is deleted, and you can restore it at any time.`) -> `DB.setProjectArchived(pid,true)` (db.js:2483: `is_archived=1, archived_at=datetime('now'), updated_at`), toast `Project archived`, `route('projects')`.
Already-archived project: the Archive button is hidden in the UI (views.js:368) but the function has no guard — it re-confirms and **resets `archived_at`**; if such a project somehow had zero refs it would be deleted (RAN: re-archive of an archived project succeeded). Count is taken **before** the confirm and the branch is decided on that stale count (TOCTOU, TRACED).

#### restoreProject (1904; case 1420)
`pid = id || ctx.project`; existence check; `DB.setProjectArchived(pid,false)`; toast `<title> restored`; `refresh()`. No archived-state check (RAN: restore of a live project -> `Live restored`).

#### duplicateProject (async, 1917; case 1418)
`SELECT * FROM projects WHERE id` -> missing: toast `Project not found`. Confirm `Duplicate Project` (default Confirm/Cancel, **no confirmText**, body `Create a copy of "<title>" as a new template? This copies the project details, team, assigned instruments, custom fields, and milestones (reset to pending, dates cleared). Bookings and files are not copied.`).
Writes (**no transaction**, 1929-1960): `newCode = generateProjectCode()`; `INSERT INTO projects (title,code,status,priority,pi_id,modality,funding,sample,flags,start_date,end_date,tags,notes)` with title `<src> (Copy)`, status forced `'Initiated'`, dates null, **`grant_id` not copied (NULL)**, `pi_id`,`priority`,`flags`,`tags`,`notes`,`modality`,`funding`,`sample` copied, `is_archived` default 0. Then per source row: `INSERT OR IGNORE project_people (all rows incl. retired people, same role)`, `INSERT OR IGNORE project_instruments (incl. retired instruments)`, `INSERT kv`, and for each milestone: `INSERT milestones (name, due_date NULL, 'pending', note)` + `INSERT OR IGNORE milestone_owners` / `milestone_instruments` copied from the source milestone (incl. retired). Outputs, service entries, files, bookings not copied. Post: toast `Project duplicated`, `route('project', newId)`. RAN: duplicating an **archived** project with a **retired PI/team/owner/instrument** yields a live, non-archived project carrying all of them.

### 1.4 PROJECT LINKS

#### addProjectPerson / appPersonSave (2697 / 2723; cases 1478-1479)
(a) Inputs: `#app-person-id` select -> `Number(v)`; `#app-person-role` vocab select `ROLE` (placeholder `''`) -> `.trim()`; `projectId = Number(button data-project-id) || ctx.project` (2729).
(b) Checks: `!personId` -> `Please select a person` (2726). Dialog-open side: the button is `disabled` when nobody is available (2719) and the select shows `-- No available unregistered people --`.
(c) `INSERT OR REPLACE INTO project_people (project_id,person_id,role)` (2731): **REPLACE overwrites the role of an existing member** (RAN: re-adding the PI with role `Postdoc` rewrote the role to `Postdoc` and left `projects.pi_id` unchanged). FK checked (RAN: nonexistent person -> raw FK error). Post: closeDim, toast `Team member added`, `refresh()`.

#### removeProjectPerson (2737; case 1480)
`DELETE FROM project_people WHERE project_id=ctx.project AND person_id=?`; toast `Member removed`; `refresh()`. **No confirm, no existence check, no side effects**: leaves `projects.pi_id` pointing at the removed person, leaves `milestone_owners` (RAN: pi_id stayed 1 with an empty team). With `ctx.project` null it runs `WHERE project_id=NULL` (no-op) and still toasts.

#### addProjectInstrument / appInstSave (2743 / 2768; cases 1481-1482)
(a) `#app-inst-id` -> `Number(v)` (no zero check); `projectId = Number(data-project-id)||ctx.project`.
(b) Dialog-open: if no non-retired, unassigned instrument remains -> toast `All facility instruments are already assigned.` (warning) and **no dialog** (2748). Save: no checks.
(c) `INSERT OR IGNORE INTO project_instruments` (2773). RAN: duplicate silently ignored but still toasts `Instrument assigned`; `NaN` silently ignored with the same toast; `0`/nonexistent -> raw FK error; retired instrument accepted. Post: closeDim, toast, `refresh()`.

#### removeProjectInstrument (2779; case 1483)
`DELETE FROM project_instruments WHERE project_id=ctx.project AND instrument_id=?`; toast `Instrument unassigned`; `refresh()`. No confirm / checks (milestone_instruments untouched).

### 1.5 MILESTONES

#### addMilestone / msSave (1968 / 1993; cases 1454-1455)
(a) `#ms-name` trim; `#ms-due` date (default today) -> `||null`; `#ms-status` plain select `C.MS_STATUS` (`pending|in-progress|done`, no placeholder) raw; `#ms-note` trim; owners = chips `[data-owner].on` (people with `is_retired=0`, **all people, not just the project team**, 1969) -> `Number`; instruments = chips `[data-inst].on` (instruments `is_retired=0`, **not limited to the project's instruments**, 1970) -> `Number`; `pid = Number(button data-project-id) || ctx.project` (2001).
(b) Checks: name empty -> `Milestone title required` (1996). Nothing else: no project existence/archived check, no date check, no status check (RAN: archived project 2 received a milestone with due `2026-02-30`, status `weird`, a retired owner and a duplicate owner id).
(c) One `DB.transaction` (2009): `INSERT milestones (project_id,name,due_date,status,note)`; `mid=last_insert_rowid()`; per owner `INSERT OR IGNORE milestone_owners`; per instrument `INSERT OR IGNORE milestone_instruments`. RAN: nonexistent project -> FK throw (rolled back, `handleActError` message); null project -> `NOT NULL constraint failed: milestones.project_id`. Post: closeDim, toast `Milestone added`, `refresh()`.

#### editMilestone / msEditSave (2030 / 2065; cases 1456-1457)
(a) `mse-*` ids as above; chips: **people = non-retired OR already owner (2039); instruments = non-retired OR already assigned (2041)**; `id` string.
(b) Checks: name empty -> `Milestone title required` (2068). No existence check on `id` (RAN: nonexistent id -> `Milestone updated`).
(c) Transaction (2077): `UPDATE milestones SET name,due_date,status,note,updated_at WHERE id` (**`project_id` never changes**), `DELETE milestone_owners WHERE milestone_id`, `DELETE milestone_instruments WHERE milestone_id`, then re-insert whatever chips are `.on` (`INSERT OR IGNORE`). **Whole-set replacement**: RAN with empty owner list -> all owners (including a retired one) wiped. Post: closeDim, toast `Milestone updated`, `refresh()`.
Note: `editMilestone` select for status is a plain `<select>` — a stored status not in `C.MS_STATUS` shows the first option and is rewritten on save (UNVERIFIED browser default-selection).

#### openMilestoneStatusPicker (2098; case `toggle-ms-status` 1458)
Existence check (silent return). Buttons from `C.MS_STATUS`; click -> `UPDATE milestones SET status=<btn.dataset.status>, updated_at WHERE id` (no validation of the string, no txn), closeDim, toast `Milestone marked <status>` (raw key, e.g. `in-progress`), `refresh()`.

#### msDel (async, 2126; case 1459)
Existence check (silent return). Confirm `Delete Milestone` (danger, `Delete`, body `Delete milestone "<name>"? This cannot be undone.`) -> **no transaction**: `DELETE milestone_owners`, `DELETE milestone_instruments`, `DELETE milestones` -> toast `Milestone removed` -> `refresh()`.

### 1.6 SHARED FIELD HELPERS

- `vocabField` (116): `<select class=vocab-select>`: options = `DB.vocabList(category)` (db.js:2015: `CONST[category]` defaults + `vocab` rows, deduped, hidden values removed, `'Other'` always last and **only a trigger**) + the record's current value if unknown and not `'Other'`; first option `''` (placeholder) always selectable. Global `change` listener (app.js:1252) turns selecting `Other` into the Add dialog and snaps back to `data-prev`. Save functions never validate against the list.
- `openAddVocab`/`vocabSave` (200 / 215): input `#vocab-new-value` trim, empty -> `A value is required` (220); `DB.addVocab(category,value)` (db.js:2032: trim, empty ignored, `INSERT OR IGNORE INTO vocab(category,value)`, `UNIQUE(category,value)` case-sensitive, **any category string accepted**) -> closes dialog -> injects+selects the option in the parent select, dispatches `change` (or `refresh()` if no parent select, as for the project page's "Add Status") -> toast `Added "<value>"`.
- `openAddListValue`/`listAddSave` (159 / 171): same required check (176); persists to `vocab` only if a `category` was passed (`ORG`/`DEPT`); no duplicate/case check; injects option.
- `distinctPeopleCol`/`orgNames`/`deptNames` (79-92): `SELECT DISTINCT <col> FROM people` (case-sensitive) union `vocabList('ORG'|'DEPT')` (case-insensitive merge, first spelling wins).
- `listPickerField` (143): current value retained if absent. `rejectNegative` (2890): `Number(v) < 0` -> toast `<Label> cannot be negative`.
- `mountTokenPicker` (2977) is **not used by any operation in this domain** (milestones/projects/training use chips or `<select>`; it serves bookings, instruments, grants). Noted for the booking/instrument audits: `_setSelected` silently drops ids not in `items`, and `it.retired` hides an item only from the dropdown, not from an existing badge.
- `tagsField` (96): used by booking dialogs only; project tags are a plain trimmed text input with no `parseTags` normalisation.

---------------------------------------------------------------------------------------------------------------------

## 2. RULE INVENTORY

KIND: SAVE = checked in the save function; FORM = enforced only by what the form renders/allows; DB = schema or DB.* helper;
CONFIRM = needs a click-through; ADMIN = admin-gated (none in this domain); NONE = no rule exists although the UI implies one.
"Re-check?" column answers whether the save function repeats a FORM rule.

| id | rule (what executing code does) | file:line | KIND | re-check on save? |
|---|---|---|---|---|
| PP-01 | Person name must be non-empty after trim (create and edit); message `Name required` | app.js:2179, 2243 | SAVE | - |
| PP-02 | Person rate must not be negative; message `Rate cannot be negative`; evaluated AFTER `Number(v)\|\|0`, so non-numeric -> 0 passes and `Infinity` is stored (RAN) | app.js:2188-2189, 2252-2254 | SAVE | - |
| PP-03 | Rate input is `type=number min=0 step=any` | app.js:2166 (addPerson), 2232 (editPerson) | FORM | partial: negative only (PP-02); NaN/Infinity not |
| PP-04 | Person type offered = `vocabList('PERSON_TYPES')` (+ current value on edit); placeholder `''` is selectable; `Other` is a trigger, not storable via UI | app.js:116-125, 2150 (create), 2216 (edit) | FORM | **no** (RAN: `''` and `'Wizard'` stored; `'Other'` storable by a command) |
| PP-05 | Organization offered = `orgNames()` (people.organization ∪ vocab ORG) + current; free text only via "Add New" | app.js:79-91, 143-157, 2151 (create) | FORM | **no** (RAN `'NewLab'` accepted). Downstream hazard: group discounts/tiers/booking group filter are keyed by this exact string (db.js:186-205, listAllOrgNames db.js:2503) so `"Bio lab"` vs `"Bio Lab"` silently becomes a different group |
| PP-06 | Department offered = `deptNames()` + current | app.js:92, 2154 | FORM | no |
| PP-07 | Email `type=email` / mobile `type=tel` | app.js:2155, 2158 (create), 2221 (edit) | FORM | no (no format validation anywhere) |
| PP-08 | Facility-staff flag is a checkbox independent of the Type value `Facility Staff`; rate has no tie to the flag | app.js:2163-2166 | FORM | n/a (two separate notions, see Q-06) |
| PP-09 | `people.name` and `people.type` are NOT NULL (empty string passes) | db.js:29-44 | DB | - |
| PP-10 | Renaming a person recomputes `meetings.attendees` for every meeting they attend, only when the name actually changed, inside the edit transaction | app.js:2263-2271; db.js:2423 | SAVE | - |
| PP-11 | Edit saves overwrite all ten person fields (a blank clears the column); no existence check on id | app.js:2264 | SAVE | (RAN) |
| PP-12 | `pSave` hands the new id to `_personSavedCallback` when set, else refreshes; callback cleared before firing | app.js:2198-2203 | SAVE | - |
| PP-13 | Person with zero references is really deleted, otherwise retired (branch on `countPersonRefs().total`) | app.js:2290; db.js:2246 | SAVE (branch) / DB (counter) | - |
| PP-14 | `countPersonRefs` counts project_people, milestone_owners, meeting_people, meeting_staff, service_entries, projects.pi_id, training rows where the person is TRAINEE; it deliberately EXCLUDES instrument_staff, grant_users and trainer_id | db.js:2246-2262 | DB | - |
| PP-15 | Delete-person cleanup: instrument_staff, grant_users, service_entries.person_id->NULL, training rows (trainee), trainer_id->NULL, then people row, one transaction | app.js:2305-2318 | SAVE | - |
| PP-16 | Confirm `Delete Person` (danger, confirmText `Delete`, body "isn't referenced by any project, milestone, booking or training record…Delete permanently?") | app.js:2292-2296 | CONFIRM | - |
| PP-17 | Confirm `Retire Person` (neutral, confirmText `Retire`, body lists the reference counts then "Nothing is deleted, and you can restore them at any time.") | app.js:2335-2339 | CONFIRM | - |
| PP-18 | Retire/restore only flip `is_retired`/`retired_at`; never touch a join table; `setRetired` whitelists table names | app.js:2341, 2349; db.js:2491-2497 | DB | - |
| PP-19 | Restore has no state precondition; retire has none either (re-retire overwrites `retired_at`) | app.js:2346-2351 | NONE | RAN |
| PP-20 | Training: instrument required (`Choose an instrument`) | app.js:2403-2408 | SAVE | - |
| PP-21 | Training: trained-on date required (`Training date required`) | app.js:2412-2416 | SAVE | - |
| PP-22 | Training: if expires-on given, `expires >= trained_on` by **string compare**; message `Expiry cannot be before the training date`. Malformed dates compare lexicographically (`'a' < 'x'` rejects, `'zzz'` after `'garbage'` passes) | app.js:2419-2422 | SAVE | - |
| PP-23 | Training instrument offered = non-retired OR the one already on this record | app.js:2362 | FORM | **no** (RAN: retired instrument accepted) |
| PP-24 | Training trainer offered = (non-retired OR the current trainer) AND `id <> trainee`; staff listed first; **no staff / Super User requirement** | app.js:2363 | FORM | **no** (RAN: self-trainer accepted; retired-trainer TRACED: no check) |
| PP-25 | Training level offered = `C.TRAINING_LEVELS` (`Regular`, `Super User`); plain select, not extensible | app.js:2377; consts.js:14 | FORM | **no** (RAN `'Super Duper'` stored) |
| PP-26 | Trainee is not restricted: "Add Training" is shown for retired people; retired trainee accepted | views.js:913; app.js:2425 (`const pid`) | FORM (absence) | RAN |
| PP-27 | Training FKs: person_id/instrument_id CASCADE, trainer_id SET NULL; **no UNIQUE** so duplicate (person,instrument,level,date) rows allowed | db.js:246-256 | DB | RAN |
| PP-28 | Edit never changes person_id; update of nonexistent id is a silent no-op "saved" | app.js:2428 | SAVE | RAN |
| PP-29 | `trainingActiveOn`: blank trained_on = no start restriction; blank expires_on = never expires; string compare on `YYYY-MM-DD` | db.js:2298-2301 | DB | - |
| PP-30 | Confirm `Remove Training Record` (danger, `Remove`, body `Remove the <level> training record on "<instrument>"? This cannot be undone.`) | app.js:2450-2454 | CONFIRM | - |
| PP-31 | Project title required: `Project title is required` (create) / `Title is required` (edit) | app.js:1628, 1759 | SAVE | - |
| PP-32 | Create: code is generated `PRJ-YYMM-NNN` (max seq for the local month + 1); user cannot set it | app.js:1540-1552, 1640 | SAVE | - |
| PP-33 | Edit: blank code -> regenerate a new code; custom code accepted as typed (trim) | app.js:1762 | SAVE | - |
| PP-34 | `projects.code` UNIQUE (case-sensitive); violation surfaces only as the raw message `Could not save project: UNIQUE constraint failed: projects.code` (edit) / `Could not create project: …` (create) | db.js:10; app.js:1681, 1808 | DB | RAN |
| PP-35 | Status offered = `vocabList('STATUS')` (+ current on edit), placeholder `''` selectable; quick-status buttons the same list | app.js:1565, 1707; views.js:380 | FORM | **no** (RAN: `Nonsense`, `''`, `Bogus` stored; `setProjectStatus` has no check at all) |
| PP-36 | Status strings are comparison targets elsewhere: `'Active'` (app.js:5982 agenda), `'Completed'` (reports.js:1069, views.js:79), badge map views.js:262-264 | listed | FORM (semantic) | - |
| PP-37 | Priority offered = `C.PRIORITY` plain select, no placeholder, not extensible | app.js:1568, 1708 | FORM | **no** (RAN `'Urgent'` stored) |
| PP-38 | PI offered (create) = non-retired people only (any Type) | app.js:1555-1556 | FORM | **no** (RAN: retired id accepted) |
| PP-39 | PI offered (edit) = non-retired OR the current PI | app.js:1698-1699 | FORM | **no** |
| PP-40 | PI id has no FK (`projects.pi_id` plain INTEGER); existence is caught only because the follow-up `project_people` insert has a FK, which rolls the whole save back | db.js:19; app.js:1677, 1803 | DB | RAN |
| PP-41 | Inline "Register New Person" in New Project: created when first OR last name non-empty, becomes the PI and **overrides the PI select**; inserts only name/type/org/email (no dept/mobile/campus/note/staff/rate), no duplicate or type check | app.js:1631-1636, 1662-1668 | SAVE | RAN |
| PP-42 | New project's PI is added to project_people with role `Principal Investigator` (INSERT OR IGNORE) | app.js:1676-1678 | SAVE | - |
| PP-43 | Edit: changing PI deletes the OLD PI's project_people row only if its role is exactly `Principal Investigator`, and upserts the new PI with that role (overwriting any previous role) | app.js:1796-1805 | SAVE | RAN |
| PP-44 | New/edit project run in a single transaction (person + project + PI link; project + PI sync) | app.js:1661, 1782 | SAVE | - |
| PP-45 | Modality/funding/sample offered via vocab selects (placeholder `''`), saved raw | app.js:1597-1602, 1722-1726 | FORM | no |
| PP-46 | Grant offered = non-retired OR current (`grantSelectOptions`); `projects.grant_id` has no FK | app.js:5265-5270; db.js:8-27 (projects, no REFERENCES) | FORM | **no** (RAN: grant `888` nonexistent stored) |
| PP-47 | Flags offered = `C.FLAGS` chips, saved as `join(',')`; a flag containing a comma becomes several | app.js:1606, 1732, 1648 | FORM | no (RAN `'a,b,X'`) |
| PP-48 | Dates are `type=date` inputs; `''` -> NULL; **no start<=end rule anywhere** (RAN: end 2020, start `2026-13-45` stored) | app.js:1649-1650, 1772-1773 | FORM | no |
| PP-49 | Project edit does not verify the id exists (silent success without a PI, FK error with one) | app.js:1783 | SAVE (absence) | RAN |
| PP-50 | Project edit/create never touch `is_archived` | app.js:1783-1786 | SAVE | - |
| PP-51 | Project with zero references is really deleted, otherwise archived (`countProjectRefs().total`) | app.js:1835; db.js:2367 | SAVE (branch) / DB (counter) | - |
| PP-52 | Delete-project cleanup: files, service_entries, project_outputs, project; upload blobs deleted after commit | app.js:1857-1862, 1867-1873 | SAVE | - |
| PP-53 | Confirm `Delete Project` (danger, `Delete`, body "has no team, instruments, milestones, bookings, files or custom fields recorded against it…Delete permanently?") | app.js:1838-1842 | CONFIRM | - |
| PP-54 | Confirm `Archive Project` (neutral, `Archive`, body lists holdings + optional `It carries $X of billing…`) | app.js:1893-1897 | CONFIRM | - |
| PP-55 | Confirm `Duplicate Project` (default Confirm/Cancel, no confirmText, body describes what is copied) | app.js:1921-1924 | CONFIRM | - |
| PP-56 | Archive/restore flip `is_archived`/`archived_at`/`updated_at` only (join tables untouched); no state precondition either way | db.js:2483-2489; app.js:1899, 1908 | DB | RAN |
| PP-57 | Archived project is **not** write-protected: every milestone/team/instrument/status/edit save works on it; project page still shows every action button | app.js:1993-2027 etc.; views.js:368-374, 504, 526 | NONE | RAN |
| PP-58 | Dashboard/agenda counters and overdue feeds exclude archived projects (read side only) | views.js:40-71; app.js:5974-5982 | DB (query filter) | n/a |
| PP-59 | Duplicate: status reset `Initiated`, dates NULL, `grant_id` not copied, milestones reset `pending` with NULL due, retired people/instruments copied as-is, not transactional | app.js:1917-1964 | SAVE | RAN |
| PP-60 | Team add offered = non-retired AND not already on the team; button disabled when none | app.js:2699-2700, 2719 | FORM | **no** (RAN: retired person accepted; existing member's role REPLACED) |
| PP-61 | Team add requires a person (`Please select a person`) | app.js:2726 | SAVE | - |
| PP-62 | Team role offered = `vocabList('ROLE')`, placeholder `''` -> role `''` saved; `Principal Investigator` is selectable as a plain role and is NOT linked to `pi_id` | app.js:2715 | FORM | no |
| PP-63 | `project_people` PK (project,person): `INSERT OR REPLACE` overwrites role; FK on both ends | db.js:77-82; app.js:2731 | DB | RAN |
| PP-64 | Remove team member: no confirm, no state change elsewhere (pi_id and milestone ownership survive) | app.js:2737-2741 | NONE | RAN |
| PP-65 | Instrument link offered = non-retired AND not already linked; toast+no dialog when none left | app.js:2745-2751 | FORM | **no** (RAN: retired instrument accepted) |
| PP-66 | `project_instruments` PK dedupes (`INSERT OR IGNORE`); FK enforced; `NaN` silently skipped but toast says assigned | db.js:83-87; app.js:2773 | DB | RAN |
| PP-67 | Remove instrument link: no confirm, ignores milestone_instruments | app.js:2779-2783 | NONE | - |
| PP-68 | Milestone title required (`Milestone title required`), create and edit | app.js:1996, 2068 | SAVE | - |
| PP-69 | Milestone owners offered (create) = all non-retired people — **not limited to the project team**; instruments = all non-retired instruments — not limited to the project's instruments | app.js:1969-1970 | FORM | **no** (RAN: retired owner accepted on create) |
| PP-70 | Milestone owners/instruments offered (edit) = non-retired OR already assigned (selectable rule) | app.js:2039-2042 | FORM | **no** — and the save is a full replace, so omission silently deletes (RAN) |
| PP-71 | Milestone status offered = `C.MS_STATUS` (`pending`,`in-progress`,`done`) plain select / picker buttons; not extensible; `done` drives progress % and overdue logic | app.js:1978, 2050, 2106; db.js:1975-1987, 2019 | FORM | **no** (RAN `'weird'`; picker writes any string) |
| PP-72 | Milestone due date: `type=date` default today, `''` -> NULL; no range rule vs project start/end, no calendar validity (RAN `2026-02-30`) | app.js:1977, 2002, 2049 | FORM | no |
| PP-73 | Milestone belongs to a project via NOT NULL FK; `msSave` takes `data-project-id`, falls back to `ctx.project`; nonexistent/null -> raw DB error | db.js:93-102; app.js:2001 | DB | RAN |
| PP-74 | Milestone create/edit in one transaction; delete is NOT (three separate statements) | app.js:2009, 2077, 2134-2136 | SAVE | - |
| PP-75 | Confirm `Delete Milestone` (danger, `Delete`, body `Delete milestone "<name>"? This cannot be undone.`) | app.js:2129 | CONFIRM | - |
| PP-76 | Milestone dup owner/instrument rows collapse via PK + `INSERT OR IGNORE`; `NaN` ids silently skipped; nonexistent ids throw FK (create/edit rolled back) | db.js:103-112; app.js:2021-2022, 2086-2087 | DB | RAN |
| PP-77 | Vocab "Add New": value required (`A value is required`); `INSERT OR IGNORE` case-sensitive unique; any category string accepted | app.js:176, 220; db.js:176-180, 2032-2036 | SAVE / DB | - |
| PP-78 | Read-only second tab: every `DB.run`/`DB.transaction` throws and is swallowed after one toast | db.js:1385-1393, 1909, 1955 | DB | - |
| PP-79 | `DB.transaction` forbids nesting | db.js:1955-1960 | DB | - |
| PP-80 | Single `rate`/`rate_unit` columns: `rate_unit` is never written (always `'hour'`); rate edits are not admin-gated | db.js:40-41; app.js:2191, 2264 | NONE | - |

**Counts by KIND** (80 rows, counted by the first KIND shown in each row): SAVE 27 · FORM 26 · DB 15 · CONFIRM 7 · ADMIN 0 · NONE 5
(NONE = PP-19, 57, 64, 67, 80). Rows tagged "SAVE (branch) / DB (counter)" count as SAVE; "FORM (absence)/(semantic)" count as FORM.
Of the 26 FORM rows, 22 are **not re-checked by the save at all** (PP-03 is re-checked only for negatives; PP-08, 26, 36 are not re-checkable rules).

---------------------------------------------------------------------------------------------------------------------

## 3. HOSTILE-INPUT TABLE (what the CURRENT save code does)

"RAN" = executed against HEAD with the fake-modal harness. All writes below were observed in an in-memory DB.

| hostile input | operation | what current code does | evidence |
|---|---|---|---|
| nonexistent person id | `pEditSave` | silent success `Person updated`, nothing written | RAN |
| nonexistent person id | `restorePerson`/`retirePerson` | silent return (no toast) | RAN |
| nonexistent person id as PI | `npSave` | whole transaction (incl. any new inline person) rolled back, toast `Could not create project: FOREIGN KEY constraint failed` | RAN |
| nonexistent person id as PI | `epSave` | FK error, rolled back, toast `Could not save project: FOREIGN KEY constraint failed` (unspecific) | RAN |
| nonexistent person id as team member | `appPersonSave` | uncaught FK throw -> `Something went wrong and nothing was saved: FOREIGN KEY constraint failed` | RAN |
| nonexistent person as milestone owner | `msSave`/`msEditSave` | FK throw, rolled back (create/edit are transactional) | RAN (create) |
| nonexistent project id | `epSave` | no PI: silent success; with PI: FK error | RAN |
| nonexistent project id | `setProjectStatus` | success toast, no row changed | RAN |
| nonexistent project id | `msSave` | FK throw; `null`/missing project -> `NOT NULL constraint failed: milestones.project_id` | RAN |
| nonexistent project id | `archiveProject`/`restoreProject`/`duplicateProject` | silent return / silent return / toast `Project not found` | RAN |
| nonexistent milestone id | `msEditSave` | silent success (no owners) / FK error (with owners); `msDel`, status picker: silent return | RAN / TRACED |
| nonexistent instrument id | `appInstSave` | FK throw for a numeric id; `NaN` skipped silently with success toast | RAN |
| nonexistent person/instrument/trainer id | `trainingSave` | FK throws (raw message); `NaN` person -> NOT NULL throw; edit of nonexistent record id -> silent `Training record saved` | RAN |
| nonexistent grant id | `npSave`/`epSave` | **stored** (no FK on `projects.grant_id`) | RAN |
| retired person as PI, **new** assignment | `npSave`, `epSave` | accepted (only the dropdown hides them) | RAN (npSave); TRACED (epSave) |
| retired person as PI, already assigned | `epSave` | accepted; retained in dropdown by design | TRACED |
| retired person as team member, new | `appPersonSave` | accepted | RAN |
| retired person as milestone owner, new | `msSave` | accepted | RAN |
| retired person as milestone owner, already assigned, omitted from the submitted list | `msEditSave` | **owner silently deleted** (full replace) | RAN |
| retired person as trainee | `trainingSave` | accepted | RAN |
| retired person as trainer, new | `trainingSave` | accepted (no check; only the dropdown excludes) | TRACED |
| trainer == trainee | `trainingSave` | accepted | RAN |
| retired instrument | `appInstSave`; `trainingSave`; milestone chips | all accepted | RAN / RAN / TRACED |
| archived project receiving a milestone | `msSave` | accepted | RAN |
| archived project receiving a team member / instrument / status change / edit | `appPersonSave` / `appInstSave` / `setProjectStatus` / `epSave` | accepted (no archived check anywhere) | TRACED (+ RAN for milestone) |
| unknown vocab value for person type | `pSave`/`pEditSave`/inline | stored verbatim (`Wizard`, `''`, `Other`) | RAN |
| unknown vocab value for status / priority | `npSave`, `epSave`, `setProjectStatus` | stored verbatim (`Nonsense`, `Urgent`, `''`, `Bogus`); readers tolerate (statusBadge default neutral, dashboard counts add the key) | RAN |
| unknown training level | `trainingSave` | stored verbatim (`Super Duper`) | RAN |
| unknown milestone status | `msSave`, `msEditSave`, picker | stored verbatim (`weird`); `done`/`pending`/`in-progress` are comparison targets so progress math treats it as "not done" | RAN |
| unknown modality/funding/sample/org/dept/role | all saves | stored verbatim; never auto-added to `vocab` (so it will not appear in the dropdown unless it is the record's current value; org/dept still appear via `distinctPeopleCol`) | TRACED |
| empty / whitespace name | `pSave`/`pEditSave` | `Name required` | RAN |
| empty / whitespace project title | `npSave` / `epSave` | `Project title is required` / `Title is required` | RAN |
| empty milestone title | `msSave`/`msEditSave` | `Milestone title required` | RAN |
| empty vocab value | `vocabSave`/`listAddSave` | `A value is required` | TRACED |
| duplicate person name | `pSave`/`pEditSave`/inline | allowed (two `Alice`) | RAN |
| duplicate project code (case-identical) | `epSave` | rolled back, `UNIQUE constraint failed: projects.code` | RAN |
| duplicate project code (case-different, e.g. `p-2` vs `P-2`) | `epSave` | **accepted** (UNIQUE is case-sensitive) | RAN (code accepted, probe4) |
| blank code on edit | `epSave` | silently replaced by a freshly generated code | RAN |
| malformed dates (`2026-13-45`, `2026-02-30`, `garbage`) | project/milestone/training | stored verbatim; training only compares as strings | RAN |
| milestone due date before project start (or after project end) | `msSave`/`msEditSave` | no rule exists | TRACED (no code reads project dates) |
| project end before start | `npSave`/`epSave` | accepted | RAN |
| training expiry before trained-on | `trainingSave` | rejected `Expiry cannot be before the training date` (string compare) | RAN |
| negative rate | `pSave`/`pEditSave` | rejected `Rate cannot be negative` | RAN |
| non-numeric / Infinity rate | `pSave` | `'abc'` -> 0 stored; `Infinity` stored as Infinity | RAN |
| duplicate project_people row | `appPersonSave` | REPLACE: no duplicate row but the **existing role is overwritten** (including the PI role, leaving `pi_id` unchanged) | RAN |
| duplicate project_instruments / milestone_owners row | `appInstSave`, `msSave` | silently collapsed (IGNORE), still reports success | RAN |
| duplicate training row | `trainingSave` | allowed | RAN |
| removing a team member who is the PI | `removeProjectPerson` | row deleted; `projects.pi_id` still points at them (no project_people row for the PI) | RAN |
| removing a team member who owns milestones | `removeProjectPerson` | owners untouched (owners were never limited to the team) | RAN/TRACED |
| removing an instrument that milestones reference | `removeProjectInstrument` | milestone_instruments untouched | TRACED |
| changing PI in edit when old PI also has another role | `epSave` | old PI's row deleted only if role == `Principal Investigator`; a different role keeps the membership | TRACED (code) |
| new PI already a member under another role | `epSave` | role overwritten with `Principal Investigator` | TRACED (code ON CONFLICT) |
| duplicating an archived project | `duplicateProject` | copy is `is_archived=0`, status `Initiated`, no grant; **copies retired PI/team/owners/instruments into the new live project** | RAN |
| flag text with a comma | `npSave`/`epSave` | stored as separate flags | RAN |
| re-archiving an archived project / restoring a live one | `archiveProject`/`restoreProject` | both succeed; archive resets `archived_at` | RAN |
| status `Archived` via `setProjectStatus` | | only sets the string; `is_archived` stays 0 | TRACED |
| `ctx.project` null/stale | `setProjectStatus`, `removeProject*`, `addProject*` | `setProjectStatus` returns silently; remove* run `WHERE project_id=NULL` and still toast; add* dialogs query with NULL | RAN (remove, status) |

---------------------------------------------------------------------------------------------------------------------

## 4. DELETE-OR-RETIRE BRANCHES

| function | branch condition (executed code) | explicit child cleanup | what the cleanup misses / notes |
|---|---|---|---|
| `retirePerson` app.js:2286 | `DB.countPersonRefs(id).total === 0` -> real delete (after `Delete Person` confirm); else confirm `Retire Person` then `setRetired('people',id,true)` | transaction: DELETE instrument_staff, DELETE grant_users, UPDATE service_entries.person_id=NULL, DELETE training (trainee), UPDATE training.trainer_id=NULL, DELETE people | Complete vs schema (every table with a person column is covered: grant_users, project_people, instrument_staff, milestone_owners, meeting_people, meeting_staff, training x2, service_entries, projects.pi_id; the last four are guaranteed empty by the zero-ref gate). **`projects.pi_id` is not nulled** (CLAUDE.md says "must be nulled explicitly"); safe only because `refs.pi` is in the gate. **Silent loss**: a person who was only a *trainer*, supervisor (`instrument_staff`) or grant user is deleted without any mention, and the dialog still says they are "not referenced by any … training record" (RAN, probe3: trainer_id nulled, instrument_staff row removed). Delete-vs-retire share one function. |
| `archiveProject` app.js:1831 | `DB.countProjectRefs(pid).total === 0` -> delete after `Delete Project` confirm; else `Archive Project` confirm then `setProjectArchived(pid,true)`; no guard on `is_archived` | transaction: DELETE files, service_entries, project_outputs, projects; uploads deleted after commit | The gate already guarantees team/instruments/milestones(+owners/instruments)/kv/meetings/files/outputs/entries are all zero, so every cleanup statement is a no-op; nothing is missed vs schema (`meetings.project_id` SET NULL, kv/milestones/project_people/project_instruments CASCADE all empty). Note `service_entries` are *deleted* here while their FK says SET NULL. Count taken before the confirm (TOCTOU). Reads `ctx.project`. |
| `msDel` app.js:2126 | unconditional after confirm; **not transactional** | DELETE milestone_owners, milestone_instruments, milestones | Complete (only those two children). Half-delete possible on a throw. No archive/retire concept for milestones. |
| `removeTraining` app.js:2443 | unconditional after confirm | none needed | Single-row delete; no dependants. |
| `removeProjectPerson` app.js:2737 | unconditional, no confirm, no existence check | none | Does not clear `projects.pi_id` if the person is PI; does not touch milestone_owners (owners aren't team-limited); no "retire" alternative. |
| `removeProjectInstrument` app.js:2779 | unconditional, no confirm | none | Does not touch milestone_instruments. |

---------------------------------------------------------------------------------------------------------------------

## 5. OPEN QUESTIONS / CONTRADICTIONS (nothing fixed)

Q-01. **Archived projects accept new work everywhere.** CLAUDE.md scopes dashboard/overdue feeds to `is_archived=0` and the project page shows an "archived" banner, but no save in the domain checks `is_archived` (PP-57, RAN). Is "archived projects are read-only for milestones/team/instruments/status/edit" intended? The command layer must decide; today the AI could add a milestone that then never appears on the dashboard (feeds exclude it).
Q-02. **"Selectable = not retired OR already selected here" is a dropdown-only rule.** No save re-checks it (PP-23/24/38/39/60/65/69). Must a command reject a *new* retired assignee but accept an *unchanged* one? For `msEditSave`-style whole-set replacement, a command that takes a `owners: [ids]` list will delete retired owners not in the list (RAN) — decide between "replace set" vs "add/remove" semantics, and preserve already-assigned retired ids.
Q-03. **Duplicate-project copies retired people/instruments and retired milestone owners into a brand-new live project**, which contradicts the spirit of CLAUDE.md's selectable rule (and copies the PI row even if retired). Also not transactional, does not copy `grant_id`, and accepts an archived source. Intended?
Q-04. **PI is tracked in two places** (`projects.pi_id` and a `project_people` row whose role is the magic string `Principal Investigator`); only `epSave` keeps them in sync, and one-directionally. `removeProjectPerson` (PI left with no membership row), `appPersonSave` REPLACE (PI role overwritten with `Postdoc`, pi_id unchanged) and the ROLE vocab (lets a non-PI member be given role `Principal Investigator`) all break the invariant. Which is the source of truth?
Q-05. **Create vs edit path divergence.** (a) `npSave` inline-person INSERT is a different, narrower person-create path than `pSave` (no dept/mobile/campus/note/staff/rate; no required-name beyond non-empty first/last). (b) Title messages differ (`Project title is required` / `Title is required`). (c) New project cannot set a code; edit can and blank regenerates. (d) New project requires nothing about PI; edit can clear PI and silently deletes the old PI's membership. (e) `vocabField` selects keep an unknown current value, plain selects (`C.PRIORITY`, `C.MS_STATUS`, `TRAINING_LEVELS`) do not — saving an edit can silently rewrite such a value to the first option (UNVERIFIED, browser default selection).
Q-06. **Type vs flag.** Person Type `Facility Staff` does not set `is_staff`; only the checkbox makes someone billable and gives them a rate (views.js:269-272 comment says so). A command must treat `type` and `is_staff` independently, and `rate` is stored even when `is_staff=0`. Rate changes are billing-relevant but not admin-gated (unlike discounts). Intended?
Q-07. **Training trainer eligibility.** db.js:2288-2289 comment says Super User means "also train/supervise others", but nothing requires a trainer to be staff or Super User on that instrument, nor non-expired. Intended?
Q-08. **Retire-person dialog wording vs delete branch.** The delete confirmation claims no training record references the person, yet a person who is only a trainer (or an instrument supervisor / grant user) is deleted and those links vanish silently (PP-14/15). Also CLAUDE.md "a deleted person's pi_id must be nulled explicitly" is not implemented (safe only via the gate).
Q-09. **Two notions of "archived" for projects**: status string `Archived` in `CONST.STATUS` vs `is_archived`. `setProjectStatus('Archived')` does not archive; reports treat `is_archived` as "Completed" (reports.js:1069) and dashboards count by `is_archived=0`.
Q-10. **Delete-by-accident risk.** `retirePerson` and `archiveProject` silently become permanent deletes when counts are zero, behind a single danger confirm. A named `retire_person`/`archive_project` command should probably refuse (or require an explicit `allowDelete`) rather than inherit that branch. Also `retire`/`archive` have no state precondition (re-archive resets `archived_at`; restore of a non-archived record succeeds with a toast).
Q-11. **Silent-success paths** that would mislead an AI caller: `pEditSave`, `epSave` (no PI), `setProjectStatus`, `msEditSave` (empty owners), `trainingSave` edit, `removeProject*` on nonexistent ids all report success having changed nothing; `appInstSave`/`msSave` with `NaN` ids report success after skipping rows; duplicate link rows are reported as added.
Q-12. **Error surfaces are raw SQLite text** for FK/NOT NULL (`handleActError`), because those saves rely on the schema as the only existence check. A command layer needs its own existence checks and messages; also read-only-tab errors are intentionally silent (`dbReadOnly`).
Q-13. **Transaction boundaries are inconsistent.** Transactional: npSave, epSave, msSave, msEditSave, pEditSave, retirePerson(delete), archiveProject(delete). Not transactional: duplicateProject (multi-step), msDel, appPersonSave, trainingSave, setProjectStatus, picker status write. And because `DB.transaction` forbids nesting, commands composed of other commands (npSave = person + project + link) need one shared transaction.
Q-14. **Case-sensitivity**: `projects.code` UNIQUE, `vocab` UNIQUE(category,value) and `distinctPeopleCol` are case-sensitive; `orgNames()` merges vocab case-insensitively. Org strings drive group discounts/tiers, so spelling variants fragment a lab.
Q-15. **Free-text columns that act as vocab are never auto-registered by saves.** An AI-supplied novel modality/funding/sample/role/status is stored but absent from `vocabList`, so it only appears in dropdowns when it is the record's current value; decide reject vs auto-`addVocab`. The `Other` sentinel is storable by a command but never via the UI.
Q-16. **UI-flow quirks to avoid copying**: `ep-add-person` from the Add Team Member dialog opens Edit Project (stacked second copy) rather than returning; the stale first Edit Project dialog remains after the second saves (TRACED, not browser-verified). The callback mechanism (`_personSavedCallback`) is a module-level singleton not bound to the dialog instance.
Q-17. **Concurrent edit of the repo** during this audit (db.js `change_log`, `js/commands*.js` appearing; app.js modified after my first reads). Findings are pinned to HEAD 8f71ff7; re-diff before relying on line numbers.

Scratch artifacts: `.../scratchpad/audit/{harness.js,probe1.js,probe2.js,probe3.js,probe4.js,probe2.out,probe3.out,probe4.out,app.HEAD.js,db.HEAD.js}`.
