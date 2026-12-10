# Changelog

All notable changes to Core Facility Tracker are documented here.
This project uses [Semantic Versioning](https://semver.org/).

## [1.20.0] — 2026-12-09

### Added
- **Service entries bill staff time like a booking's staff line (issue #72).** An entry with a staff member and the unit "hour" is billed per hour or any part of an hour (0.4 h bills 1 h, 1.1 h bills 2 h), rounded per entry. The hours worked and the hours billed are both kept and shown ("worked 0.4 h · billed 1 h") in the service entry dialog, on the Project Costs card and on the Reports screen. Every spreadsheet of service entries gets a Billed Hours column, and the DOCX and PDF reports show the hours beside the quantity.
  - **Bill Exact Hours** on a service entry (Admin Mode, like every service entry change) bills that entry's hours exactly as worked.
  - The assistant can ask `serviceEntries.price` for an entry's figures, and `serviceEntries.create`, `update` and `list` return the hours worked and the hours billed.
- **Booking categories can have a default discount (issue #71)**, set on the Category Billing card in Settings. A brand-new database gives consult 100%: a consult's staff time is free, and its bill still shows the full value of the facility's time, with the discount on its own "Category discount" line after the lab and manual discounts. Overhead and tax are worked out on what remains.
  - **An existing installation starts with no default discount.** To make consults free, turn on Admin Mode, open Settings → Category Billing, type 100 in Default Discount % on the consult row and click Save Category Billing. Only bookings created, or moved into consult, afterwards are free.
  - **Instruments are always charged** (the owner's ruling): a category's default discount covers staff time only. A booking's instruments (time and per-unit charges) are discounted by its category only when a person in Admin Mode approves it for that one booking, with **Include Instruments** in the booking dialog (**Exclude Instruments** takes it back). The approval stays with the booking and covers the instrument charge as it was when it was given: a change of its category, or Revoke, drops it, and so does a change made without Admin Mode that would make the instruments cost more (another instrument, a longer booking, a larger amount, a lab with a smaller discount, a rate that has gone up since); the instruments are then charged in full, and the booking dialog says so before saving. What the approval covered is read from what the booking saved, so a change an admin makes to an instrument in between (its rate, or whether it is charged by time or per sample) never lets a later change without Admin Mode discount more than was approved. The open booking dialog follows Admin Mode: switched off or on in another tab of the app, its cost panel shows at once what saving will do, and an Include or Exclude Instruments choice made in Admin Mode that can no longer be saved is said before saving, with **Undo Instruments Choice**. In Admin Mode such a change keeps the approval; a change that leaves the instrument charge the same or lowers it keeps it for anyone. The amounts are compared in whole cents, as the booking stores them: the discount on the instruments is worked out and saved on its own, so a change of staff alone never moves it by a cent and never drops the approval. The booking dialog shows the discount on staff time and, when the booking has an instrument, whether its instruments are charged in full or discounted. Anyone can still choose a booking's category, but without Admin Mode no category makes an instrument cheaper.
  - In Admin Mode the booking dialog can revoke a category discount on one booking (write the reason in the notes) or apply it again.
  - The assistant can request the same approval (`categoryDiscountInstruments` on `bookings.create` and `bookings.update`); like the other billing decisions it needs "Let the Assistant Request Admin Changes" and Admin Mode, and the approval dialog shows it with "This change needs Admin Mode."
  - New assistant commands `categories.get` and `categories.update`; the second needs Admin Mode.
  - The Reports screen's Projects & Groups card adds a Given Free column per project and per lab. Gross Value and Given Free, per project and per lab, are in the Reports XLSX (Projects & Groups sheet) and in the Custom Report builder. The project and facility-wide XLSX exports carry each booking's Category Disc % and Category Discount, the DOCX and PDF project reports name the category discount in a booking's cost line, and the Project Costs card shows the value given free. Gross value and given free are before overhead and tax, and "Line Charges" on Reports is before the category discount too. A service entry's gross value is its total (its billed hours times its rate for staff time in hours).
  - The project XLSX export gets a Notes sheet: a cancelled-and-waived booking keeps its category discount as priced on the Meetings sheet (like its Subtotal), while Project Costs and Reports count it as 0.

### Changed
- **An existing service entry keeps its saved total** until its quantity, rate, staff member (added or removed), unit (to or from hour) or Bill Exact Hours changes. Saved bookings keep their totals too.
- A cancelled service entry also locks Bill Exact Hours and any edit that would switch the hour rule (a staff member added or removed, the unit changed to or from hour), along with its quantity and rate.
- The Category Billing card now saves all its rows together: if one row is refused, nothing is saved. Its changes are recorded in the change history. Clear All Data still leaves the Category Billing settings alone.
- The assistant's approval dialog shows a service entry's billed hours beside its total, and a booking's or a category's discount like its other priced values.

## [1.19.1] — 2026-12-09

### Fixed
- **The assistant works in every Claude Desktop chat, not only in the one whose copy of the helper started first.** Claude Desktop can start more than one copy of the extension's helper at the same time (seen on Windows: one in the background, one for a chat in Claude Desktop, one for a chat reached from another device). Only one program can hold the port the app connects to (47821 unless you changed it). The later copies said "Port 47821 is already in use", never tried again, and the assistant in those chats had no access; closing the copy that held the port did not help.
  - **The copies now share one connection.** The copy that holds the port serves the app as before. A copy that finds the port taken keeps running: it first checks that the holder is this helper with the same pairing code (the same proof the app asks of the helper), and then passes each request on to it. So every chat reaches the one tab that is paired, and the app is paired once.
  - **Another copy takes over when the holder stops.** A copy that does not hold the port tries it again every 2 seconds. When the holder exits, one of the others takes the port and the app connects to it on its own (it waits 2 seconds before its first try and longer between later ones, up to 30 seconds, as it always did). A request that was already passed on when the holder stopped is answered with "The connection to Core Facility Tracker was lost before it answered. Check the app to see whether the change was made." and is never sent a second time.
  - **Plain sentences when sharing is not possible:** the port is used by another program; it is held by a helper that was started with a different pairing code; or it is held by an older copy of the helper (from before 1.19.1), which cannot share. For the last two, quit Claude Desktop completely and start it again.
  - **What stays as it was:** every change still waits for your Allow in the app, lookups answer without it as before, and contact details stay hidden by default. Nothing in the app changed apart from the version number. Remote mode (`--remote`) still refuses to start when the port is taken; a remote-mode helper that holds the port does accept Claude Desktop's copies.
  - **The cost, said plainly:** a program on this computer that knows the pairing code can now send requests through a running helper. With the code it could already pose as the helper or as the app's tab, so the code protects what it protected before. A web page cannot use the new way in (a request that comes from a page is refused even with a good token), and only the helper's own list of tools is accepted. Details: "Several copies, one port" in `connector/README.md`.
  - **To get the fix:** install the extension again from the new `core-facility-connector.mcpb`, then quit Claude Desktop completely and start it again, so that no old copy is left holding the port. (Your Pairing Code setting may need to be entered again.)
  - **Not tested with Claude Desktop on Windows.** It was tested with several copies of the helper started by the test suite on Linux. Whether Claude Desktop's own copies behave the same way has not been checked.

### Changed
- **`connector_status` says when it answers through another copy.** From a copy that passes its requests on, the answer has `helperListening: true` and a new field `viaAnotherCopy: true`, and its message is "Core Facility Tracker is open and connected, through another copy of this helper that holds the port." `helperListening` now means "a helper holds the port and this copy can use it" (this copy itself, or another copy). The helper's log says once which case it is in, not on every try.
- **`connector_status` says which copy holds the port, for looking into a problem.** It adds `thisCopy` (the process id, start time and client of the copy the assistant talks to, and `holdsPort`), `portHolder` (the copy that holds the port, when it says) and `otherCopies` (the copies the holder heard from in the last 10 minutes, at most 20, with how many requests each passed on). A copy says who it is only after the holder has proved the pairing code, every value is cleaned before it is kept, logged or shown, and the log line about a port in use now names the holder's process. The helper cannot tell which chat a copy belongs to, and a process id and a client name reach the assistant like any tool answer. Details: "Several copies, one port" in `connector/README.md`.

## [1.19.0] — 2026-12-09

### Added
- **Skip and Edit in the assistant's approval dialog.** Every change request now has **Skip** beside **Allow** and **Deny**, and most have **Edit**.
  - **Skip** changes nothing, like Deny, and tells the assistant in one fixed sentence that you skipped the suggestion as not relevant, that it must not ask for it again and should carry on with the rest (code `skipped`). It is counted for nothing and never turns the connection off. Deny keeps its own sentence. Skip is a plain button: on a dialog that is red because of a removal or Admin Mode, Deny stays the red one, and Esc is still Deny.
  - **Edit** turns the request's simple fields into boxes: text (a larger box for notes), numbers, dates and times, yes/no boxes, and a choice for a field with allowed words (an instrument's status, a project's status, a booking category, a lab, a training level and the like, from the same lists `lists.get` gives). Lists, objects and ids (the people on a booking, a project's flags, a record's number) stay as the assistant sent them, with the line "Change this in the app after saving.", and so does a booking's note, which is rich text. **Check Changes** makes a dry run of what you typed and redraws the whole dialog from it (what was asked, what will happen, totals, Also Changes, the questions); a refusal is shown in the dialog, which stays open for more edits. **Cancel Edit** returns to the assistant's own request. Then **Allow** (after the usual one-second wait) saves it.
  - **An edited request is saved as your own change**, through the same path the app's own dialogs use (`runCommand`, `Commands.run` as `ui`, with your Admin Mode, and a question put to you as a dialog of the app). So the change history says `ui`, the hidden-character rule is the one for a person at the app (a direction mark you type is kept and not flagged), and what you typed never counts as a strike against the assistant. It still needs Admin Mode where the command needs it. The assistant is told one fixed sentence (you edited it and saved it yourself) and the record's id as a number, and nothing else. An Allow with no edit works exactly as before.
  - The values of an edited request come only from the boxes, never from the request. A request whose lists or objects hold hidden characters is not offered Edit (they would be saved as your own text); Allow, Skip and Deny remain.
- `Commands.previewAsPerson(name, input, trusted)` (`js/commands.js`): a dry run as the person (actor `ui`, the person's Admin Mode) that walks through every question like a dry run of the assistant does and is given the dialog's readers. It writes nothing and records no flag. `App.runCommand` is now reachable by the bridge. The helper's instructions tell the assistant about skipped and edited answers.

## [1.18.0] — 2026-12-09

### Added
- **`lists.add`: a term can be added to a managed list from one place.** The command `lists.add { name, value }` (new file `js/commands-lists.js`) adds a term to a list that had an **Add New** button in a form: project status, funding source, role on project, modality, sample type, position, billed per (cost unit), booking category, service unit and research output type. It needs Admin Mode (`h.admin` is its first statement), so the assistant can use it only with both switches on, and every use waits for an Allow like any change. It refuses an empty term, the word *Other* (the form's escape, never a term) and a term the list already has (compared with `foldLoose`: another capital letter or a hidden character is the same term; an accent is part of the name). A built-in term the facility had hidden (renaming or removing a booking category does that) is shown again instead of being added twice. It never takes a fixed list, the labs, the pricing tiers or the booking tags (ruling B18 is unchanged; addendum in `docs/plans/1.14.0-command-layer/rulings.md`). The result says `data.outcome` `"added"` or `"restored"`; a new refusal code `already-on-list` has its fixed sentence for the assistant.
- **A Lists card in Settings.** It shows each of those lists with its terms and a box with **Add Term**; the button calls the command. Gated like every Settings card: the controls are drawn disabled with the usual hint without Admin Mode, and `lists-add` is in `ADMIN_ACTS`.
- **The approval dialog says what a list term request does.** The list is shown by name, the term as the list will hold it (read from the state the command leaves, with hidden characters marked), and "Now" says whether it is on the list. The `vocab` row and the `hidden_vocab_` setting a restore changes are accounted for. `lists.get` and each list's `about` text tell an assistant that `lists.add` exists and needs Admin Mode.
- **Five more built-in modalities:** 3D printing – FDM, 3D printing – Resin, Image analysis, Micro-CT and Sample prep. A term a facility had added itself that is the same apart from capitals or a hidden character is not shown twice on the modality list (the stored row stays).

### Changed
- **The forms' "+ Add New" calls `lists.add`** instead of writing the list directly, so it is checked by the same rule and written to the change history. A term the list already has is chosen in the form, as before; the word *Other* and an empty term are refused with a message. The Lab / Group and Department "Add New" (not managed lists) is unchanged.
- `test/unit/commands-one-off-tags.test.js` now allows `js/commands-lists.js` to write the list table, and checks that it never touches the booking tags.
- The echo walk (`test/unit/helpers/differential.js`) treats a total worked out from a number the caller sent as that number's own, as it already did for the number itself.

## [1.17.1] — 2026-12-08

### Fixed
- **The Claude Desktop extension now starts.** On Windows it was installed but never answered, and Claude Desktop said it "didn't respond within 2 minutes". Claude Desktop's built-in Node.js loads the extension's file in a way that the helper did not recognise as "being started", so the helper loaded and then did nothing. The extension now starts from a small file that always starts the helper. Reinstall the extension from the new `core-facility-connector.mcpb` (your Pairing Code setting may need to be entered again).

## [1.17.0] — 2026-12-08

### Added
- **The assistant connector can be used from claude.ai, through an ngrok tunnel (advanced, optional).** `node connector/server.js --remote` runs a Streamable HTTP endpoint at `/mcp` on `127.0.0.1` (port 3000 by default) next to the usual face for the app. Every request needs a long secret key (`Authorization: Bearer ...`); a request with a wrong key, or from an unlisted origin, is refused, and there is no lockout. Changes still wait for your Allow at the PC, and contact details are still hidden by default. `connector/remote/start-remote.ps1` sets it up on Windows (it was not run on Windows before release). What claude.ai accepts and how long it waits are unverified.

### Changed
- The helper's message handling is shared by both ways in (Claude Desktop and the remote endpoint). The extension behaves as before, and the extension file does not contain the remote files.

## [1.16.2] — 2026-12-07

### Changed
- **The demo sandbox keeps up with today.** The sample dates were set from the day the sandbox was first opened, so on a later visit the upcoming bookings were in the past and every milestone was overdue. Now, each time the sandbox opens on a later day, every date in it moves forward by the days that passed, so each date keeps its distance from today: a booking that was tomorrow is tomorrow again, and a milestone that was 5 days late is still 5 days late. Practice changes move with the sample data. A sandbox made by an older version is brought up to date too, and so is a sandbox tab left open past midnight (when you look at it again, or within a minute, and never while a dialog is open). Real records are never moved.

## [1.16.1] — 2026-12-07

### Changed
- **The Assistant Connection card needs Admin Mode, like every other Settings card.** Turning the connection on, saving the helper port or the pairing code, and making, showing or copying the code are refused without Admin Mode, and the controls are grayed out with a note that says why.
- **Turning the connection off never needs Admin Mode.** The same is true of hiding the code again and of Deny and Turn Off.
- **A connection that is already on keeps working when Admin Mode is switched off.** Only a new request to turn it on needs Admin Mode.
- **A person at the app now keeps the ordinary direction marks of pasted text.** A left-to-right, right-to-left or Arabic letter mark is kept wherever it stands and is no longer flagged. Several of the same mark in a row become one, and marks of different kinds in a row are all kept (up to four).
- **A matched pair of direction controls round a short piece of text is kept, with no flag.** This is what a chat app puts round a copied phone number or address, and the piece has to be 64 characters or fewer on one line. The app draws text from left to right, so dropping the pair made the text read in another order (a phone number inside Hebrew showed its digits backwards). A pair inside another pair is kept to two levels. A pair that wraps the whole value is still dropped, and an unmatched, longer or deeper structure is replaced with "_" and flagged as a whole.
- **A person's text also keeps the Arabic number sign before a digit,** the joiners that the half-letters of Hindi, Bengali, Gurmukhi, Gujarati, Oriya, Tamil, Telugu, Kannada, Malayalam and Sinhala need, and the variant selector after a Chinese or Japanese name character (and after a Mongolian letter).
- **A person's text is still replaced with "_" and flagged** for the characters that reorder text, a wrapper with no match or inside another wrapper or round a long piece of text, the hidden tag characters, and a value made only of invisible characters.
- **The assistant's text is judged by the strict rules as before.** The cost of the gentler rule is that a person at the app can now store direction marks that carry hidden bits wherever they stand, and the assistant cannot.
- **A flag now names the field that held the hidden characters,** in every dialog.
- **The approval dialog lists a booking's pricing tier and discount changes under Also Changes,** one line to a column, when a new lab, category or time changes them.
- **The red button of the approval dialog is Deny** when a list that the request names loses a person or an instrument that is on it now (the attendees, the instruments and staff of a booking, the owners of a milestone, the users of a grant, the supervisors of an instrument).
- **One line now says that a result could not be previewed and that the other records could not be checked,** instead of two lines that could disagree.
- **A line about a milestone, a file, a custom field, a service entry or a research output names its project.** A percent reads "25 percent", and the labels of a booking's saved figures are shorter.
- **While contact details are hidden, the assistant gets the clashes of a booking as a list of entries and not as sentences.** Each entry gives the kind of clash, one fixed sentence, the instrument or staff member, the title of the other booking, its start and end times, and the limit in minutes or hours. The instruments in Maintenance or Down come as a separate list.
- **A list that the assistant reads is sorted by the text it is shown,** so a name that reads "[hidden]" cannot show how a hidden value ranks.
- **A filter that names a record that does not exist is refused,** for example the bookings of a person who is not on record.
- **For a booking that you edit, a check for conflicts reports no clash when the date, times, instruments and staff did not move,** and a note says when the booking already overlaps another booking. This is the same rule that Save uses.
- **A staff member's start or end that an edit leaves out keeps what is stored for a person who is already on the booking.** A blank one still means the whole booking window.

### Fixed
- **A booking whose lab holds a line break lost its lab and its discount on any unrelated edit.** A lab stored as "BioLab" followed by a carriage return could not be found in the list of the Edit Booking dialog, so the dialog sent a blank lab and the booking was priced again at the full rate (a total of 111.15 became 801.09) even when you only changed the title, the note or the attendees. The dialog now picks the lab the booking holds by a mark and sends the stored text as it is. Every text area and every list that shows a stored text with a carriage return, a NUL character or a broken character in it also sends that text back as stored.
- **A direction mark inside an email address, a mobile number, an ID or a project code was kept.** It made an address that no mail program accepts, and a number or ID that read in another order. A person at the app now loses these marks from an identifier silently, wherever they stand, and the assistant's are replaced with "_" and flagged, including the one mark at each end that was kept before. A stored identifier that already holds one is left alone until you change it.
- **Email Attendees and the project code button copied hidden characters.** They now copy the address or the code without them.
- **A run of marks of different kinds became one mark.** A left-to-right mark and a right-to-left mark in a row could change the way the text read; only copies of the same mark in a row become one.
- **A nested pair of direction controls was handled in two ways at once.** The inner pair was dropped without a word and only the outer pair was flagged. A properly nested structure of two levels is now kept, and anything else in it is flagged as a whole.
- **Today's Agenda listed "9:00" after "23:30".** Every list that sorts bookings by their start time (the Dashboard, a person's and an instrument's activity, the cells of the Calendar, the exports and the assistant's lookups) now sorts a time stored without its zero as the time it is, and shows it with its zero.
- **A stored time that is not a time ("9:7") could not be cleared, and nothing said it was there.** A line beside the box now says "Stored: 9:7 — not a time; type a time to replace it." A booking needs both times or neither. If one box holds such a text and you clear the other box, both are cleared. If both boxes hold such a text, type a time in one box and clear it again. A booking with instruments or staff must have times: the cost panel says so before you save and marks both boxes. For a staff member's window that holds such a text, clearing a box clears the whole window when both boxes are then blank, also when the box that you clear is the one that holds the text. A time that you type is never dropped: a window with one time only is refused, and the cost panel says so before you save. The line beside a box says "saving will clear it" whenever Save will clear the stored text.
- **Today's Agenda and the Dashboard marked a cancelled booking in two ways.** One badge is now used everywhere a booking is listed (the Dashboard card, Today's Agenda, a project's bookings and a person's and an instrument's activity): the same label, the same color and the same tooltip.
- **A refusal that lists the labs, the allowed values of a field, the lists of the assistant's list lookup and the order of a booking's tags were sorted by the stored text.** While contact details are hidden they are now sorted by the text the assistant is shown.
- **A word list of the app, and a value that is not on it,** were both given as they are. A value that is not on the list is now treated as stored text and hidden by value.
- **The check for conflicts used another time comparison than Save for the notice rule.** It now uses the same one, so a time stored without its zero gives the same answer in both.
- **The role list for a team member offered Principal Investigator.** The PI is set in the project's PI field, so the list no longer offers that role.
- **Choosing the listed lab for a booking that holds a lab with a stray space did nothing.** A booking that held "BioLab " (with a space) could not be moved to the listed "BioLab": the dialog said that the booking was saved and nothing changed. It is now a real change of lab, with the new lab's discount, and the booking is priced again. A save that leaves the lab alone changes nothing.
- **The clash line warned about a slot that the booking already holds.** It warned about an overlap that Save then allowed. It now shows no clash for a slot that did not move, and says "This booking already overlaps another one. It was saved that way." when it does.
- **A time stored without its leading zero was not compared correctly.** A booking saved as "9:00" sorted after "10:00", so the check for conflicts could miss an overlap or report a wrong one. The times are now compared as times, "9:00" shows as 09:00, and the stored text stays as it is until you change it.
- **A stored time that is not a time at all ("9:7") was rewritten by an unrelated edit.** The box of the booking's start or end, and the box of a staff member's start or end, is now blank and the stored text is left as it is until you type in the box.
- **Today's Agenda and the Dashboard did not show that a booking is cancelled.** A cancelled booking now has a Cancelled badge (Cancelled · charged if the charge stands), and its row in the agenda is dim.
- **A stored start time could run a script on the Calendar.** A start or end time that held markup, restored from a backup or left by an old record, was put into the tooltip of a booking on the Calendar without being made safe. It is now escaped. The same check was made for every place where a stored value reaches a screen: the date and number boxes of the edit dialogs, the currency symbol of money figures (a symbol with markup in it was shown in the cost panel, on the Reports screen and in the lists) and the note of a booking in Email Attendees, which loaded an image that a note could hold. A test now plants hostile text in every column of every table and visits every screen and every dialog.
- **The Calendar's month cell listed its bookings by the text of the time.** It showed 10:00, 23:30, 8:30, 9:00. It now lists them by the time of day, and shows 08:30 and 09:00 with their zero.
- **The hint beside a stored time that is not a time could reverse its own words.** A stored text with a direction override is now shown as a marker, for example [RLO], inside the line, so the line reads in order. A lab that differs from another lab only by a space, a no-break space or a line break at the end is now marked in the lists of labs (for example BioLab[U+00A0]), so you can tell the two apart.
- **The PDF export scrambled text that holds a pair of direction controls.** A phone number, a time range or a word such as C++ inside Hebrew text read "4567 123 54 972+", "12:00 - 10:00" and "++C" in the PDF. They now read as they do on the screen, in the DOCX and in the XLSX.
- **The exports and the project code button kept hidden characters of old records.** The People sheet, the Activity Certificate, the PI and the team of a project report, and every sheet with a project code, a grant number, a DOI or a web address now write these without the hidden characters. The stored value does not change.
- **A cancelled service entry had two badges.** The project and the Reports screen showed different tooltips. Both now use the same badge as a cancelled booking: the same label, the same color and the same tooltip, worded for an entry.
- **The line about conflicts in the Edit Booking dialog could say "No conflicts" for a booking that Save refuses.** For a booking with a stored date that the box cannot show ("2026/06/10") or a stored time that is not a time ("9:7"), the dialog sent a blank date or time. It now leaves the field out, as Save does, and the command uses the stored value. The cost panel is asked in the same way. This also fixes the line for a booking whose date is stored in an older shape.
- **Choosing the lab "BioLab" with a no-break space at the end did not give the discount of that lab.** When two labs on the list differ only by a space at the edge, the dialog now sends the exact text of the lab that you choose, shows its discount before you save, and stores that lab. The same is true of the lab list in New Booking and of the lab list when you add or edit a person.
- **A list that the assistant reads kept the same order whatever the hidden details were.** Names that read the same are sorted by the text that the assistant is shown, then by the fields it is shown, then by the record, so the order does not show how a hidden value ranks.
- **A tagged email address after an apostrophe was not hidden when it was long.** It is now hidden whatever its length.
- **An email address longer than 254 characters, and an ID or a phone number longer than 100 characters, are refused when you change them.** A stored value of that size stays editable until you change that field.
- **A grant number, and the DOI and the web address of a research output, kept direction marks.** They are removed like the marks in an email address. A direction override in the middle of a value is still replaced and flagged; up to four direction controls at either end of a value (the wrapper a copied value comes in) are removed without a flag.
- **A pair of direction controls in a booking note was kept across a line break or a paragraph break.** A pair is now kept only inside one line of one paragraph.
- **A refusal did not name a stored start or end that is not a time.** The refusal now names the stored text, so you know which box to change.
- **A project picker did not show that a project is archived.** The project lists of the New Booking and Edit Booking dialogs now say "(Archived)".
- **A booking that holds a grant that is no longer on record lost the grant on an unrelated edit.** The Grant list now shows "Grant no longer on record" as the selected grant, and the booking keeps it.
- **A fixed word of an answer and a stored name were hidden together as one piece of text.** For example, an Other ID "ON1220" hid a booking titled "1220 review", so the assistant could tell which title it was. A stored name, time or limit is now given on its own, and the same is true of the list of labs in a refusal about a lab and of every other wording that holds a stored name.
- **A stored limit of an instrument that equals an ID read "[hidden]" in a sentence.** The limit is now a plain number, as it is everywhere else, so this way to confirm a guess is gone.
- **A fixed word of the app, such as a weekday or the status of a training record, could be hidden by value.** The words that the app itself writes are now given as they are.
- **An address with a plus tag took too long to find in a text with thousands of apostrophes.** The time now grows in step with the length of the text.
- **Also Changes could be incomplete for a change made by one text with several steps.** The app could not tell which records the later steps touched, so such a text is now read in full.

## [1.16.0] — 2026-12-05

### Added
- **The assistant can now ask for changes that need Admin Mode, and you allow each one.** A new switch on the Assistant Connection card, "Let the Assistant Request Admin Changes", is off by default. Turning it on needs Admin Mode and a confirmation (the red button is Cancel; the other reads "Allow Admin Requests"); turning it off is open to everyone and takes effect on the next request. While it is on and Admin Mode is on too, the assistant can ask for what a person with Admin Mode can do in the app: adding, editing, retiring, deleting and restoring people, instruments, training records, grants and service entries; creating, archiving, restoring and duplicating projects; and the billing decisions inside bookings (a manual discount, a lab's group discount, waiving a started booking's charge, moving a started booking, lowering its total). It cannot reach Settings, Restore Backup, Clear All Data, list terms, renames or files, because the assistant has no way to ask for them, and it still cannot read the security flags.
- **The approval dialog says "This change needs Admin Mode." at the top** for such a request, is a danger dialog (the red button is Deny), shows what is stored beside what will be, names the record, and carries the Admin Mode Decision and every other question the change would ask, so you answer one dialog and not two.
- **Admin Mode and the setting are checked again when you press Allow.** If either is switched off, here or in another tab, while the dialog is open, nothing is run, the assistant is told that the change needs Admin Mode, and a message tells you so.
- **The helper tells the assistant** that a tool marked "Needs Admin Mode." works only if you have allowed admin requests and Admin Mode is on, and that every change waits for your Allow.

### Fixed
- **A trial run could confirm a guessed ORCID iD.** An edit of a person whose stored ORCID iD is in an older, malformed shape answered "ok" to the right guess and "invalid ORCID iD" to a wrong one, with no Allow. For the assistant, while contact details are hidden, an ORCID iD that is sent is now always checked; a person at the app, and an edit that does not send one, are as before.
- **The approval dialog understated a change of price.** A change to an instrument's per-tier rates showed "Current value not shown" beside the new rate (the stored override could be 80), and "no override" read the same whether or not one existed. Each tier is now named with the stored override beside the new rate, and removing one shows "No override". The same for a booking's instrument amounts and staff windows, the group discount a booking was saved with, and a service entry's total.
- **"[hidden]" is refused only in the form the assistant was shown.** The check for the marker now looks for square brackets round the word (and their wide forms), with any capitals, blanks, invisible characters, line breaks, tags or character codes put inside it; the named codes for the invisible characters (&shy;, &ZeroWidthSpace;, &zwj;, &zwnj;, &lrm;, &rlm;, &NoBreak;, &nbsp;) and a tag whose quoted attribute contains ">" are looked through too. Round, curly and angle brackets are no longer refused, so ordinary text such as "layer 3 (hidden)" is accepted. Looking for tags is no longer slow on a long text full of "<" signs (a 5 MB request took 3.4 seconds).
- **The dialog could close without a word** when the request could no longer be carried out after you pressed Allow (for example the slot had been taken); a message now says nothing was changed.
- **A person of the same name could confirm a guessed identifier.** The question about a namesake read differently, in a trial run, when the assistant's guess of an email, mobile number, Work ID, ORCID iD or Other ID was on record. It is now the same fixed sentence either way.
- **"[hidden]" could be stored, in a contact field or anywhere else.** An assistant sending a whole person record back would store the text it was shown in place of an email or ID, and one that copied a note it was shown ("Call Ada on [hidden] before") would overwrite the number it could not see. While contact details are hidden, a request to change something that contains "[hidden]" anywhere (in other capitals, with spaces inside the brackets, in wide brackets, or with invisible characters in it) is now refused, in a trial run too, before any question, with a sentence that says to leave that field out or ask the person to type the detail. It is judged by what was sent alone, so it tells the assistant nothing about what is stored. A person typing the text, and an assistant allowed to see contact details, are not affected.
- **The approval dialog stated the wrong percent for a lab typed in other capitals.** "Apply the lab's group discount" with the lab sent as "other lab" said 0 percent and then saved the real 25. The dialog now states what the app itself worked out (the lab it matched, shown as "other lab → Other Lab", and the percent it will save), instead of looking the lab up from the text as typed.
- **The dialog for reinstating a booking or service entry now says what happens to its charge:** "This charge of $45.00 will count toward Project Costs again." or "Its charge of $45.00 was kept and stays." Applying a group discount shows the lab's current percent, a person whose only contact details were former ones is told about them when deleting, and a request that can no longer be carried out after a reopened dialog also gets the "Nothing was changed" message.
- **A new project with a new PI says so** in the dialog ("A new person is registered too"), and the question for deleting a person tells you that their contact details will no longer be hidden from the assistant where they appear in other text.

- **What the dialog says "Will Be" is now what is stored, because it is read from the result.** The app tries the change first without saving it, reads the records that the trial run would save, and then undoes the trial run, instead of repeating what the assistant typed. Where the stored value is not what was typed, the dialog shows the typed value in a box of its own ("Typed") beside "Will Be" and "Now", never joined into one line: a project code left blank shows the code the app will generate (it used to say "(blank)"), a title typed over two lines shows the one-line title that is kept, an amount typed for an instrument billed by time shows the 0 that is stored, an ORCID iD typed as a web address shows its 16-character form (in your dialog only), a lab typed in other capitals shows the lab and percent that are stored, and each pricing tier shows the override that is stored. For a new record there is no "Now": the dialog shows the stored values of the record it would make. A detail the app cannot read back is shown as typed with a note, and if the whole result cannot be previewed one line says so. Nothing of this reaches the assistant: its answers are built as before and never hold the preview.
- **A repeating booking says what it makes.** "New Booking" with a repeat showed one booking's total, unlabelled, beside "4 bookings created" ($81.00 per booking, $324.00 in all). Each figure is now labelled "per Booking", followed by "Total for All 4 Bookings" (the sum of the bookings that will be saved) and the date of every booking.

- **The dialog now names everything the change writes, not only what was asked (fifth review).** A request such as "make Pat the PI of this project" showed only the PI change while the app also took the old PI off the team and put Pat on it, and a member who was already on the team had their role replaced; deleting a person showed "Person deleted" while their grant and instrument-supervisor links went with them. The app now compares every record, row by row, before and after the trial run, and lists whatever changed that the request did not name under a new **Also Changes** section, in words made from stored text ("Team: Ada Adept (Principal Investigator) removed from Seed Live (P-1)", "Grant Users: Pat Plain removed from the users of Seed Grant", "Attendee names on 3 bookings follow the new name", "One-Off Tags: "x" added"). A kind of record with no words is still counted, never silenced; only bookkeeping is left out (the change-history line, time stamps, the earlier contact details kept on this computer, for which the dialog says one fixed sentence and never a value), each with its reason, and the project's own checks fail for any kind of record that is neither described nor named as bookkeeping. When Also Changes takes something away (a team member, a grant's user, an instrument's supervisor, an attendee, any record) the dialog is a danger dialog, whether or not the change is one that removes things. It is part of what Allow compares: a change under it while the dialog is open opens the dialog again. The comparison reads only the rows the trial run touched (the app keeps its own note of which rows, and checks the count against a second count), so it usually adds 6–35 ms with 5,000 bookings on record, and about 0.1–0.2 s for a rename that touches 1,000 bookings.
- **A request that changes nothing says "Nothing will change."** near the top of the dialog, with a small line that one entry is still added to the change history; Allow is still possible.
- **The question for deleting a person, an instrument or a grant names the links that go with it** ("also removes them from 2 grants' users and 2 instruments' supervisors"; "also removes its 2 supervisors and 2 per-tier rates"; "also removes its 2 allowed users").
- **A repeat that makes one booking says so.** "New Booking" with a repeat interval but no end date made one booking while the dialog said "The bookings it makes are listed below" and listed none. It now says "No repeat: one booking is made (repeatUntil was not sent)." and lists the one date.
- **The typed value, the stored value and the current value are three boxes.** Where what is stored is not what was typed, "Typed", "Will Be" and "Now" are separate boxes, one entry to a line, instead of one line "typed → stored", which was ambiguous for a list of two instruments and could be imitated by a typed text that held an arrow or a line break.
- **"[hidden]" written the Markdown way is refused too.** A chat window that shows [hidden] writes it back as \[hidden\]; a backslash before a bracket no longer lets it through.
- **An answer from the trial run that is not in the expected shape** (a promise instead of a result, a result with parts missing) is ignored like no answer: the dialog says the stored result could not be previewed and shows what was typed.

### Changed
- **The assistant no longer always has a normal user's reach.** It still does by default (the new switch is off). With the switch on and Admin Mode on, it can ask for every change it is offered; what the assistant cannot ask for (Settings, backups, clearing data, list terms, renames, files) and the security flags stay out of its reach. Every change, with or without Admin Mode, still waits for your Allow: there is no setting that lets a change through without the dialog.
- **The refusal the assistant gets for a request that needs Admin Mode now says how to allow it** (the switch in Settings and Admin Mode), in the same fixed sentence whatever was asked.
- **A lookup only a person may use is unknown to the assistant by name,** not only absent from its tool list (the security flags).
- **Contact details stay hidden from the assistant while admin requests are allowed,** and the checks that compare a right and a wrong guess of a contact value now try every request with Admin Mode granted as well as without it.

## [1.15.0] — 2026-12-02

### Added
- **An assistant connector for Claude Desktop.** An AI assistant in Claude Desktop can look up your bookings, projects, people, instruments, grants and service entries and propose changes, under exactly the same rules as the app's own dialogs; it is off until you switch it on, and it works only while the app is open in a browser tab on the same computer.
- **An extension file to install in Claude Desktop** (`connector/dist/core-facility-connector.mcpb`), built from the helper program with nothing to install, which asks for a Pairing Code and an optional Port when you install it.
- **An Assistant Connection card in Settings** with the on/off switch, the helper port, the pairing code with Show and Hide, a status line in plain words for each state, and Recent Assistant Changes (the last ten).
- **A Generate Code button and a Copy button next to the Pairing Code,** so the easy path is to make the code in the app, copy it and paste it into the extension's settings; a generated code is 24 characters with no look-alike letters or digits.
- **An Assistant Request dialog for every change the assistant asks for.** It shows what was asked, what will happen and any question the change would raise, and nothing is changed until you press Allow; Deny, Esc, leaving the screen or five minutes of silence all refuse it, and Deny and Turn Off refuses it and switches the connection off.
- **A new manual chapter, Using an AI Assistant,** with the setup steps, what the assistant can and cannot do, how to read the approval dialog, every status line, troubleshooting, how to turn it off, and an honest list of what has not been tested.
- **New lookups for an assistant, also open to the app's own code:** today's date and time and the next seven days (so "next Thursday" becomes a real date), the change history filtered by day, and a project's cost for a date range.
- **Hidden characters are stored as an underscore, and the attempt is flagged.** Some characters are not drawn on screen but are there: they can hide a message inside an ordinary-looking name, or make text read in a different order from the way it is stored. Whatever is typed into a dialog or sent by the assistant, each run of them is now stored as one underscore, so you can see that something was there, and the save's message says so (for example "2 hidden characters were stored as _."). That means every character that is not drawn and is not a letter, digit or symbol (zero-width and direction controls, invisible operators, the selectors that change how a character looks, private-use characters, control codes); a character not assigned yet is left alone. The few that ordinary Hebrew, Arabic and emoji text needs are kept only where they do something, which keeps what they could carry small (it does not make it nothing): one emoji selector straight after an emoji (a keycap digit needs its keycap), one joiner between two emoji, one non-joiner between two letters of a script that uses it (Persian, Arabic, the Indian scripts, Khmer, Myanmar, Sinhala), and a left-to-right, right-to-left or Arabic letter mark in exactly two places: one at the very start of the text and one at the very end, and one in the stretch of spaces and punctuation between two letters that read in different directions (a Hebrew sentence with an English brand name in it); Hebrew, Arabic, Syriac, Thaana, N'Ko, Samaritan, Mandaic, Adlam and Hanifi Rohingya read right to left, every other letter left to right. A mark beside a space in an English or Hebrew sentence that never changes direction is replaced and flagged. In a booking's note the formatting is not text: the letters inside a tag or an entity (the "b" of bold, the "nbsp" of a non-breaking space) do not count as English, so a mark on each side of a tag between two Hebrew words is replaced and flagged like any other, while a mark where a Hebrew sentence really changes to an English brand name in bold is kept. At worst, text that changes direction at nearly every letter can still hide about two bits per change, roughly 300 bytes in 2,000 characters; it reads as gibberish. The wrappers a chat app or a document puts around a copied phone number, address or Hebrew text (the embedding, override and isolate controls, up to four at each end) are dropped without a flag, and so is a Word list bullet at the start of a line. A value that is only direction marks or other invisible characters is replaced like any other, so a name cannot look empty, and so is one that is left with nothing else once a Word bullet or a wrapper in front of it has been dropped. The no-break and thin spaces, Hebrew points and the England, Scotland and Wales flags are kept as typed. What arrives with text pasted from Word, PowerPoint, a PDF or a web page is dropped or turned into a space without a flag: a soft hyphen, a zero-width space, a combining grapheme joiner, a byte-order mark at the very start or end of a value, a vertical tab or form feed (a space in a one-line box, a line break in a note) and the line and paragraph separators (removed from a one-line box). Half of a character that a line break had split cannot join up into a hidden one, an invisible character written as a code in a booking note (such as `&#x202E;`) is caught after the note is cleaned up, and a search that begins with a direction mark pasted from a right-to-left document still finds the person (a search of nothing but marks is no search, and lists everyone as an empty one does), while a name pasted with one around it still asks the Duplicate Name question. A record saved before this that already holds one is left alone until you change that field (in a list such as a booking's tags or a project's flags, until you change that item), and names and codes are compared with every such character ignored, so none of them can make a duplicate look new.
- **A Security Flags card in Settings.** Each time hidden characters are found it adds one line (one for the whole save, however many fields) that lists when, who (Person at This Computer or Assistant), what was being done, which record, which fields and how many characters. A flag never keeps a copy of the hidden text, is written even when the save is then refused, and the newest 500 are kept. A request from the assistant that carried hidden characters is flagged whether you allow it, deny it or it is the one that turns the connection off. Anyone can read the list; Clear Flags needs Admin Mode.
- **The assistant's connection is turned off after hidden characters in three requests.** The approval dialog shows a red line, "This request contains hidden characters. They will be stored as _.", and at the third such request the app refuses it and everything waiting, turns the connection off and says so on the status line. Turning it back on needs Admin Mode, and the count starts again. A person at the app is only flagged: there are no separate accounts yet to lock out.
- **Three more ways to identify a person: Work ID, ORCID iD and Other ID,** beside the email address and mobile number. They are in the Add and Edit Person dialogs and the new-PI form of New Project, on the Person Profile, in the People search, in the People sheet and the Activity Certificate of a spreadsheet export, and in the assistant's people lookups. An ORCID iD can be typed with or without dashes or spaces, with an "ORCID:" label or as its https://orcid.org/ address, and is stored as 0000-0000-0000-000X; a lookup finds a person by any part of it; anything that is not 15 digits and a final digit or X is refused.
- **People's contact details are hidden from the assistant unless you allow them.** Whatever the assistant reads goes to the company that runs it, and a lookup needs no approval, so a person's email address, mobile number, Work ID, ORCID iD and Other ID are now hidden from it by default: it sees `[hidden]` where one would be (an empty one stays empty, so it can tell that someone has an email address without being told what it is), cannot search by them, and sees `[hidden]` wherever a booking note, a project's notes, a custom field, a message, a question or the change history quotes one that is on record, whether the person has it now or had it before an edit changed it (a phone number with spaces, dashes, slashes or a country code, digits of another alphabet, an ORCID iD as a web address or with dots, an email in capitals or with a web-page code or bold text inside it, an ID with or without its dash or space). A disguise such as "dana (at) x.org" is not recognised, and neither is someone who was never registered. A search looks only at the text the assistant is shown. While the details are hidden the assistant's answers are short by design: nothing it types is repeated back in any form (except the dates, times and record numbers it sent, each on its own, never inside a sentence), a refusal or a question is a code, a field name and one fixed sentence, and a change says only that it was done and returns numbers, dates, times and ids (you read the full wording in the app, and turning on **Let the Assistant See Contact Details** restores full answers), so a guess cannot be checked by searching or by an error message; only a change you approve that writes the guess and then reads it back, or a lab, list term or custom field name that itself holds a contact detail, can. An ID that is an ordinary word ("confocal") is hidden wherever the word appears; avoid that. A question that exists only because a contact detail matched is not shown to the assistant at all. You still read everything: the approval dialog shows you the whole question. The rule is written in one place, so a new lookup needs nothing of its own, and the project's own checks fail for a lookup that the rule does not cover.
- **A table of former contact details,** kept in this browser (and in a backup, like the rest) only so that an old email or number quoted in a note is still hidden from the assistant. An edit that changes or removes a person's email, mobile, Work ID, ORCID iD or Other ID adds the old value; a person who is deleted for good takes theirs away; Clear All Data empties it. Nothing shows it, exports it or sends it.
- **A "Let the Assistant See Contact Details" switch on the Assistant Connection card,** off by default, with a sentence under it saying what is hidden and that whatever the assistant sees goes to the company that runs it. Turning it on needs Admin Mode and a confirmation ("Show Contact Details to the Assistant?", where the red button is Cancel); turning it off needs neither. It applies from the assistant's next question without reconnecting, and the demo sandbox and your real records each have their own setting. The helper tells the assistant what `[hidden]` means and where the person changes it.
- **A Booking Tags card in Settings** showing the tag list and, in their own group, One-Off Tags with the number of bookings using each; with Admin Mode, Keep in List turns a one-off tag into an ordinary tag.

### Changed
- **Every person needs at least one identifier.** A new person with none of email, mobile, Work ID, ORCID iD or Other ID is refused ("Give at least one of: email, mobile, work ID, ORCID iD or other ID."), and so is an edit that would remove a person's last one. A person saved before this, with none, can still be edited in every other field. The same goes for a new PI registered inside New Project.
- **People are told apart by all five identifiers, not only email and mobile.** The same Work ID, ORCID iD or Other ID on another person asks "Possible Duplicate" exactly as the same email or mobile does, and the questions list the identifiers they matched.
- **A new tag typed on a booking without Admin Mode is a one-off tag.** Saving a booking with a tag the list does not have still works, but without Admin Mode (and always for the assistant) the tag is kept on that booking only: no tag picker offers it, it is not in the list the assistant reads, and the save's message says so. With Admin Mode a new tag joins the list as before. Reports and exports that count bookings by tag still show it, and a one-off tag no booking uses any more is removed.
- **Admin Mode now guards the facility's side of the app.** With Admin Mode off you can still make, edit, cancel and reinstate bookings, and work inside an existing project: its details and status, milestones, team members, instrument links, custom fields, research outputs and files. Everything else needs Admin Mode on.
- **People, instruments, training records, grants and service entries need Admin Mode.** Adding, editing, retiring or deleting, and restoring them is refused without it, including registering a new person from inside a booking, a project or a team, and a staff member's hourly rate (which is part of the person). The buttons are greyed out with a note on what to do, and a refusal says where the switch is.
- **Creating, archiving, restoring and duplicating a project need Admin Mode.** Editing an existing project does not.
- **Every Settings change needs Admin Mode:** billing rates and tax, pricing tiers, category billing, group discounts and lab tiers, the cancellation rules (as before), adding a new term to a list (in Settings or with Add New in any dialog), renaming or removing a booking category, renaming or merging a lab, and the grant display setting. The group discounts and the lab rename tool are now always visible on the Settings page, greyed out until Admin Mode is on.
- **Restoring a backup, clearing all data and resetting the demo sandbox need Admin Mode,** as does Start with Clean Database on the welcome screen when the browser already holds data. Exporting a backup, every report and export, and opening the demo sandbox stay open.
- **An Admin Mode switch is now in the top bar of every screen,** showing On or Off in words, so the switch is one click away wherever you are. Admin Mode still starts off, including on a brand-new empty workspace, so the empty People, Instruments and Projects screens and the welcome screen now say how to turn it on.
- **Lowering a service entry's charge and waiving it are no longer separate checks:** every service-entry action needs Admin Mode, so the note about lowering a charge on Edit Service Entry is gone, and cancelling an entry with a charge always offers the keep-or-waive choice.
- **An assistant connected through the connector gets the same reach as a person without Admin Mode,** whatever Admin Mode is set to in the app: it can make and change bookings and work inside existing projects, and is told Admin Mode is needed for the rest.
- **The assistant connection checks the helper before it trusts it.** The app no longer hands the pairing code to whatever is listening on the port: the helper must first prove it knows the code, and from then on the app uses a one-use key that stops working when the connection closes. The helper now needs a pairing code of at least 20 characters (with a shorter or unfilled one it keeps running without opening its port and tells the assistant, in every answer, to set the Pairing Code in the extension and restart it), and the status shows a plain sentence when something on the port is not the helper or when the app was opened as a file instead of from a web address. There is no lockout after failed guesses: the key is far too long to guess, and a lockout could have been set off by any web page and then turned the real app away.
- **The approval dialog never hides anything the assistant asked for.** Every value is shown whole in a box you can scroll, with its length; every invisible character (zero-width spaces, the soft hyphen, direction controls and the like) is shown as a visible marker such as [U+200B], long runs of blank space as a marker with their length, and a value that holds either always shows its length; a change to an existing record shows what it is now beside what it will be, and who is added to or removed from a list. The dialog is filled in from the records as they are at the moment it opens, and if anything it showed would read differently when you press Allow, nothing is changed: it opens again with the new content and a line saying so. A removal says what it belongs to (a custom field its value and project, a milestone or output its project), and an edit of a booking shows the stored total beside the new one. A "Deny and Turn Off" button, a short pause after a Deny and before Allow can be pressed, and a notice instead of a dialog on top of one you already have open keep a flood of requests from being approved by accident; the guided tour counts as a dialog, so a request waits until it ends. If the app could not tell the assistant that a change was made, it says so.
- **The assistant is told what to do when a request is not approved in time:** not to send it again straight away, but to ask you to look at the app and to check Recent Assistant Changes first. While a request waits for you, the helper reports progress every 15 seconds to a client that asks for it, and a request the assistant withdraws closes its dialog so a late Allow does nothing.
- **Text that the assistant sends is size-limited:** one piece of text may be at most 20,000 characters and one list at most 500 entries, so a request cannot flood the app. The limit is applied to what was sent, before anything is cleaned: a run of 20,002 direction overrides, which would be one underscore once cleaned, is refused. The app's own dialogs are not limited.
- **The assistant's Admin Mode decision now asks one question, not two,** and its wording no longer says "billing" when the change is something else that needs Admin Mode.

### Fixed
- **A lab is matched by its exact name first.** With labs named `Bio_Lab` and `BioLab`, a booking for `BioLab` was filed under `Bio_Lab` and took that lab's discount; a name that fits several labs only once capital letters, accents and hidden characters are set aside is now refused with the labs it could be, and the lab's exact spelling (hidden characters included) is looked for first; a lab picked from the list is stored as it is, with no hidden-character message. Labs that differ only in capital letters (`BioLab` at 20% and `biolab` at 0%) are refused the same way when a name fits both but is not exactly either (`BIOLAB`), unless they bill the same, with the same group discount and the same pricing tier, in which case the first is used; a booking's own lab sent in another case is still that lab.
- **An edit of a booking's title could move it to another lab.** A booking saved by an older version with a space after the lab's name (`BioLab `, billed at 5%) was read back as `BioLab`, a different lab at 20%, and re-priced (380 became 320) by an edit of something else; the lab the booking holds is now kept exactly as stored whenever it is sent back or left out.
- **The assistant could be told whether a guess was right, by what came back.** A request refused for a field that the request does not have, a lab not on the list or a number that is no record came back with the typed text, and a right guess of an email or number read `[hidden]` while a wrong one read as it was; marking, capping or disguising the typed words was got round four times (a text over the size limit, a made-up field name of any length, line breaks in a one-line field, a number in place of a text, or a field name written inside another). The assistant's answers are now built, not filtered: a fixed sentence per refusal, no text of the change in its data, and a lookup that repeats nothing of what it was asked.
- **A date could confirm a guessed mobile number, and some current numbers were shown.** A number's tail without its leading zeros and country code can spell a day (052-026-1220 ends in 20261220, the day 2026-12-20), and the clash check for a repeating booking wrote the day it was asked about inside a sentence in which a stored number is hidden, so a right guess read `[hidden]` and a wrong one did not; and every stored day that equalled such a tail read `[hidden]` in the assistant's lookups. A repeating booking's clashes now come back day by day (day by day, each day on its own, from stored text only), and a day or time (also written `20.12.2026`, `20/12/2026`) is never taken for a phone number; a number written exactly like a date in a note is therefore shown (said in the manual). A number stored as `+972 (0)54-321-0987`, `+972 54 321 0987`, `(054) 321-0987` or with an extension (`03-640-9999 x12`) was shown in a note written another way; every country code, trunk zero, bracket and extension spelling now meets. An address with a plus tag (`alice+x@lab.org`) is the same address. A lab refused because it is the lab the booking already holds says to leave the lab out to keep it.
- **A search matched the stored text of a field that the assistant was shown as `[hidden]`.** A location "Room 1, ask 050 123 4567" is shown as "Room 1, ask [hidden]", but a search for "050 123 4" found it and one for "050 123 9" did not, so a number could be read out a character at a time. Every lookup now searches what the assistant is shown.
- **A contact detail a person used to have was not hidden.** An old email or number quoted in a note, a title or the change history came back whole after the person's details were edited, and so did one in a change line cut off at 4,000 characters. Former values are now kept for hiding (see Added), and a value after an email, mobile, Work ID, ORCID iD or Other ID key is hidden even in a cut-off line.
- **Details stuck to letters, to each other or to punctuation were shown.** An ID with a dash (`0312-5567`) in a note, an address with a Hebrew letter or other letters stuck to it (`לalice@lab.org`, `Emailalice@lab.org`, `alice@lab.orgThanks`), `EMP-77123EMP-88456`, a number with brackets (`(050) 123-4567` left a stray bracket) and a value split by bold text (`<b>EMP-</b>77123` lost its closing tag) are now hidden whole, with the markup kept in order.
- **Spellings that slipped past the hiding:** `050/123-4567`, `050 - 123 - 4567`, `050&nbsp;123&nbsp;4567`, `alice&#64;lab.org`, `alice%40lab.org`, an address with bold text inside it, `EMP 77123` for `EMP-77123`, `0000.0002.1825.0097`, digits of another alphabet and a non-breaking hyphen.
- **A count in a lookup's sentence could confirm a guessed ID.** "1 booking shown of 1220" was hidden like any stored text, so for a person whose Work ID or Other ID is a number of four digits or more (or a short mobile number) that equals how many bookings, changes, people or entries the assistant had asked for, it read `[hidden]` and the windows either side did not: one call a number, no Allow. While contact details are hidden, every lookup now starts with one fixed sentence made from its own name ("List Bookings: here is the answer."), and its counts, totals and amounts are plain numbers in the answer. No number is ever written inside a text that is hidden by value. Nothing changes for you in the app, or when you allow contact details.
- **A plus-tagged mailbox is the same mailbox whichever of the two is stored** (a stored `dana+lab@example.org` also hides `dana@example.org`), also on a domain with several parts and with an apostrophe in the name (`o'brien+x@example.org`).
- **The Assistant Connection switches could show a state they were not in.** A read-only second tab could turn "Let the Assistant See Contact Details" on while the connected tab still showed Off, and a refused click left the box ticked while the setting was off. A read-only tab can no longer change the connection or the choice (the controls are grey and say why), a card follows a change made in another tab at once, and a box shows the stored state until the confirmation is accepted.
- **An assistant asking to move a booking from a lab stored as `BioLab ` to the listed `BioLab` was told "done" and nothing changed.** It is now told that the lab does not match exactly one lab (with contact details allowed, which two it could mean) and which labs are on the list. A person's Edit dialog is unchanged: it sends every lab without its outer spaces, so for a person the lab the booking holds is what it says.
- **A Word bullet or a wrapper in front of a lone direction mark left a name or title that looked empty.** It is now replaced and flagged like the mark alone.
- **A project code is compared exactly, and so are an email address, Work ID and Other ID.** `IMG2024` and `IMG_2024` are two codes (the second was refused as a duplicate), and `ab@x.org` is no longer reported as "the same email address" as `a_b@x.org`.
- **A request nested more than 32 levels deep is refused,** with a plain message, instead of failing with an error before anything was checked; a value of ten million characters is cleaned in a fraction of a second.
- **A flag written for an assistant request that creates something now names the record it created,** and if the real run finds more hidden characters than the trial run did, the flag shows the larger figure.
- **Long field names in a flag are cut** at sixty characters, and the change history is cut only between whole characters, never in the middle of a flag emoji's invisible letters.
- **"Apply to Future Too" refused without Admin Mode no longer leaves the booking dialog half changed:** the booking is marked as having its discount revoked only once the refusal check has passed.
- **Start with Clean Database on a browser that held only change history, tier rates or custom fields cleared them without Admin Mode,** because the emptiness check did not count them; it now counts everything clearing would remove. Restore Backup also checks Admin Mode again after the file is chosen and confirmed, as clearing data and resetting the sandbox already did.
- **Billing settings could be changed without Admin Mode.** Rates and tax, pricing tiers and category billing could be changed by anyone using the browser, and group discounts and lab tiers were guarded only by a greyed-out control that could be switched back on from the page; every Settings save now checks Admin Mode itself.
- **A staff member's hourly rate could be changed without Admin Mode,** which let a billing figure move without it; it is now part of editing a person, which needs Admin Mode.
- **Restoring a backup or clearing all data did not need Admin Mode,** although either one replaces everything on the screen; both now do, as does resetting the demo sandbox.

## [1.14.0] — 2026-12-02

### Added
- **A command layer under every dialog.** The rules for people, bookings, projects, milestones, instruments, training, grants, service entries, custom fields and research outputs now live in one place, and the dialogs only read what you typed and ask it to make the change. Nothing you do in a dialog works differently because of this on its own; the point is that the groundwork is laid for assistant tools (not part of this release, and nothing here lets an assistant connect yet) to make the same changes under exactly the same rules a person meets at the screen.
- **A change history.** Every change made through a dialog to people, bookings, projects, milestones, instruments, training, grants, service entries, custom fields and research outputs is now recorded (Settings changes such as billing rates and pricing tiers are not): when it happened, that it was made in the app (rather than by an assistant), which action it was, and a one-line summary. The newest 2,000 changes are kept, and when a record is deleted for good, what was typed into it (an email address, a phone number, a note) is blanked from the history while the line saying that it happened stays; that includes a person typed in as the PI of a new project, who gets a line of their own. A save that changed nothing is recorded too. There is no screen for the history in this release.
- **Read-only lookups for that same groundwork**: finding people, instruments, projects and grants by name, listing bookings in a date range, seeing what an instrument has booked, summarising a project, and reading the change history. They change nothing, and no screen uses them yet.
- **A hint on Edit Booking and Edit Service Entry** that lowering a charge, or moving a booking that has started to a time that has not started yet, needs Admin Mode. Hint lines that sit on their own under a form (these, and the note on a cancelled booking or service entry) are now shown as quiet helper text, the same as a hint inside a field.

### Changed
- **Adding new work to an archived project asks first.** A new booking, service entry, milestone, team member, instrument link, custom field or research output on an archived project, or moving an existing one onto it, now asks whether to add it anyway, because an archived project is off the Dashboard and easy to lose things in. Editing something already on that project does not ask.
- **Only Admin Mode can waive a service entry's charge.** Cancelling a service entry that has a charge now keeps the charge unless Admin Mode is on, where you choose to keep or waive it; without Admin Mode the confirmation says the charge stays.
- **A cancelled booking or service entry is locked for money.** Its times, instruments, staff, discounts, lab and category (booking) or quantity and rate (service entry) cannot be changed until it is reinstated; titles, notes, tags, dates, project, grant and attendees can.
- **Once a booking has started, undoing its charge needs Admin Mode.** Moving a started booking to a date or start time that has not arrived yet, or changing it so its total goes down, is refused without Admin Mode. Corrections within the past, raising the total, and every edit of a booking that has not started are unaffected.
- **Lowering a service entry's charge needs Admin Mode.** Raising it, or leaving it, does not.
- **People are told apart by email address and mobile number, not by name.** Adding a person who shares a name with someone already on record asks first and shows each namesake's lab, email and mobile; adding or editing someone so that they share an email address or mobile number with a person of a different name asks too, because two records for one person split their history. Retired people count.
- **Duplicate names ask first.** Adding or renaming an instrument, grant, project or custom field (within its project) to a name that already exists asks whether to continue; the question quotes the existing name as it is spelled.
- **Booking times go together.** A start time needs an end time and the other way round, a booking with any instrument or facility staff member needs both, and a booking with neither (a note) may have no times. A staff member's billing hours must have both a start and an end and sit inside the booking.
- **Negative amounts are refused** — an instrument amount, a service entry's quantity or rate, an instrument's cost and booking limits, a person's hourly rate. A manual discount outside 0–100 is refused, not clamped.
- **An instrument's maximum booking length cannot be shorter than its minimum.** An older instrument already stored that way can still be edited for other things.
- **A project's end date cannot be before its start date.**
- **A project code that differs from another's only in capitals is refused.** `prj-2606-001` is the same code as `PRJ-2606-001`.
- **The message for a repeating booking with too many dates gives the true count** (how many bookings the repeat would create, and the most that are allowed).
- **Duplicating a project asks again when its "(Copy)" title already exists,** and the button on the question says Duplicate.
- **A retired person cannot be newly trained** on an instrument, and a person's profile no longer offers Add Training once they are retired.
- **A project's PI cannot be removed from its team,** and the team list no longer shows a remove button beside them. Change the PI in Edit Project instead; the PI role cannot be given in Add Team Member.
- **Removing a team member or an assigned instrument from a project asks first,** naming who or what is being removed.
- **Changing the cancellation rules needs Admin Mode.** On Settings, the two selects and the Save Cancellation Rules button on the Cancellation Billing Rules card are disabled with a hint while Admin Mode is off, and saving refuses with a message even if a disabled control is switched back on. Otherwise setting "Cancelling After Start Time" to Charge Dropped would have waived every started booking's charge without Admin Mode.
- **The clash advisory in New Booking checks every date of a repeating booking.** It names each date that clashes, in the very sentence Save then refuses with, and a repeat that cannot be created (an end date before the booking date, or too many bookings) is explained there instead of being passed over.
- **Problems with a booking's times and staff hours are listed under the Cost & Time Breakdown before you press Save,** in the words Save would refuse with, while the total is still shown.
- **Registering a person from Add Team Member returns to Add Team Member with that person chosen,** and from inside Edit Project adds them to the PI list of the same open form and chooses them. Neither opens a second Edit Project dialog any more, and nothing already typed is lost.
- **Duplicating a project leaves out retired people and retired instruments** (as team members, PI, milestone owners and milestone instruments) and says how many it left out.
- **A research output keeps no fields its type does not use.** A thesis, talk or poster is no longer refused for a DOI it never shows; a value for a field its type does not use is stored blank.

### Fixed
- **A record stored in a shape an older version allowed stays editable.** A booking, training record, service entry, research output, person or instrument saved before this version with something the tightened rules would refuse (an instrument with no times, a negative amount, a missing training day, a blank description, a negative hourly rate or limit) can still be opened and have its other details changed. The time, amount, date and range rules apply only to the part you change (for a booking, also whenever a change re-prices it: its lab, its category or a discount), and a booking is checked for a clash with another only when its date, times, instruments or staff change.
- **Editing a project without changing its PI no longer changes the PI's team role.**
- **Opening Edit Booking and saving without changing anything could re-price the booking.** The dialog wiped a per-unit instrument's saved amount and a staff member's saved billing hours when it opened, so an unchanged save re-priced the booking. A save that changes nothing that affects price now keeps every saved figure.
- **A service entry's total could move on an edit of its description alone.** The total is now recalculated only when quantity or rate actually changes, and the Edit dialog shows the stored total until you change one.
- **Edit dialogs could overwrite a value they could not display.** A malformed or blank stored date on a project, milestone, training record, booking, service entry or output, an instrument's status that is not on the list, and a project's priority, flag, status or missing grant or a milestone's status that is not on its list were silently replaced on an edit of something else. Each is now kept unless you change it; the milestone status picker shows such a status as the current one.
- **Leaving a screen with a confirmation open froze saving.** Navigating away while a question was showing left every save refusing to start until the page was reloaded.
- **Saving Edit Booking could rewrite a note you had not touched.** A plain-text note was stored back in escaped form (`a < b` became `a &lt; b`). The note is now sent only if you changed it.
- **A booking that keeps its saved price showed today's line amounts** under the breakdown, which did not add up to the saved total. It now shows the saved amount of each line.
- **Today's Agenda showed old statuses and titles** after a milestone or booking was changed from a dialog opened on top of it. It now updates in place.
- **A milestone status and a booking category name containing markup were printed raw** on Today's Agenda and in the Remove Category question. They are now shown as text.
- **The Edit Booking dialog showed 0 for a booking's stored manual discount** (Admin Mode only); it shows the saved figure.

## [1.13.0] — 2026-09-17

### Added
- 'Facility Staff' is a real Role / Position option in the person dialog and People filter, not only demo text.
- **A tag picker in both booking dialogs**: pick from every tag already used (with how many bookings carry it, cancelled ones included) or type to create a new one; stored tags are unchanged.
- **An Instrument Profile page**, opened from the Instruments list, with this month's and this year's bookings, booked hours, distinct users and line charges (bookings, hours and line charges come from the same aggregation and the same whole-month / whole-year ranges as the Reports screen), details and supervisors, the next 14 days of bookings, recent activity (user, time, duration, assisting staff, notes, status), trained users and active projects, plus a New Booking button pre-set to that instrument.
- **Today's Agenda on the Dashboard**: a full-width card under the milestone boxes lists today's bookings (time, title, project or Facility-wide, instruments, staff; cancelled ones marked) and the milestones due today.

### Changed
- Training levels are now **Regular** and **Super User**; records saved as 'User' are renamed automatically on load and on restore.
- The person profile shows one role pill instead of two: it reads the Role / Position and is green when the person is Facility Staff (the billing flag); PIs are blue. The People list uses the same colouring.
- **A fuller demo dataset**: each lab has three more members with real roles, 17 more bookings across every instrument (two of them today, so the Dashboard agenda and instrument profiles have something to show), reused tags so the tag picker shows counts, and training records for the new members.

## [1.12.1] — 2026-09-17

### Changed
- **The demo dataset now shows off everything 1.12.0 added.** Research outputs cover every type (publication, acknowledgement, dataset, thesis, software, talk, poster), the acknowledgement records that it acknowledges the facility, and the dataset carries a linked protocol file. Training records include one scheduled but not yet valid, one imported with no recorded date, and one expiring within the month, so all three statuses appear. A facility-defined "workshop" booking category with its own billing policy and one tagged, staff-run workshop booking gives the Settings screen a category with Rename and Remove controls, and every demo person now has a campus and the staff have mobile numbers.

## [1.12.0] — 2026-09-16

### Added
- **Bookings can now carry tags**, entered in either booking dialog and shown as chips in a project's bookings list, the Project Costs table and the calendar. (#39)
- **A new Booking Tags report card** shows bookings and booked hours per tag, with cancelled bookings excluded and a booking with more than one tag counted under each of them; also available as a custom-report entity and as a sheet in the Reports export. (#39)
- **Tags travel with exports**: a Tags column in the per-project spreadsheet and the facility-wide Meetings and Bookings & Costs sheets, and a Tags line per booking in the Word and PDF reports. (#39)
- **A few demo bookings now carry tags**, so the new report and columns have something to show out of the box. (#39)
- A person profile page, opened from the People list, showing their details, projects, recent bookings (with cancelled ones marked) and instrument training (#47)
- Training records per person and instrument, each with a level (User / Super User), a date, a trainer and an optional expiry, added, edited and removed from the profile (#47)
- Mobile and Campus fields on the person dialog (#47)
- A "Trained Users" count on the Instruments list (#47)
- A "Trained Users" column on the Instrument Stewardship scorecard, in the custom report and in the Reports spreadsheet (#47)
- An Activity Certificate spreadsheet export per person, with their details, training, bookings in a date range and projects (#47)
- Demo data now includes training records (#47)
- Research outputs carry DOI, URL, authors, a facility-acknowledgement flag and an attached file (#41)
- The Add/Edit Output dialog shows the fields that fit the chosen type (publication, thesis, dataset, software, talk, poster, acknowledgement) (#41)
- Drop a PDF onto the Research Outputs card (or use Attach PDF) to store it as an attachment and start a new output with the title read from the file (#41)
- Each output row opens a read-only detail view, and clicking its type badge opens the edit dialog (#41)
- DOI and URL are clickable links (DOI resolves through doi.org) (#41)
- The new fields appear in the project XLSX/DOCX/PDF exports and the facility-wide "Research Outputs" sheet (#41)
- The demo dataset shows a DOI, authors and an acknowledged output (#41)

### Changed
- **Booking categories can now be renamed or removed from Settings → Category Billing.** Renaming a category updates every booking that uses it; removing one is only offered once nothing uses it anymore, and consult, training and assisted session are protected from either change. (#39)
- The stewardship footnote no longer says the trained-user pool is unavailable (#47)
- Default output types now also include thesis, software, talk and poster (#41)

## [1.11.0] — 2026-09-12

An adversarial review of the whole app — every screen driven in a real browser, the money and
report rules re-derived from the code, every fix then re-checked by an independent pass — turned
up a set of defects that had survived because no test reached them. This release closes them. The
data-safety fixes come first; the rest is the report layer telling the truth, dialogs that behave,
and phone-width layout.

### Added
- **Restoring a backup now shows a preview first.** Before anything is replaced you see how many
  projects, people, instruments, bookings and milestones are in your current data versus the file,
  when the backup was made and its most recent booking date. A backup made in the demo sandbox is
  refused in your real facility data (restoring it into the sandbox itself is still fine).
- **A second browser tab on the same data is read-only.** Two tabs used to race each other and
  whichever saved last silently won. A second tab now shows a banner on every screen, refuses to
  save, and if the tab that was saving is closed, the other one reloads from the last save before
  taking over — so it can never overwrite a save it never saw. Restoring a backup is refused in a
  read-only tab for the same reason.
- **Booking an instrument marked Maintenance or Down now warns you** — live while filling in the
  form, and with a confirmation before the booking is saved. It never blocks the booking.
- **A Notes sheet in the facility-wide spreadsheet export**, matching the Reports export,
  explaining the "(Retired)" suffix, what a waived cancellation shows, and why Overhead % is blank
  on a booking priced before pricing tiers existed.
- **Two new columns on the facility-wide Bookings & Costs sheet**, Overhead % and Effective Tax %,
  so a row's Subtotal → Before Tax → Total math can be checked without the app open. The last
  money column is now labelled "Charged Total" so a waived cancellation's zero does not read as a
  broken calculation. Existing columns keep their meaning.
- **The PDF project report renders Hebrew, Cyrillic and Greek.** A Hebrew PI or lab name used to
  print as garbage because the built-in PDF font only knows Western Latin. The report now embeds
  Open Sans (shipped with the app, so it works offline too) and draws right-to-left names in
  reading order, parentheses included. Arabic script is not covered by that font.

### Changed
- **Saves are all-or-nothing.** Every save that writes more than one thing at once — a booking and
  its attendees, instruments and staff; a milestone and its owners; a project and its PI; an
  instrument and its supervisors and rates; a grant and its people — now either lands completely
  or not at all. If something goes wrong midway the app says so and leaves the dialog open with
  your input, instead of failing silently with a half-written record.
- **Reports & Utilization is three to four times faster** on a large booking history: the screen
  reads the period's bookings once and every card works from that, and typing a date waits for a
  short pause instead of recalculating on each keystroke.
- **A saved booking's cost stays exactly as billed** unless something that affects price changes
  (instruments, staff time, times, discount, category, or the assigned lab/tier). Editing only the
  notes or next steps no longer silently reprices it at today's rates. Stored money is rounded to
  the cent, service entries included.
- **"Billed Revenue" and "Staff Revenue" are now "Line Charges"** — on the Reports screen, the
  Stewardship scorecard, the Custom Report builder, the exports and the manual — with a note that
  this is the raw per-line figure taken *before* discount, overhead and tax, so it will not match
  Total Cost. The numbers are unchanged; the old name implied they were something they were not.
- **The Staff × Instrument matrix gained a "No Instrument" column** for staff time on a booking
  with no instrument attached (a pure consult or sync). That time used to be dropped, so a
  person's row could add up to less than their real total.
- **Dialogs behave like dialogs.** Focus moves into a dialog when it opens (on a delete, retire or
  archive confirmation, onto the safe Cancel button), Tab stays inside it, Enter in a single-line
  field saves it, and navigating to another screen closes any open dialog rather than leaving it
  floating over the wrong record. Focus then lands on the new screen's heading.
- **Negative and out-of-range numbers are refused with a message** — rates, costs, quantities,
  durations, discounts, tax and category percentages — instead of being quietly stored. A negative
  discount used to *add* money to a booking.
- **Milestone status dropdowns show "Pending", "In Progress", "Done"** instead of the raw stored
  values. Every date in the app, including the Email Attendees subject, now uses one fixed format,
  matching the fixed money format introduced in 1.10.2.
- **Wording:** Project Detail's booking card, its button and Today's Agenda's quick-log button all
  say "Booking"; the Edit Booking dialog's dismiss button is "Close" so it no longer sits beside
  "Cancel Booking"; the Grants table says in plain text that "Allowed Users" is for reference and
  does not restrict who can be picked; the Settings startup checkbox reads in the same sense as the
  welcome screen's; the calendar's "Today" button no longer looks like the active view.

### Fixed
- **Restoring a corrupted, empty or unrelated file could break the app for good.** Such a file was
  accepted, overwrote your data, and left every screen unusable with no way back except clearing
  the browser's storage. Bad files are now rejected up front and your data is left untouched.
- **An edit made just before closing a tab could be lost.** Changes now also save the moment a tab
  is closed or hidden. If a save to this browser's storage fails, the indicator says so, the app
  retries every few seconds, and it warns once per run of failures rather than staying silent.
- **Saving from a dialog opened on top of another one did nothing.** Logging or editing a booking
  or milestone from inside Today's Agenda read the agenda's form instead of its own, failed with no
  message and stayed open. Every dialog now saves the form you are actually looking at.
- **Adding a milestone or an instrument could stall after the record was created**, leaving the
  dialog open with its assignments unsaved.
- **Editing a cancelled booking failed once its old slot had been re-booked.** A note can now be
  added to a cancelled booking regardless of what took its slot.
- **Renaming a person left the old name on every booking that listed them.** Changing a project's
  Principal Investigator left the old PI with the PI role and never gave it to the new one.
- **Deleting the two default pricing tiers brought them back on the next load.** Renaming a lab
  left its old name in every lab picker.
- **The archive dialog's "billing carried" figure counted waived charges** that Project Costs shows
  as zero. A booking could be saved without a date and then vanish from the calendar and reports
  while still counting in Project Costs.
- **Deleted attachments lingered in the browser's storage and shipped in every backup.** They are
  now removed with the record, and by Clear All Data.
- **The facility-wide spreadsheet omitted "(Retired)"** on the Milestones and Bookings & Costs
  sheets, unlike every other export. **Word and PDF reports printed unrounded money** with no
  currency, and printed a waived cancellation's full charge where the spreadsheet showed zero. The
  PDF also used two symbols its built-in font cannot draw.
- **A project or milestone created late at night landed in the wrong month** in the Reports funnel
  at the facility's own clock — the issue #14 class of bug, in a timestamp this time. A lab name
  with a trailing space counted twice toward "New Labs Onboarded".
- **Dashboard "Upcoming Milestones" listed overdue milestones too**, and with enough of them the
  genuinely upcoming ones were pushed off the list. Overdue items now appear only in Overdue.
- **Phone width:** the demo banner no longer takes a third of the screen; the Edit Booking dialog's
  buttons no longer run off the right edge; row action buttons are big enough to tap; long email
  addresses wrap instead of being cut off; faint text (table headings, dates, hints) now meets the
  accessibility contrast guideline in both themes. The week view opens at 07:00 instead of
  midnight, and a short booking on the Timeline shows its start time instead of shrinking to a
  sliver showing only an icon. Today's Agenda's card is titled "Bookings Today", since it lists every
  category of booking.
- **Custom status values and a person's role were rendered without escaping** in a few places, as
  was the instrument name in the new Maintenance/Down confirmation. Both are now displayed safely.
- **A required-field message now also outlines the field it refers to**, not only a toast in the
  corner. The "Category" label in the booking form no longer truncates to "Categ…": the "+ Add New"
  button beside it shortens to "+ Add" only when its column is too narrow for both.
- **From the review of this release's own changes:** every dialog now carries a name a screen
  reader announces; a booking's subtotal always equals the sum of the lines shown under it (it
  could differ by a cent); Billing Rates, Group Discounts & Tiers and Category Billing save all
  their fields or none; a new booking refuses a cleared date instead of silently using today; the
  safety backup before a restore and the daily automatic backup are no longer skipped for a
  facility whose data is only bookings, milestones, grants or service entries; an undated
  research output logged late in the day lands on the right local day in the funnel; and on the
  Timeline, back-to-back and untimed bookings no longer hide one another.
- The manual: four pages still said "Load Sample Data"; the Backups chapter promised Word tables
  the export never had; the Reports chapter's "Try it" for the matrix promised a total that did not
  hold; the Instruments page said a Down instrument booked with no warning.

### Known and deferred
- The PDF's right-to-left handling is a targeted fix for the names and notes this report draws,
  not a full text engine, and the embedded font has no Arabic glyphs, so Arabic text still does
  not display correctly (unchanged from before).
- The facility-wide spreadsheet's Bookings & Costs sheet still runs one name lookup per row for
  instruments and staff, so "Export All" on a very large history takes a couple of seconds.

## [1.10.2] — 2026-09-10

### Fixed
- **The Settings button offering sample data said the wrong thing.** It still read "Load Sample
  Data" after that action changed to open the practice sandbox in a new tab, so the button named
  something it no longer did — the same kind of mismatch this release set out to remove. It now
  reads "Open Demo Sandbox", matching the welcome screen.
- **On the welcome screen, a stray click could start a delete.** "Start Fresh" was clickable
  across its whole card while the sandbox option needed a precise click on its button, so the
  larger, easier-to-hit target was the one that erases everything. Both options now activate only
  from their own button.
- **Removed "Back to Real App" from the sandbox banner.** It opened your real records in the demo
  tab while the tab you came from was almost certainly still showing them — and two copies of the
  app open at once can overwrite one another's edits, since whichever saves last wins. Closing the
  sandbox tab returns you to your records untouched, which is what the explanation now says.

- **A browser test believed it was covering the admin-only Settings screens and was not.** The
  suites set the app's preferences under plain keys, but a sandbox tab reads them under its own
  prefixed names, so the flags were ignored there — including the one that turns Admin Mode on.
  The group-discount and rename-lab editors were therefore never displayed during the run, and
  nothing failed, because nothing checked. The flags are now written under both names, and the
  test asserts those editors really are on screen, so the coverage is a claim rather than an
  assumption. No effect on the app itself.
- **The welcome screen stayed open behind the demo sandbox.** Opening the sandbox from the
  welcome screen launches a new tab, which means the original tab is never navigated away — so
  the welcome screen sat there in front of the app, waiting to be dismissed by hand, and the
  first-run explanation of where your data lives never appeared on that path even though every
  other way out of that screen shows it. Picking the sandbox now clears the welcome screen and
  shows that notice, the same as choosing Start Fresh does.
- **Money and hours no longer change shape depending on who is looking.** Both were formatted
  without pinning a locale, so the figures followed each viewer's browser rather than the
  facility's settings — and the difference is not cosmetic: the same total reads `$1,234,567.50`
  for one person and `$1.234.567,50` for another, `$1 234 567,50` for a third, or
  `$12,34,567.50` where digits group in lakhs. A period standing in for the thousands separator
  beside a configured `$` is actively misleading, and two people reading one invoice figure should
  not see two different numbers. Both now format identically everywhere, which also keeps an
  export or a printed report the same whoever generated it. Raised in review on
  [#42](https://github.com/Daniel-Waiger/Core-Facility-CRM/pull/42), and now covered by tests that
  re-run the formatter under five locales — the only way to catch it, since a locale is fixed when
  a process starts.

## [1.10.1] — 2026-09-10

### Added
- **A test suite, runnable on a bare copy of the repo.** Node's built-in runner needs no
  `package.json` and no install, so the zero-install design is intact: `node --test
  'test/unit/*.test.js'` covers the billing calculator (the 1-hour staff floor, the discount
  applying only to time-billed instrument cost, the subtotal → discount → overhead → tax order,
  and the 490 / 546.25 / 589.95 figures a seeded booking has to reproduce), the local-calendar-day
  date rules that caused issue #14, the database invariants this project had verified once by hand
  (the `foreign_keys` pragma that `db.export()` silently clears, every cascade, the `projects.pi_id`
  gap cascade cannot cover, retire/archive, cancellation billing, and the denormalized attendee
  string staying in step with its join table), and the Reports aggregations agreeing with the
  booking modal. A second group guards the wiring this app is built on: every `data-act` has a
  handler and every handler an emitter, every icon name resolves, no file reintroduces the
  UTC date bug, and the version strings stay in step. Browser checks — the demo sandbox
  isolation guarantee, all seven screens rendering, and the note sanitizer — live apart and skip
  cleanly when Playwright is absent. Everything runs on GitHub for pushes and pull requests.

### Fixed
- **Two backup and export filenames could be stamped with yesterday's date.** Both built their
  date from `toISOString()`, which re-describes the moment in UTC — so anywhere east of Greenwich,
  a file saved shortly after midnight was labelled with the previous day. For the silent automatic
  backup this was not cosmetic: the filename is what identifies the day's backup, so the misdated
  file **overwrote the previous day's backup** instead of joining it. The "Export All" spreadsheet
  had the same flaw in its filename. Both now use the same local-calendar-day helper as the rest
  of the app. Found by the new date-rule check on its first run.

## [1.10.0] — 2026-09-10

### Changed
- **Sample data can no longer touch your real records — it opens in its own sandbox.** Loading
  the demo dataset used to erase everything first: every project, person, instrument, milestone
  and booking, with no confirmation, from a Settings button captioned "Load Sample Data" — while
  the manual promised in bold that it "does not erase your own projects". The demo now runs as a
  **demo sandbox** in its own browser tab, against storage of its own, and the real records are
  never opened by that tab at all. Practice edits are kept, so you can come back to them; a
  Reset control restores the sandbox to its original state. The sandbox never writes automatic
  backups either, since both modes name their backup files identically and a demo write could
  otherwise overwrite the day's real backup. The old destructive path is now unreachable rather
  than merely unused: seeding refuses outright unless it is running in the sandbox, checked as
  the first thing it does.
- **One money formatter for the whole app.** The booking modal and the Reports screen each had
  their own, and they disagreed at exact half-cent values — 2.675 printed as 2.67 in the modal
  and 2.68 in Reports. Both now read the single copy in `js/ui.js`, resolving it in favour of
  Reports; money also gains thousands separators in the booking modal (`$1,250.00`). Stored
  values are untouched — this is display only.
- **"Booking" everywhere for the scheduled record**, instead of alternating between "booking" and
  "meeting" — the project page called it a meeting while its own dialog called it a booking, and
  one Reports footnote managed both in a single sentence. "Meeting notes" survives where it
  genuinely means the notes. Database tables and export sheet names keep their existing spelling,
  being data rather than display. Display text likewise settles on "Utilization".
- **Plainer wording in three places aimed at the wrong audience:** the one permanently visible
  tooltip said "Real-time SQLite autosave status"; a Settings row was headed "Startup Welcome
  Modal"; and the storage-failure screen sent readers to a README they cannot reach from the app,
  now pointing at the user manual instead.
- **Danger dialogs name their verb.** Four of them rendered a generic "Confirm" against the
  project's own rule, including Clear All Data and Start Fresh, which now read "Delete
  Everything".

### Fixed
- **The People and Instruments project counts said "active" while counting archived projects.**
  Both counts now exclude archived projects, so the number matches the label — which matters
  precisely for the records the archive feature exists to preserve.
- **Instrument cost, billing unit and staff hourly rate showed no currency.** A rate read as a
  bare `450` next to a raw lowercase `time`, with no way to tell it meant 450 per hour in the
  configured currency. Spreadsheet exports keep the figure a sortable number and put the currency
  symbol in the column heading instead.
- **Settings referred to an overhead percentage it never showed you.** Four strings explained
  that a lab with no pricing tier is charged "the legacy Internal + External overhead sum", but
  those two rates are not editable or displayed anywhere, so the number behind them was
  invisible — while still being added to every such booking. The resolved percentage is now
  stated, read-only, in Billing Rates. Pricing behaviour is unchanged.
- **Empty lists blamed a filter that was not set.** A brand-new tracker opened Projects and was
  told "No matching projects", implying something to clear. The three registry screens now
  distinguish an empty tracker from a filtered one — including the case where rows are hidden
  behind the archived or retired toggle, where no filter is set at all.
- **The guided tour described a sidebar that did not exist**, listing Settings (which is in the
  footer) while omitting Dashboard and Reports. Its 19 step titles also carried hand-written
  numbers duplicating the counter the tour already draws, and it still described clicking a
  milestone badge to "cycle" its status, replaced by a status picker several releases ago.
- **The first-run notice named a button that does not exist**, telling users to use "Import
  Backup" on the other device. The button is "Restore from Backup".
- **The manual documented the old, destructive sample-data behaviour** — in a warning callout, a
  self-test answer, a glossary entry, the chapter blurb and twenty-odd "Try it" exercises — and
  in one place advised a reader who already held real data to press Start Fresh, which deletes
  everything. Rewritten around the sandbox. A cross-reference pointing chapter 12 at the Reports
  chapter (it is chapter 13) is corrected.

## [1.9.1] — 2026-09-09

### Changed
- **One capitalization rule for UI text, written down and applied.** Controls and column
  headings are Title Case (buttons, table headers, form labels, tab and nav items, dialog and
  card titles); anything that reads as a sentence — help text, placeholders, toasts,
  confirmation bodies, empty states, validation messages — stays sentence case. The rule, its
  lowercase-joining-word list, and the trap that makes it dangerous (plenty of visible strings
  are also data: vocabulary values, `data-act` names, XLSX sheet names, anything compared with
  `===`) are recorded in `CLAUDE.md`. Applied to the stragglers only; strings that already
  complied were left byte-for-byte alone, and every candidate was grepped across `js/` first to
  confirm nothing compares or stores it. Where the same control appears on two screens — the
  service-entry actions on Project Costs and on the Reports screen — both copies move together,
  and the four places the docs quoted a label by name were updated with it.
- **The user manual covers the app as it is, not as it was in 1.5.x.** Four releases had passed
  it by. `bookings` gains the month/week/timeline views and what each pre-fills, recurring
  bookings with their 52-occurrence cap, per-instrument limits, and booking categories — and
  drops a claim that had gone flatly false, that conflicts are "only caught when you save".
  `reports` grows from four cards to ten plus charts and the custom report builder.
  `settings-admin` gains pricing tiers, category billing, grants and cancellation billing rules.
  `costs-math` corrects the overhead step, which described the pre-tier calculation.
  `cancelling` stops stating the charge rule as law now that it is a per-facility setting.
  `projects` documents research outputs. A new **Service Entries** chapter covers billable work
  outside a booking. The glossary corrects "Conflict" and "Overhead" and defines five terms the
  app had gained without them. Written for facility managers: no CRUD, schema or join tables.
- **README speaks plainly.** "Full CRUD Capabilities" and "Custom Metadata (KV)" were developer
  shorthand on the page that decides whether a facility tries the app at all.

### Fixed
- **A code comment claimed authority it did not have.** `js/reports.js` justified computing two
  time-in-stage medians instead of one per stage transition with "per the roadmap spec". The
  roadmap said no such thing. The comment now names it as the deliberate narrowing it is, and
  the roadmap records it on item 3.3 — as does 3.4's maintenance slice and 3.2's two columns
  that wait on Tier 4 data.
- **Two manual claims a reader could have been burned by.** The Grants section said the
  "Allowed Users" list controls who can be picked when that grant is chosen — it controls
  nothing; the grant stays pickable by anyone, and the list is a record, not a lock. And a
  "Try it" exercise asserted that reopening a booking after a tax change leaves its total
  unmoved; the edit form's breakdown panel always prices at today's rates, so the exercise
  showed the opposite of what it promised. Both corrected, along with the note that a lab
  rename also moves (or, on a merge, discards) the lab's pricing-tier assignment — which
  changes what its future bookings cost.
- **The Reports export told you to look for a label that does not exist.** Both Notes sheets
  stated that archived projects appear with an "(Archived)" suffix. Nothing in the app has ever
  written one — `UI.retiredName` appends "(Retired)" and there is no archived equivalent — so an
  archived project sits in a report under its ordinary name. The note now says that, and the
  manual says it too.
- **Manual chapter numbers agree with the manual's own registry.** Inserting Service Entries as
  chapter 11 shifted six chapters, and each page carries its number twice — once in
  `manual.js`, once hardcoded in the page. All 17 now match, verified programmatically.

## [1.9.0] — 2026-09-08

### Added
- **Instrument stewardship scorecard (roadmap 3.2).** Reports & Utilization gains a new card,
  grouped by supervising staff, showing per-instrument bookings, hours, revenue, distinct/new
  users, projects served, facility-wide sessions, and consults; exported to XLSX as a matching
  "Stewardship" sheet.
- **Breadth and activity-mix views (roadmap 3.4).** Reports & Utilization gains a Breadth card
  (distinct labs/people served and new labs onboarded per period, per instrument, occupancy-rule
  scoped) with an opt-in, off-by-default per-lab consult attribution table, and an Activity Mix
  card breaking down facility hours by booking category per period; both export to XLSX as
  matching "Breadth" and "Activity Mix" sheets (the lab-consult sheet only when the toggle is on).
- **Funnel analysis with project outputs (roadmap 3.3).** A new `project_outputs` entity
  (publication/acknowledgement/dataset/other, with a "Research Outputs" card and add/edit/delete
  modals on the project detail screen) backs a new Reports & Utilization "Funnel: Consult to
  Output" card — consult volume, project created, active (first booking), milestones progressing,
  completed, and research output, with adjacent conversion % and a median time-in-stage for
  created→first-booking and first-booking→first-output. Negative day-deltas (the later event
  predating the earlier one — real for backfilled/imported projects) are excluded from the median
  but always counted and disclosed, in the card's own footnote and the exported "Notes"/"Funnel"
  sheets. Exported to XLSX as a matching "Funnel" sheet in the Reports export, an "Outputs" sheet
  in the per-project XLSX/DOCX/PDF exports, and a facility-wide "Research Outputs" listing sheet
  in the all-projects XLSX export. Every surface that lists outputs — the project screen, the
  funnel, and all three export paths — orders them by that same effective date, defined once as
  `DB.outputEffDate()`, so an output logged today with no date set sorts above an older dated one
  rather than falling to the bottom of the list.
- **Charts on the Reports screen (roadmap 3.5).** Instrument Utilisation, the Funnel, and Activity
  Mix cards each gain a hand-rolled inline SVG chart (horizontal bars, a stage funnel with
  conversion labels, and a stacked bar chart with legend) directly above their existing tables —
  no chart library, and each chart reads the exact same `Reports.compute*` result the table below
  it renders from, so a chart can never disagree with its own table. Colors come from six new
  `--chart-1`..`--chart-6` CSS custom properties (light/dark themed), so switching themes recolors
  the charts instantly with no re-render. Retired instrument names truncate the base name first
  and append the " (Retired)" suffix after truncating (never the reverse), and every bar/segment
  carries a `<title>` with the full, untruncated name. Display-only — no export changes.
- **Custom report generator (roadmap 3.6).** Reports & Utilization gains a "Custom Report" button
  opening a modal to pick an entity (Instrument Utilization, Staff Time, Projects & Groups,
  Consults, Service Entries, Stewardship, Activity Mix, Funnel, or the new row-level Bookings
  listing), a set of columns, and a date range, with a live preview table and its own "Export
  XLSX" — all driven from one declarative column map per entity in `js/reports.js`
  (`Reports.computeCustomRows`) so the preview and the export can never disagree. The date range
  always prefills from the Reports screen's own current range on every open (never a stale
  persisted value); only the last-used entity and column selection are remembered. Columns whose
  dataset repeats the same underlying entity across rows (Projects & Groups' Scope, Consults'
  Breakdown, Stewardship's Supervisor, Activity Mix's Category) render checked-and-disabled and
  are force-re-added even if omitted, so a flattened dataset can never be summed as if its rows
  were all distinct — each such dataset's duplication note appears in both the preview footnote
  and the exported workbook's Notes sheet.

### Fixed
- **Exported Research Outputs show the date they sort by.** Undated outputs displayed "—" while
  ordering (and range reasoning) used their effective date; every export path now carries that
  effective date. The two XLSX sheets mark a fallback row with "*", explained in the column header;
  the per-project DOCX and PDF write it as "(date, logged)", prose having no header to carry a
  legend.

## [1.8.0] — 2026-09-08

### Added
- **Search filter in token pickers.** Token pickers (People/Instruments/Staff/etc.) gain a
  type-to-filter search box above the dropdown, narrowing the available options without ever
  hiding an already-picked badge.
- **Per-category staff billing policy and staff requirement (roadmap item B).** A new Settings
  card lets a facility set what percent of a Facility Staff member's normal rate each booking
  category bills (e.g. discounted for training), and whether that category requires a facility
  staff assignee before it can be saved; the booking modal shows a live advisory and price note,
  and enforcement applies only to new/edited bookings so legacy history is untouched.

### Changed
- **Category "Add New" button alignment; notes toolbar simplified to bullets only.** The
  label+Add-New header on vocab/category fields (and the PI "New Member" field) now uses a
  fixed-height flex row instead of an absolute-positioned button, so the button can no longer
  overlap the label on narrow columns. The meeting notes rich-text toolbar drops Bold/Italic and
  the font-size picker, keeping only the bullet-list button; existing notes with that formatting
  still render and export unchanged.

### Fixed
- **Training's disabled Staff % no longer masquerades as the applied rate.** While "Same as
  assisted session" is on, the Category Billing row shows a live hint with the assisted-session
  percent that actually bills, updating as that value is edited.
- **Typing in a picker's search box no longer recomputes the booking cost per keystroke.** The
  cost breakdown and conflict advisory now refresh only when the actual selection changes; the
  search input also carries an accessible label.
- **Category staff percentages can't go negative.** The policy is clamped to zero at save and at
  read, so a stray minus sign can't produce negative staff lines or booking totals.
- **The requires-staff advisory honors the legacy-edit bypass.** Editing an old booking that was
  saved with a requires-staff category and no staff no longer shows a warning the save gate
  itself waives for notes-only edits.

## [1.7.0] — 2026-09-08

### Added
- **Week calendar view (roadmap 1.1).** The Calendar screen gains a Month/Week toggle alongside
  the existing Prev/Today/Next controls. Week mode shows an hourly grid (with an all-day lane for
  milestones and untimed bookings) for the Monday–Sunday of the current week; clicking an hour
  slot opens a new booking pre-filled with that hour's start/end. Month and Week share one
  milestone/meeting fetch and one event-chip renderer so the two views can never disagree, and the
  hour-grid layout math is factored out for reuse by the resource timeline (roadmap 1.3). Also
  fixes cancelled bookings not rendering with the cancelled style on the calendar (the month query
  was missing `is_cancelled`).
- **Per-instrument booking constraints (roadmap 1.3).** Instruments gain optional min/max session
  duration, minimum gap between bookings, and minimum advance notice fields on the Add/Edit
  Instrument modal (0 = unconstrained). `findBookingConflicts` enforces all four alongside the
  existing overlap checks, shared by the booking modal's live advisory and its save-time hard
  block so the two can never disagree; advance notice is skipped for notes-only edits and
  reinstating a cancelled booking so it can't retroactively fail a slot already locked in.
- **Per-instrument resource timeline (roadmap 1.4).** The Calendar screen gains a Timeline mode
  alongside Month/Week: one lane per instrument across the same Monday–Sunday week as Week mode,
  with each booking rendered as a proportional block reusing the Week grid's time-layout helpers
  at a percent-per-hour scale. Clicking an empty slot opens a new booking pre-filled with that
  lane's instrument as well as the date/time; retired instruments still show their booking history
  but are excluded from that pre-fill.
- **Recurring bookings (roadmap 1.5).** The new-booking modal gains an optional "Repeat every N
  week(s) until" field; saving generates one occurrence per date (same BOM/pricing snapshot for
  all), checking every date's conflicts up front so the save is all-or-nothing, with a 52-occurrence
  sanity cap on the schedule length.
- **Configurable pricing tiers (roadmap 2.2).** Named pricing tiers (e.g. Internal / Academia /
  Industry) replace the binary internal/external overhead pair: each is a named overhead percent,
  assignable per group/lab from the Group Discounts editor, with optional per-instrument rate
  overrides. The booking cost calculator resolves a group's assigned tier (falling back to the
  legacy Internal+External overhead sum when none is assigned, so untouched facilities are
  unaffected) and snapshots the resolved tier and percent onto the booking at save time so past
  costs never recompute. Existing `overhead_internal`/`overhead_external` settings migrate once
  into two default tiers.
- **Standalone service entries (roadmap 2.3).** Billable work can now be logged outside any
  booking — technician time, sample prep, per-unit items — as a new `service_entries` record
  (project/grant/person/instrument attribution, qty × rate → a frozen cost snapshot). Entries
  follow the same cancel-with-optional-billing-retained pattern as bookings, are counted into
  Project Costs, Reports & Utilization (new Standalone Service Entries card), and the XLSX/DOCX/PDF
  exports alongside meetings, and count toward person/instrument/project/grant reference checks so
  a referenced record retires/archives instead of deleting.

### Fixed
- **Service Entries table columns aligned.** The Reports table's rows rendered quantity and unit
  in one cell under separate Qty/Unit headers, shifting Total and Actions under the wrong headers.
- **Retired timeline lanes no longer claim an instrument prefill.** An empty slot in a retired
  instrument's lane now omits the instrument from the click-to-book shortcut's markup and tooltip,
  matching the documented intent (the picker would exclude the retired instrument anyway).
- **Editing a service entry keeps its date.** Clearing the Date field while editing stored an
  empty date that fell outside every Reports date-range filter, hiding the entry from ranged
  reports and exports; it now defaults to today, exactly as creating one does.
- **Archive dialog no longer credits all billing to bookings.** The preserved-billing figure
  includes service entries, and the copy now says so.
- **The 23:00 calendar slot no longer prefills a 59-minute booking.** The last hour slot in the
  week view and timeline leaves the end time blank instead of forcing 23:59, which could trip a
  60-minute minimum-duration constraint before the user touched anything.
- **Zero-length or inverted booking windows are rejected.** An end time at or before the start
  slipped past every conflict and constraint check (nothing could overlap an empty window); the
  live advisory and the save gate now flag it.
- **Calendar hour slots are keyboard-accessible.** Week-view and timeline click-to-book slots take
  focus, respond to Enter/Space, and carry accessible labels for screen readers. The week view's
  all-day columns got the same treatment.
- **Cancelling or reinstating a service entry closes the right modal.** Both flows closed the
  first open overlay instead of the topmost one, which could dismiss a parent modal when dialogs
  were stacked.

## [1.6.0] — 2026-09-07

### Added
- **Grants table with pickers, costs, and exports (roadmap 2.1).** A new Settings card manages
  Grants (name, number, note, an "Allowed Users" token picker backed by `grant_users`), pickable on
  the Project and Booking modals via a shared `grant_id` selector. Grants are retired rather than
  deleted once referenced (`DB.countGrantRefs`), and a Settings toggle chooses whether the app
  displays a grant by name or number everywhere — resolved through one shared `DB.grantLabel`
  helper (no denormalized grant-name column) so Project Detail, Project Costs, and the XLSX/DOCX/PDF
  exports can never disagree.
- **Live conflict feedback in the booking modal.** As instrument/staff selections and the
  date/start/end fields change, the modal now shows an as-you-type conflict advisory (or an
  all-clear line once start/end are set), reusing `findBookingConflicts` verbatim so it can never
  drift from the hard-block check `bookingSave`/`bookingEditSave` still run at save time.
- **Configurable cancellation billing rules in Settings.** A new "Cancellation Billing Rules" card
  lets each facility choose, independently for before- and after-start cancellations, whether a
  booking's charge still counts toward Project Costs — defaulting to the app's original hard-coded
  behavior (before = dropped, after = kept) so existing data behaves unchanged until configured.
  `cancelBooking`'s confirm-dialog copy is driven by the same settings so the rule described can
  never drift from the rule applied.
- **Instrument → supervising staff mapping.** Instruments can now list one or more Facility Staff
  as "Supervising Staff" via a token picker on the Add/Edit Instrument modals, backed by a new
  many-to-many `instrument_staff` join table. Supervisors show on the Instruments table, are
  searchable there, and appear in the XLSX instrument export.
- **Consult type tag on meetings (roadmap 3.1).** Bookings can now be tagged with a Category
  (sync, consult, training, assisted session — extensible via the usual "+ Add New" vocab flow),
  shown as a badge on the meeting list and included in the XLSX/DOCX/PDF exports. Reports &
  Utilization gains a "Consults" card breaking down category = "consult" bookings by instrument
  and by calendar month, backed by `Reports.computeConsultRows` and mirrored in the Reports XLSX
  export so the two can never disagree.
- **Periodic local exports into the silent backup folder (roadmap 3.7).** When an automatic backup
  writes silently into the configured backup folder, it now also drops a companion facility-wide
  XLSX export (projects, milestones, people, instruments, bookings & costs) into the same folder,
  reusing `Exports.buildAllXlsxBlob` so the XLSX content can never drift from the manual "Export
  All" report. Purely additive — any failure building or writing the XLSX is swallowed and never
  falls back to an unprompted browser download; only the JSON backup is load-bearing.

### Fixed
- **Orphaned grant references render the fallback dash, not a blank.** `grant_id` is a soft
  link, so a referenced grant row can be missing; Project Detail, the bookings table, and every
  export now decide between label and "—" from the *resolved* label rather than from `grant_id`
  alone.
- **Live conflict advisory matches the save-time date default.** The New Booking form defaults a
  blank date to today at save; the as-you-type conflict check now applies the same default (the
  edit form stores a blank date as no-date, where no conflict is possible — unchanged).

## [1.5.7] — 2026-09-07

### Fixed
- **The sidebar's collapse button was invisible on every screen** — the button, its click target
  and its tooltip were all there, but its icon rendered at 0×0, so there was nothing to see or
  aim at. An inline `<svg>` carrying only a `viewBox` has no natural size, and this one sat in one
  of the few places with no `… svg { width; height }` rule of its own. `UI.icon()` now emits a
  default `width`/`height`, which every context that sizes its own icons still overrides, so no
  icon can silently render at nothing again. The same bug was hiding the green "facility staff"
  ticks on the People table — those pills were empty.
- **Collapsing the sidebar no longer clips the logo and the expand button.** Side by side they
  don't fit a 68px rail, and the overflow was cut off by the sidebar itself; they're now stacked.
- **The dashboard's milestone feeds no longer wrap a word per line or push the due date outside
  the card.** The name, project, status pill and date were four flex items sharing one line, each
  squeezed to its narrowest, and the date was clipped by the card's edge (the row needed 315px in
  a 274px card). The name and project now stack as a title and subtitle, the pill and date stay
  together as a unit, and the row wraps rather than squeezing.
- **"Overdue milestones" showed a `+` icon.** The `alert` icon's path drew a vertical line and a
  horizontal line — a plus sign. It's now a warning triangle.
- **Sidebar footer tooltips no longer render on top of the button above them** (the last of the
  overlap fixed for the nav items in 1.5.4): "Switch to Light Mode" appeared over *Tour*. The
  footer controls now use the same native tooltips the nav items were moved to.

## [1.5.6] — 2026-09-07

### Fixed
- **Tables now scroll sideways when they don't fit, instead of squeezing their columns until the
  text breaks apart.** 1.5.5 fixed the narrow-screen switch but not the reason the switch didn't
  help: every cell carried `overflow-wrap: anywhere`, which lets a word break at *any* character
  and so drops each cell's *minimum* width to one character. A table whose minimum is one
  character per column always fits its container, so it never overflowed and never scrolled — it
  just shredded each heading into a vertical stack of letters (`R`/`A`/`T`/`E`/`H`/`R` where
  "Rate/hr" belongs). Cells now use `overflow-wrap: break-word`, which still breaks a word too
  long for its column as a last resort but leaves the minimum at the longest word, so a table
  that can't fit overflows and its wrapper scrolls.
- **Registry tables no longer force columns to a fixed share of the width regardless of what's in
  them.** `table-layout: fixed` sized columns purely from the `<col>` percentages and ignored
  content, so a column whose share was too small for its own text had nowhere to put it — the
  Instruments Status column's 8% would have needed a 1600px-wide table to fit the word
  "Maintenance", which is why that badge broke apart even on a full-width desktop window. The
  `<col>` percentages are now hints that the browser honours where the content fits and widens
  where it doesn't.

## [1.5.5] — 2026-09-06

### Fixed
- **Registry tables (Projects, People, Instruments) no longer shred their column headers into a single vertical character per line** on a narrower browser window or a higher OS/browser zoom level. The "switch to a scrollable table" fallback was gated on the full window width, which doesn't account for the sidebar eating a fixed chunk of it — it's now measured against the space actually left for the table.
- **Sidebar nav-item tooltips no longer render on top of the item above them.** They showed directly above the hovered row, which in the tightly stacked nav list landed on the previous item's label; tooltips now appear beside the item instead.

## [1.5.4] — 2026-09-06

### Fixed
- **A page could show stale content for up to 10 minutes after a deploy, on any plain navigation
  — reopening a tab, clicking back into an already-visited page — not just after a hard refresh.**
  This first surfaced as the manual's new theme-toggle button appearing once and then vanishing
  on every page, including the manual's own home page. The cause was in `sw.js`'s "network-first"
  handling of the app shell and (since this worker's scope covers the whole site) every
  `docs/manual/*.html` page: its `fetch(event.request)` still consulted the browser's own HTTP
  cache first, and GitHub Pages serves these pages with `Cache-Control: max-age=600` — so an
  ordinary navigation, as opposed to an explicit reload (which forces revalidation), could return
  a response cached before the last deploy with no network request at all. Reproduced locally
  against a server that mimics GitHub Pages' actual cache headers (the plain dev server used
  elsewhere sends none, which is why this didn't show up in testing until now), confirming both
  the bug and the fix: the shell fetch now uses `cache: 'reload'`, the same technique the
  install-time precache step already used for exactly this reason.

## [1.5.3] — 2026-09-06

### Added
- **A full user manual**, searchable and illustrated, hosted at `docs/manual/`.
- **A new Manual button in the sidebar**, linking straight to the hosted manual.
- **Browser Back/forward now works, and every screen has its own address** (`#/projects`, `#/project/12`, `#/reports`, …) so a screen can be bookmarked, reloaded, or shared between devices. Dialogs and the guided tour stay out of the URL.
- **A safety copy of your current data is downloaded automatically before a Restore** replaces the database (skipped when the database is empty), named `core-facility-pre-restore-backup-<date>.json`.
- **"Show all labs" on the booking form's Assign People picker** — tick it to invite a collaborator from another lab without switching the booking's Group/Lab. The chosen Group/Lab still decides the group discount.
- **Rename / Merge Lab tool** in Settings (Admin Mode): renames a lab everywhere at once — people, the lab's standing discount row, and the lab label saved on past bookings. Merging into an existing name keeps that name's own discount; historical booking totals are never recomputed.

### Changed
- **Milestone status is picked directly** from a small chooser (project page, dashboard lists, Today's Agenda) instead of click-cycling pending → in-progress → done.
- **"+ Add New" Lab/Group and Department values now persist immediately**, even if the form they were added from is cancelled.
- **The "Single Instrument Booking?" question has a "Don't ask me again" checkbox**; Settings → Preferences can turn the question back on.

## [1.5.2] — 2026-09-06

### Fixed
- **Installed clients were stuck on an old release even though the server was serving the new one.** A user reported that the booking form still forced them to pick the core facility as the Group/Lab before any facility staff appeared — the exact thing 1.5.1 fixed. Their Settings screen read **Version: 1.4.0** while the hosted app, every version string on it, and its service worker all said 1.5.1. The cause was in `sw.js`, not in the booking form:
  - `index.html` and `./` are the only precached URLs with **no `?v=` on them** — they are what *names* which versioned assets to load. GitHub Pages serves them with `Cache-Control: max-age=600`, and `cache.addAll()` is free to satisfy a request from the browser's own HTTP cache. So a newly-installing service worker could fill its brand-new `…-1.5.1` cache with the **previous release's** `index.html` — a shell still asking for `?v=1.4.0` files. Those weren't in the precache list, so the cache-first fetch handler fetched and cached them too. The result was a client pinned to 1.4.0 inside a correctly-named 1.5.1 cache, with no reload count able to break out of it.
  - Precaching now requests every entry with `cache: 'reload'`, so the new cache can only ever be filled from the network.
  - The HTML shell is now served **network-first** (falling back to cache when offline) instead of cache-first. Versioned assets stay cache-first — their URLs are immutable per release, so a cache hit is always correct — but the shell must be allowed to change, or a stale one keeps pointing at a stale release forever.
  - Cache lookups are now scoped to the current release's cache, so a leftover cache can never answer for it.
  Reproduced end-to-end against a server sending the same `max-age=600` GitHub Pages sends: a client on 1.4.0 stayed on 1.4.0 across three reloads with the old worker, and moved to the new release with the fixed one. Anyone currently stuck will pick this up on their next couple of reloads; from here on an update arrives on the first reload after a deploy.

## [1.5.1] — 2026-09-06

### Changed
- **The demo dataset now actually exercises the Reports screen.** 1.5.0 shipped Reports & Utilization against a demo dataset with three bookings, only one of which carried any billing data at all — so a new user loading the sample data saw one instrument of five, one staff member, no cancellations, and nothing on the third project. The feature looked broken on the very dataset meant to demonstrate it. The seed now has ten bookings covering all five instruments and three facility staff, deliberately including the cases that make each part of the report meaningful:
  - a **multi-instrument** session (parallel sample runs), the only thing that exercises the even-split staff attribution — and it reconciles: 4 staff hours across two instruments shows as 2h against each, and the row still sums to the person's true total;
  - a **per-unit** instrument line (Glacios Cryo-TEM, billed per sample rather than per hour), whose cost is correctly excluded from the discount base;
  - a **facility-wide** booking with no project, so the "Facility-wide" row is demonstrated rather than theoretical;
  - **both kinds of cancellation** — one cancelled before its start (hours and charge both drop out) and one cancelled after, with the charge retained (hours drop out, revenue stands). On the Leica SP8 these two rules visibly disagree, which is the point;
  - a **partial staff window** (40 minutes inside a four-hour booking), so worked hours and billed hours differ and the 1-hour floor is visible;
  - two consultations with **no line items**, because plenty of real sessions aren't billable.
- **Demo dates are now relative to the day the sample data is loaded** rather than hardcoded to 2025–2026. Eighteen fixed dates across projects, milestones and bookings became offsets from today, so the demo never reads as stale history and always falls inside the Reports screen's default range. Milestone statuses keep their narrative shape — completed ones in the past, upcoming ones ahead, and one deliberately overdue so the dashboard's overdue feed isn't empty.
- **Seeded cost snapshots are computed, not typed in.** `computeBookingBOM` moved from `app.js` into `ui.js` (it was already pure — times, rates and line items in, numbers out), so the seed prices its bookings with the exact calculator the booking modal uses. Every stored `subtotal` / `total_before_tax` / `total_cost` and every `line_cost` is therefore what the app itself would have written had a user entered the booking by hand, and none of it can drift if the seeded overhead or tax rates are ever changed. Verified in a browser by recomputing all ten bookings from their own line items and comparing against what was stored — and the original demo booking still prices at exactly $490 / $546.25 / $589.95, unchanged.
- A `seedBooking()` helper replaces the per-booking blocks of raw INSERTs. It builds the denormalized `meetings.attendees` display string and the `meeting_people` rows from one shared id list, so the pair cannot drift — the exact failure this project hit once before.

## [1.5.0] — 2026-09-06

### Added
- **A Reports & Utilization screen**, answering the two questions a core facility is actually asked: how much each instrument gets used, and where facility-staff time goes. Pick any date range (or This Month / This Year / All Time) and get four tables:
  - **Instrument utilisation** — bookings, booked hours, billed revenue and each instrument's share of total facility hours.
  - **Facility staff time** — sessions, hours actually worked, hours billed, and revenue per staff member. Worked and billed hours are reported separately because billing applies a 1-hour floor and rounds up to whole hours; one number is workload, the other is the invoice.
  - **Staff × instrument** — for "am I mostly helping users on one scope?". **Sessions** counts bookings unsplit, which is the figure that actually answers the question. **Attributed hours** divides a booking's staff hours evenly across every instrument on it, purely so the column reconciles against the person's true total — multi-instrument bookings are usually parallel sample runs, so that split is a bookkeeping convenience, not a claim about where the time "really" went. Both rules are stated on the card.
  - **Projects & groups** — bookings, hours and cost per project and per lab. A booking with no project is grouped as "Facility-wide".
  Two rules are applied consistently and spelled out on screen: booked hours exclude cancelled bookings entirely (a cancellation releases the slot, so the instrument was never held), while revenue follows the same retained-charge rule as Project Costs. Retired people, retired instruments and archived projects still appear — that is the point of keeping them.
- **XLSX export of the whole report**, including a Notes sheet carrying the date range and both of those rules, so an exported total can be reconciled against its rows. Screen and export are built from the same aggregation functions, so an exported figure cannot drift from the on-screen one.
- `UI.ymd()` / `UI.todayPlusDays()` for local calendar dates, and `UI.timeToMinutes` / `UI.hoursBetween` / `UI.billableStaffHours` moved into `ui.js` so the Reports screen and the booking cost calculator count hours with one shared implementation rather than two copies.
- A **"Facility staff only (N)"** filter on the People list, alongside the existing retired toggle.

### Fixed
- **The calendar showed bookings on the wrong day for anyone east of Greenwich.** A booking created on 9 September appeared in the cell captioned 9 but opened, correctly, as 8 September. The calendar built each day cell as a local-midnight date, then captioned it with the local day number while looking its bookings up under a **UTC** date string — and at a UTC+ offset local midnight falls on the previous UTC day. Replaying the cell loop under Node: at `Asia/Jerusalem` and `Europe/Paris` all 35 cells in the grid disagreed with their own caption; at `UTC` and `America/Los_Angeles` none did, which is why this went unreported for so long. The edit form had been right all along — it reads the stored date directly.
  - The same wrong date was handed to click-to-book, so clicking an empty cell opened a new booking on the previous day, and the cell's tooltip named the previous day.
  - The calendar's own query bounds carried the same shift, silently excluding the last day of the visible grid from its results.
  - Two other places used the same conversion and are fixed with it: the dashboard's 30-day upcoming-milestone window (one day short) and a project's overdue-milestone flag (could fire a day early). `UI.today()` itself returned *yesterday* between local midnight and 02:00/03:00 at UTC+ offsets, affecting every caller.
- **Un-ticking Facility Staff on a person silently deleted them from bookings they had already worked.** The booking form's staff picker only ever listed people currently flagged as Facility Staff, and saving a booking rebuilds its staff rows from whatever the form shows — so the next save of any booking that person was on destroyed their assignment *and* the billing line behind it. Confirmed end-to-end in a browser before and after the fix: pre-fix, a re-save took `meeting_staff` from one row to none, taking a $190 line with it. The picker now keeps anyone already assigned to the booking, exactly as it already did for retired staff, while still not offering them for new assignments.

### Changed
- **"Core Staff" is now "Facility Staff" everywhere**, and the forms say what the flag actually does. The person form explains that ticking it puts someone in the "Assign Facility Staff" picker and bills their hourly rate, and that researchers and lab members should be left unticked because they belong in "Assign People". Both booking modals carry a line distinguishing the two pickers and stating that only people ticked as Facility Staff appear in the staff one. The People list's column is labelled "Facility Staff" with a tooltip saying where the flag is set. No stored data changed — this is naming and help text only.

## [1.4.0] — 2026-09-05

### Changed
- **People, instruments and projects are retired or archived instead of deleted.** Deleting them destroyed historical fact: who actually attended a booking, which instrument a session actually ran on, who was PI on a project, and the billing behind a cost snapshot. None of that should disappear because someone leaves the facility or a scope is decommissioned. The delete actions are now **Retire** (people, instruments) and **Archive** (projects), which keep every existing link exactly as it is and only take the record out of the day-to-day lists.
  - Retired and archived records are labelled **(Retired)** / **Archived** everywhere they appear — lists, project team and instrument cards, milestone assignees, booking badges, and XLSX/DOCX/PDF exports (the facility-wide export gains an explicit status column). The stored name is never modified; the suffix is added at display time, so historical records read back exactly as they were entered.
  - They stop being offered when assigning new work, but stay selected wherever they already are. This matters more than it sounds: saving a milestone or a booking rebuilds its assignees from what the form shows, so a hidden assignee would have been silently dropped on the next save. Retired records still render on the forms they already belong to.
  - Lists hide them by default behind a **Show retired / Show archived (N)** toggle that only appears when there are any. The dashboard's counters and overdue alerts now cover active projects only.
  - Both are reversible with **Restore**. Only a record that nothing references at all — a typo or duplicate, with no history to protect — still offers a permanent delete.
- **On a destructive confirmation, the red button is now Cancel, not Confirm.** Colour is what the eye lands on first, and on a dialog whose whole purpose is to prevent an accident, the safe way out deserves that attention rather than the irreversible choice. The destructive action stays plainly labelled — the buttons now read "Delete", "Retire" or "Archive" instead of a generic "Confirm" — but is styled quietly. Non-destructive confirmations keep the ordinary neutral-Cancel / primary-Confirm pairing.
- **Bookings are cancelled, not deleted.** A booking is an accounting record as much as a diary entry — it says the facility held instrument and staff time on a date, and what that was worth. Cancelling keeps the booking and its line items logged, and frees the instrument and staff time so the slot can be booked by someone else. Whether the charge still stands follows when it was cancelled:
  - cancelled **before** its start time — nothing was held, so the charge is dropped from Project Costs;
  - cancelled **after** its start time — the slot was held, so the charge stands. **Admin Mode** (which already gates every other billing decision in this app) offers a three-way choice to waive it instead; without Admin Mode the charge stands and the dialog says so.
  - Cancelled bookings are badged in the project's Meetings and Project Costs cards (waived charges struck through and excluded from the running total), struck through on the calendar, and carry a Status column in the XLSX exports plus an inline marker in DOCX/PDF. **Reinstate** puts one back, re-running the double-booking check first since it starts holding its slot again.
  - A booking with no attendees, line items or cost is an empty note and can still be deleted.

### Added
- `people.is_retired` / `retired_at`, `instruments.is_retired` / `retired_at`, `projects.is_archived` / `archived_at`, and `meetings.is_cancelled` / `cancelled_at` / `billing_retained`, with additive migrations so existing databases pick them up on load.

## [1.3.9] — 2026-09-04

### Fixed
- **A custom metadata field's Edit and Delete icons were invisible and impossible to click.** On a project's Metadata & Custom Fields card, both icons are bare `<span>`s, so none of the CSS rules that size the app's inline SVG icons (`.btn svg`, `.card-title svg`, …) applied to them. Unsized inside an inline span, each SVG collapsed to 0×0 — measured in a browser, the controls were 0px wide and a click at their position landed on the row behind them, so a custom field could never be edited or removed once saved. Both icons now have a real 22×22 hit area with a 14px glyph and a hover background, fitting the row's existing 48px action column. (This also made 1.3.8's new "Delete Field" confirmation reachable — it was previously behind an unclickable icon.)

## [1.3.8] — 2026-09-04

### Fixed
- **One-click deletes now ask first.** The trash icons for meetings/bookings (in a project's meeting list), milestones, custom key-value fields, and file links deleted immediately with no confirmation — a stray tap permanently removed the record (and, for a booking, its billing line items). All four now show the same danger-styled confirmation dialog every other delete in the app already used, naming the record about to be deleted.
- **Deleting a person now fully unlinks them.** Their meeting attendee and core-staff assignments are removed, the denormalized attendee display list on affected meetings is recomputed so it no longer shows the deleted name, and any project that had them as PI has its PI cleared (that reference carries no foreign key, so nothing else would ever have cleaned it up).
- **Booking cost breakdown no longer overstates discounts.** When a group discount plus a manual discount together exceeded 100%, the actual deduction was correctly capped at 100% of the instrument-time charge, but the two summary rows still displayed their uncapped amounts. The displayed rows are now scaled so they always sum to the real deduction.

### Changed
- **The Delete Project dialog now tells the truth about meetings.** It claimed the project's "meeting records" would be deleted; they never were — bookings are kept and become facility-wide (the schema unlinks them via `ON DELETE SET NULL`). The dialog now says milestones, files, and custom fields are deleted while meetings are kept as facility-wide bookings.
- **Delete paths clean up linked records explicitly.** Deleting a project, person, instrument, or booking now removes its dependent join-table rows directly instead of relying on SQLite cascades alone — a belt-and-suspenders guard, since sql.js's `export()` silently disables foreign-key enforcement as a side effect (the app reasserts it after every autosave, verified working, but explicit cleanup survives even if a future code path forgets to). Person and instrument delete dialogs now also warn that affected bookings keep their historical cost snapshots while losing the deleted line items.
- **Documentation refresh (docs-only, no app change).** Every screenshot in `docs/screenshots/` was re-captured: the whole set still showed the pre-1.3.7 stock palette. Added shots for the new confirmation dialogs, and rewrote the hosted release-notes page (`docs/index.html`) for 1.3.7–1.3.8 — its hero, highlight cards, and screenshot walkthrough are hand-maintained rather than generated from this changelog. The README gained a "Safe deletes" section covering the same ground.

## [1.3.7] — 2026-09-04

### Changed
- **Restyled color palette and motion tokens.** Moved off the stock Tailwind indigo/violet palette (shared with other apps built on the same starting template) onto a distinct neutral/violet "Facility Design Language" system, in both light and dark themes: backgrounds, borders, text, and status colors (success/warning/danger) all recolored, with WCAG-AA-verified contrast. The logo gradient and PWA theme colors (favicon, manifest, meta tag) moved to the same violet identity. Dark-mode primary buttons now use a dedicated dark-ink text color instead of white, fixing a contrast failure against the lighter dark-mode primary. Added shared motion tokens (`--dur-fast`, `--dur-move`, `--ease`) and retargeted existing transitions to them, plus a `prefers-reduced-motion` override. No layout, typography, or component structure changes.

## [1.3.6] — 2026-09-03

### Added
- **Interactive screenshot gallery.** `docs/gallery.html` — a full-size carousel of every screenshot with prev/next controls, a thumbnail rail, keyboard and swipe navigation, and a shareable link per shot. Lists `docs/screenshots/` live from GitHub so newly added screenshots need no code change. Linked from the README's Screenshots section.

### Changed
- **Group / Lab is now required before assigning Core Staff too, not just People.** The "Assign Core Staff" picker locks the same way the "Assign People" picker already did — no group picked yet blocks it with a "Choose Group/Lab First" hint — since every core-staff member also belongs to a facility group. Dropped the "(optional)" label off the Group / Lab field itself: it's never actually skippable, since it's either picked directly or auto-filled from the project's PI.

## [1.3.5] — 2026-09-03

### Added
- **Single-instrument booking precheck.** The first time an instrument is added to a booking, a prompt asks whether only that one is needed. Answering yes locks the "Assign Instruments" picker — no further instrument can be added — until that instrument is removed from the booking.

## [1.3.4] — 2026-09-03

### Changed
- **Group / Lab is now required before assigning people to a booking.** Clicking the "Assign People" dropdown while no Group/Lab is chosen shows a not-allowed cursor and a rounded hint box ("Choose Group/Lab First") next to it instead of opening the list. Already-assigned people stay on the booking regardless (removing them, or switching labs, is never blocked); picking a Group/Lab — directly, or auto-filled from a project's PI — unlocks the dropdown immediately.

## [1.3.3] — 2026-09-03

### Fixed
- **Browser tab and bookmarks bar showed a generic globe/sphere icon instead of the app logo.** The only favicon declared was an SVG (`favicon.svg`), and Chrome's bookmarks bar (along with some other browser surfaces) doesn't render SVG-only favicons, falling back to its default globe icon. Added PNG (`icons/icon-16.png`, `icons/icon-32.png`) and `.ico` fallbacks alongside the existing SVG, plus an `apple-touch-icon`, so every surface shows the real logo. The PWA manifest also now lists PNG icons (192/512) alongside the SVG.

## [1.3.2] — 2026-09-03

### Fixed
- **"Load Sample Data" broke on the second run, silently.** `seedSampleData()` re-inserted the billing rates and the Bio-Photonics Lab group discount with a plain `INSERT`, but `clearAllData()` deliberately never clears `app_config`/`group_discounts` (they're facility settings, not sample data to wipe). Re-running it — including via the welcome screen's "Load Demo & Start Tour", which calls it on every click — hit a `UNIQUE constraint failed` that aborted the whole handler mid-flight: no toast, no dismissal, and (from the welcome screen) the tour never started, leaving it looking like the button just didn't work. Now uses the existing `DB.setConfig`/`DB.setGroupDiscount` upserts, so reseeding is safe to run any number of times.

## [1.3.1] — 2026-09-03

### Added
- **Group / Lab selector on bookings.** A new "Group / Lab" dropdown next to Project narrows the "Assign People" picker down to one lab — relief for facilities with everyone in one flat list — while already-selected people (e.g. a cross-lab collaborator) stay on the booking regardless of the filter. Picking a project auto-fills the Group from its PI's lab; it can also be set directly for a facility-wide booking.
- **The Group selector now drives the standing group discount**, offered automatically whenever a lab is chosen. In Admin Mode, a **Revoke**/**Apply** control on the discount line lets you turn it off for this booking — asking whether to remove it **just for this booking** or **for every future booking under that lab too** (the latter updates the lab's standing rate in Settings, same as editing it there directly). Re-applying restores the rate with no prompt.
- Bookings now store which Group/Lab they were made under (`group_org`), so reopening one restores its exact filter and discount state rather than re-deriving it live.

### Fixed
- No functional bug in the cost breakdown itself — a documentation screenshot of it was cropped mid-way through the summary. Re-captured showing the full Subtotal → Total breakdown.

## [1.3.0] — 2026-09-02

### Added
- **Timed instrument & core-staff bookings.** Bookings now carry an optional start/end time alongside the date. A new "Assign Core Staff" picker (people flagged as Core Staff, billable by the hour) sits alongside the existing attendee and instrument pickers.
- **Double-booking prevention.** Saving a booking is hard-blocked if any selected instrument or core-staff member already has an overlapping time window booked elsewhere the same day — the save is rejected with a message naming the clash, no override.
- **Instrument cost & billing unit.** Instruments gain a Cost field and a Unit (`time`, `unit`, `weight`, `other` — extensible like every other dropdown). Time-priced instruments bill by the booking's duration; other units bill by an amount typed into the booking.
- **Core-staff hourly rate & 1-hour billing floor.** People can be flagged as Core Staff with an hourly rate. Each assignee can be given a partial window within the booking (defaulting to the full booking); billable time is never less than 1 hour and always rounds up to the next whole hour.
- **Live Cost & Time Breakdown in the booking modal.** Every instrument/staff line, a standing per-lab group discount (auto-applied from the project's PI's lab) plus a manual admin-only override, both overhead percentages (stacked), and the resulting subtotal → before-tax → after-tax total are shown live and recomputed on every change.
- **Billing Rates & Admin Mode in Settings.** Facility-wide internal/external overhead %, tax %, and currency symbol now live in Settings. An unsecured local "Admin Mode" toggle (no accounts exist in this app) reveals the per-lab Group Discounts editor and the manual per-booking discount override.
- **Project Costs.** Each project page now lists every booking's stored cost snapshot (subtotal, before-tax, total) with a running project total.
- **Custom project statuses.** The project status list is now user-extensible via the same "+ Add New" vocabulary flow used elsewhere, seeded with a review → kickoff → billing workflow (Submitted for review, Under review, Kickoff scheduled, Invoiced, Paid, …) alongside the original statuses.
- **Cost data in exports.** Instrument cost/unit and staff rate now appear in the per-project XLSX/DOCX/PDF exports and the facility-wide export, which also gains a dedicated "Bookings & Costs" sheet.
- Calendar bookings now show and sort by start time.

## [1.2.8] — 2026-09-02

### Added
- **Email Attendees** on a meeting/booking — opens a modal listing the attendee emails, subject, and body (date, notes, action items), each with its own copy button, plus an "Open Email App" button that launches a blank `mailto:` compose window to paste them into. Available on each meeting in a project's Meetings & Syncs card, and in the Edit Booking modal footer (for facility-wide bookings with no card row of their own).

### Fixed
- **Seed/demo data** — the sample meetings only ever set the denormalized `attendees` display text, never the actual `meeting_people` link rows, so any real per-attendee feature (like Email Attendees) saw "no attendees" on demo data despite names being shown. Meetings now get the same join-table rows the seed data already gives milestones.

## [1.2.4] — 2026-08-30

### Added
- **Release Notes button** in the sidebar — opens the hosted release-notes page (`/docs/`).

### Changed
- The release-notes page now renders the **full changelog inline as HTML** instead of linking to the raw Markdown file.

## [1.2.3] — 2026-08-30

### Added
- **The app is inert during the guided tour** — clicks, typing, and text selection on the page behind the tour are blocked so you can't accidentally change data or fill in a form while looking around. Only the tour bubble (Back / Skip / Next) responds; `Esc` exits the tour.

## [1.2.2] — 2026-08-30

### Added
- **Back button in the guided tour** — step backwards to revisit an earlier step (shown from step 2 onward).

## [1.2.1] — 2026-08-30

### Fixed
- **Guided tour targeting.** The walkthrough now spotlights stable, correct elements on every step: Project Details frames the project header (PI, code, timeline, status), Milestones frames the whole milestones card, Team frames the collaborators card, and Report Generation frames the export buttons — previously these landed on the wrong element or a row deep inside the page.
- **Tour scroll race.** Positioning now runs *after* an instant scroll settles instead of racing a smooth-scroll animation, so the spotlight is always on target even if you had scrolled the page before starting the tour. A passive scroll/resize listener keeps the spotlight glued to its element for the whole step.
- View steps route to the top of the page so the sticky title bar stays in view, and the highlight box is always clamped within the viewport.

## [1.2.0] — 2026-08-29

### Added
- **Booking modal — scalable people / instrument pickers.** People and Instruments are dropdowns instead of a full inventory of toggle chips. Picking one adds a removable badge (small `×` on the left) so you always see who / what is on the meeting; the dropdown shrinks as you pick. Person badges show the role on hover, instrument badges the modality.
- **"Register New Person"** in the booking modal is a vibrant mint-green button that opens the standard person form; each new person drops straight into the People picker and you can add several in a row.
- **Lab / Group and Department are proper dropdowns with "＋ Add New"** on the person forms — pick an existing value or register a new one via a quick modal, matching the app's other editable dropdowns.
- **Department** is its own field / column on a person (was crammed into "Lab / Group / Company" behind a comma). Shows as a separate tag in the People table and exports; seed data split accordingly.
- **Rich-text meeting notes** — bullet lists, **bold** (Ctrl/Cmd+B), *italic* (Ctrl/Cmd+I), preset font sizes (Small / Normal / Large / Huge), in the app's own font. Renders formatted in-app and in Word / PDF exports; Excel / CSV get plain text. Legacy plain-text notes still display.
- **Guided tour now walks every dialog** — the 19-step walkthrough opens each real modal (New Project, Add Milestone, Custom Field, Attach File, Register Person, Add Instrument, New Booking, Today's Agenda) so you see the actual forms, and glides between steps with a soft cross-fade instead of a hard cut.

### Changed
- **No more horizontal scrollbars** — wider max content width (1440px); tables use a fixed layout with wrapping cells and balanced columns; modal bodies and calendar day-cells clip overflow instead of scrolling.
- UI action labels follow the house rule: Capitalised Each Word.
- Nested modals close the topmost dialog on Cancel / Save, not the form underneath.
- The New Project dialog's inline "Register New Person" uses the same small, gender-neutral avatar and Lab / Group dropdown as the rest of the app.

### Removed
- The separate **Meeting Link** field — paste links into Notes instead. Existing saved links stay in the database and exports but are no longer shown in the UI.

## [1.1.3] — 2026-08-29

### Changed
- **Editable dropdowns** — picking "Other" now opens the same "+ Add New" prompt as the button next to the field (instead of saving the literal text "Other"), and "Other" always sorts last in the list, after every real term. Also added "Other" to Position / Role, which was missing it.

## [1.1.2] — 2026-08-29

### Fixed
- **Orphaned records on delete** — deleting a project, person, or instrument left its linked milestones, meetings, files, and team/instrument assignments behind in the database instead of cleaning them up, despite the UI implying otherwise. Root cause: sql.js's `db.export()` (called by every autosave) silently resets the database connection's `foreign_keys` enforcement to OFF as a side effect, so `ON DELETE CASCADE` stopped firing roughly 400ms after the very first save of a session. Now reasserted after every export — cascading deletes work for the life of the session, not just before the first autosave.

## [1.1.1] — 2026-08-29

### Added
- **Editable dropdowns** — Funding Source, Modality / Technique, Sample Type, Role on Project, and Position / Role are now `<select>`s with a "+ Add New" option that opens a small modal to add a facility-wide term (saved to the database, available everywhere immediately).
- **Interactive calendar** — click any day (past or future) to create a booking on that date; bookings can be assigned any combination of people, instruments, and an optional project (or left facility-wide, unassigned to any project); a compact Notes box plus a dedicated Meeting Link field (Zoom/Meet/Teams) that renders as a clickable link.
- Instrument "Location" is now its own field, separate from "Configuration Notes".

### Changed
- Files & Attachments links now render as a bold, rounded-rectangle button with a properly sized icon (matching the app's existing card style) instead of a plain underlined URL.

### Fixed
- Projects page Actions column (Edit / Open Details buttons) — a stray `stopPropagation()` was silently blocking every click in that column from reaching the app's event handler.

## [1.1.0] — 2026-08-28

### Added
- **Duplicate project** — clone an existing project as a starting template from its detail page. Copies details, team, assigned instruments, custom fields, and milestones (reset to pending, dates cleared). Meetings and files are not copied.
- **Facility-wide export** — "Export All" on the Projects page produces a single XLSX workbook with facility-wide sheets: Projects, Milestones, People, Instruments, and Meetings.
- **Keyboard shortcuts** — `Esc` closes the topmost modal; `/` focuses the current view's search box.
- **Copy project code** — one-click copy button next to a project's code on its detail page.
- **Version display** — the app version now shows in Settings → About.

## [1.0.0] — 2026-08-27

### Added
- **Tablet support (Android / iPad)** — the app no longer shows a blank page when storage is blocked; it renders a clear "Storage unavailable" screen with OS-tailored guidance and a "Continue anyway (temporary session)" option.
- **PWA** — `manifest.json` + service worker for home-screen install and offline use when served over https.
- **GitHub Pages hosting** — `.nojekyll` and relative paths so the app can be hosted as-is.
- **First-run device notice** — up-front explanation that data is per-device (no sync), plus an independent backup-folder setup prompt.

### Changed
- Boot is now fail-visible: startup errors render a diagnostic screen instead of a silent blank page.
- All `localStorage` access is routed through a safe wrapper that falls back to memory when storage is blocked.

### Fixed
- `confirmModal` removed the wrong DOM node, leaving the modal backdrop stuck after "Start Fresh".
- Tapping outside a modal now resolves its promise instead of hanging.
