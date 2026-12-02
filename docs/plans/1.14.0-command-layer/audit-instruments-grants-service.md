# Audit: Instruments, Grants, Service Entries, Project KV fields, Research Outputs

Repo `/home/user/Core-Facility-CRM`, commit 8f71ff7 (`git log -1`), `js/app.js` 6220 lines. Read-only audit.
Domain tags used below: INST (instruments), GR (grants), SE (service entries), KV (project key-value fields), OUT (research outputs).

## 0. Method and evidence level

* Every function in scope was read in full (app.js 2462-2694, 2860-2898, 2977-3091, 3209, 4494-4722, 5245-5687; handleAct 1310-1537; click funnel 1204-1239; handleActError 1303-1308; db.js schema 6-265, helpers listed in the brief; consts.js).
* **Line numbers are commit 8f71ff7.** The working tree currently has uncommitted edits by someone else (`git status`: app.js, db.js, new `js/commands*.js`); I did not touch them and re-ran every probe against a `git show HEAD:` snapshot of `js/*.js` (`ig/head/js/`), with identical results.
* **Behaviour was also executed, not just read.** I evaluated the repo's real `js/*.js` in Node (in memory, repo untouched), called the real `iSave / iEditSave / gSave / gEditSave / seSave / seEditSave / cancelServiceEntry / retire* / kv* / output*` against a real in-memory sql.js database with a hand-built fake dialog, and recorded toasts, thrown errors and rows. Items marked **[V]** below were observed that way. Items marked **UNVERIFIED** are inferred from code only. Probe scripts: `/tmp/claude-0/-home-user-Core-Facility-CRM/3a771b7f-86f0-5237-96ba-d76d30e64efc/scratchpad/audit/ig/` (`ig-probe.js`, `run1.js`, `run2.js`, `run3.js`).
* Environment fact **[V]**: `PRAGMA foreign_keys` reads 1 after boot, so schema `REFERENCES` clauses are live. A violated FK inside a `DB.transaction` throws `FOREIGN KEY constraint failed`, rolls the whole save back (checked: failed `iSave` left no instrument row and consumed no autoincrement id), and the click funnel shows `Something went wrong and nothing was saved: <msg>` (app.js:1303-1308). Outside a transaction (kvSave, outputSave, retireGrant delete branch, ...) a failing statement simply throws; nothing else has run yet except where noted.
* Dispatcher facts that affect a command layer: `handleAct` passes `el.dataset.id` (a **string**) straight to the function (app.js:1425-1436, 1488-1491, 1512-1528); nothing coerces it. SQLite column affinity makes `WHERE id='1'` work **[V]**. Every save reads the *topmost* dialog (`UI.topModal()`), validates, writes, then does `UI.closeDim(...)`, `UI.toast(...)`, `refresh()`. Any write can also throw `err.dbReadOnly` (read-only second tab, db.js:1385-1392), which the funnel swallows silently (app.js:1304).
* Money-affecting numbers bind through sql.js: `NaN` and `±Infinity` are stored as SQL **NULL** **[V]** (`cost` became NULL for `1e999`; `total_cost` became NULL for qty `1e308` x rate `10`).

---

## 1. Per-operation detail

Common notation: "txt" = `.value.trim()`. "num" = `Number(x.value) || 0` (blank, garbage, NaN -> 0). All toasts verbatim; error toasts have kind `error`.

### 1.1 INST-CREATE: `addInstrument` (2462) -> `iSave` (2495), act `i-save`

**Inputs (source id -> normalisation)**

| Field | Element | Type | Normalisation in iSave |
|---|---|---|---|
| name | `#i-name` | text | txt; empty -> reject (2497-2498) |
| kind | `#i-kind` | vocab `<select>` (MODALITY), `""` = "-- Select --" | raw `.value` (not trimmed, not defaulted) 2510 |
| status | `#i-status` | `<select>` of `C.INSTRUMENT_STATUS` only | raw `.value` 2510 |
| location | `#i-location` | text | txt 2510 |
| note ("Configuration Notes") | `#i-note` | text | txt 2510 |
| cost | `#i-cost` | number min=0 step=any | num (2499) |
| cost_unit ("Billed per") | `#i-cost-unit` | vocab `<select>` (UNIT), preselected `time`, `""` option | `.value \|\| 'time'` 2511 |
| min_duration_mins | `#i-min-duration` | number min=0 step=1 | num (2500) |
| max_duration_mins | `#i-max-duration` | number min=0 step=1 | num (2501) |
| min_gap_mins | `#i-min-gap` | number min=0 step=1 | num (2502) |
| min_notice_hours | `#i-min-notice` | number min=0 step=any | num (2503) |
| supervisors | token picker `supervisor` | ids from badge DOM | `readTokenIds` -> `Number(dataset.id)` (3209-3211) |

**Ordered checks**
1. `!name` -> `Instrument name required` (2498; also adds `is-invalid` class).
2. `rejectNegative` in order Cost, Min Duration, Max Duration, Min Gap, Min Notice (2504-2506): `<Label> cannot be negative` (2891). First failure wins; nothing written.
3. Nothing else. No duplicate-name check, no status/unit/kind membership check, no supervisor check, no `min <= max` check.

**Writes (one `DB.transaction`, 2508-2517)**
1. `INSERT INTO instruments (name, kind, status, location, note, cost, cost_unit, min_duration_mins, max_duration_mins, min_gap_mins, min_notice_hours)` (2509-2512). `is_retired`/`retired_at` take schema defaults (0, '').
2. `iid = DB.row('SELECT last_insert_rowid() as id').id` (2515).
3. For each supervisor id: `INSERT OR IGNORE INTO instrument_staff (instrument_id, person_id)` (2516).

**Side effects:** `UI.closeDim`, toast `Instrument added`, `refresh()`; debounced autosave via `markDirty`.

### 1.2 INST-EDIT: `editInstrument` (2549) -> `iEditSave` (2589), act `i-edit-save`

Same fields with ids `#ie-*`, plus tier-rate inputs `.tier-rate-input[data-tier-id]` (only present when Admin Mode was on when the dialog **opened**, 2553/2578).

**Ordered checks**
1. Name required (2592) `Instrument name required`.
2. The five `rejectNegative` (2598-2600), same labels.
3. For each tier input present: txt `''` -> skipped; else `rejectNegative(Number(v)||0, 'Tier Rate')` -> `Tier Rate cannot be negative` (2607-2612). Done before any write.
4. No existence check on `id`, no admin check, no tier-id existence check.

**Writes (one `DB.transaction`, 2614-2627), in order**
1. `UPDATE instruments SET name,kind,status,location,note,cost,cost_unit,min_duration_mins,max_duration_mins,min_gap_mins,min_notice_hours WHERE id=?` (2615-2618). `is_retired` untouched.
2. `DELETE FROM instrument_staff WHERE instrument_id=?` (2619) then `INSERT OR IGNORE` per picker id (2620). **Full replace**: omitting supervisors wipes them **[V]**.
3. For each tier input present: blank -> `DB.deleteInstrumentTierRate(id, tierId)` (db.js:2221); non-blank -> `DB.setInstrumentTierRate(id, tierId, Number(v)||0)` (db.js:2217-2220, `INSERT ... ON CONFLICT(instrument_id,tier_id) DO UPDATE SET cost`). Inputs absent from the DOM (non-admin) leave existing overrides untouched (comment 2601-2606).

**Side effects:** close, toast `Instrument updated`, `refresh()`.
**Verified quirk [V]:** `id` that does not exist and no supervisors/tier rows: `UPDATE` is a no-op, toast still says `Instrument updated`. With supervisors it throws FK error.

### 1.3 INST-RETIRE-OR-DELETE: `retireInstrument` (2635), act `retire-instrument`

* Lookup `SELECT name` (2636); missing -> silent return.
* `refs = DB.countInstrumentRefs(id)` (db.js:2271-2285): counts rows in `project_instruments`, `milestone_instruments`, `meeting_instruments`, `service_entries.instrument_id`, `person_instrument_training.instrument_id`. **Not counted:** `instrument_staff`, `instrument_tier_rates`.
* **refs.total == 0 -> real delete (user cannot choose retire instead).** CONFIRM `Delete Instrument` (danger: red Cancel, secondary `Delete`), body `"<name>" isn't assigned to any project, milestone, booking or training record, so there's no history to keep. Delete permanently?` (note: omits service entries although they are counted). Declined -> nothing. Accepted -> `DB.transaction` (2654-2663): `DELETE instrument_staff`, `DELETE instrument_tier_rates`, `UPDATE service_entries SET instrument_id=NULL`, `DELETE person_instrument_training`, `DELETE instruments`. Toast `Instrument deleted`. **[V]** no orphans left.
* **refs.total > 0 -> retire.** CONFIRM `Retire Instrument` (neutral, confirmText `Retire`), body `"<name>" is <assigned to N project(s), used by N milestone(s), booked on N booking(s), attributed on N service entry|entries, on N training record(s)>. Those records are history and are kept exactly as they are, billing line items included — retiring only labels it "(Retired)" and stops it being offered for new bookings. Nothing is deleted, and you can restore it at any time.` (2669-2681). Accepted -> `DB.setRetired('instruments', id, true)` (2683): `UPDATE instruments SET is_retired=1, retired_at=datetime('now') WHERE id=?` (db.js:2491-2497). Toast `<name> retired`. No join rows touched.
* Calling it on an already-retired instrument re-prompts and rewrites `retired_at` **[V]**.

### 1.4 INST-RESTORE: `restoreInstrument` (2688), act `restore-instrument`
Lookup; missing -> silent. `DB.setRetired('instruments', id, false)` (`is_retired=0, retired_at=''`). No confirm, no precondition. Toast `<name> restored`. `refresh()`.

### 1.5 GR-CREATE: `addGrant` (5279) -> `gSave` (5296), act `g-save`
Inputs: `#g-name` txt (required), `#g-number` txt, `#g-note` txt, token picker `grant-users` (ids).
Checks: `!name` -> `Grant name required` (5299). Nothing else.
Writes, one `DB.transaction` (5303-5310): `INSERT INTO grants (name, number, note)` (5304); `gid = last_insert_rowid()`; `if (gid)` -> `INSERT OR IGNORE INTO grant_users` per id (5308). Toast `Grant added`.

### 1.6 GR-EDIT: `editGrant` (5316) -> `gEditSave` (5338), act `g-edit-save`
Inputs `#ge-name/#ge-number/#ge-note`, picker. Check `Grant name required` (5341). One transaction (5345-5351): `UPDATE grants SET name,number,note WHERE id=?`; `DELETE FROM grant_users WHERE grant_id=?`; `INSERT OR IGNORE` per id. Full replace. Retired grants can be edited **[V]**. Toast `Grant updated` even for nonexistent id with no users **[V]**.

### 1.7 GR-RETIRE-OR-DELETE: `retireGrant` (5361), act `retire-grant`
* `refs = DB.countGrantRefs(id)` (db.js:2432-2440): `projects.grant_id`, `meetings.grant_id`, `service_entries.grant_id`. `grant_users` not counted.
* total==0 -> CONFIRM `Delete Grant` (danger, `Delete`), body `"<name>" isn't referenced by any project or booking, so there's no history to keep. Delete permanently?` (omits service entries). Then, **not in a transaction** (5377-5384): `UPDATE meetings SET grant_id=NULL`, `UPDATE projects SET grant_id=NULL`, `UPDATE service_entries SET grant_id=NULL`, `DELETE grant_users`, `DELETE grants`. Toast `Grant deleted`.
* total>0 -> CONFIRM `Retire Grant` (confirmText `Retire`), body `"<name>" is billed on N project(s), billed on N booking(s), billed on N service entr(y|ies). Those records are history and are kept exactly as they are — retiring only labels it "(Retired)" and stops it being offered for new work. Nothing is deleted, and you can restore it at any time.` -> `DB.setRetired('grants', id, true)`; toast `<name> retired`.
* Already-retired grant re-prompts and rewrites `retired_at` **[V]**.

### 1.8 GR-RESTORE: `restoreGrant` (5407)
Same shape as restoreInstrument; `DB.setRetired('grants', id, false)`; toast `<name> restored`.

### 1.9 SE-CREATE: `newServiceEntry` (5493) -> `seSave` (5527), act `se-save`

| Field | Element | Type | Normalisation |
|---|---|---|---|
| description | `#se-desc` | text | txt; required |
| date | `#se-date` | `type=date`, default `UI.today()` | `.value \|\| UI.today()` (5531); **no format check** |
| person_id | `#se-staff` | select (staff, see 2.FORM) | `val ? Number(val) : null` (5532-5533) |
| project_id | `#se-project` | select of all projects | `val ? Number(val) : null` (5534-5535) |
| grant_id | `#se-grant` | select (`grantSelectField`) | `(querySelector('#se-grant')\|\|{}).value` then Number/null (5536-5537) |
| instrument_id | `#se-inst` | select | Number/null (5538-5539) |
| qty | `#se-qty` | number min=0 step=any, default `1` | num (5540) |
| unit | `#se-unit` | vocab select SERVICE_UNIT, default `hour` | `.value \|\| 'hour'` (5541) |
| rate | `#se-rate` | number min=0 step=any, default `0` | num (5542) |
| total | none (display `#se-total`) | | **computed**, never typed |

**Checks:** (1) `Description required` (5530). (2) `rejectNegative(qty,'Quantity') || rejectNegative(rate,'Rate')` -> `Quantity cannot be negative` / `Rate cannot be negative` (5543; qty first). Nothing else.
**Write:** `total = UI.round2(qty * rate)` (5544). One `DB.transaction` (5548-5552): `INSERT INTO service_entries (project_id, grant_id, person_id, instrument_id, date, description, qty, unit, rate, total_cost)`. `is_cancelled=0, cancelled_at='', billing_retained=0` by default. Toast `Service entry saved`.

### 1.10 SE-EDIT: `editServiceEntry` (5558) -> `seEditSave` (5596), act `se-edit-save`
Same fields, ids `#see-*`, same normalisation and checks (5598-5615). Write (one transaction, 5617-5620): `UPDATE service_entries SET project_id,grant_id,person_id,instrument_id,date,description,qty,unit,rate,total_cost WHERE id=?`. **`total_cost` is recomputed from qty x rate on every edit**, and `is_cancelled / cancelled_at / billing_retained` are never touched **[V]**: editing qty on a cancelled+charge-kept entry changed the retained amount from 50 to 1000. Toast `Service entry updated` (also for nonexistent id **[V]**).

### 1.11 SE-CANCEL: `cancelServiceEntry` (5649), act `se-cancel`
1. Load `id, description, total_cost, is_cancelled`; missing -> silent return.
2. `e.is_cancelled` -> calls `reinstateServiceEntry(id)` and returns (5652). **Cancel on an already-cancelled entry reinstates it [V].**
3. `total = e.total_cost || 0`.
4. `total > 0` -> `chooseServiceEntryCancelBilling` (5629-5644): dialog `Cancel Service Entry`, body `"<desc>" stays on the record either way — does its <$total> charge still count toward Project Costs?`, buttons `Keep Entry` (red, abort -> null), `Cancel & Waive Charge` -> `'waive'`, `Cancel & Keep Charge` -> `'keep'`. Dismiss/abort -> `return` (nothing written). `retained = (choice === 'keep')` (5659). **No Admin Mode gate; anyone can waive [V].**
5. `total <= 0` -> `UI.confirmModal('Cancel Service Entry', 'Cancel "<desc>"? It stays on the record; there's no charge to reconcile.', {confirmText:'Cancel Entry', cancelText:'Keep Entry'})` (neutral). Declined -> return. `retained = false`.
6. `DB.setServiceEntryCancelled(id, true, retained)` (5669) -> `UPDATE service_entries SET is_cancelled=1, cancelled_at=datetime('now'), billing_retained=? WHERE id=?` (db.js:2475-2478; `retained ? 1 : 0`). `cancelled_at` is a UTC string.
7. Toast `Service entry cancelled — charge kept` if retained else `Service entry cancelled`. Then **closes the topmost modal blindly** (`dims[dims.length-1]`, 5673-5674) and `refresh()`.

### 1.12 SE-REINSTATE: `reinstateServiceEntry` (5678), act `se-reinstate`
Existence lookup; `DB.setServiceEntryCancelled(id, false, false)` -> `is_cancelled=0, cancelled_at='', billing_retained=0` (db.js:2479-2480). No confirm, no check of current state (runs happily on a non-cancelled entry **[V]**). Toast `Service entry reinstated`; closes topmost modal if any; `refresh()`.

### 1.13 KV-CREATE: `addKV` (4494) -> `kvSave` (4507), act `kv-save`
Inputs `#kv-k`, `#kv-v` (txt both). Project id comes from the **button's `data-project-id`** baked when the dialog opened (`ctx.project` at open time, 4503) read as `Number(...) || ctx.project` (4513). Check: `!k || !v` -> `Both field name and value are required` (4511). Write (no transaction): `INSERT INTO kv (project_id, key, value)` (4515). Schema `project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE` (db.js:170-175). Toast `Field added`. Nonexistent project -> FK error **[V]**; `ctx.project` null and no dataset -> `NOT NULL constraint failed: kv.project_id` **[V]**.

### 1.14 KV-EDIT: `editKV` (4521) -> `kvEditSave` (4537)
Inputs `#kve-k`, `#kve-v`; same required check/message (4541). `UPDATE kv SET key=?, value=? WHERE id=?` (4543). Project can't change. Toast `Field updated` even for nonexistent id **[V]**.

### 1.15 KV-DELETE: `kvDel` (4549), act `kv-del`
Lookup key (missing -> silent). CONFIRM `Delete Field` (danger, `Delete`), body `Delete custom field "<key>"? This cannot be undone.`. `DELETE FROM kv WHERE id=?` (4555). Toast `Field deleted`. No child rows exist.

### 1.16 OUT-CREATE: `addOutput` (4624) -> `outputSave` (4641), act `output-save`

| Field | Element | Type | Normalisation |
|---|---|---|---|
| project_id | button `data-project-id` | | `Number(dataset.projectId) \|\| ctx.project` (4643) |
| type | `#out-type` | vocab select OUTPUT_TYPE, default `publication`, `""` = "-- Select --" | txt (4644) |
| title | `#out-title` | text | txt |
| reference | `#out-reference` | text | txt |
| doi | `#out-doi` | text | txt then `UI.normalizeDoi` if non-empty (4647, 4655) |
| url | `#out-url` | text | txt |
| authors | `#out-authors` | textarea | txt |
| acknowledges_facility | `#out-ack` | checkbox | `checked ? 1 : 0` (4650) |
| date | `#out-date` | `type=date` | raw `.value`, `''` allowed (4651) |
| note | `#out-note` | textarea | txt |
| file_id | `#out-file-id` | hidden, set only via prefill from file import | `raw ? Number(raw) : null` (4658) |

**Checks, in order:** (1) `!type || !title` -> `Type and title are required` (4654); (2) `doiRaw && !normalizeDoi(doiRaw)` -> `Enter a valid DOI, e.g. 10.1000/xyz123` (4656; normaliser ui.js:949: strips one `doi:`/`https://doi.org/`/`https://dx.doi.org/`/`http://doi.org/` prefix then requires `^10\.\d{4,9}/\S+$`); (3) `url && !UI.isSafeUrl(url)` -> `Enter a full web address starting with http:// or https://` (4657; regex `^https?://` case-insensitive, ui.js:840; stored as typed, so `HTTP://x.org` stays **[V]**).
**Write (no transaction):** `INSERT INTO project_outputs (project_id, type, title, reference, date, note, doi, url, authors, acknowledges_facility, file_id)` (4660-4661). Toast `Output added`.
**All fields are read and saved whether or not the type's form hides them** (4644-4653 never consults `OUTPUT_TYPE_FIELDS`); a hidden invalid DOI still blocks the save **[V]**.

### 1.17 OUT-EDIT: `editOutput` (4667) -> `outputEditSave` (4686), act `output-edit-save`
Same fields, ids `#oute-*`, same three checks (4700-4703), `file_id` round-trips from the hidden input (no control to attach/detach). `UPDATE project_outputs SET type,title,reference,date,note,doi,url,authors,acknowledges_facility,file_id WHERE id=?` (4706-4707). `project_id` never changes. Toast `Output updated` (also for nonexistent id **[V]**).

### 1.18 OUT-DELETE: `outputDel` (4713)
Lookup title (missing -> silent). CONFIRM `Delete Output` (danger, `Delete`), body `Delete research output "<title>"? This cannot be undone.`. `DELETE FROM project_outputs WHERE id=?` (4719). The attached `files` row is **not** deleted **[V]**. Toast `Output deleted`.

---

## 2. Rule inventory

KIND legend: SAVE = executed by the save/command code; FORM = enforced only by what the form renders; DB = schema or `DB.*` helper; CONFIRM = needs click-through; ADMIN = Admin Mode gated. For FORM rows the last column says whether the save re-checks (it never does unless stated).

| ID | Rule | file:line | KIND | Save re-checks? / notes |
|---|---|---|---|---|
| IG-01 | Instrument name required (trimmed) | app.js:2498, 2592 | SAVE | `Instrument name required` |
| IG-02 | Cost, Min Duration, Max Duration, Min Gap, Min Notice, each >= 0; first failure wins | 2504-2506, 2598-2600, 2891 | SAVE | `<Label> cannot be negative` |
| IG-03 | HTML `min=0`, `step=1` on those inputs (integer minutes) | 2474, 2479-2482, 2566, 2571-2574 | FORM | `min` re-checked by IG-02; **`step=1` is not**: `1.5` min stored **[V]**; no `min<=max` check **[V]** (120 min / 30 max stored) |
| IG-04 | Numerics coerced `Number(x)\|\|0` (blank/garbage/NaN -> 0); Infinity passes and is stored as NULL | 2499-2503, 2593-2597 | SAVE | NaN-> 0 **[V]**, `1e999` -> NULL **[V]** |
| IG-05 | Status options = `C.INSTRUMENT_STATUS` (`Available, In-use, Maintenance, Down`) only; first option preselected on create | 2468, 2560; consts.js:28 | FORM | **No.** `Exploded` stored **[V]**. Edit dialog has no "current value" union: a stored status outside the list would render with no match and silently save as `Available` (UNVERIFIED in browser; follows from `<select>` semantics) |
| IG-06 | Cost-unit options = `DB.vocabList('UNIT')` (`time, unit, weight, other` + facility-added) plus the record's current value; `"Other"` is an escape hatch, not storable via the form | app.js:116-133, 2475, 2567; db.js:2015-2031; consts.js:32 | FORM | **No.** `weird` and `Other` stored **[V]**. Only `time` is special downstream (app.js:3422, ui.js:775); any other string silently bills as per-amount |
| IG-07 | Empty cost unit defaults to `time` | 2511, 2617 | SAVE | **[V]** |
| IG-08 | Modality (`kind`) options = `vocabList('MODALITY')` + current; blank allowed | 2467, 2559 | FORM | No. `NoSuchModality` stored **[V]**. `Other` is the vocab escape hatch |
| IG-09 | Supervisor picker offers `is_staff=1` AND not retired; already-assigned supervisors always shown (even retired/non-staff), never re-offered | instSupervisorItems 2860-2874; picker 3006 | FORM | **No.** Non-staff(1), retired staff(3), retired non-staff(4) all stored **[V]** |
| IG-10 | Supervisor person must exist (`REFERENCES people`, FK ON) | db.js:88-92 | DB | **[V]** 999 -> `FOREIGN KEY constraint failed`, whole save rolled back |
| IG-11 | Supervisors = exactly the submitted list: create inserts; edit deletes all then inserts (omitting the field wipes them) | 2516, 2619-2620 | SAVE | **[V]** |
| IG-12 | Duplicate supervisor ids ignored (PK + `INSERT OR IGNORE`); a NaN id is **silently skipped** (OR IGNORE swallows the NOT NULL violation) | 2516, 2620; db.js:88-92 | DB | **[V]** |
| IG-13 | Per-tier rate section exists only when Admin Mode is on at dialog open (`UI.storage.getItem('admin-mode') === '1'`); non-admin save leaves overrides untouched because inputs are absent | 2553, 2578, 2601-2607 | ADMIN | **No admin check at save.** Whatever `.tier-rate-input`s are in the DOM are applied. A headless caller has no DOM: gate must be re-implemented |
| IG-14 | Tiers offered: `is_retired=0` plus tiers that already have an override for this instrument | 2529-2547 (2535) | FORM | **No.** `instrument_tier_rates.tier_id` has no FK (db.js:202-207): nonexistent tier 77 stored **[V]** |
| IG-15 | Tier rate >= 0, validated for all inputs before any write | 2607-2612 | SAVE | `Tier Rate cannot be negative` **[V]** |
| IG-16 | Tier input: blank -> delete override; non-blank -> upsert `Number(v)\|\|0`; absent -> untouched. `0` is a real override (free), blank is "use Cost" | 2621-2626; db.js:2217-2223, 2213-2216 | SAVE | non-numeric text -> `0` override **[V]** (a `type=number` input returns `''` for junk, so the browser would delete instead) |
| IG-17 | Create and edit (instrument row + joins + tier rates) are one transaction | 2508, 2614 | SAVE | **[V]** rollback |
| IG-18 | Retire vs delete decided by `refs.total==0`; user cannot pick | 2640 | SAVE | A command named "retire" on an unreferenced instrument deletes it permanently |
| IG-19 | Instrument refs = project_instruments, milestone_instruments, meeting_instruments, service_entries, training. Not instrument_staff / instrument_tier_rates | db.js:2271-2285 | DB | |
| IG-20 | CONFIRM `Delete Instrument`: danger (red Cancel), confirmText `Delete` | 2641-2646 | CONFIRM | |
| IG-21 | CONFIRM `Retire Instrument`: neutral, confirmText `Retire` | 2677-2682 | CONFIRM | |
| IG-22 | Delete branch explicitly clears instrument_staff, instrument_tier_rates, nulls service_entries.instrument_id, deletes training, then the instrument, in one transaction | 2654-2663 | SAVE | **[V]** |
| IG-23 | `setRetired` writes `is_retired=1, retired_at=datetime('now')` / `0,''`; whitelists tables `people,instruments,grants,pricing_tiers`; no state guard | db.js:2491-2498 | DB | |
| IG-24 | Restore: no confirm, no precondition, no state guard | 2688-2694 | SAVE | |
| IG-25 | Grant name required (trimmed) | 5299, 5341 | SAVE | `Grant name required` |
| IG-26 | Grant number and note trimmed, default `''` | 5300-5301, 5342-5343 | SAVE | |
| IG-27 | Allowed-users picker: not retired OR already assigned; **no `is_staff` restriction** | grantUserItems 5245-5259 | FORM | **No.** Retired(4) and non-staff(1) stored **[V]** |
| IG-28 | Grant user person must exist (`REFERENCES people`) | db.js:55-59 | DB | **[V]** 999 -> FK error, save rolled back |
| IG-29 | grant_users full replace on edit; create guarded by `if (gid)` | 5349-5350, 5307 | SAVE | |
| IG-30 | Grant create and edit transactional | 5303, 5345 | SAVE | |
| IG-31 | Retire vs delete decided by `refs.total==0` | 5366 | SAVE | same hazard as IG-18 |
| IG-32 | Grant refs = projects.grant_id, meetings.grant_id, service_entries.grant_id; not grant_users | db.js:2432-2440 | DB | |
| IG-33 | CONFIRM `Delete Grant` (danger, `Delete`) | 5367-5372 | CONFIRM | |
| IG-34 | CONFIRM `Retire Grant` (neutral, `Retire`) | 5396-5401 | CONFIRM | |
| IG-35 | Delete branch nulls meetings/projects/service_entries.grant_id, deletes grant_users, grants. **Not wrapped in `DB.transaction`** (unlike retireInstrument) | 5377-5384 | SAVE | |
| IG-36 | Grants retire through `DB.setRetired('grants', ...)` | 5402, 5410 | DB | CLAUDE.md names only people/instruments as its callers |
| IG-37 | Restore grant: no confirm/precondition | 5407-5413 | SAVE | |
| IG-38 | Service-entry description required (trimmed) | 5530, 5599 | SAVE | `Description required` |
| IG-39 | Blank date -> `UI.today()` (both create and edit); any non-blank string accepted | 5531, 5602 | SAVE | `not-a-date`, `2026-02-30`, `2026-01-05T10:00:00Z` stored verbatim **[V]** |
| IG-40 | Date input is `type=date`; new-entry default today | 5500, 5566 | FORM | No (IG-39) |
| IG-41 | qty and rate coerced `Number()\|\|0`, then each >= 0; qty checked first | 5540-5543, 5611-5614 | SAVE | `Quantity cannot be negative`, `Rate cannot be negative` **[V]** (-2 x -3 is refused on qty) |
| IG-42 | `total_cost = UI.round2(qty*rate)`: not an input; stored; no tax/overhead/discount | 5544, 5615; ui.js:737 | SAVE | **[V]** 2 x 10.005 -> 20.01; 1 x 1.005 -> 1.00 (binary float); non-finite -> NULL |
| IG-43 | Form defaults: qty `1`, unit `hour`, rate `0` | 5515-5517 | FORM | A headless caller omitting qty gets `0` (num of undefined) |
| IG-44 | Unit options = `vocabList('SERVICE_UNIT')` (`hour, sample, unit, day, other` + added) + current | 5516, 5582; consts.js:39 | FORM | No. `parsec` stored **[V]** |
| IG-45 | Empty unit -> `hour` | 5541, 5612 | SAVE | **[V]** |
| IG-46 | Staff select: `is_staff=1 AND is_retired=0` OR current value; current non-staff labelled "(no longer Facility Staff)" | 5427-5443 | FORM | **No.** Non-staff(1), retired(3) accepted **[V]**; nonexistent 999 stored (no FK on `person_id`, db.js:218) **[V]** |
| IG-47 | Instrument select: not retired OR current | 5446-5458 | FORM | **No.** Retired instrument 2 accepted **[V]**; 999 stored (no FK) **[V]** |
| IG-48 | Grant select: not retired OR current | 5265-5277 | FORM | **No.** Retired grant 2 accepted **[V]**; 999 stored (no FK) **[V]** |
| IG-49 | Project select lists **all** projects, archived included; `project_id` FK `ON DELETE SET NULL` | 5460-5463; db.js:216 | FORM | Archived accepted **[V]**; nonexistent 999 -> FK error, rolled back **[V]** |
| IG-50 | Picking staff prefills Rate from `people.rate` (`data-rate`); picking "None" sets Rate 0 | 5480-5484 | FORM | Not applied at save: the stored `rate` is whatever is typed |
| IG-51 | Create and edit run in `DB.transaction` | 5548, 5617 | SAVE | |
| IG-52 | Edit recomputes `total_cost` from qty*rate; never alters cancel state | 5615-5619 | SAVE | **[V]** |
| IG-53 | Cancel on an already-cancelled entry reinstates it | 5652 | SAVE | **[V]** |
| IG-54 | CONFIRM (total>0): `Cancel Service Entry` three-way `Keep Entry` (red, abort) / `Cancel & Waive Charge` / `Cancel & Keep Charge` | 5629-5644, 5656-5659 | CONFIRM | |
| IG-55 | CONFIRM (total<=0): `Cancel Service Entry`, confirmText `Cancel Entry`, cancelText `Keep Entry` (neutral) | 5661-5667 | CONFIRM | retained = false |
| IG-56 | `retained = (choice==='keep')` for total>0; `false` for zero total | 5659, 5667 | SAVE | |
| IG-57 | `setServiceEntryCancelled`: cancel -> `is_cancelled=1, cancelled_at=datetime('now'), billing_retained=0/1`; reinstate -> `0,'',0`; no `updated_at` column exists | db.js:2475-2482 | DB | |
| IG-58 | Reinstate: no confirm, no state check, no conflict check | 5678-5687 | SAVE | |
| IG-59 | Read-side money rule: a row counts unless `is_cancelled && !billing_retained` | db.js:2377-2378; views.js:541-542; reports.js:489-490; exports.js:115 | DB | Writers do not enforce it; consumers apply it |
| IG-60 | KV key and value both required (trimmed) | 4511, 4541 | SAVE | `Both field name and value are required` |
| IG-61 | KV project from `data-project-id` (baked at open) else `ctx.project`; column NOT NULL + FK CASCADE | 4513; db.js:170-175 | SAVE | **[V]** 999 -> FK error; null -> NOT NULL error |
| IG-62 | CONFIRM `Delete Field` (danger, `Delete`) | 4552 | CONFIRM | |
| IG-63 | `kvEditSave` has no existence check and cannot move a field between projects | 4543 | SAVE | success toast on nonexistent id **[V]** |
| IG-64 | Output type and title required (trimmed) | 4654, 4700 | SAVE | `Type and title are required` |
| IG-65 | Type options = `vocabList('OUTPUT_TYPE')` (`publication, acknowledgement, dataset, thesis, software, talk, poster, other` + added) + current; default `publication` | 4585; consts.js:42 | FORM | **No.** `weird` stored **[V]** |
| IG-66 | DOI optional; if present must normalise to `10.xxxx/...`; stored normalised | 4655-4656, 4701-4702; ui.js:949 | SAVE | **[V]** `https://doi.org/10.1000/xyz` -> `10.1000/xyz` |
| IG-67 | URL optional; if present must start `http://` or `https://` (case-insens.); stored verbatim | 4657, 4703; ui.js:840 | SAVE | **[V]** `javascript:` refused |
| IG-68 | Per-type visible fields (`OUTPUT_TYPE_FIELDS`): `thesis`, `talk`, `poster` hide **DOI only**; all other types and unknown/custom types (`default` = `other`) show reference, doi, url, authors, acknowledges_facility. Reference label relabelled per type. Title/Date/Note always shown | consts.js:53-63; app.js:4609-4619 | FORM | **No re-check, no clearing.** Hidden fields are read, validated and stored (thesis + doi + ack stored **[V]**; invalid hidden DOI blocks save **[V]**) |
| IG-69 | Acknowledges-facility checkbox -> 0/1 | 4650, 4694 | SAVE | |
| IG-70 | `file_id` = `Number(raw)` or null; FK to `files` `ON DELETE SET NULL` | 4658, 4704; db.js:243 | SAVE | **[V]** `abc` -> NULL silently; 999 -> FK error; a file belonging to a *different project* accepted |
| IG-71 | File attachment only arrives by prefill from the import path; edit dialog cannot change it | 4600, 4697-4699 | FORM | |
| IG-72 | Output `project_id` from `data-project-id` else `ctx.project`; NOT NULL + FK CASCADE; edit never moves it | 4643; db.js:233 | SAVE | **[V]** 999 -> FK error; null -> NOT NULL error; archived project accepted |
| IG-73 | Blank output date falls back to local day of `created_at` at read time | db.js:3740-3742; ui.js:660-663 | DB | Malformed dates (e.g. `31/12/2026`) stored and mis-sort/mis-range **[V]** |
| IG-74 | CONFIRM `Delete Output` (danger, `Delete`) | 4716 | CONFIRM | |
| IG-75 | Output text fields trimmed, defaults `''` | 4644-4653 | SAVE | |

**Counts by KIND (75 rules):** SAVE 38, FORM 18, DB 10, CONFIRM 8, ADMIN 1.

### 2b. Absent rules (nothing enforces these anywhere)

| ID | Missing rule | Evidence |
|---|---|---|
| G-01 | Unique instrument name (case-insens. or exact) | no UNIQUE (db.js:60-76); `Scope A` and `scope a` duplicates stored **[V]** |
| G-02 | Unique grant name/number | db.js:46-54; duplicate stored **[V]** |
| G-03 | Membership of status / cost_unit / kind / service unit / output type in a known list | IG-05/06/08/44/65 |
| G-04 | Supervisor / grant user / service staff must be staff and not retired at save time | IG-09/27/46 |
| G-05 | Existence of person/instrument/grant ids on service entries (no FK) | IG-46-48 **[V]** |
| G-06 | Archived project rejection (service entry, KV, output all accept it) | IG-49/61/72 **[V]** |
| G-07 | Admin gate on waiving a service-entry charge | IG-54 |
| G-08 | Admin check on tier-rate writes at save time | IG-13 |
| G-09 | Date shape validation (SE date, output date) | IG-39/73 |
| G-10 | Finite-number guard (NaN/Infinity -> NULL) | IG-04/42 |
| G-11 | `min_duration <= max_duration` | IG-03 |
| G-12 | Existence check on edit saves (instrument, grant, service entry, KV, output all toast success on a nonexistent id with no join rows) | **[V]** |
| G-13 | Output `file_id` belongs to the output's project | IG-70 **[V]** |
| G-14 | Idempotency: retire on retired, reinstate on active, cancel on cancelled (-> reinstate) | **[V]** |
| G-15 | Duplicate KV keys per project | `Key` twice stored **[V]** |
| G-16 | Service entries can never be deleted (no delete path; only project-delete cascade at app.js:1859 and clear-all, db.js:2707) | grep |
| G-17 | Percent range 0-100: **no operation in this domain has a percent field**; `rejectOutOfPercentRange` (2894) is never called by any function in scope | grep |

---

## 3. Hostile-input table (what the current save code does)

[V] = executed; UNVERIFIED = traced by reading only. "Rolled back" = FK error inside a transaction, nothing persisted, error toast `Something went wrong and nothing was saved: FOREIGN KEY constraint failed` from the click funnel.

| Hostile input | INST create/edit | GR create/edit | SE create/edit | KV | OUT |
|---|---|---|---|---|---|
| Nonexistent id as parent/target (project/instrument/grant/file) | Edit id 999 w/o supervisors: toast `Instrument updated`, nothing happens [V]; with supervisors: FK error, rolled back [V] | Edit 999: `Grant updated`, no-op [V]; with users: FK error [V] | Create with project 999: FK error, rolled back [V]. Edit id 999: `Service entry updated`, no-op [V] | project 999: FK error [V]; edit/del 999: edit toasts success, del silently returns [V] | project 999: FK error [V]; file 999: FK error [V]; edit 999: success toast [V]; del 999 silent [V] |
| Nonexistent person (supervisor / grant user / service staff) | 999: FK error, rolled back [V] | 999: FK error, rolled back [V] | `person_id=999` **stored** (no FK) [V] | n/a | n/a |
| Nonexistent instrument / grant on service entry | n/a | n/a | `instrument_id=999`, `grant_id=999` **stored** [V]; displays as "—" via LEFT JOIN (UNVERIFIED render) | n/a | n/a |
| Retired person as supervisor / grant user | stored [V] (ids 3,4) | stored [V] (id 4) | retired staff(3) as performing staff: stored [V] | n/a | n/a |
| Non-staff person as supervisor / service staff | stored [V] (id 1) | grant user needs no staff flag (by design) | non-staff(1) stored [V] | n/a | n/a |
| Retired instrument on a new service entry | n/a | n/a | stored [V] | n/a | n/a |
| Retired grant on a new service entry | n/a | n/a | stored [V] | n/a | n/a |
| Archived project | n/a | n/a | stored [V] | stored [V] | stored [V] |
| Unknown `cost_unit` / `status` / `kind` | stored verbatim, no error [V] (`weird`, `Exploded`, `NoSuchModality`, `Other`); unknown unit later bills per-amount (code 3422) | n/a | unknown `unit` (`parsec`) stored [V] | n/a | unknown `type` (`weird`) stored [V]; empty -> `Type and title are required` [V] |
| Negative cost / rate / quantity / tier rate | cost -5, min-duration -1: refused with `Cost cannot be negative` / `Min Duration cannot be negative` [V]; tier -1: `Tier Rate cannot be negative` [V] | n/a | qty -1: `Quantity cannot be negative`; rate -1: `Rate cannot be negative` [V]; qty -2 x rate -3: refused on qty [V] | n/a | n/a |
| Garbage / NaN numbers | `abc` cost -> 0 [V]; `1e999` cost -> **NULL** [V]; `1.5` minutes stored [V]; min 120 > max 30 stored [V] | n/a | `abc` qty -> 0, total 0 [V]; `1e999` qty -> qty NULL, total NULL [V]; 1e308 x 10 -> total NULL [V] | n/a | n/a |
| Percent outside 0-100 | no percent field | no percent field | no percent field | n/a | n/a |
| Malformed / missing date | n/a | n/a | missing -> today [V]; `not-a-date`, `2026-02-30`, `2026-01-05T10:00:00Z` stored verbatim [V]; ranged reports compare strings (`se.date >= ? / <= ?`, reports.js:157) so such rows fall outside any range with an upper bound (UNVERIFIED by running Reports) | n/a | `31/12/2026` stored [V]; blank allowed (effective-date fallback) |
| Grant end before start | **No such concept**: grants carry only name/number/note (db.js:46-54). Nothing to enforce. | | | | |
| Empty name / description / key / title | `Instrument name required` [V] (whitespace-only too: trimmed) | `Grant name required` [V] | `Description required` [V] (whitespace [V]) | `Both field name and value are required` [V] | `Type and title are required` [V] |
| Duplicate instrument name / grant code | `Scope A` and `scope a` both stored [V] | duplicate name+number stored [V] | n/a | duplicate key stored [V] | n/a |
| Output fields hidden by the chosen type | n/a | n/a | n/a | n/a | `thesis` + doi + ack: stored [V]; `thesis` + garbage DOI: refused [V]; hidden fields never cleared |
| URL scheme | n/a | n/a | n/a | n/a | `javascript:alert(1)` refused [V]; `HTTP://x.org` stored uppercase [V] |
| Cancel an already-cancelled service entry | n/a | n/a | **reinstates it** (toast `Service entry reinstated`) [V] | n/a | n/a |
| Reinstate a non-cancelled entry | n/a | n/a | rewrites `0,'',0`, toast success [V] | n/a | n/a |
| Waive a service-entry charge without Admin Mode | n/a | n/a | **allowed**: `Cancel & Waive Charge` -> `billing_retained=0` [V]; storage flag `admin-mode` is never read in the SE code | n/a | n/a |
| Tier rate for nonexistent tier / non-admin | tier 77 stored [V]; admin never re-checked (inputs simply absent in the browser) | n/a | n/a | n/a | n/a |
| Omitted join list on edit | supervisors omitted -> all supervisors deleted [V]; tier inputs omitted -> overrides untouched | allowed users omitted -> all deleted (by code 5349-5350) | n/a | n/a | n/a |
| Duplicate / NaN ids in a join list | duplicates ignored [V]; `'x'` silently skipped [V] | same code path (UNVERIFIED run, same `INSERT OR IGNORE`) | n/a | n/a | n/a |
| String ids (`'1'`) | work via SQLite affinity [V] | same | `cancelServiceEntry('1')` works [V] | same | same |
| Retire already-retired record | re-prompts, rewrites `retired_at` [V] | same [V] | n/a | n/a | n/a |
| Output `file_id` from another project; `abc` | n/a | n/a | n/a | n/a | other project's file accepted [V]; `abc` -> NULL [V] |

---

## 4. Money

### 4.1 Service-entry total

* **Formula:** `total_cost = UI.round2(qty * rate)` (5544 create, 5615 edit). `round2(n) = Math.round((Number(n)||0)*100)/100` (ui.js:737).
* **Inputs:** `qty` and `rate` only, each `Number(field)||0`, each >= 0. There is no tax, overhead, discount, tier or group-discount component (db.js:503-506 comment: "no overhead/tax — a direct charge").
* **Typed vs resolved:** everything is typed. `rate` is *prefilled* in the form from `people.rate` when staff is changed (5480-5484, `data-rate`, from `serviceStaffSelectOptions` 5427), but save never reads `people.rate`, never reads `people.rate_unit`, never reads `instruments.cost`, never resolves a tier. A headless caller must therefore pass `rate` explicitly, or the command layer must decide to resolve it (a design choice, not current behaviour). `total_cost` is never accepted from the form.
* **Stored:** `qty`, `unit`, `rate`, `total_cost` all persisted; `rate` keeps full precision (`10.005`), `total_cost` is 2dp.
* **Edit:** recomputed from the dialog's current qty and rate every save (5615). The stored total is only "frozen" until the next edit: **[V]** a legacy row with `total_cost=100, qty=1, rate=1` became `1` after a no-op edit. The comment at 5419-5421 ("never recomputed ... matching every other cost snapshot") is true of reports/exports, not of `seEditSave`.
* **Non-finite:** `Infinity` qty/rate/overflow product -> `NULL` in `qty`/`total_cost` **[V]**; readers use `|| 0`.
* **Counting:** a row counts toward Project Costs/Reports unless `is_cancelled && !billing_retained` (IG-59).

### 4.2 Complete cancel/reinstate billing rule (service entry)

| Step | Behaviour |
|---|---|
| Cancel, entry already cancelled | Becomes a reinstate (5652) |
| Cancel, total > 0 | User picks Waive or Keep (no timing logic, no config, no Admin Mode). `billing_retained = 1` iff Keep |
| Cancel, total <= 0 | Plain confirm; `billing_retained = 0` |
| Dialog dismissed/abort | Nothing written |
| Write | `is_cancelled=1, cancelled_at=datetime('now') (UTC text), billing_retained` |
| Reinstate | `is_cancelled=0, cancelled_at='', billing_retained=0`; always allowed |
| Edit while cancelled | Allowed; total recomputed; flags untouched, so a kept charge can be changed after the fact **[V]** |
| Counted amount | `total_cost` if not cancelled; if cancelled: `total_cost` when `billing_retained=1`, else 0 |

### 4.3 Differences from the booking rule (CLAUDE.md "Bookings are cancelled, not deleted"; code app.js:4285-4403)

1. **No delete branch.** Booking with no attendees/line items/cost is hard-deleted (`countBookingRefs`, `Delete Booking` confirm, 4331-4342). A service entry has no delete at all, even at zero total (only the zero-total cancel confirm).
2. **No timing rule.** Booking `retained` depends on `bookingHasStarted` (`date`+`start_time` vs now, 4287-4292); SE has no start time and never asks.
3. **No configurable policy.** Booking reads `cancel_before_start_charge` (default 0) and `cancel_after_start_charge` (default 1) from config (4350-4352, Settings views.js:2084-2092); SE has no config.
4. **No Admin gate.** Booking offers the three-way waive dialog only when `started && adminOn && total > 0` (4355); otherwise the charge follows the rule with a plain confirm and "Only Admin Mode can waive it." SE offers the three-way dialog to every user whenever `total > 0` (5656), and the code comment at 5626 states the omission is deliberate. CLAUDE.md says billing decisions are admin-gated "exactly as the group-discount Revoke/Apply control is"; for service entries this is false.
5. **Retained derivation:** booking `retained = total>0 && ruleRetain` (4377) or the admin choice; SE `retained = choice==='keep'` or false.
6. **Slot semantics:** booking cancel frees the slot (`findBookingConflicts` filters `is_cancelled=0`); SE has no slot.
7. **Reinstate:** booking `reinstateBooking` is async, re-runs `findBookingConflicts` and can refuse with `Cannot reinstate — ...` (4387-4403); SE reinstate has no checks.
8. **Timestamps:** `setBookingCancelled` also sets `updated_at`; `service_entries` has no `updated_at` column.
9. **Same:** already-cancelled -> reinstate toggle; dismiss = no-op; `cancelled_at` = UTC `datetime('now')`; reinstate resets `billing_retained=0`; edit does not touch flags; money-counting predicate identical; toast pair `... cancelled — charge kept` / `... cancelled`.
10. **UI side effect:** both service-entry actions close the topmost modal whatever it is (5673-5674, 5684-5685); a command layer must not do that.

### 4.4 Instrument per-tier rates

* Table `instrument_tier_rates(instrument_id REFERENCES instruments ON DELETE CASCADE, tier_id INTEGER NOT NULL (no FK), cost REAL, PK(instrument_id,tier_id))` (db.js:202-207).
* **Saved** only by `iEditSave` (never on create), admin-form-only, via `DB.setInstrumentTierRate` upsert (`Number(cost)||0`). **Removed** by a blank input -> `DB.deleteInstrumentTierRate`, by the instrument delete branch (2656), and by `retirePricingTier`'s zero-ref branch (db.js:2200-2203 comment; not traced, UNVERIFIED).
* **Consumed** by `DB.resolveInstrumentCost(instrumentId, baseCost, tierId)` (db.js:2213-2216): override (even `0`) wins, otherwise `instruments.cost`; a booking with no tier uses base cost. Booking costs are snapshots, so editing `cost` or a tier rate never changes past bookings.
* Hostile: tier id nonexistent accepted; `0` override means free; junk text -> `0` override.

---

## 5. Delete-or-retire branches

| Function | Branch condition | Children explicitly cleaned | Missed / notes |
|---|---|---|---|
| `retireInstrument` | `countInstrumentRefs.total == 0` -> delete; else retire (flag only) | instrument_staff, instrument_tier_rates, `service_entries.instrument_id` nulled, `person_instrument_training` deleted, instrument; one transaction (2654-2663) | `project_instruments`, `milestone_instruments`, `meeting_instruments` rely on cascade but are provably empty in this branch. `service_entries.instrument_id` has no FK so the explicit NULL is the only thing doing that, and refs.total==0 means there are none. Confirm text omits "service entry" though they count. Retire branch is flag-only; supervisors/tier rates retained |
| `retireGrant` | `countGrantRefs.total == 0` -> delete; else retire | nulls `meetings.grant_id`, `projects.grant_id`, `service_entries.grant_id`; deletes grant_users, grants. **No transaction** (5377-5384): a throw midway leaves partial state | grant_users cascade also exists via FK; confirm text omits service entries. Retire branch flag-only |
| `kvDel` | none (always deletes after confirm) | none needed | Missing id returns silently |
| `outputDel` | none (always deletes after confirm) | none | Does **not** delete the linked `files` row/upload **[V]**; `file_id` FK is `SET NULL` the other way around, so no dangling pointer, but the file remains attached to the project |
| `retire-/restore-` pair | `setRetired` only flips flag + `retired_at` | - | No state guard |

---

## 6. Open questions / contradictions

Contradictions with CLAUDE.md or code comments
1. **Service-entry cancel is not admin-gated** (5626 comment, [V]); CLAUDE.md (bookings section) says billing decisions are admin-gated. Decide: gate the waive choice, or document the difference.
2. **Service-entry total "never recomputed"** (app.js:5419-5421, db.js:503-506) vs `seEditSave` recomputing on every save (5615) [V].
3. CLAUDE.md says `DB.setRetired('people'|'instruments', ...)` are the only writers; `grants` and `pricing_tiers` also use it (db.js:2490-2498, app.js:5402).
4. CLAUDE.md "Cascading deletes ... follow the same pattern in any new delete path" and the G1 transaction convention: `retireGrant`'s delete branch is **not** in `DB.transaction`, `retireInstrument`'s is.
5. CLAUDE.md "History is preserved ... selectable = not retired OR already selected": implemented in FORM only; no save re-check anywhere in this domain (retired/non-staff supervisors, retired instrument/grant/staff on service entries accepted [V]). For a command layer the rule must be implemented as "reject retired unless already attached to this record" using the record's current joins.
6. `docs/` accurately says Grant "Allowed Users" is not enforced (settings-admin.html:152); code confirms: `grant_users` is read only by the edit picker and the Settings count (views.js:1849). A command that "restricts" a grant to users would imply a behaviour nothing implements.

Create vs edit path differences
7. `iSave` vs `iEditSave`: tier rates only on edit; edit loads `status` from a list lacking the current-value union (IG-05).
8. `gSave` guards `if (gid)` for the join insert; `gEditSave` has no guard (irrelevant in practice).
9. `seSave` vs `seEditSave`: identical normalisation, but staff/instrument/grant selects on edit also offer the current retired/non-staff value; create can never select one (FORM only; save identical).
10. `outputSave` reads project from the button/`ctx.project`; `outputEditSave` never touches project, `kvEditSave` likewise. No command exists to move a field/output between projects.
11. Edit-save success on a nonexistent id (instrument, grant, SE, KV, output): toasts success while writing nothing.

Design decisions the command layer must make explicitly
12. **"Retire" can delete.** Zero-reference instruments/grants are permanently deleted; the user cannot choose retire. The command result should say which happened, or take an explicit `mode`.
13. Join lists on edit are **full-replace** (supervisors, grant users). Partial-update semantics (add/remove one) must not silently wipe the rest.
14. Admin-only data (tier-rate overrides) has no server-side gate; `admin-mode` is a localStorage flag (`UI.storage`), per-browser, and read only at dialog open (2553), not at save.
15. Non-finite numbers silently become NULL; decide whether to reject.
16. Instrument `cost_unit`: anything other than `time` silently bills per-amount, so unknown values change billing semantics, not just labels. (Vocab terms can be added through `vocab-save`, which runs outside any of these saves and persists immediately even if the dialog is abandoned, app.js:215-255.)
17. Dates: SE date and output date accept any string; Reports range filters are string comparisons, so a malformed date silently drops a billable row out of ranged reports.
18. Output `file_id`: the command accepts an id; nothing ties it to the same project.
19. Should service entries ever be deletable (booking-style empty-record delete)? Today the only deletes are project delete cascade (app.js:1859) and clear-all.
20. Service-entry rate resolution: should the command default `rate` from `people.rate` when a staff id is given (the form does so only on a change event)? Current save does not.
21. Legacy instrument status outside the four constants is silently rewritten to `Available` by an edit-form save (UNVERIFIED in a browser).
