# Handover: syncing data between devices

Written 2026-12-07. Status: **discussion only. Nothing decided or built.**
State of `main`: `64374ec`, app version 1.16.2.

Claims marked **[Unverified]** were not checked in this session. **[Estimate]** marks a guess about effort.

## 1. What the owner asked for

> "I want a seamless update like in Google Drive or similar services."

The owner works on a PC and wants to see the same data in the app on a Samsung Galaxy tablet,
updated without manual steps.

## 2. Why it does not exist today

- The app has **no server and no accounts**. This is a deliberate design choice; see `CLAUDE.md`, "What this is".
- All data lives in one browser on one device:
  - a SQLite database (sql.js) saved to IndexedDB, written on a 400 ms autosave debounce;
  - file attachments in the same IndexedDB store, under `uploads:*` keys.
  The database name is `core-facility`, or `core-facility-demo` for the sandbox (`IDB_NAME` in `js/db.js`).
- The only way to move data today is by hand:
  1. **Settings → Export Backup** on one device.
  2. Carry the backup file over (email, Drive).
  3. **Settings → Restore Backup** (needs Admin Mode) on the other device.
  Restore **replaces everything** on the target device.

## 3. Options discussed

| # | Option | Experience | Where the data lives | Size [Estimate] |
|---|---|---|---|---|
| A | Faster one-way copy ("Send to Tablet" / "Update from PC"), optional read-only mode on the tablet | One tap, PC is the main copy | Your devices, plus the file you share | Small |
| 1 | **Sync through the owner's own Google Drive or OneDrive** (hidden app folder) | Seamless: change on the PC, open the tablet, it is there | Your devices plus your cloud account (can be encrypted) | Medium |
| 2 | Sync service (Firebase, Supabase, PowerSync or similar) | Live, real-time; opens the way to real multi-user accounts | That company's servers | Large rewrite, ongoing service |
| 3 | Small server at the institution | Same as 2 | Inside the university | Largest; needs IT to run it |
| – | Folder-sync tools (Syncthing, Dropbox app) | Do not work | – | Cannot reach a browser app's storage |

**Recommendation given:** option 1 with **encryption before upload**, on whichever cloud the
university approves. The app would encrypt with a passphrase typed on each device, so the cloud
provider holds only scrambled data. Option A is the fallback if option 1 is too much.

## 4. Questions the owner has not answered yet (ask these first)

1. **Google Drive or OneDrive?** Which does the university use and allow?
2. **One person on two devices, or several staff?** Several staff points to option 2 or 3, and to real accounts. Admin Mode is only a switch in one browser today, not access control.
3. **Edit on the tablet, or view only?** View-only makes option A enough and removes all conflict handling.
4. **Privacy approval.** [Unverified] The university may have rules on where researchers' personal data (emails, phone numbers, IDs) can be stored. Ask IT or the privacy officer.

## 5. Technical facts that shape the design (checked in the code this session)

- **Record ids collide between devices.**
  All 26 tables use `INTEGER PRIMARY KEY`. A booking made on the PC and a different booking made on
  the tablet can both be id 57.
  - Whole-file sync (newest file wins) avoids this, but loses the other device's changes.
  - Record-level merge needs globally unique ids (for example a random id column), or a device prefix, and a rewrite of every reference.
  - **This is the biggest single design decision.**
- **Only three tables have `updated_at`:** `projects`, `milestones` and `meetings` (bookings).
  Every other table has no "changed when" column, so a per-record "newest wins" rule needs new columns.
- **Deletes need tombstones.**
  A row deleted on one device must not come back from the other device's copy. Retire and archive are already flags, which helps.
  Real deletes do happen: the zero-reference branches, `milestones.delete`, the empty-booking cancel, files.
- **There is a change history** (`change_log`), but it is not usable as a sync log on its own:
  - it keeps only the newest 2,000 rows;
  - it blanks a record's input after a delete for good;
  - Settings changes and file uploads do not go through it.
- **Settings write directly:** rates, tiers, discounts, lists, renames (`DB.setConfig`, `DB.renameOrganization`, …). They need their own sync rule.
- **File attachments are stored apart from the database** (`uploads:*`). They need their own upload and download, and can be large.
- **The silent auto-backup** writes to a folder the user picks (`showDirectoryPicker`, `js/app.js`).
  - This works on desktop Chrome and Edge.
  - [Unverified] I believe Chrome on Android does not support it, so the tablet cannot use the same "write to a folder" trick. Option 1 would need the Google or Microsoft sign-in in the browser.
  - [Unverified] Registering the app with Google may need an app review, depending on the permissions. A "files this app created" or "app data folder" permission is the lightest.
- **The demo sandbox must never sync.** It has its own database name, and it now moves its own dates every day (`DB.shiftDemoDates`). Syncing it would fight that.
- **The multi-tab guard** (`multiTabGuard`, a BroadcastChannel) already makes a second tab read-only. A sync process must respect it, so only the writing tab syncs.
- **Assistant connector:** unaffected by option 1 or A; it still runs only on the PC.
  - Ruling D1 exists because data that leaves the computer goes to a third party.
  - Options 1 and 2 also send data off the device, so the same reasoning applies. That is why encryption is recommended.

## 6. A possible plan for option 1, if chosen (sketch, not agreed)

1. **Owner decisions:** cloud provider, edit-on-tablet or not, encryption yes or no, and how to settle a conflict ("newest change wins" per record, or "show me the clash").
2. **Data model:**
   - a stable unique id on every row (or a device prefix);
   - `updated_at` on every table;
   - a tombstone table for deletes;
   - a sync cursor per device.
3. **Sync engine in `js/db.js`:** after each autosave, upload the changes since the cursor; on open or when the tab is focused again, download and merge. All inside one transaction, with the same multi-tab guard.
4. **Sign-in and storage adapter:** Google Drive or OneDrive, using the app-data folder. Encrypt before upload with a passphrase (Web Crypto).
5. **Settings card "Sync":**
   - sign in and sign out;
   - last synced time;
   - a "Sync Now" button;
   - the conflict list;
   - gated by Admin Mode like every other card.
6. **Tests:**
   - two simulated devices editing, with every conflict case;
   - deletes;
   - attachments;
   - the demo sandbox never syncs;
   - run under a UTC+ time zone (date rules).
7. **Docs:**
   - a manual chapter in plain words;
   - README;
   - `CLAUDE.md` rules for any new write path (every write must also record what sync needs).

If the owner picks option A instead, steps 2 and 3 shrink to:
- a fixed export and import;
- a "last updated from PC" stamp;
- an optional read-only mode on the tablet.
