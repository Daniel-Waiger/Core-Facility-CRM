# Core Facility Tracker

A portable, standalone web application tailored for microscopy, bioimaging, flow cytometry, and scientific image-analysis core facilities.

Track research projects from initiation to completion with full lifecycle tracking, milestone deliverables, equipment allocation, team management, consultation notes, and one-click report exports (XLSX, DOCX, and multi-page PDF).

---

📖 **New to the app?** Read the [User Manual](https://daniel-waiger.github.io/Core-Facility-CRM/docs/manual/) — a searchable, illustrated guide to every feature.

---

## How It Fits Together

Before the feature list, here is the shape of the whole app in one picture. A few things you set
up once — people, instruments, grants — feed the **projects** you track. Work is then recorded
against those projects as milestones, bookings and service entries. Everything you record is read
back by the dashboard, the calendar, the reports and the exports.

```mermaid
flowchart TB

  subgraph REG["Set up occasionally — your facility's building blocks"]
    direction LR
    PEOPLE["People &amp; Labs<br/>researchers, PIs, and<br/>facility staff with their rates"]
    INSTR["Instruments<br/>rates and booking rules"]
    GRANTS["Grants<br/>funding sources"]
  end

  PROJ["Projects<br/>what you are actually tracking:<br/>status, PI, grant, timeline"]

  subgraph WORK["Recorded as the work happens"]
    direction LR
    MS["Milestones<br/>deliverables and progress"]
    BOOK["Bookings &amp; Sessions<br/>who attended, which instruments,<br/>which staff, what it cost"]
    SERV["Service Entries<br/>billable work with no<br/>instrument slot"]
    OUT["Research Outputs<br/>publications, datasets"]
  end

  subgraph PRICING["Billing settings — these decide what a booking costs"]
    direction LR
    TIER["Pricing tiers<br/>an overhead % per lab"]
    RATES["Per-tier instrument rates"]
    DISC["Standing lab discounts"]
    CAT["Category rules<br/>what % of staff time bills"]
    VAT["VAT"]
  end

  DASH["Dashboard<br/>what needs attention now"]
  CAL["Calendar<br/>month, week, per-instrument timeline"]
  REP["Reports &amp; Utilization<br/>hours, revenue, consults, funnel"]
  EXP["Exports<br/>XLSX, DOCX, PDF"]

  PEOPLE -->|"PI and project team"| PROJ
  GRANTS -->|"funds"| PROJ
  INSTR -->|"expected to be used"| PROJ

  PROJ --> MS
  PROJ --> OUT
  PROJ -.->|"optional — a booking can be<br/>facility-wide instead"| BOOK
  PROJ -.->|"optional"| SERV

  PEOPLE -->|"attendees, plus the staff whose time is billed"| BOOK
  INSTR -->|"the instruments booked"| BOOK
  GRANTS -->|"charged to"| BOOK
  GRANTS --> SERV
  PEOPLE --> MS
  INSTR --> MS

  PRICING ==>|"worked out when you save,<br/>then frozen onto the booking"| BOOK

  MS --> CAL
  BOOK --> CAL
  PROJ --> DASH
  MS --> DASH
  BOOK --> DASH
  PROJ --> REP
  MS --> REP
  BOOK --> REP
  SERV --> REP
  OUT --> REP
  REP --> EXP
  PROJ -->|"per-project report"| EXP
```

**Reading the picture**

- **A booking does not have to belong to a project.** Open days, method development, a walk-in
  user — a session can be facility-wide, and the reports label it that way rather than dropping it.
  The same is true of a service entry.
- **The price is worked out once and then frozen.** The billing settings on the right decide what a
  booking costs *at the moment you save it*, and the resulting figures are stored on the booking
  itself. Changing a tier or a rate next month never silently reprices work you already did.
- **Service entries are billed exactly as you type them** — quantity × rate. Tiers, lab discounts,
  overhead and VAT do not apply to them; bookings are the only thing the billing settings reprice.
- **The reports and the exports do not do their own arithmetic.** Both read the same figures from
  the same place, so a number you exported and a number you read off the screen cannot disagree.
- **None of this is on a server.** Every box above is stored in one real database that lives inside
  your browser, on that device. There are no accounts and nothing is uploaded unless you turn on the
  optional [Device Sync](#device-sync). Without it, moving to another device is a deliberate backup
  file you export and restore — see [Data Safety & Privacy](#data-safety--privacy).
- **Nothing is deleted while it still carries history.** People and instruments retire, projects
  archive, bookings cancel. They stay on every record they already belong to and simply stop
  appearing when you assign new work.

---

## Key Features

- **Zero-Install & Zero-Server:** Runs on PC, Mac, Linux, Android, and iPad in modern web browsers (Chrome, Edge, Firefox, Safari). No Node.js, Python, or account required. On desktop you can open `index.html` directly; **on tablets you need to open it from a web address for saving to work** — see [Running on Tablets](#running-on-tablets-android--ipad).
- **Installable:** Served over `https`, it can be added to your home screen and opens like any other app — including offline, with no connection. (This is what a "progressive web app", or PWA, means.)
- **Optional: Ask an AI Assistant (Claude Desktop, through MCP):** A small extension for Claude Desktop (an MCP server, see [AI Assistant Connection](#ai-assistant-connection-mcp-server) below) lets you ask an assistant about your bookings, projects and instruments in plain words, and have it propose changes that only happen when you press **Allow** in the app. By default it works like a person without Admin Mode; a second switch, **Let the Assistant Request Admin Changes**, lets it also *ask* for changes that need Admin Mode, only while Admin Mode is on, and each still waits for your **Allow**. It runs only on your computer, and is off until you switch it on in Settings. The Assistant Connection card needs Admin Mode, like every other Settings card: you need Admin Mode to turn the connection on, to save the port or the code, and to make, show or copy the code, and never to turn it off. People's email addresses, mobile numbers, Work IDs, ORCID iDs and Other IDs are hidden from it unless you allow them (see below). Read what it does and does not do, and how to set it up, in the manual chapter [Using an AI Assistant](https://daniel-waiger.github.io/Core-Facility-CRM/docs/manual/ai-assistant.html); the extension file is [`connector/dist/core-facility-connector.mcpb`](connector/dist/core-facility-connector.mcpb). Whatever the assistant reads goes to the company that runs it, so ask only about records you are comfortable sharing.
- **What the Assistant Can See:** Whatever the assistant reads goes to the company that runs it, so a person's email address, mobile number, Work ID, ORCID iD and Other ID are **hidden from it by default**: it sees `[hidden]` where one would be, cannot search by them, and sees `[hidden]` wherever a note, message or question quotes one that is on record, whether the person has it now or had it before an edit (in the spellings people actually write; not in a disguise such as "dana (at) x.org"). While they are hidden its answers are short by design: nothing it types is repeated back (except the dates, times and record numbers it sent, on their own), a refusal is one fixed sentence, and a change says only that it was done and returns numbers, dates, times and ids (you see the full wording in the app, and turning the switch on restores full answers), so a guess cannot be checked by a search or an error message; only a change you approve that writes the guess and is then read back, or a lab, list term or custom field name that itself holds a contact detail, can. An ID that is an ordinary word is hidden wherever the word appears, so avoid those. You still see everything in the app and in the approval dialog. A switch on the Assistant Connection card, **Let the Assistant See Contact Details**, allows them; turning it on needs Admin Mode and a confirmation, and turning it off needs neither. Names, labs, notes, projects, bookings, costs and staff hourly rates are visible to the assistant either way.
- **Optional: Device Sync (through a folder, or your own Google Drive):** Keeps the same data on one person's devices, a PC and a tablet for example. By default each device writes a copy, scrambled with a passphrase only you know, into a folder you pick, and your own file-sync program (Google Drive for desktop, a sync app on a tablet, OneDrive, Dropbox) carries it between devices: the app contacts no one and needs no registration. For advanced use it can talk to Google Drive directly with your own Google Client ID. It is off until you set it up, it needs Admin Mode, and it is not for several people editing at the same time: if two devices both changed the data while apart, the app asks which to keep. **This first version has not yet been tried with a real Google account, with Google Drive for desktop or on a real tablet.** See [Device Sync](#device-sync) below.
- **A Real Database, Inside the Browser:** Your data lives in a real database that runs in the browser itself and is saved into the browser's own storage as you work — no server holds it, and nothing is uploaded anywhere unless you set up Device Sync.
- **Welcome & Onboarding Experience:**
  - **Demo Sandbox & Walkthrough:** Opens a realistic bioimaging facility dataset (Multiphoton, STED, Lightsheet, etc.), with an interactive step-by-step tour, in its own separate browser tab — kept in its own storage, so it can never touch your real records.
  - **Start Fresh (Empty Workspace):** One click sets up a clean, empty database, ready for your own records.
- **Everything You Track (add it, find it, change it):**
  - **Projects:** Title, unique project code generation (`PRJ-YYMM-###`), status lifecycle (`Initiated` → `Active` → `On-hold` → `Completed` → `Archived`), priority, funding sources, modality/techniques, sample types, risk flags, timelines, tags, and notes. Includes inline researcher/PI registration.
  - **Milestones:** Deliverables with due dates, notes, assigned staff and collaborators, assigned instruments, and a status you advance with one click (`pending` → `in-progress` → `done`). The project's overall progress is worked out from them.
  - **Team & Lab Registry:** Principal Investigators, lab members, postdoctoral fellows, students, and core technicians with Lab/Group/Company affiliations.
  - **Core Instruments:** Microscopes, cytometers, workstations, and equipment tracking with operational status (`Available`, `In-use`, `Maintenance`, `Down`). This status does not hard-block bookings — an instrument marked `Down` or `Maintenance` can still be booked — but booking one now warns you and asks for confirmation first, so it's a speed bump rather than a silent gap.
  - **Meetings, Bookings & Consultations:** Consultation notes, known attendee tagging with lab affiliations, inline attendee registration, discussion summaries, and next step action items. Each entry can carry a **Category** (sync, consult, training, assisted session — extensible), which is what lets the reports count consults and split facility hours by activity; it is optional: untagged entries get an explicit "(uncategorized)" slice in the activity mix, and simply aren't consults, so they never enter the consult counts.
  - **Research Outputs:** Publications, acknowledgements, datasets and other outputs logged against a project — the far end of the consult-to-output funnel, and their own sheet in the exports.
  - **Custom Fields:** Add your own named fields to a project for whatever this facility needs to record — ethics protocol IDs, internal billing codes, a laser wavelength.
  - **Attachments & Links:** Local file storage (embedded safely in IndexedDB) and network/cloud link management.
- **Calendar — Month, Week and Timeline:** A month grid of milestone deadlines and bookings, an hourly **Week** grid (with an all-day lane for milestones and untimed bookings), and a per-instrument **Timeline** with one lane per instrument across the week. Month and Week share one query and one event-chip renderer, so they can't caption the same day differently; Timeline is per-instrument by nature, so its lanes show only bookings that have an instrument attached, and no milestones. Clicking an empty **hour slot** in Week or Timeline starts a booking pre-filled with that date and hour — plus, in Timeline, that lane's instrument (skipped for a retired instrument, which still shows its history but takes no new work); clicking a month cell or an all-day lane pre-fills the date only.
- **Scheduling With Guardrails:** Bookings are conflict-checked **as you type** and hard-blocked at save by the very same rule set, so the advisory can never drift from the gate. Each instrument can carry an optional minimum/maximum session duration, a minimum gap between bookings, and a minimum advance notice (0 = unconstrained). **Recurring bookings** repeat every N weeks until a date (capped at 52 occurrences), with every occurrence conflict-checked up front so the save is all-or-nothing — the as-you-type advisory only reads the first one. A cancelled booking releases its slot; reinstating one re-checks that slot for conflicts before it starts holding it again, waiving only the advance-notice rule, which a slot booked long ago can no longer satisfy.
- **Collapsible Navigation & Adaptive Theme:** Compact icon-only sidebar mode and smart next-theme switcher (`🌙 Dark Mode` / `☀️ Light Mode`).
- **Search & Live Filtering:** Search by project title, code, PI name, modality, funding, sample type, or tags.
- **Billing, Rates, Grants & Service Entries:**
  - **Pricing tiers:** named overhead tiers (e.g. Internal / Academia / Industry) assigned per lab/group, with optional per-instrument rate overrides. The tier and percent resolved at save are **snapshotted onto the booking**, so a later rate change never silently reprices past work.
  - **Per-category staff billing:** each booking category sets what percent of a Facility Staff member's normal rate it bills — a consult can bill **0%** while the staff member stays properly assigned to the session — and whether that category requires a staff assignee before it can be saved.
  - **Grants:** name, number, note and an allowed-users list; pickable on projects and bookings, shown by name *or* by number facility-wide via one Settings toggle, and carried into Project Costs and the project and facility-wide exports for reconciliation (on the Reports workbook it rides along on the Service Entries sheet).
  - **Standalone service entries:** technician time, sample prep or per-unit items billed outside any booking (quantity × rate into a frozen cost snapshot), counted into Project Costs, the reports and the exports alongside bookings.
  - **Configurable cancellation rules:** whether a before-start or an after-start cancellation's charge still counts toward Project Costs is a per-facility setting, defaulting to the app's original behaviour (before = dropped, after = kept); changing it needs Admin Mode.
- **Reports & Utilization:** A date-ranged reporting screen answering the questions a facility actually gets asked — instrument hours and revenue, facility-staff time per instrument, spend per project and per lab, consults per instrument and month, standalone service entries, an **instrument stewardship scorecard** grouped by supervising staff (bookings, hours, revenue, distinct and new users, projects served, facility-wide sessions, consults), **breadth** (how many labs and people you serve, and how many are new, with per-lab consult attribution behind an off-by-default toggle) and an **activity mix** splitting facility hours by whichever categories are tagged on bookings, plus a **consult-to-output funnel** with a conversion rate at every stage and two medians — time from project created to first booking, and from first booking to first research output. Two rules hold everywhere: booked hours exclude cancelled bookings (a cancellation releases the slot, so the instrument was never occupied), and money follows the Project Costs rule — a cancelled booking's charge counts only if it was retained. Staff time is reported both as hours actually worked and as hours billed, since billing rounds up to whole hours.
- **Charts, and a Custom Report Generator:** Utilization, funnel and activity-mix cards each carry an inline SVG chart (hand-drawn, no chart library, themed light/dark) that reads the exact same numbers as the table beneath it. A **Custom Report** builder lets you pick an entity, the columns you want and a date range, preview it live, and export precisely that — driven from the same aggregation code as the screen, so a figure you exported and a figure you read off a card can never disagree. (One entity, the row-level Bookings listing, exists only inside the custom builder — it has no card of its own.)
- **Multi-Format Report Export:**
  - **XLSX:** Three workbooks, all via SheetJS. Per project: Overview, Milestones, Team, Instruments, Meetings, Service Entries, Files, Research Outputs. Facility-wide ("Export All", and the copy the silent auto-backup drops beside the JSON): Projects, Milestones, People, Instruments, Meetings, Bookings & Costs, Service Entries, Research Outputs. The Reports screen has its own workbook — a **Notes** sheet first, carrying each table's caveats, then utilization, staff time, staff × instrument, projects & groups, stewardship, consults, service entries, breadth, activity mix and funnel, plus a Per-Lab Consults sheet when that opt-in toggle is on.
  - **DOCX:** Formatted Word document summary via `docx`.
  - **PDF:** Multi-page paginated report with headers, footers, and page numbers via `jsPDF`.
- **Single-File Backup & Recovery:** Export your entire facility database (including attached files) into a self-contained `.json` backup file and restore it on any machine anytime. An automatic backup also runs roughly once every 24 hours while the app is open (toggleable in Settings), so you're never relying solely on browser storage — in Chrome/Edge, point it at the app's folder once and it writes silently into a `backups/` subfolder there with no download prompts; otherwise it falls back to a normal file download.
- **Admin Mode Is the Permission Level:** A switch in the top bar of every screen (off by default). With it off you can make, edit, cancel and reinstate bookings and work inside an existing project — its details and status, milestones, team, instruments, custom fields, research outputs and files. Everything on the facility's side needs it on: people, instruments, training records, grants and service entries, creating / archiving / duplicating projects, every Settings change, restoring a backup and clearing data. Reports, exports and Export Backup stay open. There are no accounts, so it is a safeguard on one browser, not access control; an assistant connected to the app gets exactly a person-without-Admin-Mode's reach unless you switch on **Let the Assistant Request Admin Changes** (Settings, Assistant Connection, needs Admin Mode and a confirmation), and even then it only asks: every change waits for your **Allow**.
- **Modern SaaS Minimalist UI:** Hand-written CSS design system with Dark/Light theme switching, toast feedback, custom brand favicon, and guided onboarding tour.
- **Telling People Apart, Hidden Text, and One-Off Tags:** Every person needs at least one of five identifiers (email, mobile, Work ID, ORCID iD or Other ID), and the app asks before it creates a second record for someone who shares one. Characters that are not drawn on screen but can hide text are never stored: they become an underscore, the attempt is listed under **Security Flags** in Settings, and an assistant that sends them three times has its connection turned off. A new booking tag typed without Admin Mode stays on that booking (a **one-off tag**) instead of joining the facility's tag list.
- **Skip and Edit in the Assistant's Dialog (1.19.0):** the **Assistant Request** dialog has a **Skip** button (the assistant is told you skipped the suggestion as not relevant and should not ask again; it counts for nothing) and an **Edit** button that turns the simple details the assistant typed into boxes. **Check Changes** shows what your version would do, and **Allow** saves it as your own change (the history shows you made it). Lists and record numbers stay as the assistant sent them.
- **Lists You Can Extend, in One Place (1.18.0):** Settings has a **Lists** card with every list that had an **Add New** button in a form (project status, funding source, role on a project, modality, sample type, position, billed per, booking category, service unit and research output type): its terms, and a box with **Add Term**. It needs Admin Mode. The forms' **Add New** buttons and the assistant (which can ask, and every change waits for your **Allow**) use the same rule: an empty term, the word *Other* and a term the list already has are refused, and a built-in term you had hidden is shown again instead of added twice. The modality list now also starts with 3D printing – FDM, 3D printing – Resin, Image analysis, Micro-CT and Sample prep. Booking tags keep their own rule (a new tag without Admin Mode is a one-off tag).
- **History Is Never Destroyed:** People and instruments are **retired**, projects are **archived**, and bookings are **cancelled** — never deleted — so who attended a session, which instrument ran it, who was PI, and the billing behind every cost snapshot all survive. Retired and archived records are labelled wherever they appear, drop out of the pickers for new work, stay put on everything they already belong to, and can be restored at any time. A cancelled booking stays logged with its line items and frees its instrument slot; whether its charge still counts toward Project Costs depends on whether it had already started, with Admin Mode able to waive a late cancellation's charge. Only records nothing references at all can still be deleted outright.
- **A Change History, and Groundwork for Assistant Tools:** Every change to people, bookings, projects, milestones, instruments, training, grants, service entries, custom fields and research outputs is now recorded in a change history kept in the same database — when it happened, that it was made in the app, which action it was, and a one-line summary — with the newest 2,000 kept, and what was typed into a record wiped from the history if that record is later deleted for good. There is no screen for the history yet. Behind it, all of these rules now live in one place that every dialog goes through, so that the assistant connection makes changes under exactly the same rules as the dialogs, asking you first every time.

---

## Screenshots

<a href="https://daniel-waiger.github.io/Core-Facility-CRM/docs/gallery.html">
  <img src="docs/screenshots/02-dashboard.png" width="720" alt="Open the full screenshot gallery — an interactive carousel of every screen">
</a>

**▶ [Browse every screen in the interactive gallery](https://daniel-waiger.github.io/Core-Facility-CRM/docs/gallery.html)** — a full-size carousel with arrow-key navigation, thumbnails, and a shareable link per shot. It lists `docs/screenshots/` live from this repository, so it always shows the current set, including shots not reproduced below.

A selection follows.

**Onboarding & first run**

<img src="docs/screenshots/01-onboarding.png" width="720" alt="Welcome dialog">

*Figure 1 — The startup dialog offers a demo sandbox with a guided walkthrough, or a clean empty workspace.*

**Dashboard, theming & layout**

<img src="docs/screenshots/02-dashboard.png" width="720" alt="Dashboard overview">

*Figure 2 — Facility Dashboard: at-a-glance KPI counters (total/active projects, overdue milestones, completed) plus upcoming and overdue milestone feeds.*

<img src="docs/screenshots/02b-sidebar-collapsed.png" width="720" alt="Collapsed icon-only sidebar">

*Figure 3 — The sidebar collapses to an icon-only rail to maximize working canvas width.*

<img src="docs/screenshots/02c-light-theme.png" width="720" alt="Light theme">

*Figure 4 — One-click Dark/Light theme switching across the entire UI.*

**Projects registry**

<img src="docs/screenshots/03-projects-registry.png" width="720" alt="Projects registry with search and filters">

*Figure 5 — Projects Registry with live search and filtering by modality, lifecycle status, and priority.*

**Project detail**

<img src="docs/screenshots/04-project-header.png" width="720" alt="Project header with status lifecycle and export actions">

*Figure 6 — Project header: unique project code, PI, timeline, priority/status badges, one-click lifecycle stage buttons, and inline XLSX/DOCX/PDF export/delete actions.*

<img src="docs/screenshots/06-metadata-tags.png" width="420" alt="Metadata and custom fields"> <img src="docs/screenshots/07-team-collaborators.png" width="420" alt="Team and collaborators">

*Figure 7 — Left: funding, modality, sample type, tags, and extensible custom key-value metadata (e.g. laser wavelength, biosafety level, grant account). Right: team & collaborator roster with roles and inline contact info.*

<img src="docs/screenshots/08-assigned-instruments.png" width="720" alt="Assigned instruments">

*Figure 8 — Instruments assigned to a project, with live operational status badges.*

<img src="docs/screenshots/09-milestones.png" width="720" alt="Milestones and deliverables timeline">

*Figure 9 — Milestones & Deliverables timeline: due dates, status (done/in-progress/pending/overdue), and assigned owners/instruments per deliverable. Clicking a status node cycles its state.*

<img src="docs/screenshots/10-meetings.png" width="720" alt="Meetings and consultation notes">

*Figure 10 — Consultation meeting notes with attendee tagging and next-step action items.*

**People, instruments & scheduling**

<img src="docs/screenshots/11-people-labs.png" width="720" alt="People, labs and researchers directory">

*Figure 11 — People, Labs & Researchers directory: PIs, postdocs, students, and core staff with lab/organization affiliations and active project counts.*

<img src="docs/screenshots/12-instruments.png" width="720" alt="Core instruments inventory">

*Figure 12 — Core Instruments inventory with operational status (Available, In-use, Maintenance, Down) and imaging modality.*

<img src="docs/screenshots/13-calendar.png" width="720" alt="Derived monthly calendar">

*Figure 13 — The calendar's month view, combining milestone deadlines and scheduled bookings. A Week (hourly grid) and a per-instrument Timeline view sit behind the same Month/Week/Timeline toggle.*

**Settings & data portability**

<img src="docs/screenshots/14-settings.png" width="720" alt="Settings and backup preferences">

*Figure 14 — Settings: single-file JSON backup/restore, a link to the demo sandbox, and startup preferences — all data stays local to the browser's own storage.*

**Billing & cost tracking**

<img src="docs/screenshots/35-booking-group-required-lock.png" width="420" alt="Booking dialog with the people and core-staff pickers locked until a Group/Lab is chosen">

*Figure 15 — A booking starts with its Group / Lab. Until one is picked (directly, or auto-filled from the project's PI), the "Assign People" and "Assign Facility Staff" dropdowns stay locked with a "Choose Group/Lab First" hint — and the cost breakdown has no lab rate to bill against yet.*

<img src="docs/screenshots/34-booking-group-discount-revoke.png" width="420" alt="Booking dialog showing the live cost breakdown with an applied group discount and its Revoke control">

*Figure 16 — With a lab chosen, its standing discount is applied automatically and the Cost & Time Breakdown recomputes live: instrument time, group discount (with an admin-only **Revoke** control), stacked overhead, tax, and total.*

<img src="docs/screenshots/36-project-costs-running-total.png" width="720" alt="Project Costs card listing each booking's subtotal, before-tax amount and total with a running project total">

*Figure 17 — Project Costs: every booking's saved cost snapshot (subtotal → before tax → total) with a running total for the project.*

**Retiring, archiving & safe deletes**

<img src="docs/screenshots/42-retire-person.png" width="520" alt="Retire Person dialog listing every project, milestone and booking the person appears on and promising those records are kept">

*Figure 18 — People are retired, not deleted. The dialog counts up exactly where they appear — project teams, milestones, bookings they attended, bookings they were billable staff on — and every one of those records is kept untouched. Retiring only labels them "(Retired)" and stops them being offered for new work. It can be undone.*

<img src="docs/screenshots/41-archive-project.png" width="520" alt="Archive Project dialog listing the team, instruments, milestones, bookings and billing that are preserved">

*Figure 19 — Projects are archived, not deleted. A project is the thread tying together who worked on it, which instruments ran, and what was charged — so archiving keeps the title, team, instruments, milestones, files, custom fields and every booking with its cost snapshot, and names the billing total it is preserving. It only leaves the active registry.*

<img src="docs/screenshots/44-people-retired.png" width="720" alt="People directory showing a retired person badged Retired, revealed by the Show retired toggle">

*Figure 20 — Retired and archived records are hidden from day-to-day lists behind a "Show retired / Show archived" toggle that appears only when there are any — then shown badged, muted, and offering **Restore**. They remain visible wherever they are part of a historical record: a booking still lists the retired staff member who ran it.*

<img src="docs/screenshots/38-delete-milestone-confirm.png" width="520" alt="Delete Milestone confirmation with a red Cancel button and a quietly styled Delete button">

*Figure 21 — On a destructive confirmation the red button is **Cancel**, not the destructive one. Colour is what the eye lands on first, and on a dialog that exists to prevent an accident, the safe way out is what deserves that attention. The destructive button stays plainly labelled ("Delete", "Retire", "Archive") but is styled quietly.*

<img src="docs/screenshots/37-cancel-booking-admin.png" width="520" alt="Three-way cancellation dialog offering Keep Booking, Cancel and Waive Charge, or Cancel and Keep Charge">

*Figure 22 — Bookings are cancelled, not deleted: the session stays logged with its line items and its instrument slot is freed for someone else. Whether the charge still counts toward Project Costs follows from when it was cancelled — by default dropped if it never started and kept if the slot was held, and each facility can set those two cases independently in Settings. For a late cancellation, Admin Mode offers this three-way choice to waive it instead.*

<img src="docs/screenshots/47-booking-cancelled-costs.png" width="720" alt="Project Costs card showing a cancelled booking badged as charged and still counted in the running total">

*Figure 23 — Project Costs after a late cancellation where the charge was kept: the row is badged, and the running total still reflects it. A waived charge instead shows struck through and drops out of the total, so the figure always matches what is actually billed.*

---

## Booking a Session: Attendees vs. Facility Staff

A booking has two separate people fields, and they mean different things. Getting them the right
way round is what makes the billing and the reports come out right.

**Assign People** — the researchers the session is *for*: the PI, the student, whoever is bringing
the samples. They are recorded as attendees and are **never billed by the hour**. A booking starts
by picking its **Group / Lab**, and this picker is scoped to that group, because at institute scale
a dropdown listing every person in the building is unusable. So book under the group the *user*
belongs to — that is also what determines which standing lab discount applies to the session.

**Assign Facility Staff** — the core staff *running or supporting* the session. Their time is
billable: each one bills their own hourly rate, for their own window inside the booking (leave the
window blank and it bills the whole booking), with a 1-hour minimum, rounded up to whole hours.

### How the app knows who is facility staff

It doesn't infer it. A person appears in the **Assign Facility Staff** picker for exactly one
reason: the **Facility Staff** box is ticked on their own record (People & Labs → edit a person),
which is also where their hourly rate lives. Nothing else — not their Role, not their Lab/Group,
not their Department — has any effect on it.

That means you do **not** need a separate "STAFF" group to make staff assignable. Tick the box on
each core staff member once, and from then on they are available on every booking regardless of
which group the booking itself is under. On the People list, the **Facility Staff** column shows
who is flagged, and the **Facility staff only** filter shows just them.

Un-ticking the box takes someone out of the picker for *new* assignments but leaves every booking
they have already worked — and the billing line behind it — completely intact.

---

## AI Assistant Connection (MCP Server)

**What it is called, and where to find it**

| Part | Name | Where |
|---|---|---|
| The card in the app | **Assistant Connection** | **Settings** screen. Its switch is **Assistant Connection (this browser only)**. |
| The extension for Claude Desktop | **Core Facility Tracker Connector** | The file [`connector/dist/core-facility-connector.mcpb`](connector/dist/core-facility-connector.mcpb). Once installed, Claude Desktop lists it under **Settings → Desktop app → Extensions**. |

Setup steps: the manual chapter [Using an AI Assistant](https://daniel-waiger.github.io/Core-Facility-CRM/docs/manual/ai-assistant.html#set-up). To check it works, ask Claude Desktop: *"Is Core Facility Tracker connected?"*

The app comes with an optional **MCP server**. MCP (Model Context Protocol) is the open standard AI
assistant apps use to talk to other programs; an MCP server is the small program that gives an
assistant a set of tools. This one gives an assistant the tracker's own actions, so you can ask
"what is booked on the confocal next week?" or "book the lightsheet for Dana on Tuesday at 10" in
plain words.

**What it is**

- A helper program in the [`connector/`](connector/) folder, packaged as one extension file for
  Claude Desktop: [`connector/dist/core-facility-connector.mcpb`](connector/dist/core-facility-connector.mcpb).
  It is plain Node with nothing to install, and Claude Desktop already includes what it needs.
- It runs **only on your computer** and keeps no records. It passes each request to the tracker
  tab you have open in your browser, which applies the same rules as the app's own dialogs.
- It offers one tool for each lookup and change the assistant may ask for: looking up and changing people, bookings,
  projects, milestones, instruments, training records, grants, service entries, custom fields and
  research outputs; general lookups for today's date and time, the values each field accepts (such
  as statuses and labs) and the history of recent changes; plus `connector_status`, which says
  whether the app is connected.

**What it will and will not do**

- **Lookups and trial runs answer at once.** The assistant can read records and try a change
  without making it.
- **Every real change waits for you.** It opens an **Assistant Request** dialog in the app showing
  what will be stored, and nothing happens until you press **Allow**. No setting skips this.
- **It has no Admin Mode unless you let it ask, and only while Admin Mode is on in the app.** See **Let the Assistant Request Admin Changes**
  under Key Features. Settings, backups, clearing data and project files are always out of reach.
- **Contact details are hidden from it by default** (email, mobile, Work ID, ORCID iD, Other ID).
- **The Assistant Connection card is gated.** Turning the connection on, saving its port and code, and
  making, showing or copying the code need Admin Mode. Turning it off, hiding the code again and **Deny and
  Turn Off** never do. A connection that is on keeps working when you switch Admin Mode off.
- **Text a person pastes is judged more gently than text the assistant sends.** In a dialog, ordinary direction
  marks stay and are not flagged. The assistant's text keeps the strict rule.
- **What the assistant reads leaves your computer:** it goes to the company that runs the
  assistant. The app itself still sends nothing anywhere.

**Set it up (short version)**

1. Open the app from a web address (`https://…` or `http://localhost`), not as a file: the
   connection does not work from a file. Switch **Admin Mode** on (the switch in the top bar). Then
   **Settings → Assistant Connection → Generate Code → Copy**.
2. In Claude Desktop: **Settings → Desktop app → Manage** (next to Extensions) **→ Advanced
   settings → Install Extension**, pick the `.mcpb` file, and paste the code into **Pairing Code**.
   (Menu names come from Anthropic's published instructions and may differ in your version.)
3. Back in the app, check that **Helper Port** matches the extension's Port. Both default to
   47821. Press **Save Connection Settings**, then switch **Assistant Connection** on. If you
   change the code or the port later while the connection is on, press **Save Connection
   Settings** again. If the browser asks about devices on your local network, choose Allow.
   Keep the tab open while you use it.

The full steps, the status lines, troubleshooting and an honest list of what has not been tested
are in the manual chapter
[Using an AI Assistant](https://daniel-waiger.github.io/Core-Facility-CRM/docs/manual/ai-assistant.html).

**Other MCP apps**

The helper speaks standard MCP over standard input and output, so an app other than Claude Desktop
that can start a local MCP server should be able to use it. **This has not been tested**; only the
helper and the app working together were. Outside Claude Desktop you need Node 18 or newer
installed, and the app opened from a web address as above. The usual configuration looks like this
(the pairing code must be at least 20 characters, and both it and the port must match the app's
Settings):

```json
{
  "mcpServers": {
    "core-facility-tracker": {
      "command": "node",
      "args": ["/path/to/Core-Facility-CRM/connector/server.js"],
      "env": { "CFT_PAIRING_CODE": "the-code-from-the-app", "CFT_PORT": "47821" }
    }
  }
}
```

If `CFT_PAIRING_CODE` is left out, the helper makes its own 24-character code on first start and
keeps it in `~/.core-facility-connector/pairing-code`; enter that code in the **Pairing Code** box
on the **Assistant Connection** card in Settings instead.

How the helper and the tab prove themselves to each other, the tool list and the time limits are
described for developers in [`connector/README.md`](connector/README.md).

---

**Optional and advanced: use it from claude.ai through ngrok**

`node connector/server.js --remote` (started for you by `connector/remote/start-remote.ps1` on Windows) also opens an MCP
address for claude.ai, reached through an ngrok tunnel. It is protected by a long secret key, changes still wait for your
**Allow** at the PC, and the PC must stay on with the app open. Steps in claude.ai (names **unverified**, they may differ):

1. Run `start-remote.ps1` once to make `connector/remote/.env`, fill in the pairing code and your ngrok domain, run it again.
2. In claude.ai open **Customize > Connectors > Add custom connector**.
3. URL: `https://<your ngrok domain>/mcp`.
4. Request header `Authorization` with the value `Bearer <key>` (`start-remote.ps1 -CopyKey` copies the key). Unverified: whether claude.ai accepts this header name.

Unverified too: how long claude.ai waits for a tool result, and ngrok's free-plan browser warning page. Full details and the
security model: [`connector/README.md`](connector/README.md#remote-use-from-claudeai-advanced).

## Device Sync

**What it is**

Device Sync keeps the same data on the devices of one person, for example a PC in the office and a
tablet in the lab. Each device keeps its own full copy and works without a connection. There are
two ways, chosen on the **Device Sync** card in Settings:

- **Use a Folder (the default, recommended).** Each device writes a scrambled copy of the whole
  database into an ordinary folder that you pick on that device, and reads the other devices'
  copies from it. Your own file-sync program carries the folder between devices: on a PC, put the
  folder inside your Google Drive folder (Google Drive for desktop); on an Android tablet, pick a
  Google Drive folder in Chrome's folder window if it offers one (not yet confirmed on a real
  tablet), or a folder on the tablet that a sync app (FolderSync, Autosync) keeps in step with
  Drive. OneDrive, Dropbox, Syncthing or a USB stick work the same way. The app makes no network
  request on this route and needs **no Client ID, no account and no registration**. It needs Chrome
  or Edge (a browser that can use a folder).
- **Use Google Drive Directly (advanced).** The app talks to a hidden folder of your Google Drive
  itself. This needs **your own Google Client ID** from Google Cloud Console, and its use counts
  against your own Google project: the app never ships a Client ID of its own.

It is **optional and off until you set it up**. Until then the app never contacts anything, and no
folder window opens without your click. It is not available in the demo sandbox.

**Where the data goes, and who can read it**

- To the folder you picked (and on through your file-sync program to its cloud), or, for Google
  Drive directly, to a hidden folder of your Google Drive that only this app can use. The app only
  touches its own files in the folder (`snap-…`, `key-…` and `file-…`, and removes a leftover of
  its own writing, `cft-part-…`, once it is a day old).
- The data is scrambled on the device with a passphrase before it is written. The cloud can see
  how many files there are, how big they are and when they change, but cannot read them.
- The passphrase is typed once on each device and is never sent. **Nobody can recover it.**
- Check your institution's rules on where personal data may be stored before you turn it on.

**Before you start**

- Switch **Admin Mode** on (setting up, joining and answering a conflict need it).
- The folder way: Chrome or Edge, and a file-sync program that keeps one folder the same on every
  device. Set the folder up on each device before you set up Device Sync there.
- Google Drive directly: open the app from its web address, not as a file; a Google account, and
  your own **Google Client ID** (a public name for the app that Google ties to the address you open
  it from). The manual chapter has the steps.

**The limits, in one line each**

- **For one person's devices, not for several people editing at once.** The app does not combine
  the changes of two devices. If both changed the data while apart, it asks which data to keep, and
  the side you do not keep is replaced (using the other device's data first makes a backup file and
  asks you to check that you have it before anything is replaced).
- **Not yet tried with a real Google account, with Google Drive for desktop or on a real tablet.**
  Both ways were tested against stand-ins. Keep exporting backups.
- **The folder way waits for a still folder.** Another program brings the other devices' files, late
  or in pieces, so the app asks you nothing until the folder has stayed the same for 10 minutes
  (the indicator says **Waiting for Files**); a copy that arrives whole is received at once.
- **One click to reconnect** (**Reconnect to Sync**): for the folder, usually after the browser was
  closed (the browser asks again for permission); for Google Drive directly, about once an hour and
  in each new tab. Nothing is lost meanwhile.
- **Clear All Data does not reach the other devices** (it turns Device Sync off on that device
  first); **Restore Backup does**, and says so.
- Admin Mode, the theme, the assistant connection and the automatic backup folder stay separate on
  each device.

The steps, the indicator and status lines, what to do when the app asks which data to keep, every
message, and the full list of limits are in the manual chapter
[Device Sync](https://daniel-waiger.github.io/Core-Facility-CRM/docs/manual/device-sync.html).
To set it up, go to [Set up the first device](https://daniel-waiger.github.io/Core-Facility-CRM/docs/manual/device-sync.html#set-up).

---

## Directory Structure

```text
Core-Facility-CRM/
├── index.html            # Application entry point
├── manifest.json         # PWA metadata (installable / home-screen icon)
├── sw.js                 # Service worker — offline app-shell cache (https only)
├── .nojekyll             # Tells GitHub Pages to serve all files verbatim
├── favicon.svg           # Brand logo favicon
├── css/
│   └── app.css           # Modern SaaS Minimalist design system
├── js/
│   ├── consts.js         # Shared vocabularies (modalities, statuses, priorities)
│   ├── db.js             # sql.js engine, schema, IndexedDB persistence, sample dataset & clear
│   ├── ui.js             # Toasts, dialogs, theme switcher, icons, interactive tour engine
│   ├── commands.js       # The rules of the app: every change is made by a named command, and every command follows the same rules
│   ├── commands-*.js     # The commands themselves, one file per area (people, bookings, projects, instruments,
│   │                     #   grants & service entries, outputs) plus read-only lookups
│   ├── bridge.js         # The app's half of the assistant connection (off until switched on in Settings)
│   ├── sync.js           # Device Sync's engine (optional; off until set up)
│   ├── sync-folder.js    # Device Sync through a folder your own file-sync program carries (the default)
│   ├── sync-gdrive.js    # Device Sync's connection to your own Google Drive (with your own Client ID)
│   ├── views.js          # Screen renderers (Dashboard, Projects, Detail, People, Instruments, Calendar, Settings)
│   ├── reports.js        # Reports & Utilization (utilization, staff time, project/lab spend, consults,
│   │                     #   service entries, stewardship, breadth, activity mix, funnel, charts, custom reports)
│   ├── exports.js        # Multi-page PDF, DOCX, and XLSX export engines
│   └── app.js            # Routing, startup welcome dialog, action dispatcher, and the dialogs (they call the commands)
├── libs/
│   ├── sql-asm.js        # SQLite engine compiled to JS (asm.js, file:// compatible)
│   ├── xlsx.full.min.js  # SheetJS spreadsheet export engine
│   ├── jspdf.umd.min.js  # Client-side PDF generation engine
│   └── docx.iife.js      # Client-side DOCX document generator
├── docs/
│   ├── index.html        # Hosted release-notes page (renders CHANGELOG.md live)
│   ├── gallery.html      # Screenshot carousel (lists docs/screenshots/ live from GitHub)
│   ├── manual/           # Hosted user manual (searchable, illustrated)
│   └── screenshots/      # README screenshots (not required to run the app)
├── connector/            # The MCP server: the Claude Desktop extension (plain Node, nothing to install) and the file built from it
│   └── dist/             # core-facility-connector.mcpb — the file you install in Claude Desktop
├── LICENSE               # MIT License
└── README.md             # Documentation
```

> **`index.html`, `manifest.json`, `sw.js`, `favicon.svg`, `css/`, `js/`, and `libs/` are the entire runtime app** — that's what needs to travel together (see [Sharing With Colleagues](#sharing-the-app-with-colleagues)). Everything else (`docs/`, `test/`, `LICENSE`, `README.md`) is documentation and tests only.

### Tests

There is no build step and nothing to install — Node 22's built-in test runner is the whole
harness, which keeps the app zero-install as designed.

```bash
TZ='Asia/Jerusalem' node --test 'test/unit/*.test.js'      # fast checks, no install
TZ='Asia/Jerusalem' node --test 'test/browser/*.spec.js'   # needs Playwright; skips without it
```

The fast checks cover the billing calculation, the date handling, the database rules, every rule
of every command, and whether every button is wired to something. The browser checks confirm
the demo sandbox cannot reach real records, that every screen still loads, and that each dialog
hands its command the right fields and shows what it answers. See [`test/README.md`](test/README.md) for what each
file guards — and for what they deliberately do not prove.

---

## Quick Start

### On a computer (Windows / Mac / Linux)

1. Download or clone this repository.
2. Double-click `index.html` to open it in your browser.
3. Choose **Open Demo Sandbox** to explore a separate practice copy of the app with sample data and a guided tour, or **Start Fresh** to begin with an empty database.
4. Click **"New Project"** in the sidebar to start tracking projects!

> If your browser blocks storage for local files, the app will tell you so on a **"Storage unavailable"** screen instead of showing a blank page — follow the on-screen steps, or run the local server below.

**Optional local server** (useful if double-clicking hits storage restrictions):

```bash
python -m http.server 8734
```

Then open <http://localhost:8734/index.html>.

---

## Running on Tablets (Android / iPad)

**Important:** tablets need the app opened from a **web address**, not a file.

Browsers only allow permanent saving (IndexedDB) in a "secure context" — an `https://` (or `localhost`) address. A page opened directly from a file (`file://`, e.g. tapping `index.html` in a file manager) is treated as untrusted, so mobile browsers block or wipe its storage. That is why copying the folder to a tablet and opening the file shows an error screen (and, before this was handled, a blank page).

### Recommended: open the hosted version

1. Host the app once (see [Hosting](#hosting-github-pages) below) — e.g. `https://<your-user>.github.io/Core-Facility-CRM/`.
2. Open that link on the tablet:
   - **Android:** open in **Chrome** → menu (⋮) → **Add to Home screen**.
   - **iPad / iPhone:** open in **Safari** → Share → **Add to Home Screen**.
3. Launch it from the new home-screen icon. It now saves normally on that device and works offline.
4. To see the same data on your PC and your tablet, use a backup file or the optional [Device Sync](#device-sync).

### If you open it as a file anyway

The app still opens, but you'll get a **"Storage unavailable"** screen explaining the situation, with a **"Continue Anyway (Temporary Session)"** option. In that mode a warning banner stays visible and **nothing is saved when you close the tab** — use **Settings → Export Backup** before closing if you want to keep anything.

---

## Hosting (GitHub Pages)

The app is plain static files with relative paths, so it can be hosted as-is — no build step.

1. Push this repository to GitHub.
2. On github.com: **Settings → Pages → Build and deployment → Deploy from a branch → `main` / `/ (root)`**.
3. Wait a minute, then open `https://<your-user>.github.io/<repo-name>/`.

The included `.nojekyll` file makes sure GitHub Pages serves every file verbatim.

### Optional: free custom domain (GitHub Student / Education Pack)

If you have an academic email address, you can claim a free domain for a year:

1. Apply at <https://education.github.com/pack> and verify your academic status.
2. Claim a domain offer from the pack (e.g. Namecheap `.me`, or name.com) on the registrar's site.
3. Add a file named `CNAME` at the repo root containing just your domain, e.g. `crm.yourname.me`.
4. At the registrar, point the domain at GitHub Pages:
   - **Subdomain** (e.g. `crm.yourname.me`) → a `CNAME` record to `<your-user>.github.io`
   - **Apex domain** (e.g. `yourname.me`) → `A` records to `185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153`
5. Back in **Settings → Pages**, wait for the domain to verify, then tick **Enforce HTTPS** (required for saving and offline install to work).

No code changes are needed — all asset paths are relative.

---

## Sharing the App with Colleagues

`index.html` on its own is **not** enough — it loads its stylesheet, scripts, and the database engine from the folders next to it (`css/`, `js/`, `libs/`), so the folders have to travel together.

**What to send:** the whole project folder (or a zip of it) containing at minimum:

```text
index.html
manifest.json
sw.js
favicon.svg
css/
js/
libs/
```

`LICENSE`, `README.md`, and `docs/` are documentation only and can be left out.

**How to share it:**

- **Share a hosted link** (see [Hosting](#hosting-github-pages)) — best option, and the only one that works properly on tablets.
- **Zip the folder** and send it directly — the recipient unzips it and opens `index.html` on a computer.
- **Share the GitHub repo** (clone or "Download ZIP") so everyone always gets the latest version.

No installation, server, or account is required. Note that **sharing the app is not sharing data** — each person's data is saved locally in their own browser, so colleagues won't see each other's projects unless they exchange a backup file (**Settings → Export Backup**). The optional [Device Sync](#device-sync) is for one person's own devices; it is not a way to share data between colleagues.

---

## Data Safety & Privacy

### Your data is per-device — syncing is optional and off by default

All project data, attachments, and metadata remain **100% local to your machine** unless you turn on [Device Sync](#device-sync). The app sends nothing to external cloud servers or third parties on its own. With Device Sync on, a scrambled copy goes into the folder you picked (which your own file-sync program carries on), or, for Google Drive directly, to a hidden folder in your own Google Drive, and nowhere else.

Please be clear on what this means in practice:

- Data lives in **one browser on one device**. Your tablet and your laptop each hold a **separate, independent database**, unless you set up Device Sync on both.
- **Hosting the app does not share data.** Two people opening the same hosted link each get their own private database — you will not see each other's projects.
- There is **no multi-user or live collaboration.** The app is designed for one person's devices. Device Sync keeps one person's devices in step; it does not let several people edit at once.
- Without Device Sync, the way to move data between devices or people is **Settings → Export Backup** → send/copy the `.json` file → **Restore from Backup** on the other device. With Device Sync, the other device fetches the newest copy by itself (see [Device Sync](#device-sync); this first version is not yet tried with a real Google account, so keep exporting backups).

The app states this up front on first run so it's never a surprise.

### Backups

Backups (including attachments) can be exported anytime via **Settings → Export Backup**, and an automatic dated backup runs roughly every 24 hours while the app is open as an additional safety net against browser storage being cleared — written silently into a `backups/` subfolder next to the app (Chrome/Edge, after a one-time folder selection), or downloaded normally otherwise.

### Using a cloud folder (Google Drive, Dropbox, OneDrive)

You can point backups at a cloud-synced folder, or drop exported backups there manually, as a convenience. **This is a manual backup, not sync** (the sync is the optional [Device Sync](#device-sync)) — know the trade-offs:

- **It's only as current as your last export.** The live database stays in browser storage; nothing updates the cloud file until a backup runs or you export one.
- **Editing on two devices will lose work.** If both devices have changes and you import a backup, whichever you import *last* overwrites the other device's edits entirely. There is no merge.
- **Backups with attachments can get large**, since uploaded files are embedded in the `.json`.
- **Privacy follows the cloud account.** A backup in a shared or synced folder is readable by anyone with access to that folder — treat it like any other sensitive research file.

> Putting the *app folder* itself in Drive does **not** sync your data — the database lives in browser storage, not in the folder. Only exported backup files carry data.

---

## License

This project is open source under the [MIT License](LICENSE).
