/* commands-people.js — People: add, edit, retire-or-delete, restore.
 *
 * The rules here used to live in pSave / pEditSave / retirePerson / restorePerson in app.js, mixed
 * with reading the dialog and showing toasts. Those functions now only read their fields and call
 * these commands. Message wording is kept exactly as the dialogs had it.
 */
(function (global) {
  'use strict';

  const Commands = global.Commands;
  const DB = global.DB;

  // Every editable column, in one place: the field an outside caller sends, and the column it
  // lands in. people.create and people.update both read this, so a field added later cannot be
  // accepted by one and forgotten by the other.
  const FIELDS = {
    name: { type: 'string', description: 'Full name. Required when adding a person; an edit cannot make it blank.' },
    type: { type: 'string', description: 'Position / Role — a term from the facility\'s Position / Role list (for example PhD, Postdoc, PI, Facility Staff), or blank.' },
    organization: { type: 'string', description: 'Lab / Group / Company. Free text; a new name creates a new lab.' },
    department: { type: 'string', description: 'Department. Free text.' },
    email: { type: 'string', description: 'Email address, at most 254 characters. One of the five identifiers (email, mobile, workId, orcid, otherId): a person needs at least one.' },
    mobile: { type: 'string', description: 'Mobile phone number, at most 100 characters. One of the five identifiers.' },
    workId: { type: 'string', description: 'Work ID: the person\'s employee, student or staff number at their institution, at most 100 characters. One of the five identifiers.' },
    orcid: { type: 'string', description: 'ORCID iD: 16 characters (15 digits and a final digit or X), written with or without dashes or the https://orcid.org/ address in front; it is stored as 0000-0000-0000-000X. Anything else is refused. One of the five identifiers.' },
    otherId: { type: 'string', description: 'Any other identifier (for example a national ID number or a visitor badge), at most 100 characters. One of the five identifiers.' },
    campus: { type: 'string', description: 'Campus.' },
    note: { type: 'string', description: 'Research focus notes.' },
    isStaff: { type: 'boolean', description: 'True for facility staff, who can be assigned to bookings and billed by the hour. False for researchers and lab members.' },
    rate: { type: 'number', description: 'Hourly rate, used only for facility staff. Cannot be negative.' }
  };

  // Stored row → the same shape a caller sends, so an edit can overlay "what was sent" on "what is
  // stored" and validate the whole record, not just the changed part.
  function fromRow(p) {
    return {
      name: p.name || '', type: p.type || '', organization: p.organization || '', department: p.department || '',
      email: p.email || '', mobile: p.mobile || '', campus: p.campus || '', note: p.note || '',
      workId: p.work_id || '', orcid: p.orcid || '', otherId: p.other_id || '',
      isStaff: !!p.is_staff, rate: Number(p.rate) || 0
    };
  }

  /* A person must have at least one way to be told apart from another (owner's ruling P10): an
     email address, a mobile number, a Work ID, an ORCID iD or an Other ID. Any one will do. */
  const IDENTIFIER_COLUMNS = ['email', 'mobile', 'work_id', 'orcid', 'other_id'];
  const hasIdentifier = (row) => IDENTIFIER_COLUMNS.some((c) => String(row[c] == null ? '' : row[c]).trim() !== '');
  const NEEDS_IDENTIFIER = 'Give at least one of: email, mobile, work ID, ORCID iD or other ID.';

  // An ORCID is compared and stored in its dashed form; a stored value that is not one (it cannot
  // be, unless it came from outside) is compared as the text it is.
  const orcidKey = (v) => Commands.normalizeOrcid(v) || Commands.fold(v);

  /* The Lab / Group of a person. Like every box it is a single line, trimmed; but two labs on record may differ only by spaces at an edge ("BioLab" and
     "BioLab" + a no-break space: a different lab, another discount, ruling B19), and trimming would turn the one into the other. For a person at the app,
     text that arrives EXACTLY as a lab the facility already has is that lab, picked again, and is kept as it is (third review of 1.16.1); that also keeps a
     stored lab whose text has an edge space exactly as it is when an Edit dialog sends it back. The assistant sends values without spaces around them,
     so for it the value is trimmed as ever. */
  function labText(raw, h) {
    const text = h.line(raw, 'organization');
    if (h.ctx.actor !== 'ai' && typeof raw === 'string' && raw !== text && Commands.knownLabs().includes(raw)) return raw;
    return text;
  }

  // The checks both add and edit make. Returns the values ready to store.
  function validate(v, h, current, patch) {
    // Every field of the Add / Edit Person dialogs is a single-line box, so a value is trimmed and
    // loses any line break a caller put in it (a box like that cannot hold one). The core's own
    // h.line does it, so what it removes can never join into a hidden character unnoticed.
    const clean = (x, field) => h.line(x, field);
    const name = clean(v.name, 'name');
    if (!name) h.fail('required', 'Name required', 'name');
    const rate = Number(v.rate) || 0;
    // Judged on what changed: an older record that already holds a negative rate stays editable.
    if (rate < 0 && !(current && rate === (Number(current.rate) || 0))) h.fail('negative', 'Rate cannot be negative', 'rate');

    // The ORCID iD is stored in its dashed form. It is checked only when it CHANGES: a value the
    // record already holds comes back untouched, whatever shape it has.
    // One exception (owner's ruling D1): for an outside caller whose contact details are hidden, a value that is SENT is checked
    // whether or not it equals the stored one. "Only when it changes" would answer ok to a guess that matches a stored value of an
    // older, malformed shape and refuse a wrong guess of the same shape: a dry run, with no Allow, would confirm the guess.
    let orcid = clean(v.orcid, 'orcid');
    // (`patch` is what the caller sent: an edit that does not mention the ORCID iD leaves the stored one alone, as always.)
    const checkEverySent = h.ctx.actor === 'ai' && h.ctx.contactsHidden === true && !!patch && Object.prototype.hasOwnProperty.call(patch, 'orcid');
    if (orcid && (checkEverySent || !(current && orcidKey(orcid) === orcidKey(current.orcid)))) {
      orcid = Commands.normalizeOrcid(orcid);
      if (!orcid) h.fail('invalid-orcid', 'ORCID iD must be 16 characters: 15 digits and a final digit or X, for example 0000-0002-1825-0097.', 'orcid');
    } else if (orcid) orcid = current.orcid;

    const out = {
      name,
      type: h.vocab('PERSON_TYPES', clean(v.type, 'type'), { field: 'type', label: 'Position / Role', current: current ? current.type : null }),
      organization: labText(v.organization, h), department: clean(v.department, 'department'), email: clean(v.email, 'email'),
      mobile: clean(v.mobile, 'mobile'), campus: clean(v.campus, 'campus'), note: clean(v.note, 'note'),
      workId: clean(v.workId, 'workId'), orcid, otherId: clean(v.otherId, 'otherId'),
      isStaff: v.isStaff ? 1 : 0, rate
    };
    // How long an identifier may be (third review of 1.16.1): the longest an email address can be, and a generous length for a number or an ID.
    // The scrubber that hides contact details looks for every stored value in every text it returns, so the length of a stored value is a
    // cost; a value this long is not a real one. Judged on what CHANGED, like every rule on an edit: a longer value an older version stored
    // stays as it is, stays editable in every other field, and is still hidden (the scrubber handles it in linear time). For the assistant while contact
    // details are hidden the limit applies whenever the request SENDS the field (see below).
    [['email', 254, 'Email address'], ['mobile', 100, 'Mobile number'], ['workId', 100, 'Work ID'], ['otherId', 100, 'Other ID']].forEach(([field, max, label]) => {
      if (out[field].length <= max) return;
      const was = current ? fromRow(current)[field] : null;
      // Owner's ruling D1, as for the ORCID iD above: for an outside caller whose contact details are hidden a value that is SENT is
      // checked even when it equals the stored one, or a dry run (no Allow) would answer ok to the right guess and too-long to a wrong
      // one of the same length. A person at the app keeps the exemption.
      const sentByHiddenCaller = h.ctx.actor === 'ai' && h.ctx.contactsHidden === true && !!patch && Object.prototype.hasOwnProperty.call(patch, field);
      if (!sentByHiddenCaller && was !== null && (out[field] === was || out[field] === String(was).trim())) return;
      h.fail('too-long', `${label} can be at most ${max} characters`, field);
    });
    // A new person needs one identifier. An edit is refused only when it takes away the LAST one a
    // person had: someone saved before this rule (with none) stays editable in every other field.
    const nowHas = hasIdentifier({ email: out.email, mobile: out.mobile, work_id: out.workId, orcid: out.orcid, other_id: out.otherId });
    if (!nowHas && (!current || hasIdentifier(current))) h.fail('identifier-required', NEEDS_IDENTIFIER, 'email');
    return out;
  }

  /* Telling people apart (owner's decision). Two people can share a name, so a name alone does
     not identify anyone — the email address and the mobile number do. Before a person is added,
     or an edit changes their name, email or mobile, everyone else on record is compared:

       same name            → 'duplicate-name': asks, and SHOWS each namesake's lab, email and
                              mobile so the person deciding can see whether this is someone new.
                              If a namesake also has the same email or mobile, it says so —
                              that is almost certainly the same person.
       same email or mobile → 'duplicate-contact': asks even though the name differs (a second
       under another name     record for one person under a married name, a nickname, a typo).

     Names and emails are compared with Commands.fold (accents, case, stray direction marks);
     mobile numbers by their digits alone, so 050-123 4567 and 0501234567 are the same number.
     A mobile shorter than 7 digits is too short to identify anyone and is not compared.
     Retired people count: they are still on record, and restoring one is usually what is wanted. */
  const digits = (v) => String(v == null ? '' : v).replace(/\D+/g, '');

  function describe(p) {
    // One bracket, not two: "Dana Levi" (retired; Levi Lab, dana@x.org).
    const ids = [['work ID', p.work_id], ['ORCID iD', p.orcid], ['other ID', p.other_id]].filter(([, x]) => String(x || '').trim()).map(([label, x]) => `${label} ${String(x).trim()}`);
    const details = [p.organization, p.email, p.mobile].concat(ids).map((x) => String(x || '').trim()).filter(Boolean).join(', ');
    const inside = [p.is_retired ? 'retired' : '', details].filter(Boolean).join('; ');
    return `"${p.name}"${inside ? ` (${inside})` : ''}`;
  }

  function askAboutLookAlikes(v, h, exceptId, compare) {
    // A name is looked at without the "_" the cleaner puts where a hidden character was (foldLoose), so a
    // name pasted from a right-to-left document is still the namesake of the one on record.
    // The name is compared loosely; an email address and the identifiers are compared exactly (fold):
    // "ab@x.org" and "a_b@x.org" are two addresses, and the question must not say they are one.
    const name = Commands.foldLoose(v.name);
    const email = Commands.fold(v.email);
    const mobile = digits(v.mobile);
    const workId = Commands.fold(v.workId);
    const orcid = v.orcid ? orcidKey(v.orcid) : '';
    const otherId = Commands.fold(v.otherId);
    const others = DB.rows('SELECT id, name, organization, email, mobile, work_id, orcid, other_id, is_retired FROM people ORDER BY id')
      .filter((p) => p.id !== exceptId);
    const sameContact = (p) => {
      const why = [];
      if (email && Commands.fold(p.email) === email) why.push('email address');
      if (mobile.length >= 7 && digits(p.mobile) === mobile) why.push('mobile number');
      if (workId && Commands.fold(p.work_id) === workId) why.push('work ID');
      if (orcid && p.orcid && orcidKey(p.orcid) === orcid) why.push('ORCID iD');
      if (otherId && Commands.fold(p.other_id) === otherId) why.push('other ID');
      return why;
    };
    // "email address and mobile number", "email address, work ID and ORCID iD".
    const sayList = (list) => (list.length > 2 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list.join(' and '));

    if (compare.name) {
      const namesakes = others.filter((p) => Commands.foldLoose(p.name) === name)
        .filter((p) => compare.name !== 'shared' || sameContact(p).length);
      if (namesakes.length) {
        const shared = namesakes.filter((p) => sameContact(p).length);
        const list = namesakes.slice(0, 3).map(describe).join('; ') + (namesakes.length > 3 ? `; and ${namesakes.length - 3} more` : '');
        const sentence = (said) => (namesakes.length === 1 ? `There is already a person named ${list}.` : `There are already ${namesakes.length} people with this name: ${list}.`)
          + said
          // A retired namesake is usually the same person coming back: say what to do instead.
          + (namesakes.some((p) => p.is_retired) ? ' If this is the retired person returning, restore them instead of adding a new record.' : '')
          + ' Continue anyway?';
        const sameToo = shared.length ? ` The ${sayList(sameContact(shared[0]))} ${sameContact(shared[0]).length > 1 ? 'are' : 'is'} the same too, so this looks like the same person.` : '';
        h.confirm('duplicate-name', {
          title: 'Duplicate Name',
          message: sentence(sameToo),
          confirmText: 'Continue',
          // What an assistant whose contact details are hidden may be told (owner's ruling D1). When only a
          // shared contact detail made this a question (compare.name === 'shared'), its existence says that
          // someone has it, so it is left out. When the name made it one, the assistant gets the fixed
          // sentence for the code whether or not a contact detail is shared too: any wording that differed
          // (the namesake's description, "the email is the same too") would confirm a guessed value, and
          // would echo the request's own name.
          assistant: compare.name === 'shared' ? { drop: true } : undefined
        });
      }
    }
    if (compare.contact) {
      const match = others.find((p) => Commands.foldLoose(p.name) !== name && sameContact(p).length);
      if (match) {
        const why = sameContact(match);
        h.confirm('duplicate-contact', {
          title: 'Possible Duplicate',
          message: `${describe(match)} already has this ${sayList(why)}. Two records for one person split their history. Continue anyway?`,
          confirmText: 'Continue',
          // The question exists only because someone already has these details: not even that is told to
          // an assistant whose contact details are hidden (owner's ruling D1). The person still reads it.
          assistant: { drop: true }
        });
      }
    }
  }

  Commands.define({
    name: 'people.create',
    title: 'Add Person',
    description: 'Register a new person: a researcher, lab member or facility staff member. Returns the new person\'s id. Every person needs at least one of five identifiers: email, mobile, workId, orcid or otherId (any one will do; send every one that is known), or it is refused. People are told apart by these identifiers, not by name: if someone with the same name already exists it asks first and shows that person\'s lab and identifiers, and if someone under a different name already has the same email, mobile, work ID, ORCID iD or other ID it asks too. Needs Admin Mode.',
    input: { type: 'object', properties: FIELDS, required: ['name'] },
    run(input, h) {
      h.admin('Only Admin Mode can add a person');
      const v = validate(Object.assign({ type: '', organization: '', department: '', email: '', mobile: '', campus: '', note: '', workId: '', orcid: '', otherId: '', isStaff: false, rate: 0 }, input), h, null);
      askAboutLookAlikes(v, h, null, { name: true, contact: true });
      DB.run('INSERT INTO people (name, type, organization, department, email, note, is_staff, rate, mobile, campus, work_id, orcid, other_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [v.name, v.type, v.organization, v.department, v.email, v.note, v.isStaff, v.rate, v.mobile, v.campus, v.workId, v.orcid, v.otherId]);
      return { id: h.lastId(), entity: 'people', message: `Registered ${v.name}` };
    }
  });

  Commands.define({
    name: 'people.update',
    title: 'Edit Person',
    description: 'Change details of an existing person. Send the id and only the fields that change; everything else is left as it is. Renaming a person updates their name on every booking they attended. Changing the name or any identifier (email, mobile, workId, orcid, otherId) asks for confirmation first when another person already has the same name (it shows that person\'s lab and identifiers) or the same identifier under a different name; editing anything else never asks, even if an older record already shares a name or identifiers. A person needs at least one identifier: an edit that would remove the last one is refused, but a person saved with none (an older record) can still be edited in every other field. An ORCID iD that is not 16 characters (15 digits and a final digit or X) is refused whenever you send one, so leave orcid out of an edit that does not mean to set it. A negative hourly rate is refused, but an older record that already holds one can still be edited until its rate is changed. Needs Admin Mode.',
    input: { type: 'object', properties: Object.assign({ id: { type: 'integer', description: 'The person\'s id.' } }, FIELDS), required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can edit a person');
      const before = h.need('people', input.id, 'Person');
      const patch = Object.assign({}, input);
      delete patch.id;
      const v = validate(Object.assign(fromRow(before), patch), h, before, patch);
      // Only a change can create a look-alike: an edit of anything else must not start asking,
      // even when an older record already shares this person's name or contact details.
      // A rename is compared with every namesake. A change of email or mobile alone is compared
      // with namesakes too, but asks only about one who now shares that email or mobile — taking
      // a namesake's contact details makes two records for one person, while merely having a
      // namesake must not make every later edit ask. Either change also runs the comparison with
      // people under OTHER names, so renaming away from a namesake who shares the email still asks.
      const nameChanged = Commands.fold(v.name) !== Commands.fold(before.name);
      const contactChanged = Commands.fold(v.email) !== Commands.fold(before.email) || digits(v.mobile) !== digits(before.mobile)
        || Commands.fold(v.workId) !== Commands.fold(before.work_id) || Commands.fold(v.otherId) !== Commands.fold(before.other_id)
        || (v.orcid ? orcidKey(v.orcid) : '') !== (before.orcid ? orcidKey(before.orcid) : '');
      askAboutLookAlikes(v, h, input.id, {
        name: nameChanged ? true : (contactChanged ? 'shared' : false),
        contact: nameChanged || contactChanged
      });
      keepFormerContacts(before, v, h);
      DB.run('UPDATE people SET name=?, type=?, organization=?, department=?, email=?, note=?, is_staff=?, rate=?, mobile=?, campus=?, work_id=?, orcid=?, other_id=? WHERE id=?',
        [v.name, v.type, v.organization, v.department, v.email, v.note, v.isStaff, v.rate, v.mobile, v.campus, v.workId, v.orcid, v.otherId, input.id]);
      // meetings.attendees is a stored copy of attendee names for display. Only a rename can leave
      // it stale, and refreshing it costs one query per booking this person ever attended — so it
      // runs on a rename and not on an email- or rate-only edit.
      if (before.name !== v.name) DB.refreshAttendeesForPerson(input.id);
      return { id: input.id, entity: 'people', message: 'Person updated' };
    }
  });

  /* The contact values a person has BEFORE an edit that changes or removes them, kept so that a note or a title that
     still quotes one is hidden from an assistant whose contacts are hidden (owner's ruling D1; the block "Contact
     details stay on the computer" in commands.js says why they are kept, and where they never go). A value that stays
     the same, or only changes in the way it is written (a mobile's spaces, an ORCID iD's dashes, capitals), is not a
     former value. Called inside the command's transaction, so a refusal keeps none. The newest 5,000 are kept. */
  const FORMER_COLUMNS = [['email', 'email'], ['mobile', 'mobile'], ['work_id', 'workId'], ['orcid', 'orcid'], ['other_id', 'otherId']];
  function keepFormerContacts(before, v, h) {
    const same = {
      email: (a, b) => Commands.fold(a) === Commands.fold(b),
      mobile: (a, b) => digits(a) === digits(b),
      work_id: (a, b) => Commands.fold(a) === Commands.fold(b),
      orcid: (a, b) => orcidKey(a) === orcidKey(b),
      other_id: (a, b) => Commands.fold(a) === Commands.fold(b)
    };
    let wrote = false;
    FORMER_COLUMNS.forEach(([column, field]) => {
      const old = String(before[column] == null ? '' : before[column]).trim();
      if (!old || same[column](old, v[field])) return;
      if (DB.row('SELECT 1 AS x FROM former_contacts WHERE person_id=? AND kind=? AND value=?', [before.id, column, old])) return;
      DB.run('INSERT INTO former_contacts (person_id, kind, value, at) VALUES (?,?,?,?)', [before.id, column, old, h.now().toISOString()]);
      wrote = true;
    });
    if (wrote) DB.run('DELETE FROM former_contacts WHERE id <= (SELECT MAX(id) FROM former_contacts) - 5000');
  }

  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  Commands.define({
    name: 'people.retire',
    title: 'Retire or Delete Person',
    description: 'Remove a person from active use. A person who appears anywhere in the facility\'s history (a project team, a milestone, a booking, a service entry, a training record) is RETIRED: every record stays exactly as it is, they are labelled "(Retired)" and stop being offered for new work, and people.restore undoes it. Only a person nothing refers to — a typo or a duplicate — is deleted permanently. Someone who only ever trained others counts as having no history: they are deleted, their name is removed as the trainer from those training records, and the records themselves are kept. Supervising an instrument or being listed as a grant\'s allowed user does not count as history either and goes with the person. Both outcomes need a person\'s confirmation; the result says which happened in data.outcome. Needs Admin Mode.',
    destructive: true,
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The person\'s id.' } }, required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can retire or delete a person');
      const p = h.need('people', input.id, 'Person');
      const id = input.id;
      if (p.is_retired) h.fail('already-retired', `${p.name} is already retired`, 'id');
      const refs = DB.countPersonRefs(id);

      if (!refs.total) {
        // Only the person reads this (the assistant is told a fixed sentence): while contact details are hidden from the assistant, a person
        // on record is hidden by their values wherever they are quoted in other text; once deleted for good, they no longer are.
        // Values the person had before an edit count too (former_contacts): the delete drops them as well.
        const hasContact = IDENTIFIER_COLUMNS.some((c) => String(p[c] == null ? '' : p[c]).trim() !== '')
          || (DB.row('SELECT COUNT(*) AS n FROM former_contacts WHERE person_id = ?', [id]) || {}).n > 0;
        const deleteForgets = h.ctx.actor === 'ai' && h.ctx.contactsHidden === true && hasContact
          ? ' This person\'s contact details will no longer be hidden from the assistant where they appear in other text, such as a note or a title.'
          : '';
        // What goes with them, said in the question itself: the dialog that follows would otherwise say only "Person deleted" (review of 1.16.0).
        const count = (sql) => (DB.row(sql, [id]) || {}).n || 0;
        const goes = [];
        const users = count('SELECT COUNT(*) AS n FROM grant_users WHERE person_id = ?');
        const supervises = count('SELECT COUNT(*) AS n FROM instrument_staff WHERE person_id = ?');
        const trained = count('SELECT COUNT(*) AS n FROM person_instrument_training WHERE trainer_id = ?');
        if (users) goes.push(`${users} ${users === 1 ? 'grant\'s' : 'grants\''} users`);
        if (supervises) goes.push(`${supervises} ${supervises === 1 ? 'instrument\'s' : 'instruments\''} supervisors`);
        const links = goes.length || trained
          ? ` Deleting them also ${goes.length ? 'removes them from ' + goes.join(' and ') : ''}${goes.length && trained ? ', and ' : ''}${trained ? 'clears them as the trainer on ' + plural(trained, 'training record') + ' (the records are kept)' : ''}.`
          : '';
        h.confirm('delete', {
          title: 'Delete Person',
          message: `"${p.name}" isn't referenced by any project, milestone, booking or training record, so there's no history to keep.${links}${deleteForgets}`
            + ' Delete permanently?',
          confirmText: 'Delete', danger: true
        });
        // Supervising an instrument or being an allowed user on a grant is a current assignment,
        // not history, so countPersonRefs does not count it — a person with no history can still
        // hold either. Deleting the person would cascade these away, but every delete path in this
        // app also removes them explicitly, so a cascade that silently stopped firing could not
        // leave rows pointing at a person who no longer exists (see CLAUDE.md, "Cascading deletes").
        DB.run('DELETE FROM instrument_staff WHERE person_id=?', [id]);
        DB.run('DELETE FROM grant_users WHERE person_id=?', [id]);
        DB.run('UPDATE service_entries SET person_id=NULL WHERE person_id=?', [id]);
        DB.run('DELETE FROM person_instrument_training WHERE person_id=?', [id]);
        // A training record this person GAVE belongs to the trainee: keep it, clear the trainer.
        DB.run('UPDATE person_instrument_training SET trainer_id=NULL WHERE trainer_id=?', [id]);
        DB.run('DELETE FROM people WHERE id=?', [id]);
        // The values they had go too (see keepFormerContacts): a person deleted for good is forgotten, like their log lines.
        DB.run('DELETE FROM former_contacts WHERE person_id=?', [id]);
        return { id, entity: 'people', message: 'Person deleted', data: { outcome: 'deleted' } };
      }

      const where = [];
      if (refs.pi) where.push('PI on ' + plural(refs.pi, 'project'));
      if (refs.projects) where.push('on ' + plural(refs.projects, 'project team'));
      if (refs.milestones) where.push('owner of ' + plural(refs.milestones, 'milestone'));
      if (refs.bookings) where.push('an attendee on ' + plural(refs.bookings, 'booking'));
      if (refs.staffed) where.push('billable staff on ' + plural(refs.staffed, 'booking'));
      if (refs.entries) where.push('performing staff on ' + refs.entries + ' service ' + (refs.entries === 1 ? 'entry' : 'entries'));
      if (refs.training) where.push('trained on ' + plural(refs.training, 'instrument'));

      h.confirm('retire', {
        title: 'Retire Person',
        message: `"${p.name}" is ${where.join(', ')}. Those records are history and are kept exactly as they are — retiring only labels them "(Retired)" and stops them being offered for new work. Nothing is deleted, and you can restore them at any time.`,
        confirmText: 'Retire'
      });
      DB.setRetired('people', id, true);
      return { id, entity: 'people', message: `${p.name} retired`, data: { outcome: 'retired' } };
    }
  });

  Commands.define({
    name: 'people.restore',
    title: 'Restore Person',
    description: 'Undo a retirement: the person is offered for new work again and loses the "(Retired)" label. Their history was never changed, so nothing else moves. Needs Admin Mode.',
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The person\'s id.' } }, required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can restore a person');
      const p = h.need('people', input.id, 'Person');
      if (!p.is_retired) h.fail('not-retired', `${p.name} is not retired`, 'id');
      DB.setRetired('people', input.id, false);
      return { id: input.id, entity: 'people', message: `${p.name} restored`, data: { outcome: 'restored' } };
    }
  });
})(window);
