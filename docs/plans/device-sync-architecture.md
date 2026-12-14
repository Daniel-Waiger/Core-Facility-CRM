# Device sync: architecture plan

Written 2026-12-07 against `main` at `64374ec` (app 1.16.2). Status: **a plan. Nothing is built.**

Input: `docs/plans/handover/device-sync.md`, which today exists only on branch
`claude/sleepy-hamilton-1447oe` (commit `0b01172`). This plan takes its option 1 (sync through the
owner's own cloud folder, encrypted) and chooses the simplest architecture that delivers it.

Labels: **[Checked]** read in the code this session. **[Docs]** read in the provider's own
documentation this session (links at the end). **[Unverified]** not checked. **[Estimate]** a guess.

## 1. The one decision that makes this easy

**Sync the whole database as one encrypted file, not record by record.**

The handover calls record ids "the biggest single design decision", and lists what record-level
merging needs: unique ids on 26 tables with every reference rewritten, a "changed when" column on 23
tables, a table of deletions, a rule for Settings writes that bypass the command layer, and a new
duty on every future write path. All of that disappears if the unit of sync is the whole database:

- The app already stores the database as one blob (`core.db` in IndexedDB) and rewrites it whole on
  every save. **[Checked]** `flush()` in `js/db.js`.
- The app already knows how to replace the whole database safely, with rollback, attachments
  included. **[Checked]** `restoreBackup()` in `js/db.js`.
- Ids, deletes, Settings, the change history and files all travel inside the blob unchanged. No
  command, no table and no rule in `CLAUDE.md` changes.

**The cost, stated plainly:** two devices cannot both change data while apart and have the changes
combined. If that happens the app does not guess: it shows both sides and the person picks one (the
other is saved as a backup file first). For one person moving between a PC and a tablet this is rare,
because each device fetches the newest copy when it is opened and sends its changes seconds after each
save. Google Drive treats ordinary (non-Docs) files the same way.

**When this is the wrong design:** several staff editing at the same time. That is the server track
(ROADMAP Tier 5), not a bigger version of this. See section 12.

## 2. What "seamless" can honestly mean

- Change on the PC, open the tablet: the change is there within a few seconds. Yes.
- Works offline; catches up when the network returns. Yes.
- Never type a password again: **mostly yes**, while the browser stays signed in to the provider.
- Never renew the connection: **no.** A browser app with no server cannot hold a long-lived
  permission, so it must renew it. Renewing is not a login (pages re-read 2026-12-07):
  - Google: the access token is short-lived (a sample shows about one hour) and the browser gets no
    refresh token. A new one is asked for "from a user-driven event such as a button press"; a person
    who already agreed is "prompted only the first time". So: one click, a window may flash, no
    password. A renewal with no click at all is not documented. **[Docs]**
  - Microsoft: the refresh token for a browser app lasts 24 hours and renewing does not extend it.
    Then the sign-in page must be visited once; "users don't have to enter their credentials and
    usually don't even see any related user experience, just a reload of your application".
    **[Docs]** So: about one page reload a day, which the app can do when it is opened.
  - Apps that never ask usually have a server, or are installed programs; both get long-lived
    permissions (Microsoft: 90 days). **[Docs]** for Microsoft, **[Inference]** as the general reason.
  - An organization does not set these two limits. Its administrators can add stricter rules or
    revoke access. **[Docs]** for revoking; other organization rules **[Unverified]**.
  - Dropbox: a browser app can get a refresh token with PKCE. **[Docs]** Whether its token endpoint
    accepts requests from a browser page is **[Unverified]**.

So "signed out" is a normal state of the design, not an error: the app keeps working locally, a small
indicator says "Reconnect to Sync", and one tap resumes. Nothing is lost while disconnected.

## 3. The pieces

```
 js/app.js, js/views.js      Settings card "Device Sync", top-bar indicator, conflict dialog
        |
 js/sync.js   (Sync)         the engine: when to check, the decision rule, encrypt, state
        |            \
 js/db.js (4 small          js/sync-<provider>.js     one adapter: sign in + four file operations
 additions, section 6)      (gdrive | onedrive | dropbox)
```

- **`js/sync.js`** holds every rule. It never touches the page and never calls a provider directly.
- **An adapter** knows one cloud. It holds no rule. Swapping provider = swapping this one file.
- **`js/db.js`** gains four small functions; its existing behaviour does not change.
- **The command layer is not touched.** Sync is not a command and writes no `change_log` line: it
  replaces the database, exactly as Restore Backup does.

Load order: `sync.js` and the adapter after `bridge.js`, before `views.js` (the Settings card reads
`Sync.status()`). Both need a `<script>` tag and a `sw.js` entry (`test/unit/versions.test.js`
enforces it).

## 4. What sits in the cloud folder

Three kinds of file, all in the app's own folder. **No file is ever overwritten**: every upload has
a new name. That is what removes the need for any "replace only if unchanged" feature from the
provider, which is the part that differs most between clouds.

| File | Content | Written |
|---|---|---|
| `key.json` | Not secret: the salt and settings for the passphrase, the two wrapped keys, a folder id | Once, by the first device |
| `snap-<seq>-<id>.p-<parent>[+<parent2>].cft` | One encrypted copy of the whole database | On every push |
| `file-<code>.cft` | One encrypted attachment | Once per attachment |

- `<seq>` is a counter (10 digits, zero-padded); `<id>` and `<parent>` are random 8-character ids.
  The name says which copy this one was made from. The provider sees only counters and random ids.
- `<code>` is a keyed fingerprint of the attachment's storage key, so the real file name (which holds
  the project id and the original file name **[Checked]** `fSave` in `js/app.js`) is not exposed.
- Inside a snapshot, before the database bytes, a small header: app version, device name, time,
  and the list of attachments the database refers to.

## 5. The decision rule (the heart, and it is small)

Each device remembers two things: **`base`**, the id of the cloud copy its local data came from, and
whether it has **local changes** since then. Each check lists the snapshot names (one small request),
finds the **tips** (copies that no other copy names as its parent), and decides:

| Cloud tips | Local changes? | Action |
|---|---|---|
| only `base` | no | Nothing. In sync. |
| only `base` | yes | **Send**: upload a new copy whose parent is `base`. |
| one tip, made from `base` (directly or through a chain) | no | **Receive**: download it, replace the local database. |
| one tip, made from `base` | yes | **Conflict**: both sides changed. Ask. |
| two or more tips | either | **Conflict**: two devices sent at the same moment. Ask. |
| one tip, not made from `base`, and `base` is still listed | either | **Conflict**. Ask. |
| one tip, and `base` is no longer listed (cleaned up as old) | no | **Receive** the tip. |
| one tip, and `base` is no longer listed | yes | **Conflict**. Ask. |

First use follows from the same table. The first device has no `base` and an empty folder: it sends
copy number 1. A device that joins later has no `base` and finds a tip: if its own database is empty
it receives without asking; if it holds data, that is a conflict and the person picks which side to
keep, which is the question that should be asked when two existing data sets meet.

How the three computations work, in plain words (all in one pure function, `Sync.decide(names,
state)`, in `js/sync.js`):

- **"Made from `base`"** — start at the tip, read the parent id in its name, step to that copy, and
  repeat. If the walk arrives at `base`, the tip contains everything this device had. A copy with two
  parents (see below) is followed down both.
- **New `<seq>`** = the highest counter in the list, plus one. It only orders the list for cleanup
  and display; correctness never depends on it.
- **"Local changes"** = `localRev` is not equal to `syncedRev`. `localRev` is a number `js/db.js`
  adds 1 to on every save; `syncedRev` is the value it had when this device last sent or received.

**Settling a conflict** uploads one more copy that names **both** sides as parents and holds the
chosen side's data. After that there is one tip again, and the other device, seeing a tip made from
its own `base`, receives it without asking a second time. The side not chosen is first downloaded as
an ordinary backup file (the existing pre-restore safety copy **[Checked]** `doRestore`), and stays in
the cloud history until cleanup.

**Cleanup**: after a send, when there is exactly one tip, delete copies more than 20 steps behind it.
Because only ancestors of the single tip are ever deleted, a device whose `base` has vanished and
that has no local changes can receive safely. Attachment cleanup is deferred (phase 5); v1 never deletes one.

Because `decide` is a pure function of a list of names and three local values, it can be tested
exhaustively under Node with no browser, no cloud and no database.

## 6. The four additions to `js/db.js`

This is the whole contact surface between sync and the rest of the app.

1. **`localRev`** — a counter stored beside the database (`core.rev`) and written **in the same
   IndexedDB transaction** as `core.db`, so a crash can never leave "data changed" without "counter
   moved". Today `idbSet` writes one key **[Checked]**; add an `idbSetMany`. Writes made by
   `migrate()` at boot must **not** move it (most of `migrate()` uses `db.exec`, which does not mark
   the database changed; the pricing-tier seed uses `run()` and does **[Checked]**, so boot needs a
   "migrating" flag). Otherwise two devices that both update the app would each look changed.
2. **`DB.snapshot()`** — flush, then return `{ bytes, rev, uploadNames }`.
3. **`DB.replaceDatabase(bytes, { keepUploads, addUploads, alsoSet })`** — the body of
   `restoreBackup()` from "wait for the save to finish" onward, pulled out so both callers share it:
   the generation bump, the swap, `migrate()`, the rollback, the attachment replace. Two differences
   from a restore: attachments already on the device are kept instead of rewritten, and the sync
   state (`alsoSet`) is written in the same transaction as the database.
4. **`DB.onPersisted(fn)`** — called after a save reaches IndexedDB. Sync uses it to schedule a send.

Sync's own state lives in the same IndexedDB store under `sync:state` (`base`, `syncedRev`, device
id and name, a "send in progress" note, last result) and `sync:key` (the unlocked keys). It is in
IndexedDB, not `UI.storage`, because it must be written together with the database, and because the
database name already separates the demo sandbox.

**The "send in progress" note**: written before an upload starts, naming the copy about to be made.
If the tab dies after the upload but before the state is saved, the next check finds a tip with that
id and adopts it instead of reporting a conflict with its own upload.

## 7. Encryption

Uses only what the browser provides (Web Crypto, already used by `js/bridge.js` **[Checked]**). No
library.

- **Passphrase → key.** The passphrase is run through PBKDF2 (SHA-256, 600,000 rounds, a random salt
  kept in `key.json`). In plain words: the browser scrambles the passphrase 600,000 times so each
  guess costs an attacker real time. The result never leaves the device and is used once, to unlock:
- **Two random keys**, made by the first device and stored locked inside `key.json`: one encrypts
  file contents, one produces the attachment name codes. Because files are encrypted with these and
  not with the passphrase itself, the passphrase can be changed without re-uploading anything.
- **Each file**: AES-256-GCM with a fresh random 12-byte starting value, and the file's own name
  mixed in as "associated data". In plain words: the file cannot be read or altered without the key,
  and a file renamed to pose as a different copy fails to open.
- **Typed once per device.** After unlocking, the two keys are saved in IndexedDB as browser key
  objects marked non-extractable (usable, not readable). A new device asks for the passphrase once.
- **If the passphrase is forgotten**: the cloud copy cannot be read by anyone, but nothing is lost.
  Every device still has its data, unencrypted, as today. Reset the cloud folder from the device with
  the right data and choose a new passphrase.
- The database bytes are compressed (`CompressionStream('gzip')`) before encryption where the browser
  has it; the header records whether they were.

What the provider can still see: how many files, their sizes and when they change.

## 8. The adapter

```
{ id, label,
  signIn({ interactive }) , signOut() , account() ,   // account(): name shown on the card, or null
  list(prefix)  -> [{ name, ref, size }] ,
  get(ref)      -> ArrayBuffer ,
  put(name, bytes) -> ref ,                           // always a new name; never replaces
  remove(ref) }
```

Every error an adapter throws is one of three kinds: `auth` (show "Reconnect"), `offline` (retry
quietly), `other` (show the message). The engine needs nothing else from a provider.

A **memory adapter** (in `test/`, never shipped) implements the same seven functions over a `Map`
shared by two simulated devices. It is the first adapter written, and it is how phases 1 to 3 are
built and tested before any cloud account exists.

| Provider | Hidden app folder | Staying signed in from a browser | Notes |
|---|---|---|---|
| Google Drive | `drive.appdata` permission; listed as a recommended scope **[Docs]**; whether it needs an app review **[Unverified]** | A tap about once an hour **[Docs]**; exact silent-renewal behaviour **[Unverified]** | Needs Google's sign-in script loaded from Google, so sign-in does not work offline (sync is not needed offline) |
| OneDrive | `Files.ReadWrite.AppFolder`; Microsoft's own pages **disagree** on whether it works for university (work/school) accounts **[Docs]** — must be tested with a real account | 24 hours, then a login-page visit **[Docs]** | A university may require its IT admin to approve the app **[Unverified]** |
| Dropbox | App-folder apps exist **[Unverified]** | Refresh token available to browser apps **[Docs]**; browser access to the token endpoint **[Unverified]** | Likely the least re-signing, if the university allows it |

The app's sign-in registration (a public client id) is tied to the address the app is served from.
The official GitHub Pages address gets one built in; a facility hosting its own copy must register
its own, so the id is a Settings field with a default. **[Unverified]** for each provider's exact
rules.

`sw.js` today passes every GET, including cross-origin ones, through its cache-first branch
**[Checked]** (it does not store them, but it handles them). Add an early return for requests to
another origin so provider calls never touch the service worker.

## 9. When sync runs, and what the person sees

- **Runs** in one tab only: never in the demo sandbox (`IS_DEMO`), never in a read-only tab
  (`DB.isReadOnly`), never in the in-memory fallback session, never when the card is off.
- **Checks**: at app open (the first screen waits up to 3 seconds for it, so the tablet opens on
  current data and the commonest false conflict cannot happen); when the tab becomes visible or the
  network returns; every 60 seconds while visible.
- **Sends**: 3 seconds after a save reaches IndexedDB. One operation at a time.
- **Receives only when it is safe**: no dialog open (an open Edit dialog would send back what it
  showed, the same reason `watchDemoDay` waits **[Checked]**), no command running, no local changes.
  Otherwise it waits and the indicator says an update is ready. After a receive: close nothing (none
  is open), redraw the current screen.
- **App versions**: a device refuses a copy written by a newer app version and says "Update the app
  on this device to keep syncing" (a reload fetches it; the shell is network-first **[Checked]**).
  A copy from an older version is migrated on arrival, as a restored backup is.
- **Indicator** (beside the saved dot): Synced · Syncing · Offline · Reconnect to Sync · Update Ready ·
  Needs Attention (a conflict).
- **Settings card "Device Sync"**, gated by Admin Mode like every card (`ADMIN_ACTS`,
  `requireAdmin`, `Views.adminGate`): Set Up Sync on This Device / Join Existing Sync, account,
  device name, last synced, Sync Now, Change Passphrase, Reset Cloud Copy, Turn Off. Turning off and
  Reconnect stay open without Admin Mode, as `assistant-off` does.
- **Conflict dialog** (danger: the red button is Cancel): for each side the device name, when it last
  changed, and the same five counts Restore Backup shows (`DB.liveSummary` /
  `inspectBackupCandidate` **[Checked]**). Buttons: `Keep This Device's Data` /
  `Use the Other Device's Data`. Device names come from the cloud file, so they are untrusted text
  and are escaped.

**Not synced, on purpose** (all in `UI.storage`, per browser): Admin Mode, theme, the assistant
connection and its pairing code, the auto-backup folder. The assistant connector is unaffected.

## 10. Build order

Each phase ends green and can be merged alone. Sizes are **[Estimate]**.

| # | Phase | Files | Proves | Size |
|---|---|---|---|---|
| 1 | Engine core, no cloud, no screen | `js/sync.js` (`decide`, names, envelope, crypto); `test/unit/sync-decide.test.js`, `sync-crypto.test.js` | Every row of section 5; wrong passphrase, altered file and renamed file all refused | S |
| 2 | Database additions | `js/db.js` (section 6); `restoreBackup` now calls `replaceDatabase`; unit tests for the counter, the migrate flag, crash points | Existing restore tests still pass untouched | S–M |
| 3 | Two simulated devices | Engine loop + memory adapter; `test/unit/sync-engine.test.js`: send, receive, both changed, simultaneous send, tab dies mid-send, cleanup, attachments, newer-version copy | The whole behaviour, with no cloud | M |
| 4 | Screen | Settings card, indicator, conflict dialog, boot wait; `test/browser/sync.spec.js` with two browser contexts on a stand-in adapter (the pattern `assistant-helper.js` uses); demo never syncs; read-only tab never syncs; open dialog delays a receive; Admin Mode gate | Usable end to end against the stand-in | M |
| 5 | One real provider | `js/sync-<provider>.js`, client id setting, `sw.js` early return; attachment cleanup; manual chapter, README, `CLAUDE.md` section, version bump | Real PC ↔ real tablet | M, plus registration and any approval wait |

Phases 1 to 4 need **no owner decision and no cloud account**. Only phase 5 depends on the provider.

Test hooks follow the existing rule: a stand-in adapter can be injected only when the page's harness
set `window.__CFT_TEST_HOOKS__` before the scripts loaded. All suites run under
`TZ='Asia/Jerusalem'`.

## 11. Owner decisions, with a default for each

| Question (from the handover) | Changes | Default if unanswered |
|---|---|---|
| Google Drive or OneDrive? | Phase 5 only | Decide after the university answers; build 1–4 meanwhile |
| One person or several staff? | Whether this design fits at all | One person, two or three devices |
| Edit on the tablet or view only? | Nothing structural: view-only is the same engine with sending switched off on that device | Edit on both |
| Privacy approval | Whether phase 5 may ship | Encryption always on, no "off" switch, so the answer to IT is "the cloud holds only scrambled data" |
| On a conflict: pick a side, or newest wins silently? | One branch in the engine | Always ask; never discard silently |

## 12. If several staff must edit at once

Do not grow this design. Record-level merging in the browser needs everything section 1 avoided, and
still has no accounts or permissions (Admin Mode is a switch, not access control). That need is the
server track, ROADMAP Tier 5; item 5.12 already makes the backup file the way onto it. Nothing in
this plan blocks that path, and nothing here is thrown away by it: the data stays one ordinary
database.

## 13. Open risks

- **Size.** Every send uploads the whole (compressed) database. Typical size for this facility is
  **[Unverified]**; measure `DB.buildBackup()` on real data before phase 5. Attachments are sent once
  each and do not repeat.
- **Tablet storage eviction.** Whether the tablet's browser can clear IndexedDB under storage
  pressure for an installed PWA is **[Unverified]**. With sync on, a wiped tablet simply joins again.
- **Chrome on Android and folder access.** Not needed by this design (the tablet uses the provider's
  web API, not a local folder); the handover's question is left open: sources found this session
  disagree on which Chrome version added `showDirectoryPicker` on Android. **[Unverified]**
- **Provider rules** marked **[Unverified]** in section 8 must be confirmed with a real account
  before phase 5 is estimated.
- **A provider that deletes or rolls back files** could make a device believe an old copy is the
  newest. The engine can notice (`base` gone while the highest counter went down) and stop with a
  warning; in scope for phase 3.

## Sources read this session

- Google: [Using the token model](https://developers.google.com/identity/oauth2/web/guides/use-token-model), [Authorizing for Web](https://developers.google.com/identity/oauth2/web/guides/overview), [Choose Google Drive API scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
- Microsoft: [Refresh tokens](https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens), [App folder](https://learn.microsoft.com/en-us/graph/onedrive-sharepoint-appfolder), [OneDrive permissions reference](https://learn.microsoft.com/en-us/onedrive/developer/rest-api/concepts/permissions_reference)
- Dropbox: [Using OAuth 2.0 with offline access](https://dropbox.tech/developers/using-oauth-2-0-with-offline-access)
- Chrome on Android: [Intent to Ship: File System Access on Android and WebView](https://groups.google.com/a/chromium.org/g/blink-dev/c/x3IcFv2jY6c/m/LUOy9WHHBQAJ), [caniuse: showDirectoryPicker](https://caniuse.com/mdn-api_window_showdirectorypicker)

These were read as search summaries, not page by page; treat each **[Docs]** label as "the provider's
documentation says so according to a search this session", and re-read the page before relying on it.

## 14. Build contract (the interfaces phases 1 to 4 share)

Added 2026-12-07 when the build started. Where this section and sections 1 to 13 differ, this one
wins. A phase may add to an interface; it may not change what is written here without saying so in
its report.

### 14.1 Names in the cloud folder

- Snapshot: `snap-<seq>-<id>.p-<parents>.cft`. `<seq>` is 10 digits, zero-padded. `<id>` is 8
  characters of `a-z0-9`. `<parents>` is one or more ids joined by `+`; a first copy has the single
  parent `0`. Example: `snap-0000000007-k3f9x2ab.p-m1q8zz0c+a7d2k9pp.cft`.
- Key file: `key-<n>-<id>.json`, `<n>` 4 digits. The highest `<n>` is the one in force (a tie: the
  larger `<id>`). A passphrase change writes `<n>+1`, then removes the older ones.
- Attachment: `file-<code>.cft`, `<code>` 32 lowercase hex characters.
- Any other name in the folder is ignored, never deleted.

### 14.2 Pure functions in `js/sync.js` (phase 1)

`window.Sync` is an IIFE like every other `js/` file and must also load under Node through
`test/unit/helpers/load-module.js` (`loadApp(['consts', 'sync'])`): no page access at load time.

- `Sync.names.snap({ seq, id, parents })`, `Sync.names.parseSnap(name)` (null when not a snapshot
  name), `Sync.names.key(n, id)`, `Sync.names.parseKey(name)`, `Sync.names.file(code)`,
  `Sync.names.newId()`.
- `Sync.decide(names, state)`, `state = { base, baseSeq, changed, pending, localEmpty }` (`base` and
  `pending` are snapshot ids or null). It returns exactly one of:
  - `{ action: 'idle' }`
  - `{ action: 'push', parents: [ids], seq }`
  - `{ action: 'pull', tip: name }`
  - `{ action: 'adopt', tip: name }` — the only tip is this device's own interrupted upload
    (`pending`); take it as `base` without downloading.
  - `{ action: 'conflict', reason, tips: [names] }`, `reason` one of `both-changed` (one tip made
    from `base`, and local changes), `fork` (two or more tips), `unrelated` (one tip not made from
    `base` while `base` is still listed, or no `base` and local data), `rolled-back` (`base` is not
    listed and the highest `<seq>` is below `baseSeq`, or the folder is empty while `base` is set).
  - No `base`, one tip, `localEmpty` true: `pull`. No `base`, empty folder: `push` with parent `0`.
- `Sync.mergeParents(names)` — the ids of every tip: the parents of the copy that settles a conflict.
- `Sync.prunable(names, keep)` — snapshot names safe to delete: only when there is exactly one tip,
  only its ancestors, only those more than `keep` (default 20) steps of `<seq>` behind it.
- `Sync.crypto` (all async, Web Crypto only):
  - `createVault(passphrase, { iterations })` → `{ keyFile, keys }`; `openVault(keyFile, passphrase)`
    → `keys`, or throws an error with `code: 'wrong-passphrase'`;
    `changePassphrase(keyFile, oldPassphrase, newPassphrase)` → a new `keyFile` (same `vaultId`, same
    keys).
  - `keyFile` is a plain object: `{ kind: 'core-facility-sync-key', format: 1, vaultId, kdf: { name:
    'PBKDF2', hash: 'SHA-256', iterations, salt }, wrapped: { iv, data } }` (binary as base64).
    Default 600,000 iterations; tests pass a small number.
  - `keys = { vaultId, enc, mac }`: an AES-GCM key and an HMAC key, both non-extractable.
  - `seal(keys, name, header, payload)` → `Uint8Array`: `CFT1` (4 bytes), a 12-byte random starting
    value, then AES-256-GCM of (4-byte big-endian header length, header as UTF-8 JSON, payload). The
    associated data is `<vaultId>/<name>`.
  - `open(keys, name, bytes)` → `{ header, payload }`, or throws `code: 'bad-format'` /
    `code: 'tampered'` (wrong key, altered bytes, or a different name).
  - `fileCode(keys, storageKey)` → 32 hex characters (HMAC-SHA-256 of the storage key, first half).
  - `compress(bytes)` / `decompress(bytes)` (gzip; `compress` returns null where the browser cannot).

### 14.3 Additions to `DB` in `js/db.js` (phase 2)

- `DB.localRev()` — the save counter of what is in IndexedDB now. Stored as `core.rev`, written in
  the same IndexedDB transaction as `core.db` by every save. Not moved by a save that holds only
  what `migrate()` wrote at boot or inside `replaceDatabase`. Read again wherever `core.db` is read
  again (boot, a tab taking over from another, a tab discarding its changes).
- `DB.hasUnsavedChanges()` — true while a change is in memory and not yet in IndexedDB.
- `DB.snapshot()` (async) → `{ bytes, rev, uploads }`: saves anything pending, then returns the
  database bytes, the counter those bytes belong to, and the names of the stored attachments.
- `DB.replaceDatabase(bytes, { uploadNames, addUploads, alsoSet, expectRev })` (async) → `{ rev }`.
  The shared body of `restoreBackup`. Checks the bytes as `inspectBackupCandidate` does before
  touching anything. With `expectRev`, refuses (`code: 'local-changed'`, nothing touched) unless the
  counter equals it and nothing is unsaved, checked in the same synchronous step as the swap.
  `uploadNames` is the full list the new database needs: attachments not on it are deleted, those on
  it and already stored are kept as they are, `addUploads` (a `Map` of name → `Blob`) are written.
  `alsoSet` (an object whose keys all start with `sync:`) is written in the same IndexedDB
  transaction as the database and the counter. Refuses in a read-only tab, as `restoreBackup` does.
- `DB.onPersisted(fn)` → a function that removes the listener. `fn(rev)` is called after each save
  that moved the counter.
- `DB.syncStore.get(key)` / `.set(key, value)` / `.del(key)` (async) for keys starting with `sync:`.
- `DB.inspectBytes(bytes)` (async) → the same counts `inspectBackupCandidate` returns, for the
  conflict dialog.
- `DB.isMemoryOnly()` — true in the in-memory fallback session (sync stays off there).
- Added while building: `alsoSet` may also be a function `(rev) => object`, called with the counter
  the replace will store, so the engine records that number in the same transaction as the new
  database; and `DB.listUploadNames()` (async) lists the stored attachments without loading them.

### 14.4 The engine (phase 3) and what the screen calls (phase 4)

- Adapter: section 8, with errors carrying `kind: 'auth' | 'offline' | 'other'`.
  `Sync.registerAdapter(adapter)`; `Sync.adapters()`.
- `Sync.createEngine({ db, adapter, appVersion, now, gate, random })` builds an engine over a
  database port (the functions of 14.3) so tests run two engines against one in-memory adapter. The
  app's own engine is built by `Sync.start()` over the real `DB`.
- State under `sync:state`: `{ v: 1, enabled, adapterId, vaultId, deviceId, deviceName, base,
  baseSeq, syncedRev, pending, lastSyncedAt }`; the unlocked keys under `sync:key`.
- Snapshot header: `{ format: 1, app, device: { id, name }, at, gzip, uploads: [storage keys] }`.
  Attachment header: `{ format: 1, key, type }`.
- For the screen: `Sync.status()` → `{ available, enabled, state, account, deviceName, adapterId,
  lastSyncedAt, error, conflict }` with `state` one of `off`, `synced`, `syncing`, `offline`,
  `needs-sign-in`, `update-ready`, `conflict`, `needs-app-update`, `needs-rejoin`, `error`;
  `Sync.onChange(fn)`; `Sync.checkAtBoot(ms)`; `Sync.connect(adapterId)` → `{ vaultExists }`;
  `Sync.setUp({ passphrase, deviceName })`; `Sync.join({ passphrase, deviceName })`;
  `Sync.syncNow()`; `Sync.reconnect()`; `Sync.turnOff()`; `Sync.resolveConflict('mine' | 'theirs')`;
  `Sync.changePassphrase(old, new)`; `Sync.resetCloud({ passphrase })`; `Sync.poke()` (the screen
  says a waiting receive may be possible now); `Sync.setGate(fn)` (fn returns true when a
  receive may replace the database now); `Sync.onApplied(fn)` (called after a receive replaced it).
- `status().available` is false, and the Settings card and indicator are not drawn, when no adapter
  is registered. No adapter ships before phase 5, so phases 1 to 4 change nothing a person sees.

## 15. What was built, and what an independent review changed

Added 2026-12-08. Phases 1 to 4 are built on branch `ccr-cdc0153c-a0prsp`. Where this section and
an earlier one differ, this one wins. No cloud adapter exists yet (phase 5), so none of it is visible
or runs in production.

### 15.1 Corrections to earlier sections

- **Section 5, "a device whose base has vanished … can receive safely"** is true only when cleanup
  can explain the missing copy: the newest copy is more than 20 steps ahead and nothing older than
  the base is still listed. Otherwise the device is asked (`base-missing` or `rolled-back`), and
  only after a second listing ten seconds later agrees, because a provider's listing may lag.
- **Section 5, "the side not chosen is first downloaded as a backup file"** holds only for "use the
  other device's data". When this device's data is kept, the other copy stays in the cloud history
  (20 copies) and the app has no screen to bring it back. A "restore an earlier cloud copy" screen
  is not built.
- **Section 5, conflict with more than two devices:** every newest copy this device does not hold
  is listed, each with its own choice. A device that holds nothing those copies lack is not offered
  "keep this device's data".
- **Section 7, changing the passphrase** does not lock out someone who knew the old passphrase and
  kept an old copy of the cloud folder: the keys stay the same. Only Reset Cloud Copy does. A new
  passphrase needs 12 characters.
- **Section 8, what an adapter must guarantee:** `list` returns every file (all pages) with its
  size; `put` never leaves a cut-short file under the final name, or else the listed size differs.
  The engine tolerates a listing that lags behind a recent upload.
- **Section 9, "receives only when it is safe"** is now checked at the instant the database is
  swapped, not before; the gate also covers a file import, an assistant request in progress and
  Clear All Data / Restore Backup.
- **Section 14.3:** the counter is a field of the `core.db` record, not a separate key; a record
  an older version saved without one reads as a fresh number, never 0. `snapshot().uploads` is the
  attachments the data refers to. `replaceDatabase` also takes `allow`, `onSwap`, `onRevert`.
- **Section 14.4:** stored state also holds `keyName`, `owed`, `resetLeft`, and `pending` is
  `{ id, seq, rev, name, size }`. `status().conflict` is `{ reason, mine | null, others: [...] }`
  with reasons `both-changed`, `fork`, `unrelated`, `rolled-back`, `base-missing`, `unreadable`,
  `would-empty`. `Sync.onApplying` exists; action functions resolve `{ ok, … }` and never reject.

### 15.2 Decisions made while building (the owner can reverse each)

- **Clear All Data turns Device Sync off on that device first**, so a clear does not reach the
  other devices. It also signs that device out of the cloud provider.
- **Restore Backup does reach the other devices**; its confirmation says so.
- **A copy that would leave a device holding data with none is never applied silently**; the
  device is asked.
- **Answering a conflict needs Admin Mode**, like Restore Backup.

### 15.3 Known limits, not fixed

- If the provider loses a copy and more than 20 newer copies are sent before a device returns, the
  loss looks exactly like cleanup from the file names, and that device receives without being
  asked. Closing this needs the history carried inside each copy.
- A cut-short ATTACHMENT upload is believed to be in the folder; the receiving device lacks that
  one file. Nothing is deleted.
- A listing that hides the key file sends the device to "join again" without a second look.
- A provider (or anyone who can write to the folder) can add file NAMES that make devices stop and
  ask, or stop sending. It cannot make a device apply wrong data: every copy is opened with the
  key first.
- Deleted records and attachments stay in the cloud, encrypted, in the 20 older copies; v1 never
  deletes an attachment from the folder. The provider sees file counts, sizes, times and which
  copy was made from which.
- Two first set-ups at the same moment can leave one device needing Reset Cloud Copy.
- A tab demoted to read-only during the attachment step of a receive can reload its data outside
  the turn-taking of whole-database operations. Reported by the database fix; not assessed further.
- One unit test failed once on 2026-12-07 during a full run with other test runs on the same
  machine, and never again; which test was not captured.

### 15.4 What phase 5 still needs

One adapter (`js/sync-<provider>.js`) meeting the guarantees above, the provider's client id as a
Settings field, the `sw.js` early return for other origins, attachment cleanup in the folder, a
measurement of the real database size, the manual chapter and README section, and a test with a
real account on a real PC and tablet.

## 16. Phase 5, Google Drive: built against the documentation, not yet tried with a real account

Added 2026-12-08 (released as app 1.20.0). `js/sync-gdrive.js` was written from Google's documentation (13 pages
read that day) and proven against a strict stand-in of Google in the tests. No Google account was
available, so the first real test is the owner's.

**What that first test will confirm or break**

- Google's sign-in window opens on the first click (and how the "click again" path feels on a tablet).
- The browser can read the two response headers a large upload depends on. If not, every file over
  5 MB fails, clearly and with no partial file, with "Google Drive did not let this browser carry
  on with a large upload…".
- The account's email can be read with the narrow permission (the card shows it, or shows none).
- A delete answers as expected, an empty folder's listing is understood, and Google's error answers
  can be read by the browser (otherwise an error looks like "offline").
- How long a sign-in really lasts.

**Decisions the documentation left open**

- No silent renewal: a new tab, or a sign-in past its lifetime, shows "Reconnect to Sync" (one click).
- Turning sync off forgets the sign-in on that device and does not withdraw the app's access at
  Google, because that would sign out every other device.
- The Google Client ID is saved per browser and is not synced.

**Steps for the owner**: the manual chapter "Device Sync".

## 17. The second independent review (2026-12-10, before release as 1.20.0)

Only phases 1 to 3 had been reviewed. Two reviewers then read everything written after that: the
fixes from the first review, the screen, the progress display and the Google Drive connection. They
proved these with failing tests, and all are fixed:

- A large upload could repeat without end, freezing sync and re-sending the same piece.
- One file that could not be uploaded stopped all syncing on that device.
- A file slower than one sign-in could never be uploaded.
- An answer from Google that stalled hung sync.
- A different Google account at Reconnect was accepted and the app's advice then split the data.
- "Use the Other Device's Data" could discard a change made after the click, or replace the data
  under an open dialog.
- A stalled receive blocked every later whole-database operation, silently.
- The safety backup was reported as downloaded when the app cannot know that.

What section 15 and 16 say that is now different: the page is blocked from the "use another
device's data" click; one attachment never blocks the rest and is shown as a note; the account is
remembered and checked; whole-database operations have time limits; the stored state also holds
`accountKey` and `accountName`, and `status()` also holds `files`.

Still not done: no review of the fixes from THIS round beyond their authors' tests, the two
reviewers' tests and both whole test groups; no run against a real Google account.

## 18. The folder connection (2026-12-14): the default for everyone

**The owner's rulings.** The owner will never pay Google API usage for other people: the Google Drive connection
stays, but only for someone who registers their OWN Google Client ID, and the app never ships a default one
(`DEFAULT_CLIENT_ID` in `js/sync-gdrive.js` stays `''`; `test/unit/sync-folder.test.js` reads every file under `js/`,
`index.html` and `sw.js`, comments included, and fails for anything shaped like a Google Client ID (`<digits>-<letters and
digits>.apps.googleusercontent.com`, the card's two documentation examples excepted) and for any non-empty default where the
stored Client ID is read or written; a test plants a Client ID as a `localStorage` default in `js/app.js` and requires it to be
caught).
The default for everyone is a folder.

**What it is.** `js/sync-folder.js` registers a second adapter, id `folder`, before Google Drive (so it is offered
first). The person picks an ordinary folder with the browser's folder window (`showDirectoryPicker`); the app writes
its encrypted files there and reads the other devices' files from it; the person's own file-sync program (Google Drive
for desktop, a sync app on a tablet, OneDrive, Dropbox, Syncthing, a USB stick) carries the folder. No network request,
no Client ID, no account. The handle is remembered in `DB.syncStore` (`sync:folder`); after the browser is closed most
browsers ask again, so the device shows "Reconnect to Sync" and one click asks permission on the remembered folder.

**Decisions made while building (the owner can reverse each).**
- A write goes to `cft-part-<random>.tmp` and is renamed to its real name with `move()`; where the browser has no
  `move()` (or refuses it) the file is written under its real name, which then holds an EMPTY file until the write
  closes (Chrome's `.crswap` behaviour), never one of the full size. A name already in the folder is never written over.
- **Which folder a device syncs through (changed after the third review, 2026-12-14).** No file of the app's names a folder. The
  first build wrote `cft-folder.json` with a random id and compared it like a Google account; the review proved that this
  second identity raced the key file: two set-ups before each other's files arrived left the sync program keeping one marker
  and the other device refused its own folder for good, and Reset Cloud Copy in an emptied folder wrote a new marker the device
  had not stored, locking out every device; a refusal also made the device forget its folder. Now the folder a device syncs
  through is the folder the browser remembers for it (the handle in `sync:folder`), and a folder chosen again at Reconnect
  (only possible when the remembered one cannot be found) is checked by what it holds: its key file in force must name this
  device's vault (`checkPlace` in `js/sync.js`). Until that check the adapter HOLDS the chosen folder (`signIn` answers
  `{ picked: true }`; `keepPlace` / `dropPlace`): a refused folder is never written to and never replaces the remembered one.
  The browser's `isSameEntry` recognises the very folder remembered. A folder whose synced copy changed (a reset elsewhere, or
  two set-ups at once) is the engine's existing `vault-reset`: join again. What cannot be told apart: a full copy of the sync
  folder holds the same synced copy as the folder moved to a new place; it is accepted, and the card's **Last Change Received**
  (`status().lastReceivedAt`) is how a person notices that nothing arrives any more (a stale copy is caught as a folder that
  went backwards). The manual says so.
- A folder that cannot be found is "offline" for a moment and, once missing at every look for 5 minutes, gone for good:
  kind 'auth' with `placeGone` (code `place-gone`), so the indicator says "Reconnect to Sync" and the card offers Reconnect,
  which opens the folder window. The card offers Reconnect in the folder's "offline" state too.
- Copies of a vault a device has left (a reset racing a lagging device) are recognised by the keys of that vault, kept on the
  device after a reset or a join (`sync:key-retired`), and removed (a newest copy that opens only with them; an attachment
  whose code under them is one this device's data uses; a key file of that vault), never asked about as "a copy that cannot be
  used". A damaged copy of the vault in force opens with neither and is asked about as before.
- A key file that stays unreadable for the settle wait is damaged (`bad-key-file`, with the way out), at join too; Reset Cloud
  Copy goes past damaged key files at the highest number and removes them, and a reset whose removals failed finishes them at
  the next check before the key check. Set-up is refused in a folder that holds any file of a synced copy.
- A size the listing cannot read (another program holds the file) is unknown, never "another size": this device's own copy is
  never removed or taken up on it. A leftover of the app's own writing (`cft-part-….tmp`, a `.crswap` of one of its names) is
  removed once it is a day old; nothing else is ever removed.
- **A folder that another program fills** (`settleMs` on the adapter, 10 minutes): no question and no "no synced copy"
  until the folder (names, sizes and times) has stayed the same for 10 minutes of watching; a gap of more than 3 minutes
  between looks starts the wait again (a sleeping tablet watched nothing); while waiting the engine looks again at least
  once a minute and the card says "Waiting for Files". The wait has an end: once questions have been held back for an hour of
  watching (never less than six times `settleMs`), the question is asked anyway and the dialog says files may still be
  arriving (`conflict.arriving`). A change of a file's time alone counts as a change (decided: a program may write a file at
  its full size and fill it in afterwards); the hour bounds what that costs. A copy that cannot be read while it is written is a copy that does
  not open, never an error; a key file still arriving is waited for, and at join is "still arriving". An adapter without
  `settleMs` (Google Drive) is unaffected.
- The choice of connection is a per-browser setting (`UI.storage` `sync-connection`) and needs no Admin Mode; set-up,
  join and everything else are gated as before. A browser without folder access gets the folder choice disabled with a
  sentence to use Chrome or Edge.

**Not yet known (only a real PC and tablet can tell).** Whether Chrome on Android offers a Google Drive folder in its
folder window and lets the app write there; whether Google Drive for desktop (streaming or mirror) and FolderSync or
Autosync carry the files whole, how late, and what temporary names they leave; how often Chrome asks for permission
again ("Allow on every visit"); whether `move()` works on a folder inside Google Drive for desktop on Windows.

