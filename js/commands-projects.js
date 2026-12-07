/* commands-projects.js — Projects and milestones: create, edit, status, archive-or-delete, restore, duplicate, team and instrument links, milestones.
 *
 * Part of the command layer; see js/commands.js for the contract every command follows.
 *
 * The rules here used to live in npSave / epSave / setProjectStatus / archiveProject / restoreProject /
 * duplicateProject / appPersonSave / removeProjectPerson / appInstSave / removeProjectInstrument /
 * msSave / msEditSave / openMilestoneStatusPicker / msDel in app.js, mixed with reading the dialog and
 * showing toasts, and several of them read the module-level ctx.project. Every command here takes its
 * project explicitly. Message wording is kept exactly as the dialogs had it where the dialog had any.
 *
 * Four things worth knowing before reading on:
 *   - A project's PI lives in two places (projects.pi_id and a team row with the role "Principal
 *     Investigator"). Creating or editing a project keeps them in step; the team commands refuse to
 *     break the pair (removeMember of the PI, addMember handing out the PI role).
 *   - A list of ids that is sent REPLACES the whole set (milestone owners and instruments), as the
 *     dialog's chips do; an id already on the record is always accepted, retired or not, and a new
 *     one must not be retired.
 *   - Confirmations that guard different things use different codes (archive vs delete), and a
 *     second question with the same code (a namesake PI and a namesake project title in one
 *     create) is a second yes: the core counts them.
 *   - Every refusal comes before any question, so a person is never asked something and then told
 *     no.
 *   - Milestones keep no display copy of their owners or instruments, so there is nothing to
 *     recompute: the two link tables are the whole truth.
 */
(function (global) {
  'use strict';

  const Commands = global.Commands;
  const DB = global.DB;
  const CONST = global.CONST;

  const PI_ROLE = 'Principal Investigator';
  const fold = (v) => Commands.fold(v);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const sent = (input, key) => input[key] !== undefined;
  // Defaults (or the stored record) under what was sent; a key sent as undefined counts as not sent.
  function overlay(base, patch) {
    const out = Object.assign({}, base);
    Object.keys(patch).forEach((k) => { if (patch[k] !== undefined) out[k] = patch[k]; });
    return out;
  }
  const ID = (description) => ({ type: 'integer', description });
  const IDS = (description) => ({ type: 'array', items: { type: 'integer' }, uniqueItems: true, description });

  /* ---------------- Project code ---------------- */

  // moved from app.js generateProjectCode — PRJ-<YY><MM>-<NNN>, the next free number of this
  // (local) month. h.now() replaces new Date() so a test can pin the month.
  function generateProjectCode(h) {
    const d = h.now();
    const prefix = 'PRJ-' + d.getFullYear().toString().slice(2) + (d.getMonth() + 1).toString().padStart(2, '0');
    const existing = DB.rows('SELECT code FROM projects WHERE code LIKE ?', [prefix + '-%']);
    let maxSeq = 0;
    for (const r of existing) {
      const m = /-(\d+)$/.exec(r.code);
      if (m) maxSeq = Math.max(maxSeq, parseInt(m[1], 10));
    }
    const seq = (maxSeq + 1).toString().padStart(3, '0');
    return `${prefix}-${seq}`;
  }

  // The column is UNIQUE but compares case-sensitively, so "p-2" and "P-2" would both be stored
  // and then read as two different projects that look identical. Refused here instead (ruling G9),
  // compared with Commands.fold so accented capitals count too. Callers ask only for a code that
  // differs from the one the project already holds, so two old projects that already share a code
  // spelling stay editable.
  function checkCodeFree(code, h, exceptId) {
    // Compared exactly (fold), not loosely: a code is an identifier, and "IMG2024" and "IMG_2024" are two
    // codes. (A hidden character in a pasted code is dropped by fold; one the cleaner already replaced
    // is the "_" it left, and is a real character of the code now.)
    const wanted = Commands.fold(code);
    const clash = DB.rows('SELECT id, code FROM projects WHERE id <> ?', [exceptId == null ? -1 : exceptId]).some((r) => Commands.fold(r.code) === wanted);
    if (clash) h.fail('duplicate-code', `The code "${code}" is already used by another project`, 'code');
  }

  /* ---------------- Project fields ---------------- */

  // One list for the columns both create and update accept, so a field added later cannot be taken
  // by one and forgotten by the other.
  const PROJECT_FIELDS = {
    title: { type: 'string', description: 'Project title. Required when creating a project; an edit cannot make it blank.' },
    status: { type: 'string', description: 'Status — a term from the facility\'s Status list (for example Initiated, Active, On-hold, Completed). A new project starts as Initiated.' },
    priority: { type: 'string', description: 'Priority: Low, Medium or High. A new project is Medium.' },
    grantId: { type: ['integer', 'null'], description: 'The id of the grant that pays for this project, or null for none. A retired grant cannot be newly chosen.' },
    modality: { type: 'string', description: 'Modality / Technique — a term from the facility\'s Modality list, or blank.' },
    funding: { type: 'string', description: 'Funding Source — a term from the facility\'s Funding list, or blank.' },
    sample: { type: 'string', description: 'Sample Type — a term from the facility\'s Sample list, or blank.' },
    flags: { type: 'array', items: { type: 'string' }, uniqueItems: true, description: 'Risk / Status flags, any of: At-risk, Blocked, Needs-review. When sent, this list replaces the project\'s flags; send [] to clear them all.' },
    startDate: { type: ['string', 'null'], format: 'date', description: 'First day of the project, written YYYY-MM-DD, or null / blank for none.' },
    endDate: { type: ['string', 'null'], format: 'date', description: 'Target end day, written YYYY-MM-DD, or null / blank for none. Cannot be before the start date.' },
    tags: { type: 'string', description: 'Tags, comma-separated free text.' },
    notes: { type: 'string', description: 'Scope and protocol notes. Free text.' }
  };

  const PI_FIELD = { type: ['integer', 'null'], description: 'The id of the project\'s Principal Investigator, or null for none. The PI is also placed on the project\'s team with the role Principal Investigator. A retired person cannot be newly chosen.' };

  // The inline "Register New Person / PI Now" form of the New Project dialog has exactly these fields.
  const NEW_PI_SCHEMA = {
    type: 'object',
    description: 'Register a new person and make them the PI, in the same step as creating the project. Use this instead of piId when the PI is not on the people list yet. At least one of firstName and lastName is needed.',
    properties: {
      firstName: { type: 'string', description: 'First name.' },
      lastName: { type: 'string', description: 'Last name.' },
      type: { type: 'string', description: 'Position / Role — a term from the Position / Role list. Defaults to PI.' },
      organization: { type: 'string', description: 'Lab / Group / Company. Free text.' },
      email: { type: 'string', description: 'Email address, at most 254 characters. A new person needs at least one of the five identifiers: email, mobile, workId, orcid or otherId.' },
      mobile: { type: 'string', description: 'Mobile phone number, at most 100 characters. One of the five identifiers.' },
      workId: { type: 'string', description: 'Work ID: employee, student or staff number at their institution, at most 100 characters. One of the five identifiers.' },
      orcid: { type: 'string', description: 'ORCID iD: 16 characters (15 digits and a final digit or X), with or without dashes or the https://orcid.org/ address. One of the five identifiers.' },
      otherId: { type: 'string', description: 'Any other identifier, at most 100 characters. One of the five identifiers.' }
    }
  };

  // Stored row → the shape a caller sends, so an edit can overlay "what was sent" on "what is
  // stored" and validate the whole record rather than only the changed part.
  function projectFromRow(p) {
    return {
      title: p.title || '', status: p.status || '', priority: p.priority || '', grantId: p.grant_id == null ? null : p.grant_id,
      modality: p.modality || '', funding: p.funding || '', sample: p.sample || '',
      flags: (p.flags || '').split(',').filter(Boolean), startDate: p.start_date || null, endDate: p.end_date || null,
      tags: p.tags || '', notes: p.notes || ''
    };
  }

  function normalizeFlags(list, h, currentFlags) {
    const chosen = [];
    list.forEach((f, i) => {
      const t = h.line(f, `flags[${i}]`);
      if (!CONST.FLAGS.includes(t) && !currentFlags.includes(t)) {
        h.fail('invalid-value', `"${f}" is not on the Risk / Status Flags list. Choose one of: ${CONST.FLAGS.join(', ')}`, `flags[${i}]`);
      }
      if (t && !chosen.includes(t)) chosen.push(t);
    });
    // The dialog's chips are in list order, so that is the order the string is written in.
    return CONST.FLAGS.filter((f) => chosen.includes(f)).concat(chosen.filter((f) => !CONST.FLAGS.includes(f))).join(',');
  }

  // The checks create and update share, applied to a complete record. `cur` is the stored row on
  // an edit (so a value that predates a list survives, and an unchanged id is not re-validated)
  // and null on create. `titleMsg` is the dialog's own wording, which differs between the two.
  function validateProject(v, h, cur, titleMsg, flagsSent) {
    const title = h.line(v.title, 'title');
    if (!title) h.fail('required', titleMsg, 'title');
    const status = h.vocab('STATUS', h.line(v.status, 'status'), { field: 'status', label: 'Status', current: cur ? cur.status : null });
    const priority = h.oneOf(h.line(v.priority, 'priority'), CONST.PRIORITY, {
      field: 'priority', label: 'Priority', current: cur ? cur.priority : null,
      allowBlank: !!cur && !cur.priority // the dialog's Priority list has no blank choice; only a stored blank survives
    });
    const modality = h.vocab('MODALITY', h.line(v.modality, 'modality'), { field: 'modality', label: 'Modality / Technique', current: cur ? cur.modality : null });
    const funding = h.vocab('FUNDING', h.line(v.funding, 'funding'), { field: 'funding', label: 'Funding Source', current: cur ? cur.funding : null });
    const sample = h.vocab('SAMPLE', h.line(v.sample, 'sample'), { field: 'sample', label: 'Sample Type', current: cur ? cur.sample : null });
    const flags = !cur || flagsSent ? normalizeFlags(v.flags || [], h, cur ? (cur.flags || '').split(',').filter(Boolean) : []) : (cur.flags || '');

    const grantId = v.grantId == null ? null : v.grantId;
    // Only a grant the record does not already hold is checked: grant_id has no link to the grants
    // table, so an old project may carry one that has since gone, and that must not block an edit.
    if (grantId != null && (!cur || grantId !== cur.grant_id)) {
      h.assignableOne('grants', grantId, { field: 'grantId', label: 'Grant', current: cur ? cur.grant_id : null });
    }

    const startDate = h.line(v.startDate, 'startDate') || null;
    const endDate = h.line(v.endDate, 'endDate') || null;
    const datesChanged = !cur || startDate !== (cur.start_date || null) || endDate !== (cur.end_date || null);
    if (datesChanged && startDate && endDate && endDate < startDate) {
      h.fail('end-before-start', 'End date cannot be before the start date', 'endDate');
    }
    return { title, status, priority, modality, funding, sample, flags, grantId, startDate, endDate, tags: h.line(v.tags, 'tags'), notes: h.clean(v.notes, 'notes') };
  }

  /* ---------------- projects.create ---------------- */

  Commands.define({
    name: 'projects.create',
    title: 'Create Project',
    description: 'Start a new facility project. A title is required (a blank one is refused). The project code is generated (PRJ-YYMM-NNN) and cannot be chosen. Give the PI either as piId (an existing person) or as newPi (a person to register in the same step, who needs at least one of email, mobile, workId, orcid or otherId), not both; the PI is also added to the project\'s team. If another project already has the same title, or a new PI has the same name as someone already registered, it asks for confirmation first (twice if both apply). Returns the project id, and in data the generated code and, if a person was registered, their id. Needs Admin Mode.',
    input: {
      type: 'object',
      properties: Object.assign({}, PROJECT_FIELDS, { piId: PI_FIELD, newPi: NEW_PI_SCHEMA })
    },
    run(input, h) {
      h.admin('Only Admin Mode can create a project');
      const v = validateProject(overlay({ title: '', status: 'Initiated', priority: 'Medium', flags: [] }, input), h, null, 'Project title is required', true);

      if (input.piId != null && input.newPi) h.fail('pi-conflict', 'Choose an existing person as PI or register a new one, not both', 'piId');
      let piId = null;
      let newName = null;
      if (input.piId != null) {
        piId = h.assignableOne('people', input.piId, { field: 'piId', label: 'Person' }).id;
      } else if (input.newPi) {
        newName = `${h.line(input.newPi.firstName, 'newPi.firstName')} ${h.line(input.newPi.lastName, 'newPi.lastName')}`.trim();
        if (!newName) h.fail('required', 'Name required', 'newPi.firstName');
      }

      const code = generateProjectCode(h);
      checkCodeFree(code, h, null);

      // The inline "Register New Person" form is people.create with the fields the form has
      // (name, position, lab and the five identifiers), run as a step of this command so the person and the project
      // are one all-or-nothing save and every People rule — position list, namesake question —
      // applies here exactly as it does on the People screen. Its refusals name its own fields
      // (name, type, …) because it is the one refusing. It runs BEFORE the project's own
      // namesake question so that nothing is asked and then refused: by the time the first
      // question is put to a person, every refusal this command can make has already been made.
      let createdPerson = null;
      if (newName) {
        const type = input.newPi.type === undefined ? 'PI' : h.line(input.newPi.type, 'newPi.type');
        const np = input.newPi;
        const out = h.call('people.create', { name: newName, type, organization: h.line(np.organization, 'newPi.organization'), email: h.line(np.email, 'newPi.email'),
          mobile: h.line(np.mobile, 'newPi.mobile'), workId: h.line(np.workId, 'newPi.workId'), orcid: h.line(np.orcid, 'newPi.orcid'), otherId: h.line(np.otherId, 'newPi.otherId') });
        piId = out.id;
        const stored = DB.row('SELECT name, type FROM people WHERE id=?', [piId]);
        createdPerson = { id: piId, name: stored.name, type: stored.type };
      }
      h.distinctName('projects', 'title', v.title, { label: 'project' });

      DB.run(`
        INSERT INTO projects (title, code, status, priority, pi_id, grant_id, modality, funding, sample, flags, start_date, end_date, tags, notes)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [v.title, code, v.status, v.priority, piId, v.grantId, v.modality, v.funding, v.sample, v.flags, v.startDate, v.endDate, v.tags, v.notes]);
      const id = h.lastId();
      if (piId) DB.run('INSERT OR IGNORE INTO project_people (project_id, person_id, role) VALUES (?,?,?)', [id, piId, PI_ROLE]);

      const data = { code };
      if (createdPerson) { data.personId = createdPerson.id; data.person = createdPerson; }
      // What was typed about a new PI is recorded once, on that person's own change-log line
      // (h.call logs it there) — so it is blanked with the rest of their lines if they are ever
      // deleted for good. This command's line records only who the PI became.
      const result = { id, entity: 'projects', message: 'Project created successfully', data };
      if (createdPerson) {
        const logged = Object.assign({}, input, { piId });
        delete logged.newPi;
        result.logInput = logged;
      }
      return result;
    }
  });

  /* ---------------- projects.update ---------------- */

  Commands.define({
    name: 'projects.update',
    title: 'Edit Project',
    description: 'Change details of an existing project. Send the id and only the fields that change; everything else is left as it is. Changing piId (or setting it to null) also updates the team: the previous PI\'s Principal Investigator team entry is removed and the new PI is added with that role — a person already on the team under another role has that role replaced by Principal Investigator. Sending the code as blank generates a new one; a code another project already uses is refused (capitals do not matter). Renaming a project to a title another project has asks for confirmation. Works on an archived project too.',
    input: {
      type: 'object',
      properties: Object.assign({ id: ID('The project\'s id.') }, PROJECT_FIELDS, {
        code: { type: 'string', description: 'Project code, such as PRJ-2603-004. Blank generates a fresh one. Must not be used by another project.' },
        piId: PI_FIELD
      }),
      required: ['id']
    },
    run(input, h) {
      const before = h.need('projects', input.id, 'Project');
      const patch = Object.assign({}, input);
      delete patch.id;
      const v = validateProject(overlay(projectFromRow(before), patch), h, before, 'Title is required', sent(input, 'flags'));

      // moved from app.js epSave — a blank code is replaced by a fresh one.
      let code = before.code;
      if (sent(input, 'code')) {
        code = h.line(input.code, 'code') || generateProjectCode(h);
        // Only a code that differs from the stored one is checked: two old projects that already
        // share a spelling must both stay editable when the dialog sends their code back.
        if (fold(code) !== fold(before.code)) checkCodeFree(code, h, input.id);
        // Two older projects may hold codes that differ only by case ('p-2' and 'P-2'); each stays
        // editable under its own code. But re-casing one onto the other's exact spelling would hit
        // the database's own uniqueness rule and surface as a raw error — refuse it in words.
        else if (code !== before.code && DB.row('SELECT id FROM projects WHERE code = ? AND id <> ?', [code, input.id])) {
          h.fail('duplicate-code', `The code "${code}" is already used by another project`, 'code');
        }
      }

      const piSent = sent(input, 'piId');
      const piId = piSent ? input.piId : before.pi_id;
      if (piSent && piId != null && piId !== before.pi_id) {
        h.assignableOne('people', piId, { field: 'piId', label: 'Person', current: before.pi_id });
      }

      // Only a rename can create a namesake; an edit of anything else must not start asking.
      if (fold(v.title) !== fold(before.title)) {
        h.distinctName('projects', 'title', v.title, { label: 'project', exceptId: input.id });
      }

      DB.run(`
        UPDATE projects
        SET title=?, code=?, status=?, priority=?, pi_id=?, grant_id=?, modality=?, funding=?, sample=?, flags=?, start_date=?, end_date=?, tags=?, notes=?, updated_at=datetime('now')
        WHERE id=?`,
        [v.title, code, v.status, v.priority, piId == null ? null : piId, v.grantId, v.modality, v.funding, v.sample, v.flags, v.startDate, v.endDate, v.tags, v.notes, input.id]);

      // moved from app.js epSave — the PI is tracked in two places: projects.pi_id (written above)
      // and a team row with the Principal Investigator role. If the PI changed, the OLD PI's row is
      // cleared (only when it carries that role: someone who also holds another role stays on the
      // team), and the new PI is upserted so a member who was already on the team under another
      // role becomes PI. Runs only when the PI actually CHANGES — the Edit dialog sends piId every
      // time, so "was it sent" would rewrite the team row (a PI held under another role, or a PI an
      // old project names but never put on the team) on an edit of the title.
      if (piSent && (piId == null ? null : piId) !== (before.pi_id == null ? null : before.pi_id)) {
        const prior = before.pi_id;
        if (prior && prior !== piId) {
          const oldRow = DB.row('SELECT role FROM project_people WHERE project_id=? AND person_id=?', [input.id, prior]);
          if (oldRow && oldRow.role === PI_ROLE) {
            DB.run('DELETE FROM project_people WHERE project_id=? AND person_id=?', [input.id, prior]);
          }
        }
        if (piId) {
          DB.run(`INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,?)
                  ON CONFLICT(project_id, person_id) DO UPDATE SET role=?`, [input.id, piId, PI_ROLE, PI_ROLE]);
        }
      }
      return { id: input.id, entity: 'projects', message: 'Project updated' };
    }
  });

  /* ---------------- projects.setStatus ---------------- */

  Commands.define({
    name: 'projects.setStatus',
    title: 'Set Project Status',
    description: 'Change only a project\'s status to a term from the facility\'s Status list (for example Active, On-hold, Completed). The status label "Archived" is just a label and does not archive the project; use projects.archive for that. Works on an archived project too.',
    input: {
      type: 'object',
      properties: { id: ID('The project\'s id.'), status: { type: 'string', description: 'The new status.' } },
      required: ['id', 'status']
    },
    run(input, h) {
      const p = h.need('projects', input.id, 'Project');
      const status = h.vocab('STATUS', h.line(input.status, 'status'), { field: 'status', label: 'Status', current: p.status, allowBlank: false });
      DB.run("UPDATE projects SET status=?, updated_at=datetime('now') WHERE id=?", [status, input.id]);
      return { id: input.id, entity: 'projects', message: `Status updated to ${status}` };
    }
  });

  /* ---------------- projects.archive ---------------- */

  Commands.define({
    name: 'projects.archive',
    title: 'Archive or Delete Project',
    description: 'Take a project out of active use. A project that holds anything — team, instruments, milestones, bookings, service entries, files, custom fields or research outputs — is ARCHIVED: everything stays exactly as it is, it leaves the active registry and the dashboard, and projects.restore undoes it. Only a project nothing refers to, such as a typo or a duplicate, is deleted permanently. Both outcomes need a person\'s confirmation; the result says which happened in data.outcome. An already archived project is refused. When a project is deleted, data.uploadPaths lists the stored names of any uploaded files it owned so the app can clear them from the browser\'s storage once the delete is done; it is always empty today, because a project that has files is archived, never deleted. Needs Admin Mode.',
    destructive: true,
    input: { type: 'object', properties: { id: ID('The project\'s id.') }, required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can archive or delete a project');
      const p = h.need('projects', input.id, 'Project');
      const pid = input.id;
      if (p.is_archived) h.fail('already-archived', `"${p.title}" is already archived`, 'id');
      const refs = DB.countProjectRefs(pid);

      if (!refs.total) {
        h.confirm('delete', {
          title: 'Delete Project',
          message: `"${p.title}" has no team, instruments, milestones, bookings, files or custom fields recorded against it, so there's no history to keep. Delete permanently?`,
          confirmText: 'Delete', danger: true
        });
        // moved from app.js archiveProject, widened to every table that points at a project. The
        // gate above already guarantees the first seven are empty (and meetings, which are
        // counted too, have none), so each statement is a no-op today; they stay as the explicit
        // clean-up every delete path here carries, in case a cascade ever stops firing (CLAUDE.md,
        // "Cascading deletes"). Children go before the rows they hang from.
        const uploadPaths = DB.rows("SELECT path FROM files WHERE project_id=? AND kind='upload'", [pid]).map((r) => r.path);
        DB.run('DELETE FROM milestone_owners WHERE milestone_id IN (SELECT id FROM milestones WHERE project_id=?)', [pid]);
        DB.run('DELETE FROM milestone_instruments WHERE milestone_id IN (SELECT id FROM milestones WHERE project_id=?)', [pid]);
        DB.run('DELETE FROM milestones WHERE project_id=?', [pid]);
        DB.run('DELETE FROM kv WHERE project_id=?', [pid]);
        DB.run('DELETE FROM project_people WHERE project_id=?', [pid]);
        DB.run('DELETE FROM project_instruments WHERE project_id=?', [pid]);
        DB.run('DELETE FROM project_outputs WHERE project_id=?', [pid]);
        DB.run('DELETE FROM files WHERE project_id=?', [pid]);
        DB.run('DELETE FROM service_entries WHERE project_id=?', [pid]);
        DB.run('UPDATE meetings SET project_id=NULL WHERE project_id=?', [pid]);
        DB.run('DELETE FROM projects WHERE id=?', [pid]);
        return { id: pid, entity: 'projects', message: 'Project deleted', data: { outcome: 'deleted', uploadPaths } };
      }

      const holds = [];
      if (refs.team) holds.push(plural(refs.team, 'team member'));
      if (refs.instruments) holds.push(plural(refs.instruments, 'assigned instrument'));
      if (refs.milestones) holds.push(plural(refs.milestones, 'milestone'));
      if (refs.bookings) holds.push(plural(refs.bookings, 'booking'));
      if (refs.entries) holds.push(refs.entries + ' service ' + (refs.entries === 1 ? 'entry' : 'entries'));
      if (refs.files) holds.push(plural(refs.files, 'file'));
      if (refs.fields) holds.push(plural(refs.fields, 'custom field'));
      if (refs.outputs) holds.push(plural(refs.outputs, 'research output'));
      const billed = refs.billed > 0 ? ` It carries ${global.UI.fmtMoney(refs.billed)} of billing (bookings and service entries), which stays on the record.` : '';

      h.confirm('archive', {
        title: 'Archive Project',
        message: `"${p.title}" holds ${holds.join(', ')}.${billed} Archiving keeps all of it exactly as it is and only takes the project out of the active registry — nothing is deleted, and you can restore it at any time.`,
        confirmText: 'Archive'
      });
      DB.setProjectArchived(pid, true);
      return { id: pid, entity: 'projects', message: 'Project archived', data: { outcome: 'archived' } };
    }
  });

  /* ---------------- projects.restore ---------------- */

  Commands.define({
    name: 'projects.restore',
    title: 'Restore Project',
    description: 'Bring an archived project back into active use. Nothing it holds was ever changed, so nothing else moves. A project that is not archived is refused. The result says data.outcome "restored". Needs Admin Mode.',
    input: { type: 'object', properties: { id: ID('The project\'s id.') }, required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can restore a project');
      const p = h.need('projects', input.id, 'Project');
      if (!p.is_archived) h.fail('not-archived', `"${p.title}" is not archived`, 'id');
      DB.setProjectArchived(input.id, false);
      return { id: input.id, entity: 'projects', message: `${p.title} restored`, data: { outcome: 'restored' } };
    }
  });

  /* ---------------- projects.duplicate ---------------- */

  Commands.define({
    name: 'projects.duplicate',
    title: 'Duplicate Project',
    description: 'Create a copy of a project as a new template, titled "<title> (Copy)" with a new code and status Initiated. It copies the details, team, assigned instruments, custom fields and milestones (reset to pending, due dates cleared). Bookings, files, service entries, outputs and the grant are not copied. Anyone or any instrument that is retired is left out of the copy, and data.leftOut says how many. Needs confirmation; a "(Copy)" title that already exists asks again. Works on an archived project; the copy is active. Needs Admin Mode.',
    input: { type: 'object', properties: { id: ID('The id of the project to copy.') }, required: ['id'] },
    run(input, h) {
      h.admin('Only Admin Mode can duplicate a project');
      const src = h.need('projects', input.id, 'Project');
      h.confirm('duplicate-project', {
        title: 'Duplicate Project',
        message: `Create a copy of "${src.title}" as a new template? This copies the project details, team, assigned instruments, custom fields, and milestones (reset to pending, dates cleared). Bookings and files are not copied.`,
        confirmText: 'Duplicate'
      });
      const title = src.title + ' (Copy)';
      h.distinctName('projects', 'title', title, { label: 'project' });

      // Each retired PERSON left out is counted once, whether they were the PI, on the team, or
      // both; the PI flag only says that no PI was carried over.
      const leftPeople = new Set();
      const left = { people: 0, instruments: 0, milestoneOwners: 0, milestoneInstruments: 0, pi: 0 };
      // The PI is an assignee too: a retired one is not carried into a live project.
      let piId = src.pi_id;
      if (piId) {
        const pi = DB.row('SELECT is_retired FROM people WHERE id=?', [piId]);
        if (pi && pi.is_retired) { piId = null; left.pi = 1; leftPeople.add(src.pi_id); }
      }

      // moved from app.js duplicateProject (now one all-or-nothing step, and without retired assignees)
      const newCode = generateProjectCode(h);
      DB.run(`
        INSERT INTO projects (title, code, status, priority, pi_id, modality, funding, sample, flags, start_date, end_date, tags, notes)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [title, newCode, 'Initiated', src.priority, piId, src.modality, src.funding, src.sample, src.flags, null, null, src.tags, src.notes]);
      const newId = h.lastId();

      DB.rows('SELECT pp.person_id, pp.role, pe.is_retired FROM project_people pp JOIN people pe ON pe.id = pp.person_id WHERE pp.project_id=?', [input.id]).forEach((r) => {
        if (r.is_retired) { leftPeople.add(r.person_id); return; }
        DB.run('INSERT OR IGNORE INTO project_people (project_id, person_id, role) VALUES (?,?,?)', [newId, r.person_id, r.role]);
      });
      DB.rows('SELECT pi.instrument_id, i.is_retired FROM project_instruments pi JOIN instruments i ON i.id = pi.instrument_id WHERE pi.project_id=?', [input.id]).forEach((r) => {
        if (r.is_retired) { left.instruments++; return; }
        DB.run('INSERT OR IGNORE INTO project_instruments (project_id, instrument_id) VALUES (?,?)', [newId, r.instrument_id]);
      });
      DB.rows('SELECT key, value FROM kv WHERE project_id=?', [input.id]).forEach((r) =>
        DB.run('INSERT INTO kv (project_id, key, value) VALUES (?,?,?)', [newId, r.key, r.value]));

      DB.rows('SELECT * FROM milestones WHERE project_id=? ORDER BY id ASC', [input.id]).forEach((m) => {
        DB.run('INSERT INTO milestones (project_id, name, due_date, status, note) VALUES (?,?,?,?,?)', [newId, m.name, null, 'pending', m.note]);
        const newMid = h.lastId();
        DB.rows('SELECT mo.person_id, pe.is_retired FROM milestone_owners mo JOIN people pe ON pe.id = mo.person_id WHERE mo.milestone_id=?', [m.id]).forEach((o) => {
          if (o.is_retired) { left.milestoneOwners++; return; }
          DB.run('INSERT OR IGNORE INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [newMid, o.person_id]);
        });
        DB.rows('SELECT mi.instrument_id, i.is_retired FROM milestone_instruments mi JOIN instruments i ON i.id = mi.instrument_id WHERE mi.milestone_id=?', [m.id]).forEach((mi) => {
          if (mi.is_retired) { left.milestoneInstruments++; return; }
          DB.run('INSERT OR IGNORE INTO milestone_instruments (milestone_id, instrument_id) VALUES (?,?)', [newMid, mi.instrument_id]);
        });
      });

      left.people = leftPeople.size;
      const total = left.people + left.instruments + left.milestoneOwners + left.milestoneInstruments;
      return {
        id: newId, entity: 'projects',
        message: total ? `Project duplicated (${plural(total, 'retired assignee')} left out)` : 'Project duplicated',
        data: { code: newCode, sourceId: input.id, leftOut: Object.assign({ total }, left) }
      };
    }
  });

  /* ---------------- Team ---------------- */

  Commands.define({
    name: 'projects.addMember',
    title: 'Add Team Member',
    description: 'Add a person to a project\'s team with a role from the facility\'s Role on Project list (or blank). Refused if the person is retired, or is already on the team (their role is never overwritten; there is no command for changing a role). The role Principal Investigator cannot be given here: set the project\'s PI with projects.update and piId. (If the person is already named as the project\'s PI but is missing from the team, they are added as Principal Investigator.) Adding to an archived project asks for confirmation first.',
    input: {
      type: 'object',
      properties: {
        projectId: ID('The project\'s id.'),
        personId: ID('The id of the person to add.'),
        role: { type: 'string', description: 'Role on the project, a term from the Role list such as Co-PI, Postdoc, Student or Technician. May be blank.' }
      },
      required: ['projectId']
    },
    run(input, h) {
      h.need('projects', input.projectId, 'Project', 'projectId');
      // The dialog words a missing choice itself, so the schema does not require the field.
      if (!input.personId) h.fail('required', 'Please select a person', 'personId');
      const person = h.assignableOne('people', input.personId, { field: 'personId', label: 'Person' });
      const role = h.vocab('ROLE', h.line(input.role, 'role'), { field: 'role', label: 'Role on Project', leaveOut: [PI_ROLE] });
      if (DB.row('SELECT 1 AS x FROM project_people WHERE project_id=? AND person_id=?', [input.projectId, input.personId])) {
        h.fail('already-member', `${person.name} is already on this project's team`, 'personId');
      }
      // An old project can name a PI (pi_id) who has no team row. Adding that person must not
      // create an ordinary row beside the PI link: the row is written with the PI role, which
      // repairs the pair, and the message says so.
      const isPi = DB.row('SELECT pi_id FROM projects WHERE id=?', [input.projectId]).pi_id === input.personId;
      if (!isPi && fold(role) === fold(PI_ROLE)) {
        h.fail('pi-role', 'The Principal Investigator role is given by setting the project\'s PI, not as a team role. Choose another role.', 'role');
      }
      h.project(input.projectId, { field: 'projectId' });
      DB.run('INSERT INTO project_people (project_id, person_id, role) VALUES (?,?,?)', [input.projectId, input.personId, isPi ? PI_ROLE : role]);
      return {
        id: input.projectId, entity: 'projects',
        message: isPi ? `${person.name} is this project's PI, so they were added to the team as Principal Investigator` : 'Team member added',
        data: { projectId: input.projectId, personId: input.personId, role: isPi ? PI_ROLE : role }
      };
    }
  });

  Commands.define({
    name: 'projects.removeMember',
    title: 'Remove Team Member',
    description: 'Take a person off a project\'s team. A person is asked to confirm first, naming the person, because it cannot be undone from here (add them again with projects.addMember). The project\'s PI cannot be removed this way: choose another PI with projects.update first. A person who is not on the team is refused. Milestones the person owns and bookings they attended are not changed.',
    destructive: true,
    input: { type: 'object', properties: { projectId: ID('The project\'s id.'), personId: ID('The id of the person to remove.') }, required: ['projectId', 'personId'] },
    run(input, h) {
      const project = h.need('projects', input.projectId, 'Project', 'projectId');
      const person = h.need('people', input.personId, 'Person', 'personId');
      if (!DB.row('SELECT 1 AS x FROM project_people WHERE project_id=? AND person_id=?', [input.projectId, input.personId])) {
        h.fail('not-member', `${person.name} is not on this project's team`, 'personId');
      }
      if (project.pi_id === input.personId) {
        h.fail('is-pi', `${person.name} is the PI of this project. Choose another PI first.`, 'personId');
      }
      // Asked here, not in the dialog, so a caller outside the app is asked too. It also stops a
      // double click on a Remove icon from removing the next member, who moves up into the same
      // spot as the rows shift. After every refusal, so nobody is asked and then told no.
      h.confirm('remove', {
        title: 'Remove Team Member',
        message: `Remove ${person.name} from this project's team? Their milestones and bookings are not affected.`,
        confirmText: 'Remove',
        danger: true
      });
      DB.run('DELETE FROM project_people WHERE project_id=? AND person_id=?', [input.projectId, input.personId]);
      return { id: input.projectId, entity: 'projects', message: 'Member removed', data: { projectId: input.projectId, personId: input.personId } };
    }
  });

  /* ---------------- Instruments ---------------- */

  Commands.define({
    name: 'projects.addInstrument',
    title: 'Assign Instrument to Project',
    description: 'Link a core instrument to a project. Refused if the instrument is retired or is already linked to the project. Linking to an archived project asks for confirmation first.',
    input: { type: 'object', properties: { projectId: ID('The project\'s id.'), instrumentId: ID('The id of the instrument to assign.') }, required: ['projectId', 'instrumentId'] },
    run(input, h) {
      h.need('projects', input.projectId, 'Project', 'projectId');
      const inst = h.assignableOne('instruments', input.instrumentId, { field: 'instrumentId', label: 'Instrument' });
      if (DB.row('SELECT 1 AS x FROM project_instruments WHERE project_id=? AND instrument_id=?', [input.projectId, input.instrumentId])) {
        h.fail('already-linked', `${inst.name} is already assigned to this project`, 'instrumentId');
      }
      h.project(input.projectId, { field: 'projectId' });
      DB.run('INSERT INTO project_instruments (project_id, instrument_id) VALUES (?,?)', [input.projectId, input.instrumentId]);
      return { id: input.projectId, entity: 'projects', message: 'Instrument assigned', data: { projectId: input.projectId, instrumentId: input.instrumentId } };
    }
  });

  Commands.define({
    name: 'projects.removeInstrument',
    title: 'Unassign Instrument from Project',
    description: 'Remove an instrument\'s link to a project. A person is asked to confirm first, naming the instrument, because it cannot be undone from here (link it again with projects.addInstrument). An instrument that is not linked is refused. Milestones that mention the instrument and past bookings are not changed.',
    destructive: true,
    input: { type: 'object', properties: { projectId: ID('The project\'s id.'), instrumentId: ID('The id of the instrument to unassign.') }, required: ['projectId', 'instrumentId'] },
    run(input, h) {
      h.need('projects', input.projectId, 'Project', 'projectId');
      const inst = h.need('instruments', input.instrumentId, 'Instrument', 'instrumentId');
      if (!DB.row('SELECT 1 AS x FROM project_instruments WHERE project_id=? AND instrument_id=?', [input.projectId, input.instrumentId])) {
        h.fail('not-linked', `${inst.name} is not assigned to this project`, 'instrumentId');
      }
      // Asked here for the same two reasons as projects.removeMember: an outside caller is asked
      // too, and a double click cannot remove the next instrument as the rows shift up.
      h.confirm('remove', {
        title: 'Remove Instrument',
        message: `Remove ${inst.name} from this project? Milestones that mention it and past bookings are not affected.`,
        confirmText: 'Remove',
        danger: true
      });
      DB.run('DELETE FROM project_instruments WHERE project_id=? AND instrument_id=?', [input.projectId, input.instrumentId]);
      return { id: input.projectId, entity: 'projects', message: 'Instrument unassigned', data: { projectId: input.projectId, instrumentId: input.instrumentId } };
    }
  });

  /* ---------------- Milestones ---------------- */

  const MILESTONE_FIELDS = {
    name: { type: 'string', description: 'Milestone title. Required when adding a milestone; an edit cannot make it blank.' },
    dueDate: { type: ['string', 'null'], format: 'date', description: 'Due day, written YYYY-MM-DD, or null / blank for none. A date before the project starts is allowed.' },
    status: { type: 'string', description: 'pending, in-progress or done. A new milestone is pending.' },
    note: { type: 'string', description: 'Notes / deliverables: the criteria for completion. Free text.' },
    ownerIds: IDS('Ids of the people responsible. Any person, not only the project\'s team. When sent, this list replaces the milestone\'s owners; send [] to clear them. A retired person already on the milestone may stay; a retired person cannot be newly added.'),
    instrumentIds: IDS('Ids of the core instruments involved. When sent, this list replaces the milestone\'s instruments; send [] to clear them. A retired instrument already on the milestone may stay; a retired one cannot be newly added.')
  };

  function writeMilestoneLinks(mid, ownerIds, instrumentIds) {
    if (ownerIds) {
      DB.run('DELETE FROM milestone_owners WHERE milestone_id=?', [mid]);
      ownerIds.forEach((pid) => DB.run('INSERT OR IGNORE INTO milestone_owners (milestone_id, person_id) VALUES (?,?)', [mid, pid]));
    }
    if (instrumentIds) {
      DB.run('DELETE FROM milestone_instruments WHERE milestone_id=?', [mid]);
      instrumentIds.forEach((iid) => DB.run('INSERT OR IGNORE INTO milestone_instruments (milestone_id, instrument_id) VALUES (?,?)', [mid, iid]));
    }
  }

  Commands.define({
    name: 'milestones.create',
    title: 'Add Milestone',
    description: 'Add a deliverable / milestone to a project, optionally with the people responsible and the instruments involved. A project and a title are required (a blank title is refused). Adding to an archived project asks for confirmation first. Returns the new milestone\'s id.',
    input: { type: 'object', properties: Object.assign({ projectId: ID('The id of the project the milestone belongs to.') }, MILESTONE_FIELDS), required: ['projectId'] },
    run(input, h) {
      h.need('projects', input.projectId, 'Project', 'projectId');
      const name = h.line(input.name, 'name');
      if (!name) h.fail('required', 'Milestone title required', 'name');
      const status = h.oneOf(h.line(input.status === undefined ? 'pending' : input.status, 'status'), CONST.MS_STATUS, { field: 'status', label: 'Status', allowBlank: false });
      const owners = h.assignable('people', input.ownerIds || [], { field: 'ownerIds', label: 'Person' }).map((r) => r.id);
      const insts = h.assignable('instruments', input.instrumentIds || [], { field: 'instrumentIds', label: 'Instrument' }).map((r) => r.id);
      h.project(input.projectId, { field: 'projectId' });

      // moved from app.js msSave
      DB.run('INSERT INTO milestones (project_id, name, due_date, status, note) VALUES (?,?,?,?,?)',
        [input.projectId, name, h.line(input.dueDate, 'dueDate') || null, status, h.line(input.note, 'note')]);
      const mid = h.lastId();
      writeMilestoneLinks(mid, owners, insts);
      return { id: mid, entity: 'milestones', message: 'Milestone added', data: { projectId: input.projectId } };
    }
  });

  Commands.define({
    name: 'milestones.update',
    title: 'Edit Milestone',
    description: 'Change a milestone. Send the id and only the fields that change. ownerIds and instrumentIds, when sent, replace the whole list (so include everyone who should stay, retired or not). A milestone cannot be moved to another project.',
    input: { type: 'object', properties: Object.assign({ id: ID('The milestone\'s id.') }, MILESTONE_FIELDS), required: ['id'] },
    run(input, h) {
      const m = h.need('milestones', input.id, 'Milestone');
      const name = h.line(sent(input, 'name') ? input.name : m.name, 'name');
      if (!name) h.fail('required', 'Milestone title required', 'name');
      const status = h.oneOf(h.line(sent(input, 'status') ? input.status : m.status, 'status'), CONST.MS_STATUS, {
        field: 'status', label: 'Status', current: m.status, allowBlank: !m.status
      });
      let owners = null;
      let insts = null;
      if (sent(input, 'ownerIds')) {
        const current = DB.rows('SELECT person_id FROM milestone_owners WHERE milestone_id=?', [input.id]).map((r) => r.person_id);
        owners = h.assignable('people', input.ownerIds, { field: 'ownerIds', label: 'Person', current }).map((r) => r.id);
      }
      if (sent(input, 'instrumentIds')) {
        const current = DB.rows('SELECT instrument_id FROM milestone_instruments WHERE milestone_id=?', [input.id]).map((r) => r.instrument_id);
        insts = h.assignable('instruments', input.instrumentIds, { field: 'instrumentIds', label: 'Instrument', current }).map((r) => r.id);
      }
      const due = sent(input, 'dueDate') ? (h.line(input.dueDate, 'dueDate') || null) : m.due_date;
      const note = sent(input, 'note') ? h.line(input.note, 'note') : (m.note || '');

      // moved from app.js msEditSave. The milestone stays on its project, so an archived project
      // does not ask — this is not new work.
      DB.run("UPDATE milestones SET name=?, due_date=?, status=?, note=?, updated_at=datetime('now') WHERE id=?", [name, due, status, note, input.id]);
      writeMilestoneLinks(input.id, owners, insts);
      return { id: input.id, entity: 'milestones', message: 'Milestone updated' };
    }
  });

  Commands.define({
    name: 'milestones.setStatus',
    title: 'Set Milestone Status',
    description: 'Change only a milestone\'s status to pending, in-progress or done. "done" counts toward the project\'s progress; a milestone that is not done and past its due date is overdue.',
    input: {
      type: 'object',
      properties: { id: ID('The milestone\'s id.'), status: { type: 'string', description: 'pending, in-progress or done.' } },
      required: ['id', 'status']
    },
    run(input, h) {
      const m = h.need('milestones', input.id, 'Milestone');
      const status = h.oneOf(h.line(input.status, 'status'), CONST.MS_STATUS, { field: 'status', label: 'Status', current: m.status, allowBlank: false });
      DB.run("UPDATE milestones SET status=?, updated_at=datetime('now') WHERE id=?", [status, input.id]);
      return { id: input.id, entity: 'milestones', message: `Milestone marked ${status}` };
    }
  });

  Commands.define({
    name: 'milestones.delete',
    title: 'Delete Milestone',
    description: 'Permanently delete a milestone together with its owner and instrument lists. Needs a person\'s confirmation. This cannot be undone. The result says data.outcome "deleted".',
    destructive: true,
    input: { type: 'object', properties: { id: ID('The milestone\'s id.') }, required: ['id'] },
    run(input, h) {
      const ms = h.need('milestones', input.id, 'Milestone');
      h.confirm('delete', { title: 'Delete Milestone', message: `Delete milestone "${ms.name}"? This cannot be undone.`, confirmText: 'Delete', danger: true });
      // moved from app.js msDel — explicit clean-up even though the cascade is verified to work.
      DB.run('DELETE FROM milestone_owners WHERE milestone_id=?', [input.id]);
      DB.run('DELETE FROM milestone_instruments WHERE milestone_id=?', [input.id]);
      DB.run('DELETE FROM milestones WHERE id=?', [input.id]);
      return { id: input.id, entity: 'milestones', message: 'Milestone removed', data: { outcome: 'deleted', projectId: ms.project_id } };
    }
  });
})(window);
