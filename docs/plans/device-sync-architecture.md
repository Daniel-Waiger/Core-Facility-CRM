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
