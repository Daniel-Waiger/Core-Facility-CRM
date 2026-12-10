# RULINGS — binding for every builder and verifier of the command layer

The four audit files in this folder describe what the code does TODAY (commit 8f71ff7). This file
says what the commands must do. Where the two differ, this file wins. Where this file is silent,
the command reproduces today's dialog behaviour and wording exactly.

Sources: the facility owner's decisions (marked OWNER) and the orchestrator's design (DESIGN). Rulings added in 1.15.0 (H1, D1, P10, B18) and 1.16.0 (A2) also mark DEFAULT: a choice the builder made where the owner's words left it open, listed so the owner can reverse it.

## 1. General

G1 (DESIGN). A command enforces everything the form prevents. If a picker hides a record, a select
    only offers certain values, or an input only accepts a certain shape, the command refuses the
    value a dialog user could never have submitted. Use the helpers in js/commands.js — do not
    re-implement them:
      h.need(table, id, label, field)            existence → code 'not-found'
      h.assignable / h.assignableOne             "not retired, or already on this record"; `staff: true`
                                                 also requires is_staff for a NEW assignment
      h.vocab(category, value, {field,label,current})   managed lists (DB.vocabList), "Other" never storable
      h.oneOf(value, list, {field,label,current,allowBlank})   fixed lists from CONST
      h.project(id, {field, current})            see G8
      h.distinctName(table, column, value, {label, exceptId, where, params})   see G9
      h.admin(message)                           see G10
G2 (DESIGN). No silent success. An id that does not exist is 'not-found'. A command that changed
    nothing because its target was missing must not report success.
G3 (DESIGN). Schema checks shape (types, `format: 'date'` = real calendar day YYYY-MM-DD,
    `format: 'time'` = zero-padded 24h HH:MM, integer ids, `uniqueItems` on id lists). Any rule the
    dialog words itself stays in the handler with the dialog's EXACT wording (e.g. 'Name required',
    not the schema's generic 'name is required') — so do not put `minLength`/`minimum` on a field
    whose refusal the dialog already words.
G4 (OWNER: tighten). Numbers: negative amounts, quantities, rates, costs are refused. A percent
    outside 0–100 is REFUSED, never clamped. Non-finite numbers cannot pass the schema.
G5 (DESIGN). Edits are patches: send the id and only the fields that change; the handler overlays
    them on the stored record and validates the whole result (see people.update). A LIST of ids,
    when sent, replaces the whole set — exactly as the dialog's picker does — and the description
    must say so in plain words. Omitted list = unchanged. An id removed from the list is removed
    from the record, retired or not (that is what clicking × does).
G6 (DESIGN). Every state change is its own command and is not a toggle: cancel on a cancelled
    record → refuse 'already-cancelled'; reinstate on an active one → 'not-cancelled'; retire on a
    retired one → 'already-retired'; restore on an active one → 'not-retired'; archive on an
    archived one → 'already-archived'; restore-project on a live one → 'not-archived'.
G7 (DESIGN). "Retire-or-delete" stays one command (`<domain>.retire`, `projects.archive`) whose two
    branches use DIFFERENT confirmation codes — 'delete' (danger: true) and 'retire'/'archive' — and
    which returns `data.outcome` ('deleted' | 'retired' | 'archived'). A caller holding only one
    code can never trigger the other branch. Keep the dialog's confirmation text verbatim.
    Every delete branch removes child rows explicitly (CLAUDE.md, "Cascading deletes").
G8 (OWNER). Archived projects: any command that adds NEW work to an archived project — a new
    booking, service entry, milestone, team member, instrument link, custom field or output, or
    MOVING an existing record onto an archived project — must call `h.project(projectId)` so the
    caller is asked first (code 'archived-project'). Editing a record that already belongs to that
    project passes `{ current: storedProjectId }` and is not asked. Changing an archived project's
    own fields/status, and duplicating one, do not ask.
G9 (OWNER: tighten). Duplicate names ask first (code 'duplicate-name', via h.distinctName): people
    (name), instruments (name), grants (name), projects (title), and a custom-field key within one
    project. On create always; on edit only when the name actually changes (case/space-insensitive).
    Project `code` stays a hard refusal on a duplicate, compared case-insensitively.
G10 (OWNER + DESIGN). Admin Mode (`h.ctx.admin`) is required for: a manual discount that differs
    from the stored one; revoking or re-applying a lab's group discount on a booking; waiving a
    charge on cancellation (bookings AND service entries); per-tier instrument rate overrides.
    Refuse with code 'admin-required'. A command never reads browser storage.
G11 (DESIGN). All messages are plain text (no HTML, no esc()). Title Case for confirmation titles
    and confirmText; sentence case for messages (CLAUDE.md, "UI text").
G12 (DESIGN). Handlers are synchronous and never call DB.transaction, UI.toast, UI.confirmModal,
    document.*, refresh() or anything in app.js / views.js. run() already wraps the handler in one
    transaction — so multi-step saves that were NOT transactional before now are. Pure helpers in
    UI (UI.ymd, UI.today, UI.hoursBetween, UI.billableStaffHours, UI.computeBookingBOM, UI.round2,
    UI.parseTags/joinTags, UI.sanitizeHtml) are fine.
G13 (DESIGN). Time-dependent rules use h.now() / h.today(), never `new Date()` or UI.today().
G14 (DESIGN). Return `{ id, entity: '<table>', message: '<the dialog\'s toast text>', data? }`.
    `data` carries anything the dialog or an AI needs next (outcome, totals, created ids).
G15 (DESIGN). Domain files never depend on each other and never add helpers to js/commands.js.
    If you need a shared helper, stop and say so in your report.
G16 (DESIGN). Descriptions are written for an AI caller choosing a tool: what it does, what it
    refuses, what needs a person's confirmation, and what each id refers to. No developer words
    (schema, join table, transaction) in title or description.

G17 (DESIGN, added after review). A field the dialog shows as a single-line box goes through
    `h.line` (line breaks removed, then trimmed) — a caller must not be able to store a line break
    no dialog could. Multi-line fields (textareas, the rich-text note) use `h.clean`.
G18 (DESIGN, added after review). Parity tests that load the working-tree `js/app.js` must skip
    themselves, with a message, once the old save logic is gone from it — otherwise they compare a
    command with itself and pass for nothing. The rewire task for a domain deletes that domain's
    parity group after confirming it passed immediately before the rewire.
G19 (DESIGN, added after review). `ctx` passed to Commands.run is trusted in-app input. An outside
    caller goes through Commands.runExternal and can supply nothing but the command's input and
    `dryRun`. No description may tell a caller it can pass admin, now, actor or confirmations.

A1 (OWNER, 1.15.0). Admin Mode is the permission level. Without it a person can create, edit, cancel and
    reinstate bookings and work inside an existing project; everything on the facility's side needs it
    (CLAUDE.md, "Admin Mode is the permission level"). Where this file said an outside caller never has it, A2 replaces that.

A2 (OWNER, 1.16.0; replaces the 1.15.0 decision "the assistant never has Admin Mode"). The assistant may work
    with Admin Mode, but EVERY change takes effect only after a person approves it in a dialog. OWNER: that is the
    whole ruling, and it is "coded, not a guardrail": enforced by the app's own code, never by wording sent to the
    assistant. Everything below that is not that is DEFAULT, listed so the owner can reverse it.
      Where: `trusted.admin` is decided in ONE place, `trustedNow()` in js/bridge.js, from the app's own storage, and is
        believed by Commands.runExternal only as the boolean `true`. Nothing a request carries, at any depth, grants it.
        The rule (what needs Admin Mode, what asks a person) stays in the commands (h.admin); bridge.js adds none.
      Setting (DEFAULT): a Settings switch, "Let the Assistant Request Admin Changes", off by default, held like the
        contact-details switch: turning it on needs Admin Mode and a danger confirmation ("Allow Admin Requests"), turning it
        off is open, a read-only tab cannot change it, every tab repaints it. The assistant has Admin Mode for a request
        ONLY while the switch AND Admin Mode (in this tab) are both on, read for each request.
      Every change is approved (OWNER): nothing is written before Allow; Deny, Esc, navigating away, the timeout and a
        withdrawn request write nothing; a dry run and a lookup still run at once because they change nothing. There is no
        "always allow" and no lighter dialog for an admin request (DEFAULT: none was asked for).
      Allow-time check (DEFAULT): Admin Mode and the switch are read again at Allow (the dry run after Allow and the real run);
        if either went off, the command layer refuses `admin-required`, nothing runs and the person gets a toast. A change that
        needs no Admin Mode is unaffected.
      Dialog (DEFAULT): the same Assistant Request dialog, a danger dialog (red Deny), with the line "This change needs
        Admin Mode." at the top, the Admin Mode Decision and every other question under "Allowing This Also Answers Yes To"
        (ONE dialog for the person), Now beside Will Be and a booking's old and new totals. A billing decision inside an open
        command reaches the person the same way, with its consequence (the charge kept or dropped, the totals).
      Reach (DEFAULT): every command the assistant is offered becomes requestable; none was found unsafe to open. Everything that
        is not a command stays closed (Settings, Restore Backup, Clear All Data, list terms, renames, files), and the
        security flags, an `internal` lookup, are unknown to an outside caller by name, whatever it is granted.
      Order (DEFAULT, kept from 1.15.0): `h.admin` is still the first statement of a gated handler, so with the grant the
        Admin Mode question precedes the command's own refusals; the bridge only asks a person after a dry run that passed.
      The refusal without the grant (DEFAULT): `admin-required`, one fixed sentence for every command, saying that it works only
        if the person has allowed admin requests in the app's Settings and Admin Mode is on, and that each change is allowed.
      A new booking tag stays a one-off tag for the assistant even with Admin Mode granted (B18 says "always for the assistant").
      Dialog, money (DEFAULT, review of 1.16.0): every field that carries money or decides who pays shows what is stored beside what
        would be (per-tier rates by tier, a booking's instrument amounts and staff windows, the group discount saved with a booking,
        staff rate, a service entry's total); "Current value not shown" is left only for a failed read. A new PI is named in the
        person's copy ("A new person is registered too"); the delete question for a person tells the PERSON that their contact
        details stop being hidden in other text. A fresh dry run after Allow that is not ok for another reason than Admin Mode
        shows a toast and leaves the assistant the command's own answer.
      Second review (DEFAULT): the question about a person of the same name is the SAME fixed sentence for the assistant whether or
        not an identifier is shared too (D1: the namesake's description told a right guess from a wrong one in a dry run); "[hidden]"
        sent as a contact detail is refused `hidden-marker` before any question (an assistant echoing a whole record back would
        otherwise store it); the dialog for a reinstated booking or service entry says whether its charge counts toward Project
        Costs again or was kept; "apply" for a group discount shows the lab's current percent.
      Third review (DEFAULT): "[hidden]" anywhere in any text of a change's request (not only a contact field) is refused
        `hidden-marker` while contacts are hidden, a dry run included, before any question, judged by the request alone (variants:
        case, blanks inside the brackets, wide brackets, hidden characters, a note's tags and entities); a lookup, a person at the
        app and an assistant allowed to see contacts are not affected. The dialog states what the command RESOLVED: the lab it
        matched ("other lab" -> "Other Lab") and the group discount percent it will save come from the dry run's own `data`
        (`groupOrg`, `groupPct`; the percent is a number in the assistant's copy, the lab's name is left out of it), never from a
        lookup keyed on the text as typed. The manual says plainly that the person's own Allow or Deny, after a "Possible
        Duplicate", tells the assistant something about the detail it sent.
      D1 holds with the grant: the people commands take contact details as input, the assistant's copy stays constructed,
        a right and a wrong guess read the same (tests: commands-data-minimisation-admin.test.js and the walks with
        `admin: true`), and the person's dialog shows the whole "Possible Duplicate".
      Fourth review (DEFAULT): the dialog's "Will Be" is READ from the state the command produced, not from the request. Four
        reviews running found a case where the dialog said one thing and a command stored another (a per-tier rate without its
        stored value; a lab in other capitals; a blank project code that becomes a generated one; a title with a line break; an
        amount on a time-billed instrument; an ORCID iD sent as an address; a repeat's totals). The cause: the dialog built its
        text from the request. So `trusted.inspect` (read-only, dry run only, inside the preview, before the rollback; its result
        reaches the person's copy only, as `forPerson(dry).after`) lets the bridge read the saved records the dry run produced
        with the very readers that produce "Now". Where stored differs from typed the row says so (since the fifth review: three boxes, "Typed", "Will Be", "Now"); a field
        with no reader is shown as typed and says so (none remains); if the preview cannot
        be read, one line says so. A value the command ignores or rewrites is shown even when nothing changes. A repeating booking
        labels each figure "per Booking" and adds the total for all bookings, summed from the saved rows, and every date. The
        marker rule (S1) now refuses only what the assistant is actually shown: SQUARE brackets round "hidden" (and their wide
        forms) with the trivial disguises, and accepts "(hidden)", "{hidden}", "<hidden>" ("layer 3 (hidden)" is ordinary text).
      Fifth review (DEFAULT): the dialog showed what was ASKED but not everything the change WRITES: `projects.update` with a new `piId`
        also deletes the old PI's team row and adds the new one, an existing member's role becomes Principal Investigator, a cleared
        PI leaves the team (an open command: the assistant could take a member off a team through a dialog that named only the PI);
        deleting a person, an instrument or a grant also deletes their links. The cause is fixed, not the cases: the whole database is
        compared row by row inside the dry run (`trusted.inspect` plus `trusted.settle`, right after the rollback) and every changed
        row must be a field the dialog already shows, a line under the new "Also Changes" section (a label and a describer per table,
        words made from stored text; no describer still says the number of records), or bookkeeping named in `IGNORED_TABLES` /
        `IGNORED_COLUMNS` with its reason; a unit test fails for any table of the database that is none of these. A removal there
        makes the dialog a danger dialog (not for one-off tag bookkeeping). "Nothing will change." is said when the difference is
        empty. The Delete question of a person / instrument / grant names the links that go with it. The three values of a field whose
        stored form is not what was typed ("Typed", "Will Be", "Now") are three boxes, never one string. A repeat field that makes one
        booking says "No repeat: one booking is made (repeatUntil was not sent)." The marker rule also refuses \[hidden\].
      F8 (pre-existing, documented, not changed): `groupDiscount: "apply"` on a booking whose STORED lab is a spelling the lab list
        does not match exactly (a variant) writes 0 percent, because the stored lab is the one the command looks the discount up
        for; the dialog says 0 percent, truthfully (it reads the stored result). The facility can correct the lab on the booking
        first, or send the lab with the request.

H1 (OWNER, 1.15.0). Hidden characters are stored as an underscore, and the attempt is flagged.
    OWNER: "replace with underscore, and raise a flag in a safe way, so abusive users lose their
    access." Everything below that is not that sentence is DEFAULT.
      Where: ONE place, js/commands.js. Commands.run and Commands.runExternal clean every string
        anywhere in a command's input (any depth: list items, nested lines) before the handler
        sees it, for every actor ('ui' and 'ai'). No domain file has a rule of its own. A read-only
        lookup is cleaned too (so a search for text that was stored as "_" still works) but is
        never flagged and never annotated.
      Which characters (DEFAULT; the facility writes Hebrew and English). Rebuilt after the SECOND
        independent review: the first rule was a hand-written list of bad characters, and a dozen
        invisible format characters were missing from it (U+FFF9-FFFB, U+1D173-4, U+180B-180F,
        U+17B4-5, U+2065, U+FFF0, U+13430, U+1BCA0-3 ...), while the characters it KEPT could repeat
        without limit and spell a message (variation selectors spelling "HELLO", a string of
        joiners and non-joiners as bits), and a kept one beside a name hid a duplicate
        ("Dana<ZWNJ> Levi"). The rule is now "every invisible character, unless it is on a short
        list, and the list is by position".
        FLAGGED, replaced by ONE "_" per consecutive run (the count is the characters), and flagged:
          \p{Cf} (format characters); \p{Default_Ignorable_Code_Point} (variation selectors FE00-FE0F
          and E0100-E01EF, the Mongolian selectors 180B-180F, the Khmer inherent vowels 17B4-5, the
          Hangul fillers, U+3164, U+FFA0, reserved invisible code points such as U+2065 and
          U+FFF0-FFF8, tag characters ...); \p{Cc} (C0 and C1 controls, except tab, line feed, carriage
          return, and the vertical tab and form feed, which are handled below); \p{Co} (private use:
          DEFAULT; the Apple logo U+F8FF is one); a LONE SURROGATE half U+D800-DFFF (two halves a line
          break separated rejoined into a tag character once the break was removed, so each is
          replaced first); the noncharacters (U+FDD0-FDEF and U+xFFFE/xFFFF of every plane: DEFAULT);
          U+2800 (Braille blank) only when it is all a value holds (a "blank" name; Braille text may
          contain it); tag characters including U+E0001, except in the three flag emoji.
          Unassigned code points (\p{Cn}) are NOT flagged (DEFAULT): they are letters not yet written.
        ALLOWED BY POSITION, a kept character is kept only where it has a job; anywhere else it is
          flagged like the rest (all DEFAULT, each can be reversed by the owner):
          U+FE0F / U+FE0E: ONE, directly after an emoji (\p{Emoji}, not ASCII). A digit, # or * is an
            emoji only inside a keycap, so FE0F after one needs U+20E3 right after it. A second selector
            in a row, a selector after a letter, and every other variation selector are flagged. (A
            selector after an emoji that is already coloured changes nothing visible and so can carry
            one bit per emoji; it is kept because phones write "star + FE0F" all the time, and each bit
            costs a visible emoji.)
          U+200D (joiner): ONE, between two \p{Extended_Pictographic} code points; the emoji's own
            FE0F and a skin-tone modifier may stand before it. Family, flag, profession sequences.
          U+200C (non-joiner): ONE, between two letters of a script that uses it (Arabic, Syriac, the
            Indic scripts, Khmer, Myanmar, Sinhala); a combining mark, such as a virama, may stand before
            it. (The finding allowed any letter; limiting it to the scripts that use one keeps it from
            being a bit per letter in Latin and Hebrew words. Persian and Arabic words can still hold one
            at each letter join, which is the residual of this rule.)
          U+200E, U+200F, U+061C (direction marks). Third review, which found a mark was kept beside
            EVERY space and punctuation mark (about four bits a space: "KEY=42" was spelled into an
            English sentence, stored unflagged, no strike). DEFAULT, reversible by the owner: a mark is
            kept in exactly two kinds of place.
              (a) At the very start of the value and at the very end (nothing but spaces before or after
                  it): one at each. Pasted Hebrew often has one.
              (b) In the stretch of non-letters (spaces, punctuation, digits) between two letters that
                  read in DIFFERENT directions (Hebrew, Arabic, Syriac, Thaana, N'Ko, and, from the fourth
                  review, Samaritan, Mandaic, Adlam and Hanifi Rohingya are right to left; every other
                  letter left to right): ONE mark per stretch, the first.
            Everywhere else it is replaced and flagged, as is a second mark in a stretch, a mark beside
            another hidden character, and two in a row. Why: between two letters of one direction a mark
            changes nothing visible, so the only reason to put one there is to carry a bit.
            What this leaves (stated plainly; the earlier wording "a kept character can never carry a
            message" was false): per value, 2 bits at each end (none, LRM, RLM or ALM) and, per change of
            direction in the text itself, the mark's kind and where it stands in that stretch. One-language
            text: 4 bits a value, however long. The worst case (fourth review, measured): a text that
            changes direction at nearly every letter, alternating Hebrew and Latin letters, keeps about
            853 marks in 1,990 characters, about 2 bits a change and roughly 300 bytes in 2,000
            characters; it reads as gibberish and the mark's place is all that is hidden. The non-joiner
            is the larger residual (see U+200C above: one bit per letter pair in Arabic-script and Indic
            words) and the emoji joiner and selector are one bit per emoji; neither was changed.
            A BOOKING'S NOTE IS HTML (fourth review, DESIGN): the rule above ran on the raw HTML, so the
            letters of a tag or an entity (the "b" of <b>, the "nbsp" of &nbsp;) counted as English
            letters, and a Hebrew note with <b> </b> between two words and a mark on each side kept about
            four bits a word gap, unflagged (a key was decoded from the stored note). Two designs were
            possible: judge the note's text content (parse it, map the positions back), or treat the
            markup as neutral in place. The second was chosen: no parse is needed in the core, the
            positions stay those of the string, and the text as it will be stored (the sanitised note,
            through h.cleanText) is judged by the same rule, where every "<" starts a real tag and every
            "&" a real entity, so what is stored always satisfies it and the sanitiser cannot make a kept
            mark. In a note a tag (from "<" to its ">") and an entity are skipped: their letters count as
            neither direction and a mark inside one is not kept; a mark beside or among tags is judged by
            the text on each side. Only the booking `note` is treated this way (`HTML_NOTE_COMMANDS`, and
            `h.cleanText(text, field, { html: true })` for the sanitised result); in any other field
            "<b>" is visible text. A mark at the very start of a note is still judged at the start of the
            string, so one placed after the opening <p> is not an edge mark (unchanged).
          The England, Scotland and Wales flag emoji (U+1F3F4, then exactly gbeng, gbsct or gbwls in
            tag letters, then U+E007F), whole. A black flag followed by any other tag letters is not a
            flag: the tags are replaced.
        A VALUE THAT IS ONLY INVISIBLE (third review, DEFAULT): a value holding nothing but spaces and
          direction marks, silently removed characters, direction controls or the Braille blank is
          replaced (each run by "_") and flagged, so a name, a title or a tag cannot look empty. This
          replaces the Braille-only rule. Whitespace alone is not hidden and is left as it is. Fourth
          review: the question is asked again on what would be STORED, after the silent drops (the
          bullet, the edge wrappers, the soft hyphen): "<bullet><RLM>" and "<bullet><Braille blank>"
          had been stored as a lone mark (a name that looked empty, and no flag) because the test ran
          before the bullet was dropped. A lookup whose query is only invisible becomes "", which is
          what leaving the query out is.
        DROPPED SILENTLY AT THE ENDS (third review, DEFAULT): the direction embedding, override and
          isolate controls U+202A-202E and U+2066-2069, up to FOUR at the very start and four at the very
          end of a value, balanced or not. A chat app (WhatsApp, Android, iOS) wraps a copied phone number
          or address in one, and a document wraps a Hebrew text in a pair; flagging them flagged honest
          people, and, because identifiers are compared exactly (N4), let a duplicate contact through
          (the pasted email of a person already on record was stored as "_elena…_" and was no
          duplicate). Anything beyond four at an end, and any inside the value, is replaced and
          flagged. A spaced mark among them stays and is judged by the rule above.
        DROPPED SILENTLY, WORD LIST BULLETS (third review, DEFAULT): a private-use character of the
          Symbol / Wingdings range U+F020-F0FF (U+F0B7 and U+F0A7 are the usual) at the start of a
          value, of a line, or of an HTML paragraph or list item (right after a ">"), with only
          spaces or tabs before it. Anywhere else private use stays flagged. The "right after a >"
          case is not limited to notes: in a one-line field too a bullet right after a ">" is dropped
          (fourth review: said plainly; it is dropped, never stored, so it carries nothing).
        REMOVED OR CONVERTED SILENTLY, never flagged (they arrive with text pasted from Word,
          PowerPoint, PDFs and web pages): the soft hyphen U+00AD, the zero-width space U+200B, the
          combining grapheme joiner U+034F, a U+FEFF at the very start or end of a value; the vertical
          tab U+000B and form feed U+000C become a space in a single-line field and a line break in a
          multi-line one (h.line / h.clean decide, because only they know which a field is); the line
          and paragraph separators U+2028 and U+2029 are removed from a single-line field like a line
          break (kept in a multi-line one).
        UNTOUCHED: tab, line feed, carriage return, the no-break and thin spaces (U+00A0, U+202F,
          U+2009 ...), Hebrew points and cantillation marks, every ordinary letter, digit and symbol.
        REALISTIC TEXT THAT IS NOW FLAGGED (so the owner knows the price): the Indic ZWJ that asks for a
          half form (Kannada, Malayalam, Devanagari ... after a virama), the ZWNJ in Hebrew, Greek or
          Latin text, the Arabic number signs U+0600-0605 and end of ayah U+06DD (Quranic text), the
          Japanese ideographic variation selectors U+E0100-E01EF and the standard variation selectors on
          Han characters, the Khmer inherent vowels, private-use characters (a font's own symbols), and
          a mark between two letters of the same direction (Word and Google Docs put a right-to-left mark
          after a number or a Latin word inside a Hebrew sentence, often between two Hebrew words: now
          flagged), a mark beside a space in a single-direction sentence, a mark after the opening
          bracket of a value, a private-use bullet in the middle of a line, and a mark after a list
          number ("1.") before a Hebrew word.
        The sets and the position rules are named constants and `keptHere` in commands.js, each with the
        reason it is where it is. Commands.fold and foldLoose remove EVERY \p{Default_Ignorable_Code_Point}
        and \p{Cf} character before comparing (not a list), so an older stored value and new input still
        compare equal and no hidden character can make two names differ; foldLoose also removes the
        "_" the cleaner inserts.
      Which comparison (DESIGN, from the second review): a NAME (a person's, an instrument's, a grant's,
        a project title, a custom field's key) is compared with foldLoose, so "_דנה לוי_" (pasted with
        direction controls around it) is still the namesake of "דנה לוי"; the question's wording is
        neutral, so one extra question is the worst case. An IDENTIFIER is compared with fold: an
        email address, Work ID and Other ID (and the ORCID fallback), a project code, and a lab name
        ("IMG2024" and "IMG_2024" are two codes, "ab@x.org" and "a_b@x.org" two addresses, and the
        question never claims otherwise). A lab (third review): the booking's own stored spelling and then
        a lab on the list, EXACTLY (every character, hidden ones included: fold ignores them, so
        "BioLab" had been stored as the different lab "Bio<hidden>Lab" and took its discount); then
        fold, and if labs that differ by more than capitals and accents match, none is picked and the
        person is asked for the exact name (the answer says which one holds a hidden character); then
        foldLoose only when no lab matches yet ("_Bio Lab_" is "Bio Lab"); several are refused with
        the labs it could be, so the lab that decides the discount is never guessed. Fourth review:
        labs that differ ONLY in capitals ("BioLab" at 20%, "biolab" at 0%) were one lab to that rule, so
        "BIOLAB" silently took the first's discount. Now a name that matches none of them exactly and
        fits several is refused, in the same plain words, unless they bill the same (the same group
        discount and the same pricing tier), when the first is used (DEFAULT; it does not matter which);
        the booking's own lab sent in another case is that lab, nothing being chosen. Labs that differ by
        a hidden character or an accent are refused whatever they bill (stricter than that, unchanged).
        The lab a booking already holds comes back untouched when the value is that stored text as the
        one-line box shows it (line breaks and outer spaces taken off): an old "BioLab " (billed at 5%)
        was read back as "BioLab", another lab at 20%, by an edit of the title, and re-priced. The booking's
        category, grant and project cannot do this: the category is compared with its stored value and
        returned as stored, and a grant and a project are ids. A lab picked from
        the list arrives exactly as an existing lab is spelled, so it is that lab chosen again and is
        left as it arrived, not cleaned or flagged (the `groupOrg` and `organization` fields only):
        nothing new is stored by it. The other lookups that name one record (a project code, a
        person by email) ignore hidden characters on both sides and then either refuse or ask, so
        none can pick the wrong record.
      Bounds (DESIGN, from the second review): input nested deeper than 32 levels is refused,
        `invalid-input`, before anything is cleaned or checked, by run and runExternal, lookups included
        (a structure thousands of levels deep overflowed the stack of the cleaner). The cleaner is a loop
        over the matches of one simple pattern, so a ten-million-character value costs time in proportion
        and cannot overflow. An outside caller's size limits (20,000 characters a text, 500 a list) are
        applied BEFORE any text is scanned (third review), to what ARRIVED, so a text over them is refused without being
        cleaned or flagged (fourth review: the test uses 20,002 direction overrides, which are one "_" once
        cleaned, so it can tell the order apart; the old one's text kept its length); a list of 500 texts of 20,000 characters is within the limits and is the
        most the cleaner is ever handed (about 1.5 s of scanning in a browser-class engine, DEFAULT:
        no new limit was invented). A field's name in a result and a flag is cut at 60 code points (then an
        ellipsis); the change log's cut falls on a code point and never leaves tag letters at its end.
      Order of cleaning and transforms (DESIGN, from the review): every input string is cleaned
        FIRST, in the core. A handler then either only removes whitespace and line breaks (h.line,
        h.clean, trim), which cannot join characters into a flagged one now that no lone surrogate
        survives, or builds new text from the input (the booking note is sanitised as HTML, which
        turns "&#x202E;" into a real override). Both are covered by the core: h.line and h.clean clean
        again a result that holds a flagged character the value it came from did not, and h.cleanText
        cleans text a handler builds; what they find is added to the same tally, the same
        `hiddenCharacters` (also on a dry run) and the same flag. The booking note goes through
        h.cleanText.
      A LOOKUP (DEFAULT, from the review): a read-only command drops direction controls and a
        byte-order mark instead of replacing them, so text pasted from a right-to-left document finds
        the person it names; other flagged characters still become "_", so the old behaviour holds for
        them. A query without a "_" of its own also matches a stored value with its "_" runs removed
        (so "Ann<RLO>Bee" finds "Ann_Bee"); one with a "_" matches literally. A lookup is never flagged.
      Stored values that already hold such a character are not touched until a person changes that
        field. An Edit dialog sends every field back, so for actor 'ui' ONLY the core leaves a
        top-level text field exactly as it arrived when it is exactly what THAT FIELD's own column of
        the named record holds (`id` plus the domain's table; workId against work_id, and so on), and
        an element of a top-level list (a booking's tags, a project's flags) when the stored column,
        split on commas, holds that element exactly (second review: an untouched Edit Project with a
        stored flag was refused, and an untouched Edit Booking rewrote a stored tag).
        Nothing new can be stored that way, it is not flagged, and an untouched name is not "renamed".
        It is never given to the assistant, which sends only what it changes, and a note's text never
        excuses the same text in a name. test/unit/commands-legacy-rows.test.js plants such rows.
      What the caller is told (DEFAULT): a successful run's `message` gets one plain sentence,
        "N hidden characters were stored as _." ("1 hidden character was stored as _."), and every
        result of a real, dry or refused run carries `hiddenCharacters: { count, fields }` (field
        paths such as `tags[1]`, at most 25; a key the command does not have is reported as
        "(unknown field)", never as the text the caller made up). `count` is characters, not runs. A
        dry run reports it too, so the assistant's approval dialog can say so. The dialogs' toast
        shows `message`.
      The flag (DEFAULT, "in a safe way"): table security_flags (at, actor, command, entity,
        entity_id, field, kind, count). No copy of the text, no REFERENCES, the newest 500 rows kept.
        ONE row per save or request (corrected after the review: one row per field let a single save
        push 25 older flags out), its `field` listing the fields, at most 25 names and then "(N more
        fields)", its `count` the characters in all. It is written for a real run whether the
        command succeeds or is refused, so it is written in its OWN small transaction AFTER the
        command's transaction has ended: a refusal rolls the command's writes back, and a flag
        written inside it would go with them. A confirmation that is answered and run again, and a
        request that needed several questions, are flagged once. Never for a dry run or a lookup run
        by Commands.run / runExternal. It is part of the database, so backup and restore carry it,
        and Clear All Data empties it. Settings has a "Security Flags" card (visible to all; "Clear
        Flags" needs Admin Mode) and the lookup `security.flags` lists them (Needs Admin Mode). The
        lookup is marked `internal` in its definition and left out of the assistant's tool list
        (`Commands.list({ assistant: true })`, which connector/build-tools.js writes to tools.json);
        a request for it by name would be refused for want of Admin Mode all the same.
      "Abusive users lose their access" (DEFAULT): there are no accounts, so
        for the ASSISTANT the bridge counts the requests that carried hidden characters (real runs and
        dry runs alike, from `hiddenCharacters`, once per request, kept in this browser's storage).
        The approval dialog shows "This request contains hidden characters. They will be stored as _."
        in red. At the THIRD such request the bridge declines it and everything queued, turns the
        connection off and marks it suspended; switching it back on needs Admin Mode, which also clears
        the mark and the count. Every request the bridge counts has its flag row (corrected after the
        review: before Allow the bridge only dry-runs, so a request that was denied, refused or was
        the third strike left none): when it counts one it asks the command layer for the row
        (`Commands.recordExternalFlag`, actor 'ai', the fields and the count, no text), and the same
        request, if it then runs for real, is told not to flag again (`flagRecorded`, the token the call
        filled in with the row's id): the real run COMPLETES the row, filling in the record it created
        (a create has no id at the dry run) and raising its count and fields if the real run found more
        than the dry run did; nothing depends on the two agreeing. A request the bridge did not record
        (its dry run found nothing) is flagged by its own real run. The bridge still writes nothing
        about records itself.
        for a PERSON at the app: flag only. There is nobody to lock out; the flags are what a later
        user-management feature will act on.

D1 (OWNER, 1.15.0). People's contact details are hidden from the assistant unless the person switches
    that on. OWNER: the assistant's lookups, and everything else that goes back to the assistant, hide
    people's contact details; default HIDDEN. Background: lookups need no approval, and whatever the
    assistant reads goes to the company that runs the assistant, so personal identifiers must not leave
    the computer by default. Everything below that is not that is DEFAULT, listed so the owner can reverse it.
      What: a person's email, mobile, Work ID, ORCID iD and Other ID (the five identifiers of P10).
      Where: ONE place, the block "Contact details stay on the computer" in js/commands.js. Commands.runExternal
        takes the decision from `trusted.contacts === true` (the app's own setting, never the request; anything
        else hides) and what it RETURNS is already minimised, for every result shape (data at any depth, message,
        errors, confirm and choice text, wouldAsk, hiddenCharacters, dry runs, refusals). bridge.js adds no rule:
        it keeps the setting and passes it. Commands.run (a person at the app) is never minimised.
      The person still reads everything (DESIGN): the approval dialog needs the full question ("Possible
        Duplicate" quotes an email), so runExternal keeps the full result in a private WeakMap behind
        Commands.forPerson(result) and returns a plain minimised object that has no property, getter or
        symbol leading to it; only the dialog and the toast read it, and trusted.approve is handed the full
        question. test/unit/commands-data-minimisation.test.js reads bridge.js to check forPerson is never
        posted.
      By key (DEFAULT): a field named email, mobile, phone, workId (work_id), orcid or otherId (other_id), in any
        case, wherever it appears, reads "[hidden]" when it holds something and is left as it is when it is
        empty, so the assistant can tell that a person has an email without being told it.
      By value (DEFAULT): any occurrence of a stored contact detail of any person (retired too) inside ANY string
        of the result reads "[hidden]": an email, Work ID, Other ID or mobile as written, compared with
        Commands.fold (case, accents, hidden characters) and standing on its own as whole words; a mobile by
        its digits however it is spaced, with or without the leading 0, and with up to three digits of
        country code in front; an ORCID iD with or without dashes, spaces, its label or the orcid.org address;
        a stored value shorter than 4 characters is ignored (it would blank "12"); a stored value made only of
        digits is not taken out of a longer number, a date or a time; only strings are searched, never numbers.
        A stored address followed by more text with no space ("...org.Thanks", "...org.uk") is hidden too: a
        leak is worse than a damaged word. A stored value that is also an ordinary word hides that word
        everywhere (the price of not guessing which words are private). A booking note written by a person is
        scrubbed like any other string. The change history's summary is scrubbed by value, and its typed input
        (left out unless includeInput is true, as before) by key and by value.
      No oracle (DEFAULT): while hidden, people.find does not match on the five fields (the name and lab only),
        so a search by an email, phone number, ID or ORCID iD finds nobody, and the optional filters on them
        do not exist. A question that exists only because a contact detail matched (duplicate-contact; a
        duplicate-name asked only because the namesake shares a contact) is left out of the assistant's
        wouldAsk, the sentence "the email address is the same too" is left out of a namesake question, and a
        "no" to one is reported in the one fixed sentence every "no" gets. A match and a miss look the same to the
        assistant. Not closable: an assistant that asks a person to approve a change that WRITES a guess (a
        booking titled with an email) and reads it back sees "[hidden]" when the guess was right; that needs
        the person's yes to a request that shows the guess. The people commands need Admin Mode and are refused
        for the assistant first anyway; no command open without it takes a contact detail as input
        (tested), and none returns one except through a note, a custom field or a title, which the value rule
        covers.
      REVIEW OF D1 (task F55; the independent review rejected the first version). The rule being defended: while the
        setting is off, no contact value reaches the assistant, and the assistant cannot CONFIRM a guessed value without a
        person's Allow. Decisions, all DEFAULT unless the owner says otherwise:
        - No echo: a caller's own text is never quoted back, right or wrong; the person's copy keeps the wording.
          (First done by a quoted-text convention and a walker, "[text you sent]"; replaced after the second review,
          see the block below: that convention was got round five ways.)
        - No oracle by search: a lookup matches the text the assistant is shown (h.shown), never the stored text.
        - Former values: kept in the table former_contacts (people.update writes it; a deleted person's rows go with them;
          Clear All Data empties it; a backup carries it). CHOSEN over "the change history alone" because the history
          keeps 2,000 lines, blanks a deleted record's input and is cut at 4,000 characters; CHOSEN over hashes because
          hiding has to find a value INSIDE other text. It holds the plain values, never leaves the tab (no command,
          export or answer returns it), and is the only place a former value outlives the change. A person deleted for
          good is forgotten, so their old address in a note is no longer hidden (owner may reverse).
        - Spellings: matched on a normalised view (entities, tags, %-escapes, other scripts' digits, dashes, spaces; IDs
          ignoring punctuation and spacing) and the original span is replaced; disguised spellings are not recognised.
        - An ID that is an ordinary word hides that word everywhere (N1): documented, with advice to avoid it.
        - The Assistant Connection controls belong to the connected tab: a read-only tab cannot change them, and every
          tab repaints from storage events.
        What still lets a guess be confirmed: a change the person approves that writes the guess and is read back (needs
        their Allow); a name accepted or refused by equality with a stored one (a lab, a custom field's key) where the
        stored name itself holds a contact value (the namesake question of distinctName is dropped for the assistant; a lab is
        not); disguised spellings; contacts of people never registered or deleted for good.
      SECOND REVIEW OF D1 (task F55b; the independent review rejected the fix above). Finding: hiding stored values BY VALUE
        inside text that also carries the CALLER'S OWN words is an oracle by construction (a right guess reads "[hidden]", a
        wrong one does not), and the patch - replace double-quoted caller text, hide contact-shaped request words - was bypassed
        by a text over the 2,000-character cap (1,800 phone candidates in one bookings.price call), a made-up key of any length
        (6,000 candidates), line breaks inside a one-line field (the stored form differs from the sent form), an unquoted key
        path ("rainbow is too long") and an integer ("Person 501234567 was not found"). Decision, DEFAULT unless the owner says:
        the assistant's copy is CONSTRUCTED, never filtered text that mixes caller words and stored words. While contacts are hidden,
        for actor 'ai':
        - Nothing the caller sent is written back in any form. A refusal is its code, a `field` that is the command's own name (cut off
          where the caller's own keys begin) and ONE FIXED SENTENCE for the code (a table in the core, SAYS; a general sentence for a
          code with none, and a test that lists every code in the sources); a question put to a person is its code, its title and a
          fixed sentence (ASKS); a choice is its field, title, options and a fixed sentence; the success message of a change is a
          fixed sentence made from its title. A command may give wording of its own for the assistant (`assistant: { message }` in
          h.confirm and h.fail, and through h.oneOf / the lab check a list of allowed values): it holds nothing the caller sent, may
          hold stored text, and is hidden by value like any stored text; tests send nonsense in every field and look for it.
        - The `data` of a change keeps numbers, true and false, null, dates and times, ids and the few words fixed in code (`outcome`);
          every other text is DROPPED, not masked (a command that has stored text in its answer names the keys, `assistantKeep`:
          bookings.price keeps the names of instruments, staff, a unit and a tier; bookings.conflicts the clash sentences, which
          are made from stored bookings only). A lookup that works its answer out from what it was sent (`fromRequest`: price,
          conflicts) is built the same way. To read what was stored the assistant calls a lookup.
        - The data of a lookup is stored text, hidden by key and by value, and repeats nothing of the request: instruments.schedule
          no longer returns the two days it was asked for, projects.get no longer returns the range and its sentence. A number the
          caller sent may come back as a number (a page's offset). (The words that followed here, "numbers are never hidden by value, so a number
          confirms nothing", were true only of a JSON number and were corrected by the fourth review: see below.)
        - A lookup matches what the assistant is SHOWN; the marker is replaced by a character no query can hold, so "[hidden]" finds
          nothing (a query naming the marker used to list every record that holds a contact detail).
        - Deleted: the echo collector, the quoted-text convention, the 2,000 / 200 caps and the hiding of contact-shaped request
          words. The two bypasses that need no echo at all (a lab or list term, a custom field's key, a project code that is itself
          a contact value, accepted or refused) cannot be closed without making such names unusable, and stay in "What still lets a
          guess be confirmed" (the manual's "What this does not stop").
        - Usability (OWNER to confirm): while contacts are hidden the assistant's answers are terse by design; the person reads the
          full wording in the app; turning the control on restores full answers. The helper's instructions say so.
        Other findings of that review, fixed: an ID of digits written with its own punctuation was shown (the one-number guard);
        a value glued to letters of another alphabet, or an address with letters or text stuck to it (an address is found wherever it
        stands, the whole run of address characters goes with it; an ORCID iD wherever its sixteen characters stand; a change of
        script is the edge of a word); two values written together are one run; a span that cut inside a tag, or left a bracket or a
        "+972 (" behind, is widened (tags that close what they open inside the span go with it, the others stay and each piece of
        text is hidden); the direction-mark rule that kept a mark only when it touched a letter was withdrawn (it replaced the marks
        of a Hebrew note with bold English; where a mark stands among tags is one of its places in the stretch, like its place among
        spaces, which the residual already counts). Not done: the Edit Booking dialog still cannot move a booking from a lab stored as
        "BioLab " to the listed "BioLab" (it sends every lab trimmed, and the legacy-row tests assert that an untouched save keeps the
        stored lab); the assistant is told which two labs it could mean.
      THIRD REVIEW OF D1 (task F55c; APPROVE AFTER FIXES: the constructed copy holds, two faults in the by-value matcher remained).
        M1: a DATE confirmed a guessed mobile number with no Allow. The tails of a number are its digits without leading zeros and
        without a country code, so 052-026-1220 has the tail 20261220 = the day 2026-12-20; the phone matcher had no date guard and
        bookings.conflicts wrote the REQUESTED day inside a sentence that is hidden by value ("Conflicts on 2 date(s) — [hidden]: ..."
        for the right guess, "2026-12-21: ..." for the wrong one); the passive form hid every stored day equal to such a tail
        (bookings.get gave date "[hidden]"). Decision (DEFAULT): (a) a window of digits that reads as a real calendar day in
        YYYY-MM-DD, DD.MM.YYYY or DD/MM/YYYY form, or sits against a time by a colon, is not a phone number, and a string that IS a
        day or a time is never touched. KNOWN GAP, said in the manual: a phone number written exactly like a date inside a note
        (2026-12-20 for 052-026-1220) is shown; the same digits written otherwise (2026 12 20, 20261220) are hidden. (b) Request text
        never sits inside a string that is hidden by value: a series' clashes come back as data.byDate [{ date, conflicts }] (the
        date raw in its own field, the sentences from stored text only) and the one sentence that held the dates is left out of the
        assistant's copy (assistantOmit). Audit of every kept or looked-up string for an interpolated date, time, number or id: the
        kept strings are bookings.price (name, costUnit, tierName: stored) and bookings.conflicts (the clash sentences: stored
        names, titles and times; the series prefix with the request's dates was the only one; instrumentStatus: stored); the
        lookups' strings are stored text, and the two that repeated the request's days (instruments.schedule's from and to,
        projects.get's cost range and its sentence) were already left out; the audit test sends a marked date, time and number to
        every place of every command and looks for it inside any longer string. (c) the differential walks a guess written as a day
        (three forms), as a time, and as the two ends of a repeat range.
        M2: some CURRENT numbers were shown. Indexed now, for every stored number: all its digits, without leading zeros, up to
        three digits of country code taken off, each again without its trunk "0" ("+972 (0)54 ..." meets "054 ...", "+972 54 ..."
        and "(054) ..."), and the part before an extension marker (x, ext, ext., #, שלוחה); written with any separators.
        S1: a test with a contact value in an instrument's name, a staff member's name and a clashing booking's title (kept strings
        read [hidden]). S2: a lab refused because it is the lab the booking already holds (it differs from a listed lab by spaces)
        says "...or leave the lab out to keep the one this booking holds". S3: the manual, the helper's instructions, the README
        and the changelog now say that the dates, times and record numbers the assistant sent come back on their own.
        Nits: an address with a plus tag is the same mailbox and is hidden. NOT done, documented in the manual: ORDER BY on a name or
        a code that reads [hidden] reveals that record's rank; a record's own off-list stored status, sample or category is accepted
        for that record in a dry run (and refused for another), which can tell whether a guess equals it; N8 is left as documented.
      FOURTH REVIEW OF D1 (task F55d; APPROVE AFTER FIXES, one must-fix). F1: a lookup's COUNT SENTENCE was an oracle. "1 booking shown
        of 1220" was hidden by value like any stored text, and the number in it is one the assistant steers (the date window and the
        filters of bookings.list; also readable as data.total). With a person's Work ID "1220", bookings.list for a window of 1,220
        bookings read "1 booking shown of [hidden]" and the windows either side read 1210 and 1230: one call per number, no Allow, for
        every all-digit Work ID or Other ID (and short stored number) of four digits or more within reach of a count (bookings in a
        window, the change history, people, service entries, instruments.schedule, the *.find lookups). The claim of the second and
        third reviews' audits, "numbers are never hidden by value, so a number confirms nothing", was true of a JSON number and false
        of a number WRITTEN INTO A TEXT. CORRECTED INVARIANT (DEFAULT, structural): in the assistant's copy NO number (count, total, id,
        amount, duration, percentage, index) is ever inside a string that is scrubbed by value. A number travels as a JSON number
        (never scrubbed) or inside a string that comes verbatim from storage, which the request does not steer. Decision: while
        contacts are hidden every read-only command's message is "<Title>: here is the answer." (sentenceOf, in the core), never the
        handler's; the counts, totals and names are in `data`. With contacts allowed, and for a person at the app, nothing changes.
        Audit of every string of every lookup, kept string and message for a COMPUTED number, and what became of each: the count
        sentences of people.find, instruments.find, projects.find, grants.find, serviceEntries.list, bookings.list, changes.list and
        instruments.schedule ("N <things> shown of T", with " on <instrument>") - replaced by the fixed sentence; lists.get ("N lists",
        "N values in <name>"), facility.now ("<weekday> <date>, <time>") and the one-record lookups' message (a name, "<code> — <title>")
        - replaced by the fixed sentence (the data carries the same); bookings.price's messages ("Total $1,220.00", "Saved total ...
        would be kept", the locked quote's) - already the fixed sentence (fromRequest), and its data holds amounts as numbers only: its
        text keys are the stored names, unit and tier; bookings.conflicts' series sentence "Conflicts on N date(s)" - already left out
        of the assistant's copy (assistantOmit), a day's clashes are stored names, titles and times; projects.get's cost.covers and
        instruments.schedule's from and to - already not given. Left, and stored: the clash sentences' instrument limits ("requires a
        minimum booking duration of 120 minutes", "at least 15 minutes between bookings", "at least 1 hours advance notice", "allows a
        maximum ... of 600 minutes") are the instrument's own configuration, written when the sentence is made, which the assistant
        cannot change (instruments.update needs Admin Mode, which it never has). They are the one place a stored number sits in a hidden-
        by-value string while the same number is also readable as a JSON number (instruments.find's bookingConstraints): a stored
        limit of four digits or more that equals a person's Work ID reads [hidden] in the sentence. It is stored, not steered, and the
        assistant can try only the few limits the facility has; stated in the manual. The tests: a fixed sentence for every lookup (and
        the lookups' own messages kept for a person and for an assistant allowed contacts); the reviewer's repro; the "steered numbers"
        walk (the request fixed, the STORED contact varied to each number the answer holds, as a Work ID, an Other ID and a mobile
        number, every answer byte-identical: helpers/differential.js steeredWalk over a database in which a count of four digits is
        reachable from every lookup); the reviewer's place-by-place variation (a stored value equal to what the request holds, at
        every place of every command); and the scan (no digit run of four or more in any text of any answer unless it is verbatim in
        a stored text, over lookups, with a scanner that is itself tested). A lookup with no request in the walk fails a test.
        N1: the exact day/time skip in scrubString had no test; a Work ID written "21:30" must not blank a booking's start time (tested;
        the mutation that removes the skip now fails). N2: a plus tag works both ways: a stored dana+lab@x-example.org also hides
        dana@x-example.org and dana+other@x-example.org (the plain form is a key of its own, the mailbox without its tag is in
        `addresses`); several-part domains and an apostrophe in the local part (o'brien+x@..., also the typographic one; a quotation
        mark in front is tried both ways) are tested; malice.levi+x@, alice.levison+x@ and alice.levi+x@other.org stay as they were.
        N3: "+1 348-530-7984" is hidden whole, the "+" and the country code with the number, however the number is stored (the "+1 [hidden]"
        of the review came from a probe whose own text had a second "+1" in front of the stored "+1 348-530-7984"; tested in six stored
        forms); a stored number WITH its area code is found written with or without separators (03-640-9999 meets 036409999), and one
        without it (640-9999) is hidden where it stands and as "03-[hidden]", but is not found inside an unbroken longer run of digits
        (036409999), because nothing says which digits are the area code: documented, not changed.
      The setting (DEFAULT): "Let the Assistant See Contact Details" on the Assistant Connection card, off by
        default, held in this browser's storage (assistant-bridge-contacts; the demo sandbox has its own, like
        every key). Turning it ON needs Admin Mode (requireAdmin, ADMIN_ACTS, disabled with the usual hint) and a
        confirmation naming the consequence whose red button is Cancel; turning it OFF is open to everyone.
        It applies to the next request without reconnecting. The helper says in one sentence, in its
        instructions and in connector_status, that contact details are hidden unless the person allows
        them in Settings.
      Still visible to the assistant (reported to the owner, NOT hidden): names, labs, departments, positions,
        campus, staff hourly rates, notes (a person's research focus, a project's, a booking's, a milestone's,
        a training record's, a grant's, an instrument's), project details and team, bookings with their
        costs and totals, grants, service entries, custom fields, research outputs with their authors and
        DOIs, the change history's summaries.

## 2. Bookings

B1 (OWNER: tighten). Times: start and end are given together or not at all. A booking with any
    instrument or any staff member must have both. A booking with neither may be time-less (a
    note or a meeting). End must be after start (today's message: 'End time must be after the start time').
B2 (OWNER: tighten). A staff member's billing window: both ends or neither; start before end; and
    inside the booking's own start–end. Neither = the whole booking (unchanged).
B3 (OWNER: tighten). Instrument amount: never negative; for a time-billed instrument
    (cost_unit 'time') the amount is not used and is stored as 0.
B4 (DESIGN). The group discount percent is NEVER an input. Inputs are `groupOrg` and, optionally,
    `groupDiscount: 'apply' | 'revoke'` (Admin Mode only).
      create: percent = the lab's standing discount (DB.getGroupDiscount(groupOrg)), or 0 if revoked.
      edit:   the stored snapshot is kept unless groupOrg changes (→ the new lab's standing
              percent) or `groupDiscount` is sent ('apply' → current standing, 'revoke' → 0).
    `groupOrg` must be '' or a lab the facility knows (a people.organization value, an ORG vocab
    term, or — on edit — the value already stored on this booking). group_org, the discount and
    the pricing tier are all derived from that ONE value, so they cannot disagree.
B5 (OWNER + DESIGN). `manualDiscountPct` 0–100; on create a non-zero value needs Admin Mode; on
    edit a value different from the stored one needs Admin Mode.
B6 (DESIGN). Category: a term on the booking-category list the form uses, or the stored value.
    Exact match. `category_staff_pct` is stored as what was actually billed (capped at 100).
B7 (DESIGN). Grant: must exist and not be retired unless already on this booking. The grant's
    "Allowed Users" list restricts nothing today and does not start to here.
B8 (DESIGN). Attendees / instruments / staff: h.assignable with `current` = the booking's stored
    ids (empty on create); staff with `staff: true`. The "requires a facility staff member" rule
    therefore counts only real staff.
B9 (DESIGN). Repeats: `repeatWeeks` integer ≥ 1 (default 1), `repeatUntil` a date on or after the
    booking date; more than MAX occurrences is refused, and the message states the true limit
    instead of today's always-"53". Every occurrence is conflict-checked before any is written.
B10 (DESIGN). Instrument Maintenance/Down stays a confirmation (code 'instrument-unavailable',
    today's 'Instrument Not Available' / 'Book Anyway' wording), under the same conditions the
    dialogs ask today (create: always; edit: per bookingEditSaveImpl).
B11 (OWNER). A CANCELLED booking is locked for money: an edit that would change start, end,
    instruments or amounts, staff or windows, either discount, groupOrg or category is refused
    (code 'cancelled-locked', message: 'This booking is cancelled. Reinstate it to change its
    times, instruments, staff or billing.'). Title, note, actions, tags, date, project, grant and
    attendees stay editable.
B12 (DESIGN). On edit, pricing keeps today's rule exactly: if no priced input changed, every money
    column and line is written back untouched (a frozen snapshot); if any priced input changed,
    the whole booking is re-priced at current rates. The audit's §4 lists the priced inputs.
B13 (DESIGN). Cancellation follows the CODE, not CLAUDE.md (which is out of date): the Settings
    values cancel_before_start_charge (default 0) and cancel_after_start_charge (default 1) decide
    whether the charge is kept. `bookings.cancel` takes optional `billing: 'keep' | 'waive'`:
      - no attendees, lines or cost (DB.countBookingRefs(id).any false) → confirmation 'delete'
        (danger) and the booking is deleted, exactly as today; outcome 'deleted'.
      - otherwise, when started AND total > 0 AND Admin Mode: `billing` is a CHOICE (h.choice) —
        keep or waive. Without Admin Mode `billing` must be absent or equal to what the rule gives;
        asking for the other is 'admin-required'.
      - otherwise a confirmation 'cancel' with today's exact sentence for that case.
    `bookings.reinstate` re-runs the conflict check (skipNotice as today) and refuses on a clash.
    `bookings.delete` exists only if the dialog has a separate delete path today
    (deleteBookingFromModal) — reproduce whatever rule it has.
B14 (DESIGN). The note is HTML from the rich-text editor: always passed through UI.sanitizeHtml
    before storing. Title, actions and tags are plain text.
B15 (DESIGN). Past dates are allowed (logging a session after the fact is normal).
B16 (DESIGN). Pricing must be callable WITHOUT writing: export a read-only command
    `bookings.price` taking the same inputs as create and returning the full cost breakdown, built
    on the same internal function create/update use. The dialog's live total will call it.
    The 490 / 546.25 / 589.95 figures in test/unit/money.test.js must be reproducible through it.

    Emails and names compare with Commands.fold; mobiles by digits only (7 or more). The people
    lookup searches and returns email and mobile. (A dedicated ID-number field does not exist in
    the data today; adding one is a separate change.) [The ID-number field now exists: see P10.]
P10 (OWNER, 1.15.0; extends P9). A person must have at least one identifier.
    OWNER: "it can be multiple fields, but at least [one] has to be filled. Work ID, phone number,
    or something else you suggest. up to 5 options."
      The five: Email and Mobile (exist), Work ID (`work_id`), ORCID iD (`orcid`) and Other ID
        (`other_id`). DEFAULT: the three new ones, their names, and ORCID as the "something else"
        (a researcher's persistent identifier, usually known) with Other ID as the catch-all. They are
        additive columns on people.
      people.create refuses a person with none of the five (`identifier-required`, field `email`:
        "Give at least one of: email, mobile, work ID, ORCID iD or other ID."). people.update refuses
        only an edit that REMOVES the last identifier of a person who had one; a person stored with
        none stays editable in every other field. projects.create with an inline new PI (it takes all
        five) goes through people.create and inherits the rule, and so do the register-a-person paths
        of the booking and team dialogs, which open the same dialog.
      ORCID (DEFAULT shape): accepted with or without dashes (an en dash or a space between the groups
        too), with an "ORCID:" label in front, and with the https://orcid.org/ address in front and a
        slash after it (any case, lower-case x too), stored as 0000-0000-0000-000X. Anything that is not 15 digits and a
        final digit or X is refused (`invalid-orcid`), and only when the value changes (for the assistant while contact details are
        hidden: whenever the request sends one, D1 and the review of 1.16.0). No checksum.
      Telling people apart: the same Work ID, ORCID iD or Other ID on another person asks exactly as
        the same email or mobile does (`duplicate-contact` under a different name; the namesake
        question says "so this looks like the same person" when one is shared), compared with
        Commands.foldLoose (an ORCID iD in its dashed form; foldLoose is fold without the "_" the
        hidden-character rule, H1, leaves), and on an edit only when that identifier changes. Retired people count. The questions show the identifiers they matched.
      Where the new three belong (DEFAULT): the Add and Edit Person dialogs (one group of five
        boxes), the inline new-PI form of New Project, the Person Profile, the People list's search
        (which now also searches mobile), people.find and people.get (search and return them; an
        ORCID iD is found by any part of its 16 characters, with or without dashes, the same as the
        People screen's search, and in full also as the address or with a label), the full People sheet of the workbook export and the
        Activity Certificate. NOT in a project report's team list (one contact column, email: the
        report is made to be shared and a Work ID is internal). The demo dataset gives every person an
        email and adds Work IDs and two ORCID iDs. The change log blanks a deleted person's typed input
        whole, so the new fields need nothing of their own.

B18 (OWNER, 1.15.0). A new tag typed without Admin Mode is a one-off tag.
    OWNER: adding a new tag while saving a booking does not need Admin Mode, "but it won't stay in
    the vocabulary after this time, and will have a DB flag on it, as unique tag."
      With Admin Mode a new tag joins the BOOKING_TAG list as it always did (and a one-off tag typed
        by someone with Admin Mode becomes an ordinary term). Without Admin Mode, and always for the
        assistant (whatever Admin Mode is in the tab), the tag is kept ON THAT BOOKING and recorded as
        one-off. A tag the list already has is simply used.
      The flag (DEFAULT): a column `vocab.one_off` (0 or 1) on the tag's own vocab row. A tag is one
        word several bookings can carry, so whether it is on the list is a fact about the word; one
        row answers "listed, one-off, or new?", Admin Mode can promote it (one_off = 0) with no
        booking touched, and DB.vocabList, the only reader of the list, needs one more condition.
        A tag already in use on some booking with no row (older data) is "used": every picker has
        always offered it, so it is not one-off.
      A one-off tag is not offered by any tag picker (DB.bookingTagCounts leaves it out), not returned
        by lists.get "booking-tags", and not accepted as an existing term on ANOTHER booking by a
        caller without Admin Mode: there it becomes that booking's own one-off tag again (one row,
        two bookings). The booking that holds it keeps and shows it through every edit (the stored
        value is always allowed), and reports and exports that group by tag read the bookings, so
        they still show it.
      Sent versus changed: only a tag that is NEW TO THAT BOOKING is decided about. An edit that sends
        back the tags the booking already holds promotes nothing, flags nothing and says nothing.
      Settings (DEFAULT): a "Booking Tags" card with the tag list and a separate group "One-Off Tags",
        each with the number of bookings using it; "Keep in List" (Admin Mode, `keep-tag` in
        ADMIN_ACTS) promotes one. A one-off tag no booking uses any more is removed: after a booking
        is saved, or deleted as an empty note, and by Clear All Data.
      The message of a save that made one-off tags says so in one plain sentence, and the result's
        data.oneOffTags names them.
      Other open commands: none adds a term to a managed list. Only bookings.create and bookings.update
        write to the vocab table or call DB.addVocab. Milestones, projects, custom fields and outputs
        refuse a value that is not on its list (h.vocab / h.oneOf); a person's lab and department
        are free text but only through the people commands, which need Admin Mode.

## 3. People, training, projects, milestones

P9 (OWNER, decided after the reviews; replaces G9 for people). A name does not identify a
    person; their email address and mobile number do. Adding a person, or changing a person's
    name, email or mobile, compares them with everyone else on record:
      same name → asks ('duplicate-name') and shows each namesake's lab, email and mobile; if a
        namesake also shares the email or mobile it says this looks like the same person;
      same email or mobile under a different name → asks ('duplicate-contact').
    Emails and names compare with Commands.fold; mobiles by digits only (7 or more). The people
    lookup searches and returns email and mobile. (A dedicated ID-number field does not exist in
    the data today; adding one is a separate change.)
P1 (DESIGN). The PI lives in two places (projects.pi_id and a project_people row with role
    'Principal Investigator'). Commands keep them in step: setting/clearing the PI through
    projects.create/update syncs the membership row exactly as epSave does today;
    `projects.removeMember` of the current PI is refused ('X is the PI of this project. Choose
    another PI first.'); `projects.addMember` of someone already on the team is refused
    ('already-member') rather than overwriting their role; the role 'Principal Investigator'
    cannot be given through addMember.
P2 (DESIGN). `projects.create` accepts either `piId` or an inline `newPi` object carrying exactly
    the fields the New Project dialog's inline person form has; one command, one transaction.
P3 (DESIGN). Every command that used ctx.project takes an explicit `projectId`.
P4 (OWNER: tighten). Dates: a project's end date may not be before its start date; a training
    record's expiry may not be before its trained-on date. (A milestone due before the project's
    start is NOT refused — leave it.)
P5 (DESIGN). Training: trainer ≠ trainee (the form excludes them); trainer/trainee/instrument via
    h.assignable(One). Level from CONST.TRAINING_LEVELS.
P6 (OWNER: tighten). `projects.duplicate` copies only assignees who are not retired (people,
    instruments, milestone owners/instruments); it reports how many it left out in `data`.
    Everything else as today (including not copying the grant).
P7 (DESIGN). Status / priority / milestone status / role: h.vocab or h.oneOf against whatever list
    the form's control is built from, with the stored value allowed on edit.
P8 (DESIGN). Milestone owners and instruments: list semantics per G5, h.assignable with `current`.

## 4. Instruments, grants, service entries, custom fields, outputs

I1 (DESIGN). Instrument status, cost unit, modality: lists per the form; stored value allowed on
    edit — so a legacy status survives an edit instead of being rewritten to 'Available'.
I2 (DESIGN). Supervisors: h.assignable('people', …, { staff: true, current }).
I3 (OWNER + DESIGN). Per-tier rate overrides: Admin Mode; the tier must exist; rate ≥ 0; `null`
    for a tier removes its override. Only sent tiers change.
S1 (DESIGN). Service entry: staff via assignableOne({staff: true}), instrument and grant via
    assignableOne, project via h.project (G8). Date is a real calendar day. qty ≥ 0, rate ≥ 0.
    total = UI.round2(qty * rate), computed by the command, never accepted as input. If `rate` is
    omitted on create and a staff member is given, it defaults to that person's stored rate (what
    the form prefills).
S2 (OWNER). Cancelling a service entry: if total > 0, `billing: 'keep' | 'waive'`; 'waive' needs
    Admin Mode; without Admin Mode the charge is kept (a plain confirmation that says so). Total
    0 → plain confirmation. Reinstate is its own command.
S4 (OWNER, decided after the reviews). Lowering a live service entry's charge needs Admin Mode
    (otherwise the quantity could be set to 0 and the entry cancelled, removing a charge with no
    admin involved). Raising it does not. The total is recomputed only when quantity or rate
    actually changes — sending both back unchanged, as the Edit dialog does, never moves it.
S3 (OWNER, by extension of B11). A cancelled service entry is locked for money: qty and rate
    cannot change until it is reinstated.
O1 (OWNER: tighten; refined by DESIGN after review). Research output: a field the chosen type
    does not use is never validated, and is stored blank when a caller sends a value for it or
    when the type changes to one that does not use it. On an edit that neither sends the field nor
    changes the type, the stored value is left as it is — a note-only edit must not erase a DOI an
    older record holds. A linked file must belong to the same project; an edit may relink or
    unlink within the project.
O2 (DESIGN). Output and custom-field deletes keep today's single danger confirmation.

## 5. Left as today on purpose — do NOT "fix" these; list them in your report if you touch them

- Anyone can pick any lab as a booking's Group/Lab and so get that lab's discount and tier.
- A retired pricing tier still prices new bookings.
- A grant's Allowed Users list restricts nothing.
- No trainer eligibility rule (staff / Super User).
- Person Type 'Facility Staff' and the is_staff flag are independent; rate edits are not admin-gated.
- Project status 'Archived' (a label) and is_archived (the flag) are separate.
- Service entries cannot be deleted.
- There is no recurring series: each occurrence is an independent booking.
- A milestone may be due before its project starts.
- Email addresses are not validated.

## 6. Addenda of release 1.16.1

A1 (OWNER, 1.16.1; addendum). "Every Settings change needs Admin Mode" was not true of the Assistant Connection card: 1.15.0 and 1.16.0 left
    its switch, its port and code, Generate Code, Copy and Show open. OWNER: "fix everything that is fixable." The card is gated like the
    other Settings cards. The particulars are DEFAULT:
      Needs Admin Mode: turning the connection ON (`assistant-on`), Save Connection Settings (`assistant-save`: the port and the pairing
        code), Generate Code (`assistant-code-generate`), Copy (`assistant-code-copy`) and Show (checked in its own handler). All are in
        ADMIN_ACTS and go through requireAdmin; each control is drawn disabled with the usual hint, and the card says so in one line.
      Stays open: turning the connection OFF (`assistant-off`), Hide (the code is hidden again), Deny and Turn Off in the approval dialog, and
        the two switches that were already one-way (contact details and admin requests turn OFF freely).
      A connection that is on is NOT cut when Admin Mode is switched off: switching Admin Mode off is not a request to stop the assistant, and
        every change still waits for an Allow. A request to turn it ON, with Admin Mode off, is refused and the box put back. A connection that
        was turned off for sending hidden characters three times is still turned back on only through Admin Mode (this was already so).
      A code that was shown stays shown when the card is drawn again only while Admin Mode is on.
      Tests: test/browser/assistant-card-admin.spec.js (every control, the dispatcher with the control switched back on from the page, a
        refused click putting the box back, a live connection surviving Admin Mode going off, the sandbox's own state, a read-only tab).

H1 (addendum, 1.16.1: WHO SENDS THE TEXT; DEFAULT, the owner can reverse it). The strict rule defends against planted or covert text, and
    only the assistant sends any. A person at the app pastes ordinary text from Word, the web and chat apps, and the strict position rules
    changed it and recorded a flag against the person (a direction mark after a number or a bracket, a phone number wrapped in isolate
    controls inside a sentence). So the rule depends on the sender: actor `ai` (every request through runExternal) keeps the strict rule
    unchanged; actor `ui` (a person at the app) gets C1 to C3, below. A lookup is never a person's text and is cleaned as before.
      C1  a direction mark (U+200E, U+200F, U+061C) is kept wherever it stands and is never flagged; a run of the SAME mark collapses, silently,
          to one. A run of DIFFERENT marks is kept as it is, to four (the first version collapsed "LRM RLM" to the first, which can flip the
          direction the text reads in).
      C2  a matched pair of direction embedding or isolate controls (U+202A or U+202B to U+202C; U+2066 to U+2068 to U+2069) is KEPT, in place and
          unflagged. The first version DROPPED it; the third review showed that changes how the text reads, because the app draws its text left
          to right with no isolation of its own (a phone number inside Hebrew displayed "4567 123 54 972+", a time range "12:00 - 10:00", "C++"
          "++C"). What is kept: an outermost pair, and pairs properly nested in it to a depth of two, matching in kind and order, spanning at most
          64 characters with no line break and no override among them, round at least one visible character. Anything else in a structure
          (an unmatched or mismatched control, a third level, an override, a line break, a longer span, a stray end) is replaced and flagged as a
          whole. A pair round nothing or round spaces only is dropped silently. IN A BOOKING'S HTML NOTE (round 3) a tag is not text: block tags are
          line breaks, and a pair must sit in ONE text node of one line of one paragraph, so a pair is not kept across a line or paragraph break. The edge rule (up to four controls at each end of a value) still
          drops a pair that wraps the whole value; a pair with one end inside the value is kept whole.
      C3  kept where it does its job (`keptForPerson`): the Arabic number sign before a digit; a joiner or non-joiner right after a virama of
          Devanagari, Bengali, Gurmukhi, Gujarati, Oriya, Tamil, Telugu, Kannada, Malayalam or Sinhala, and a joiner between two letters of
          those scripts; a variation selector after a Han ideograph or a kana; a Mongolian free variation selector after a Mongolian letter.
      Still replaced and flagged for a person: the characters that reorder text, an unmatched, nested or long wrapper, the hidden tag
        characters, and a value of only invisible characters and spaces (a name must not look empty).
      C4  every h.line and h.clean call in every js/commands-<domain>.js names its field, so a flag says which field held the characters; a
          source scan in test/unit/commands-hidden-characters-people.test.js fails for one that does not, and test/unit/commands-field-names.test.js
          requires the name to be a property the same statement reads.
      C5  IDENTIFIER fields never keep a direction character, for either actor (`identifierField` in the core, by field path: a person's email,
          mobile, Work ID, ORCID iD and Other ID, the same five under `newPi`, a project's code and, from round 3, a grant's number and a research output's
          DOI and web address). A kept mark inside an identifier changes what
          it reads as and what is done with it: Email Attendees copied the mark into the address, "054 123<RLM> 4567 89" displayed "054 12389 4567",
          "<RLM>12 34" displayed "34 12". A person's are dropped silently wherever they stand; the
          assistant's are replaced and flagged, the one mark the strict rule keeps at each end of a value included. For both, an override INSIDE the value is
          replaced and flagged ("12" + RLO + "34" stores "12_34"). An embedding or isolate control inside the value is replaced and flagged for the
          assistant and dropped silently for a person ("12" + LRI + "34" + PDI + "56" stores "123456"). For both, up to four direction controls at
          either END of the value (the wrapper a copied value comes in) are removed without a flag (RLO + "1234" + PDF stores "1234"). A stored identifier that holds
          one is left alone until it is changed. The places that hand an identifier on strip hidden characters first (`UI.withoutHidden`): Email Attendees, the project code copy button and, from
          round 3, every export (the People sheet, the Activity Certificate, a project report's PI and team email, project codes, grant numbers, DOIs and
          web addresses; `idv` in js/exports.js). The stored value is never changed.
      C6  A stored text an Edit dialog cannot hold (a carriage return, a NUL, a lone surrogate half: the HTML parser changes them in the control) is
          put back as stored when a person's untouched control sends the changed form (`restoreFormEchoes`); the Group / Lab select is handled in the
          dialog by a mark on the stored option (B19).
      THE COST, stated: a person at the app can now store a direction mark wherever it stands, and a kept mark can carry a hidden bit. The
        assistant cannot (its text is judged by the strict rule, and the approval dialog shows each such character in its request as a
        visible marker). fold and foldLoose still drop every one of these characters, so a kept mark cannot make two names differ.
        A kept PAIR adds the same kind of residual (whether a pair stands or not is a bit a person can choose); it is bounded by the 64-character,
        depth-two rule above. The contact hiding reads the text through a view that drops these characters, so a contact value wrapped in a kept
        pair is still hidden from the assistant (test/unit/commands-hidden-characters-pairs.test.js).
      To reverse it: make `person` false in `cleanDeep`, in `h.cleanText` and in `settle` (js/commands.js); the strict rule is then the only rule
        again. (`settle` re-cleans text a handler built for the actor, so it must follow, or a kept mark would be flagged there.)

D1 (addendum, 1.16.1: the join class closed). The sixth review found that a sentence made of the code's own words and a stored text was hidden by
    value as ONE string, and a contact value is compared by its letters and digits with spaces and punctuation ignored, so an Other ID
    "ON1220" ran across the word "on" and the start of a stored title "1220 review": the title read [hidden] exactly when it was that title.
    A stored limit of four digits that equals a Work ID read [hidden] inside a clash sentence for the same reason. DECISION (DEFAULT,
    structural): a fixed word and a stored text, or a stored number, are never scrubbed as one string.
      While contacts are hidden a clash is not a sentence. `bookings.conflicts` gives `clashes` and `byDate[].clashes` (`findClashes` in
        commands-bookings.js; a person still reads `findConflicts`, the same sentences as always): a kind, the fixed sentence for the kind
        (`CLASH_SAYS`), the stored instrument or staff name, title and times each as a text of its own, and the limit as a JSON number; the
        instruments marked Maintenance or Down come as `unavailable`. `existingOverlap` is a fixed sentence of the code (`assistantFixed`).
      `assistantFixed` names the places where the code wrote the text (a kind, a weekday, a status word); it is given as it is and never hidden by
        value. Wording that holds stored text (a refusal listing the labs, a list of allowed values) is given in PIECES (`pieces`, `noteText` in
        the core): the words as they are, each stored text hidden on its own. test/unit/commands-data-minimisation-joins.test.js walks every join
        of one to three adjacent pieces of every answer, plants it as a Work ID, an Other ID and a mobile number, and requires the answer not to
        change by a byte; a source scan fails for an `assistant: { message }` built from a template string or a join.
      Lists the assistant reads are sorted by the text it is shown (`byShown`); round 3 made the tie-breaks explicit so a stored hidden value never
        ranks a row: the shown text compared case-sensitively, then the shown fields, then the id, and by position only when the whole shown row is
        identical. The database's own order stands for everyone else.
        An id filter that names a record that does not exist is refused `not-found` (`needIds`). A plus-tagged mailbox is found by a walk that is
        linear in the text (`plusAddresses`; round 3: a tagged address after an apostrophe is hidden whatever its length). A stored contact has a length
        bound when it CHANGES: an email over 254 characters and an ID or a phone number over 100 are refused, and a stored value over the bound stays
        editable until that field changes.
      SUPERSEDES the fourth review's "Left, and stored" about the clash sentences' limits: a stored limit is a number now, so it can no longer be
        told by a Work ID. The invariant (no number inside a string that is scrubbed by value) holds without that exception.
      WHAT STAYS, inherent, one sentence each: a change a person approves that writes a guess and is read back can confirm it; the person's own
        Allow or Deny is something the assistant learns from; a lab, list term, project code or custom-field name that itself holds a contact
        value is accepted or refused by equality with the stored name; a status, sample or category already on a record is accepted for that record
        and refused for another, which a trial run can tell; a phone number written exactly like a date inside a note is shown as the date it
        resembles; a 7-digit number stored without its area code is not found inside a longer unbroken run of digits; disguised spellings and people
        never registered or deleted for good are not recognised; an ID that is an ordinary word hides that word in every stored text (N1).

B (bookings, addendum 1.16.1; DEFAULT). The booking dialog and the commands agree about shapes an older version allowed.
    B19  (third review) The dialog selects the lab the booking holds by a MARK on its option (`data-stored`), never by the text, and sends the
         stored text verbatim while that option is the chosen one: a lab stored with a carriage return or a NUL byte cannot be carried by an HTML
         attribute, so a select matched by text found no option and an unrelated edit blanked the lab and re-priced the booking. Before that,
         moving a booking from a lab stored with a stray space ("BioLab ") to the listed lab ("BioLab") is a real change of lab and re-prices the
         booking. The Edit dialog sends the lab as stored until a person picks another, so only an exact echo of the stored text keeps the stored
         lab (`labRaw` in `overlay`, the fifth argument of `checkLab`); for a person a value that equals the stored text only after trimming and
         is exactly a listed lab is a deliberate move; a save that leaves the lab alone changes nothing. For the assistant the same trimmed
         spelling is a choice between two labs that differ only by spaces, which it cannot make: it is told to leave the lab out.
         EDGE-WHITESPACE LABS (round 3): when two labs on the list differ only by blank space at an edge ("BioLab" at 20 percent and "BioLab<NBSP>"
         at 7 percent, both listed), the person's pick is the OPTION's exact text, and the command honours it (a value that is exactly a listed lab
         is that lab, whichever lab its trimmed form would match). The dialog tells the two apart (`UI.visibleText(lab, { edges: true })`:
         `BioLab[U+00A0]`, `CrLab[CR]`; the option value stays the exact text) in the Group / Lab list of both booking dialogs, in the person's lab
         list and in the cost panel's "Group discount" line, and asks `bookings.price` with that exact text before Save.
    B20  `bookings.conflicts` for an edit (`excludeId`) whose date, times, instruments and staff did not move reports no clash, as `bookings.update`
         does not check that slot; if the booking already overlaps another live booking it adds `existingOverlap`, a note and not a clash
         (`holdsOverlap`, built on `findClashes`). The dialog shows the note in place of "No conflicts with existing bookings."
    B21  A time stored without its leading zero ("9:00") is the same time as "09:00" (`padTime`, `sameStoredTime`, `PADDED` in the overlap
         SQL): the dialog shows 09:00 and an unrelated edit leaves the stored text and the price alone; a time a person really changes is stored
         padded. A stored text that is not a time at all ("9:7") is shown blank with its stored text beside it ("Stored: 9:7 \u2014 not a time; type a time to
         replace it.", a hint the 1.16.1 release only claimed and the third review found missing) and left out of what is sent while untouched,
         for the booking's own start and end and for each staff window. It can be cleared: typing in the booking's own box and clearing it sends
         the blank. THE BOTH-BLANK RULE (round 3): a booking needs both times or neither, and two blank boxes do not show that one holds a stored
         text. For the booking's own times, when one end is such a kept text and the OTHER end is cleared, both are sent blank. For a staff window,
         when the window holds such a text, EITHER end is cleared and BOTH boxes are blank, both are sent blank (the whole booking window), the
         cleared box being the one that holds the text or the other. A box that holds a time is always sent as it reads: a typed time is
         never thrown away, and a window left with one end is refused by the command, which the dialog lists under the total before Save. A booking with instruments or staff must have times: the dialog says so under the total before Save
         (`bookings.price`'s `problems`) and marks both boxes, and Save refuses with the command's own answer; the manual says "type a time". A kept
         text beside a typed time is sent as it stands and the command decides. The hint shows the stored text as `UI.visibleText` does (hidden
         characters as markers, `[RLO]`) inside <bdi>, so a stored override cannot reverse its own words. The live clash line and the live price are
         asked with the same fields as Save: a field the dialog cannot show is LEFT OUT (the command takes the stored value), never sent blank.
         The Calendar's month cell lists its chips by `UI.timeOrderKey` and shows `UI.timeShown`. A staff entry that leaves out its start or end keeps what is stored for a person already on the booking, and a blank one is
         still the whole booking window. Every ORDER BY on a time column goes through `DB.timeOrder`, the one padded expression (the Dashboard's
         agenda listed "9:00" after "23:30").
    B22  Today's Agenda (the dialog and the Dashboard card) marks a cancelled booking, with one badge helper (`UI.cancelledBadge`: the same label,
         class and tooltip on the card, in the dialog, in a project's bookings and in a person's and an instrument's activity; a service entry's mark is
         `UI.cancelledEntryBadge`, the same label, class and tooltip worded for an entry, on the project and on the Reports screen); the project pickers of the booking dialogs mark an archived
         project; a booking keeps a grant that is no longer on record ("Grant no longer on record").

B18 addendum (OWNER, 1.18.0). Owner's request 2026-12-09: managed lists other than booking tags can be extended by `lists.add`, Admin Mode only; booking tags keep B18.
      `lists.add { name, value }` (js/commands-lists.js) takes the lists that had "+ Add New" in a form (project status, funding source, project role, modality,
        sample type, position, cost unit, booking category, service unit, research output type) and never a fixed list, the labs, the pricing tiers or the
        booking tags. It is the same rule as the old button: one line, not empty, never "Other", refused when the list already has the term (compared with
        `foldLoose`: another capital, accent or hidden character is the same term), and a built-in term the facility hid is shown again instead of added
        twice. The Settings "Lists" card and the dialogs' "+ Add New" call it; so does the assistant, through the usual Allow. The vocab table is written by
        commands-bookings.js (B18) and commands-lists.js only.
      DEFAULT (the owner may reverse it): a custom term a facility added earlier that equals one of the five new built-in modalities (3D printing -
        FDM, 3D printing - Resin, Image analysis, Micro-CT, Sample prep) apart from a capital, an accent or a hidden character is not shown a second time:
        `DB.vocabList` leaves a custom term out of the MODALITY list when it is `foldLoose`-equal to a built-in that is shown (only that list: ruling P1 and others read the other lists as the facility wrote them). The
        stored row stays; bookings and projects that hold the old spelling keep it (the stored value is always allowed).

S5 (OWNER, issue #72, 2026-12-09): service entries bill staff time like a booking's staff line. Facility policy bills staff time per hour or any
      part of an hour. A service entry with a staff member and the unit hour is billed `UI.billableStaffHours(quantity) x rate` (the booking rule
      itself, not a copy: at least 1 hour, rounded up to a whole hour, 0 stays 0); the typed quantity is stored as the hours WORKED and the billed
      hours beside it (`service_entries.billed_hours`). Rounding is per entry, never on a sum. Every other entry keeps `quantity x rate` and stores
      no billed hours. `serviceEntries.create` / `update` return `data.total`, `data.workedHours`, `data.billedHours` (JSON numbers, or null) and
      `data.exactHours`; the read-only `serviceEntries.price` answers the same figures for the dialog's live "worked 0.4 h · billed 1 h" line.
      A per-entry opt-out (`exactHours: true`, stored `service_entries.exact_hours`, the dialog's "Bill Exact Hours") bills the hours as worked;
      every service-entry command needs Admin Mode (A1), so the opt-out does too. S3 now locks the opt-out with the quantity and the rate.
      DEFAULTS (the owner may reverse each):
      - "Unit hour" is the term `hour` compared with `foldLoose` (any capitals; a hidden character ignored), and a BLANK unit, which the list
        documents as hour. That loose match only matters for a unit ALREADY STORED (by an older version, or a stored term the list keeps):
        a create or an edit that sends a unit is first checked against the Service Entry Unit list, so `HOUR` or `Hour` sent there is refused
        `invalid-value`, and a blank unit sent on a create is stored as `hour`. A custom term ("hours", "hr", "staff hour") is NOT hour: such entries keep quantity x rate.
      - "Has a staff member" is a person on record: an entry that still holds the id of someone since deleted is billed as having none.
      - The opt-out is named `exactHours` in the command input (boolean, default false; left out on an edit = keep what is stored).
      - Removing the staff member from an entry bills it again as quantity x rate (the rule no longer applies), and adding one bills it by the
        rule; changing one staff member for another does NOT bill it again (the rate does not follow the staff member either, as before).
      - When an existing entry is billed again ("sent versus changed", S4): only when its quantity or rate really changes, or the rule's MODE
        changes: a staff member added or removed, the unit moved to or from hour, `exactHours` switched. A description, date, project, grant or
        instrument edit, one staff member for another, or one non-hour unit for another keeps the saved total and billed hours exactly. So an
        entry saved before this rule keeps its saved total (and no billed hours) until one of those changes; nothing is migrated.
      - A cancelled entry: its quantity, rate and `exactHours` are refused (`cancelled-locked`), and its saved total and billed hours never move
        while it is cancelled; they are kept without being checked again, so a cancelled entry stored in an older shape (a negative rate, a
        quantity too large to multiply) stays editable.
      - (DEFAULT, the orchestrator's ruling after review, 2026-12-09.) On a cancelled entry an edit that would SWITCH the hour rule on or off
        is refused `cancelled-locked` too, because it is a change to how the entry is billed: a staff member added to or removed from an entry in
        hours (field `staffId`), or the unit moved to or from hour on an entry with a staff member (field `unit`). Allowed, it used up the
        change of mode while the money was frozen, and after reinstating the entry was billed under the wrong rule for good (staff + hour, 0.4 h
        at 100, cancelled, unit set to sample, reinstated: unit sample, total 100, 1 billed hour). Swapping one staff member for another and moving
        between two units that are not hour stay open, as S3 left them. Reinstating unlocks all of it. Not chosen: working out the mode from
        `billed_hours IS NULL`, because an entry saved before the rule has none and must not be billed again by an unrelated edit.
      - A LIVE entry stored in an older shape (a negative rate) that an edit bills again (a figure or the mode changes) is checked like a new
        one and refused (`negative`), as a booking is when an edit re-prices it: only an edit that leaves the price alone may leave the shape
        alone.
      - Display: "worked 0.4 h · billed 1 h" (" (exact)" after it for the opt-out) under the quantity on the Project Costs card and the Reports
        screen and under the dialog's total; a "Billed Hours" column after Unit in every XLSX sheet of service entries (blank for an entry with
        no billed hours: the hours the saved charge was worked out from, billed hours x rate; the Total column shows what counts toward costs, so a
        cancelled entry whose charge was waived shows 0 there beside its billed hours); the same text in brackets after the quantity in DOCX and PDF.
      - The demo's seeded staff entry (2 hours of Tom Alvarez at 80) stores 2 billed hours; its total is unchanged.

Left as they are, by decision (release 1.16.1; do NOT "fix" these without the owner):
- "Apply" the lab's group discount on a booking whose lab is a variant spelling of a listed lab writes 0 percent, and the dialog says so.
- A save that changes nothing else still trims stray spaces and line breaks from the single-line fields it sends.
- The policy questions the owner has not ruled on stay at their DEFAULT: who sends the text (H1 above), and which of the fields the assistant
  still reads (names, labs, departments, positions, notes, projects, bookings, costs, staff rates, grants) should also be hidden from it.

## 7. Category default discount (issue #71, owner's request 2026-12-09)

C1 (OWNER) A booking category may carry a DEFAULT DISCOUNT (`category_policies.default_discount_pct`, 0-100, beside `staff_pct`), edited on the
     Settings Category Billing card. A booking of that category gets it as its own line, "Category discount", separate from the lab's and the
     manual discount; overhead and tax are worked out on what remains, so a consult discounted 100 percent totals 0 and still shows what
     the time was worth. (The issue asked for staff AND instrument lines; the owner's answer to Q1, C5 below, limits it to staff lines
     unless an admin approves the instruments of one booking.) The percent and the amount are stored on the booking (`meetings.category_discount_pct`,
     `category_discount_amt`) like every other priced input (B12): a later change of the category's default never moves a saved booking.
C2 (OWNER) `bookings.create` / `bookings.update` take `categoryDiscount: "apply" | "revoke"`, Admin Mode only (`h.admin`, the same pattern as
     `groupDiscount`). A revoked booking bills normally; why is written in the booking's note (the dialog's toast says so; the command does not
     require it). The dialog offers Revoke / Apply in Admin Mode.
C3 (OWNER) `categories.get` (open, read-only: every category's policy, or one) and `categories.update` (Admin Mode, `h.admin` first) are commands,
     so the assistant reads and requests the same change as the Settings card, which now saves through `categories.update`.
C5 (OWNER, 2026-12-10, answering Q1 below) "instruments are always charged, no discount, unless an admin approves it." A category's default
     discount is taken off a booking's STAFF lines only. Its instrument lines (time-billed and per-unit) are charged in full; the lab's and
     the manual discount on them work as before. Admin Mode can approve the category discount on the instrument lines of ONE booking:
     `bookings.create` / `bookings.update` take `categoryDiscountInstruments: true | false` (`h.admin` whenever it differs from what the
     booking would otherwise hold, either way), stored as `meetings.category_discount_instruments` (1 = approved; 0 or NULL = not approved,
     which is what every booking saved before reads as). It is a priced input (B12): an unrelated edit never changes it, a change of it
     re-prices the booking, B11 locks it on a cancelled booking and B17 still applies. The approved part is a percent of what the lab's and
     the manual discount left of the instrument lines. An approval covers that instrument charge as it stood when Admin Mode approved it
     (or last kept it): a re-price that RAISES it drops the approval unless Admin Mode keeps it (D-o); one that keeps it or lowers it does not.
C4 (OWNER) The Reports screen, the exports and the project's Project Costs card show the gross value and the category discount, so the value of
     facility time given free can be reported per lab and per project.

DEFAULT (the owner may reverse each):
  D-a Order: the category discount comes AFTER the lab's and the manual discount. On the staff lines it is a plain percent of the staff
      total (the lab's and the manual discount never touch staff time). On the instrument lines, only when an admin approved it (C5), it is
      a percent of what the lab's and the manual discount left of them (time-billed and per-unit). With no lab or manual discount the order
      makes no difference.
  D-b Seeding: only a database CREATED by this version (the app opened for the first time, the demo sandbox's first visit) starts with
      consult at 100 percent. Every other database gets 0 for every category: an existing installation, an older backup restored, and a
      database so old that it had no Category Billing table at all (that table is then created by the upgrade without the new column, and
      the column is added afterwards with 0). Clear All Data does not reset Category Billing (it never resets the policy tables: it empties
      the records and keeps the facility's settings), so a cleared database keeps whatever default discounts it had. To turn it on for an
      upgraded installation: Admin Mode on, Settings -> Category Billing -> Default Discount % of consult = 100 -> Save Category Billing; only
      bookings created, or moved into the consult category, from then on get it.
  D-c A booking saved before this release has no category discount (its columns are empty and read as 0). An edit that re-prices it (times,
      staff, instruments, lab, a discount) keeps 0; only a change of its category, or Apply in Admin Mode, gives it the category's default.
      So an old consult is never made free by an unrelated edit.
  D-d The percent is taken from the category when the booking is created or its category changes (a new category brings ITS default, like a
      new lab brings its discount, without Admin Mode); otherwise the booking keeps the percent it was saved with when it is re-priced. B17 still
      applies: lowering the total of a started booking (a change to a category with a discount included) needs Admin Mode.
  D-e B11: a cancelled booking's category discount is locked with the rest of its money (Revoke / Apply, and an approval for the
      instruments, are `cancelled-locked`).
  D-k (C5) A change of the booking's category DROPS an approval for the instruments: it was given for the old category's discount. The new
      category's default then covers staff time only, unless the same request (Admin Mode) sends `categoryDiscountInstruments: true` again.
      The drop needs no Admin Mode (it only ever raises the bill, like a change of lab bringing the new lab's discount).
  D-l (C5) `categoryDiscount: "revoke"` removes the whole category discount, the approval for the instruments with it; a request that sends
      "revoke" together with `categoryDiscountInstruments: true` is refused (`invalid-value`). `"apply"` puts the category's percent back but
      not an approval that was dropped: that is its own decision.
  D-m (C5) Sending the approval a booking already holds (true on an approved booking, false on one that is not) is no decision and needs no
      Admin Mode, so an echo of the stored value never refuses. The booking dialog sends it only when Include / Exclude Instruments was
      clicked; a change of category in the dialog forgets the click.
  D-n (C5) Reports, exports and Project Costs are unchanged in meaning: "Given free" and the Category Discount columns are the stored
      category discount amount, which is now usually staff time only (staff and instruments where an admin approved it).
  D-o (C5, review of 8881463) An approval covers the instruments' charge AS IT STOOD when Admin Mode approved it or last kept it. The charge
      compared is the one the approval discounts: instrument time plus per-unit amounts, less the lab's and the manual discount on instrument
      time (`instrTime + instrAmount - discountAmt`). It is compared through what the approval TAKES OFF it (the category percent of it): for
      the edit, the instrument part of the category discount at today's rates (`categoryInstrumentDiscountAmt`); for the stored booking, the
      instrument part it was saved with (`meetings.category_instrument_discount_amt`, written on every priced save and kept with the price,
      B12). The two are compared in WHOLE CENTS, as stored: a rise is "after, in cents, greater than before, in cents", nothing finer. Each part
      of the category discount is rounded to cents on its own from its own figures, so the instrument part never depends on the staff lines and
      an edit of the staff alone can never read as a rise (third review: the part had been derived as the whole less the staff part, which moved
      by a cent either way when only the staff changed). A booking that holds an approval but no stored part (saved by an interim build of this
      release) has it derived as those builds did, which can be a cent off: a known limit. Nothing
      on the stored side is re-worked from an instrument's CURRENT unit, rate or tier (second review of 1b39c11: re-sorting the saved
      instrument lines by today's unit read the stored charge too high after an admin moved an instrument from time to per-unit, and an edit
      without Admin Mode then doubled the instruments' discount). Comparing the amount taken off is comparing the charge, because the percent
      cannot move under an approval kept without Admin Mode: it changes only with the category (which drops the approval, D-k) or with
      "apply" / "revoke" (Admin Mode; "revoke" drops it, D-l). On an edit of a booking that holds an approval and would otherwise keep it (same category, no "revoke"), when the edit
      re-prices the booking (B12) and that charge RISES (an instrument added, a longer booking with a time-billed instrument, a larger per-unit
      amount, a lab with a smaller discount, a rate or tier rate that went up since it was saved):
        - with Admin Mode the approval is kept, and keeping it is an Admin Mode decision (`h.admin`: the assistant's request is marked as
          needing Admin Mode and the person is asked "Only Admin Mode can keep the category discount on a booking's instruments when their
          charge goes up");
        - without Admin Mode it is DROPPED (stored 0) and the instruments are charged in full. The edit is not refused, so a person without
          Admin Mode can still lengthen a booking; dropping only ever raises the total, so B17 (lowering a started booking's total needs
          Admin Mode) has nothing to say, and B11 already locks a cancelled booking's money. Sending `categoryDiscountInstruments: true`
          again without Admin Mode on such an edit is NOT an echo (D-m): it is `admin-required`, nothing written. The booking dialog sends
          the value only after Include / Exclude Instruments, which are drawn in Admin Mode only; it sends it without Admin Mode only when
          Admin Mode was switched off in another tab after the click. Then `bookings.price` says `categoryInstrumentsNeedsAdmin`
          and the dialog says, before Save, that saving needs Admin Mode, with Undo Instruments Choice (which forgets the click).
      An edit that leaves that charge as it is or lowers it (the amount taken off the instruments, in whole cents as stored, not larger) keeps the
      approval for anyone, and the approval then covers the lower charge (a
      later rise is measured from it). `bookings.price` gives the same answer as Save for the Admin Mode it is asked with
      (`categoryInstrumentsDropped`, `categoryInstrumentsNeedsAdmin`); the booking dialog asks it with the Admin Mode the tab has at that
      moment and asks again whenever Admin Mode is switched in another tab (the same tab's switch cannot be reached while the dialog is open), so
      its panel shows what Save will do. It says, under the
      instruments' line, that the approval no longer applies because the instrument charge went up. The approval dialog shows the drop under
      Also Changes, as it shows D-k's. Without Admin Mode no edit or sequence of edits takes more off the instruments than an admin approved (in whole cents, as stored),
      whatever an admin changed in between (an instrument's unit or rate, a lab's standing discount, a tier or a tier rate) (a test).
  D-f "Same as assisted session" (`follow_assisted`, training only) links the staff percent and not the default discount.
  D-g `categories.update` checks a percent's range (0-100) only when it changes, so a policy stored by an older version stays editable; it
      refuses `followAssisted: true` for any category but training. The Settings card saves every changed row in ONE command,
      `categories.updateAll` (Admin Mode; every row checked by the same rules first, then each saved as a `categories.update` step, in one
      transaction), so a refused row means nothing is saved. It is `internal`: the assistant changes one category at a time with
      `categories.update`, through the approval dialog.
  D-h "Given free" in the reports is the sum of the stored category discount amounts (before overhead and tax) of the bookings that count under
      the Project Costs rule (a waived cancellation counts 0). "Gross value" is the stored subtotal (the line charges before any discount) under
      the same rule; a service entry's gross is its total. A booking saved before this release counts 0 given free. Both are measured BEFORE
      overhead and tax while Total Cost is after both, so Gross Value - Given Free is not Total Cost; every heading and hint says so.
  D-i The "Bookings & Costs" sheet (the invoice view) shows a booking's Category Disc % and Category Discount as it was priced, like its
      Subtotal, Before Tax and discount columns, and does NOT zero them for a "Cancelled (waived)" row; only Charged Total is zeroed (the
      sheet's convention). The Notes sheet says so and how to reconcile the column with the Reports figure (leave out the waived rows).
  D-j The approval dialog reads a discount's "apply" / "revoke" (the lab's and the category's alike) as an instruction: Typed is the
      instruction, Will Be the percent it leaves, and when that percent is what the booking already holds the row says the instruction changes
      nothing (instead of "What is stored is not what was typed").

Q1 ANSWERED BY THE OWNER (2026-12-10): "instruments are always charged, no discount, unless an admin approves it."
  The question was: without Admin Mode anyone may pick a booking's category, and as first built the category's default discount covered
  instrument time too, so an 8-hour instrument booking at 180 an hour made as a "consult" totalled 0 while a manual discount of any size
  needed Admin Mode. The owner chose option (b) in this form: the default covers staff lines only, and the instrument lines of a booking are
  discounted by the category only when Admin Mode approves it for that booking. Built as C5 with the DEFAULTs D-k to D-o above; pinned by
  "THE OWNER'S RULING ON Q1" in test/unit/commands-category-discount.test.js (without Admin Mode no sequence of create, category change and
  edit discounts an instrument line through the category, and, from a booking an admin approved, none discounts more instrument charge than
  was approved).
